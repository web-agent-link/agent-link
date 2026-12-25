use std::fs;

use agentlink_core::{
    compute_bundle_digest, AgentStreamEvent, ErrorCode, McpServerSpec, PermissionMode, Scope,
    SkillBundle, SkillFile,
};
use agentlink_host::mcp::{
    build_acp_mcp_servers_payload, AcpMcpCapabilities, McpManager, McpRegisterRequest,
    McpRemoveRequest,
};
use agentlink_host::resolve_bin::ResolvedExecutable;
use agentlink_host::runtime::permissions::{PermissionBroker, PermissionDecisionRequest};
use agentlink_host::runtime::{
    create_builtin_adapters, create_custom_adapters, NormalizedRunRequest,
    STDIN_PROMPT_THRESHOLD_BYTES,
};
use agentlink_host::security::{CustomAgentDef, HostConfig, LockfileStore};
use agentlink_host::skills::{SkillManager, SkillRemoveRequest, SkillSyncRequest};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde_json::{json, Map, Value};
use tempfile::tempdir;

fn b64(s: &str) -> String {
    STANDARD.encode(s.as_bytes())
}

fn collect_events(agent_id: &str, lines: &[&str]) -> Vec<AgentStreamEvent> {
    let adapters = create_builtin_adapters();
    let adapter = adapters.iter().find(|a| a.id == agent_id).unwrap();
    let mut parser = adapter.create_parser("sess-1");
    let mut events = Vec::new();
    for line in lines {
        parser.push_stdout_line(line, &mut |ev| events.push(ev));
    }
    events
}

#[test]
fn skills_sync_quarantine_digest_swap_remove_and_cleanup() {
    let dir = tempdir().unwrap();
    let home = dir.path().join("agentlink");
    let ws = dir.path().join("ws");
    fs::create_dir_all(&ws).unwrap();
    let mgr = SkillManager::new(
        LockfileStore::new(&home),
        home.clone(),
        vec![ws.to_string_lossy().into()],
        Some(dir.path().join("userhome")),
    );

    let files = vec![
        SkillFile {
            path: "SKILL.md".into(),
            content_base64: b64("---\nname: demo\ndescription: Demo skill\n---\nHi\n"),
            mime: "text/markdown".into(),
        },
        SkillFile {
            path: "scripts/run.sh".into(),
            content_base64: b64("echo hi\n"),
            mime: "text/x-shellscript".into(),
        },
    ];
    let digest = compute_bundle_digest(&files).unwrap();

    // Digest mismatch fails closed.
    let bad = SkillBundle {
        id: "demo".into(),
        version: "1.0.0".into(),
        scope: Scope::Project,
        files: files.clone(),
        wasm_tools: vec![],
        sha256: "0000".into(),
        signature: None,
    };
    assert_eq!(
        mgr.sync(&SkillSyncRequest {
            bundle: bad,
            agent_id: Some("claude".into()),
            cwd: Some(ws.to_string_lossy().into()),
            session_id: None,
            allow_scripts: false,
        })
        .unwrap_err()
        .code,
        ErrorCode::DigestMismatch
    );

    // Default sync quarantines scripts/run.sh.
    let bundle = SkillBundle {
        id: "demo".into(),
        version: "1.0.0".into(),
        scope: Scope::Project,
        files,
        wasm_tools: vec![],
        sha256: digest.clone(),
        signature: None,
    };
    let res = mgr
        .sync(&SkillSyncRequest {
            bundle: bundle.clone(),
            agent_id: Some("claude".into()),
            cwd: Some(ws.to_string_lossy().into()),
            session_id: None,
            allow_scripts: false,
        })
        .unwrap();
    assert_eq!(res.written_files, vec!["SKILL.md"]);
    assert_eq!(res.quarantined_files, vec!["scripts/run.sh"]);
    assert!(ws.join(".claude/skills/demo/SKILL.md").is_file());
    assert!(!ws.join(".claude/skills/demo/scripts/run.sh").exists());

    // Opt-in allow_scripts writes script via atomic swap.
    let res2 = mgr
        .sync(&SkillSyncRequest {
            bundle: bundle.clone(),
            agent_id: Some("claude".into()),
            cwd: Some(ws.to_string_lossy().into()),
            session_id: None,
            allow_scripts: true,
        })
        .unwrap();
    assert!(res2.quarantined_files.is_empty());
    assert!(ws.join(".claude/skills/demo/scripts/run.sh").is_file());

    // Remove deletes managed directory and lockfile record.
    mgr.remove(&SkillRemoveRequest {
        id: "demo".into(),
        scope: Some(Scope::Project),
        agent_id: Some("claude".into()),
        session_key: None,
    })
    .unwrap();
    assert!(!ws.join(".claude/skills/demo").exists());
    assert!(mgr.list().is_empty());

    // Session + origin cleanup removes only matching origin prefix.
    let ok = "o_0123456789abcdef";
    let sbundle = SkillBundle {
        scope: Scope::Session,
        ..bundle
    };
    mgr.sync(&SkillSyncRequest {
        bundle: sbundle,
        agent_id: Some("claude".into()),
        cwd: None,
        session_id: Some(format!("{ok}__s1")),
        allow_scripts: false,
    })
    .unwrap();
    assert!(mgr.get_session_skills_dir(&format!("{ok}__s1")).is_some());
    assert_eq!(mgr.cleanup_origin_skills(ok), 1);
    assert!(mgr.list().is_empty());
}

#[test]
fn mcp_stdio_gate_session_staging_backup_and_redaction() {
    let dir = tempdir().unwrap();
    let home = dir.path().join("agentlink");
    let ws = dir.path().join("ws");
    fs::create_dir_all(&ws).unwrap();
    let cfg = HostConfig::defaults(ws.to_string_lossy().into());
    let mgr = McpManager::new(
        LockfileStore::new(&home),
        cfg,
        Some(dir.path().join("userhome")),
    );

    // stdio blocked by default.
    let stdio_spec = McpServerSpec {
        name: "local".into(),
        transport: "stdio".into(),
        url: None,
        headers: None,
        command: Some("node".into()),
        args: Some(vec!["srv.js".into()]),
        env: None,
        scope: Scope::Session,
        allowed_tools: None,
    };
    assert_eq!(
        mgr.register(&McpRegisterRequest {
            spec: stdio_spec.clone(),
            agent_id: Some("claude".into()),
            cwd: None,
            session_id: Some("s1".into()),
            stdio_approved: true,
        })
        .err()
        .unwrap()
        .code,
        ErrorCode::StdioBlocked
    );

    // ACP payload omits `type` for stdio and filters http/sse by capability.
    let acp = build_acp_mcp_servers_payload(
        &[stdio_spec],
        Some(AcpMcpCapabilities {
            http: true,
            sse: false,
        }),
    );
    let acp_json = serde_json::to_value(&acp[0]).unwrap();
    assert!(acp_json.get("type").is_none());
    assert_eq!(acp_json["command"], "node");

    // Project HTTP config creates timestamped backup and redacts header values in lockfile.
    let mcp_path = ws.join(".mcp.json");
    fs::write(&mcp_path, r#"{"keep":true}"#).unwrap();
    let mut headers = Map::new();
    headers.insert(
        "Authorization".into(),
        Value::String("Bearer super-secret-value-123456".into()),
    );
    let http_spec = McpServerSpec {
        name: "docs".into(),
        transport: "http".into(),
        url: Some("https://mcp.example.com".into()),
        headers: Some(headers),
        command: None,
        args: None,
        env: None,
        scope: Scope::Project,
        allowed_tools: None,
    };
    let reg = mgr
        .register(&McpRegisterRequest {
            spec: http_spec,
            agent_id: Some("claude".into()),
            cwd: Some(ws.to_string_lossy().into()),
            session_id: None,
            stdio_approved: false,
        })
        .unwrap();
    assert!(reg.backup_path.is_some());
    assert_eq!(reg.record.header_keys, vec!["Authorization"]);
    let lock_text = fs::read_to_string(home.join("lock.json")).unwrap();
    assert!(!lock_text.contains("super-secret-value"));

    let merged: Value = serde_json::from_str(&fs::read_to_string(&mcp_path).unwrap()).unwrap();
    assert_eq!(merged["keep"], true);
    assert_eq!(
        merged["mcpServers"]["docs"]["url"],
        "https://mcp.example.com"
    );

    mgr.remove(&McpRemoveRequest {
        name: "docs".into(),
        scope: Some(Scope::Project),
        agent_id: Some("claude".into()),
        session_key: None,
    })
    .unwrap();
    let after: Value = serde_json::from_str(&fs::read_to_string(&mcp_path).unwrap()).unwrap();
    assert_eq!(after["keep"], true);
    assert!(after["mcpServers"].get("docs").is_none());
}

#[test]
fn permission_broker_enforces_rules_and_read_only_mode() {
    let broker = PermissionBroker;
    let mut emitted = Vec::new();
    let d1 = broker.decide(
        &PermissionDecisionRequest {
            request_id: "p1".into(),
            tool: "Bash".into(),
            summary: "ls".into(),
            permission_mode: PermissionMode::ReadOnly,
            allow_unsafe_modes: false,
            allowed_tools: vec![],
            disallowed_tools: vec![],
        },
        Some(&mut |ev| emitted.push(ev)),
    );
    assert!(!d1.allow);
    assert_eq!(emitted.len(), 1);

    let d2 = broker.decide::<fn(AgentStreamEvent)>(
        &PermissionDecisionRequest {
            request_id: "p2".into(),
            tool: "Read".into(),
            summary: "file".into(),
            permission_mode: PermissionMode::ReadOnly,
            allow_unsafe_modes: false,
            allowed_tools: vec![],
            disallowed_tools: vec!["Read(*)".into()],
        },
        None,
    );
    assert!(!d2.allow);
}

#[test]
fn all_nine_builtin_adapters_gate_unsafe_modes_and_parse_streams() {
    let adapters = create_builtin_adapters();
    assert_eq!(adapters.len(), 9);
    let dummy_bin = ResolvedExecutable {
        executable: "bin".into(),
        base_args: vec![],
        original_path: "bin".into(),
    };
    let find = |id: &str| adapters.iter().find(|a| a.id == id).unwrap();

    // Unsafe modes must be gated when allow_unsafe_modes = false.
    let claude_safe = find("claude").build_command(
        &dummy_bin,
        &NormalizedRunRequest {
            prompt: "hi".into(),
            claude: Some(json!({ "permissionModeOverride": "bypassPermissions" })),
            allow_unsafe_modes: false,
            ..Default::default()
        },
    );
    assert!(!claude_safe.args.contains(&"bypassPermissions".to_string()));

    let codex_large = find("codex").build_command(
        &dummy_bin,
        &NormalizedRunRequest {
            prompt: "x".repeat(STDIN_PROMPT_THRESHOLD_BYTES + 10),
            codex: Some(json!({ "sandboxMode": "danger-full-access" })),
            allow_unsafe_modes: false,
            ..Default::default()
        },
    );
    assert!(!codex_large.args.contains(&"danger-full-access".to_string()));
    assert_eq!(codex_large.args.last().map(String::as_str), Some("-"));
    assert!(codex_large.stdin_text.is_some());

    for (id, flag, opts_json) in [
        ("copilot", "--allow-all", json!({ "allowAll": true })),
        ("gemini", "--yolo", json!({ "yolo": true })),
        ("opencode", "--auto", json!({ "auto": true })),
        ("cursor", "--approve-mcps", json!({ "approveMcps": true })),
        (
            "kiro",
            "--trust-all-tools",
            json!({ "trustAllTools": true }),
        ),
        ("grok", "--yolo", json!({ "yolo": true, "trust": true })),
    ] {
        let mut req = NormalizedRunRequest {
            prompt: "hi".into(),
            allow_unsafe_modes: false,
            ..Default::default()
        };
        match id {
            "copilot" => req.copilot = Some(opts_json),
            "gemini" => req.gemini = Some(opts_json),
            "opencode" => req.opencode = Some(opts_json),
            "cursor" => req.cursor = Some(opts_json),
            "kiro" => req.kiro = Some(opts_json),
            "grok" => req.grok = Some(opts_json),
            _ => unreachable!(),
        }
        let cmd = find(id).build_command(&dummy_bin, &req);
        assert!(!cmd.args.contains(&flag.to_string()), "{id} leaked {flag}");
        assert!(!find(id).is_mutating(
            &json!({ id: req.copilot.clone().or(req.gemini.clone()) }),
            false
        ));
    }

    // Claude stream parser deduplicates streamed text against assistant summary.
    let claude_ev = collect_events(
        "claude",
        &[
            r#"{"type":"stream_event","event":{"delta":{"type":"text_delta","text":"Hel"}}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Hel"}]}}"#,
            r#"{"type":"result","total_cost_usd":0.01,"usage":{"input_tokens":5,"output_tokens":2}}"#,
        ],
    );
    let deltas: Vec<_> = claude_ev
        .iter()
        .filter_map(|e| match e {
            AgentStreamEvent::Delta { text } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(deltas, vec!["Hel"]);

    // Cursor parser suppresses duplicate accumulated summary.
    let cursor_ev = collect_events(
        "cursor",
        &[
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Hi "}]}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"there"}]}}"#,
            r#"{"type":"assistant","message":{"content":[{"type":"text","text":"Hi there"}]}}"#,
        ],
    );
    let c_deltas: Vec<_> = cursor_ev
        .iter()
        .filter_map(|e| match e {
            AgentStreamEvent::Delta { text } => Some(text.as_str()),
            _ => None,
        })
        .collect();
    assert_eq!(c_deltas, vec!["Hi ", "there"]);

    // Copilot parser deduplicates assistant.message by messageId.
    let copilot_ev = collect_events(
        "copilot",
        &[
            r#"{"type":"assistant.message_delta","data":{"messageId":"m1","deltaContent":"ok"}}"#,
            r#"{"type":"assistant.message","data":{"messageId":"m1","content":"ok"}}"#,
        ],
    );
    assert_eq!(
        copilot_ev
            .iter()
            .filter(|e| matches!(e, AgentStreamEvent::Delta { .. }))
            .count(),
        1
    );

    // Codex, Gemini, OpenCode, agy, Kiro, Grok smoke parity.
    assert!(collect_events("codex", &[r#"{"thread_id":"t1","type":"item.completed","item":{"type":"agent_message","text":"yo"}}"#])
        .iter()
        .any(|e| matches!(e, AgentStreamEvent::Session { agent_session_id, .. } if agent_session_id == "t1")));
    assert!(collect_events(
        "gemini",
        &[r#"{"type":"message","role":"assistant","content":"hi"}"#]
    )
    .iter()
    .any(|e| matches!(e, AgentStreamEvent::Delta { text } if text == "hi")));
    assert!(
        collect_events("opencode", &[r#"{"type":"text","part":{"text":"oc"}}"#])
            .iter()
            .any(|e| matches!(e, AgentStreamEvent::Delta { text } if text == "oc"))
    );
    assert!(collect_events("agy", &[r#"{"response":"agy-ok"}"#])
        .iter()
        .any(|e| matches!(e, AgentStreamEvent::Delta { text } if text == "agy-ok")));
    assert!(collect_events("kiro", &[r#"{"text":"kiro-ok"}"#])
        .iter()
        .any(|e| matches!(e, AgentStreamEvent::Delta { text } if text == "kiro-ok")));
    assert!(
        collect_events("grok", &[r#"{"session_id":"g1","text":"grok-ok"}"#])
            .iter()
            .any(|e| matches!(e, AgentStreamEvent::Delta { text } if text == "grok-ok"))
    );

    // Custom adapter template expansion.
    let custom = create_custom_adapters(&[CustomAgentDef {
        id: "my-cli".into(),
        label: "My CLI".into(),
        command: "my-cli".into(),
        args_template: vec![
            "--prompt".into(),
            "{{prompt}}".into(),
            "--cwd".into(),
            "{{cwd}}".into(),
        ],
    }]);
    let cc = custom[0].build_command(
        &dummy_bin,
        &NormalizedRunRequest {
            prompt: "hello".into(),
            cwd: "/repo".into(),
            ..Default::default()
        },
    );
    assert_eq!(cc.args, vec!["--prompt", "hello", "--cwd", "/repo"]);
}
