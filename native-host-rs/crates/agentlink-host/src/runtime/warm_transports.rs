use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agentlink_core::{AgentStreamEvent, ErrorCode, McpServerSpec, PermissionMode};
use serde_json::{json, Value};
use tokio::sync::oneshot;

use crate::mcp::{build_acp_mcp_servers_payload, AcpMcpCapabilities};
use crate::process::{
    PersistentProcess, PersistentSpawnSpec, MAX_STDIO_LINE_BYTES, PERSISTENT_TEARDOWN_GRACE_MS,
};
use crate::resolve_bin::ResolvedExecutable;
use crate::runtime::cli_adapters::{build_claude_persistent_args, create_parser_for_agent};
use crate::runtime::permissions::{PermissionBroker, PermissionDecisionRequest};
use crate::runtime::transports::{
    get_acp_launch_args, JsonRpcStdioClient, NotificationHandler, PendingRequests,
    ACP_CANCEL_GRACE_MS, ACP_PROTOCOL_VERSION,
};
use crate::runtime::worker_pool::{
    BoxFuture, EventCallback, WorkerDynamicConfig, WorkerTransport, WorkerTransportKind,
    WorkerTurnOutcome, WorkerTurnRequest,
};
use crate::runtime::{LineStreamParser, NormalizedRunRequest};

pub const CLAUDE_TURN2_STDIN_LIMIT_BYTES: usize = 128 * 1024;
pub const CLAUDE_INTERRUPT_GRACE_MS: u64 = 2_000;
pub const CODEX_INTERRUPT_GRACE_MS: u64 = 2_000;

// ── 1. ClaudeDuplexTransport (stream-json bidirectional) ─────────────────────

struct ClaudeActiveTurn {
    run_id: String,
    parser: Box<dyn LineStreamParser>,
    on_event: EventCallback,
    cancelled: bool,
    timed_out: bool,
    tx: Option<oneshot::Sender<WorkerTurnOutcome>>,
}

struct ClaudeState {
    agent_session_id: Option<String>,
    permission_mode: PermissionMode,
    model: Option<String>,
    completed_turns: u64,
    active_turn: Option<ClaudeActiveTurn>,
    pending_controls: HashMap<String, oneshot::Sender<Result<Value, String>>>,
    tool_names: HashMap<String, String>,
}

pub struct ClaudeDuplexTransport {
    proc: Arc<PersistentProcess>,
    state: Arc<Mutex<ClaudeState>>,
    closed: Arc<AtomicBool>,
    ctl_seq: AtomicU64,
    allow_unsafe_modes: bool,
    allowed_tools: Vec<String>,
    disallowed_tools: Vec<String>,
}

impl ClaudeDuplexTransport {
    pub fn spawn(
        resolved: &ResolvedExecutable,
        req: &NormalizedRunRequest,
    ) -> std::io::Result<Arc<Self>> {
        let mut args = resolved.base_args.clone();
        args.extend(build_claude_persistent_args(req));
        let allowed_tools: Vec<String> = req
            .claude
            .as_ref()
            .and_then(|o| o.get("allowedTools"))
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect()
            })
            .unwrap_or_default();
        let disallowed_tools: Vec<String> = req
            .claude
            .as_ref()
            .and_then(|o| o.get("disallowedTools"))
            .and_then(Value::as_array)
            .map(|a| {
                a.iter()
                    .filter_map(Value::as_str)
                    .map(ToOwned::to_owned)
                    .collect()
            })
            .unwrap_or_default();

        let state = Arc::new(Mutex::new(ClaudeState {
            agent_session_id: req.agent_session_id.clone(),
            permission_mode: req.permission_mode,
            model: req.model.clone(),
            completed_turns: 0,
            active_turn: None,
            pending_controls: HashMap::new(),
            tool_names: HashMap::new(),
        }));
        let closed = Arc::new(AtomicBool::new(false));
        let proc_holder: Arc<Mutex<Option<Arc<PersistentProcess>>>> = Arc::new(Mutex::new(None));

        let state_out = state.clone();
        let proc_ref = proc_holder.clone();
        let allow_unsafe = req.allow_unsafe_modes;
        let allowed_c = allowed_tools.clone();
        let disallowed_c = disallowed_tools.clone();

        let state_err = state.clone();
        let proc = Arc::new(PersistentProcess::spawn(PersistentSpawnSpec {
            executable: resolved.executable.clone(),
            args,
            cwd: PathBuf::from(&req.cwd),
            env: HashMap::new(),
            max_line_bytes: MAX_STDIO_LINE_BYTES,
            graceful_shutdown_ms: PERSISTENT_TEARDOWN_GRACE_MS,
            on_stdout_line: Arc::new(move |line| {
                Self::handle_line(
                    &state_out,
                    &proc_ref,
                    allow_unsafe,
                    &allowed_c,
                    &disallowed_c,
                    &line,
                );
            }),
            on_stderr_line: Arc::new(move |line| {
                if !line.trim().is_empty() {
                    if let Ok(mut g) = state_err.lock() {
                        if let Some(turn) = g.active_turn.as_mut() {
                            let cb = turn.on_event.clone();
                            turn.parser.push_stderr_line(&line, &mut |ev| cb(ev));
                        }
                    }
                }
            }),
        })?);

        if let Ok(mut g) = proc_holder.lock() {
            *g = Some(proc.clone());
        }

        Ok(Arc::new(Self {
            proc,
            state,
            closed,
            ctl_seq: AtomicU64::new(1),
            allow_unsafe_modes: req.allow_unsafe_modes,
            allowed_tools,
            disallowed_tools,
        }))
    }

    fn handle_line(
        state: &Arc<Mutex<ClaudeState>>,
        proc_ref: &Arc<Mutex<Option<Arc<PersistentProcess>>>>,
        allow_unsafe: bool,
        allowed_tools: &[String],
        disallowed_tools: &[String],
        line: &str,
    ) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return;
        }
        let parsed = serde_json::from_str::<Value>(trimmed).ok();
        if let Some(ref obj) = parsed {
            if let Some(sid) = obj.get("session_id").and_then(Value::as_str) {
                if let Ok(mut g) = state.lock() {
                    g.agent_session_id = Some(sid.to_string());
                }
            }
            let typ = obj.get("type").and_then(Value::as_str).unwrap_or("");
            if typ == "control_response" {
                if let Some(resp) = obj.get("response").and_then(Value::as_object) {
                    if let Some(rid) = resp.get("request_id").and_then(Value::as_str) {
                        let tx = state
                            .lock()
                            .ok()
                            .and_then(|mut g| g.pending_controls.remove(rid));
                        if let Some(tx) = tx {
                            if resp.get("subtype").and_then(Value::as_str) == Some("error") {
                                let msg = resp
                                    .get("error")
                                    .and_then(Value::as_str)
                                    .unwrap_or("Control request failed")
                                    .to_string();
                                let _ = tx.send(Err(msg));
                            } else {
                                let _ = tx.send(Ok(Value::Object(resp.clone())));
                            }
                        }
                    }
                }
                return;
            }
            if typ == "control_request" {
                if let Some(req) = obj.get("request").and_then(Value::as_object) {
                    if req.get("subtype").and_then(Value::as_str) == Some("can_use_tool") {
                        let rid = obj
                            .get("request_id")
                            .and_then(Value::as_str)
                            .unwrap_or("")
                            .to_string();
                        let tool = req
                            .get("tool_name")
                            .and_then(Value::as_str)
                            .unwrap_or("tool")
                            .to_string();
                        let input = req.get("input").cloned().unwrap_or(Value::Null);
                        let summary = input.to_string().chars().take(200).collect::<String>();
                        let (pm, emit_cb) = state
                            .lock()
                            .ok()
                            .map(|g| {
                                (
                                    g.permission_mode,
                                    g.active_turn.as_ref().map(|t| t.on_event.clone()),
                                )
                            })
                            .unwrap_or((PermissionMode::ReadOnly, None));
                        let broker = PermissionBroker;
                        let decision = if let Some(cb) = emit_cb {
                            broker.decide(
                                &PermissionDecisionRequest {
                                    request_id: rid.clone(),
                                    tool,
                                    summary,
                                    permission_mode: pm,
                                    allow_unsafe_modes: allow_unsafe,
                                    allowed_tools: allowed_tools.to_vec(),
                                    disallowed_tools: disallowed_tools.to_vec(),
                                },
                                Some(&mut |ev| cb(ev)),
                            )
                        } else {
                            broker.decide::<fn(AgentStreamEvent)>(
                                &PermissionDecisionRequest {
                                    request_id: rid.clone(),
                                    tool,
                                    summary,
                                    permission_mode: pm,
                                    allow_unsafe_modes: allow_unsafe,
                                    allowed_tools: allowed_tools.to_vec(),
                                    disallowed_tools: disallowed_tools.to_vec(),
                                },
                                None,
                            )
                        };
                        let resp_payload = if decision.allow {
                            json!({
                                "type": "control_response",
                                "response": {
                                    "subtype": "success",
                                    "request_id": rid,
                                    "response": { "behavior": "allow", "updatedInput": input },
                                },
                            })
                        } else {
                            json!({
                                "type": "control_response",
                                "response": {
                                    "subtype": "success",
                                    "request_id": rid,
                                    "response": {
                                        "behavior": "deny",
                                        "message": decision.reason.unwrap_or_else(|| "Denied".into()),
                                    },
                                },
                            })
                        };
                        if let Some(p) = proc_ref.lock().ok().and_then(|g| g.clone()) {
                            tokio::spawn(async move {
                                let _ = p.write_line(&resp_payload.to_string()).await;
                            });
                        }
                        return;
                    }
                }
            }
            if typ == "result" {
                if obj
                    .get("origin")
                    .and_then(|o| o.get("kind"))
                    .and_then(Value::as_str)
                    == Some("task-notification")
                {
                    return;
                }
                let settled = {
                    let Ok(mut g) = state.lock() else {
                        return;
                    };
                    if let Some(mut turn) = g.active_turn.take() {
                        let cb = turn.on_event.clone();
                        turn.parser.push_stdout_line(line, &mut |ev| cb(ev));
                        g.completed_turns += 1;
                        let is_err = obj.get("is_error").and_then(Value::as_bool) == Some(true);
                        Some((
                            turn.tx,
                            WorkerTurnOutcome {
                                exit_code: if is_err { 1 } else { 0 },
                                timed_out: turn.timed_out,
                                cancelled: turn.cancelled,
                                crashed: false,
                                recycle: false,
                                error_message: None,
                                agent_session_id: g.agent_session_id.clone(),
                            },
                        ))
                    } else {
                        None
                    }
                };
                if let Some((Some(tx), outcome)) = settled {
                    let _ = tx.send(outcome);
                }
                return;
            }
        }

        if let Ok(mut g) = state.lock() {
            if let Some(turn) = g.active_turn.as_mut() {
                let cb = turn.on_event.clone();
                turn.parser.push_stdout_line(line, &mut |ev| cb(ev));
            }
            let _ = &g.tool_names;
        }
    }

    async fn send_control(&self, request: Value, prefix: &str) -> Result<Value, String> {
        if !self.is_alive() {
            return Err("Claude worker is not alive".into());
        }
        let seq = self.ctl_seq.fetch_add(1, Ordering::SeqCst);
        let req_id = format!("{prefix}_{seq}");
        let (tx, rx) = oneshot::channel();
        if let Ok(mut g) = self.state.lock() {
            g.pending_controls.insert(req_id.clone(), tx);
        }
        let payload = json!({
            "type": "control_request",
            "request_id": req_id,
            "request": request,
        });
        if let Err(err) = self.proc.write_line(&payload.to_string()).await {
            if let Ok(mut g) = self.state.lock() {
                g.pending_controls.remove(&req_id);
            }
            return Err(err);
        }
        match tokio::time::timeout(Duration::from_secs(3), rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err("Claude control channel closed".into()),
            Err(_) => {
                if let Ok(mut g) = self.state.lock() {
                    g.pending_controls.remove(&req_id);
                }
                Err("Claude control_request timed out".into())
            }
        }
    }
}

impl WorkerTransport for ClaudeDuplexTransport {
    fn kind(&self) -> WorkerTransportKind {
        WorkerTransportKind::StreamJson
    }

    fn pid(&self) -> Option<u32> {
        self.proc.pid
    }

    fn agent_session_id(&self) -> Option<String> {
        self.state
            .lock()
            .ok()
            .and_then(|g| g.agent_session_id.clone())
    }

    fn is_alive(&self) -> bool {
        !self.closed.load(Ordering::SeqCst) && !self.proc.is_exited()
    }

    fn execute_turn<'a>(&'a self, req: WorkerTurnRequest) -> BoxFuture<'a, WorkerTurnOutcome> {
        Box::pin(async move {
            let _ = (
                self.allow_unsafe_modes,
                &self.allowed_tools,
                &self.disallowed_tools,
            );
            if !self.is_alive() {
                return WorkerTurnOutcome {
                    exit_code: 1,
                    crashed: true,
                    error_message: Some("Claude worker is not alive".into()),
                    agent_session_id: self.agent_session_id(),
                    ..Default::default()
                };
            }
            let completed = self.state.lock().map(|g| g.completed_turns).unwrap_or(0);
            if completed >= 1 && req.prompt.len() > CLAUDE_TURN2_STDIN_LIMIT_BYTES {
                return WorkerTurnOutcome {
                    exit_code: 1,
                    crashed: true,
                    recycle: true,
                    error_message: Some(format!(
                        "Turn-2+ prompt exceeds {CLAUDE_TURN2_STDIN_LIMIT_BYTES} bytes; recycling worker with --resume"
                    )),
                    agent_session_id: self.agent_session_id(),
                    ..Default::default()
                };
            }

            let (tx, mut rx) = oneshot::channel();
            {
                let Ok(mut g) = self.state.lock() else {
                    return WorkerTurnOutcome {
                        exit_code: 1,
                        crashed: true,
                        ..Default::default()
                    };
                };
                g.permission_mode = req.permission_mode;
                g.active_turn = Some(ClaudeActiveTurn {
                    run_id: req.run_id.clone(),
                    parser: create_parser_for_agent("claude", &req.session_id),
                    on_event: req.on_event,
                    cancelled: false,
                    timed_out: false,
                    tx: Some(tx),
                });
            }

            let user_msg = json!({
                "type": "user",
                "message": { "role": "user", "content": req.prompt },
            });
            if let Err(err) = self.proc.write_line(&user_msg.to_string()).await {
                if let Ok(mut g) = self.state.lock() {
                    g.active_turn = None;
                }
                return WorkerTurnOutcome {
                    exit_code: 1,
                    crashed: true,
                    error_message: Some(err),
                    agent_session_id: self.agent_session_id(),
                    ..Default::default()
                };
            }

            match tokio::time::timeout(Duration::from_millis(req.timeout_ms), &mut rx).await {
                Ok(Ok(outcome)) => outcome,
                Ok(Err(_)) => WorkerTurnOutcome {
                    exit_code: 1,
                    crashed: true,
                    agent_session_id: self.agent_session_id(),
                    ..Default::default()
                },
                Err(_) => {
                    if let Ok(mut g) = self.state.lock() {
                        if let Some(t) = g.active_turn.as_mut() {
                            t.timed_out = true;
                        }
                    }
                    let _ = self.cancel_turn(&req.run_id).await;
                    tokio::time::timeout(Duration::from_millis(CLAUDE_INTERRUPT_GRACE_MS), rx)
                        .await
                        .ok()
                        .and_then(Result::ok)
                        .unwrap_or(WorkerTurnOutcome {
                            exit_code: 1,
                            timed_out: true,
                            crashed: true,
                            agent_session_id: self.agent_session_id(),
                            ..Default::default()
                        })
                }
            }
        })
    }

    fn cancel_turn<'a>(&'a self, run_id: &'a str) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            let matches = self
                .state
                .lock()
                .ok()
                .and_then(|mut g| {
                    let t = g.active_turn.as_mut()?;
                    if t.run_id != run_id {
                        return None;
                    }
                    t.cancelled = true;
                    Some(())
                })
                .is_some();
            if !matches {
                return false;
            }
            if self
                .send_control(json!({ "subtype": "interrupt" }), "int")
                .await
                .is_ok()
            {
                return true;
            }
            self.proc.kill();
            false
        })
    }

    fn update_config<'a>(&'a self, update: WorkerDynamicConfig) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            if !self.is_alive() {
                return false;
            }
            if let Some(mode) = update.permission_mode {
                let mapped = match mode {
                    PermissionMode::WorkspaceWrite => "acceptEdits",
                    PermissionMode::Default => "default",
                    PermissionMode::ReadOnly => "plan",
                };
                if self
                    .send_control(
                        json!({ "subtype": "set_permission_mode", "mode": mapped }),
                        "cfg",
                    )
                    .await
                    .is_err()
                {
                    return false;
                }
                if let Ok(mut g) = self.state.lock() {
                    g.permission_mode = mode;
                }
            }
            if let Some(model) = update.model {
                if self
                    .send_control(json!({ "subtype": "set_model", "model": model }), "cfg")
                    .await
                    .is_err()
                {
                    return false;
                }
                if let Ok(mut g) = self.state.lock() {
                    g.model = Some(model);
                }
            }
            true
        })
    }

    fn close<'a>(&'a self) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            self.closed.store(true, Ordering::SeqCst);
            let _ = self.proc.shutdown(None).await;
        })
    }
}

// ── 2. AcpWorkerTransport (JSON-RPC 2.0 ACP v1) ──────────────────────────────

struct AcpActiveTurn {
    run_id: String,
    cancelled: bool,
    on_event: EventCallback,
}

pub struct AcpWorkerTransport {
    client: Arc<JsonRpcStdioClient>,
    proc: Arc<PersistentProcess>,
    cwd: String,
    mcp_specs: Vec<McpServerSpec>,
    state: Arc<Mutex<AcpState>>,
    closed: Arc<AtomicBool>,
}

struct AcpState {
    agent_session_id: Option<String>,
    model: Option<String>,
    mute_updates: bool,
    active_turn: Option<AcpActiveTurn>,
    tool_names: HashMap<String, String>,
}

impl AcpWorkerTransport {
    #[allow(clippy::too_many_arguments)]
    pub async fn spawn(
        agent_id: &str,
        resolved: &ResolvedExecutable,
        help_text: Option<&str>,
        cwd: String,
        model: Option<String>,
        mcp_specs: Vec<McpServerSpec>,
        agent_session_id: Option<String>,
        client_version: &str,
    ) -> Result<Arc<Self>, String> {
        let acp_args = get_acp_launch_args(agent_id, help_text)
            .ok_or_else(|| format!("Agent '{agent_id}' has no ACP launch mode"))?;
        let mut args = resolved.base_args.clone();
        for a in acp_args {
            args.push(a.to_string());
        }

        let state = Arc::new(Mutex::new(AcpState {
            agent_session_id,
            model,
            mute_updates: false,
            active_turn: None,
            tool_names: HashMap::new(),
        }));
        let pending_holder: Arc<Mutex<Option<PendingRequests>>> = Arc::new(Mutex::new(None));
        let state_note = state.clone();
        let notify: NotificationHandler = Arc::new(move |method, params| {
            Self::handle_notification(&state_note, &method, &params);
        });
        let p_out = pending_holder.clone();

        let proc = Arc::new(
            PersistentProcess::spawn(PersistentSpawnSpec {
                executable: resolved.executable.clone(),
                args,
                cwd: PathBuf::from(&cwd),
                env: HashMap::new(),
                max_line_bytes: MAX_STDIO_LINE_BYTES,
                graceful_shutdown_ms: PERSISTENT_TEARDOWN_GRACE_MS,
                on_stdout_line: Arc::new(move |line| {
                    if let Some(pending) = p_out.lock().ok().and_then(|g| g.clone()) {
                        JsonRpcStdioClient::dispatch_line(&pending, &line, &notify);
                    }
                }),
                on_stderr_line: Arc::new(|_| {}),
            })
            .map_err(|e| e.to_string())?,
        );

        let (client, pending) = JsonRpcStdioClient::new(proc.clone());
        if let Ok(mut g) = pending_holder.lock() {
            *g = Some(pending);
        }
        let transport = Arc::new(Self {
            client: Arc::new(client),
            proc,
            cwd,
            mcp_specs,
            state,
            closed: Arc::new(AtomicBool::new(false)),
        });
        transport.initialize(client_version).await?;
        Ok(transport)
    }

    async fn initialize(&self, client_version: &str) -> Result<(), String> {
        let init_res = self
            .client
            .request(
                "initialize",
                json!({
                    "protocolVersion": ACP_PROTOCOL_VERSION,
                    "clientInfo": { "name": "agentlink", "version": client_version },
                    "clientCapabilities": {},
                }),
                Duration::from_secs(15),
            )
            .await
            .map_err(|e| e.message)?;

        let caps = init_res.get("agentCapabilities").and_then(Value::as_object);
        let mcp_caps = caps
            .and_then(|c| c.get("mcpCapabilities"))
            .map(|mc| AcpMcpCapabilities {
                http: mc.get("http").and_then(Value::as_bool) == Some(true),
                sse: mc.get("sse").and_then(Value::as_bool) == Some(true),
            });
        let mcp_servers = build_acp_mcp_servers_payload(&self.mcp_specs, mcp_caps);
        let can_resume = caps
            .and_then(|c| c.get("sessionCapabilities"))
            .and_then(|sc| sc.get("resume"))
            .is_some_and(|v| !v.is_null() && v.as_bool() != Some(false));
        let can_load = caps
            .and_then(|c| c.get("loadSession"))
            .and_then(Value::as_bool)
            == Some(true);
        let existing_sid = self.agent_session_id();

        let session_res = if let Some(sid) = existing_sid.as_deref().filter(|_| can_resume) {
            self.client
                .request(
                    "session/resume",
                    json!({ "sessionId": sid, "cwd": self.cwd, "mcpServers": mcp_servers }),
                    Duration::from_secs(15),
                )
                .await
        } else if let Some(sid) = existing_sid.as_deref().filter(|_| can_load) {
            if let Ok(mut g) = self.state.lock() {
                g.mute_updates = true;
            }
            let r = self
                .client
                .request(
                    "session/load",
                    json!({ "sessionId": sid, "cwd": self.cwd, "mcpServers": mcp_servers }),
                    Duration::from_secs(15),
                )
                .await;
            if let Ok(mut g) = self.state.lock() {
                g.mute_updates = false;
            }
            r
        } else {
            self.client
                .request(
                    "session/new",
                    json!({ "cwd": self.cwd, "mcpServers": mcp_servers }),
                    Duration::from_secs(15),
                )
                .await
        }
        .map_err(|e| e.message)?;

        let new_sid = session_res
            .get("sessionId")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .or(existing_sid)
            .ok_or_else(|| "ACP session/new did not return sessionId".to_string())?;
        let desired_model = self.state.lock().ok().and_then(|g| g.model.clone());
        if let Ok(mut g) = self.state.lock() {
            g.agent_session_id = Some(new_sid.clone());
        }
        if let Some(m) = desired_model {
            let _ = self
                .client
                .request(
                    "session/set_model",
                    json!({ "sessionId": new_sid, "modelId": m }),
                    Duration::from_secs(5),
                )
                .await;
        }
        Ok(())
    }

    fn handle_notification(state: &Arc<Mutex<AcpState>>, method: &str, params: &Value) {
        if method != "session/update" {
            return;
        }
        let Ok(mut g) = state.lock() else {
            return;
        };
        if g.mute_updates {
            return;
        }
        let Some(emit) = g.active_turn.as_ref().map(|t| t.on_event.clone()) else {
            return;
        };
        let update = params.get("update").unwrap_or(params);
        let kind = update
            .get("sessionUpdate")
            .and_then(Value::as_str)
            .unwrap_or("");
        match kind {
            "agent_message_chunk" => {
                if let Some(t) = update
                    .get("content")
                    .and_then(|c| c.as_str().or_else(|| c.get("text")?.as_str()))
                {
                    emit(AgentStreamEvent::Delta { text: t.into() });
                }
            }
            "agent_thought_chunk" => {
                if let Some(t) = update
                    .get("content")
                    .and_then(|c| c.as_str().or_else(|| c.get("text")?.as_str()))
                {
                    emit(AgentStreamEvent::Thinking { text: t.into() });
                }
            }
            "tool_call" => {
                let tid = update
                    .get("toolCallId")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                let name = update
                    .get("title")
                    .or_else(|| update.get("name"))
                    .and_then(Value::as_str)
                    .unwrap_or("tool");
                if let Some(ref id) = tid {
                    g.tool_names.insert(id.clone(), name.into());
                }
                emit(AgentStreamEvent::ToolUse {
                    name: name.into(),
                    tool_use_id: tid,
                    summary: None,
                    input: update.get("rawInput").cloned(),
                });
            }
            "tool_call_update" => {
                let status = update.get("status").and_then(Value::as_str).unwrap_or("");
                if matches!(status, "completed" | "failed") {
                    let tid = update
                        .get("toolCallId")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    let name = tid
                        .as_ref()
                        .and_then(|id| g.tool_names.get(id))
                        .cloned()
                        .unwrap_or_else(|| "tool".into());
                    emit(AgentStreamEvent::ToolResult {
                        name,
                        tool_use_id: tid,
                        ok: status == "completed",
                        summary: None,
                        output: None,
                    });
                }
            }
            _ => {}
        }
    }
}

impl WorkerTransport for AcpWorkerTransport {
    fn kind(&self) -> WorkerTransportKind {
        WorkerTransportKind::Acp
    }

    fn pid(&self) -> Option<u32> {
        self.proc.pid
    }

    fn agent_session_id(&self) -> Option<String> {
        self.state
            .lock()
            .ok()
            .and_then(|g| g.agent_session_id.clone())
    }

    fn is_alive(&self) -> bool {
        !self.closed.load(Ordering::SeqCst) && !self.proc.is_exited()
    }

    fn execute_turn<'a>(&'a self, req: WorkerTurnRequest) -> BoxFuture<'a, WorkerTurnOutcome> {
        Box::pin(async move {
            let Some(sid) = self.agent_session_id() else {
                return WorkerTurnOutcome {
                    exit_code: 1,
                    crashed: true,
                    error_message: Some("ACP worker not initialized".into()),
                    ..Default::default()
                };
            };
            let cb = req.on_event.clone();
            if let Ok(mut g) = self.state.lock() {
                g.active_turn = Some(AcpActiveTurn {
                    run_id: req.run_id.clone(),
                    cancelled: false,
                    on_event: req.on_event,
                });
            }
            cb(AgentStreamEvent::Session {
                session_id: req.session_id,
                agent_session_id: sid.clone(),
            });

            let res = self
                .client
                .request(
                    "session/prompt",
                    json!({
                        "sessionId": sid,
                        "prompt": [{ "type": "text", "text": req.prompt }],
                    }),
                    Duration::from_millis(req.timeout_ms),
                )
                .await;

            let was_cancelled = self
                .state
                .lock()
                .ok()
                .and_then(|mut g| g.active_turn.take().map(|t| t.cancelled))
                .unwrap_or(false);

            match res {
                Ok(val) => {
                    let stop_reason = val
                        .get("stopReason")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    cb(AgentStreamEvent::ResultMeta {
                        total_cost_usd: None,
                        num_turns: None,
                        usage: None,
                        stop_reason: stop_reason.clone(),
                        is_error: Some(false),
                        structured_output: None,
                        permission_denials: None,
                    });
                    WorkerTurnOutcome {
                        exit_code: 0,
                        cancelled: was_cancelled || stop_reason.as_deref() == Some("cancelled"),
                        agent_session_id: Some(sid),
                        ..Default::default()
                    }
                }
                Err(err) => {
                    let timed_out = err.message.contains("timed out");
                    if !was_cancelled {
                        cb(AgentStreamEvent::Error {
                            code: if timed_out {
                                ErrorCode::Timeout
                            } else {
                                ErrorCode::ExecFailed
                            },
                            message: err.message.clone(),
                        });
                    }
                    WorkerTurnOutcome {
                        exit_code: 1,
                        timed_out,
                        cancelled: was_cancelled,
                        crashed: !self.is_alive(),
                        error_message: Some(err.message),
                        agent_session_id: Some(sid),
                        ..Default::default()
                    }
                }
            }
        })
    }

    fn cancel_turn<'a>(&'a self, run_id: &'a str) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            let sid = self.state.lock().ok().and_then(|mut g| {
                let t = g.active_turn.as_mut()?;
                if t.run_id != run_id {
                    return None;
                }
                t.cancelled = true;
                g.agent_session_id.clone()
            });
            let Some(sid) = sid else {
                return false;
            };
            let _ = self
                .client
                .notify("session/cancel", json!({ "sessionId": sid }))
                .await;
            tokio::time::sleep(Duration::from_millis(ACP_CANCEL_GRACE_MS.min(50))).await;
            self.is_alive()
        })
    }

    fn update_config<'a>(&'a self, update: WorkerDynamicConfig) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            let Some(sid) = self.agent_session_id() else {
                return false;
            };
            if let Some(m) = update.model {
                if self
                    .client
                    .request(
                        "session/set_model",
                        json!({ "sessionId": sid, "modelId": m }),
                        Duration::from_secs(5),
                    )
                    .await
                    .is_err()
                {
                    return false;
                }
                if let Ok(mut g) = self.state.lock() {
                    g.model = Some(m);
                }
            }
            true
        })
    }

    fn close<'a>(&'a self) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            self.closed.store(true, Ordering::SeqCst);
            let _ = self.client.shutdown(None).await;
        })
    }
}

// ── 3. CodexAppServerTransport (JSON-RPC 2.0) ────────────────────────────────

struct CodexTurnState {
    run_id: String,
    turn_id: Option<String>,
    saw_delta: bool,
    saw_reasoning: bool,
    cancelled: bool,
    on_event: EventCallback,
    tx: Option<oneshot::Sender<WorkerTurnOutcome>>,
}

struct CodexState {
    thread_id: Option<String>,
    active_turn: Option<CodexTurnState>,
}

pub struct CodexAppServerTransport {
    client: Arc<JsonRpcStdioClient>,
    proc: Arc<PersistentProcess>,
    state: Arc<Mutex<CodexState>>,
    closed: Arc<AtomicBool>,
}

impl CodexAppServerTransport {
    pub async fn spawn(
        resolved: &ResolvedExecutable,
        cwd: &str,
        model: Option<&str>,
        thread_id: Option<String>,
        client_version: &str,
    ) -> Result<Arc<Self>, String> {
        let mut args = resolved.base_args.clone();
        args.push("app-server".into());

        let state = Arc::new(Mutex::new(CodexState {
            thread_id,
            active_turn: None,
        }));
        let pending_holder: Arc<Mutex<Option<PendingRequests>>> = Arc::new(Mutex::new(None));
        let st_note = state.clone();
        let notify: NotificationHandler = Arc::new(move |method, params| {
            Self::handle_notification(&st_note, &method, &params);
        });
        let p_out = pending_holder.clone();

        let proc = Arc::new(
            PersistentProcess::spawn(PersistentSpawnSpec {
                executable: resolved.executable.clone(),
                args,
                cwd: PathBuf::from(cwd),
                env: HashMap::new(),
                max_line_bytes: MAX_STDIO_LINE_BYTES,
                graceful_shutdown_ms: PERSISTENT_TEARDOWN_GRACE_MS,
                on_stdout_line: Arc::new(move |line| {
                    if let Some(pending) = p_out.lock().ok().and_then(|g| g.clone()) {
                        JsonRpcStdioClient::dispatch_line(&pending, &line, &notify);
                    }
                }),
                on_stderr_line: Arc::new(|_| {}),
            })
            .map_err(|e| e.to_string())?,
        );
        let (client, pending) = JsonRpcStdioClient::new(proc.clone());
        if let Ok(mut g) = pending_holder.lock() {
            *g = Some(pending);
        }
        let client = Arc::new(client);
        client
            .request(
                "initialize",
                json!({ "clientInfo": { "name": "agentlink", "version": client_version } }),
                Duration::from_secs(15),
            )
            .await
            .map_err(|e| e.message)?;
        let _ = client.notify("initialized", json!({})).await;

        let existing_tid = state.lock().ok().and_then(|g| g.thread_id.clone());
        let res = if let Some(tid) = existing_tid.clone() {
            client
                .request(
                    "thread/resume",
                    json!({ "threadId": tid, "cwd": cwd }),
                    Duration::from_secs(15),
                )
                .await
                .map_err(|e| e.message)?
        } else {
            let mut params = json!({ "cwd": cwd });
            if let Some(m) = model {
                params["model"] = Value::String(m.into());
            }
            client
                .request("thread/start", params, Duration::from_secs(15))
                .await
                .map_err(|e| e.message)?
        };
        let resolved_tid = res
            .get("thread")
            .and_then(|t| t.get("id"))
            .or_else(|| res.get("threadId"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .or(existing_tid)
            .ok_or_else(|| "Codex thread/start did not return thread id".to_string())?;
        if let Ok(mut g) = state.lock() {
            g.thread_id = Some(resolved_tid);
        }

        Ok(Arc::new(Self {
            client,
            proc,
            state,
            closed: Arc::new(AtomicBool::new(false)),
        }))
    }

    fn handle_notification(state: &Arc<Mutex<CodexState>>, method: &str, p: &Value) {
        let mut g = match state.lock() {
            Ok(g) => g,
            Err(_) => return,
        };
        if method == "item/agentMessage/delta" {
            if let Some(d) = p.get("delta").and_then(Value::as_str) {
                if let Some(t) = g.active_turn.as_mut() {
                    t.saw_delta = true;
                    (t.on_event)(AgentStreamEvent::Delta { text: d.into() });
                }
            }
        } else if method == "item/reasoning/textDelta"
            || method == "item/reasoning/summaryTextDelta"
        {
            if let Some(d) = p.get("delta").and_then(Value::as_str) {
                if let Some(t) = g.active_turn.as_mut() {
                    t.saw_reasoning = true;
                    (t.on_event)(AgentStreamEvent::Thinking { text: d.into() });
                }
            }
        } else if method == "turn/completed" {
            let status = p
                .get("turn")
                .and_then(|t| t.get("status"))
                .or_else(|| p.get("status"))
                .and_then(Value::as_str)
                .unwrap_or("completed");
            let is_err = status == "failed";
            let tid = g.thread_id.clone();
            if let Some(turn) = g.active_turn.take() {
                (turn.on_event)(AgentStreamEvent::ResultMeta {
                    total_cost_usd: None,
                    num_turns: None,
                    usage: None,
                    stop_reason: None,
                    is_error: Some(is_err),
                    structured_output: None,
                    permission_denials: None,
                });
                if let Some(tx) = turn.tx {
                    let _ = tx.send(WorkerTurnOutcome {
                        exit_code: if is_err { 1 } else { 0 },
                        cancelled: turn.cancelled,
                        agent_session_id: tid,
                        ..Default::default()
                    });
                }
            }
        }
    }
}

impl WorkerTransport for CodexAppServerTransport {
    fn kind(&self) -> WorkerTransportKind {
        WorkerTransportKind::AppServer
    }

    fn pid(&self) -> Option<u32> {
        self.proc.pid
    }

    fn agent_session_id(&self) -> Option<String> {
        self.state.lock().ok().and_then(|g| g.thread_id.clone())
    }

    fn is_alive(&self) -> bool {
        !self.closed.load(Ordering::SeqCst) && !self.proc.is_exited()
    }

    fn execute_turn<'a>(&'a self, req: WorkerTurnRequest) -> BoxFuture<'a, WorkerTurnOutcome> {
        Box::pin(async move {
            let Some(tid) = self.agent_session_id() else {
                return WorkerTurnOutcome {
                    exit_code: 1,
                    crashed: true,
                    error_message: Some("Codex app-server not initialized".into()),
                    ..Default::default()
                };
            };
            let (tx, rx) = oneshot::channel();
            let cb = req.on_event.clone();
            if let Ok(mut g) = self.state.lock() {
                g.active_turn = Some(CodexTurnState {
                    run_id: req.run_id.clone(),
                    turn_id: None,
                    saw_delta: false,
                    saw_reasoning: false,
                    cancelled: false,
                    on_event: req.on_event,
                    tx: Some(tx),
                });
            }
            cb(AgentStreamEvent::Session {
                session_id: req.session_id,
                agent_session_id: tid.clone(),
            });

            let start_res = self
                .client
                .request(
                    "turn/start",
                    json!({
                        "threadId": tid,
                        "input": [{ "type": "text", "text": req.prompt }],
                    }),
                    Duration::from_secs(15),
                )
                .await;
            match start_res {
                Ok(v) => {
                    let turn_id = v
                        .get("turn")
                        .and_then(|t| t.get("id"))
                        .or_else(|| v.get("turnId"))
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    if let Ok(mut g) = self.state.lock() {
                        if let Some(t) = g.active_turn.as_mut() {
                            t.turn_id = turn_id;
                        }
                    }
                }
                Err(e) => {
                    if let Ok(mut g) = self.state.lock() {
                        g.active_turn = None;
                    }
                    return WorkerTurnOutcome {
                        exit_code: 1,
                        crashed: !self.is_alive(),
                        error_message: Some(e.message),
                        agent_session_id: Some(tid),
                        ..Default::default()
                    };
                }
            }

            match tokio::time::timeout(Duration::from_millis(req.timeout_ms), rx).await {
                Ok(Ok(outcome)) => outcome,
                Ok(Err(_)) => WorkerTurnOutcome {
                    exit_code: 1,
                    crashed: true,
                    agent_session_id: Some(tid),
                    ..Default::default()
                },
                Err(_) => {
                    let _ = self.cancel_turn(&req.run_id).await;
                    WorkerTurnOutcome {
                        exit_code: 1,
                        timed_out: true,
                        agent_session_id: Some(tid),
                        ..Default::default()
                    }
                }
            }
        })
    }

    fn cancel_turn<'a>(&'a self, run_id: &'a str) -> BoxFuture<'a, bool> {
        Box::pin(async move {
            let ids = self.state.lock().ok().and_then(|mut g| {
                let tid = g.thread_id.clone()?;
                let t = g.active_turn.as_mut()?;
                if t.run_id != run_id {
                    return None;
                }
                t.cancelled = true;
                Some((tid, t.turn_id.clone()))
            });
            let Some((tid, turn_id)) = ids else {
                return false;
            };
            let _ = self
                .client
                .notify(
                    "turn/interrupt",
                    json!({ "threadId": tid, "turnId": turn_id }),
                )
                .await;
            tokio::time::sleep(Duration::from_millis(CODEX_INTERRUPT_GRACE_MS.min(50))).await;
            self.is_alive()
        })
    }

    fn close<'a>(&'a self) -> BoxFuture<'a, ()> {
        Box::pin(async move {
            self.closed.store(true, Ordering::SeqCst);
            let _ = self.client.shutdown(None).await;
        })
    }
}
