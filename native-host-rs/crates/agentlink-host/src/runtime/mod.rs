pub mod cli_adapters;
pub mod permissions;
pub mod transports;
pub mod warm_transports;
pub mod worker_pool;

use agentlink_core::{AgentCapabilities, AgentInfo, AgentStreamEvent, PermissionMode};
use serde_json::Value;

use crate::resolve_bin::{BinaryCache, ResolvedExecutable};
use crate::security::CustomAgentDef;

pub const STDIN_PROMPT_THRESHOLD_BYTES: usize = 16 * 1024;

#[derive(Debug, Clone)]
pub struct NormalizedRunRequest {
    pub run_id: String,
    pub session_id: String,
    pub agent_session_id: Option<String>,
    pub prompt: String,
    pub cwd: String,
    pub model: Option<String>,
    pub permission_mode: PermissionMode,
    pub allow_unsafe_modes: bool,
    pub mcp_config_file: Option<String>,
    pub session_skills_dir: Option<String>,
    pub claude: Option<Value>,
    pub codex: Option<Value>,
    pub copilot: Option<Value>,
    pub opencode: Option<Value>,
    pub gemini: Option<Value>,
    pub agy: Option<Value>,
    pub cursor: Option<Value>,
    pub kiro: Option<Value>,
    pub grok: Option<Value>,
}

impl Default for NormalizedRunRequest {
    fn default() -> Self {
        Self {
            run_id: String::new(),
            session_id: String::new(),
            agent_session_id: None,
            prompt: String::new(),
            cwd: ".".to_string(),
            model: None,
            permission_mode: PermissionMode::Default,
            allow_unsafe_modes: false,
            mcp_config_file: None,
            session_skills_dir: None,
            claude: None,
            codex: None,
            copilot: None,
            opencode: None,
            gemini: None,
            agy: None,
            cursor: None,
            kiro: None,
            grok: None,
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuiltArgs {
    pub args: Vec<String>,
    pub stdin_text: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BuiltCommand {
    pub executable: String,
    pub args: Vec<String>,
    pub stdin_text: Option<String>,
}

pub trait LineStreamParser: Send {
    fn push_stdout_line(&mut self, line: &str, emit: &mut dyn FnMut(AgentStreamEvent));
    fn push_stderr_line(&mut self, line: &str, emit: &mut dyn FnMut(AgentStreamEvent)) {
        if !line.trim().is_empty() {
            emit(AgentStreamEvent::Stderr {
                text: format!("{line}\n"),
            });
        }
    }
}

#[derive(Debug, Clone)]
pub struct AgentAdapterSpec {
    pub id: String,
    pub label: String,
    pub command: String,
    pub capabilities: AgentCapabilities,
    pub args_template: Option<Vec<String>>,
}

impl AgentAdapterSpec {
    pub async fn detect(&self, cache: &BinaryCache, refresh: bool) -> Option<AgentInfo> {
        let resolved = cache.resolve(&self.command, refresh)?;
        let version = cache.probe_version(&resolved, refresh).await;
        Some(AgentInfo {
            id: self.id.clone(),
            label: self.label.clone(),
            executable: resolved.original_path,
            version,
            available: true,
            capabilities: self.capabilities.clone(),
            permission_modes: vec![
                PermissionMode::ReadOnly,
                PermissionMode::Default,
                PermissionMode::WorkspaceWrite,
            ],
        })
    }

    pub fn is_mutating(&self, req: &Value, allow_unsafe_modes: bool) -> bool {
        let base_mode = req.get("permissionMode").and_then(Value::as_str);
        let default_mut = matches!(base_mode, Some("workspace-write") | Some("default"));
        match self.id.as_str() {
            "claude" => match req
                .get("claude")
                .and_then(|o| o.get("permissionModeOverride"))
                .and_then(Value::as_str)
            {
                Some("plan") => false,
                Some("acceptEdits" | "default" | "dontAsk") => true,
                Some("bypassPermissions") if allow_unsafe_modes => true,
                _ => default_mut,
            },
            "codex" => match req
                .get("codex")
                .and_then(|o| o.get("sandboxMode"))
                .and_then(Value::as_str)
            {
                Some("read-only") => false,
                Some("workspace-write") => true,
                Some("danger-full-access") if allow_unsafe_modes => true,
                _ => default_mut,
            },
            "copilot" => {
                if req
                    .get("copilot")
                    .and_then(|o| o.get("allowAll"))
                    .and_then(Value::as_bool)
                    == Some(true)
                    && allow_unsafe_modes
                {
                    true
                } else {
                    default_mut
                }
            }
            "gemini" => {
                let g = req.get("gemini");
                match g
                    .and_then(|o| o.get("approvalMode"))
                    .and_then(Value::as_str)
                {
                    Some("plan") => false,
                    Some("auto_edit" | "default") => true,
                    Some("yolo") if allow_unsafe_modes => true,
                    _ if g.and_then(|o| o.get("yolo")).and_then(Value::as_bool) == Some(true)
                        && allow_unsafe_modes =>
                    {
                        true
                    }
                    _ => default_mut,
                }
            }
            "opencode" => {
                if req
                    .get("opencode")
                    .and_then(|o| o.get("auto"))
                    .and_then(Value::as_bool)
                    == Some(true)
                    && allow_unsafe_modes
                {
                    true
                } else {
                    default_mut
                }
            }
            "cursor" => {
                if req
                    .get("cursor")
                    .and_then(|o| o.get("approveMcps"))
                    .and_then(Value::as_bool)
                    == Some(true)
                    && allow_unsafe_modes
                {
                    true
                } else {
                    default_mut
                }
            }
            "kiro" => {
                if req
                    .get("kiro")
                    .and_then(|o| o.get("trustAllTools"))
                    .and_then(Value::as_bool)
                    == Some(true)
                    && allow_unsafe_modes
                {
                    true
                } else {
                    default_mut
                }
            }
            "grok" => {
                let g = req.get("grok");
                let unsafe_flag = g.and_then(|o| o.get("yolo")).and_then(Value::as_bool)
                    == Some(true)
                    || g.and_then(|o| o.get("trust")).and_then(Value::as_bool) == Some(true);
                if unsafe_flag && allow_unsafe_modes {
                    true
                } else {
                    default_mut
                }
            }
            _ => default_mut,
        }
    }

    pub fn build_command(
        &self,
        resolved: &ResolvedExecutable,
        req: &NormalizedRunRequest,
    ) -> BuiltCommand {
        let built = if let Some(tpl) = &self.args_template {
            let args = tpl
                .iter()
                .map(|part| {
                    part.replace("{{prompt}}", &req.prompt)
                        .replace("{{cwd}}", &req.cwd)
                        .replace("{{model}}", req.model.as_deref().unwrap_or(""))
                })
                .collect();
            BuiltArgs {
                args,
                stdin_text: None,
            }
        } else {
            cli_adapters::build_args_for_agent(&self.id, req)
        };
        let mut args = resolved.base_args.clone();
        args.extend(built.args);
        BuiltCommand {
            executable: resolved.executable.clone(),
            args,
            stdin_text: built.stdin_text,
        }
    }

    pub fn create_parser(&self, session_id: &str) -> Box<dyn LineStreamParser> {
        if self.args_template.is_some() {
            return Box::new(cli_adapters::PlainTextParser);
        }
        cli_adapters::create_parser_for_agent(&self.id, session_id)
    }
}

pub fn create_builtin_adapters() -> Vec<AgentAdapterSpec> {
    vec![
        AgentAdapterSpec {
            id: "claude".into(),
            label: "Claude Code".into(),
            command: "claude".into(),
            capabilities: AgentCapabilities {
                acp: false,
                skills: true,
                mcp: true,
                resume: true,
                streaming_json: true,
            },
            args_template: None,
        },
        AgentAdapterSpec {
            id: "codex".into(),
            label: "OpenAI Codex".into(),
            command: "codex".into(),
            capabilities: AgentCapabilities {
                acp: false,
                skills: true,
                mcp: true,
                resume: true,
                streaming_json: true,
            },
            args_template: None,
        },
        AgentAdapterSpec {
            id: "copilot".into(),
            label: "GitHub Copilot CLI".into(),
            command: "copilot".into(),
            capabilities: AgentCapabilities {
                acp: true,
                skills: true,
                mcp: true,
                resume: true,
                streaming_json: true,
            },
            args_template: None,
        },
        AgentAdapterSpec {
            id: "gemini".into(),
            label: "Gemini CLI".into(),
            command: "gemini".into(),
            capabilities: AgentCapabilities {
                acp: true,
                skills: true,
                mcp: true,
                resume: false,
                streaming_json: true,
            },
            args_template: None,
        },
        AgentAdapterSpec {
            id: "opencode".into(),
            label: "OpenCode".into(),
            command: "opencode".into(),
            capabilities: AgentCapabilities {
                acp: false,
                skills: true,
                mcp: true,
                resume: true,
                streaming_json: true,
            },
            args_template: None,
        },
        AgentAdapterSpec {
            id: "agy".into(),
            label: "Google Antigravity CLI".into(),
            command: "agy".into(),
            capabilities: AgentCapabilities {
                acp: false,
                skills: true,
                mcp: true,
                resume: false,
                streaming_json: false,
            },
            args_template: None,
        },
        AgentAdapterSpec {
            id: "cursor".into(),
            label: "Cursor CLI".into(),
            command: "cursor-agent".into(),
            capabilities: AgentCapabilities {
                acp: false,
                skills: false,
                mcp: true,
                resume: true,
                streaming_json: true,
            },
            args_template: None,
        },
        AgentAdapterSpec {
            id: "kiro".into(),
            label: "Kiro CLI".into(),
            command: "kiro-cli".into(),
            capabilities: AgentCapabilities {
                acp: true,
                skills: false,
                mcp: true,
                resume: false,
                streaming_json: true,
            },
            args_template: None,
        },
        AgentAdapterSpec {
            id: "grok".into(),
            label: "Grok Build".into(),
            command: "grok".into(),
            capabilities: AgentCapabilities {
                acp: true,
                skills: true,
                mcp: true,
                resume: true,
                streaming_json: true,
            },
            args_template: None,
        },
    ]
}

pub fn create_custom_adapters(defs: &[CustomAgentDef]) -> Vec<AgentAdapterSpec> {
    defs.iter()
        .map(|d| AgentAdapterSpec {
            id: d.id.clone(),
            label: d.label.clone(),
            command: d.command.clone(),
            capabilities: AgentCapabilities {
                acp: false,
                skills: false,
                mcp: false,
                resume: false,
                streaming_json: false,
            },
            args_template: Some(d.args_template.clone()),
        })
        .collect()
}
