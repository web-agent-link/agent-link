use std::collections::HashMap;
use std::fs;
use std::future::Future;
use std::pin::Pin;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use agentlink_core::{sha256_hex, AgentStreamEvent, PermissionMode};
use serde_json::Value;

pub type BoxFuture<'a, T> = Pin<Box<dyn Future<Output = T> + Send + 'a>>;
pub type EventCallback = Arc<dyn Fn(AgentStreamEvent) + Send + Sync>;

pub const DEFAULT_MAX_WARM_WORKERS: usize = 4;
pub const DEFAULT_WORKER_IDLE_TTL_MS: u64 = 300_000;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkerTransportKind {
    StreamJson,
    Acp,
    AppServer,
}

impl WorkerTransportKind {
    pub fn as_str(self) -> &'static str {
        match self {
            WorkerTransportKind::StreamJson => "stream-json",
            WorkerTransportKind::Acp => "acp",
            WorkerTransportKind::AppServer => "app-server",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum WorkerState {
    Idle,
    Busy,
    Closing,
    Dead,
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct WorkerDynamicConfig {
    pub permission_mode: Option<PermissionMode>,
    pub model: Option<String>,
}

pub struct WorkerTurnRequest {
    pub run_id: String,
    pub session_id: String,
    pub prompt: String,
    pub model: Option<String>,
    pub permission_mode: PermissionMode,
    pub timeout_ms: u64,
    pub on_event: EventCallback,
}

#[derive(Debug, Clone, Default)]
pub struct WorkerTurnOutcome {
    pub exit_code: i32,
    pub timed_out: bool,
    pub cancelled: bool,
    pub crashed: bool,
    pub recycle: bool,
    pub error_message: Option<String>,
    pub agent_session_id: Option<String>,
}

pub trait WorkerTransport: Send + Sync {
    fn kind(&self) -> WorkerTransportKind;
    fn pid(&self) -> Option<u32>;
    fn agent_session_id(&self) -> Option<String>;
    fn is_alive(&self) -> bool;
    fn execute_turn<'a>(&'a self, req: WorkerTurnRequest) -> BoxFuture<'a, WorkerTurnOutcome>;
    fn cancel_turn<'a>(&'a self, run_id: &'a str) -> BoxFuture<'a, bool>;
    fn update_config<'a>(&'a self, _update: WorkerDynamicConfig) -> BoxFuture<'a, bool> {
        Box::pin(async { false })
    }
    fn close<'a>(&'a self) -> BoxFuture<'a, ()>;
}

#[allow(clippy::too_many_arguments)]
pub fn compute_worker_fingerprint(
    agent_id: &str,
    executable: &str,
    base_args: &[String],
    version: Option<&str>,
    cwd: &str,
    allow_unsafe_modes: bool,
    structural_options: Option<&Value>,
    mcp_config_hash: Option<&str>,
) -> String {
    let payload = serde_json::json!({
        "agentId": agent_id,
        "executable": executable,
        "baseArgs": base_args,
        "version": version,
        "cwd": cwd,
        "allowUnsafeModes": allow_unsafe_modes,
        "structuralOptions": structural_options,
        "mcpConfigHash": mcp_config_hash,
    });
    sha256_hex(payload.to_string().as_bytes())
}

fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[derive(Clone)]
pub struct WorkerEntry {
    pub session_key: String,
    pub origin_key: Option<String>,
    pub agent_id: String,
    pub fingerprint: String,
    pub state: WorkerState,
    pub last_used_at: u64,
    pub turn_count: u64,
    pub agent_session_id: Option<String>,
    pub dynamic_config: WorkerDynamicConfig,
    pub cleanup_paths: Vec<String>,
    pub transport: Arc<dyn WorkerTransport>,
}

pub struct AcquireWorkerResult {
    pub transport: Arc<dyn WorkerTransport>,
    pub hit: bool,
    pub dynamic_updated: bool,
    pub agent_session_id: Option<String>,
}

pub struct WorkerPool {
    pub max_warm_workers: usize,
    pub idle_ttl_ms: u64,
    entries: Mutex<HashMap<String, WorkerEntry>>,
}

impl WorkerPool {
    pub fn new(max_warm_workers: usize, idle_ttl_ms: u64) -> Self {
        Self {
            max_warm_workers: max_warm_workers.min(16),
            idle_ttl_ms,
            entries: Mutex::new(HashMap::new()),
        }
    }

    pub fn size(&self) -> usize {
        self.entries.lock().map(|g| g.len()).unwrap_or(0)
    }

    pub fn get_transport(&self, session_key: &str) -> Option<(Arc<dyn WorkerTransport>, String)> {
        let g = self.entries.lock().ok()?;
        let e = g.get(session_key)?;
        if !e.transport.is_alive() {
            return None;
        }
        Some((e.transport.clone(), e.fingerprint.clone()))
    }

    fn cleanup_files(paths: Vec<String>) {
        for p in paths {
            let _ = fs::remove_file(p);
        }
    }

    fn evict_lru_locked(&self, map: &mut HashMap<String, WorkerEntry>) -> Vec<WorkerEntry> {
        let mut evicted = Vec::new();
        while map.len() >= self.max_warm_workers && self.max_warm_workers > 0 {
            let victim = map
                .iter()
                .filter(|(_, e)| e.state == WorkerState::Idle)
                .min_by_key(|(_, e)| e.last_used_at)
                .map(|(k, _)| k.clone());
            let Some(k) = victim else {
                break;
            };
            if let Some(mut e) = map.remove(&k) {
                e.state = WorkerState::Closing;
                evicted.push(e);
            }
        }
        evicted
    }

    #[allow(clippy::too_many_arguments)]
    pub async fn acquire_or_create<F, Fut>(
        &self,
        session_key: &str,
        origin_key: Option<&str>,
        agent_id: &str,
        fingerprint: &str,
        agent_session_id: Option<String>,
        dynamic_config: WorkerDynamicConfig,
        cleanup_paths: Vec<String>,
        initial_state: WorkerState,
        create_fn: F,
    ) -> Option<AcquireWorkerResult>
    where
        F: FnOnce(Option<String>) -> Fut,
        Fut: Future<Output = Option<Arc<dyn WorkerTransport>>>,
    {
        if self.max_warm_workers == 0 {
            return None;
        }

        let mut to_close = Vec::new();
        let mut resume_sid = agent_session_id;
        let existing_hit: Option<(
            Arc<dyn WorkerTransport>,
            WorkerDynamicConfig,
            Option<String>,
        )> = {
            let Ok(mut map) = self.entries.lock() else {
                return None;
            };
            if let Some(entry) = map.get_mut(session_key) {
                if !entry.transport.is_alive() || entry.fingerprint != fingerprint {
                    if let Some(mut removed) = map.remove(session_key) {
                        resume_sid = removed.agent_session_id.clone().or(resume_sid);
                        removed.state = WorkerState::Closing;
                        to_close.push(removed);
                    }
                    None
                } else {
                    entry.state = initial_state;
                    entry.last_used_at = now_ms();
                    Some((
                        entry.transport.clone(),
                        entry.dynamic_config.clone(),
                        entry.agent_session_id.clone(),
                    ))
                }
            } else {
                None
            }
        };

        for old in to_close {
            old.transport.close().await;
            Self::cleanup_files(old.cleanup_paths);
        }

        if let Some((transport, prev_cfg, cached_sid)) = existing_hit {
            let needs_update = (dynamic_config.model.is_some()
                && dynamic_config.model != prev_cfg.model)
                || (dynamic_config.permission_mode.is_some()
                    && dynamic_config.permission_mode != prev_cfg.permission_mode);
            let mut dynamic_updated = false;
            if needs_update {
                if transport.update_config(dynamic_config.clone()).await {
                    dynamic_updated = true;
                    if let Ok(mut map) = self.entries.lock() {
                        if let Some(e) = map.get_mut(session_key) {
                            e.dynamic_config = dynamic_config;
                        }
                    }
                } else {
                    // Recycle cleanly when dynamic update is unsupported.
                    self.evict_session(session_key).await;
                    return self
                        .spawn_and_insert(
                            session_key,
                            origin_key,
                            agent_id,
                            fingerprint,
                            cached_sid.or(resume_sid),
                            dynamic_config,
                            cleanup_paths,
                            initial_state,
                            create_fn,
                        )
                        .await;
                }
            }
            return Some(AcquireWorkerResult {
                agent_session_id: transport.agent_session_id().or(cached_sid),
                transport,
                hit: true,
                dynamic_updated,
            });
        }

        self.spawn_and_insert(
            session_key,
            origin_key,
            agent_id,
            fingerprint,
            resume_sid,
            dynamic_config,
            cleanup_paths,
            initial_state,
            create_fn,
        )
        .await
    }

    #[allow(clippy::too_many_arguments)]
    async fn spawn_and_insert<F, Fut>(
        &self,
        session_key: &str,
        origin_key: Option<&str>,
        agent_id: &str,
        fingerprint: &str,
        resume_sid: Option<String>,
        dynamic_config: WorkerDynamicConfig,
        cleanup_paths: Vec<String>,
        initial_state: WorkerState,
        create_fn: F,
    ) -> Option<AcquireWorkerResult>
    where
        F: FnOnce(Option<String>) -> Fut,
        Fut: Future<Output = Option<Arc<dyn WorkerTransport>>>,
    {
        let transport = create_fn(resume_sid.clone()).await?;
        let resolved_sid = transport.agent_session_id().or(resume_sid);
        let evicted = {
            let Ok(mut map) = self.entries.lock() else {
                transport.close().await;
                return None;
            };
            let ev = self.evict_lru_locked(&mut map);
            map.insert(
                session_key.to_string(),
                WorkerEntry {
                    session_key: session_key.to_string(),
                    origin_key: origin_key.map(ToOwned::to_owned),
                    agent_id: agent_id.to_string(),
                    fingerprint: fingerprint.to_string(),
                    state: initial_state,
                    last_used_at: now_ms(),
                    turn_count: 0,
                    agent_session_id: resolved_sid.clone(),
                    dynamic_config,
                    cleanup_paths,
                    transport: transport.clone(),
                },
            );
            ev
        };
        for old in evicted {
            old.transport.close().await;
            Self::cleanup_files(old.cleanup_paths);
        }
        Some(AcquireWorkerResult {
            transport,
            hit: false,
            dynamic_updated: false,
            agent_session_id: resolved_sid,
        })
    }

    pub fn release(
        &self,
        session_key: &str,
        agent_session_id: Option<String>,
        completed_turn: bool,
    ) {
        if let Ok(mut map) = self.entries.lock() {
            if let Some(e) = map.get_mut(session_key) {
                if !e.transport.is_alive() {
                    e.state = WorkerState::Dead;
                } else {
                    e.state = WorkerState::Idle;
                    e.last_used_at = now_ms();
                }
                if completed_turn {
                    e.turn_count += 1;
                }
                if let Some(sid) = agent_session_id {
                    e.agent_session_id = Some(sid);
                }
            }
        }
    }

    pub async fn evict_session(&self, session_key: &str) -> bool {
        let removed = self
            .entries
            .lock()
            .ok()
            .and_then(|mut m| m.remove(session_key));
        let Some(entry) = removed else {
            return false;
        };
        entry.transport.close().await;
        Self::cleanup_files(entry.cleanup_paths);
        true
    }

    pub async fn evict_by_origin(&self, origin_key: &str) -> usize {
        let removed: Vec<WorkerEntry> = {
            let Ok(mut map) = self.entries.lock() else {
                return 0;
            };
            let keys: Vec<String> = map
                .iter()
                .filter(|(_, e)| e.origin_key.as_deref() == Some(origin_key))
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter().filter_map(|k| map.remove(&k)).collect()
        };
        let count = removed.len();
        for entry in removed {
            entry.transport.close().await;
            Self::cleanup_files(entry.cleanup_paths);
        }
        count
    }

    pub async fn evict_expired(&self) -> usize {
        if self.idle_ttl_ms == 0 {
            return 0;
        }
        let now = now_ms();
        let expired: Vec<WorkerEntry> = {
            let Ok(mut map) = self.entries.lock() else {
                return 0;
            };
            let keys: Vec<String> = map
                .iter()
                .filter(|(_, e)| {
                    !e.transport.is_alive()
                        || (e.state == WorkerState::Idle
                            && now.saturating_sub(e.last_used_at) >= self.idle_ttl_ms)
                })
                .map(|(k, _)| k.clone())
                .collect();
            keys.into_iter().filter_map(|k| map.remove(&k)).collect()
        };
        let count = expired.len();
        for entry in expired {
            entry.transport.close().await;
            Self::cleanup_files(entry.cleanup_paths);
        }
        count
    }

    pub async fn shutdown(&self) {
        let all: Vec<WorkerEntry> = self
            .entries
            .lock()
            .map(|mut m| m.drain().map(|(_, v)| v).collect())
            .unwrap_or_default();
        for entry in all {
            entry.transport.close().await;
            Self::cleanup_files(entry.cleanup_paths);
        }
    }
}
