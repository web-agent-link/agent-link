use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::{Duration, Instant};

use regex::Regex;
use tokio::process::Command;

use crate::process::configure_command;

static PS1_SHIM_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\$basedir[\\/]+([^\s\x22']+\.(?:js|mjs|cjs))").unwrap());
static CMD_SHIM_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)%dp0%[\\/]*([^\s\x22']+\.(?:js|mjs|cjs))").unwrap());

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ResolvedExecutable {
    pub executable: String,
    pub base_args: Vec<String>,
    pub original_path: String,
}

impl ResolvedExecutable {
    fn version_key(&self) -> String {
        format!("{}\0{}", self.executable, self.base_args.join("\0"))
    }
}

pub fn unwrap_windows_shim(shim_path: &Path) -> ResolvedExecutable {
    let original_path = shim_path.to_string_lossy().to_string();
    let ext = shim_path
        .extension()
        .map(|e| e.to_string_lossy().to_ascii_lowercase())
        .unwrap_or_default();
    if ext != "ps1" && ext != "cmd" {
        return ResolvedExecutable {
            executable: original_path.clone(),
            base_args: Vec::new(),
            original_path,
        };
    }

    let basedir = shim_path.parent().unwrap_or_else(|| Path::new("."));
    if let Ok(content) = fs::read_to_string(shim_path) {
        let matched = PS1_SHIM_RE
            .captures(&content)
            .or_else(|| CMD_SHIM_RE.captures(&content))
            .and_then(|c| c.get(1))
            .map(|m| {
                m.as_str()
                    .replace(['\\', '/'], std::path::MAIN_SEPARATOR_STR)
            });

        if let Some(rel) = matched {
            let entry = basedir.join(rel);
            if entry.is_file() {
                let local_node = basedir.join("node.exe");
                let node_bin = if local_node.is_file() {
                    local_node.to_string_lossy().to_string()
                } else {
                    find_executable_on_path("node")
                        .map(|p| p.to_string_lossy().to_string())
                        .unwrap_or_else(|| "node".to_string())
                };
                return ResolvedExecutable {
                    executable: node_bin,
                    base_args: vec![entry.to_string_lossy().to_string()],
                    original_path,
                };
            }
        }
    }

    if ext == "ps1" {
        return ResolvedExecutable {
            executable: "powershell.exe".to_string(),
            base_args: vec![
                "-NoProfile".to_string(),
                "-ExecutionPolicy".to_string(),
                "Bypass".to_string(),
                "-File".to_string(),
                original_path.clone(),
            ],
            original_path,
        };
    }

    ResolvedExecutable {
        executable: original_path.clone(),
        base_args: Vec::new(),
        original_path,
    }
}

fn is_exec_file(candidate: &Path) -> bool {
    let Ok(meta) = fs::metadata(candidate) else {
        return false;
    };
    if !meta.is_file() {
        return false;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        meta.permissions().mode() & 0o111 != 0
    }
    #[cfg(not(unix))]
    {
        true
    }
}

pub fn find_executable_on_path(command_name: &str) -> Option<PathBuf> {
    let path_env = std::env::var_os("PATH").unwrap_or_default();
    if cfg!(windows) {
        let exts = [".exe", ".ps1", ".cmd"];
        let has_ext = Path::new(command_name).extension().is_some();
        let mut fallback: Option<PathBuf> = None;
        for dir in std::env::split_paths(&path_env) {
            if dir.as_os_str().is_empty() {
                continue;
            }
            if has_ext {
                let cand = dir.join(command_name);
                if is_exec_file(&cand) {
                    return Some(cand);
                }
            } else {
                for ext in exts {
                    let cand = dir.join(format!("{command_name}{ext}"));
                    if is_exec_file(&cand) {
                        if ext == ".exe" {
                            return Some(cand);
                        }
                        if fallback.is_none() {
                            fallback = Some(cand);
                        }
                    }
                }
            }
        }
        return fallback;
    }

    for dir in std::env::split_paths(&path_env) {
        if dir.as_os_str().is_empty() {
            continue;
        }
        let cand = dir.join(command_name);
        if is_exec_file(&cand) {
            return Some(cand);
        }
    }

    if let Some(home) = dirs::home_dir() {
        for dir in [
            home.join(".local").join("bin"),
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ] {
            let cand = dir.join(command_name);
            if is_exec_file(&cand) {
                return Some(cand);
            }
        }
    }
    None
}

pub fn resolve_agent_executable(command_name: &str) -> Option<ResolvedExecutable> {
    let found = find_executable_on_path(command_name)?;
    if cfg!(windows) {
        Some(unwrap_windows_shim(&found))
    } else {
        let original_path = found.to_string_lossy().to_string();
        Some(ResolvedExecutable {
            executable: original_path.clone(),
            base_args: Vec::new(),
            original_path,
        })
    }
}

async fn exec_text_timeout(executable: &str, args: &[String], timeout: Duration) -> Option<String> {
    let mut cmd = Command::new(executable);
    cmd.args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .kill_on_drop(true);
    configure_command(&mut cmd);

    let out = tokio::time::timeout(timeout, cmd.output())
        .await
        .ok()?
        .ok()?;
    if !out.status.success() {
        return None;
    }
    Some(String::from_utf8_lossy(&out.stdout).into_owned())
}

pub async fn probe_version(resolved: &ResolvedExecutable) -> Option<String> {
    let mut args = resolved.base_args.clone();
    args.push("--version".to_string());
    let text = exec_text_timeout(&resolved.executable, &args, Duration::from_secs(5)).await?;
    text.lines()
        .map(str::trim)
        .find(|l| !l.is_empty())
        .map(ToOwned::to_owned)
}

pub async fn probe_help(resolved: &ResolvedExecutable) -> Option<String> {
    let mut args = resolved.base_args.clone();
    args.push("--help".to_string());
    exec_text_timeout(&resolved.executable, &args, Duration::from_secs(5)).await
}

pub fn supports_claude_duplex_stream_json(help_text: Option<&str>) -> bool {
    let Some(h) = help_text else {
        return false;
    };
    h.contains("--input-format")
        && h.contains("--output-format")
        && h.contains("--permission-prompt-tool")
        && h.contains("--include-partial-messages")
}

struct CacheEntry<T> {
    value: T,
    expires_at: Instant,
}

#[derive(Default)]
struct BinaryCacheState {
    resolved: HashMap<String, CacheEntry<Option<ResolvedExecutable>>>,
    versions: HashMap<String, CacheEntry<Option<String>>>,
    helps: HashMap<String, CacheEntry<Option<String>>>,
}

pub struct BinaryCache {
    positive_ttl: Duration,
    negative_ttl: Duration,
    state: Arc<Mutex<BinaryCacheState>>,
}

impl Default for BinaryCache {
    fn default() -> Self {
        Self::new(Duration::from_secs(60), Duration::from_secs(15))
    }
}

impl BinaryCache {
    pub fn new(positive_ttl: Duration, negative_ttl: Duration) -> Self {
        Self {
            positive_ttl,
            negative_ttl,
            state: Arc::new(Mutex::new(BinaryCacheState::default())),
        }
    }

    pub fn resolve(&self, command_name: &str, refresh: bool) -> Option<ResolvedExecutable> {
        let now = Instant::now();
        if !refresh {
            if let Ok(g) = self.state.lock() {
                if let Some(entry) = g.resolved.get(command_name) {
                    if entry.expires_at > now {
                        return entry.value.clone();
                    }
                }
            }
        }
        let value = resolve_agent_executable(command_name);
        let ttl = if value.is_some() {
            self.positive_ttl
        } else {
            self.negative_ttl
        };
        if let Ok(mut g) = self.state.lock() {
            g.resolved.insert(
                command_name.to_string(),
                CacheEntry {
                    value: value.clone(),
                    expires_at: now + ttl,
                },
            );
        }
        value
    }

    pub async fn probe_version(
        &self,
        resolved: &ResolvedExecutable,
        refresh: bool,
    ) -> Option<String> {
        let key = resolved.version_key();
        let now = Instant::now();
        if !refresh {
            if let Ok(g) = self.state.lock() {
                if let Some(entry) = g.versions.get(&key) {
                    if entry.expires_at > now {
                        return entry.value.clone();
                    }
                }
            }
        }
        let value = probe_version(resolved).await;
        let ttl = if value.is_some() {
            self.positive_ttl
        } else {
            self.negative_ttl
        };
        if let Ok(mut g) = self.state.lock() {
            g.versions.insert(
                key,
                CacheEntry {
                    value: value.clone(),
                    expires_at: Instant::now() + ttl,
                },
            );
        }
        value
    }

    pub async fn probe_help(
        &self,
        resolved: &ResolvedExecutable,
        version: Option<&str>,
        refresh: bool,
    ) -> Option<String> {
        let key = format!(
            "{}\0{}",
            resolved.version_key(),
            version.unwrap_or("unknown")
        );
        let now = Instant::now();
        if !refresh {
            if let Ok(g) = self.state.lock() {
                if let Some(entry) = g.helps.get(&key) {
                    if entry.expires_at > now {
                        return entry.value.clone();
                    }
                }
            }
        }
        let value = probe_help(resolved).await;
        let ttl = if value.is_some() {
            self.positive_ttl
        } else {
            self.negative_ttl
        };
        if let Ok(mut g) = self.state.lock() {
            g.helps.insert(
                key,
                CacheEntry {
                    value: value.clone(),
                    expires_at: Instant::now() + ttl,
                },
            );
        }
        value
    }

    pub fn clear(&self) {
        if let Ok(mut g) = self.state.lock() {
            g.resolved.clear();
            g.versions.clear();
            g.helps.clear();
        }
    }
}
