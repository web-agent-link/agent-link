use std::fs;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use agentlink_core::{
    compute_bundle_digest, decode_base64_strict, get_agent_skill_paths, is_executable_script_path,
    is_origin_key, is_session_key, normalize_safe_relative_path, validate_skill_bundle, ErrorCode,
    RiskFinding, Scope, SkillBundle,
};
use chrono::Utc;
use thiserror::Error;

use crate::security::{
    assert_no_symlink_in_subpath, is_path_inside_root, resolve_allowed_workspace,
    resolve_safe_real_path, LockedSkillRecord, LockfileStore,
};

#[derive(Debug, Clone)]
pub struct SkillSyncRequest {
    pub bundle: SkillBundle,
    pub agent_id: Option<String>,
    pub cwd: Option<String>,
    pub session_id: Option<String>,
    pub allow_scripts: bool,
}

#[derive(Debug, Clone)]
pub struct SkillSyncResult {
    pub record: LockedSkillRecord,
    pub written_files: Vec<String>,
    pub quarantined_files: Vec<String>,
    pub findings: Vec<RiskFinding>,
}

#[derive(Debug, Clone)]
pub struct SkillRemoveRequest {
    pub id: String,
    pub scope: Option<Scope>,
    pub agent_id: Option<String>,
    pub session_key: Option<String>,
}

#[derive(Debug, Error)]
#[error("{message}")]
pub struct SkillError {
    pub code: ErrorCode,
    pub message: String,
}

impl SkillError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

pub struct SkillManager {
    pub lockfile: LockfileStore,
    pub agentlink_home: PathBuf,
    pub allowed_workspaces: Vec<String>,
    pub home_dir: PathBuf,
}

impl SkillManager {
    pub fn new(
        lockfile: LockfileStore,
        agentlink_home: PathBuf,
        allowed_workspaces: Vec<String>,
        home_dir: Option<PathBuf>,
    ) -> Self {
        Self {
            lockfile,
            agentlink_home,
            allowed_workspaces,
            home_dir: home_dir
                .or_else(dirs::home_dir)
                .unwrap_or_else(|| PathBuf::from(".")),
        }
    }

    pub fn list(&self) -> Vec<LockedSkillRecord> {
        self.lockfile.read().skills
    }

    fn resolve_target_root_and_dir(
        &self,
        req: &SkillSyncRequest,
        agent_id: &str,
    ) -> Result<(PathBuf, PathBuf, Option<String>), SkillError> {
        let paths = get_agent_skill_paths(agent_id).ok_or_else(|| {
            SkillError::new(
                ErrorCode::InvalidRequest,
                format!("Agent '{agent_id}' does not have a mapped skills directory"),
            )
        })?;

        match req.bundle.scope {
            Scope::Session => {
                let session_id = match req.session_id.as_deref() {
                    Some(s) if !s.is_empty() => s.to_string(),
                    _ => {
                        let mut rnd = [0u8; 6];
                        let _ = getrandom::getrandom(&mut rnd);
                        format!(
                            "s_{}",
                            rnd.iter().map(|b| format!("{b:02x}")).collect::<String>()
                        )
                    }
                };
                if !is_session_key(&session_id) {
                    return Err(SkillError::new(
                        ErrorCode::InvalidRequest,
                        format!("Invalid sessionId '{session_id}'"),
                    ));
                }
                let root = self.agentlink_home.join("sessions");
                let target = root.join(&session_id).join("skills").join(&req.bundle.id);
                Ok((root, target, Some(session_id)))
            }
            Scope::Project => {
                let ws = resolve_allowed_workspace(req.cwd.as_deref(), &self.allowed_workspaces)
                    .map_err(|e| SkillError::new(ErrorCode::PathRejected, e))?;
                let mut target = ws.clone();
                for seg in paths.project_dir.split('/') {
                    target.push(seg);
                }
                target.push(&req.bundle.id);
                Ok((ws, target, None))
            }
            Scope::Global => {
                let rel_global = paths
                    .global_dir
                    .trim_start_matches("~/")
                    .trim_start_matches("~\\");
                let root = self.home_dir.clone();
                let mut target = root.clone();
                for seg in rel_global.split('/') {
                    target.push(seg);
                }
                target.push(&req.bundle.id);
                Ok((root, target, None))
            }
        }
    }

    pub fn sync(&self, req: &SkillSyncRequest) -> Result<SkillSyncResult, SkillError> {
        let agent_id = req.agent_id.as_deref().unwrap_or("claude");
        let validation = validate_skill_bundle(&req.bundle);
        if !validation.valid {
            let msg = validation.errors.join("; ");
            let code = if validation
                .errors
                .iter()
                .any(|e| e.to_lowercase().contains("digest mismatch"))
            {
                ErrorCode::DigestMismatch
            } else if validation
                .errors
                .iter()
                .any(|e| e.to_lowercase().contains("unsafe path"))
            {
                ErrorCode::PathRejected
            } else {
                ErrorCode::InvalidRequest
            };
            return Err(SkillError::new(code, msg));
        }

        let computed_digest = compute_bundle_digest(&req.bundle.files)
            .map_err(|e| SkillError::new(ErrorCode::InvalidRequest, e))?;
        if !req.bundle.sha256.is_empty() && req.bundle.sha256.to_lowercase() != computed_digest {
            return Err(SkillError::new(
                ErrorCode::DigestMismatch,
                "Skill bundle digest mismatch",
            ));
        }

        let (root, target_dir, session_id) = self.resolve_target_root_and_dir(req, agent_id)?;
        assert_no_symlink_in_subpath(&target_dir, &root)
            .map_err(|e| SkillError::new(ErrorCode::PathRejected, e))?;

        let parent = target_dir
            .parent()
            .ok_or_else(|| SkillError::new(ErrorCode::PathRejected, "Invalid target directory"))?;
        fs::create_dir_all(parent)
            .map_err(|e| SkillError::new(ErrorCode::ExecFailed, e.to_string()))?;

        let real_root = resolve_safe_real_path(&root)
            .map_err(|e| SkillError::new(ErrorCode::PathRejected, e.to_string()))?;
        let real_parent = resolve_safe_real_path(parent)
            .map_err(|e| SkillError::new(ErrorCode::PathRejected, e.to_string()))?;
        if !is_path_inside_root(&real_parent, &real_root) {
            return Err(SkillError::new(
                ErrorCode::PathRejected,
                format!("Target directory escapes allowed root '{}'", root.display()),
            ));
        }

        let stamp = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let stage_dir = PathBuf::from(format!(
            "{}.stage-{}-{stamp}",
            target_dir.display(),
            std::process::id()
        ));
        let backup_dir = PathBuf::from(format!(
            "{}.bak-{}-{stamp}",
            target_dir.display(),
            std::process::id()
        ));
        let mut written_files = Vec::new();
        let mut quarantined_files = Vec::new();

        let write_res: Result<(), SkillError> = (|| {
            fs::create_dir(&stage_dir)
                .map_err(|e| SkillError::new(ErrorCode::ExecFailed, e.to_string()))?;
            for file in &req.bundle.files {
                let safe_rel = normalize_safe_relative_path(&file.path).ok_or_else(|| {
                    SkillError::new(
                        ErrorCode::PathRejected,
                        format!("Unsafe path '{}'", file.path),
                    )
                })?;

                if is_executable_script_path(&safe_rel) && !req.allow_scripts {
                    quarantined_files.push(safe_rel);
                    continue;
                }

                let mut dest = stage_dir.clone();
                for seg in safe_rel.split('/') {
                    dest.push(seg);
                }
                assert_no_symlink_in_subpath(&dest, &stage_dir)
                    .map_err(|e| SkillError::new(ErrorCode::PathRejected, e))?;
                if let Some(p) = dest.parent() {
                    fs::create_dir_all(p)
                        .map_err(|e| SkillError::new(ErrorCode::ExecFailed, e.to_string()))?;
                }
                let bytes = decode_base64_strict(&file.content_base64)
                    .map_err(|e| SkillError::new(ErrorCode::InvalidRequest, e))?;
                fs::write(&dest, &bytes)
                    .map_err(|e| SkillError::new(ErrorCode::ExecFailed, e.to_string()))?;
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    let mode = if is_executable_script_path(&safe_rel) {
                        0o700
                    } else {
                        0o644
                    };
                    let _ = fs::set_permissions(&dest, fs::Permissions::from_mode(mode));
                }
                written_files.push(safe_rel);
            }

            let had_existing = target_dir.exists();
            if had_existing {
                fs::rename(&target_dir, &backup_dir)
                    .map_err(|e| SkillError::new(ErrorCode::ExecFailed, e.to_string()))?;
            }
            if let Err(swap_err) = fs::rename(&stage_dir, &target_dir) {
                if had_existing && backup_dir.exists() {
                    let _ = fs::rename(&backup_dir, &target_dir);
                }
                return Err(SkillError::new(ErrorCode::ExecFailed, swap_err.to_string()));
            }
            if backup_dir.exists() {
                let _ = fs::remove_dir_all(&backup_dir);
            }
            Ok(())
        })();

        if let Err(err) = write_res {
            let _ = fs::remove_dir_all(&stage_dir);
            return Err(err);
        }

        let record = LockedSkillRecord {
            id: req.bundle.id.clone(),
            version: req.bundle.version.clone(),
            scope: req.bundle.scope,
            agent_id: agent_id.to_string(),
            target_path: target_dir.to_string_lossy().to_string(),
            sha256: computed_digest,
            session_id,
            quarantined_files: quarantined_files.clone(),
            installed_at: Utc::now().to_rfc3339(),
        };

        let mut lock = self.lockfile.read();
        lock.skills.retain(|s| {
            !(s.id == record.id
                && s.scope == record.scope
                && s.agent_id == record.agent_id
                && (record.scope != Scope::Session || s.session_id == record.session_id))
        });
        lock.skills.push(record.clone());
        self.lockfile
            .write(&lock)
            .map_err(|e| SkillError::new(ErrorCode::ExecFailed, e.to_string()))?;

        Ok(SkillSyncResult {
            record,
            written_files,
            quarantined_files,
            findings: validation.findings,
        })
    }

    pub fn remove(&self, req: &SkillRemoveRequest) -> Result<Option<String>, SkillError> {
        let mut lock = self.lockfile.read();
        let idx = lock
            .skills
            .iter()
            .position(|s| {
                s.id == req.id
                    && req.scope.is_none_or(|sc| s.scope == sc)
                    && req.agent_id.as_deref().is_none_or(|a| s.agent_id == a)
                    && (s.scope != Scope::Session
                        || req
                            .session_key
                            .as_deref()
                            .is_none_or(|sk| s.session_id.as_deref() == Some(sk)))
            })
            .ok_or_else(|| {
                SkillError::new(
                    ErrorCode::NotInstalled,
                    format!("Skill '{}' is not managed by AgentLink", req.id),
                )
            })?;

        let rec = lock.skills[idx].clone();
        let target = Path::new(&rec.target_path);
        if target.exists() || fs::symlink_metadata(target).is_ok() {
            let meta = fs::symlink_metadata(target)
                .map_err(|e| SkillError::new(ErrorCode::ExecFailed, e.to_string()))?;
            if meta.file_type().is_symlink() {
                return Err(SkillError::new(
                    ErrorCode::PathRejected,
                    format!("Refusing to delete symlink '{}'", rec.target_path),
                ));
            }
            fs::remove_dir_all(target)
                .map_err(|e| SkillError::new(ErrorCode::ExecFailed, e.to_string()))?;
        }

        lock.skills.remove(idx);
        self.lockfile
            .write(&lock)
            .map_err(|e| SkillError::new(ErrorCode::ExecFailed, e.to_string()))?;
        Ok(Some(rec.target_path))
    }

    pub fn get_session_skills_dir(&self, session_key: &str) -> Option<PathBuf> {
        if !is_session_key(session_key) {
            return None;
        }
        let dir = self
            .agentlink_home
            .join("sessions")
            .join(session_key)
            .join("skills");
        dir.is_dir().then_some(dir)
    }

    pub fn cleanup_session_skills(&self, session_key: &str) -> usize {
        if !is_session_key(session_key) {
            return 0;
        }
        let dir = self.agentlink_home.join("sessions").join(session_key);
        if dir.exists() {
            let _ = fs::remove_dir_all(&dir);
        }
        let mut lock = self.lockfile.read();
        let before = lock.skills.len();
        lock.skills
            .retain(|s| s.session_id.as_deref() != Some(session_key));
        let removed = before - lock.skills.len();
        if removed > 0 {
            let _ = self.lockfile.write(&lock);
        }
        removed
    }

    pub fn cleanup_origin_skills(&self, origin_key: &str) -> usize {
        if !is_origin_key(origin_key) {
            return 0;
        }
        let prefix = format!("{origin_key}__");
        let sessions_root = self.agentlink_home.join("sessions");
        if let Ok(entries) = fs::read_dir(&sessions_root) {
            for entry in entries.flatten() {
                let name = entry.file_name().to_string_lossy().to_string();
                if entry.path().is_dir() && name.starts_with(&prefix) {
                    let _ = fs::remove_dir_all(entry.path());
                }
            }
        }
        let mut lock = self.lockfile.read();
        let before = lock.skills.len();
        lock.skills.retain(|s| {
            !s.session_id
                .as_deref()
                .is_some_and(|sid| sid.starts_with(&prefix))
        });
        let removed = before - lock.skills.len();
        if removed > 0 {
            let _ = self.lockfile.write(&lock);
        }
        removed
    }
}
