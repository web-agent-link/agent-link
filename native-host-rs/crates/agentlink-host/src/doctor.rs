use std::fs;
use std::path::Path;

use agentlink_core::{AgentInfo, NATIVE_HOST_NAME, PROTOCOL_VERSION};
use serde::{Deserialize, Serialize};

use crate::keystore::create_default_key_protector;
use crate::resolve_bin::{supports_claude_duplex_stream_json, BinaryCache};
use crate::runtime::transports::{supports_acp_flag, supports_codex_app_server};
use crate::runtime::{create_builtin_adapters, create_custom_adapters};
use crate::security::{load_host_config, LockfileStore};
use crate::sessions::SessionStore;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorAgentInfo {
    #[serde(flatten)]
    pub info: AgentInfo,
    pub transport_mode: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserManifestStatus {
    pub browser: String,
    pub registered: bool,
    pub location: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manifest_path: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorConcurrencyConfig {
    pub max_concurrent_runs: usize,
    pub max_concurrent_per_agent: usize,
    pub max_queued_runs: usize,
    pub max_warm_workers: usize,
    pub worker_idle_ttl_ms: u64,
    pub delta_coalesce_ms: u64,
    pub same_cwd_write_policy: String,
    pub enable_persistent_workers: bool,
    pub enable_acp_transports: bool,
    pub enable_codex_app_server: bool,
    pub enable_shared_codex_app_server: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorWorkspaceStatus {
    pub path: String,
    pub exists: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorLockfileStatus {
    pub managed_skills: usize,
    pub managed_mcp_servers: usize,
    pub mcp_names: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorKeystoreStatus {
    pub backend: String,
    pub available: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DoctorReport {
    pub ok: bool,
    pub host_version: String,
    pub protocol: String,
    pub runtime: String,
    pub node_version: Option<String>,
    pub platform: String,
    pub arch: String,
    pub agentlink_home: String,
    pub workspaces: Vec<DoctorWorkspaceStatus>,
    pub agents: Vec<DoctorAgentInfo>,
    pub concurrency: DoctorConcurrencyConfig,
    pub browser_manifests: Vec<BrowserManifestStatus>,
    pub lockfile: DoctorLockfileStatus,
    pub session_count: usize,
    pub keystore: DoctorKeystoreStatus,
}

fn check_browser_manifests() -> Vec<BrowserManifestStatus> {
    let mut results = Vec::new();
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        use std::process::Stdio;
        let keys = [
            (
                "Chrome",
                format!(r"HKCU\Software\Google\Chrome\NativeMessagingHosts\{NATIVE_HOST_NAME}"),
            ),
            (
                "Edge",
                format!(r"HKCU\Software\Microsoft\Edge\NativeMessagingHosts\{NATIVE_HOST_NAME}"),
            ),
            (
                "Brave",
                format!(
                    r"HKCU\Software\BraveSoftware\Brave-Browser\NativeMessagingHosts\{NATIVE_HOST_NAME}"
                ),
            ),
            (
                "Firefox",
                format!(r"HKCU\Software\Mozilla\NativeMessagingHosts\{NATIVE_HOST_NAME}"),
            ),
        ];
        for (browser, key) in keys {
            let out = std::process::Command::new("reg")
                .args(["query", &key, "/ve"])
                .stdin(Stdio::null())
                .stdout(Stdio::piped())
                .stderr(Stdio::null())
                .creation_flags(0x0800_0000)
                .output();
            let manifest_path = out.ok().and_then(|o| {
                if !o.status.success() {
                    return None;
                }
                let txt = String::from_utf8_lossy(&o.stdout);
                txt.lines().find_map(|line| {
                    let idx = line.find("REG_SZ")?;
                    Some(line[idx + 6..].trim().to_string())
                })
            });
            let registered = manifest_path
                .as_deref()
                .is_some_and(|p| Path::new(p).exists());
            results.push(BrowserManifestStatus {
                browser: browser.into(),
                registered,
                location: key,
                manifest_path,
            });
        }
    }
    #[cfg(not(windows))]
    {
        let home = dirs::home_dir().unwrap_or_else(|| std::path::PathBuf::from("."));
        let paths: Vec<(&str, std::path::PathBuf)> = if cfg!(target_os = "macos") {
            vec![
                ("Chrome", home.join(format!("Library/Application Support/Google/Chrome/NativeMessagingHosts/{NATIVE_HOST_NAME}.json"))),
                ("Edge", home.join(format!("Library/Application Support/Microsoft Edge/NativeMessagingHosts/{NATIVE_HOST_NAME}.json"))),
                ("Brave", home.join(format!("Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts/{NATIVE_HOST_NAME}.json"))),
                ("Firefox", home.join(format!("Library/Application Support/Mozilla/NativeMessagingHosts/{NATIVE_HOST_NAME}.json"))),
            ]
        } else {
            vec![
                ("Chrome", home.join(format!(".config/google-chrome/NativeMessagingHosts/{NATIVE_HOST_NAME}.json"))),
                ("Chromium", home.join(format!(".config/chromium/NativeMessagingHosts/{NATIVE_HOST_NAME}.json"))),
                ("Edge", home.join(format!(".config/microsoft-edge/NativeMessagingHosts/{NATIVE_HOST_NAME}.json"))),
                ("Brave", home.join(format!(".config/BraveSoftware/Brave-Browser/NativeMessagingHosts/{NATIVE_HOST_NAME}.json"))),
                ("Firefox", home.join(format!(".mozilla/native-manifests/{NATIVE_HOST_NAME}.json"))),
            ]
        };
        for (browser, file_path) in paths {
            let exists = file_path.exists();
            let loc = file_path.to_string_lossy().to_string();
            results.push(BrowserManifestStatus {
                browser: browser.into(),
                registered: exists,
                location: loc.clone(),
                manifest_path: exists.then_some(loc),
            });
        }
    }
    results
}

pub async fn run_doctor_report(host_version: &str, agentlink_home: &Path) -> DoctorReport {
    let cwd = std::env::current_dir()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|_| ".".into());
    let config = load_host_config(&cwd, agentlink_home);
    let cache = BinaryCache::default();
    let mut adapters = create_builtin_adapters();
    adapters.extend(create_custom_adapters(&config.custom_agents));

    let mut agents = Vec::new();
    for adapter in adapters {
        let Some(info) = adapter.detect(&cache, false).await else {
            continue;
        };
        let mut transport_mode = "one-shot".to_string();
        if config.enable_persistent_workers && config.max_warm_workers > 0 {
            if let Some(resolved) = cache.resolve(&adapter.command, false) {
                let help = cache
                    .probe_help(&resolved, info.version.as_deref(), false)
                    .await;
                if adapter.id == "claude" && supports_claude_duplex_stream_json(help.as_deref()) {
                    transport_mode = "persistent-stream-json".into();
                } else if adapter.id == "codex"
                    && config.enable_codex_app_server
                    && supports_codex_app_server(help.as_deref())
                {
                    transport_mode = if config.enable_shared_codex_app_server {
                        "codex-app-server-shared".into()
                    } else {
                        "codex-app-server".into()
                    };
                } else if config.enable_acp_transports
                    && supports_acp_flag(&adapter.id, help.as_deref())
                {
                    transport_mode = "acp-v1".into();
                }
            }
        }
        agents.push(DoctorAgentInfo {
            info,
            transport_mode,
        });
    }

    let lock = LockfileStore::new(agentlink_home).read();
    let sessions = SessionStore::new(agentlink_home).list();
    let kp = create_default_key_protector();
    let workspaces = config
        .allowed_workspaces
        .iter()
        .map(|p| DoctorWorkspaceStatus {
            path: p.clone(),
            exists: fs::metadata(p).is_ok(),
        })
        .collect();

    DoctorReport {
        ok: true,
        host_version: host_version.into(),
        protocol: PROTOCOL_VERSION.into(),
        runtime: "rust".into(),
        node_version: None,
        platform: std::env::consts::OS.into(),
        arch: std::env::consts::ARCH.into(),
        agentlink_home: agentlink_home.to_string_lossy().to_string(),
        workspaces,
        agents,
        concurrency: DoctorConcurrencyConfig {
            max_concurrent_runs: config.max_concurrent_runs,
            max_concurrent_per_agent: config.max_concurrent_per_agent,
            max_queued_runs: config.max_queued_runs,
            max_warm_workers: config.max_warm_workers,
            worker_idle_ttl_ms: config.worker_idle_ttl_ms,
            delta_coalesce_ms: config.delta_coalesce_ms,
            same_cwd_write_policy: match config.same_cwd_write_policy {
                crate::security::SameCwdWritePolicy::Queue => "queue".into(),
                crate::security::SameCwdWritePolicy::Reject => "reject".into(),
            },
            enable_persistent_workers: config.enable_persistent_workers,
            enable_acp_transports: config.enable_acp_transports,
            enable_codex_app_server: config.enable_codex_app_server,
            enable_shared_codex_app_server: config.enable_shared_codex_app_server,
        },
        browser_manifests: check_browser_manifests(),
        lockfile: DoctorLockfileStatus {
            managed_skills: lock.skills.len(),
            managed_mcp_servers: lock.mcp.len(),
            mcp_names: lock.mcp.into_iter().map(|m| m.name).collect(),
        },
        session_count: sessions.len(),
        keystore: DoctorKeystoreStatus {
            backend: kp.backend().into(),
            available: kp.available(),
        },
    }
}

pub fn format_doctor_report(report: &DoctorReport) -> String {
    let c = &report.concurrency;
    let mut lines = vec![
        format!(
            "AgentLink Host Doctor (v{}, protocol {})",
            report.host_version, report.protocol
        ),
        format!(
            "Runtime: {} | OS: {}/{}",
            report.runtime, report.platform, report.arch
        ),
        format!("Home: {}", report.agentlink_home),
        String::new(),
        format!("Detected Agents ({}):", report.agents.len()),
    ];
    if report.agents.is_empty() {
        lines.push("  - (none detected)".into());
    } else {
        for a in &report.agents {
            lines.push(format!(
                "  - {}: {} [{}] ({})",
                a.info.id,
                a.info.version.as_deref().unwrap_or("installed"),
                a.transport_mode,
                a.info.executable
            ));
        }
    }
    lines.push(String::new());
    lines.push("Concurrency & Warm Pool Config:".into());
    lines.push(format!(
        "  - Runs: maxConcurrent={}, perAgent={}, queue={}, writePolicy={}",
        c.max_concurrent_runs,
        c.max_concurrent_per_agent,
        c.max_queued_runs,
        c.same_cwd_write_policy
    ));
    lines.push(format!(
        "  - Pool: maxWarmWorkers={}, idleTtlMs={}, deltaCoalesceMs={}",
        c.max_warm_workers, c.worker_idle_ttl_ms, c.delta_coalesce_ms
    ));
    lines.push(format!(
        "  - Transports: persistent={}, acp={}, codexAppServer={}, sharedCodex={}",
        c.enable_persistent_workers,
        c.enable_acp_transports,
        c.enable_codex_app_server,
        c.enable_shared_codex_app_server
    ));
    lines.push(String::new());
    lines.push("Browser Native Messaging Manifests:".into());
    for b in &report.browser_manifests {
        lines.push(format!(
            "  - {}: {} ({})",
            b.browser,
            if b.registered {
                "REGISTERED"
            } else {
                "not registered"
            },
            b.manifest_path.as_deref().unwrap_or(&b.location)
        ));
    }
    lines.push(String::new());
    lines.push("Allowlisted Workspaces:".into());
    for w in &report.workspaces {
        lines.push(format!(
            "  - {} ({})",
            w.path,
            if w.exists { "ok" } else { "MISSING" }
        ));
    }
    lines.push(String::new());
    let mcp_suffix = if report.lockfile.mcp_names.is_empty() {
        String::new()
    } else {
        format!(" [{}]", report.lockfile.mcp_names.join(", "))
    };
    lines.push(format!(
        "Managed Skills: {} | Managed MCP: {}{mcp_suffix}",
        report.lockfile.managed_skills, report.lockfile.managed_mcp_servers
    ));
    lines.push(format!("Persisted Sessions: {}", report.session_count));
    lines.push(format!(
        "Vault Keystore: {} ({})",
        report.keystore.backend,
        if report.keystore.available {
            "available"
        } else {
            "unavailable"
        }
    ));
    lines.join("\n")
}
