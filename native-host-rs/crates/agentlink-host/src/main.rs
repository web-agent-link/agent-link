use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use agentlink_core::{NATIVE_HOST_NAME, PROTOCOL_VERSION};
use agentlink_host::coalescer::DeltaCoalescer;
use agentlink_host::doctor::{format_doctor_report, run_doctor_report};
use agentlink_host::logger::RotatingLogger;
use agentlink_host::protocol::{NativeFrameDecoder, NativeOutboundWriter, StdioSink};
use agentlink_host::router::{HostRouterOptions, NativeHostRouter, HOST_VERSION};
use agentlink_host::security::resolve_agentlink_home;
use agentlink_host::sessions::{now_epoch_ms, sweep_stale_session_dirs, DEFAULT_STALE_SESSION_MS};
use serde_json::{json, Map};
use tokio::io::AsyncReadExt;

#[tokio::main]
async fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();

    if args.iter().any(|a| a == "--version" || a == "-V") {
        println!("{NATIVE_HOST_NAME} {HOST_VERSION} ({PROTOCOL_VERSION})");
        return;
    }

    if args.iter().any(|a| a == "--help" || a == "-h") {
        println!(
            "agentlink-host {HOST_VERSION}\n\
             Usage:\n\
               agentlink-host                 Run Native Messaging host over stdio\n\
               agentlink-host --doctor        Run environment diagnostics\n\
               agentlink-host --doctor --json Print diagnostics as JSON\n\
               agentlink-host --version       Print version and exit\n\
               agentlink-host --help          Print this help and exit"
        );
        return;
    }

    let home = resolve_agentlink_home();
    if args.iter().any(|a| a == "--doctor") {
        let report = run_doctor_report(HOST_VERSION, &home).await;
        if args.iter().any(|a| a == "--json") {
            println!(
                "{}",
                serde_json::to_string_pretty(&report).unwrap_or_else(|_| "{}".into())
            );
        } else {
            println!("{}", format_doctor_report(&report));
        }
        return;
    }

    // All diagnostics go strictly to stderr / rotating log; stdout carries binary length-prefixed JSON only.
    let logger = RotatingLogger::default();
    let swept = sweep_stale_session_dirs(&home, DEFAULT_STALE_SESSION_MS, now_epoch_ms());
    if !swept.removed_dirs.is_empty() {
        logger.info(&format!(
            "swept {} stale session dir(s), pruned {} lock entry(s)",
            swept.removed_dirs.len(),
            swept.pruned_lock_entries
        ));
    }

    let writer = Arc::new(Mutex::new(NativeOutboundWriter::new(
        StdioSink(std::io::stdout()),
        None,
    )));
    let writer_for_coalescer = writer.clone();
    let coalescer = Arc::new(DeltaCoalescer::new(
        None,
        None,
        None,
        Arc::new(move |id, msg| {
            if let Ok(mut w) = writer_for_coalescer.lock() {
                let _ = w.write(id, &msg);
            }
        }),
    ));
    let coalescer_for_router = coalescer.clone();
    let router = Arc::new(NativeHostRouter::new(HostRouterOptions {
        agentlink_home: Some(home),
        default_cwd: None,
        config: None,
        logger: Some(logger.clone()),
        key_protector: None,
        send: Arc::new(move |id, msg| {
            coalescer_for_router.emit(id, msg);
        }),
    }));

    let idle_exit_ms: u64 = std::env::var("AGENTLINK_IDLE_EXIT_MS")
        .ok()
        .and_then(|s| s.parse().ok())
        .unwrap_or(0);
    let last_activity = Arc::new(Mutex::new(Instant::now()));

    let coalescer_tick = coalescer.clone();
    let router_tick = router.clone();
    let activity_tick = last_activity.clone();
    let logger_tick = logger.clone();
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(Duration::from_millis(8));
        loop {
            interval.tick().await;
            coalescer_tick.flush_due();
            if idle_exit_ms > 0
                && router_tick.active_run_count() == 0
                && router_tick.queued_run_count() == 0
                && activity_tick
                    .lock()
                    .map(|t| t.elapsed() >= Duration::from_millis(idle_exit_ms))
                    .unwrap_or(false)
            {
                logger_tick.info(&format!("idle exit after {idle_exit_ms}ms"));
                std::process::exit(0);
            }
        }
    });

    let mut decoder = NativeFrameDecoder::default();
    let mut stdin = tokio::io::stdin();
    let mut buf = vec![0u8; 64 * 1024];

    let exit_code = loop {
        match stdin.read(&mut buf).await {
            Ok(0) => break 0,
            Ok(n) => {
                if let Ok(mut t) = last_activity.lock() {
                    *t = Instant::now();
                }
                match decoder.push(&buf[..n]) {
                    Ok(messages) => {
                        for msg in messages {
                            let r = router.clone();
                            let l = logger.clone();
                            tokio::spawn(async move {
                                r.handle_message(msg).await;
                                let _ = &l;
                            });
                        }
                    }
                    Err(err) => {
                        logger.error(&format!("frame decode error: {err}"));
                        break 1;
                    }
                }
            }
            Err(err) => {
                logger.error(&format!("stdin read error: {err}"));
                break 1;
            }
        }
    };

    coalescer.flush(None);
    router.shutdown().await;
    let drain_count = writer.lock().map(|w| w.drain_count()).unwrap_or(0);
    let mut fields = Map::new();
    fields.insert("exitCode".into(), json!(exit_code));
    fields.insert("drainCount".into(), json!(drain_count));
    logger.metric("host_shutdown", fields);
    if let Ok(mut w) = writer.lock() {
        w.close();
    }
    std::process::exit(exit_code);
}
