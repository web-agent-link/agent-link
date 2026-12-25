use std::sync::LazyLock;

use regex::Regex;
use serde_json::{Map, Value};
use url::Url;

use crate::protocol::{
    CompiledMcpConfig, McpServerSpec, RiskFinding, RiskSeverity, ValidationResult,
};
use crate::skill::is_safe_id;

static ENV_PLACEHOLDER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\$\{env:[A-Za-z_][A-Za-z0-9_]*\}$").unwrap());
static EMBEDDED_ENV_PLACEHOLDER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\$\{env:[A-Za-z_][A-Za-z0-9_]*\}").unwrap());
static BEARER_HEADER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^Bearer\s+(.+)$").unwrap());
static BARE_TOML_KEY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9_-]+$").unwrap());
static ANY_TOML_SECTION_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\[[^\]]+\]\s*$").unwrap());
static MULTI_NEWLINE_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\n{3,}").unwrap());

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct McpConfigMeta {
    pub format: &'static str,
    pub root_key: &'static str,
    pub project_path: &'static str,
    pub global_path: &'static str,
}

pub fn is_env_placeholder(value: &str) -> bool {
    let trimmed = value.trim();
    if ENV_PLACEHOLDER_RE.is_match(trimmed) {
        return true;
    }
    if let Some(caps) = BEARER_HEADER_RE.captures(trimmed) {
        if let Some(m) = caps.get(1) {
            return ENV_PLACEHOLDER_RE.is_match(m.as_str().trim());
        }
    }
    false
}

fn toml_string(value: &str) -> String {
    serde_json::to_string(value).unwrap_or_else(|_| "\"\"".to_string())
}

fn toml_key(key: &str) -> String {
    if BARE_TOML_KEY_RE.is_match(key) {
        key.to_string()
    } else {
        toml_string(key)
    }
}

pub fn validate_mcp_spec(spec: &McpServerSpec) -> ValidationResult {
    let mut errors = Vec::new();
    let mut findings = Vec::new();

    if !is_safe_id(&spec.name) {
        errors.push(format!("Invalid MCP server name '{}'", spec.name));
    }

    match spec.transport.as_str() {
        "stdio" => {
            findings.push(RiskFinding {
                severity: RiskSeverity::High,
                file: None,
                reason: "stdio MCP executes a local command and is blocked by default".to_string(),
            });
            if spec
                .command
                .as_deref()
                .map(|c| c.trim().is_empty())
                .unwrap_or(true)
            {
                errors.push("stdio MCP requires a non-empty command".to_string());
            }
        }
        "http" | "sse" => match spec.url.as_deref() {
            None | Some("") => errors.push(format!("{} MCP requires a URL", spec.transport)),
            Some(url_str) => match Url::parse(url_str) {
                Ok(parsed) => {
                    let is_loopback =
                        matches!(parsed.host_str(), Some("127.0.0.1") | Some("localhost"));
                    let ok =
                        parsed.scheme() == "https" || (parsed.scheme() == "http" && is_loopback);
                    if !ok {
                        errors.push(format!(
                            "MCP URL must use https:// (or loopback http://): {url_str}"
                        ));
                    }
                }
                Err(_) => errors.push(format!("Invalid MCP URL: {url_str}")),
            },
        },
        other => errors.push(format!("Unsupported MCP transport '{other}'")),
    }

    if let Some(headers) = &spec.headers {
        for (header_name, header_val_json) in headers {
            let header_val = header_val_json.as_str().unwrap_or("");
            let lower = header_name.to_lowercase();
            let is_auth =
                lower == "authorization" || lower == "x-api-key" || lower.ends_with("token");
            if is_auth && !is_env_placeholder(header_val) {
                findings.push(RiskFinding {
                    severity: RiskSeverity::High,
                    file: None,
                    reason: format!(
                        "Header '{header_name}' appears to embed a raw secret; prefer ${{env:VAR}} placeholder syntax"
                    ),
                });
            } else if is_env_placeholder(header_val) {
                findings.push(RiskFinding {
                    severity: RiskSeverity::Info,
                    file: None,
                    reason: format!("Header '{header_name}' uses safe env placeholder reference"),
                });
            }
        }
    }

    if let Some(env) = &spec.env {
        for (env_key, env_val_json) in env {
            let env_val = env_val_json.as_str().unwrap_or("");
            if !env_val.is_empty() && !EMBEDDED_ENV_PLACEHOLDER_RE.is_match(env_val) {
                findings.push(RiskFinding {
                    severity: RiskSeverity::Warning,
                    file: None,
                    reason: format!(
                        "Env entry '{env_key}' contains a literal value; prefer ${{env:VAR}} placeholder syntax"
                    ),
                });
            }
        }
    }

    ValidationResult {
        valid: errors.is_empty(),
        errors,
        findings,
    }
}

pub fn get_mcp_config_meta(agent_id: &str) -> McpConfigMeta {
    match agent_id {
        "codex" => McpConfigMeta {
            format: "toml",
            root_key: "mcp_servers",
            project_path: ".codex/config.toml",
            global_path: "~/.codex/config.toml",
        },
        "opencode" => McpConfigMeta {
            format: "json",
            root_key: "mcp",
            project_path: "opencode.json",
            global_path: "~/.config/opencode/opencode.json",
        },
        "gemini" => McpConfigMeta {
            format: "json",
            root_key: "mcpServers",
            project_path: ".gemini/settings.json",
            global_path: "~/.gemini/settings.json",
        },
        "copilot" => McpConfigMeta {
            format: "json",
            root_key: "mcpServers",
            project_path: ".copilot/mcp-config.json",
            global_path: "~/.copilot/mcp-config.json",
        },
        _ => McpConfigMeta {
            format: "json",
            root_key: "mcpServers",
            project_path: ".mcp.json",
            global_path: "~/.claude.json",
        },
    }
}

fn build_json_server_entry(spec: &McpServerSpec, agent_id: &str) -> Value {
    let mut entry = Map::new();
    if agent_id == "opencode" {
        if spec.transport == "stdio" {
            entry.insert("type".to_string(), Value::String("local".to_string()));
            let mut cmd = vec![Value::String(spec.command.clone().unwrap_or_default())];
            if let Some(args) = &spec.args {
                for a in args {
                    cmd.push(Value::String(a.clone()));
                }
            }
            entry.insert("command".to_string(), Value::Array(cmd));
            if let Some(env) = &spec.env {
                entry.insert("environment".to_string(), Value::Object(env.clone()));
            }
        } else {
            entry.insert("type".to_string(), Value::String("remote".to_string()));
            entry.insert(
                "url".to_string(),
                Value::String(spec.url.clone().unwrap_or_default()),
            );
            if let Some(headers) = &spec.headers {
                entry.insert("headers".to_string(), Value::Object(headers.clone()));
            }
        }
        return Value::Object(entry);
    }

    if spec.transport == "stdio" {
        entry.insert(
            "command".to_string(),
            Value::String(spec.command.clone().unwrap_or_default()),
        );
        if let Some(args) = &spec.args {
            if !args.is_empty() {
                entry.insert(
                    "args".to_string(),
                    Value::Array(args.iter().cloned().map(Value::String).collect()),
                );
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
    Value::Object(entry)
}

fn build_codex_toml_section(spec: &McpServerSpec) -> String {
    let key = toml_key(&spec.name);
    let mut lines = vec![format!("[mcp_servers.{key}]")];
    if spec.transport == "stdio" {
        lines.push(format!(
            "command = {}",
            toml_string(spec.command.as_deref().unwrap_or(""))
        ));
        if let Some(args) = &spec.args {
            if !args.is_empty() {
                let encoded: Vec<String> = args.iter().map(|a| toml_string(a)).collect();
                lines.push(format!("args = [{}]", encoded.join(", ")));
            }
        }
        if let Some(env) = &spec.env {
            if !env.is_empty() {
                lines.push(String::new());
                lines.push(format!("[mcp_servers.{key}.env]"));
                for (k, v) in env {
                    lines.push(format!(
                        "{} = {}",
                        toml_key(k),
                        toml_string(v.as_str().unwrap_or(""))
                    ));
                }
            }
        }
    } else {
        lines.push(format!(
            "url = {}",
            toml_string(spec.url.as_deref().unwrap_or(""))
        ));
        if let Some(headers) = &spec.headers {
            if !headers.is_empty() {
                lines.push(String::new());
                lines.push(format!("[mcp_servers.{key}.http_headers]"));
                for (k, v) in headers {
                    lines.push(format!(
                        "{} = {}",
                        toml_key(k),
                        toml_string(v.as_str().unwrap_or(""))
                    ));
                }
            }
        }
    }
    format!("{}\n", lines.join("\n"))
}

pub fn compile_mcp_for_agent(spec: &McpServerSpec, agent_id: &str) -> CompiledMcpConfig {
    let meta = get_mcp_config_meta(agent_id);
    if meta.format == "toml" {
        return CompiledMcpConfig {
            agent_id: agent_id.to_string(),
            format: meta.format.to_string(),
            root_key: meta.root_key.to_string(),
            project_path: meta.project_path.to_string(),
            global_path: meta.global_path.to_string(),
            content: build_codex_toml_section(spec),
        };
    }

    let mut inner = Map::new();
    inner.insert(spec.name.clone(), build_json_server_entry(spec, agent_id));
    let mut root = Map::new();
    root.insert(meta.root_key.to_string(), Value::Object(inner));
    let content = serde_json::to_string_pretty(&Value::Object(root)).unwrap_or_default();

    CompiledMcpConfig {
        agent_id: agent_id.to_string(),
        format: meta.format.to_string(),
        root_key: meta.root_key.to_string(),
        project_path: meta.project_path.to_string(),
        global_path: meta.global_path.to_string(),
        content,
    }
}

fn strip_toml_server_section(existing_toml: &str, server_name: &str) -> String {
    let key = toml_key(server_name);
    let escaped = regex::escape(&key);
    let header_re = Regex::new(&format!(r"^\[mcp_servers\.{escaped}(?:\.[^\]]+)?\]\s*$")).unwrap();

    let normalized = existing_toml.replace("\r\n", "\n");
    let mut kept = Vec::new();
    let mut skipping = false;

    for line in normalized.split('\n') {
        if header_re.is_match(line) {
            skipping = true;
            continue;
        }
        if skipping && ANY_TOML_SECTION_RE.is_match(line) {
            skipping = false;
        }
        if !skipping {
            kept.push(line);
        }
    }

    let joined = kept.join("\n");
    let collapsed = MULTI_NEWLINE_RE.replace_all(&joined, "\n\n");
    collapsed.trim_end().to_string()
}

pub fn merge_mcp_config(
    existing_content: Option<&str>,
    spec: &McpServerSpec,
    agent_id: &str,
) -> Result<String, String> {
    let meta = get_mcp_config_meta(agent_id);
    if meta.format == "toml" {
        let base = existing_content
            .map(|c| strip_toml_server_section(c, &spec.name))
            .unwrap_or_default();
        let section = build_codex_toml_section(spec);
        return Ok(if base.is_empty() {
            section
        } else {
            format!("{base}\n\n{section}")
        });
    }

    let mut doc = Map::new();
    if let Some(content) = existing_content {
        if !content.trim().is_empty() {
            let parsed: Value = serde_json::from_str(content)
                .map_err(|e| format!("Invalid JSON in {}: {e}", meta.project_path))?;
            let Value::Object(obj) = parsed else {
                return Err(format!(
                    "Existing {} is not a JSON object",
                    meta.project_path
                ));
            };
            doc = obj;
        }
    }

    let mut root_obj = doc
        .get(meta.root_key)
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    root_obj.insert(spec.name.clone(), build_json_server_entry(spec, agent_id));
    doc.insert(meta.root_key.to_string(), Value::Object(root_obj));
    let pretty = serde_json::to_string_pretty(&Value::Object(doc)).map_err(|e| e.to_string())?;
    Ok(format!("{pretty}\n"))
}

pub fn remove_mcp_from_config(
    existing_content: &str,
    server_name: &str,
    agent_id: &str,
) -> Result<String, String> {
    let meta = get_mcp_config_meta(agent_id);
    if meta.format == "toml" {
        let stripped = strip_toml_server_section(existing_content, server_name);
        return Ok(if stripped.is_empty() {
            String::new()
        } else {
            format!("{stripped}\n")
        });
    }

    let parsed: Value = serde_json::from_str(existing_content)
        .map_err(|e| format!("Invalid JSON in {}: {e}", meta.project_path))?;
    let Value::Object(mut doc) = parsed else {
        return Err(format!(
            "Existing {} is not a JSON object",
            meta.project_path
        ));
    };
    if let Some(root_obj) = doc.get_mut(meta.root_key).and_then(Value::as_object_mut) {
        root_obj.remove(server_name);
    }
    let pretty = serde_json::to_string_pretty(&Value::Object(doc)).map_err(|e| e.to_string())?;
    Ok(format!("{pretty}\n"))
}
