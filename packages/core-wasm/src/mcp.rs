use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

use crate::sanitize::RiskFinding;
use crate::skill::is_safe_id;

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct McpServerSpec {
    pub name: String,
    pub transport: String,
    pub url: Option<String>,
    pub headers: Option<BTreeMap<String, String>>,
    pub command: Option<String>,
    pub args: Option<Vec<String>>,
    pub scope: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct CompiledMcpConfig {
    #[serde(rename = "agentId")]
    pub agent_id: String,
    pub format: String,
    #[serde(rename = "rootKey")]
    pub root_key: String,
    #[serde(rename = "projectPath")]
    pub project_path: String,
    #[serde(rename = "globalPath")]
    pub global_path: String,
    pub content: String,
}

pub fn validate_mcp_spec(spec: &McpServerSpec) -> (Vec<String>, Vec<RiskFinding>) {
    let mut errors = Vec::new();
    let mut findings = Vec::new();

    if !is_safe_id(&spec.name) {
        errors.push(format!("Invalid MCP server name '{}'", spec.name));
    }

    match spec.transport.as_str() {
        "stdio" => {
            findings.push(RiskFinding {
                severity: "high".into(),
                file: None,
                reason: "stdio MCP executes a local command and is blocked by default".into(),
            });
            if spec.command.as_deref().unwrap_or("").trim().is_empty() {
                errors.push("stdio MCP requires a non-empty command".into());
            }
        }
        "http" | "sse" => {
            let url = spec.url.as_deref().unwrap_or("");
            if url.is_empty() {
                errors.push(format!("{} MCP requires a URL", spec.transport));
            } else {
                let is_https = url.starts_with("https://");
                let is_loopback_http = url.starts_with("http://127.0.0.1") || url.starts_with("http://localhost");
                if !is_https && !is_loopback_http {
                    errors.push(format!("MCP URL must use https:// (or loopback http://): {url}"));
                }
            }
        }
        other => errors.push(format!("Unsupported MCP transport '{other}'")),
    }

    (errors, findings)
}

fn toml_string(s: &str) -> String {
    serde_json::to_string(s).unwrap_or_else(|_| format!("\"{s}\""))
}

pub fn compile_mcp_for_agent(spec: &McpServerSpec, agent_id: &str) -> CompiledMcpConfig {
    if agent_id == "codex" {
        let mut lines = vec![format!("[mcp_servers.{}]", spec.name)];
        if spec.transport == "stdio" {
            lines.push(format!("command = {}", toml_string(spec.command.as_deref().unwrap_or(""))));
            if let Some(args) = &spec.args {
                if !args.is_empty() {
                    let rendered: Vec<String> = args.iter().map(|a| toml_string(a)).collect();
                    lines.push(format!("args = [{}]", rendered.join(", ")));
                }
            }
        } else {
            lines.push(format!("url = {}", toml_string(spec.url.as_deref().unwrap_or(""))));
            if let Some(headers) = &spec.headers {
                if !headers.is_empty() {
                    lines.push(String::new());
                    lines.push(format!("[mcp_servers.{}.http_headers]", spec.name));
                    for (k, v) in headers {
                        lines.push(format!("{k} = {}", toml_string(v)));
                    }
                }
            }
        }
        return CompiledMcpConfig {
            agent_id: agent_id.into(),
            format: "toml".into(),
            root_key: "mcp_servers".into(),
            project_path: ".codex/config.toml".into(),
            global_path: "~/.codex/config.toml".into(),
            content: format!("{}\n", lines.join("\n")),
        };
    }

    let (root_key, project_path, global_path, entry) = if agent_id == "opencode" {
        let val = if spec.transport == "stdio" {
            let mut cmd = vec![spec.command.clone().unwrap_or_default()];
            cmd.extend(spec.args.clone().unwrap_or_default());
            serde_json::json!({ "type": "local", "command": cmd })
        } else {
            let mut obj = serde_json::json!({ "type": "remote", "url": spec.url.as_deref().unwrap_or("") });
            if let Some(h) = &spec.headers {
                obj["headers"] = serde_json::json!(h);
            }
            obj
        };
        ("mcp", "opencode.json", "~/.config/opencode/opencode.json", val)
    } else {
        let (proj, glob) = match agent_id {
            "gemini" => (".gemini/settings.json", "~/.gemini/settings.json"),
            "copilot" => (".copilot/mcp-config.json", "~/.copilot/mcp-config.json"),
            _ => (".mcp.json", "~/.claude.json"),
        };
        let val = if spec.transport == "stdio" {
            serde_json::json!({
                "command": spec.command.as_deref().unwrap_or(""),
                "args": spec.args.clone().unwrap_or_default()
            })
        } else {
            let mut obj = serde_json::json!({
                "type": spec.transport,
                "url": spec.url.as_deref().unwrap_or("")
            });
            if let Some(h) = &spec.headers {
                obj["headers"] = serde_json::json!(h);
            }
            obj
        };
        ("mcpServers", proj, glob, val)
    };

    let wrapped = serde_json::json!({ root_key: { &spec.name: entry } });
    CompiledMcpConfig {
        agent_id: agent_id.into(),
        format: "json".into(),
        root_key: root_key.into(),
        project_path: project_path.into(),
        global_path: global_path.into(),
        content: serde_json::to_string_pretty(&wrapped).unwrap_or_default(),
    }
}
