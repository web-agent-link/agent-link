use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use agentlink_core::ErrorCode;
use serde::{Deserialize, Serialize};
use thiserror::Error;
use tokio::sync::oneshot;

use crate::security::{is_path_inside_root, SameCwdWritePolicy};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum QueueWaitReason {
    GlobalLimit,
    AgentLimit,
    CwdWriteLock,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct WriteLockEntry {
    pub cwd_norm: PathBuf,
    pub git_root_norm: Option<PathBuf>,
}

fn normalize_lock_path(p: &Path) -> PathBuf {
    let abs = if p.is_absolute() {
        p.to_path_buf()
    } else {
        std::env::current_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join(p)
    };
    #[cfg(windows)]
    {
        PathBuf::from(abs.to_string_lossy().to_ascii_lowercase())
    }
    #[cfg(not(windows))]
    {
        abs
    }
}

fn write_locks_conflict(a: &WriteLockEntry, b: &WriteLockEntry) -> bool {
    if let (Some(ga), Some(gb)) = (&a.git_root_norm, &b.git_root_norm) {
        if ga == gb {
            return true;
        }
    }
    is_path_inside_root(&a.cwd_norm, &b.cwd_norm) || is_path_inside_root(&b.cwd_norm, &a.cwd_norm)
}

pub fn find_git_root(real_cwd: &Path) -> Option<PathBuf> {
    let mut current = real_cwd.to_path_buf();
    loop {
        if current.join(".git").exists() {
            return Some(current);
        }
        if !current.pop() {
            return None;
        }
    }
}

#[derive(Debug, Error)]
#[error("{message}")]
pub struct SchedulerError {
    pub code: ErrorCode,
    pub message: String,
    pub retryable: bool,
}

impl SchedulerError {
    pub fn concurrency(message: impl Into<String>) -> Self {
        Self {
            code: ErrorCode::ConcurrencyLimit,
            message: message.into(),
            retryable: true,
        }
    }

    pub fn cancelled(message: impl Into<String>) -> Self {
        Self {
            code: ErrorCode::UserCancelled,
            message: message.into(),
            retryable: false,
        }
    }
}

pub type OnQueuedFn = Arc<dyn Fn(usize, QueueWaitReason) + Send + Sync>;

pub struct SchedulerAcquireRequest {
    pub run_id: String,
    pub host_req_id: String,
    pub session_key: String,
    pub origin_key: Option<String>,
    pub agent_id: String,
    pub cwd: PathBuf,
    pub is_mutating: bool,
    pub on_queued: Option<OnQueuedFn>,
}

struct QueuedEntry {
    req: SchedulerAcquireRequest,
    write_lock: Option<WriteLockEntry>,
    last_position: usize,
    last_reason: QueueWaitReason,
    tx: oneshot::Sender<Result<SchedulerLease, SchedulerError>>,
}

struct SchedulerState {
    active_global: usize,
    active_by_agent: HashMap<String, usize>,
    active_sessions: HashSet<String>,
    active_write_locks: Vec<(String, WriteLockEntry)>,
    queue: Vec<QueuedEntry>,
}

impl SchedulerState {
    fn get_block_reason(
        &self,
        max_concurrent: usize,
        max_per_agent: usize,
        agent_id: &str,
        write_lock: Option<&WriteLockEntry>,
    ) -> Option<QueueWaitReason> {
        if self.active_global >= max_concurrent {
            return Some(QueueWaitReason::GlobalLimit);
        }
        if self.active_by_agent.get(agent_id).copied().unwrap_or(0) >= max_per_agent {
            return Some(QueueWaitReason::AgentLimit);
        }
        if let Some(wl) = write_lock {
            if self
                .active_write_locks
                .iter()
                .any(|(_, active)| write_locks_conflict(active, wl))
            {
                return Some(QueueWaitReason::CwdWriteLock);
            }
        }
        None
    }

    fn take_notifications(
        &mut self,
        max_concurrent: usize,
        max_per_agent: usize,
    ) -> Vec<(OnQueuedFn, usize, QueueWaitReason)> {
        let mut notes = Vec::new();
        for i in 0..self.queue.len() {
            let reason = self
                .get_block_reason(
                    max_concurrent,
                    max_per_agent,
                    &self.queue[i].req.agent_id,
                    self.queue[i].write_lock.as_ref(),
                )
                .unwrap_or(self.queue[i].last_reason);
            let pos = i + 1;
            if pos != self.queue[i].last_position || reason != self.queue[i].last_reason {
                self.queue[i].last_position = pos;
                self.queue[i].last_reason = reason;
                if let Some(cb) = self.queue[i].req.on_queued.clone() {
                    notes.push((cb, pos, reason));
                }
            }
        }
        notes
    }
}

#[derive(Clone)]
pub struct RunScheduler {
    pub max_concurrent_runs: usize,
    pub max_concurrent_per_agent: usize,
    pub max_queued_runs: usize,
    pub same_cwd_write_policy: SameCwdWritePolicy,
    state: Arc<Mutex<SchedulerState>>,
}

pub struct SchedulerLease {
    pub run_id: String,
    pub host_req_id: String,
    pub session_key: String,
    pub agent_id: String,
    pub origin_key: Option<String>,
    pub write_lock: Option<WriteLockEntry>,
    scheduler: RunScheduler,
    released: bool,
}

impl SchedulerLease {
    pub fn release(mut self) {
        self.release_inner();
    }

    fn release_inner(&mut self) {
        if self.released {
            return;
        }
        self.released = true;
        self.scheduler.release_lease(
            &self.run_id,
            &self.session_key,
            &self.agent_id,
            self.write_lock.is_some(),
        );
    }
}

impl Drop for SchedulerLease {
    fn drop(&mut self) {
        self.release_inner();
    }
}

impl RunScheduler {
    pub fn new(
        max_concurrent_runs: usize,
        max_concurrent_per_agent: Option<usize>,
        max_queued_runs: Option<usize>,
        same_cwd_write_policy: SameCwdWritePolicy,
    ) -> Self {
        let max_c = max_concurrent_runs.clamp(1, 16);
        let max_a = max_concurrent_per_agent
            .unwrap_or_else(|| 2.min(max_c))
            .clamp(1, max_c);
        let max_q = max_queued_runs.unwrap_or(16).min(64);
        Self {
            max_concurrent_runs: max_c,
            max_concurrent_per_agent: max_a,
            max_queued_runs: max_q,
            same_cwd_write_policy,
            state: Arc::new(Mutex::new(SchedulerState {
                active_global: 0,
                active_by_agent: HashMap::new(),
                active_sessions: HashSet::new(),
                active_write_locks: Vec::new(),
                queue: Vec::new(),
            })),
        }
    }

    pub fn active_count(&self) -> usize {
        self.state.lock().map(|g| g.active_global).unwrap_or(0)
    }

    pub fn queued_count(&self) -> usize {
        self.state.lock().map(|g| g.queue.len()).unwrap_or(0)
    }

    pub fn has_session(&self, session_key: &str) -> bool {
        self.state
            .lock()
            .map(|g| g.active_sessions.contains(session_key))
            .unwrap_or(false)
    }

    pub fn try_reserve_session(&self, session_key: &str) -> bool {
        let Ok(mut g) = self.state.lock() else {
            return false;
        };
        g.active_sessions.insert(session_key.to_string())
    }

    pub fn release_session_reservation(&self, session_key: &str) {
        if let Ok(mut g) = self.state.lock() {
            g.active_sessions.remove(session_key);
        }
    }

    fn make_lease(
        &self,
        state: &mut SchedulerState,
        req: &SchedulerAcquireRequest,
        write_lock: Option<WriteLockEntry>,
    ) -> SchedulerLease {
        state.active_global += 1;
        *state
            .active_by_agent
            .entry(req.agent_id.clone())
            .or_insert(0) += 1;
        state.active_sessions.insert(req.session_key.clone());
        if let Some(ref wl) = write_lock {
            state
                .active_write_locks
                .push((req.run_id.clone(), wl.clone()));
        }
        SchedulerLease {
            run_id: req.run_id.clone(),
            host_req_id: req.host_req_id.clone(),
            session_key: req.session_key.clone(),
            agent_id: req.agent_id.clone(),
            origin_key: req.origin_key.clone(),
            write_lock,
            scheduler: self.clone(),
            released: false,
        }
    }

    fn release_lease(&self, run_id: &str, session_key: &str, agent_id: &str, had_write_lock: bool) {
        let mut woken = Vec::new();
        let notes;
        {
            let Ok(mut state) = self.state.lock() else {
                return;
            };
            state.active_global = state.active_global.saturating_sub(1);
            if let Some(count) = state.active_by_agent.get_mut(agent_id) {
                if *count <= 1 {
                    state.active_by_agent.remove(agent_id);
                } else {
                    *count -= 1;
                }
            }
            if had_write_lock {
                state.active_write_locks.retain(|(id, _)| id != run_id);
            }
            state.active_sessions.remove(session_key);

            // Non-HoL FIFO scan to wake every eligible queued entry.
            let mut i = 0;
            while i < state.queue.len() {
                let reason = state.get_block_reason(
                    self.max_concurrent_runs,
                    self.max_concurrent_per_agent,
                    &state.queue[i].req.agent_id,
                    state.queue[i].write_lock.as_ref(),
                );
                if reason.is_none() {
                    let entry = state.queue.remove(i);
                    let lease = self.make_lease(&mut state, &entry.req, entry.write_lock);
                    woken.push((entry.tx, lease));
                    continue;
                }
                state.queue[i].last_reason = reason.unwrap();
                i += 1;
            }
            notes =
                state.take_notifications(self.max_concurrent_runs, self.max_concurrent_per_agent);
        }
        for (tx, lease) in woken {
            let _ = tx.send(Ok(lease));
        }
        for (cb, pos, reason) in notes {
            cb(pos, reason);
        }
    }

    pub async fn acquire(
        &self,
        req: SchedulerAcquireRequest,
        session_pre_reserved: bool,
    ) -> Result<SchedulerLease, SchedulerError> {
        let write_lock = if req.is_mutating {
            let git_root = find_git_root(&req.cwd).map(|p| normalize_lock_path(&p));
            Some(WriteLockEntry {
                cwd_norm: normalize_lock_path(&req.cwd),
                git_root_norm: git_root,
            })
        } else {
            None
        };

        let (rx, queued_notify) = {
            let Ok(mut state) = self.state.lock() else {
                return Err(SchedulerError::concurrency("Scheduler mutex poisoned"));
            };

            if !session_pre_reserved && !state.active_sessions.insert(req.session_key.clone()) {
                return Err(SchedulerError::concurrency(format!(
                    "Session '{}' already has an active or queued run",
                    req.session_key
                )));
            }

            let reason = state.get_block_reason(
                self.max_concurrent_runs,
                self.max_concurrent_per_agent,
                &req.agent_id,
                write_lock.as_ref(),
            );
            if reason.is_none() {
                return Ok(self.make_lease(&mut state, &req, write_lock));
            }
            let reason = reason.unwrap();

            if reason == QueueWaitReason::CwdWriteLock
                && self.same_cwd_write_policy == SameCwdWritePolicy::Reject
            {
                state.active_sessions.remove(&req.session_key);
                return Err(SchedulerError::concurrency(format!(
                    "Workspace '{}' already has an active mutating run",
                    req.cwd.display()
                )));
            }

            if state.queue.len() >= self.max_queued_runs {
                state.active_sessions.remove(&req.session_key);
                return Err(SchedulerError::concurrency(if self.max_queued_runs == 0 {
                    format!("Max concurrent runs ({}) reached", self.max_concurrent_runs)
                } else {
                    format!("Run queue limit ({}) reached", self.max_queued_runs)
                }));
            }

            let (tx, rx) = oneshot::channel();
            let pos = state.queue.len() + 1;
            let cb = req.on_queued.clone();
            state.queue.push(QueuedEntry {
                req,
                write_lock,
                last_position: pos,
                last_reason: reason,
                tx,
            });
            (rx, cb.map(|c| (c, pos, reason)))
        };

        if let Some((cb, pos, reason)) = queued_notify {
            cb(pos, reason);
        }

        rx.await
            .unwrap_or_else(|_| Err(SchedulerError::cancelled("Run cancelled")))
    }

    pub fn cancel(&self, run_id: Option<&str>, request_id: Option<&str>) -> Option<String> {
        let (removed, notes) = {
            let Ok(mut state) = self.state.lock() else {
                return None;
            };
            let idx = state.queue.iter().position(|e| {
                run_id.is_some_and(|r| e.req.run_id == r)
                    || request_id.is_some_and(|q| e.req.host_req_id == q)
            })?;
            let entry = state.queue.remove(idx);
            state.active_sessions.remove(&entry.req.session_key);
            let notes =
                state.take_notifications(self.max_concurrent_runs, self.max_concurrent_per_agent);
            (entry, notes)
        };
        let rid = removed.req.run_id.clone();
        let _ = removed
            .tx
            .send(Err(SchedulerError::cancelled("Run cancelled by user")));
        for (cb, pos, reason) in notes {
            cb(pos, reason);
        }
        Some(rid)
    }

    pub fn cancel_by_origin(&self, origin_key: &str) -> Vec<String> {
        let (removed, notes) = {
            let Ok(mut state) = self.state.lock() else {
                return Vec::new();
            };
            let mut removed = Vec::new();
            let mut i = state.queue.len();
            while i > 0 {
                i -= 1;
                if state.queue[i].req.origin_key.as_deref() == Some(origin_key) {
                    let entry = state.queue.remove(i);
                    state.active_sessions.remove(&entry.req.session_key);
                    removed.push(entry);
                }
            }
            let notes = if !removed.is_empty() {
                state.take_notifications(self.max_concurrent_runs, self.max_concurrent_per_agent)
            } else {
                Vec::new()
            };
            (removed, notes)
        };
        let ids: Vec<String> = removed.iter().map(|e| e.req.run_id.clone()).collect();
        for entry in removed {
            let _ = entry.tx.send(Err(SchedulerError::cancelled(
                "Run cancelled because origin was revoked",
            )));
        }
        for (cb, pos, reason) in notes {
            cb(pos, reason);
        }
        ids
    }

    pub fn cancel_all(&self) {
        let drained = {
            let Ok(mut state) = self.state.lock() else {
                return;
            };
            state.active_sessions.clear();
            std::mem::take(&mut state.queue)
        };
        for entry in drained {
            let _ = entry.tx.send(Err(SchedulerError::cancelled(
                "Run cancelled by host shutdown",
            )));
        }
    }
}
