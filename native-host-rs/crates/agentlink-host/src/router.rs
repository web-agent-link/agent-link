use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Instant, SystemTime, UNIX_EPOCH};

use agentlink_core::{
    is_origin_key, is_request_envelope, is_session_key, make_error, make_error_response,
    make_response, AgentInfo, AgentStreamEvent, ErrorCode, HealthInfo, McpServerSpec,
    PermissionMode, Scope, SkillBundle, MAX_PROMPT_BYTES, PROTOCOL_VERSION,
};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde_json::{json, Value};
use zeroize::Zeroizing;

use crate::keystore::{
    create_default_key_protector, decode_dek_base64, decode_wrapped_key_base64,
    normalize_vault_origin, vault_label_for_origin, KeyProtector,
};
use crate::logger::RotatingLogger;
use crate::mcp::{
    build_json_mcp_config_from_specs, McpManager, McpRegisterRequest, McpRemoveRequest,
};
use crate::process::{spawn_safe_process, RunningProcess, SpawnSpec, MAX_STDIO_LINE_BYTES};
use crate::resolve_bin::{supports_claude_duplex_stream_json, BinaryCache, ResolvedExecutable};
use crate::runtime::transports::{supports_acp_flag, supports_codex_app_server};
use crate::runtime::warm_transports::{
    AcpWorkerTransport, ClaudeDuplexTransport, CodexAppServerTransport,
};
use crate::runtime::worker_pool::{
    compute_worker_fingerprint, WorkerDynamicConfig, WorkerPool, WorkerState, WorkerTransport,
    WorkerTransportKind, WorkerTurnRequest,
};
use crate::runtime::{
    create_builtin_adapters, create_custom_adapters, AgentAdapterSpec, NormalizedRunRequest,
};
use crate::scheduler::{QueueWaitReason, RunScheduler, SchedulerAcquireRequest};
use crate::security::{
    derive_session_key, list_allowed_workspaces, load_host_config, resolve_agentlink_home,
    resolve_allowed_workspace, HostConfig, LockfileStore,
};
use crate::sessions::{SessionStore, SessionUpsertInput};
use crate::skills::{SkillManager, SkillRemoveRequest, SkillSyncRequest};
use crate::worktrees::WorktreeManager;

pub const HOST_VERSION: &str = env!("CARGO_PKG_VERSION");

pub type SendFn = Arc<dyn Fn(&str, Value) + Send + Sync>;

struct ActiveRunMeta {
    host_req_id: String,
    origin_key: Option<String>,
}

pub struct HostRouterOptions {
    pub agentlink_home: Option<PathBuf>,
    pub default_cwd: Option<String>,
    pub config: Option<HostConfig>,
    pub logger: Option<RotatingLogger>,
    pub key_protector: Option<Box<dyn KeyProtector>>,
    pub send: SendFn,
}

pub struct NativeHostRouter {
    pub agentlink_home: PathBuf,
    pub config: HostConfig,
    pub logger: RotatingLogger,
    pub binary_cache: Arc<BinaryCache>,
    pub adapters: HashMap<String, AgentAdapterSpec>,
    pub scheduler: RunScheduler,
    pub skill_manager: Mutex<SkillManager>,
    pub mcp_manager: McpManager,
    pub session_store: Mutex<SessionStore>,
    pub worktree_manager: WorktreeManager,
    pub worker_pool: Arc<WorkerPool>,
    pub key_protector: Box<dyn KeyProtector>,
    send: SendFn,
    active_runs: Mutex<HashMap<String, Arc<RunningProcess>>>,
    active_warm_runs: Mutex<HashMap<String, Arc<dyn WorkerTransport>>>,
    active_run_meta: Mutex<HashMap<String, ActiveRunMeta>>,
    pending_req_ids: Mutex<HashSet<String>>,
    cancelled_req_ids: Mutex<HashSet<String>>,
    run_seq: AtomicU64,
}

impl NativeHostRouter {
    pub fn new(opts: HostRouterOptions) -> Self {
        let agentlink_home = opts.agentlink_home.unwrap_or_else(resolve_agentlink_home);
        let default_cwd = opts.default_cwd.unwrap_or_else(|| {
            std::env::current_dir()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_else(|_| ".".into())
        });
        let config = opts
            .config
            .unwrap_or_else(|| load_host_config(&default_cwd, &agentlink_home));
        let logger = opts.logger.unwrap_or_default();
        let lockfile = LockfileStore::new(&agentlink_home);

        let mut adapters = HashMap::new();
        for a in create_builtin_adapters() {
            adapters.insert(a.id.clone(), a);
        }
        for a in create_custom_adapters(&config.custom_agents) {
            adapters.insert(a.id.clone(), a);
        }

        let scheduler = RunScheduler::new(
            config.max_concurrent_runs,
            Some(config.max_concurrent_per_agent),
            Some(config.max_queued_runs),
            config.same_cwd_write_policy,
        );

        let skill_manager = SkillManager::new(
            lockfile.clone(),
            agentlink_home.clone(),
            config.allowed_workspaces.clone(),
            None,
        );
        let mcp_manager = McpManager::new(lockfile, config.clone(), None);
        let session_store = SessionStore::new(&agentlink_home);
        let worktree_manager = WorktreeManager::new(&agentlink_home, None);
        let worker_pool = Arc::new(WorkerPool::new(
            config.max_warm_workers,
            config.worker_idle_ttl_ms,
        ));
        let key_protector = opts
            .key_protector
            .unwrap_or_else(create_default_key_protector);

        Self {
            agentlink_home,
            config,
            logger,
            binary_cache: Arc::new(BinaryCache::default()),
            adapters,
            scheduler,
            skill_manager: Mutex::new(skill_manager),
            mcp_manager,
            session_store: Mutex::new(session_store),
            worktree_manager,
            worker_pool,
            key_protector,
            send: opts.send,
            active_runs: Mutex::new(HashMap::new()),
            active_warm_runs: Mutex::new(HashMap::new()),
            active_run_meta: Mutex::new(HashMap::new()),
            pending_req_ids: Mutex::new(HashSet::new()),
            cancelled_req_ids: Mutex::new(HashSet::new()),
            run_seq: AtomicU64::new(1),
        }
    }

    pub fn active_run_count(&self) -> usize {
        let one_shot = self.active_runs.lock().map(|g| g.len()).unwrap_or(0);
        let warm = self.active_warm_runs.lock().map(|g| g.len()).unwrap_or(0);
        one_shot + warm
    }

    pub fn queued_run_count(&self) -> usize {
        self.scheduler.queued_count()
    }

    fn emit_resp(&self, id: &str, data: Value) {
        if let Ok(val) = serde_json::to_value(make_response(id, data)) {
            (self.send)(id, val);
        }
    }

    fn emit_err(&self, id: &str, code: ErrorCode, msg: impl Into<String>, retryable: bool) {
        if let Ok(val) =
            serde_json::to_value(make_error_response(id, make_error(code, msg, retryable)))
        {
            (self.send)(id, val);
        }
    }

    fn emit_event(&self, id: &str, event: AgentStreamEvent) {
        (self.send)(
            id,
            json!({
                "id": id,
                "kind": "event",
                "event": event,
            }),
        );
    }

    pub async fn shutdown(&self) {
        self.scheduler.cancel_all();
        let runs: Vec<Arc<RunningProcess>> = self
            .active_runs
            .lock()
            .map(|g| g.values().cloned().collect())
            .unwrap_or_default();
        for r in runs {
            r.cancel();
        }
        let warm_runs: Vec<Arc<dyn WorkerTransport>> = self
            .active_warm_runs
            .lock()
            .map(|g| g.values().cloned().collect())
            .unwrap_or_default();
        for wt in warm_runs {
            let _ = wt.cancel_turn("").await;
        }
        self.worker_pool.shutdown().await;
        self.worktree_manager.remove_all();
        if let Ok(mut store) = self.session_store.lock() {
            let _ = store.flush();
        }
    }

    pub async fn handle_message(&self, raw: Value) {
        if !is_request_envelope(&raw) {
            let id = raw.get("id").and_then(Value::as_str).unwrap_or("unknown");
            self.emit_err(
                id,
                ErrorCode::InvalidRequest,
                "Malformed request envelope",
                false,
            );
            return;
        }

        let id = raw.get("id").and_then(Value::as_str).unwrap_or("unknown");
        let op = raw.get("type").and_then(Value::as_str).unwrap_or("");
        let payload = raw.get("payload");
        let origin_key = raw.get("originKey").and_then(Value::as_str);

        match op {
            "ping" => self.emit_resp(id, json!({ "ok": true, "protocol": PROTOCOL_VERSION })),
            "health" => {
                let info = HealthInfo {
                    ok: true,
                    protocol: PROTOCOL_VERSION.to_string(),
                    version: HOST_VERSION.to_string(),
                    platform: std::env::consts::OS.to_string(),
                    arch: std::env::consts::ARCH.to_string(),
                    engine: "rust".to_string(),
                    active_runs: self.active_run_count(),
                    queued_runs: Some(self.queued_run_count()),
                    warm_workers: Some(self.worker_pool.size()),
                    max_concurrent_runs: Some(self.scheduler.max_concurrent_runs),
                    max_warm_workers: Some(self.config.max_warm_workers),
                };
                self.emit_resp(id, serde_json::to_value(info).unwrap_or_default());
            }
            "agents.list" => {
                let refresh = payload
                    .and_then(|p| p.get("refresh"))
                    .and_then(Value::as_bool)
                    == Some(true);
                let mut detected: Vec<AgentInfo> = Vec::new();
                for adapter in self.adapters.values() {
                    if let Some(info) = adapter.detect(&self.binary_cache, refresh).await {
                        detected.push(info);
                    }
                }
                self.emit_resp(id, json!({ "agents": detected }));
            }
            "workspaces.list" => {
                let workspaces = list_allowed_workspaces(&self.config.allowed_workspaces);
                self.emit_resp(id, json!({ "workspaces": workspaces }));
            }
            "run.cancel" => self.handle_cancel(id, payload).await,
            "origin.revoke" => self.handle_origin_revoke(id, payload).await,
            "skills.list" => {
                let skills = self
                    .skill_manager
                    .lock()
                    .map(|m| m.list())
                    .unwrap_or_default();
                let filtered: Vec<_> = skills
                    .into_iter()
                    .filter(|s| {
                        s.scope != Scope::Session
                            || origin_key.is_none_or(|ok| {
                                s.session_id
                                    .as_deref()
                                    .is_some_and(|sid| sid.starts_with(&format!("{ok}__")))
                            })
                    })
                    .collect();
                self.emit_resp(id, json!({ "skills": filtered }));
            }
            "skills.sync" => self.handle_skills_sync(id, payload, origin_key),
            "skills.remove" => self.handle_skills_remove(id, payload, origin_key),
            "mcp.list" => {
                let mcp = self.mcp_manager.list();
                let filtered: Vec<_> = mcp
                    .into_iter()
                    .filter(|m| {
                        m.scope != Scope::Session
                            || origin_key.is_none_or(|ok| {
                                m.session_key
                                    .as_deref()
                                    .is_some_and(|sk| sk.starts_with(&format!("{ok}__")))
                            })
                    })
                    .collect();
                self.emit_resp(id, json!({ "mcp": filtered }));
            }
            "mcp.register" => self.handle_mcp_register(id, payload, origin_key),
            "mcp.remove" => self.handle_mcp_remove(id, payload, origin_key),
            "vault.wrapKey" => self.handle_vault_wrap_key(id, payload),
            "vault.unwrapKey" => self.handle_vault_unwrap_key(id, payload),
            "session.close" => self.handle_session_close(id, payload, origin_key).await,
            "session.warm" => self.handle_session_warm(id, payload, origin_key).await,
            "chat.stream" => self.handle_chat_stream(id, payload, origin_key).await,
            _ => self.emit_err(
                id,
                ErrorCode::UnknownOp,
                format!("Unknown operation '{op}'"),
                false,
            ),
        }
    }

    async fn handle_cancel(&self, id: &str, payload: Option<&Value>) {
        let run_id = payload.and_then(|p| p.get("runId")).and_then(Value::as_str);
        let request_id = payload
            .and_then(|p| p.get("requestId"))
            .and_then(Value::as_str);
        if run_id.is_none() && request_id.is_none() {
            self.emit_err(
                id,
                ErrorCode::InvalidRequest,
                "Missing runId or requestId",
                false,
            );
            return;
        }
        if let Some(rid) = run_id {
            if let Some(run) = self
                .active_runs
                .lock()
                .ok()
                .and_then(|g| g.get(rid).cloned())
            {
                run.cancel();
                self.emit_resp(id, json!({ "cancelled": true, "runId": rid }));
                return;
            }
            if let Some(wt) = self
                .active_warm_runs
                .lock()
                .ok()
                .and_then(|g| g.get(rid).cloned())
            {
                let _ = wt.cancel_turn(rid).await;
                self.emit_resp(id, json!({ "cancelled": true, "runId": rid }));
                return;
            }
            if self.scheduler.cancel(Some(rid), None).is_some() {
                self.emit_resp(id, json!({ "cancelled": true, "runId": rid }));
                return;
            }
            if request_id.is_none() {
                self.emit_resp(id, json!({ "cancelled": false, "runId": rid }));
                return;
            }
        }
        if let Some(qid) = request_id {
            let matched_run = self.active_run_meta.lock().ok().and_then(|g| {
                g.iter()
                    .find(|(_, meta)| meta.host_req_id == qid)
                    .map(|(rid, _)| rid.clone())
            });
            if let Some(rid) = matched_run {
                if let Some(run) = self
                    .active_runs
                    .lock()
                    .ok()
                    .and_then(|g| g.get(&rid).cloned())
                {
                    run.cancel();
                    self.emit_resp(
                        id,
                        json!({ "cancelled": true, "runId": rid, "requestId": qid }),
                    );
                    return;
                }
                if let Some(wt) = self
                    .active_warm_runs
                    .lock()
                    .ok()
                    .and_then(|g| g.get(&rid).cloned())
                {
                    let _ = wt.cancel_turn(&rid).await;
                    self.emit_resp(
                        id,
                        json!({ "cancelled": true, "runId": rid, "requestId": qid }),
                    );
                    return;
                }
            }
            if let Some(rid) = self.scheduler.cancel(None, Some(qid)) {
                self.emit_resp(
                    id,
                    json!({ "cancelled": true, "runId": rid, "requestId": qid }),
                );
                return;
            }
            if self.pending_req_ids.lock().is_ok_and(|g| g.contains(qid)) {
                if let Ok(mut c) = self.cancelled_req_ids.lock() {
                    c.insert(qid.to_string());
                }
                self.emit_resp(id, json!({ "cancelled": true, "requestId": qid }));
                return;
            }
            self.emit_resp(id, json!({ "cancelled": false, "requestId": qid }));
        }
    }

    async fn handle_origin_revoke(&self, id: &str, payload: Option<&Value>) {
        let Some(ok) = payload
            .and_then(|p| p.get("originKey"))
            .and_then(Value::as_str)
            .filter(|s| is_origin_key(s))
        else {
            self.emit_err(
                id,
                ErrorCode::InvalidRequest,
                "Valid originKey is required",
                false,
            );
            return;
        };
        let mut cancelled_runs = self.scheduler.cancel_by_origin(ok).len();
        let active_ids: Vec<String> = self
            .active_run_meta
            .lock()
            .map(|g| {
                g.iter()
                    .filter(|(_, m)| m.origin_key.as_deref() == Some(ok))
                    .map(|(rid, _)| rid.clone())
                    .collect()
            })
            .unwrap_or_default();
        for rid in active_ids {
            if let Some(run) = self
                .active_runs
                .lock()
                .ok()
                .and_then(|g| g.get(&rid).cloned())
            {
                run.cancel();
                cancelled_runs += 1;
            }
            if let Some(wt) = self
                .active_warm_runs
                .lock()
                .ok()
                .and_then(|g| g.get(&rid).cloned())
            {
                let _ = wt.cancel_turn(&rid).await;
                cancelled_runs += 1;
            }
        }
        self.worker_pool.evict_by_origin(ok).await;
        self.worktree_manager.remove_by_origin(ok);
        self.mcp_manager.clear_origin(ok);
        if let Ok(sm) = self.skill_manager.lock() {
            sm.cleanup_origin_skills(ok);
        }
        self.emit_resp(
            id,
            json!({ "revoked": true, "originKey": ok, "cancelledRuns": cancelled_runs }),
        );
    }

    fn handle_skills_sync(&self, id: &str, payload: Option<&Value>, origin_key: Option<&str>) {
        let Some(p) = payload else {
            self.emit_err(id, ErrorCode::InvalidRequest, "Missing skill bundle", false);
            return;
        };
        let Some(bundle_val) = p.get("bundle") else {
            self.emit_err(id, ErrorCode::InvalidRequest, "Missing skill bundle", false);
            return;
        };
        let bundle: SkillBundle = match serde_json::from_value(bundle_val.clone()) {
            Ok(b) => b,
            Err(e) => {
                self.emit_err(id, ErrorCode::InvalidRequest, e.to_string(), false);
                return;
            }
        };
        let session_id = if bundle.scope == Scope::Session {
            let raw_sid = p
                .get("sessionId")
                .and_then(Value::as_str)
                .unwrap_or("default");
            match derive_session_key(origin_key, raw_sid) {
                Ok(k) => Some(k),
                Err(e) => {
                    self.emit_err(id, ErrorCode::InvalidRequest, e, false);
                    return;
                }
            }
        } else {
            None
        };
        let req = SkillSyncRequest {
            bundle,
            agent_id: p
                .get("agentId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            cwd: p.get("cwd").and_then(Value::as_str).map(ToOwned::to_owned),
            session_id,
            allow_scripts: p
                .get("allowScripts")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        };
        let res = match self.skill_manager.lock() {
            Ok(sm) => sm.sync(&req),
            Err(_) => {
                self.emit_err(
                    id,
                    ErrorCode::ExecFailed,
                    "SkillManager mutex poisoned",
                    false,
                );
                return;
            }
        };
        match res {
            Ok(r) => self.emit_resp(
                id,
                json!({
                    "record": r.record,
                    "writtenFiles": r.written_files,
                    "quarantinedFiles": r.quarantined_files,
                    "findings": r.findings,
                }),
            ),
            Err(e) => self.emit_err(id, e.code, e.message, false),
        }
    }

    fn handle_skills_remove(&self, id: &str, payload: Option<&Value>, origin_key: Option<&str>) {
        let Some(skill_id) = payload.and_then(|p| p.get("id")).and_then(Value::as_str) else {
            self.emit_err(id, ErrorCode::InvalidRequest, "Missing skill id", false);
            return;
        };
        let scope = payload
            .and_then(|p| p.get("scope"))
            .and_then(|v| serde_json::from_value::<Scope>(v.clone()).ok());
        let session_key = if let Some(raw_sid) = payload
            .and_then(|p| p.get("sessionId"))
            .and_then(Value::as_str)
        {
            derive_session_key(origin_key, raw_sid).ok()
        } else {
            None
        };
        let res = match self.skill_manager.lock() {
            Ok(sm) => sm.remove(&SkillRemoveRequest {
                id: skill_id.to_string(),
                scope,
                agent_id: payload
                    .and_then(|p| p.get("agentId"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                session_key,
            }),
            Err(_) => {
                self.emit_err(
                    id,
                    ErrorCode::ExecFailed,
                    "SkillManager mutex poisoned",
                    false,
                );
                return;
            }
        };
        match res {
            Ok(target) => self.emit_resp(id, json!({ "removed": true, "targetPath": target })),
            Err(e) => self.emit_err(id, e.code, e.message, false),
        }
    }

    fn handle_mcp_register(&self, id: &str, payload: Option<&Value>, origin_key: Option<&str>) {
        let Some(p) = payload else {
            self.emit_err(
                id,
                ErrorCode::InvalidRequest,
                "Missing MCP server spec",
                false,
            );
            return;
        };
        let Some(spec_val) = p.get("spec") else {
            self.emit_err(
                id,
                ErrorCode::InvalidRequest,
                "Missing MCP server spec",
                false,
            );
            return;
        };
        let spec: McpServerSpec = match serde_json::from_value(spec_val.clone()) {
            Ok(s) => s,
            Err(e) => {
                self.emit_err(id, ErrorCode::InvalidRequest, e.to_string(), false);
                return;
            }
        };
        let session_id = if spec.scope == Scope::Session {
            let raw_sid = p
                .get("sessionId")
                .and_then(Value::as_str)
                .unwrap_or("default");
            match derive_session_key(origin_key, raw_sid) {
                Ok(k) => Some(k),
                Err(e) => {
                    self.emit_err(id, ErrorCode::InvalidRequest, e, false);
                    return;
                }
            }
        } else {
            None
        };
        let res = self.mcp_manager.register(&McpRegisterRequest {
            spec,
            agent_id: p
                .get("agentId")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            cwd: p.get("cwd").and_then(Value::as_str).map(ToOwned::to_owned),
            session_id,
            stdio_approved: p
                .get("stdioApproved")
                .and_then(Value::as_bool)
                .unwrap_or(false),
        });
        match res {
            Ok(r) => self.emit_resp(
                id,
                json!({ "record": r.record, "backupPath": r.backup_path }),
            ),
            Err(e) => self.emit_err(id, e.code, e.message, false),
        }
    }

    fn handle_mcp_remove(&self, id: &str, payload: Option<&Value>, origin_key: Option<&str>) {
        let Some(name) = payload.and_then(|p| p.get("name")).and_then(Value::as_str) else {
            self.emit_err(
                id,
                ErrorCode::InvalidRequest,
                "Missing MCP server name",
                false,
            );
            return;
        };
        let scope = payload
            .and_then(|p| p.get("scope"))
            .and_then(|v| serde_json::from_value::<Scope>(v.clone()).ok());
        let session_key = payload
            .and_then(|p| p.get("sessionId"))
            .and_then(Value::as_str)
            .and_then(|sid| derive_session_key(origin_key, sid).ok());
        match self.mcp_manager.remove(&McpRemoveRequest {
            name: name.to_string(),
            scope,
            agent_id: payload
                .and_then(|p| p.get("agentId"))
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            session_key,
        }) {
            Ok(target) => self.emit_resp(id, json!({ "removed": true, "targetPath": target })),
            Err(e) => self.emit_err(id, e.code, e.message, false),
        }
    }

    fn handle_vault_wrap_key(&self, id: &str, payload: Option<&Value>) {
        if !self.key_protector.available() {
            self.emit_err(
                id,
                ErrorCode::KeystoreUnavailable,
                format!(
                    "OS keystore '{}' is unavailable",
                    self.key_protector.backend()
                ),
                false,
            );
            return;
        }
        let origin = payload
            .and_then(|p| p.get("origin"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let Some(norm_origin) = normalize_vault_origin(origin) else {
            self.emit_err(
                id,
                ErrorCode::OriginDenied,
                "Invalid or disallowed origin for vault key wrapping",
                false,
            );
            return;
        };
        let key_b64 = payload
            .and_then(|p| p.get("keyBase64"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let key_bytes = match decode_dek_base64(key_b64) {
            Ok(b) => b,
            Err(e) => {
                self.emit_err(id, e.code, e.message, false);
                return;
            }
        };
        match self
            .key_protector
            .protect(&key_bytes, &vault_label_for_origin(&norm_origin))
        {
            Ok(wrapped) => {
                self.emit_resp(id, json!({ "wrappedKeyBase64": STANDARD.encode(wrapped) }));
            }
            Err(e) => self.emit_err(id, e.code, e.message, false),
        }
    }

    fn handle_vault_unwrap_key(&self, id: &str, payload: Option<&Value>) {
        if !self.key_protector.available() {
            self.emit_err(
                id,
                ErrorCode::KeystoreUnavailable,
                format!(
                    "OS keystore '{}' is unavailable",
                    self.key_protector.backend()
                ),
                false,
            );
            return;
        }
        let origin = payload
            .and_then(|p| p.get("origin"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let Some(norm_origin) = normalize_vault_origin(origin) else {
            self.emit_err(
                id,
                ErrorCode::OriginDenied,
                "Invalid or disallowed origin for vault key unwrapping",
                false,
            );
            return;
        };
        let wrapped_b64 = payload
            .and_then(|p| p.get("wrappedKeyBase64"))
            .and_then(Value::as_str)
            .unwrap_or("");
        let wrapped = match decode_wrapped_key_base64(wrapped_b64) {
            Ok(b) => b,
            Err(e) => {
                self.emit_err(id, e.code, e.message, false);
                return;
            }
        };
        match self
            .key_protector
            .unprotect(&wrapped, &vault_label_for_origin(&norm_origin))
        {
            Ok(unwrapped) => {
                let encoded = Zeroizing::new(STANDARD.encode(unwrapped.as_slice()));
                self.emit_resp(id, json!({ "keyBase64": encoded.as_str() }));
            }
            Err(e) => self.emit_err(id, e.code, e.message, false),
        }
    }

    async fn select_warm_transport(
        &self,
        adapter: &AgentAdapterSpec,
        resolved: &ResolvedExecutable,
        version: Option<&str>,
    ) -> Option<(WorkerTransportKind, Option<String>)> {
        if !self.config.enable_persistent_workers || self.config.max_warm_workers == 0 {
            return None;
        }
        let help = self.binary_cache.probe_help(resolved, version, false).await;
        if adapter.id == "claude" && supports_claude_duplex_stream_json(help.as_deref()) {
            return Some((WorkerTransportKind::StreamJson, help));
        }
        if adapter.id == "codex"
            && self.config.enable_codex_app_server
            && supports_codex_app_server(help.as_deref())
        {
            return Some((WorkerTransportKind::AppServer, help));
        }
        if self.config.enable_acp_transports && supports_acp_flag(&adapter.id, help.as_deref()) {
            return Some((WorkerTransportKind::Acp, help));
        }
        None
    }

    async fn spawn_warm_transport(
        &self,
        kind: WorkerTransportKind,
        adapter: &AgentAdapterSpec,
        resolved: &ResolvedExecutable,
        help_text: Option<&str>,
        norm_req: &NormalizedRunRequest,
        session_key: &str,
    ) -> Option<Arc<dyn WorkerTransport>> {
        match kind {
            WorkerTransportKind::StreamJson => ClaudeDuplexTransport::spawn(resolved, norm_req)
                .ok()
                .map(|t| t as Arc<dyn WorkerTransport>),
            WorkerTransportKind::Acp => {
                let specs = self.mcp_manager.get_session_specs(session_key);
                AcpWorkerTransport::spawn(
                    &adapter.id,
                    resolved,
                    help_text,
                    norm_req.cwd.clone(),
                    norm_req.model.clone(),
                    specs,
                    norm_req.agent_session_id.clone(),
                    HOST_VERSION,
                )
                .await
                .ok()
                .map(|t| t as Arc<dyn WorkerTransport>)
            }
            WorkerTransportKind::AppServer => CodexAppServerTransport::spawn(
                resolved,
                &norm_req.cwd,
                norm_req.model.as_deref(),
                norm_req.agent_session_id.clone(),
                HOST_VERSION,
            )
            .await
            .ok()
            .map(|t| t as Arc<dyn WorkerTransport>),
        }
    }

    async fn handle_session_warm(
        &self,
        id: &str,
        payload: Option<&Value>,
        origin_key: Option<&str>,
    ) {
        let Some(agent_id) = payload
            .and_then(|p| p.get("agentId"))
            .and_then(Value::as_str)
        else {
            self.emit_err(id, ErrorCode::InvalidRequest, "agentId is required", false);
            return;
        };
        let Some(adapter) = self.adapters.get(agent_id).cloned() else {
            self.emit_err(
                id,
                ErrorCode::NotInstalled,
                format!("Unknown agent '{agent_id}'"),
                false,
            );
            return;
        };
        let raw_sid = payload
            .and_then(|p| p.get("sessionId"))
            .and_then(Value::as_str)
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("s_{}", self.run_seq.fetch_add(1, Ordering::SeqCst)));
        let session_key = match derive_session_key(origin_key, &raw_sid) {
            Ok(k) => k,
            Err(e) => {
                self.emit_err(id, ErrorCode::InvalidRequest, e, false);
                return;
            }
        };
        let req = payload.unwrap();
        let mut effective_cwd = match resolve_allowed_workspace(
            req.get("cwd").and_then(Value::as_str),
            &self.config.allowed_workspaces,
        ) {
            Ok(p) => p,
            Err(e) => {
                self.emit_err(id, ErrorCode::PathRejected, e, false);
                return;
            }
        };
        if req.get("isolateWorktree").and_then(Value::as_bool) == Some(true) {
            match self
                .worktree_manager
                .ensure_worktree(&session_key, &effective_cwd)
            {
                Ok(ensured) => effective_cwd = ensured.cwd,
                Err(e) => {
                    self.emit_err(id, e.code, e.message, false);
                    return;
                }
            }
        }
        let Some(resolved) = self.binary_cache.resolve(&adapter.command, false) else {
            self.emit_err(
                id,
                ErrorCode::NotInstalled,
                format!("Agent '{}' is not installed", adapter.id),
                false,
            );
            return;
        };
        let version = self.binary_cache.probe_version(&resolved, false).await;
        let Some((kind, help)) = self
            .select_warm_transport(&adapter, &resolved, version.as_deref())
            .await
        else {
            self.emit_resp(
                id,
                json!({ "warmed": false, "sessionId": raw_sid, "transport": "none" }),
            );
            return;
        };

        let permission_mode = req
            .get("permissionMode")
            .and_then(|v| serde_json::from_value::<PermissionMode>(v.clone()).ok())
            .unwrap_or(PermissionMode::Default);
        let model = req
            .get("model")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        let prev_agent_sid = self
            .session_store
            .lock()
            .ok()
            .and_then(|s| s.get(&session_key).and_then(|r| r.agent_session_id.clone()));
        let temp_mcp_file = self.write_ephemeral_mcp_config(&session_key);
        let cleanup_paths = temp_mcp_file
            .as_ref()
            .map(|p| vec![p.to_string_lossy().to_string()])
            .unwrap_or_default();
        let fp = compute_worker_fingerprint(
            &adapter.id,
            &resolved.executable,
            &resolved.base_args,
            version.as_deref(),
            &effective_cwd.to_string_lossy(),
            self.config.allow_unsafe_modes,
            req.get(&adapter.id),
            None,
        );
        let norm_req = NormalizedRunRequest {
            run_id: String::new(),
            session_id: raw_sid.clone(),
            agent_session_id: prev_agent_sid.clone(),
            prompt: String::new(),
            cwd: effective_cwd.to_string_lossy().to_string(),
            model: model.clone(),
            permission_mode,
            allow_unsafe_modes: self.config.allow_unsafe_modes,
            mcp_config_file: temp_mcp_file
                .as_ref()
                .map(|p| p.to_string_lossy().to_string()),
            session_skills_dir: self
                .skill_manager
                .lock()
                .ok()
                .and_then(|sm| sm.get_session_skills_dir(&session_key))
                .map(|p| p.to_string_lossy().to_string()),
            claude: req.get("claude").cloned(),
            codex: req.get("codex").cloned(),
            copilot: req.get("copilot").cloned(),
            opencode: req.get("opencode").cloned(),
            gemini: req.get("gemini").cloned(),
            agy: None,
            cursor: req.get("cursor").cloned(),
            kiro: req.get("kiro").cloned(),
            grok: req.get("grok").cloned(),
        };

        let adapter_spawn = adapter.clone();
        let resolved_spawn = resolved.clone();
        let help_spawn = help.clone();
        let sk_spawn = session_key.clone();
        let acquired = self
            .worker_pool
            .acquire_or_create(
                &session_key,
                origin_key,
                &adapter.id,
                &fp,
                prev_agent_sid,
                WorkerDynamicConfig {
                    permission_mode: Some(permission_mode),
                    model,
                },
                cleanup_paths,
                WorkerState::Idle,
                |resume_sid| {
                    let mut nr = norm_req;
                    nr.agent_session_id = resume_sid;
                    async move {
                        self.spawn_warm_transport(
                            kind,
                            &adapter_spawn,
                            &resolved_spawn,
                            help_spawn.as_deref(),
                            &nr,
                            &sk_spawn,
                        )
                        .await
                    }
                },
            )
            .await;

        match acquired {
            Some(res) => {
                if let Some(asid) = res.agent_session_id {
                    if let Ok(mut store) = self.session_store.lock() {
                        store.upsert(SessionUpsertInput {
                            session_id: session_key,
                            agent_id: agent_id.to_string(),
                            agent_session_id: Some(asid),
                            cwd: Some(effective_cwd.to_string_lossy().to_string()),
                            skill_ids: vec![],
                            mcp_names: vec![],
                        });
                        let _ = store.flush();
                    }
                }
                self.emit_resp(
                    id,
                    json!({
                        "warmed": true,
                        "sessionId": raw_sid,
                        "transport": res.transport.kind().as_str(),
                    }),
                );
            }
            None => self.emit_resp(
                id,
                json!({ "warmed": false, "sessionId": raw_sid, "transport": "none" }),
            ),
        }
    }

    async fn handle_session_close(
        &self,
        id: &str,
        payload: Option<&Value>,
        origin_key: Option<&str>,
    ) {
        let Some(raw_sid) = payload
            .and_then(|p| p.get("sessionId"))
            .and_then(Value::as_str)
        else {
            self.emit_err(
                id,
                ErrorCode::InvalidRequest,
                "sessionId is required",
                false,
            );
            return;
        };
        let session_key = match derive_session_key(origin_key, raw_sid) {
            Ok(k) => k,
            Err(e) => {
                self.emit_err(id, ErrorCode::InvalidRequest, e, false);
                return;
            }
        };
        let evicted = self.worker_pool.evict_session(&session_key).await;
        let removed_wt = self.worktree_manager.remove_worktree(&session_key);
        self.mcp_manager.clear_session(&session_key);
        if let Ok(sm) = self.skill_manager.lock() {
            sm.cleanup_session_skills(&session_key);
        }
        self.emit_resp(
            id,
            json!({ "closed": evicted || removed_wt || is_session_key(&session_key), "sessionId": raw_sid }),
        );
    }

    fn write_ephemeral_mcp_config(&self, session_key: &str) -> Option<PathBuf> {
        let specs = self.mcp_manager.get_session_specs(session_key);
        if specs.is_empty() {
            return None;
        }
        let cfg = build_json_mcp_config_from_specs(&specs, None);
        let dir = self.agentlink_home.join("tmp");
        let _ = fs::create_dir_all(&dir);
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let file = dir.join(format!("mcp-{session_key}-{nanos}.json"));
        let text = serde_json::to_string(&cfg).ok()?;
        fs::write(&file, text).ok()?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = fs::set_permissions(&file, fs::Permissions::from_mode(0o600));
        }
        Some(file)
    }

    async fn handle_chat_stream(
        &self,
        id: &str,
        payload: Option<&Value>,
        origin_key: Option<&str>,
    ) {
        let Some(req) = payload else {
            self.emit_err(
                id,
                ErrorCode::InvalidRequest,
                "agentId and non-empty prompt are required",
                false,
            );
            return;
        };
        let agent_id = req.get("agentId").and_then(Value::as_str).unwrap_or("");
        let prompt = req.get("prompt").and_then(Value::as_str).unwrap_or("");
        if agent_id.is_empty() || prompt.is_empty() {
            self.emit_err(
                id,
                ErrorCode::InvalidRequest,
                "agentId and non-empty prompt are required",
                false,
            );
            return;
        }
        if prompt.len() > MAX_PROMPT_BYTES {
            self.emit_err(
                id,
                ErrorCode::SizeLimit,
                format!("Prompt exceeds {MAX_PROMPT_BYTES} bytes"),
                false,
            );
            return;
        }
        let Some(adapter) = self.adapters.get(agent_id).cloned() else {
            self.emit_err(
                id,
                ErrorCode::NotInstalled,
                format!("Unknown agent '{agent_id}'"),
                false,
            );
            return;
        };

        let seq = self.run_seq.fetch_add(1, Ordering::SeqCst);
        let run_id = format!("run_{seq}");
        let session_id = req
            .get("sessionId")
            .and_then(Value::as_str)
            .filter(|s| !s.is_empty())
            .map(ToOwned::to_owned)
            .unwrap_or_else(|| format!("s_{seq}"));

        let session_key = match derive_session_key(origin_key, &session_id) {
            Ok(k) => k,
            Err(e) => {
                self.emit_err(id, ErrorCode::InvalidRequest, e, false);
                return;
            }
        };

        if !self.scheduler.try_reserve_session(&session_key) {
            self.emit_err(
                id,
                ErrorCode::ConcurrencyLimit,
                format!("Session '{session_id}' already has an active run"),
                true,
            );
            return;
        }

        if let Ok(mut p) = self.pending_req_ids.lock() {
            p.insert(id.to_string());
        }

        let workspace_res = resolve_allowed_workspace(
            req.get("cwd").and_then(Value::as_str),
            &self.config.allowed_workspaces,
        );
        let mut effective_cwd = match workspace_res {
            Ok(p) => p,
            Err(e) => {
                self.scheduler.release_session_reservation(&session_key);
                if let Ok(mut p) = self.pending_req_ids.lock() {
                    p.remove(id);
                }
                self.emit_err(id, ErrorCode::PathRejected, e, false);
                return;
            }
        };

        if req.get("isolateWorktree").and_then(Value::as_bool) == Some(true) {
            match self
                .worktree_manager
                .ensure_worktree(&session_key, &effective_cwd)
            {
                Ok(ensured) => effective_cwd = ensured.cwd,
                Err(e) => {
                    self.scheduler.release_session_reservation(&session_key);
                    if let Ok(mut p) = self.pending_req_ids.lock() {
                        p.remove(id);
                    }
                    self.emit_err(id, e.code, e.message, false);
                    return;
                }
            }
        }

        let resolved = match self.binary_cache.resolve(&adapter.command, false) {
            Some(r) => r,
            None => {
                self.scheduler.release_session_reservation(&session_key);
                if let Ok(mut p) = self.pending_req_ids.lock() {
                    p.remove(id);
                }
                self.emit_err(
                    id,
                    ErrorCode::NotInstalled,
                    format!("Agent '{}' is not installed", adapter.id),
                    false,
                );
                return;
            }
        };

        // Check pre-start cancellation.
        let was_cancelled = self
            .cancelled_req_ids
            .lock()
            .map(|mut g| g.remove(id))
            .unwrap_or(false);
        if was_cancelled {
            self.scheduler.release_session_reservation(&session_key);
            if let Ok(mut p) = self.pending_req_ids.lock() {
                p.remove(id);
            }
            self.emit_err(
                id,
                ErrorCode::UserCancelled,
                "Run cancelled before start",
                false,
            );
            return;
        }

        let is_mutating = adapter.is_mutating(req, self.config.allow_unsafe_modes);
        let send_q = self.send.clone();
        let req_id_owned = id.to_string();
        let run_id_q = run_id.clone();
        let sid_q = session_id.clone();

        let lease = match self
            .scheduler
            .acquire(
                SchedulerAcquireRequest {
                    run_id: run_id.clone(),
                    host_req_id: id.to_string(),
                    session_key: session_key.clone(),
                    origin_key: origin_key.map(ToOwned::to_owned),
                    agent_id: adapter.id.clone(),
                    cwd: effective_cwd.clone(),
                    is_mutating,
                    on_queued: Some(Arc::new(move |pos, reason| {
                        let reason_str = match reason {
                            QueueWaitReason::GlobalLimit => "global_limit",
                            QueueWaitReason::AgentLimit => "agent_limit",
                            QueueWaitReason::CwdWriteLock => "cwd_write_lock",
                        };
                        (send_q)(
                            &req_id_owned,
                            json!({
                                "id": req_id_owned,
                                "kind": "event",
                                "event": {
                                    "type": "run_queued",
                                    "runId": run_id_q,
                                    "sessionId": sid_q,
                                    "position": pos,
                                    "reason": reason_str,
                                },
                            }),
                        );
                    })),
                },
                true,
            )
            .await
        {
            Ok(l) => l,
            Err(e) => {
                if let Ok(mut p) = self.pending_req_ids.lock() {
                    p.remove(id);
                }
                self.emit_err(id, e.code, e.message, e.retryable);
                return;
            }
        };

        if let Ok(mut p) = self.pending_req_ids.lock() {
            p.remove(id);
        }

        let prev_agent_sid = self
            .session_store
            .lock()
            .ok()
            .and_then(|s| s.get(&session_key).and_then(|r| r.agent_session_id.clone()));
        let permission_mode = req
            .get("permissionMode")
            .and_then(|v| serde_json::from_value::<PermissionMode>(v.clone()).ok())
            .unwrap_or(PermissionMode::Default);
        let temp_mcp_file = self.write_ephemeral_mcp_config(&session_key);
        let session_skills_dir = self
            .skill_manager
            .lock()
            .ok()
            .and_then(|sm| sm.get_session_skills_dir(&session_key));

        let norm_req = NormalizedRunRequest {
            run_id: run_id.clone(),
            session_id: session_id.clone(),
            agent_session_id: prev_agent_sid,
            prompt: prompt.to_string(),
            cwd: effective_cwd.to_string_lossy().to_string(),
            model: req
                .get("model")
                .and_then(Value::as_str)
                .map(ToOwned::to_owned),
            permission_mode,
            allow_unsafe_modes: self.config.allow_unsafe_modes,
            mcp_config_file: temp_mcp_file
                .as_ref()
                .map(|p| p.to_string_lossy().to_string()),
            session_skills_dir: session_skills_dir.map(|p| p.to_string_lossy().to_string()),
            claude: req.get("claude").cloned(),
            codex: req.get("codex").cloned(),
            copilot: req.get("copilot").cloned(),
            opencode: req.get("opencode").cloned(),
            gemini: req.get("gemini").cloned(),
            agy: req.get("agy").cloned(),
            cursor: req.get("cursor").cloned(),
            kiro: req.get("kiro").cloned(),
            grok: req.get("grok").cloned(),
        };

        // Fast warm-worker path: reuse an existing alive warm worker or spawn one if supported.
        let version = self.binary_cache.probe_version(&resolved, false).await;
        if let Some((warm_kind, help_text)) = self
            .select_warm_transport(&adapter, &resolved, version.as_deref())
            .await
        {
            let fp = compute_worker_fingerprint(
                &adapter.id,
                &resolved.executable,
                &resolved.base_args,
                version.as_deref(),
                &effective_cwd.to_string_lossy(),
                self.config.allow_unsafe_modes,
                req.get(&adapter.id),
                None,
            );
            let cleanup_paths = temp_mcp_file
                .as_ref()
                .map(|p| vec![p.to_string_lossy().to_string()])
                .unwrap_or_default();
            let adapter_spawn = adapter.clone();
            let resolved_spawn = resolved.clone();
            let help_spawn = help_text.clone();
            let sk_spawn = session_key.clone();
            let acquired = self
                .worker_pool
                .acquire_or_create(
                    &session_key,
                    origin_key,
                    &adapter.id,
                    &fp,
                    norm_req.agent_session_id.clone(),
                    WorkerDynamicConfig {
                        permission_mode: Some(permission_mode),
                        model: norm_req.model.clone(),
                    },
                    cleanup_paths,
                    WorkerState::Busy,
                    |resume_sid| {
                        let mut nr = norm_req.clone();
                        nr.agent_session_id = resume_sid;
                        async move {
                            self.spawn_warm_transport(
                                warm_kind,
                                &adapter_spawn,
                                &resolved_spawn,
                                help_spawn.as_deref(),
                                &nr,
                                &sk_spawn,
                            )
                            .await
                        }
                    },
                )
                .await;

            if let Some(acq) = acquired {
                self.emit_event(
                    id,
                    AgentStreamEvent::RunStarted {
                        run_id: run_id.clone(),
                        agent_id: adapter.id.clone(),
                        session_id: session_id.clone(),
                    },
                );
                if let Ok(mut g) = self.active_warm_runs.lock() {
                    g.insert(run_id.clone(), acq.transport.clone());
                }
                if let Ok(mut g) = self.active_run_meta.lock() {
                    g.insert(
                        run_id.clone(),
                        ActiveRunMeta {
                            host_req_id: id.to_string(),
                            origin_key: origin_key.map(ToOwned::to_owned),
                        },
                    );
                }

                let started = Instant::now();
                let send_ev = self.send.clone();
                let req_ev = id.to_string();
                let outcome = acq
                    .transport
                    .execute_turn(WorkerTurnRequest {
                        run_id: run_id.clone(),
                        session_id: session_id.clone(),
                        prompt: prompt.to_string(),
                        model: norm_req.model.clone(),
                        permission_mode,
                        timeout_ms: self.config.run_timeout_ms,
                        on_event: Arc::new(move |ev| {
                            (send_ev)(
                                &req_ev,
                                json!({ "id": req_ev, "kind": "event", "event": ev }),
                            );
                        }),
                    })
                    .await;
                let duration_ms = started.elapsed().as_millis() as u64;

                if let Ok(mut g) = self.active_warm_runs.lock() {
                    g.remove(&run_id);
                }
                if let Ok(mut g) = self.active_run_meta.lock() {
                    g.remove(&run_id);
                }
                if outcome.crashed || outcome.recycle || !acq.transport.is_alive() {
                    self.worker_pool.evict_session(&session_key).await;
                } else {
                    self.worker_pool.release(
                        &session_key,
                        outcome.agent_session_id.clone(),
                        outcome.exit_code == 0,
                    );
                }
                lease.release();

                if let Ok(mut store) = self.session_store.lock() {
                    store.upsert(SessionUpsertInput {
                        session_id: session_key,
                        agent_id: adapter.id.clone(),
                        agent_session_id: outcome.agent_session_id,
                        cwd: Some(effective_cwd.to_string_lossy().to_string()),
                        skill_ids: vec![],
                        mcp_names: vec![],
                    });
                    let _ = store.flush();
                }
                if outcome.timed_out {
                    self.emit_event(
                        id,
                        AgentStreamEvent::Error {
                            code: ErrorCode::Timeout,
                            message: format!(
                                "Run timed out after {}ms",
                                self.config.run_timeout_ms
                            ),
                        },
                    );
                }
                self.emit_event(
                    id,
                    AgentStreamEvent::Done {
                        exit_code: outcome.exit_code,
                        duration_ms,
                        session_id: session_id.clone(),
                    },
                );
                self.emit_resp(
                    id,
                    json!({
                        "runId": run_id,
                        "sessionId": session_id,
                        "exitCode": outcome.exit_code,
                        "durationMs": duration_ms,
                    }),
                );
                return;
            }
        }

        let built = adapter.build_command(&resolved, &norm_req);
        let parser = Arc::new(Mutex::new(adapter.create_parser(&session_id)));
        let captured_agent_sid = Arc::new(Mutex::new(None::<String>));

        self.emit_event(
            id,
            AgentStreamEvent::RunStarted {
                run_id: run_id.clone(),
                agent_id: adapter.id.clone(),
                session_id: session_id.clone(),
            },
        );

        let started = Instant::now();
        let send_out = self.send.clone();
        let req_out = id.to_string();
        let parser_out = parser.clone();
        let sid_cap = captured_agent_sid.clone();

        let send_err = self.send.clone();
        let req_err = id.to_string();
        let parser_err = parser.clone();

        let mut running = spawn_safe_process(SpawnSpec {
            executable: built.executable,
            args: built.args,
            cwd: effective_cwd.clone(),
            stdin_text: built.stdin_text,
            env: HashMap::new(),
            timeout_ms: self.config.run_timeout_ms,
            max_line_bytes: MAX_STDIO_LINE_BYTES,
            on_stdout_line: Arc::new(move |line| {
                if let Ok(mut p) = parser_out.lock() {
                    p.push_stdout_line(&line, &mut |ev| {
                        if let AgentStreamEvent::Session {
                            ref agent_session_id,
                            ..
                        } = ev
                        {
                            if let Ok(mut s) = sid_cap.lock() {
                                *s = Some(agent_session_id.clone());
                            }
                        }
                        (send_out)(
                            &req_out,
                            json!({ "id": req_out, "kind": "event", "event": ev }),
                        );
                    });
                }
            }),
            on_stderr_line: Arc::new(move |line| {
                if let Ok(mut p) = parser_err.lock() {
                    p.push_stderr_line(&line, &mut |ev| {
                        (send_err)(
                            &req_err,
                            json!({ "id": req_err, "kind": "event", "event": ev }),
                        );
                    });
                }
            }),
        });

        let done_rx = std::mem::replace(&mut running.done, tokio::sync::oneshot::channel().1);
        let running = Arc::new(running);
        if let Ok(mut g) = self.active_runs.lock() {
            g.insert(run_id.clone(), running.clone());
        }
        if let Ok(mut g) = self.active_run_meta.lock() {
            g.insert(
                run_id.clone(),
                ActiveRunMeta {
                    host_req_id: id.to_string(),
                    origin_key: origin_key.map(ToOwned::to_owned),
                },
            );
        }

        let outcome = done_rx.await.unwrap_or(crate::process::ProcessOutcome {
            exit_code: 1,
            timed_out: false,
            cancelled: false,
        });
        let duration_ms = started.elapsed().as_millis() as u64;

        if let Ok(mut g) = self.active_runs.lock() {
            g.remove(&run_id);
        }
        if let Ok(mut g) = self.active_run_meta.lock() {
            g.remove(&run_id);
        }
        if let Some(ref f) = temp_mcp_file {
            let _ = fs::remove_file(f);
        }
        lease.release();

        if let Ok(mut store) = self.session_store.lock() {
            let agent_sid = captured_agent_sid.lock().ok().and_then(|g| g.clone());
            store.upsert(SessionUpsertInput {
                session_id: session_key,
                agent_id: adapter.id.clone(),
                agent_session_id: agent_sid,
                cwd: Some(effective_cwd.to_string_lossy().to_string()),
                skill_ids: vec![],
                mcp_names: vec![],
            });
            let _ = store.flush();
        }

        if outcome.timed_out {
            self.emit_event(
                id,
                AgentStreamEvent::Error {
                    code: ErrorCode::Timeout,
                    message: format!("Run timed out after {}ms", self.config.run_timeout_ms),
                },
            );
        }

        self.emit_event(
            id,
            AgentStreamEvent::Done {
                exit_code: outcome.exit_code,
                duration_ms,
                session_id: session_id.clone(),
            },
        );
        self.emit_resp(
            id,
            json!({
                "runId": run_id,
                "sessionId": session_id,
                "exitCode": outcome.exit_code,
                "durationMs": duration_ms,
            }),
        );
    }
}

pub fn ensure_dir(path: &Path) -> std::io::Result<()> {
    fs::create_dir_all(path)
}
