use std::fs;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};

use agentlink_core::{AgentStreamEvent, PermissionMode};
use agentlink_host::resolve_bin::ResolvedExecutable;
use agentlink_host::runtime::warm_transports::{
    AcpWorkerTransport, ClaudeDuplexTransport, CodexAppServerTransport,
    CLAUDE_TURN2_STDIN_LIMIT_BYTES,
};
use agentlink_host::runtime::worker_pool::{
    compute_worker_fingerprint, BoxFuture, WorkerDynamicConfig, WorkerPool, WorkerState,
    WorkerTransport, WorkerTransportKind, WorkerTurnOutcome, WorkerTurnRequest,
};
use agentlink_host::runtime::NormalizedRunRequest;
use tempfile::tempdir;

struct FakeWorker {
    alive: AtomicBool,
    sid: Mutex<Option<String>>,
    allow_update: bool,
    closed: Arc<AtomicBool>,
    updates: AtomicUsize,
}

impl WorkerTransport for FakeWorker {
    fn kind(&self) -> WorkerTransportKind {
        WorkerTransportKind::StreamJson
    }
    fn pid(&self) -> Option<u32> {
        Some(123)
    }
    fn agent_session_id(&self) -> Option<String> {
        self.sid.lock().unwrap().clone()
    }
    fn is_alive(&self) -> bool {
        self.alive.load(Ordering::SeqCst)
    }
    fn execute_turn<'a>(&'a self, _req: WorkerTurnRequest) -> BoxFuture<'a, WorkerTurnOutcome> {
        Box::pin(async {
            WorkerTurnOutcome {
                exit_code: 0,
                ..Default::default()
            }
        })
    }
    fn cancel_turn<'a>(&'a self, _run_id: &'a str) -> BoxFuture<'a, bool> {
        Box::pin(async { true })
    }
    fn update_config<'a>(&'a self, _update: WorkerDynamicConfig) -> BoxFuture<'a, bool> {
        self.updates.fetch_add(1, Ordering::SeqCst);
        let ok = self.allow_update;
        Box::pin(async move { ok })
    }
    fn close<'a>(&'a self) -> BoxFuture<'a, ()> {
        let alive = self.alive.swap(false, Ordering::SeqCst);
        let _ = alive;
        self.closed.store(true, Ordering::SeqCst);
        Box::pin(async {})
    }
}

#[tokio::test]
async fn worker_pool_reuse_dynamic_update_recycle_lru_and_cleanup() {
    let dir = tempdir().unwrap();
    let tmp_file = dir.path().join("mcp.json");
    fs::write(&tmp_file, "{}").unwrap();

    let pool = WorkerPool::new(1, 300_000);
    let closed_a = Arc::new(AtomicBool::new(false));
    let fp =
        compute_worker_fingerprint("claude", "bin", &[], Some("1.0"), "/ws", false, None, None);

    let r1 = pool
        .acquire_or_create(
            "o_1111111111111111__s1",
            Some("o_1111111111111111"),
            "claude",
            &fp,
            Some("as1".into()),
            WorkerDynamicConfig {
                permission_mode: Some(PermissionMode::ReadOnly),
                model: Some("m1".into()),
            },
            vec![tmp_file.to_string_lossy().into()],
            WorkerState::Idle,
            |_| {
                let c = closed_a.clone();
                async move {
                    Some(Arc::new(FakeWorker {
                        alive: AtomicBool::new(true),
                        sid: Mutex::new(Some("as1".into())),
                        allow_update: true,
                        closed: c,
                        updates: AtomicUsize::new(0),
                    }) as Arc<dyn WorkerTransport>)
                }
            },
        )
        .await
        .unwrap();
    assert!(!r1.hit);

    // Hit with dynamic config update succeeds in place.
    let r2 = pool
        .acquire_or_create(
            "o_1111111111111111__s1",
            Some("o_1111111111111111"),
            "claude",
            &fp,
            None,
            WorkerDynamicConfig {
                permission_mode: Some(PermissionMode::WorkspaceWrite),
                model: Some("m2".into()),
            },
            vec![],
            WorkerState::Idle,
            |_| async { panic!("should reuse warm worker") },
        )
        .await
        .unwrap();
    assert!(r2.hit);
    assert!(r2.dynamic_updated);

    // Second session evicts first (max_warm_workers = 1) and deletes cleanup file.
    let r3 = pool
        .acquire_or_create(
            "o_2222222222222222__s2",
            Some("o_2222222222222222"),
            "claude",
            &fp,
            None,
            WorkerDynamicConfig::default(),
            vec![],
            WorkerState::Idle,
            |_| async {
                Some(Arc::new(FakeWorker {
                    alive: AtomicBool::new(true),
                    sid: Mutex::new(Some("as2".into())),
                    allow_update: false,
                    closed: Arc::new(AtomicBool::new(false)),
                    updates: AtomicUsize::new(0),
                }) as Arc<dyn WorkerTransport>)
            },
        )
        .await
        .unwrap();
    assert!(!r3.hit);
    assert!(closed_a.load(Ordering::SeqCst));
    assert!(!tmp_file.exists());
    assert_eq!(pool.evict_by_origin("o_2222222222222222").await, 1);
    assert_eq!(pool.size(), 0);
}

#[tokio::test]
async fn claude_duplex_transport_two_turns_permissions_and_turn2_limit() {
    let dir = tempdir().unwrap();
    let script = dir.path().join("mock-claude.js");
    fs::write(
        &script,
        r#"
const rl = require('readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const msg = JSON.parse(line);
  if (msg.type === 'control_request') {
    process.stdout.write(JSON.stringify({ type: 'control_response', response: { subtype: 'success', request_id: msg.request_id } }) + '\n');
    return;
  }
  if (msg.type === 'control_response') {
    const decision = msg.response.response.behavior;
    process.stdout.write(JSON.stringify({ type: 'stream_event', session_id: 'cs-1', event: { delta: { type: 'text_delta', text: 'PERM:' + decision } } }) + '\n');
    process.stdout.write(JSON.stringify({ type: 'result', session_id: 'cs-1', is_error: false }) + '\n');
    return;
  }
  if (msg.type === 'user') {
    const text = msg.message.content;
    if (text === 'ask-bash') {
      process.stdout.write(JSON.stringify({ type: 'control_request', request_id: 'perm-1', request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { cmd: 'ls' } } }) + '\n');
      return;
    }
    process.stdout.write(JSON.stringify({ type: 'result', origin: { kind: 'task-notification' } }) + '\n');
    process.stdout.write(JSON.stringify({ type: 'stream_event', session_id: 'cs-1', event: { delta: { type: 'text_delta', text: 'ECHO:' + text } } }) + '\n');
    process.stdout.write(JSON.stringify({ type: 'result', session_id: 'cs-1', is_error: false }) + '\n');
  }
});
"#,
    )
    .unwrap();

    let resolved = ResolvedExecutable {
        executable: "node".into(),
        base_args: vec![script.to_string_lossy().into()],
        original_path: "node".into(),
    };
    let req = NormalizedRunRequest {
        cwd: dir.path().to_string_lossy().into(),
        permission_mode: PermissionMode::ReadOnly,
        ..Default::default()
    };
    let t = ClaudeDuplexTransport::spawn(&resolved, &req).unwrap();

    // Turn 1: ignores task-notification, streams delta, captures session_id.
    let ev1 = Arc::new(Mutex::new(Vec::new()));
    let ev1_c = ev1.clone();
    let out1 = t
        .execute_turn(WorkerTurnRequest {
            run_id: "r1".into(),
            session_id: "s1".into(),
            prompt: "hi".into(),
            model: None,
            permission_mode: PermissionMode::ReadOnly,
            timeout_ms: 5_000,
            on_event: Arc::new(move |e| ev1_c.lock().unwrap().push(e)),
        })
        .await;
    assert_eq!(out1.exit_code, 0);
    assert_eq!(out1.agent_session_id.as_deref(), Some("cs-1"));
    assert!(ev1
        .lock()
        .unwrap()
        .iter()
        .any(|e| matches!(e, AgentStreamEvent::Delta { text } if text == "ECHO:hi")));

    // Turn 2: Bash permission request denied in read-only mode.
    let ev2 = Arc::new(Mutex::new(Vec::new()));
    let ev2_c = ev2.clone();
    let out2 = t
        .execute_turn(WorkerTurnRequest {
            run_id: "r2".into(),
            session_id: "s1".into(),
            prompt: "ask-bash".into(),
            model: None,
            permission_mode: PermissionMode::ReadOnly,
            timeout_ms: 5_000,
            on_event: Arc::new(move |e| ev2_c.lock().unwrap().push(e)),
        })
        .await;
    assert_eq!(out2.exit_code, 0);
    assert!(ev2
        .lock()
        .unwrap()
        .iter()
        .any(|e| matches!(e, AgentStreamEvent::Delta { text } if text == "PERM:deny")));

    // Dynamic config update succeeds.
    assert!(
        t.update_config(WorkerDynamicConfig {
            permission_mode: Some(PermissionMode::WorkspaceWrite),
            model: Some("claude-sonnet-4".into()),
        })
        .await
    );

    // Turn 3 with >128 KiB prompt triggers recycle guard.
    let out3 = t
        .execute_turn(WorkerTurnRequest {
            run_id: "r3".into(),
            session_id: "s1".into(),
            prompt: "x".repeat(CLAUDE_TURN2_STDIN_LIMIT_BYTES + 1),
            model: None,
            permission_mode: PermissionMode::WorkspaceWrite,
            timeout_ms: 5_000,
            on_event: Arc::new(|_| {}),
        })
        .await;
    assert!(out3.recycle);
    assert!(out3.crashed);

    t.close().await;
}

#[tokio::test]
async fn acp_and_codex_app_server_mock_transports_stream_cleanly() {
    let dir = tempdir().unwrap();

    // Mock ACP v1 server (replaces `acp` arg via node script).
    let acp_script = dir.path().join("mock-acp.js");
    fs::write(
        &acp_script,
        r#"
const rl = require('readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { protocolVersion: 1, agentCapabilities: {} } }) + '\n');
  } else if (m.method === 'session/new') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { sessionId: 'acp-9' } }) + '\n');
  } else if (m.method === 'session/set_model') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }) + '\n');
  } else if (m.method === 'session/prompt') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'session/update', params: { update: { sessionUpdate: 'agent_message_chunk', content: { text: 'ACP-OK' } } } }) + '\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { stopReason: 'end_turn' } }) + '\n');
  }
});
"#,
    )
    .unwrap();
    let acp_resolved = ResolvedExecutable {
        executable: "node".into(),
        base_args: vec![acp_script.to_string_lossy().into()],
        original_path: "node".into(),
    };
    let acp = AcpWorkerTransport::spawn(
        "copilot",
        &acp_resolved,
        None,
        dir.path().to_string_lossy().into(),
        Some("gpt-5".into()),
        vec![],
        None,
        "0.2.2",
    )
    .await
    .unwrap();
    let acp_ev = Arc::new(Mutex::new(Vec::new()));
    let acp_ev_c = acp_ev.clone();
    let acp_out = acp
        .execute_turn(WorkerTurnRequest {
            run_id: "a1".into(),
            session_id: "s1".into(),
            prompt: "hi".into(),
            model: None,
            permission_mode: PermissionMode::Default,
            timeout_ms: 5_000,
            on_event: Arc::new(move |e| acp_ev_c.lock().unwrap().push(e)),
        })
        .await;
    assert_eq!(acp_out.exit_code, 0);
    assert_eq!(acp_out.agent_session_id.as_deref(), Some("acp-9"));
    assert!(acp_ev
        .lock()
        .unwrap()
        .iter()
        .any(|e| matches!(e, AgentStreamEvent::Delta { text } if text == "ACP-OK")));
    acp.close().await;

    // Mock Codex app-server.
    let codex_script = dir.path().join("mock-codex.js");
    fs::write(
        &codex_script,
        r#"
const rl = require('readline').createInterface({ input: process.stdin });
rl.on('line', (line) => {
  const m = JSON.parse(line);
  if (m.method === 'initialize') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: {} }) + '\n');
  } else if (m.method === 'thread/start') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { thread: { id: 'thr-1' } } }) + '\n');
  } else if (m.method === 'turn/start') {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: m.id, result: { turn: { id: 'trn-1' } } }) + '\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'item/agentMessage/delta', params: { delta: 'CODEX-OK' } }) + '\n');
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'turn/completed', params: { turn: { status: 'completed' } } }) + '\n');
  }
});
"#,
    )
    .unwrap();
    let codex_resolved = ResolvedExecutable {
        executable: "node".into(),
        base_args: vec![codex_script.to_string_lossy().into()],
        original_path: "node".into(),
    };
    let codex = CodexAppServerTransport::spawn(
        &codex_resolved,
        &dir.path().to_string_lossy(),
        None,
        None,
        "0.2.2",
    )
    .await
    .unwrap();
    let cx_ev = Arc::new(Mutex::new(Vec::new()));
    let cx_ev_c = cx_ev.clone();
    let cx_out = codex
        .execute_turn(WorkerTurnRequest {
            run_id: "c1".into(),
            session_id: "s1".into(),
            prompt: "hi".into(),
            model: None,
            permission_mode: PermissionMode::Default,
            timeout_ms: 5_000,
            on_event: Arc::new(move |e| cx_ev_c.lock().unwrap().push(e)),
        })
        .await;
    assert_eq!(cx_out.exit_code, 0);
    assert_eq!(cx_out.agent_session_id.as_deref(), Some("thr-1"));
    assert!(cx_ev
        .lock()
        .unwrap()
        .iter()
        .any(|e| matches!(e, AgentStreamEvent::Delta { text } if text == "CODEX-OK")));
    codex.close().await;
}
