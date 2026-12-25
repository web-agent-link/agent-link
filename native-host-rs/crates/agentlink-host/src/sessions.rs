use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use chrono::Utc;
use serde::{Deserialize, Serialize};

use crate::security::LockfileStore;

pub const DEFAULT_STALE_SESSION_MS: u64 = 24 * 60 * 60 * 1000;
const RENAME_RETRY_DELAYS_MS: &[u64] = &[25, 75];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PersistedSessionRecord {
    pub session_id: String,
    pub agent_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub agent_session_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    #[serde(default)]
    pub skill_ids: Vec<String>,
    #[serde(default)]
    pub mcp_names: Vec<String>,
    pub created_at: String,
    pub updated_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct SessionsFileData {
    version: u32,
    #[serde(default)]
    sessions: Vec<PersistedSessionRecord>,
}

#[derive(Debug, Clone)]
pub struct SessionUpsertInput {
    pub session_id: String,
    pub agent_id: String,
    pub agent_session_id: Option<String>,
    pub cwd: Option<String>,
    pub skill_ids: Vec<String>,
    pub mcp_names: Vec<String>,
}

fn merge_unique(existing: &[String], incoming: &[String]) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for item in existing.iter().chain(incoming.iter()) {
        if seen.insert(item.clone()) {
            out.push(item.clone());
        }
    }
    out
}

fn is_retryable_rename_error(err: &std::io::Error) -> bool {
    matches!(
        err.kind(),
        std::io::ErrorKind::PermissionDenied | std::io::ErrorKind::WouldBlock
    ) || matches!(err.raw_os_error(), Some(5) | Some(32) | Some(33) | Some(16))
}

pub struct SessionStore {
    pub file_path: PathBuf,
    sessions: HashMap<String, PersistedSessionRecord>,
    dirty: bool,
    write_seq: u64,
}

impl SessionStore {
    pub fn new(agentlink_home: &Path) -> Self {
        let file_path = agentlink_home.join("sessions.json");
        let mut sessions = HashMap::new();
        if let Ok(text) = fs::read_to_string(&file_path) {
            if let Ok(parsed) = serde_json::from_str::<SessionsFileData>(&text) {
                for rec in parsed.sessions {
                    sessions.insert(rec.session_id.clone(), rec);
                }
            }
        }
        Self {
            file_path,
            sessions,
            dirty: false,
            write_seq: 0,
        }
    }

    pub fn list(&self) -> Vec<PersistedSessionRecord> {
        self.sessions.values().cloned().collect()
    }

    pub fn get(&self, session_id: &str) -> Option<&PersistedSessionRecord> {
        self.sessions.get(session_id)
    }

    pub fn upsert(&mut self, input: SessionUpsertInput) -> PersistedSessionRecord {
        let existing = self.sessions.get(&input.session_id);
        let next_skills = merge_unique(
            existing.map(|e| e.skill_ids.as_slice()).unwrap_or(&[]),
            &input.skill_ids,
        );
        let next_mcp = merge_unique(
            existing.map(|e| e.mcp_names.as_slice()).unwrap_or(&[]),
            &input.mcp_names,
        );
        let next_agent_session_id = input
            .agent_session_id
            .or_else(|| existing.and_then(|e| e.agent_session_id.clone()));
        let next_cwd = input.cwd.or_else(|| existing.and_then(|e| e.cwd.clone()));

        if let Some(ex) = existing {
            if ex.agent_id == input.agent_id
                && ex.agent_session_id == next_agent_session_id
                && ex.cwd == next_cwd
                && ex.skill_ids == next_skills
                && ex.mcp_names == next_mcp
            {
                return ex.clone();
            }
        }

        let now = Utc::now().to_rfc3339();
        let record = PersistedSessionRecord {
            session_id: input.session_id.clone(),
            agent_id: input.agent_id,
            agent_session_id: next_agent_session_id,
            cwd: next_cwd,
            skill_ids: next_skills,
            mcp_names: next_mcp,
            created_at: existing
                .map(|e| e.created_at.clone())
                .unwrap_or_else(|| now.clone()),
            updated_at: now,
        };
        self.sessions.insert(input.session_id, record.clone());
        self.dirty = true;
        record
    }

    pub fn delete(&mut self, session_id: &str) -> bool {
        let removed = self.sessions.remove(session_id).is_some();
        if removed {
            self.dirty = true;
        }
        removed
    }

    pub fn flush(&mut self) -> std::io::Result<()> {
        if !self.dirty {
            return Ok(());
        }
        if let Some(parent) = self.file_path.parent() {
            fs::create_dir_all(parent)?;
        }
        self.write_seq += 1;
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp = self.file_path.with_extension(format!(
            "json.{}.{}.{}.tmp",
            std::process::id(),
            nanos,
            self.write_seq
        ));
        let data = SessionsFileData {
            version: 1,
            sessions: self.sessions.values().cloned().collect(),
        };
        let json = serde_json::to_string_pretty(&data)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        fs::write(&tmp, format!("{json}\n"))?;

        let mut delays = RENAME_RETRY_DELAYS_MS.iter().copied();
        loop {
            match fs::rename(&tmp, &self.file_path) {
                Ok(()) => {
                    self.dirty = false;
                    return Ok(());
                }
                Err(err) => {
                    if is_retryable_rename_error(&err) {
                        if let Some(delay) = delays.next() {
                            std::thread::sleep(Duration::from_millis(delay));
                            continue;
                        }
                    }
                    let _ = fs::remove_file(&tmp);
                    return Err(err);
                }
            }
        }
    }
}

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct SweepResult {
    pub removed_dirs: Vec<String>,
    pub pruned_lock_entries: usize,
    pub removed_worktrees: Vec<String>,
}

fn try_prune_git_worktree(worktree_dir: &Path) {
    let git_marker = worktree_dir.join(".git");
    if !git_marker.is_file() {
        return;
    }
    let Ok(text) = fs::read_to_string(&git_marker) else {
        return;
    };
    let Some(git_dir) = text
        .lines()
        .find_map(|line| line.strip_prefix("gitdir:").map(|s| s.trim()))
    else {
        return;
    };
    let norm = git_dir.replace('\\', "/");
    if let Some(idx) = norm.rfind("/.git/worktrees/") {
        let repo_root = PathBuf::from(&git_dir[..idx]);
        let _ = fs::remove_dir_all(git_dir);
        let worktrees_meta = repo_root.join(".git").join("worktrees");
        if worktrees_meta.is_dir() {
            if let Ok(mut entries) = fs::read_dir(&worktrees_meta) {
                if entries.next().is_none() {
                    let _ = fs::remove_dir(&worktrees_meta);
                }
            }
        }
    }
}

pub fn sweep_stale_worktree_dirs(
    agentlink_home: &Path,
    max_age_ms: u64,
    now_ms: u64,
) -> Vec<String> {
    let root = agentlink_home.join("worktrees");
    let mut removed = Vec::new();
    let Ok(entries) = fs::read_dir(&root) else {
        return removed;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if !path.is_dir() {
            continue;
        }
        if let Ok(meta) = fs::metadata(&path) {
            if let Ok(modified) = meta.modified() {
                let mtime_ms = modified
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_millis() as u64)
                    .unwrap_or(0);
                if now_ms.saturating_sub(mtime_ms) >= max_age_ms {
                    try_prune_git_worktree(&path);
                    if fs::remove_dir_all(&path).is_ok() {
                        removed.push(entry.file_name().to_string_lossy().to_string());
                    }
                }
            }
        }
    }
    removed
}

pub fn sweep_stale_session_dirs(
    agentlink_home: &Path,
    max_age_ms: u64,
    now_ms: u64,
) -> SweepResult {
    let sessions_root = agentlink_home.join("sessions");
    let mut removed_dirs = Vec::new();

    if let Ok(entries) = fs::read_dir(&sessions_root) {
        for entry in entries.flatten() {
            let path = entry.path();
            if !path.is_dir() {
                continue;
            }
            if let Ok(meta) = fs::metadata(&path) {
                if let Ok(modified) = meta.modified() {
                    let mtime_ms = modified
                        .duration_since(UNIX_EPOCH)
                        .map(|d| d.as_millis() as u64)
                        .unwrap_or(0);
                    if now_ms.saturating_sub(mtime_ms) >= max_age_ms
                        && fs::remove_dir_all(&path).is_ok()
                    {
                        removed_dirs.push(entry.file_name().to_string_lossy().to_string());
                    }
                }
            }
        }
    }

    let mut pruned_lock_entries = 0usize;
    if !removed_dirs.is_empty() {
        let removed_set: HashSet<&str> = removed_dirs.iter().map(String::as_str).collect();
        let store = LockfileStore::new(agentlink_home);
        let mut lock = store.read();
        let before = lock.skills.len();
        lock.skills.retain(|s| {
            !s.session_id
                .as_deref()
                .is_some_and(|sid| removed_set.contains(sid))
        });
        pruned_lock_entries = before - lock.skills.len();
        if pruned_lock_entries > 0 {
            let _ = store.write(&lock);
        }
    }

    let removed_worktrees = sweep_stale_worktree_dirs(agentlink_home, max_age_ms, now_ms);
    SweepResult {
        removed_dirs,
        pruned_lock_entries,
        removed_worktrees,
    }
}

pub fn now_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
