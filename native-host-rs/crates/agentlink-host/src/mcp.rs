use std::collections::HashMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use agentlink_core::{
    get_mcp_config_meta, is_origin_key, merge_mcp_config, remove_mcp_from_config,
    validate_mcp_spec, ErrorCode, McpServerSpec, Scope,
};
use chrono::Utc;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use thiserror::Error;

use crate::security::{
    assert_no_symlink_in_subpath, resolve_allowed_workspace, HostConfig, LockedMcpRecord,
    LockfileStore,
};

#[derive(Debug, Clone)]
pub struct McpRegisterRequest {
    pub spec: McpServerSpec,
    pub agent_id: Option<String>,
    pub cwd: Option<String>,
    pub session_id: Option<String>,
    pub stdio_approved: bool,
}

#[derive(Debug, Clone)]
pub struct McpRemoveRequest {
    pub name: String,
    pub scope: Option<Scope>,
    pub agent_id: Option<String>,
    pub session_key: Option<String>,
}

#[derive(Debug, Clone, Copy, Default)]
pub struct AcpMcpCapabilities {
    pub http: bool,
    pub sse: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcpKeyValue {
    pub name: String,
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AcpMcpServerPayload {
    pub name: String,
    #[serde(rename = "type", skip_serializing_if = "Option::is_none")]
    pub transport_type: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headers: Option<Vec<AcpKeyValue>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env: Option<Vec<AcpKeyValue>>,
}

#[derive(Debug, Error)]
#[error("{message}")]
pub struct McpError {
    pub code: ErrorCode,
    pub message: String,
}

impl McpError {
    pub fn new(code: ErrorCode, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
        }
    }
}

pub fn build_acp_mcp_servers_payload(
    specs: &[McpServerSpec],
    capabilities: Option<AcpMcpCapabilities>,
) -> Vec<AcpMcpServerPayload> {
    let mut out = Vec::new();
    for spec in specs {
        if spec.transport == "stdio" {
            // ACP v1 stdio MCP entries intentionally omit `type`.
            let env = spec
                .env
                .as_ref()
                .map(|m| {
                    m.iter()
                        .map(|(k, v)| AcpKeyValue {
                            name: k.clone(),
                            value: v.as_str().unwrap_or("").to_string(),
                        })
                        .collect()
                })
                .unwrap_or_default();
            out.push(AcpMcpServerPayload {
                name: spec.name.clone(),
                transport_type: None,
                url: None,
                headers: None,
                command: Some(spec.command.clone().unwrap_or_default()),
                args: Some(spec.args.clone().unwrap_or_default()),
                env: Some(env),
            });
            continue;
        }
        if let Some(cap) = capabilities {
            if spec.transport == "http" && !cap.http {
                continue;
            }
            if spec.transport == "sse" && !cap.sse {
                continue;
            }
        }
        let headers = spec
            .headers
            .as_ref()
            .map(|m| {
                m.iter()
                    .map(|(k, v)| AcpKeyValue {
                        name: k.clone(),
                        value: v.as_str().unwrap_or("").to_string(),
                    })
                    .collect()
            })
            .unwrap_or_default();
        out.push(AcpMcpServerPayload {
            name: spec.name.clone(),
            transport_type: Some(spec.transport.clone()),
            url: Some(spec.url.clone().unwrap_or_default()),
            headers: Some(headers),
            command: None,
            args: None,
            env: None,
        });
    }
    out
}

pub fn build_json_mcp_config_from_specs(
    specs: &[McpServerSpec],
    inline_config: Option<&Map<String, Value>>,
) -> Value {
    let mut merged = Map::new();
    for spec in specs {
        let mut entry = Map::new();
        if spec.transport == "stdio" {
            entry.insert(
                "command".to_string(),
                Value::String(spec.command.clone().unwrap_or_default()),
            );
            if let Some(args) = &spec.args {
                if !args.is_empty() {
                    entry.insert("args".to_string(), json!(args));
                }
            }
            if let Some(env) = &spec.env {
                entry.insert("env".to_string(), Value::Object(env.clone()));
            }
        } else {
            entry.insert("type".to_string(), Value::String(spec.transport.clone()));
            entry.insert(
                "url".to_string(),
                Value::String(spec.url.clone().unwrap_or_default()),
            );
            if let Some(headers) = &spec.headers {
                entry.insert("headers".to_string(), Value::Object(headers.clone()));
            }
        }
        merged.insert(spec.name.clone(), Value::Object(entry));
    }

    if let Some(inline) = inline_config {
        if let Some(inline_servers) = inline.get("mcpServers").and_then(Value::as_object) {
            for (k, v) in inline_servers {
                merged.insert(k.clone(), v.clone());
            }
        }
        let mut out = inline.clone();
        out.insert("mcpServers".to_string(), Value::Object(merged));
        return Value::Object(out);
    }

    json!({ "mcpServers": merged })
}

fn to_redacted_record(
    spec: &McpServerSpec,
    agent_id: &str,
    target_path: Option<String>,
    session_key: Option<String>,
) -> LockedMcpRecord {
    LockedMcpRecord {
        name: spec.name.clone(),
        scope: spec.scope,
        agent_id: agent_id.to_string(),
        transport: spec.transport.clone(),
        session_key,
        target_path,
        url: spec.url.clone(),
        header_keys: spec
            .headers
            .as_ref()
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default(),
        env_keys: spec
            .env
            .as_ref()
            .map(|m| m.keys().cloned().collect())
            .unwrap_or_default(),
        allowed_tools: spec.allowed_tools.clone().filter(|v| !v.is_empty()),
        registered_at: Utc::now().to_rfc3339(),
    }
}

pub struct McpRegisterResult {
    pub record: LockedMcpRecord,
    pub backup_path: Option<String>,
}

pub struct McpManager {
    pub lockfile: LockfileStore,
    pub config: HostConfig,
    pub home_dir: PathBuf,
    session_specs: Arc<Mutex<HashMap<String, HashMap<String, McpServerSpec>>>>,
}

impl McpManager {
    pub fn new(lockfile: LockfileStore, config: HostConfig, home_dir: Option<PathBuf>) -> Self {
        Self {
            lockfile,
            config,
            home_dir: home_dir
                .or_else(dirs::home_dir)
                .unwrap_or_else(|| PathBuf::from(".")),
            session_specs: Arc::new(Mutex::new(HashMap::new())),
        }
    }

    pub fn list(&self) -> Vec<LockedMcpRecord> {
        self.lockfile.read().mcp
    }

    pub fn get_session_specs(&self, session_id: &str) -> Vec<McpServerSpec> {
        self.session_specs
            .lock()
            .ok()
            .and_then(|g| g.get(session_id).map(|m| m.values().cloned().collect()))
            .unwrap_or_default()
    }

    pub fn get_session_acp_payload(
        &self,
        session_id: &str,
        capabilities: Option<AcpMcpCapabilities>,
    ) -> Vec<AcpMcpServerPayload> {
        build_acp_mcp_servers_payload(&self.get_session_specs(session_id), capabilities)
    }

    pub fn clear_session(&self, session_key: &str) {
        if let Ok(mut g) = self.session_specs.lock() {
            g.remove(session_key);
        }
        let mut lock = self.lockfile.read();
        let before = lock.mcp.len();
        lock.mcp.retain(|m| {
            !(m.scope == Scope::Session && m.session_key.as_deref() == Some(session_key))
        });
        if lock.mcp.len() != before {
            let _ = self.lockfile.write(&lock);
        }
    }

    pub fn clear_origin(&self, origin_key: &str) {
        if !is_origin_key(origin_key) {
            return;
        }
        let prefix = format!("{origin_key}__");
        if let Ok(mut g) = self.session_specs.lock() {
            g.retain(|k, _| !k.starts_with(&prefix));
        }
        let mut lock = self.lockfile.read();
        let before = lock.mcp.len();
        lock.mcp.retain(|m| {
            !(m.scope == Scope::Session
                && m.session_key
                    .as_deref()
                    .is_some_and(|sk| sk.starts_with(&prefix)))
        });
        if lock.mcp.len() != before {
            let _ = self.lockfile.write(&lock);
        }
    }

    fn resolve_config_target(
        &self,
        spec: &McpServerSpec,
        agent_id: &str,
        cwd: Option<&str>,
    ) -> Result<(PathBuf, PathBuf), McpError> {
        let meta = get_mcp_config_meta(agent_id);
        if spec.scope == Scope::Project {
            let ws = resolve_allowed_workspace(cwd, &self.config.allowed_workspaces)
                .map_err(|e| McpError::new(ErrorCode::PathRejected, e))?;
            let mut file_path = ws.clone();
            for seg in meta.project_path.split('/') {
                file_path.push(seg);
            }
            Ok((ws, file_path))
        } else {
            let rel_global = meta
                .global_path
                .trim_start_matches("~/")
                .trim_start_matches("~\\");
            let root = self.home_dir.clone();
            let mut file_path = root.clone();
            for seg in rel_global.split('/') {
                file_path.push(seg);
            }
            Ok((root, file_path))
        }
    }

    pub fn register(&self, req: &McpRegisterRequest) -> Result<McpRegisterResult, McpError> {
        let validation = validate_mcp_spec(&req.spec);
        if !validation.valid {
            return Err(McpError::new(
                ErrorCode::InvalidRequest,
                validation.errors.join("; "),
            ));
        }

        if req.spec.transport == "stdio" && (!self.config.allow_stdio_mcp || !req.stdio_approved) {
            return Err(McpError::new(
                ErrorCode::StdioBlocked,
                "stdio MCP servers are blocked by default. Enable allowStdioMcp in local config and explicitly approve command/args.",
            ));
        }

        let agent_id = req.agent_id.as_deref().unwrap_or("claude");

        if req.spec.scope == Scope::Session {
            let session_key = req.session_id.as_deref().unwrap_or("default").to_string();
            if let Ok(mut g) = self.session_specs.lock() {
                g.entry(session_key.clone())
                    .or_default()
                    .insert(req.spec.name.clone(), req.spec.clone());
            }
            let record = to_redacted_record(&req.spec, agent_id, None, Some(session_key.clone()));
            let mut lock = self.lockfile.read();
            lock.mcp.retain(|m| {
                !(m.name == record.name
                    && m.scope == Scope::Session
                    && m.agent_id == agent_id
                    && m.session_key.as_deref() == Some(session_key.as_str()))
            });
            lock.mcp.push(record.clone());
            self.lockfile
                .write(&lock)
                .map_err(|e| McpError::new(ErrorCode::ExecFailed, e.to_string()))?;
            return Ok(McpRegisterResult {
                record,
                backup_path: None,
            });
        }

        let (root, file_path) =
            self.resolve_config_target(&req.spec, agent_id, req.cwd.as_deref())?;
        assert_no_symlink_in_subpath(&file_path, &root)
            .map_err(|e| McpError::new(ErrorCode::PathRejected, e))?;

        if let Some(parent) = file_path.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| McpError::new(ErrorCode::ExecFailed, e.to_string()))?;
        }

        let mut existing = None;
        let mut backup_path = None;
        if file_path.exists() {
            let text = fs::read_to_string(&file_path)
                .map_err(|e| McpError::new(ErrorCode::ExecFailed, e.to_string()))?;
            let stamp = Utc::now().to_rfc3339().replace([':', '.'], "-");
            let bak = format!("{}.{stamp}.bak", file_path.display());
            fs::write(&bak, &text)
                .map_err(|e| McpError::new(ErrorCode::ExecFailed, e.to_string()))?;
            existing = Some(text);
            backup_path = Some(bak);
        }

        let merged = merge_mcp_config(existing.as_deref(), &req.spec, agent_id)
            .map_err(|e| McpError::new(ErrorCode::InvalidRequest, e))?;
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let tmp = format!("{}.{}.{nanos}.tmp", file_path.display(), std::process::id());
        fs::write(&tmp, &merged)
            .map_err(|e| McpError::new(ErrorCode::ExecFailed, e.to_string()))?;
        fs::rename(&tmp, &file_path)
            .map_err(|e| McpError::new(ErrorCode::ExecFailed, e.to_string()))?;

        let record = to_redacted_record(
            &req.spec,
            agent_id,
            Some(file_path.to_string_lossy().to_string()),
            None,
        );
        let mut lock = self.lockfile.read();
        lock.mcp.retain(|m| {
            !(m.name == record.name && m.scope == record.scope && m.agent_id == record.agent_id)
        });
        lock.mcp.push(record.clone());
        self.lockfile
            .write(&lock)
            .map_err(|e| McpError::new(ErrorCode::ExecFailed, e.to_string()))?;

        Ok(McpRegisterResult {
            record,
            backup_path,
        })
    }

    pub fn remove(&self, req: &McpRemoveRequest) -> Result<Option<String>, McpError> {
        let mut lock = self.lockfile.read();
        let idx = lock
            .mcp
            .iter()
            .position(|m| {
                m.name == req.name
                    && req.scope.is_none_or(|sc| m.scope == sc)
                    && req.agent_id.as_deref().is_none_or(|a| m.agent_id == a)
                    && (m.scope != Scope::Session
                        || req
                            .session_key
                            .as_deref()
                            .is_none_or(|sk| m.session_key.as_deref() == Some(sk)))
            })
            .ok_or_else(|| {
                McpError::new(
                    ErrorCode::NotInstalled,
                    format!("MCP server '{}' is not managed by AgentLink", req.name),
                )
            })?;

        let rec = lock.mcp[idx].clone();
        if rec.scope == Scope::Session {
            if let Some(sk) = &rec.session_key {
                if let Ok(mut g) = self.session_specs.lock() {
                    if let Some(bucket) = g.get_mut(sk) {
                        bucket.remove(&rec.name);
                        if bucket.is_empty() {
                            g.remove(sk);
                        }
                    }
                }
            }
        } else if let Some(tp) = &rec.target_path {
            let path = Path::new(tp);
            if path.exists() {
                let existing = fs::read_to_string(path)
                    .map_err(|e| McpError::new(ErrorCode::ExecFailed, e.to_string()))?;
                let updated = remove_mcp_from_config(&existing, &rec.name, &rec.agent_id)
                    .map_err(|e| McpError::new(ErrorCode::ExecFailed, e))?;
                let nanos = SystemTime::now()
                    .duration_since(UNIX_EPOCH)
                    .map(|d| d.as_nanos())
                    .unwrap_or(0);
                let tmp = format!("{tp}.{}.{nanos}.tmp", std::process::id());
                fs::write(&tmp, &updated)
                    .map_err(|e| McpError::new(ErrorCode::ExecFailed, e.to_string()))?;
                fs::rename(&tmp, path)
                    .map_err(|e| McpError::new(ErrorCode::ExecFailed, e.to_string()))?;
            }
        }

        lock.mcp.remove(idx);
        self.lockfile
            .write(&lock)
            .map_err(|e| McpError::new(ErrorCode::ExecFailed, e.to_string()))?;
        Ok(rec.target_path)
    }
}
