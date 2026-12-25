use std::fs;
use std::io::{Read, Write};
use std::process::{Command, Stdio};
use std::sync::{Arc, Mutex};

use agentlink_core::{
    compute_bundle_digest, make_request, Scope, SkillBundle, SkillFile, PROTOCOL_VERSION,
};
use agentlink_host::doctor::{format_doctor_report, run_doctor_report};
use agentlink_host::protocol::encode_frame;
use agentlink_host::router::{HostRouterOptions, NativeHostRouter, HOST_VERSION};
use agentlink_host::runtime::transports::{
    get_acp_launch_args, supports_acp_flag, supports_codex_app_server, JsonRpcStdioClient,
};
use agentlink_host::worktrees::WorktreeManager;
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde_json::{json, Value};
use tempfile::tempdir;
use tokio::sync::oneshot;

fn b64(s: &str) -> String {
    STANDARD.encode(s.as_bytes())
}

#[test]
fn worktree_manager_creates_reuses_and_removes_by_origin() {
    let dir = tempdir().unwrap();
    let repo = dir.path().join("repo");
    let sub = repo.join("pkg");
    fs::create_dir_all(repo.join(".git")).unwrap();
    fs::create_dir_all(&sub).unwrap();

    let calls = Arc::new(Mutex::new(Vec::<Vec<String>>::new()));
    let calls_cb = calls.clone();
    let mgr = WorktreeManager::new(
        &dir.path().join("home"),
        Some(Arc::new(move |args, _cwd| {
            calls_cb.lock().unwrap().push(args.to_vec());
            if args.first().map(String::as_str) == Some("worktree")
                && args.get(1).map(String::as_str) == Some("add")
            {
                fs::create_dir_all(&args[3]).unwrap();
            }
            Ok((String::new(), String::new()))
        })),
    );

    let ok = "o_0123456789abcdef";
    let sk = format!("{ok}__s1");
    let w1 = mgr.ensure_worktree(&sk, &sub).unwrap();
    assert!(w1.created);
    assert!(w1.cwd.ends_with("pkg"));

    let w2 = mgr.ensure_worktree(&sk, &sub).unwrap();
    assert!(!w2.created);
    assert_eq!(w1.worktree_root, w2.worktree_root);

    assert_eq!(mgr.remove_by_origin(ok), 1);
    assert!(mgr.get_active(&sk).is_none());

    // Non-git dir fails with INVALID_REQUEST.
    let non_git = dir.path().join("plain");
    fs::create_dir_all(&non_git).unwrap();
    assert!(mgr.ensure_worktree("s2", &non_git).is_err());
}

#[test]
fn acp_and_codex_app_server_helpers_and_jsonrpc_dispatch() {
    assert_eq!(
        get_acp_launch_args("copilot", None),
        Some(vec!["--acp", "--stdio"])
    );
    assert_eq!(
        get_acp_launch_args("gemini", Some("--experimental-acp")),
        Some(vec!["--experimental-acp"])
    );
    assert_eq!(get_acp_launch_args("opencode", None), Some(vec!["acp"]));
    assert_eq!(get_acp_launch_args("cursor", None), Some(vec!["acp"]));
    assert_eq!(get_acp_launch_args("kiro", None), Some(vec!["acp"]));
    assert_eq!(
        get_acp_launch_args("grok", None),
        Some(vec!["agent", "stdio"])
    );
    assert!(get_acp_launch_args("claude", None).is_none());

    assert!(supports_acp_flag("copilot", Some("usage: copilot --acp")));
    assert!(supports_acp_flag(
        "gemini",
        Some("usage: gemini --experimental-acp")
    ));
    assert!(supports_acp_flag("kiro", Some("commands: acp")));
    assert!(supports_acp_flag("grok", Some("commands: agent")));
    assert!(supports_codex_app_server(Some("codex app-server")));
    assert!(!supports_codex_app_server(Some("codex exec")));

    let pending = Arc::new(Mutex::new(std::collections::HashMap::new()));
    let (tx, mut rx) = oneshot::channel();
    pending.lock().unwrap().insert(7u64, tx);
    let notes = Arc::new(Mutex::new(Vec::<(String, Value)>::new()));
    let notes_cb = notes.clone();
    let handler: agentlink_host::runtime::transports::NotificationHandler =
        Arc::new(move |m, p| notes_cb.lock().unwrap().push((m, p)));

    JsonRpcStdioClient::dispatch_line(
        &pending,
        r#"{"jsonrpc":"2.0","id":7,"result":{"ok":true}}"#,
        &handler,
    );
    assert_eq!(rx.try_recv().unwrap().unwrap()["ok"], true);
    JsonRpcStdioClient::dispatch_line(
        &pending,
        r#"{"jsonrpc":"2.0","method":"session/update","params":{"x":1}}"#,
        &handler,
    );
    assert_eq!(notes.lock().unwrap()[0].0, "session/update");
}

#[tokio::test]
async fn router_handles_core_ops_vault_isolation_and_errors() {
    let dir = tempdir().unwrap();
    let ws = dir.path().join("ws");
    fs::create_dir_all(&ws).unwrap();
    let sent = Arc::new(Mutex::new(Vec::<Value>::new()));
    let sent_cb = sent.clone();

    let router = NativeHostRouter::new(HostRouterOptions {
        agentlink_home: Some(dir.path().join("home")),
        default_cwd: Some(ws.to_string_lossy().into()),
        config: None,
        logger: None,
        key_protector: None,
        send: Arc::new(move |_id, msg| sent_cb.lock().unwrap().push(msg)),
    });

    router
        .handle_message(serde_json::to_value(make_request("1", "ping", None)).unwrap())
        .await;
    assert_eq!(sent.lock().unwrap().last().unwrap()["ok"], true);

    router
        .handle_message(serde_json::to_value(make_request("2", "health", None)).unwrap())
        .await;
    {
        let h = sent.lock().unwrap().last().unwrap().clone();
        assert_eq!(h["data"]["protocol"], PROTOCOL_VERSION);
        assert_eq!(h["data"]["version"], HOST_VERSION);
        assert_eq!(h["data"]["engine"], "rust");
    }

    // Malformed envelope -> INVALID_REQUEST.
    router
        .handle_message(json!({ "id": "bad", "type": "unknown" }))
        .await;
    assert_eq!(
        sent.lock().unwrap().last().unwrap()["error"]["code"],
        "INVALID_REQUEST"
    );

    // Unhandled extension-only op -> UNKNOWN_OP.
    router
        .handle_message(
            serde_json::to_value(make_request("u1", "cache.get", Some(json!({ "key": "k" }))))
                .unwrap(),
        )
        .await;
    assert_eq!(
        sent.lock().unwrap().last().unwrap()["error"]["code"],
        "UNKNOWN_OP"
    );

    // Vault round-trip on live OS keystore (Windows DPAPI).
    if router.key_protector.available() {
        let dek = STANDARD.encode([11u8; 32]);
        router
            .handle_message(
                serde_json::to_value(make_request(
                    "w1",
                    "vault.wrapKey",
                    Some(json!({ "origin": "https://a.example.com", "keyBase64": dek })),
                ))
                .unwrap(),
            )
            .await;
        let wrapped = sent.lock().unwrap().last().unwrap()["data"]["wrappedKeyBase64"]
            .as_str()
            .unwrap()
            .to_string();

        router
            .handle_message(
                serde_json::to_value(make_request(
                    "uw1",
                    "vault.unwrapKey",
                    Some(json!({ "origin": "https://a.example.com", "wrappedKeyBase64": wrapped })),
                ))
                .unwrap(),
            )
            .await;
        assert_eq!(
            sent.lock().unwrap().last().unwrap()["data"]["keyBase64"],
            dek
        );

        // Cross-origin unwrap fails.
        router
            .handle_message(
                serde_json::to_value(make_request(
                    "uw2",
                    "vault.unwrapKey",
                    Some(json!({ "origin": "https://b.example.com", "wrappedKeyBase64": wrapped })),
                ))
                .unwrap(),
            )
            .await;
        assert_eq!(sent.lock().unwrap().last().unwrap()["ok"], false);
    }

    // Session skill sync + origin isolation + origin.revoke cleanup.
    let files = vec![SkillFile {
        path: "SKILL.md".into(),
        content_base64: b64("---\nname: iso\ndescription: Isolated\n---\nHi\n"),
        mime: "text/markdown".into(),
    }];
    let digest = compute_bundle_digest(&files).unwrap();
    let bundle = SkillBundle {
        id: "iso".into(),
        version: "1.0.0".into(),
        scope: Scope::Session,
        files,
        wasm_tools: vec![],
        sha256: digest,
        signature: None,
    };
    let mut sync_msg = serde_json::to_value(make_request(
        "s1",
        "skills.sync",
        Some(json!({ "bundle": bundle, "sessionId": "sess1" })),
    ))
    .unwrap();
    sync_msg["originKey"] = Value::String("o_1111111111111111".into());
    router.handle_message(sync_msg).await;
    assert_eq!(sent.lock().unwrap().last().unwrap()["ok"], true);

    let mut list_other = serde_json::to_value(make_request("l1", "skills.list", None)).unwrap();
    list_other["originKey"] = Value::String("o_2222222222222222".into());
    router.handle_message(list_other).await;
    assert_eq!(
        sent.lock().unwrap().last().unwrap()["data"]["skills"]
            .as_array()
            .unwrap()
            .len(),
        0
    );

    router
        .handle_message(
            serde_json::to_value(make_request(
                "rev",
                "origin.revoke",
                Some(json!({ "originKey": "o_1111111111111111" })),
            ))
            .unwrap(),
        )
        .await;
    assert_eq!(
        sent.lock().unwrap().last().unwrap()["data"]["revoked"],
        true
    );
}

#[tokio::test]
async fn doctor_report_and_binary_stdio_e2e() {
    let dir = tempdir().unwrap();
    let report = run_doctor_report(HOST_VERSION, dir.path()).await;
    assert!(report.ok);
    assert_eq!(report.runtime, "rust");
    assert_eq!(report.host_version, HOST_VERSION);
    let formatted = format_doctor_report(&report);
    assert!(formatted.contains("AgentLink Host Doctor"));

    // Spawn compiled Rust binary over binary length-prefixed Native Messaging stdio.
    let bin = env!("CARGO_BIN_EXE_agentlink-host");
    let mut child = Command::new(bin)
        .env("AGENTLINK_HOME", dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();

    let mut stdin = child.stdin.take().unwrap();
    let mut stdout = child.stdout.take().unwrap();
    let frame = encode_frame(&json!({ "id": "e2e-1", "protocol": "v1", "type": "ping" })).unwrap();
    stdin.write_all(&frame).unwrap();
    stdin.flush().unwrap();
    drop(stdin);

    let mut hdr = [0u8; 4];
    stdout.read_exact(&mut hdr).unwrap();
    let len = u32::from_le_bytes(hdr) as usize;
    let mut body = vec![0u8; len];
    stdout.read_exact(&mut body).unwrap();
    let resp: Value = serde_json::from_slice(&body).unwrap();
    assert_eq!(resp["id"], "e2e-1");
    assert_eq!(resp["ok"], true);
    assert_eq!(resp["data"]["protocol"], PROTOCOL_VERSION);

    let status = child.wait().unwrap();
    assert!(status.success());
}
