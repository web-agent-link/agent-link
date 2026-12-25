use std::collections::HashMap;
use std::fs;
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agentlink_core::ErrorCode;
use agentlink_host::coalescer::DeltaCoalescer;
use agentlink_host::process::{
    spawn_safe_process, LineScanner, PersistentProcess, PersistentSpawnSpec, SpawnSpec,
};
use agentlink_host::resolve_bin::{supports_claude_duplex_stream_json, unwrap_windows_shim};
use agentlink_host::scheduler::{
    find_git_root, QueueWaitReason, RunScheduler, SchedulerAcquireRequest,
};
use agentlink_host::security::SameCwdWritePolicy;
use serde_json::{json, Value};
use tempfile::tempdir;

#[test]
fn line_scanner_splits_strictly_on_lf_preserving_unicode_separators() {
    let mut scanner = LineScanner::new(64);
    let mut lines = Vec::new();
    let mut overflows = Vec::new();

    let payload = format!(
        "{{\"t\":\"a\u{2028}b\u{2029}c\"}}\r\n{}\nlast",
        "x".repeat(80)
    );
    scanner.push(payload.as_bytes(), &mut |l| lines.push(l), &mut |m| {
        overflows.push(m)
    });
    scanner.finish(&mut |l| lines.push(l));

    assert_eq!(lines.len(), 2);
    assert_eq!(lines[0], "{\"t\":\"a\u{2028}b\u{2029}c\"}");
    assert_eq!(lines[1], "last");
    assert_eq!(overflows, vec![64]);
}

#[test]
fn shim_unwrap_and_claude_duplex_detection() {
    let dir = tempdir().unwrap();
    let entry = dir.path().join("cli.js");
    fs::write(&entry, "// cli").unwrap();
    let ps1 = dir.path().join("fake.ps1");
    fs::write(&ps1, "& \"node$exe\" \"$basedir/cli.js\" $args\n").unwrap();

    let resolved = unwrap_windows_shim(&ps1);
    assert_eq!(
        resolved.base_args,
        vec![entry.to_string_lossy().to_string()]
    );
    assert!(resolved.executable.to_lowercase().contains("node"));

    let unparseable = dir.path().join("weird.ps1");
    fs::write(&unparseable, "Write-Host hi\n").unwrap();
    let fallback = unwrap_windows_shim(&unparseable);
    assert_eq!(fallback.executable, "powershell.exe");
    assert!(fallback.base_args.contains(&"-File".to_string()));

    assert!(supports_claude_duplex_stream_json(Some(
        "--input-format --output-format --permission-prompt-tool --include-partial-messages"
    )));
    assert!(!supports_claude_duplex_stream_json(Some("--input-format")));
    assert!(!supports_claude_duplex_stream_json(None));
}

#[test]
fn delta_coalescer_leading_edge_burst_switch_and_response_flush() {
    let clock = Arc::new(AtomicI64::new(1000));
    let clock_fn = clock.clone();
    let sent: Arc<Mutex<Vec<(String, Value)>>> = Arc::new(Mutex::new(Vec::new()));
    let sent_fn = sent.clone();

    let c = DeltaCoalescer::new(
        Some(16),
        Some(1024),
        Some(Arc::new(move || clock_fn.load(Ordering::SeqCst))),
        Arc::new(move |id, msg| sent_fn.lock().unwrap().push((id.to_string(), msg))),
    );

    // Leading-edge immediate flush (0ms TTFT).
    c.emit(
        "r1",
        json!({ "id": "r1", "kind": "event", "event": { "type": "delta", "text": "H" } }),
    );
    assert_eq!(sent.lock().unwrap().len(), 1);

    // Burst inside 16ms window buffers.
    clock.store(1004, Ordering::SeqCst);
    c.emit(
        "r1",
        json!({ "id": "r1", "kind": "event", "event": { "type": "delta", "text": "e" } }),
    );
    c.emit(
        "r1",
        json!({ "id": "r1", "kind": "event", "event": { "type": "delta", "text": "llo" } }),
    );
    assert_eq!(sent.lock().unwrap().len(), 1);
    assert_eq!(c.pending_stream_count(), 1);

    // Switching delta -> thinking flushes buffered delta first.
    c.emit(
        "r1",
        json!({ "id": "r1", "kind": "event", "event": { "type": "thinking", "text": "hmm" } }),
    );
    {
        let out = sent.lock().unwrap();
        assert_eq!(out.len(), 2);
        assert_eq!(out[1].1["event"]["type"], "delta");
        assert_eq!(out[1].1["event"]["text"], "ello");
    }

    // Final response flushes buffered thinking first.
    c.emit("r1", json!({ "id": "r1", "ok": true }));
    {
        let out = sent.lock().unwrap();
        assert_eq!(out.len(), 4);
        assert_eq!(out[2].1["event"]["type"], "thinking");
        assert_eq!(out[2].1["event"]["text"], "hmm");
        assert_eq!(out[3].1["ok"], true);
    }
    assert_eq!(c.pending_stream_count(), 0);
}

#[tokio::test]
async fn scheduler_limits_non_hol_wake_write_locks_and_cancel() {
    let dir = tempdir().unwrap();
    let repo = dir.path().join("repo");
    let sub_a = repo.join("a");
    let sub_b = repo.join("b");
    fs::create_dir_all(repo.join(".git")).unwrap();
    fs::create_dir_all(&sub_a).unwrap();
    fs::create_dir_all(&sub_b).unwrap();
    assert_eq!(find_git_root(&sub_a).as_deref(), Some(repo.as_path()));

    let sched = RunScheduler::new(2, Some(1), Some(8), SameCwdWritePolicy::Queue);
    let l1 = sched
        .acquire(
            SchedulerAcquireRequest {
                run_id: "r1".into(),
                host_req_id: "q1".into(),
                session_key: "s1".into(),
                origin_key: Some("o_0123456789abcdef".into()),
                agent_id: "claude".into(),
                cwd: sub_a.clone(),
                is_mutating: true,
                on_queued: None,
            },
            false,
        )
        .await
        .unwrap();

    // Same session rejected.
    let dup = sched
        .acquire(
            SchedulerAcquireRequest {
                run_id: "r_dup".into(),
                host_req_id: "q_dup".into(),
                session_key: "s1".into(),
                origin_key: None,
                agent_id: "codex".into(),
                cwd: dir.path().to_path_buf(),
                is_mutating: false,
                on_queued: None,
            },
            false,
        )
        .await;
    assert!(matches!(dup, Err(e) if e.code == ErrorCode::ConcurrencyLimit));

    // Mutating codex run in sibling subdir of same git repo must queue on cwd_write_lock.
    let reasons = Arc::new(Mutex::new(Vec::new()));
    let reasons_cb = reasons.clone();
    let sched_c = sched.clone();
    let sub_b_c = sub_b.clone();
    let blocked_task = tokio::spawn(async move {
        sched_c
            .acquire(
                SchedulerAcquireRequest {
                    run_id: "r2".into(),
                    host_req_id: "q2".into(),
                    session_key: "s2".into(),
                    origin_key: Some("o_0123456789abcdef".into()),
                    agent_id: "codex".into(),
                    cwd: sub_b_c,
                    is_mutating: true,
                    on_queued: Some(Arc::new(move |pos, r| {
                        reasons_cb.lock().unwrap().push((pos, r));
                    })),
                },
                false,
            )
            .await
    });
    tokio::time::sleep(Duration::from_millis(20)).await;
    assert_eq!(sched.queued_count(), 1);
    assert_eq!(reasons.lock().unwrap()[0].1, QueueWaitReason::CwdWriteLock);

    // Cancel by origin wakes & rejects r2 cleanly.
    let cancelled = sched.cancel_by_origin("o_0123456789abcdef");
    assert_eq!(cancelled, vec!["r2"]);
    let r2 = blocked_task.await.unwrap();
    assert!(matches!(r2, Err(e) if e.code == ErrorCode::UserCancelled));
    assert_eq!(sched.queued_count(), 0);

    // Reject policy errors immediately on write lock conflict.
    let sched_reject = RunScheduler::new(2, Some(2), Some(4), SameCwdWritePolicy::Reject);
    let _rl1 = sched_reject
        .acquire(
            SchedulerAcquireRequest {
                run_id: "x1".into(),
                host_req_id: "qx1".into(),
                session_key: "sx1".into(),
                origin_key: None,
                agent_id: "claude".into(),
                cwd: sub_a.clone(),
                is_mutating: true,
                on_queued: None,
            },
            false,
        )
        .await
        .unwrap();
    let rej = sched_reject
        .acquire(
            SchedulerAcquireRequest {
                run_id: "x2".into(),
                host_req_id: "qx2".into(),
                session_key: "sx2".into(),
                origin_key: None,
                agent_id: "codex".into(),
                cwd: sub_b.clone(),
                is_mutating: true,
                on_queued: None,
            },
            false,
        )
        .await;
    assert!(matches!(rej, Err(e) if e.code == ErrorCode::ConcurrencyLimit));

    drop(l1);
    assert_eq!(sched.active_count(), 0);
}

#[tokio::test]
async fn spawn_safe_and_persistent_process_round_trip_and_cancel() {
    let dir = tempdir().unwrap();

    // Persistent process echo round-trip via node.
    let out_lines = Arc::new(Mutex::new(Vec::new()));
    let out_cb = out_lines.clone();
    let proc = PersistentProcess::spawn(PersistentSpawnSpec {
        executable: "node".into(),
        args: vec![
            "-e".into(),
            "process.stdin.on('data', d => process.stdout.write('ECHO:' + d));".into(),
        ],
        cwd: dir.path().to_path_buf(),
        env: HashMap::new(),
        max_line_bytes: 1024 * 1024,
        graceful_shutdown_ms: 1000,
        on_stdout_line: Arc::new(move |l| out_cb.lock().unwrap().push(l)),
        on_stderr_line: Arc::new(|_| {}),
    })
    .unwrap();
    proc.write_line("hello-rust").await.unwrap();
    tokio::time::sleep(Duration::from_millis(80)).await;
    let code = proc.shutdown(Some(1000)).await;
    assert_eq!(code, 0);
    assert_eq!(out_lines.lock().unwrap().as_slice(), &["ECHO:hello-rust"]);

    // One-shot process cancel terminates promptly.
    let running = spawn_safe_process(SpawnSpec {
        executable: "node".into(),
        args: vec!["-e".into(), "setTimeout(() => {}, 30000);".into()],
        cwd: dir.path().to_path_buf(),
        stdin_text: None,
        env: HashMap::new(),
        timeout_ms: 30_000,
        max_line_bytes: 1024 * 1024,
        on_stdout_line: Arc::new(|_| {}),
        on_stderr_line: Arc::new(|_| {}),
    });
    tokio::time::sleep(Duration::from_millis(50)).await;
    running.cancel();
    let outcome = tokio::time::timeout(Duration::from_secs(5), running.done)
        .await
        .expect("cancel must terminate promptly")
        .unwrap();
    assert!(outcome.cancelled);
}
