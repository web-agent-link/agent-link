use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Component, Path, PathBuf};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use agentlink_core::{is_origin_key, is_session_key, Scope, WorkspaceInfo};
use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use serde::{Deserialize, Serialize};

const REALPATH_CACHE_TTL: Duration = Duration::from_secs(15);
const MAX_REALPATH_CACHE_ENTRIES: usize = 256;

static REALPATH_CACHE: LazyLock<Mutex<RealpathCache>> =
    LazyLock::new(|| Mutex::new(RealpathCache::default()));

#[derive(Default)]
struct RealpathCache {
    map: HashMap<PathBuf, (PathBuf, Instant)>,
    order: Vec<PathBuf>,
}

pub fn derive_session_key(origin_key: Option<&str>, session_id: &str) -> Result<String, String> {
    if !is_session_key(session_id) {
        return Err(format!("Invalid sessionId '{session_id}'"));
    }
    let Some(ok) = origin_key else {
        return Ok(session_id.to_string());
    };
    if !is_origin_key(ok) {
        return Err(format!("Invalid originKey '{ok}'"));
    }
    let combined = format!("{ok}__{session_id}");
    if !is_session_key(&combined) {
        return Err("Derived sessionKey exceeds 128 characters".to_string());
    }
    Ok(combined)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
#[serde(rename_all = "lowercase")]
pub enum SameCwdWritePolicy {
    #[default]
    Queue,
    Reject,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomAgentDef {
    pub id: String,
    pub label: String,
    pub command: String,
    pub args_template: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct HostConfig {
    pub allowed_workspaces: Vec<String>,
    pub allow_unsafe_modes: bool,
    pub allow_stdio_mcp: bool,
    pub max_concurrent_runs: usize,
    pub max_concurrent_per_agent: usize,
    pub max_queued_runs: usize,
    pub max_warm_workers: usize,
    pub worker_idle_ttl_ms: u64,
    pub enable_persistent_workers: bool,
    pub enable_acp_transports: bool,
    pub enable_codex_app_server: bool,
    pub enable_shared_codex_app_server: bool,
    pub same_cwd_write_policy: SameCwdWritePolicy,
    pub delta_coalesce_ms: u64,
    pub run_timeout_ms: u64,
    pub custom_agents: Vec<CustomAgentDef>,
}

impl HostConfig {
    pub fn defaults(default_cwd: String) -> Self {
        Self {
            allowed_workspaces: vec![default_cwd],
            allow_unsafe_modes: false,
            allow_stdio_mcp: false,
            max_concurrent_runs: 4,
            max_concurrent_per_agent: 2,
            max_queued_runs: 16,
            max_warm_workers: 4,
            worker_idle_ttl_ms: 300_000,
            enable_persistent_workers: true,
            enable_acp_transports: true,
            enable_codex_app_server: true,
            enable_shared_codex_app_server: false,
            same_cwd_write_policy: SameCwdWritePolicy::Queue,
            delta_coalesce_ms: 16,
            run_timeout_ms: 5 * 60 * 1000,
            custom_agents: Vec::new(),
        }
    }
}

pub fn default_agentlink_home() -> PathBuf {
    dirs::home_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join(".agentlink")
}

pub fn resolve_agentlink_home() -> PathBuf {
    if let Ok(env_home) = std::env::var("AGENTLINK_HOME") {
        let trimmed = env_home.trim();
        if !trimmed.is_empty() {
            let p = PathBuf::from(trimmed);
            return if p.is_absolute() {
                p
            } else {
                std::env::current_dir()
                    .unwrap_or_else(|_| PathBuf::from("."))
                    .join(p)
            };
        }
    }
    default_agentlink_home()
}

pub fn load_host_config(default_cwd: &str, home_dir: &Path) -> HostConfig {
    let base = HostConfig::defaults(default_cwd.to_string());
    let cfg_path = home_dir.join("config.json");
    let Ok(raw_text) = fs::read_to_string(&cfg_path) else {
        return base;
    };
    let Ok(raw) = serde_json::from_str::<serde_json::Value>(&raw_text) else {
        return base;
    };
    let Some(obj) = raw.as_object() else {
        return base;
    };

    let max_concurrent_runs = obj
        .get("maxConcurrentRuns")
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite() && *n >= 1.0)
        .map(|n| (n.floor() as usize).min(16))
        .unwrap_or(base.max_concurrent_runs);

    let max_concurrent_per_agent = obj
        .get("maxConcurrentPerAgent")
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite() && *n >= 1.0)
        .map(|n| (n.floor() as usize).min(max_concurrent_runs))
        .unwrap_or_else(|| 2.min(max_concurrent_runs));

    let max_queued_runs = obj
        .get("maxQueuedRuns")
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite() && *n >= 0.0)
        .map(|n| (n.floor() as usize).min(64))
        .unwrap_or(base.max_queued_runs);

    let max_warm_workers = obj
        .get("maxWarmWorkers")
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite() && *n >= 0.0)
        .map(|n| (n.floor() as usize).min(16))
        .unwrap_or(base.max_warm_workers);

    let worker_idle_ttl_ms = obj
        .get("workerIdleTtlMs")
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite() && *n >= 0.0)
        .map(|n| n.floor() as u64)
        .unwrap_or(base.worker_idle_ttl_ms);

    let delta_coalesce_ms = obj
        .get("deltaCoalesceMs")
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite())
        .map(|n| n.floor().clamp(0.0, 100.0) as u64)
        .unwrap_or(base.delta_coalesce_ms);

    let run_timeout_ms = obj
        .get("runTimeoutMs")
        .and_then(|v| v.as_f64())
        .filter(|n| n.is_finite() && *n >= 1000.0)
        .map(|n| n.floor() as u64)
        .unwrap_or(base.run_timeout_ms);

    let allowed_workspaces = obj
        .get("allowedWorkspaces")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(ToOwned::to_owned))
                .collect::<Vec<_>>()
        })
        .filter(|v| !v.is_empty())
        .unwrap_or(base.allowed_workspaces);

    let same_cwd_write_policy = match obj.get("sameCwdWritePolicy").and_then(|v| v.as_str()) {
        Some("reject") => SameCwdWritePolicy::Reject,
        _ => SameCwdWritePolicy::Queue,
    };

    let custom_agents = obj
        .get("customAgents")
        .and_then(|v| serde_json::from_value::<Vec<CustomAgentDef>>(v.clone()).ok())
        .unwrap_or_default();

    HostConfig {
        allowed_workspaces,
        allow_unsafe_modes: obj
            .get("allowUnsafeModes")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        allow_stdio_mcp: obj
            .get("allowStdioMcp")
            .and_then(|v| v.as_bool())
            .unwrap_or(false),
        max_concurrent_runs,
        max_concurrent_per_agent,
        max_queued_runs,
        max_warm_workers,
        worker_idle_ttl_ms,
        enable_persistent_workers: obj
            .get("enablePersistentWorkers")
            .and_then(|v| v.as_bool())
            .unwrap_or(base.enable_persistent_workers),
        enable_acp_transports: obj
            .get("enableAcpTransports")
            .and_then(|v| v.as_bool())
            .unwrap_or(base.enable_acp_transports),
        enable_codex_app_server: obj
            .get("enableCodexAppServer")
            .and_then(|v| v.as_bool())
            .unwrap_or(base.enable_codex_app_server),
        enable_shared_codex_app_server: obj
            .get("enableSharedCodexAppServer")
            .and_then(|v| v.as_bool())
            .unwrap_or(base.enable_shared_codex_app_server),
        same_cwd_write_policy,
        delta_coalesce_ms,
        run_timeout_ms,
        custom_agents,
    }
}

pub fn resolve_safe_real_path(target: &Path) -> std::io::Result<PathBuf> {
    let abs = if target.is_absolute() {
        target.to_path_buf()
    } else {
        std::env::current_dir()?.join(target)
    };
    dunce::canonicalize(abs)
}

pub fn clear_realpath_cache() {
    if let Ok(mut cache) = REALPATH_CACHE.lock() {
        cache.map.clear();
        cache.order.clear();
    }
}

pub fn resolve_safe_real_path_cached(target: &Path) -> std::io::Result<PathBuf> {
    let abs = if target.is_absolute() {
        target.to_path_buf()
    } else {
        std::env::current_dir()?.join(target)
    };
    let now = Instant::now();

    if let Ok(cache) = REALPATH_CACHE.lock() {
        if let Some((real, expires)) = cache.map.get(&abs) {
            if *expires > now {
                return Ok(real.clone());
            }
        }
    }

    match dunce::canonicalize(&abs) {
        Ok(real) => {
            if let Ok(mut cache) = REALPATH_CACHE.lock() {
                if cache.map.len() >= MAX_REALPATH_CACHE_ENTRIES && !cache.map.contains_key(&abs) {
                    if let Some(oldest) = cache.order.first().cloned() {
                        cache.order.remove(0);
                        cache.map.remove(&oldest);
                    }
                }
                if !cache.map.contains_key(&abs) {
                    cache.order.push(abs.clone());
                }
                cache
                    .map
                    .insert(abs, (real.clone(), now + REALPATH_CACHE_TTL));
            }
            Ok(real)
        }
        Err(err) => {
            if let Ok(mut cache) = REALPATH_CACHE.lock() {
                cache.map.remove(&abs);
                cache.order.retain(|p| p != &abs);
            }
            Err(err)
        }
    }
}

pub fn is_path_inside_root(candidate: &Path, root: &Path) -> bool {
    if candidate == root {
        return true;
    }
    #[cfg(windows)]
    {
        let c = candidate.to_string_lossy().to_ascii_lowercase();
        let r = root.to_string_lossy().to_ascii_lowercase();
        if c == r {
            return true;
        }
        let prefix = if r.ends_with('\\') || r.ends_with('/') {
            r
        } else {
            format!("{r}\\")
        };
        c.starts_with(&prefix)
    }
    #[cfg(not(windows))]
    {
        candidate.starts_with(root)
    }
}

pub fn assert_no_symlink_in_subpath(target: &Path, root: &Path) -> Result<(), String> {
    let abs_root = if root.is_absolute() {
        root.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|e| e.to_string())?
            .join(root)
    };
    let abs_target = if target.is_absolute() {
        target.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|e| e.to_string())?
            .join(target)
    };

    if !is_path_inside_root(&abs_target, &abs_root) {
        return Err(format!(
            "Path '{}' escapes root '{}'",
            target.display(),
            root.display()
        ));
    }

    if abs_root.exists() || fs::symlink_metadata(&abs_root).is_ok() {
        if let Ok(meta) = fs::symlink_metadata(&abs_root) {
            if meta.file_type().is_symlink() {
                return Err(format!(
                    "Root path '{}' must not be a symlink",
                    abs_root.display()
                ));
            }
        }
    }

    let Ok(rel) = abs_target.strip_prefix(&abs_root) else {
        return Err(format!(
            "Path '{}' escapes root '{}'",
            target.display(),
            root.display()
        ));
    };

    let mut current = abs_root;
    for comp in rel.components() {
        match comp {
            Component::ParentDir => {
                return Err(format!(
                    "Path '{}' escapes root '{}'",
                    target.display(),
                    root.display()
                ));
            }
            Component::CurDir => continue,
            other => {
                current.push(other);
                match fs::symlink_metadata(&current) {
                    Ok(meta) => {
                        if meta.file_type().is_symlink() {
                            return Err(format!(
                                "Refusing symlink/junction path component '{}'",
                                current.display()
                            ));
                        }
                    }
                    Err(_) => break,
                }
            }
        }
    }
    Ok(())
}

pub fn resolve_allowed_workspace(
    requested_cwd: Option<&str>,
    allowed_roots: &[String],
) -> Result<PathBuf, String> {
    let real_roots: Vec<PathBuf> = allowed_roots
        .iter()
        .filter_map(|r| resolve_safe_real_path(Path::new(r)).ok())
        .collect();
    if real_roots.is_empty() {
        return Err("No valid allowlisted workspaces exist".to_string());
    }
    let Some(cwd) = requested_cwd else {
        return Ok(real_roots[0].clone());
    };
    let real_candidate = resolve_safe_real_path(Path::new(cwd))
        .map_err(|e| format!("Invalid workspace '{cwd}': {e}"))?;
    if real_roots
        .iter()
        .any(|root| is_path_inside_root(&real_candidate, root))
    {
        Ok(real_candidate)
    } else {
        Err(format!(
            "Requested cwd '{cwd}' is outside allowlisted workspaces"
        ))
    }
}

pub fn list_allowed_workspaces(allowed_roots: &[String]) -> Vec<WorkspaceInfo> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    for root in allowed_roots {
        let Ok(real) = resolve_safe_real_path(Path::new(root)) else {
            continue;
        };
        let real_str = real.to_string_lossy().to_string();
        let key = if cfg!(windows) {
            real_str.to_lowercase()
        } else {
            real_str.clone()
        };
        if !seen.insert(key.clone()) {
            continue;
        }
        let id = URL_SAFE_NO_PAD
            .encode(key.as_bytes())
            .chars()
            .take(16)
            .collect();
        let label = real
            .file_name()
            .map(|n| n.to_string_lossy().to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| real_str.clone());
        out.push(WorkspaceInfo {
            id,
            path: real_str,
            label,
        });
    }
    out
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockedSkillRecord {
    pub id: String,
    pub version: String,
    pub scope: Scope,
    pub agent_id: String,
    pub target_path: String,
    pub sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_id: Option<String>,
    pub quarantined_files: Vec<String>,
    pub installed_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockedMcpRecord {
    pub name: String,
    pub scope: Scope,
    pub agent_id: String,
    pub transport: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub session_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_path: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    pub header_keys: Vec<String>,
    pub env_keys: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_tools: Option<Vec<String>>,
    pub registered_at: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LockfileData {
    pub version: u32,
    #[serde(default)]
    pub skills: Vec<LockedSkillRecord>,
    #[serde(default)]
    pub mcp: Vec<LockedMcpRecord>,
}

impl Default for LockfileData {
    fn default() -> Self {
        Self {
            version: 1,
            skills: Vec::new(),
            mcp: Vec::new(),
        }
    }
}

#[derive(Debug, Clone)]
pub struct LockfileStore {
    pub file_path: PathBuf,
}

impl LockfileStore {
    pub fn new(agentlink_home: &Path) -> Self {
        Self {
            file_path: agentlink_home.join("lock.json"),
        }
    }

    pub fn read(&self) -> LockfileData {
        let Ok(text) = fs::read_to_string(&self.file_path) else {
            return LockfileData::default();
        };
        serde_json::from_str::<LockfileData>(&text)
            .map(|mut d| {
                d.version = 1;
                d
            })
            .unwrap_or_default()
    }

    pub fn write(&self, data: &LockfileData) -> std::io::Result<()> {
        if let Some(parent) = self.file_path.parent() {
            fs::create_dir_all(parent)?;
        }
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp =
            self.file_path
                .with_extension(format!("json.{}.{}.tmp", std::process::id(), nanos));
        let json = serde_json::to_string_pretty(data)
            .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
        fs::write(&tmp, format!("{json}\n"))?;
        fs::rename(&tmp, &self.file_path).inspect_err(|_| {
            let _ = fs::remove_file(&tmp);
        })
    }
}
