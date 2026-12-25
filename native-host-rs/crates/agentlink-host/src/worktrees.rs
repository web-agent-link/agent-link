use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use agentlink_core::{is_session_key, ErrorCode};
use thiserror::Error;
use tokio::process::Command;

use crate::process::configure_command;
use crate::scheduler::find_git_root;
use crate::security::{assert_no_symlink_in_subpath, resolve_safe_real_path};

pub const DEFAULT_WORKTREES_DIR_NAME: &str = "worktrees";

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct EnsuredWorktree {
    pub cwd: PathBuf,
    pub worktree_root: PathBuf,
    pub repo_root: PathBuf,
    pub created: bool,
}

#[derive(Debug, Error)]
#[error("{message}")]
pub struct WorktreeError {
    pub code: ErrorCode,
    pub message: String,
}

impl WorktreeError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

pub type GitExecFn =
    Arc<dyn Fn(&[String], &Path) -> Result<(String, String), String> + Send + Sync>;

fn default_git_exec(args: &[String], cwd: &Path) -> Result<(String, String), String> {
    let mut cmd = std::process::Command::new("git");
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    let out = cmd.output().map_err(|e| e.to_string())?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    if !out.status.success() {
        let detail = if !stderr.trim().is_empty() {
            stderr.trim().to_string()
        } else {
            format!("git exited with {:?}", out.status.code())
        };
        return Err(detail);
    }
    Ok((stdout, stderr))
}

#[allow(dead_code)]
async fn _unused_async_git(args: &[String], cwd: &Path) -> Result<(String, String), String> {
    let mut cmd = Command::new("git");
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    configure_command(&mut cmd);
    let out = tokio::time::timeout(Duration::from_secs(15), cmd.output())
        .await
        .map_err(|_| "git command timed out".to_string())?
        .map_err(|e| e.to_string())?;
    let stdout = String::from_utf8_lossy(&out.stdout).to_string();
    let stderr = String::from_utf8_lossy(&out.stderr).to_string();
    if !out.status.success() {
        return Err(stderr.trim().to_string());
    }
    Ok((stdout, stderr))
}

fn norm_cmp(p: &Path) -> String {
    let s = p.to_string_lossy();
    if cfg!(windows) {
        s.to_ascii_lowercase()
    } else {
        s.into_owned()
    }
}

#[derive(Clone)]
pub struct WorktreeManager {
    pub worktrees_root: PathBuf,
    git_exec: GitExecFn,
    active: Arc<Mutex<HashMap<String, (PathBuf, PathBuf)>>>,
}

impl WorktreeManager {
    pub fn new(agentlink_home: &Path, git_exec: Option<GitExecFn>) -> Self {
        Self {
            worktrees_root: agentlink_home.join(DEFAULT_WORKTREES_DIR_NAME),
            git_exec: git_exec.unwrap_or_else(|| Arc::new(default_git_exec)),
            active: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    fn worktree_path_for_session(&self, session_key: &str) -> Result<PathBuf, WorktreeError> {
        if !is_session_key(session_key) {
            return Err(WorktreeError::new(
                ErrorCode::InvalidRequest,
                format!("Invalid sessionKey '{session_key}'"),
            ));
        }
        let target = self.worktrees_root.join(session_key);
        assert_no_symlink_in_subpath(&target, &self.worktrees_root)
            .map_err(|e| WorktreeError::new(ErrorCode::PathRejected, e))?;
        Ok(target)
    }

    pub fn ensure_worktree(
        &self,
        session_key: &str,
        cwd: &Path,
    ) -> Result<EnsuredWorktree, WorktreeError> {
        let repo_root = find_git_root(cwd).ok_or_else(|| {
            WorktreeError::new(
                ErrorCode::InvalidRequest,
                format!(
                    "isolateWorktree requires a Git repository, but '{}' is not inside one",
                    cwd.display()
                ),
            )
        })?;
        let worktree_root = self.worktree_path_for_session(session_key)?;
        let rel_subdir = cwd.strip_prefix(&repo_root).map_err(|_| {
            WorktreeError::new(
                ErrorCode::PathRejected,
                format!(
                    "Workspace '{}' escapes git root '{}'",
                    cwd.display(),
                    repo_root.display()
                ),
            )
        })?;

        if let Some((existing_wt, existing_repo)) = self
            .active
            .lock()
            .ok()
            .and_then(|g| g.get(session_key).cloned())
        {
            if norm_cmp(&existing_repo) == norm_cmp(&repo_root) && existing_wt.exists() {
                let effective = if rel_subdir.as_os_str().is_empty() {
                    existing_wt.clone()
                } else {
                    existing_wt.join(rel_subdir)
                };
                return Ok(EnsuredWorktree {
                    cwd: effective,
                    worktree_root: existing_wt,
                    repo_root,
                    created: false,
                });
            }
            let _ = self.remove_worktree(session_key);
        }

        fs::create_dir_all(&self.worktrees_root)
            .map_err(|e| WorktreeError::new(ErrorCode::ExecFailed, e.to_string()))?;
        assert_no_symlink_in_subpath(&worktree_root, &self.worktrees_root)
            .map_err(|e| WorktreeError::new(ErrorCode::PathRejected, e))?;

        if worktree_root.exists() {
            let wt_str = worktree_root.to_string_lossy().to_string();
            let _ = (self.git_exec)(
                &["worktree".into(), "remove".into(), "--force".into(), wt_str],
                &repo_root,
            );
            let _ = fs::remove_dir_all(&worktree_root);
        }

        let wt_str = worktree_root.to_string_lossy().to_string();
        (self.git_exec)(
            &[
                "worktree".into(),
                "add".into(),
                "--detach".into(),
                wt_str,
                "HEAD".into(),
            ],
            &repo_root,
        )
        .map_err(|e| {
            WorktreeError::new(
                ErrorCode::ExecFailed,
                format!("Failed to create git worktree: {e}"),
            )
        })?;

        let real_wt = resolve_safe_real_path(&worktree_root).unwrap_or(worktree_root);
        if let Ok(mut g) = self.active.lock() {
            g.insert(
                session_key.to_string(),
                (real_wt.clone(), repo_root.clone()),
            );
        }
        let effective = if rel_subdir.as_os_str().is_empty() {
            real_wt.clone()
        } else {
            real_wt.join(rel_subdir)
        };
        Ok(EnsuredWorktree {
            cwd: effective,
            worktree_root: real_wt,
            repo_root,
            created: true,
        })
    }

    pub fn get_active(&self, session_key: &str) -> Option<(PathBuf, PathBuf)> {
        self.active.lock().ok()?.get(session_key).cloned()
    }

    pub fn remove_worktree(&self, session_key: &str) -> bool {
        if !is_session_key(session_key) {
            return false;
        }
        let entry = self
            .active
            .lock()
            .ok()
            .and_then(|mut g| g.remove(session_key));
        let wt_root = entry
            .as_ref()
            .map(|(w, _)| w.clone())
            .unwrap_or_else(|| self.worktrees_root.join(session_key));
        if entry.is_none() && !wt_root.exists() {
            return false;
        }
        if let Some((w, repo)) = entry {
            let ws = w.to_string_lossy().to_string();
            let _ = (self.git_exec)(
                &["worktree".into(), "remove".into(), "--force".into(), ws],
                &repo,
            );
            let _ = (self.git_exec)(&["worktree".into(), "prune".into()], &repo);
        }
        let _ = fs::remove_dir_all(&wt_root);
        true
    }

    pub fn remove_by_origin(&self, origin_key: &str) -> usize {
        let prefix = format!("{origin_key}__");
        let mut keys = HashSet::new();
        if let Ok(g) = self.active.lock() {
            for k in g.keys() {
                if k.starts_with(&prefix) {
                    keys.insert(k.clone());
                }
            }
        }
        if let Ok(entries) = fs::read_dir(&self.worktrees_root) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if entry.path().is_dir() && name.starts_with(&prefix) {
                    keys.insert(name);
                }
            }
        }
        let mut removed = 0;
        for k in keys {
            if self.remove_worktree(&k) {
                removed += 1;
            }
        }
        removed
    }

    pub fn remove_all(&self) {
        let keys: Vec<String> = self
            .active
            .lock()
            .map(|g| g.keys().cloned().collect())
            .unwrap_or_default();
        for k in keys {
            let _ = self.remove_worktree(&k);
        }
    }
}
