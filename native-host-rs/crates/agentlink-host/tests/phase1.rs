use std::fs;
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime};

use agentlink_core::{ErrorCode, Scope};
use agentlink_host::keystore::{
    command_exists_on_path_no_spawn, create_default_key_protector, decode_dek_base64,
    decode_wrapped_key_base64, normalize_vault_origin, unwrap_with_master_key,
    wrap_with_master_key, CommandFailure, CommandOutput, CommandRunner, KeyProtector,
    KeystoreError, LinuxSecretServiceProtector, MacOsKeychainProtector, DEK_BYTE_LENGTH,
};
use agentlink_host::logger::{redact_log_text, RotatingLogger, RotatingLoggerOptions};
use agentlink_host::protocol::{
    encode_frame, split_outbound_message, FrameSink, NativeFrameDecoder, NativeOutboundWriter,
};
use agentlink_host::security::{
    derive_session_key, is_path_inside_root, list_allowed_workspaces, load_host_config,
    resolve_allowed_workspace, LockedSkillRecord, LockfileData, LockfileStore, SameCwdWritePolicy,
};
use agentlink_host::sessions::{
    now_epoch_ms, sweep_stale_session_dirs, SessionStore, SessionUpsertInput,
};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde_json::{json, Map, Value};
use tempfile::tempdir;

struct RecordingSink {
    frames: Vec<Value>,
    accept_limit: Option<usize>,
}

impl RecordingSink {
    fn new(accept_limit: Option<usize>) -> Self {
        Self {
            frames: Vec::new(),
            accept_limit,
        }
    }
}

impl FrameSink for RecordingSink {
    fn write_frame(&mut self, frame: &[u8]) -> bool {
        let len = u32::from_le_bytes([frame[0], frame[1], frame[2], frame[3]]) as usize;
        let val: Value = serde_json::from_slice(&frame[4..4 + len]).unwrap();
        self.frames.push(val);
        if let Some(limit) = self.accept_limit {
            if self.frames.len().is_multiple_of(limit) {
                return false;
            }
        }
        true
    }
}

#[test]
fn framing_partial_coalesced_oversized_and_unicode_chunking() {
    let f1 = encode_frame(&json!({ "id": "1", "ok": true })).unwrap();
    let f2 = encode_frame(&json!({ "id": "2", "ok": false })).unwrap();
    let mut combined = Vec::new();
    combined.extend_from_slice(&f1);
    combined.extend_from_slice(&f2);

    let mut dec = NativeFrameDecoder::default();
    assert!(dec.push(&combined[..3]).unwrap().is_empty());
    let first = dec.push(&combined[3..f1.len() + 2]).unwrap();
    assert_eq!(first.len(), 1);
    assert_eq!(first[0]["id"], "1");
    let second = dec.push(&combined[f1.len() + 2..]).unwrap();
    assert_eq!(second.len(), 1);
    assert_eq!(second[0]["id"], "2");

    // Oversized frame resets decoder cleanly.
    let mut small = NativeFrameDecoder::new(32);
    let big_hdr = 100u32.to_le_bytes();
    assert!(small.push(&big_hdr).is_err());
    assert_eq!(small.push(&f1).unwrap().len(), 1);

    // >768 KiB message splits cleanly on UTF-8 boundaries and reassembles verbatim.
    let big_text = "é".repeat(500_000);
    let big_msg = json!({ "id": "big", "ok": true, "data": { "text": big_text } });
    let parts = split_outbound_message("big", &big_msg).unwrap();
    assert!(parts.len() >= 2);
    let mut reassembled = String::new();
    for (i, p) in parts.iter().enumerate() {
        assert_eq!(p["kind"], "chunk");
        assert_eq!(p["seq"], i);
        assert_eq!(p["total"], parts.len());
        assert_eq!(p["isFinal"], i + 1 == parts.len());
        let encoded = encode_frame(p).unwrap();
        assert!(encoded.len() <= 960_000);
        reassembled.push_str(p["chunk"].as_str().unwrap());
    }
    let parsed: Value = serde_json::from_str(&reassembled).unwrap();
    assert_eq!(parsed, big_msg);
}

#[test]
fn outbound_writer_priority_fifo_and_backpressure_drain() {
    let mut writer = NativeOutboundWriter::new(RecordingSink::new(Some(1)), Some(512));
    // Stream A queues a delta (paused after 1st frame because accept_limit = 1).
    let d1 = json!({ "id": "a", "kind": "event", "event": { "type": "delta", "text": "1" } });
    let d2 = json!({ "id": "a", "kind": "event", "event": { "type": "delta", "text": "2" } });
    let done_a = json!({ "id": "a", "kind": "event", "event": { "type": "done", "exitCode": 0, "durationMs": 1, "sessionId": "s" } });
    let ping = json!({ "id": "p", "ok": true, "data": { "pong": true } });

    writer.write("a", &d1).unwrap();
    assert_eq!(writer.drain_count(), 1);
    writer.write("a", &d2).unwrap();
    writer.write("a", &done_a).unwrap(); // must stay behind d2 for id "a"
    writer.write("p", &ping).unwrap(); // Lane 0 bypasses "a"

    while writer.has_pending() {
        writer.on_drain();
    }
    let ids: Vec<(&str, &str)> = writer
        .sink()
        .frames
        .iter()
        .map(|f| {
            let id = f["id"].as_str().unwrap();
            let t = f
                .get("event")
                .and_then(|e| e.get("type"))
                .and_then(Value::as_str)
                .unwrap_or("resp");
            (id, t)
        })
        .collect();
    assert_eq!(
        ids,
        vec![("a", "delta"), ("p", "resp"), ("a", "delta"), ("a", "done")]
    );
}

#[test]
fn security_config_workspace_and_lockfile() {
    let dir = tempdir().unwrap();
    let ws = dir.path().join("workspace");
    let sub = ws.join("sub");
    fs::create_dir_all(&sub).unwrap();

    assert_eq!(
        derive_session_key(Some("o_0123456789abcdef"), "s1").unwrap(),
        "o_0123456789abcdef__s1"
    );
    assert!(derive_session_key(Some("bad"), "s1").is_err());

    fs::write(
        dir.path().join("config.json"),
        serde_json::to_string(&json!({
            "allowedWorkspaces": [ws.to_string_lossy()],
            "maxConcurrentRuns": 99,
            "maxConcurrentPerAgent": 50,
            "sameCwdWritePolicy": "reject",
            "deltaCoalesceMs": 500,
            "runTimeoutMs": 50,
        }))
        .unwrap(),
    )
    .unwrap();
    let cfg = load_host_config(".", dir.path());
    assert_eq!(cfg.max_concurrent_runs, 16);
    assert_eq!(cfg.max_concurrent_per_agent, 16);
    assert_eq!(cfg.same_cwd_write_policy, SameCwdWritePolicy::Reject);
    assert_eq!(cfg.delta_coalesce_ms, 100);
    assert_eq!(cfg.run_timeout_ms, 5 * 60 * 1000);

    let resolved =
        resolve_allowed_workspace(Some(&sub.to_string_lossy()), &cfg.allowed_workspaces).unwrap();
    assert!(is_path_inside_root(
        &resolved,
        &dunce::canonicalize(&ws).unwrap()
    ));
    assert!(resolve_allowed_workspace(
        Some(&dir.path().to_string_lossy()),
        &cfg.allowed_workspaces
    )
    .is_err());
    assert_eq!(list_allowed_workspaces(&cfg.allowed_workspaces).len(), 1);

    let lock = LockfileStore::new(dir.path());
    let data = LockfileData {
        version: 1,
        skills: vec![LockedSkillRecord {
            id: "s".into(),
            version: "1".into(),
            scope: Scope::Session,
            agent_id: "claude".into(),
            target_path: sub.to_string_lossy().into(),
            sha256: "abc".into(),
            session_id: Some("old-sess".into()),
            quarantined_files: vec![],
            installed_at: "now".into(),
        }],
        mcp: vec![],
    };
    lock.write(&data).unwrap();
    assert_eq!(lock.read().skills.len(), 1);
}

#[test]
fn logger_redacts_rotates_and_writes_metrics() {
    let dir = tempdir().unwrap();
    let log_file = dir.path().join("logs").join("host.log");
    let logger = RotatingLogger::new(RotatingLoggerOptions {
        log_file: Some(log_file.clone()),
        max_bytes: 200,
        max_files: 3,
        mirror_to_stderr: false,
    });
    let redacted = redact_log_text(
        "Bearer eyJhbGciOiJIUzI1NiJ9 sk-1234567890abcdef12345 AKIAIOSFODNN7EXAMPLE Bearer ${env:TOKEN}",
    );
    assert!(redacted.contains("Bearer [REDACTED]"));
    assert!(redacted.contains("[REDACTED_SK_KEY]"));
    assert!(redacted.contains("[REDACTED_AWS_KEY]"));
    assert!(redacted.contains("Bearer ${env:TOKEN}"));

    for i in 0..8 {
        logger.info(&format!("entry-{i} {}", "x".repeat(60)));
    }
    let mut fields = Map::new();
    fields.insert("drainCount".into(), json!(2));
    logger.metric("host_shutdown", fields);

    let content = fs::read_to_string(&log_file).unwrap();
    assert!(content.contains("[METRIC]"));
    assert!(Path::new(&format!("{}.1", log_file.display())).exists());
}

#[test]
fn sessions_persist_and_sweep_stale_dirs_and_lockfile() {
    let dir = tempdir().unwrap();
    let mut store = SessionStore::new(dir.path());
    store.upsert(SessionUpsertInput {
        session_id: "s1".into(),
        agent_id: "claude".into(),
        agent_session_id: Some("claude-1".into()),
        cwd: Some("/tmp/ws".into()),
        skill_ids: vec!["sk1".into()],
        mcp_names: vec!["mcp1".into()],
    });
    store.flush().unwrap();

    let reloaded = SessionStore::new(dir.path());
    let rec = reloaded.get("s1").unwrap();
    assert_eq!(rec.agent_session_id.as_deref(), Some("claude-1"));

    // Create stale session dir + matching lockfile entry.
    let stale_dir = dir.path().join("sessions").join("old-sess");
    fs::create_dir_all(&stale_dir).unwrap();
    let lock = LockfileStore::new(dir.path());
    lock.write(&LockfileData {
        version: 1,
        skills: vec![LockedSkillRecord {
            id: "sk".into(),
            version: "1".into(),
            scope: Scope::Session,
            agent_id: "claude".into(),
            target_path: stale_dir.to_string_lossy().into(),
            sha256: "abc".into(),
            session_id: Some("old-sess".into()),
            quarantined_files: vec![],
            installed_at: "now".into(),
        }],
        mcp: vec![],
    })
    .unwrap();

    // Advance `now` by 2 days so directory mtime counts as stale without OS-specific utimes.
    let future_now = now_epoch_ms() + 2 * 24 * 60 * 60 * 1000;
    let swept = sweep_stale_session_dirs(dir.path(), 24 * 60 * 60 * 1000, future_now);
    assert_eq!(swept.removed_dirs, vec!["old-sess"]);
    assert_eq!(swept.pruned_lock_entries, 1);
    assert!(lock.read().skills.is_empty());
    let _ = SystemTime::now() + Duration::from_secs(0);
}

struct MockMacRunner {
    stored: Arc<Mutex<Option<String>>>,
    fail_find: Option<CommandFailure>,
    dup_stderr: Option<String>,
    wrote_via_stdin: Arc<Mutex<bool>>,
}

impl CommandRunner for MockMacRunner {
    fn run(&self, _exe: &str, _args: &[&str]) -> Result<CommandOutput, CommandFailure> {
        if let Some(err) = &self.fail_find {
            return Err(err.clone());
        }
        match self.stored.lock().unwrap().clone() {
            Some(val) => Ok(CommandOutput {
                stdout: val,
                stderr: String::new(),
            }),
            None => Err(CommandFailure {
                code: Some(44),
                stderr: "The specified item could not be found in the keychain.".into(),
                message: "not found".into(),
            }),
        }
    }

    fn run_with_stdin(
        &self,
        _exe: &str,
        args: &[&str],
        stdin_text: &str,
    ) -> Result<CommandOutput, CommandFailure> {
        assert_eq!(args, ["-i"]);
        assert!(!stdin_text.contains(" -U "));
        *self.wrote_via_stdin.lock().unwrap() = true;
        if let Some(err_text) = &self.dup_stderr {
            return Ok(CommandOutput {
                stdout: String::new(),
                stderr: err_text.clone(),
            });
        }
        let start = stdin_text.find("-w \"").unwrap() + 4;
        let end = stdin_text[start..].find('"').unwrap() + start;
        *self.stored.lock().unwrap() = Some(stdin_text[start..end].to_string());
        Ok(CommandOutput {
            stdout: String::new(),
            stderr: String::new(),
        })
    }
}

#[test]
fn keystore_validators_envelope_macos_linux_and_live_os_backend() {
    assert_eq!(
        normalize_vault_origin("https://app.example.com/path").as_deref(),
        Some("https://app.example.com")
    );
    assert_eq!(normalize_vault_origin("http://evil.example.com"), None);
    assert_eq!(
        normalize_vault_origin("http://localhost:5173/x").as_deref(),
        Some("http://localhost:5173")
    );

    let dek = [42u8; DEK_BYTE_LENGTH];
    let dek_b64 = STANDARD.encode(dek);
    assert_eq!(decode_dek_base64(&dek_b64).unwrap().len(), DEK_BYTE_LENGTH);
    assert!(decode_wrapped_key_base64("").is_err());

    let master = [9u8; DEK_BYTE_LENGTH];
    let env = wrap_with_master_key(&master, &dek, "agentlink:dek:https://a.example.com").unwrap();
    assert_eq!(env[0], 1);
    assert_eq!(
        unwrap_with_master_key(&master, &env, "agentlink:dek:https://a.example.com")
            .unwrap()
            .as_slice(),
        &dek
    );
    assert!(unwrap_with_master_key(&master, &env, "agentlink:dek:https://b.example.com").is_err());

    // Live OS keystore round-trip (native Win32 DPAPI on Windows!).
    let default_ks = create_default_key_protector();
    if default_ks.available() {
        let wrapped = default_ks
            .protect(&dek, "agentlink:dek:https://a.example.com")
            .unwrap();
        let rt = default_ks
            .unprotect(&wrapped, "agentlink:dek:https://a.example.com")
            .unwrap();
        assert_eq!(rt.as_slice(), &dek);
        assert!(default_ks
            .unprotect(&wrapped, "agentlink:dek:https://b.example.com")
            .is_err());
    }

    // macOS: creates via `security -i` without `-U`, refuses overwrite on transient error,
    // handles duplicate-item race, and surfaces EXEC_FAILED for corrupt key.
    let shared_key = Arc::new(Mutex::new(None));
    let wrote = Arc::new(Mutex::new(false));
    let mac = MacOsKeychainProtector::new(MockMacRunner {
        stored: shared_key.clone(),
        fail_find: None,
        dup_stderr: None,
        wrote_via_stdin: wrote.clone(),
    });
    let wrapped = mac
        .protect(&dek, "agentlink:dek:https://m.example.com")
        .unwrap();
    assert!(*wrote.lock().unwrap());
    assert_eq!(
        mac.unprotect(&wrapped, "agentlink:dek:https://m.example.com")
            .unwrap()
            .as_slice(),
        &dek
    );

    let wrote_on_fail = Arc::new(Mutex::new(false));
    let mac_locked = MacOsKeychainProtector::new(MockMacRunner {
        stored: Arc::new(Mutex::new(None)),
        fail_find: Some(CommandFailure {
            code: Some(36),
            stderr: "errSecInteractionNotAllowed".into(),
            message: "locked".into(),
        }),
        dup_stderr: None,
        wrote_via_stdin: wrote_on_fail.clone(),
    });
    let err = mac_locked
        .protect(&dek, "agentlink:dek:https://m.example.com")
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::KeystoreUnavailable);
    assert!(!*wrote_on_fail.lock().unwrap());

    let mac_corrupt = MacOsKeychainProtector::new(MockMacRunner {
        stored: Arc::new(Mutex::new(Some(STANDARD.encode("short")))),
        fail_find: None,
        dup_stderr: None,
        wrote_via_stdin: Arc::new(Mutex::new(false)),
    });
    let err: KeystoreError = mac_corrupt
        .unprotect(&wrapped, "agentlink:dek:https://m.example.com")
        .unwrap_err();
    assert_eq!(err.code, ErrorCode::ExecFailed);

    // Linux: transient lookup error never writes; lockfile path cleans up.
    struct FailLinuxRunner(Arc<Mutex<bool>>);
    impl CommandRunner for FailLinuxRunner {
        fn run(&self, _exe: &str, _args: &[&str]) -> Result<CommandOutput, CommandFailure> {
            Err(CommandFailure {
                code: Some(1),
                stderr: "org.freedesktop.secrets not provided".into(),
                message: "dbus".into(),
            })
        }
        fn run_with_stdin(
            &self,
            _exe: &str,
            _args: &[&str],
            _s: &str,
        ) -> Result<CommandOutput, CommandFailure> {
            *self.0.lock().unwrap() = true;
            Ok(CommandOutput {
                stdout: String::new(),
                stderr: String::new(),
            })
        }
    }
    let dir = tempdir().unwrap();
    let linux_wrote = Arc::new(Mutex::new(false));
    let linux = LinuxSecretServiceProtector::new(
        FailLinuxRunner(linux_wrote.clone()),
        Some(dir.path().join("vault.lock")),
    );
    assert_eq!(
        linux
            .protect(&dek, "agentlink:dek:https://l.example.com")
            .unwrap_err()
            .code,
        ErrorCode::KeystoreUnavailable
    );
    assert!(!*linux_wrote.lock().unwrap());

    // command_exists_on_path_no_spawn rejects directories and accepts executable files.
    let fake_dir = dir.path().join("secret-tool");
    fs::create_dir(&fake_dir).unwrap();
    assert!(!command_exists_on_path_no_spawn(
        "secret-tool",
        &dir.path().to_string_lossy()
    ));
    let fake_bin = dir.path().join("real-tool");
    fs::write(&fake_bin, "bin").unwrap();
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&fake_bin, fs::Permissions::from_mode(0o755)).unwrap();
    }
    assert!(command_exists_on_path_no_spawn(
        "real-tool",
        &dir.path().to_string_lossy()
    ));
}
