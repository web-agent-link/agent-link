use std::collections::{HashMap, HashSet};

use agentlink_core::{AgentStreamEvent, ErrorCode, PermissionMode};
use serde_json::{json, Value};

use super::{BuiltArgs, LineStreamParser, NormalizedRunRequest, STDIN_PROMPT_THRESHOLD_BYTES};

fn opt_str<'a>(v: &'a Option<Value>, key: &str) -> Option<&'a str> {
    v.as_ref()?.get(key)?.as_str()
}

fn opt_bool(v: &Option<Value>, key: &str) -> Option<bool> {
    v.as_ref()?.get(key)?.as_bool()
}

fn opt_str_vec(v: &Option<Value>, key: &str) -> Vec<String> {
    v.as_ref()
        .and_then(|o| o.get(key))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(ToOwned::to_owned)
                .collect()
        })
        .unwrap_or_default()
}

fn trunc_1000(s: &str, ellipsis: bool) -> String {
    if s.chars().count() <= 1000 {
        return s.to_string();
    }
    let cut: String = s.chars().take(1000).collect();
    if ellipsis {
        format!("{cut}…")
    } else {
        cut
    }
}

pub fn build_args_for_agent(agent_id: &str, req: &NormalizedRunRequest) -> BuiltArgs {
    match agent_id {
        "claude" => build_claude_args(req),
        "codex" => build_codex_args(req),
        "copilot" => build_copilot_args(req),
        "gemini" => build_gemini_args(req),
        "opencode" => build_opencode_args(req),
        "agy" => build_agy_args(req),
        "cursor" => build_cursor_args(req),
        "kiro" => build_kiro_args(req),
        "grok" => build_grok_args(req),
        _ => BuiltArgs {
            args: vec![req.prompt.clone()],
            stdin_text: None,
        },
    }
}

pub fn create_parser_for_agent(agent_id: &str, session_id: &str) -> Box<dyn LineStreamParser> {
    let sid = session_id.to_string();
    match agent_id {
        "claude" => Box::new(ClaudeStreamParser {
            session_id: sid,
            tool_names: HashMap::new(),
            saw_stream_text: false,
            saw_stream_thinking: false,
        }),
        "codex" => Box::new(CodexStreamParser { session_id: sid }),
        "copilot" => Box::new(CopilotStreamParser {
            session_id: sid,
            tool_names: HashMap::new(),
            streamed_msg_ids: HashSet::new(),
            saw_delta: false,
        }),
        "gemini" => Box::new(GeminiStreamParser {
            session_id: sid,
            tool_names: HashMap::new(),
        }),
        "opencode" => Box::new(OpenCodeStreamParser { session_id: sid }),
        "agy" => Box::new(AgyStreamParser),
        "cursor" => Box::new(CursorStreamParser {
            session_id: sid,
            saw_stream_text: false,
            accumulated: String::new(),
            assistant_chunks: 0,
        }),
        "kiro" => Box::new(KiroStreamParser),
        "grok" => Box::new(GrokStreamParser { session_id: sid }),
        _ => Box::new(PlainTextParser),
    }
}

// ── Claude ───────────────────────────────────────────────────────────────────

fn map_claude_base_perm(mode: PermissionMode) -> &'static str {
    match mode {
        PermissionMode::WorkspaceWrite => "acceptEdits",
        PermissionMode::Default => "default",
        PermissionMode::ReadOnly => "plan",
    }
}

pub fn resolve_claude_perm(req: &NormalizedRunRequest) -> String {
    let base = map_claude_base_perm(req.permission_mode);
    match opt_str(&req.claude, "permissionModeOverride") {
        Some("bypassPermissions") if !req.allow_unsafe_modes => base.to_string(),
        Some(ov) => ov.to_string(),
        None => base.to_string(),
    }
}

fn append_claude_common_flags(args: &mut Vec<String>, req: &NormalizedRunRequest) {
    let opts = &req.claude;
    if let Some(m) = &req.model {
        args.extend(["--model".into(), m.clone()]);
    }
    if let Some(res) = &req.agent_session_id {
        args.extend(["--resume".into(), res.clone()]);
        if opt_bool(opts, "forkSession") == Some(true) {
            args.push("--fork-session".into());
        }
    } else if opt_bool(opts, "continueLast") == Some(true) {
        args.push("--continue".into());
    } else if let Some(sid) = opt_str(opts, "agentSessionId") {
        args.extend(["--session-id".into(), sid.into()]);
    }
    let allowed = opt_str_vec(opts, "allowedTools");
    if !allowed.is_empty() {
        args.extend(["--allowedTools".into(), allowed.join(",")]);
    }
    let disallowed = opt_str_vec(opts, "disallowedTools");
    if !disallowed.is_empty() {
        args.extend(["--disallowedTools".into(), disallowed.join(",")]);
    }
    if opts
        .as_ref()
        .and_then(|o| o.get("tools"))
        .and_then(Value::as_array)
        .is_some()
    {
        args.extend(["--tools".into(), opt_str_vec(opts, "tools").join(",")]);
    }
    if let Some(s) = opt_str(opts, "systemPrompt") {
        args.extend(["--system-prompt".into(), s.into()]);
    }
    if let Some(s) = opt_str(opts, "appendSystemPrompt") {
        args.extend(["--append-system-prompt".into(), s.into()]);
    }
    if let Some(n) = opts
        .as_ref()
        .and_then(|o| o.get("maxTurns"))
        .and_then(Value::as_u64)
    {
        if n >= 1 {
            args.extend(["--max-turns".into(), n.to_string()]);
        }
    }
    if let Some(b) = opts
        .as_ref()
        .and_then(|o| o.get("maxBudgetUsd"))
        .and_then(Value::as_f64)
    {
        if b > 0.0 {
            args.extend(["--max-budget-usd".into(), b.to_string()]);
        }
    }
    if let Some(s) = opt_str(opts, "fallbackModel") {
        args.extend(["--fallback-model".into(), s.into()]);
    }
    if let Some(s) = opt_str(opts, "effort") {
        args.extend(["--effort".into(), s.into()]);
    }
    if let Some(schema) = opts.as_ref().and_then(|o| o.get("jsonSchema")) {
        args.extend(["--json-schema".into(), schema.to_string()]);
    }
    let ss = opt_str_vec(opts, "settingSources");
    if !ss.is_empty() {
        args.extend(["--setting-sources".into(), ss.join(",")]);
    }
    if opt_bool(opts, "bare") == Some(true) {
        args.push("--bare".into());
    }
    for d in opt_str_vec(opts, "addDirs") {
        if !d.trim().is_empty() {
            args.extend(["--add-dir".into(), d.trim().into()]);
        }
    }
    if let Some(sd) = &req.session_skills_dir {
        args.extend(["--add-dir".into(), sd.clone()]);
    }
    if let Some(mc) = &req.mcp_config_file {
        args.extend(["--mcp-config".into(), mc.clone()]);
    } else if let Some(inline) = opts.as_ref().and_then(|o| o.get("inlineMcpConfig")) {
        args.extend(["--mcp-config".into(), inline.to_string()]);
    }
    if opt_bool(opts, "strictMcpConfig") == Some(true) {
        args.push("--strict-mcp-config".into());
    }
    if let Some(v) = opts.as_ref().and_then(|o| o.get("inlineSettings")) {
        args.extend(["--settings".into(), v.to_string()]);
    }
    if let Some(v) = opts.as_ref().and_then(|o| o.get("inlineAgents")) {
        args.extend(["--agents".into(), v.to_string()]);
    }
    for d in opt_str_vec(opts, "pluginDirs") {
        if !d.trim().is_empty() {
            args.extend(["--plugin-dir".into(), d.trim().into()]);
        }
    }
    if opt_bool(opts, "disableSlashCommands") == Some(true) {
        args.push("--disable-slash-commands".into());
    }
    if let Some(s) = opt_str(opts, "outputStyle") {
        args.extend(["--output-style".into(), s.into()]);
    }
}

pub fn build_claude_args(req: &NormalizedRunRequest) -> BuiltArgs {
    let mut args = vec![
        "-p".into(),
        "--output-format".into(),
        "stream-json".into(),
        "--verbose".into(),
        "--include-partial-messages".into(),
        "--permission-mode".into(),
        resolve_claude_perm(req),
    ];
    append_claude_common_flags(&mut args, req);
    if req.prompt.len() > STDIN_PROMPT_THRESHOLD_BYTES {
        BuiltArgs {
            args,
            stdin_text: Some(req.prompt.clone()),
        }
    } else {
        args.push(req.prompt.clone());
        BuiltArgs {
            args,
            stdin_text: None,
        }
    }
}

pub fn build_claude_persistent_args(req: &NormalizedRunRequest) -> Vec<String> {
    let mut args = vec![
        "-p".into(),
        "--input-format".into(),
        "stream-json".into(),
        "--output-format".into(),
        "stream-json".into(),
        "--verbose".into(),
        "--include-partial-messages".into(),
        "--permission-prompt-tool".into(),
        "stdio".into(),
        "--permission-mode".into(),
        resolve_claude_perm(req),
    ];
    append_claude_common_flags(&mut args, req);
    args
}

struct ClaudeStreamParser {
    session_id: String,
    tool_names: HashMap<String, String>,
    saw_stream_text: bool,
    saw_stream_thinking: bool,
}

impl LineStreamParser for ClaudeStreamParser {
    fn push_stdout_line(&mut self, line: &str, emit: &mut dyn FnMut(AgentStreamEvent)) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return;
        }
        let Ok(obj) = serde_json::from_str::<Value>(trimmed) else {
            emit(AgentStreamEvent::Delta {
                text: format!("{line}\n"),
            });
            return;
        };
        if let Some(sid) = obj.get("session_id").and_then(Value::as_str) {
            emit(AgentStreamEvent::Session {
                session_id: self.session_id.clone(),
                agent_session_id: sid.to_string(),
            });
        }
        let typ = obj.get("type").and_then(Value::as_str).unwrap_or("");
        let subtype = obj.get("subtype").and_then(Value::as_str).unwrap_or("");

        if typ == "system" && subtype == "init" {
            let mcp_servers = obj.get("mcp_servers").and_then(Value::as_array).map(|arr| {
                arr.iter()
                    .filter_map(|s| {
                        let name = s.get("name")?.as_str()?;
                        let status = s.get("status").and_then(Value::as_str).unwrap_or("unknown");
                        let mut m = json!({ "name": name, "status": status });
                        if let Some(err) = s.get("error").and_then(Value::as_str) {
                            m["error"] = Value::String(err.into());
                        }
                        Some(m)
                    })
                    .collect()
            });
            let str_arr = |k: &str| {
                obj.get(k).and_then(Value::as_array).map(|a| {
                    a.iter()
                        .map(|v| {
                            v.as_str()
                                .map(ToOwned::to_owned)
                                .unwrap_or_else(|| v.to_string())
                        })
                        .collect()
                })
            };
            emit(AgentStreamEvent::Init {
                model: obj
                    .get("model")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                tools: str_arr("tools"),
                mcp_servers,
                slash_commands: str_arr("slash_commands"),
                skills: str_arr("skills"),
                agents: str_arr("agents"),
                permission_mode: obj
                    .get("permissionMode")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
            });
            return;
        }

        if typ == "assistant" {
            if let Some(msg) = obj.get("message").and_then(Value::as_object) {
                let is_synth = msg.get("model").and_then(Value::as_str) == Some("<synthetic>");
                if let Some(blocks) = msg.get("content").and_then(Value::as_array) {
                    for b in blocks {
                        let bt = b.get("type").and_then(Value::as_str).unwrap_or("");
                        if bt == "text" {
                            if let Some(t) = b.get("text").and_then(Value::as_str) {
                                if !self.saw_stream_text || is_synth {
                                    emit(AgentStreamEvent::Delta { text: t.into() });
                                }
                            }
                        } else if bt == "thinking" {
                            if let Some(t) = b.get("thinking").and_then(Value::as_str) {
                                if !self.saw_stream_thinking || is_synth {
                                    emit(AgentStreamEvent::Thinking { text: t.into() });
                                }
                            }
                        } else if bt == "tool_use" {
                            if let Some(name) = b.get("name").and_then(Value::as_str) {
                                let tid =
                                    b.get("id").and_then(Value::as_str).map(ToOwned::to_owned);
                                if let Some(ref id) = tid {
                                    self.tool_names.insert(id.clone(), name.into());
                                }
                                emit(AgentStreamEvent::ToolUse {
                                    name: name.into(),
                                    tool_use_id: tid,
                                    summary: None,
                                    input: b.get("input").cloned(),
                                });
                            }
                        }
                    }
                }
            }
            return;
        }

        if typ == "user" {
            self.saw_stream_text = false;
            self.saw_stream_thinking = false;
            if let Some(blocks) = obj
                .get("message")
                .and_then(|m| m.get("content"))
                .and_then(Value::as_array)
            {
                for b in blocks {
                    if b.get("type").and_then(Value::as_str) == Some("tool_result") {
                        let tid = b
                            .get("tool_use_id")
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned);
                        let name = tid
                            .as_ref()
                            .and_then(|id| self.tool_names.get(id))
                            .cloned()
                            .unwrap_or_else(|| "tool".into());
                        let output = match b.get("content") {
                            Some(Value::String(s)) => Some(trunc_1000(s, true)),
                            Some(Value::Array(arr)) => {
                                let joined = arr
                                    .iter()
                                    .filter_map(|it| {
                                        it.as_str().or_else(|| it.get("text")?.as_str())
                                    })
                                    .collect::<Vec<_>>()
                                    .join("\n");
                                if joined.is_empty() {
                                    None
                                } else {
                                    Some(trunc_1000(&joined, true))
                                }
                            }
                            _ => None,
                        };
                        emit(AgentStreamEvent::ToolResult {
                            name,
                            tool_use_id: tid,
                            ok: b.get("is_error").and_then(Value::as_bool) != Some(true),
                            summary: None,
                            output,
                        });
                    }
                }
            }
            return;
        }

        if typ == "stream_event" {
            if let Some(ev) = obj.get("event").and_then(Value::as_object) {
                if ev.get("type").and_then(Value::as_str) == Some("message_start") {
                    self.saw_stream_text = false;
                    self.saw_stream_thinking = false;
                    return;
                }
                if let Some(delta) = ev.get("delta").and_then(Value::as_object) {
                    let dt = delta.get("type").and_then(Value::as_str).unwrap_or("");
                    if dt == "text_delta" {
                        if let Some(t) = delta.get("text").and_then(Value::as_str) {
                            self.saw_stream_text = true;
                            emit(AgentStreamEvent::Delta { text: t.into() });
                        }
                    } else if dt == "thinking_delta" {
                        if let Some(t) = delta.get("thinking").and_then(Value::as_str) {
                            self.saw_stream_thinking = true;
                            emit(AgentStreamEvent::Thinking { text: t.into() });
                        }
                    }
                }
            }
            return;
        }

        if typ == "result" {
            self.saw_stream_text = false;
            self.saw_stream_thinking = false;
            let usage = obj.get("usage").and_then(Value::as_object).and_then(|u| {
                let mut m = serde_json::Map::new();
                for (src, dst) in [
                    ("input_tokens", "inputTokens"),
                    ("output_tokens", "outputTokens"),
                    ("cache_read_input_tokens", "cacheReadInputTokens"),
                    ("cache_creation_input_tokens", "cacheCreationInputTokens"),
                ] {
                    if let Some(v) = u.get(src).and_then(Value::as_u64) {
                        m.insert(dst.into(), json!(v));
                    }
                }
                if m.is_empty() {
                    None
                } else {
                    Some(Value::Object(m))
                }
            });
            let permission_denials = obj
                .get("permission_denials")
                .and_then(Value::as_array)
                .map(|arr| {
                    arr.iter()
                        .filter_map(|d| {
                            let tn = d.get("tool_name")?.as_str()?;
                            let mut m = json!({ "toolName": tn });
                            if let Some(id) = d.get("tool_use_id").and_then(Value::as_str) {
                                m["toolUseId"] = Value::String(id.into());
                            }
                            if let Some(inp) = d.get("tool_input") {
                                m["toolInput"] = inp.clone();
                            }
                            Some(m)
                        })
                        .collect::<Vec<_>>()
                })
                .filter(|v| !v.is_empty());

            emit(AgentStreamEvent::ResultMeta {
                total_cost_usd: obj.get("total_cost_usd").and_then(Value::as_f64),
                num_turns: obj.get("num_turns").and_then(Value::as_u64),
                usage,
                stop_reason: obj
                    .get("stop_reason")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned),
                is_error: obj.get("is_error").and_then(Value::as_bool),
                structured_output: obj.get("structured_output").cloned(),
                permission_denials,
            });
        }
    }
}

// ── Codex ────────────────────────────────────────────────────────────────────

pub fn build_codex_args(req: &NormalizedRunRequest) -> BuiltArgs {
    let opts = &req.codex;
    let skip_git = opt_bool(opts, "skipGitRepoCheck") != Some(false);
    let base_sb = if req.permission_mode == PermissionMode::WorkspaceWrite {
        "workspace-write"
    } else {
        "read-only"
    };
    let sandbox = match opt_str(opts, "sandboxMode") {
        Some("danger-full-access") if !req.allow_unsafe_modes => base_sb,
        Some(s) => s,
        None => base_sb,
    };

    let mut args = if let Some(res) = &req.agent_session_id {
        let mut a = vec!["exec".into(), "resume".into(), res.clone(), "--json".into()];
        if skip_git {
            a.push("--skip-git-repo-check".into());
        }
        a
    } else if opt_bool(opts, "resumeLast") == Some(true) {
        let mut a = vec![
            "exec".into(),
            "resume".into(),
            "--last".into(),
            "--json".into(),
        ];
        if skip_git {
            a.push("--skip-git-repo-check".into());
        }
        a
    } else {
        let mut a = vec![
            "exec".into(),
            "--json".into(),
            "-s".into(),
            sandbox.into(),
            "-C".into(),
            req.cwd.clone(),
        ];
        if skip_git {
            a.push("--skip-git-repo-check".into());
        }
        a
    };

    if let Some(p) = opt_str(opts, "profile") {
        args.extend(["--profile".into(), p.into()]);
    }
    if let Some(m) = &req.model {
        args.extend(["-m".into(), m.clone()]);
    }
    if let Some(s) = opt_str(opts, "outputSchema") {
        args.extend(["--output-schema".into(), s.into()]);
    }
    if let Some(o) = opt_str(opts, "outputLastMessage") {
        args.extend(["-o".into(), o.into()]);
    }
    for img in opt_str_vec(opts, "images") {
        if !img.trim().is_empty() {
            args.extend(["-i".into(), img.trim().into()]);
        }
    }
    for d in opt_str_vec(opts, "addDirs") {
        if !d.trim().is_empty() {
            args.extend(["--add-dir".into(), d.trim().into()]);
        }
    }

    if req.prompt.len() > STDIN_PROMPT_THRESHOLD_BYTES {
        args.push("-".into());
        BuiltArgs {
            args,
            stdin_text: Some(req.prompt.clone()),
        }
    } else {
        args.push(req.prompt.clone());
        BuiltArgs {
            args,
            stdin_text: None,
        }
    }
}

struct CodexStreamParser {
    session_id: String,
}

impl LineStreamParser for CodexStreamParser {
    fn push_stdout_line(&mut self, line: &str, emit: &mut dyn FnMut(AgentStreamEvent)) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return;
        }
        let Ok(obj) = serde_json::from_str::<Value>(trimmed) else {
            emit(AgentStreamEvent::Delta {
                text: format!("{line}\n"),
            });
            return;
        };
        if let Some(tid) = obj.get("thread_id").and_then(Value::as_str) {
            emit(AgentStreamEvent::Session {
                session_id: self.session_id.clone(),
                agent_session_id: tid.into(),
            });
        }
        let typ = obj.get("type").and_then(Value::as_str).unwrap_or("");
        if typ == "turn.completed" {
            let usage = obj.get("usage").and_then(Value::as_object).map(|u| {
                let mut m = serde_json::Map::new();
                for (src, dst) in [
                    ("input_tokens", "inputTokens"),
                    ("output_tokens", "outputTokens"),
                    ("cached_input_tokens", "cacheReadInputTokens"),
                ] {
                    if let Some(v) = u.get(src).and_then(Value::as_u64) {
                        m.insert(dst.into(), json!(v));
                    }
                }
                Value::Object(m)
            });
            emit(AgentStreamEvent::ResultMeta {
                total_cost_usd: None,
                num_turns: None,
                usage,
                stop_reason: None,
                is_error: Some(false),
                structured_output: None,
                permission_denials: None,
            });
            return;
        }
        if typ == "turn.failed" || typ == "error" {
            let msg = obj
                .get("message")
                .and_then(Value::as_str)
                .or_else(|| obj.get("error")?.get("message")?.as_str())
                .unwrap_or("Codex turn failed");
            emit(AgentStreamEvent::Error {
                code: ErrorCode::ExecFailed,
                message: msg.into(),
            });
            return;
        }
        let Some(item) = obj.get("item").and_then(Value::as_object) else {
            return;
        };
        let itype = item.get("type").and_then(Value::as_str).unwrap_or("");
        let iid = item
            .get("id")
            .and_then(Value::as_str)
            .map(ToOwned::to_owned);
        if typ == "item.started" {
            if itype == "command_execution" {
                emit(AgentStreamEvent::ToolUse {
                    name: "shell".into(),
                    tool_use_id: iid,
                    summary: item
                        .get("command")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                    input: None,
                });
            } else if itype == "mcp_tool_call" {
                let name = item
                    .get("tool")
                    .or_else(|| item.get("name"))
                    .and_then(Value::as_str)
                    .unwrap_or("mcp_tool");
                emit(AgentStreamEvent::ToolUse {
                    name: name.into(),
                    tool_use_id: iid,
                    summary: None,
                    input: item.get("arguments").cloned(),
                });
            }
        } else if typ == "item.completed" {
            match itype {
                "agent_message" => {
                    if let Some(t) = item.get("text").and_then(Value::as_str) {
                        emit(AgentStreamEvent::Delta {
                            text: format!("{t}\n"),
                        });
                    }
                }
                "reasoning" => {
                    if let Some(t) = item.get("text").and_then(Value::as_str) {
                        emit(AgentStreamEvent::Thinking { text: t.into() });
                    }
                }
                "command_execution" => {
                    emit(AgentStreamEvent::ToolResult {
                        name: "shell".into(),
                        tool_use_id: iid,
                        ok: item.get("exit_code").and_then(Value::as_i64) == Some(0),
                        summary: item
                            .get("command")
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned),
                        output: item
                            .get("aggregated_output")
                            .and_then(Value::as_str)
                            .map(|s| trunc_1000(s, false)),
                    });
                }
                "mcp_tool_call" => {
                    let name = item
                        .get("tool")
                        .or_else(|| item.get("name"))
                        .and_then(Value::as_str)
                        .unwrap_or("mcp_tool");
                    let ok = item.get("status").and_then(Value::as_str) != Some("failed")
                        && item.get("error").is_none_or(Value::is_null);
                    emit(AgentStreamEvent::ToolResult {
                        name: name.into(),
                        tool_use_id: iid,
                        ok,
                        summary: None,
                        output: item
                            .get("result")
                            .and_then(Value::as_str)
                            .map(|s| trunc_1000(s, false)),
                    });
                }
                "file_change" => {
                    let summary = item
                        .get("changes")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter_map(|c| c.get("path").and_then(Value::as_str))
                                .collect::<Vec<_>>()
                                .join(", ")
                        })
                        .filter(|s| !s.is_empty());
                    emit(AgentStreamEvent::ToolResult {
                        name: "file_change".into(),
                        tool_use_id: iid,
                        ok: item.get("status").and_then(Value::as_str) != Some("failed"),
                        summary,
                        output: None,
                    });
                }
                _ => {}
            }
        }
    }
}

// ── Copilot ──────────────────────────────────────────────────────────────────

pub fn build_copilot_args(req: &NormalizedRunRequest) -> BuiltArgs {
    let opts = &req.copilot;
    let fmt = opt_str(opts, "outputFormat").unwrap_or("json");
    let mut args = vec![
        "-p".into(),
        req.prompt.clone(),
        "--output-format".into(),
        fmt.into(),
    ];
    if let Some(m) = &req.model {
        args.extend(["--model".into(), m.clone()]);
    }
    if let Some(res) = &req.agent_session_id {
        args.push(format!("--resume={res}"));
    }
    if let Some(a) = opt_str(opts, "agent") {
        args.push(format!("--agent={a}"));
    }
    for r in opt_str_vec(opts, "allowTools") {
        if !r.trim().is_empty() {
            args.extend(["--allow-tool".into(), r.trim().into()]);
        }
    }
    for r in opt_str_vec(opts, "denyTools") {
        if !r.trim().is_empty() {
            args.extend(["--deny-tool".into(), r.trim().into()]);
        }
    }
    if opt_bool(opts, "allowAll") == Some(true) && req.allow_unsafe_modes {
        args.push("--allow-all".into());
    }
    if let Some(mc) = &req.mcp_config_file {
        args.extend(["--additional-mcp-config".into(), format!("@{mc}")]);
    } else if let Some(inline) = opts.as_ref().and_then(|o| o.get("additionalMcpConfig")) {
        args.extend(["--additional-mcp-config".into(), inline.to_string()]);
    }
    BuiltArgs {
        args,
        stdin_text: None,
    }
}

struct CopilotStreamParser {
    session_id: String,
    tool_names: HashMap<String, String>,
    streamed_msg_ids: HashSet<String>,
    saw_delta: bool,
}

impl LineStreamParser for CopilotStreamParser {
    fn push_stdout_line(&mut self, line: &str, emit: &mut dyn FnMut(AgentStreamEvent)) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return;
        }
        let Ok(obj) = serde_json::from_str::<Value>(trimmed) else {
            emit(AgentStreamEvent::Delta {
                text: format!("{line}\n"),
            });
            return;
        };
        let data = obj.get("data").and_then(Value::as_object);
        let sid = obj
            .get("sessionId")
            .and_then(Value::as_str)
            .or_else(|| data?.get("sessionId")?.as_str());
        if let Some(s) = sid {
            emit(AgentStreamEvent::Session {
                session_id: self.session_id.clone(),
                agent_session_id: s.into(),
            });
        }
        let typ = obj.get("type").and_then(Value::as_str).unwrap_or("");
        let msg_id = data
            .and_then(|d| d.get("messageId"))
            .and_then(Value::as_str);
        match typ {
            "assistant.message_delta" => {
                if let Some(dc) = data
                    .and_then(|d| d.get("deltaContent"))
                    .and_then(Value::as_str)
                {
                    self.saw_delta = true;
                    if let Some(mid) = msg_id {
                        self.streamed_msg_ids.insert(mid.into());
                    }
                    emit(AgentStreamEvent::Delta { text: dc.into() });
                }
            }
            "assistant.message" => {
                if let Some(content) = data.and_then(|d| d.get("content")).and_then(Value::as_str) {
                    let already = msg_id
                        .map(|mid| self.streamed_msg_ids.contains(mid))
                        .unwrap_or(self.saw_delta);
                    if !already {
                        emit(AgentStreamEvent::Delta {
                            text: content.into(),
                        });
                    }
                    if let Some(mid) = msg_id {
                        self.streamed_msg_ids.remove(mid);
                    } else {
                        self.saw_delta = false;
                    }
                }
            }
            "tool.execution_start" => {
                self.saw_delta = false;
                let tid = data
                    .and_then(|d| d.get("toolCallId"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                let name = data
                    .and_then(|d| d.get("toolName").or_else(|| d.get("name")))
                    .and_then(Value::as_str)
                    .unwrap_or("tool");
                if let Some(ref id) = tid {
                    self.tool_names.insert(id.clone(), name.into());
                }
                emit(AgentStreamEvent::ToolUse {
                    name: name.into(),
                    tool_use_id: tid,
                    summary: None,
                    input: data.and_then(|d| d.get("arguments")).cloned(),
                });
            }
            "tool.execution_complete" => {
                let tid = data
                    .and_then(|d| d.get("toolCallId"))
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                let name = tid
                    .as_ref()
                    .and_then(|id| self.tool_names.get(id))
                    .cloned()
                    .or_else(|| {
                        data.and_then(|d| d.get("toolName"))
                            .and_then(Value::as_str)
                            .map(ToOwned::to_owned)
                    })
                    .unwrap_or_else(|| "tool".into());
                let ok = data.and_then(|d| d.get("success")).and_then(Value::as_bool)
                    != Some(false)
                    && data.and_then(|d| d.get("error")).is_none_or(Value::is_null);
                let output = data
                    .and_then(|d| d.get("result").or_else(|| d.get("output")))
                    .and_then(Value::as_str)
                    .map(|s| trunc_1000(s, false));
                emit(AgentStreamEvent::ToolResult {
                    name,
                    tool_use_id: tid,
                    ok,
                    summary: None,
                    output,
                });
            }
            "assistant.task_complete" | "assistant.turn_end" => {
                self.saw_delta = false;
                self.streamed_msg_ids.clear();
                emit(AgentStreamEvent::ResultMeta {
                    total_cost_usd: None,
                    num_turns: None,
                    usage: None,
                    stop_reason: None,
                    is_error: Some(false),
                    structured_output: None,
                    permission_denials: None,
                });
            }
            "session.start" => {}
            _ => {
                if let Some(t) = obj.get("text").and_then(Value::as_str) {
                    emit(AgentStreamEvent::Delta { text: t.into() });
                }
            }
        }
    }
}

// ── Gemini ───────────────────────────────────────────────────────────────────

pub fn build_gemini_args(req: &NormalizedRunRequest) -> BuiltArgs {
    let opts = &req.gemini;
    let mut args = vec!["-p".into(), req.prompt.clone()];
    let use_sb =
        opt_bool(opts, "sandbox").unwrap_or(req.permission_mode == PermissionMode::ReadOnly);
    if use_sb {
        args.push("-s".into());
    }
    if let Some(m) = &req.model {
        args.extend(["-m".into(), m.clone()]);
    }
    if let Some(fmt) = opt_str(opts, "outputFormat") {
        args.extend(["--output-format".into(), fmt.into()]);
    }
    if let Some(mode) = opt_str(opts, "approvalMode") {
        if mode != "yolo" || req.allow_unsafe_modes {
            args.extend(["--approval-mode".into(), mode.into()]);
        }
    } else if opt_bool(opts, "yolo") == Some(true) && req.allow_unsafe_modes {
        args.push("--yolo".into());
    }
    let dirs: Vec<String> = opt_str_vec(opts, "includeDirectories")
        .into_iter()
        .map(|d| d.trim().to_string())
        .filter(|d| !d.is_empty())
        .take(5)
        .collect();
    if !dirs.is_empty() {
        args.extend(["--include-directories".into(), dirs.join(",")]);
    }
    BuiltArgs {
        args,
        stdin_text: None,
    }
}

struct GeminiStreamParser {
    session_id: String,
    tool_names: HashMap<String, String>,
}

impl LineStreamParser for GeminiStreamParser {
    fn push_stdout_line(&mut self, line: &str, emit: &mut dyn FnMut(AgentStreamEvent)) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return;
        }
        let Ok(obj) = serde_json::from_str::<Value>(trimmed) else {
            emit(AgentStreamEvent::Delta {
                text: format!("{line}\n"),
            });
            return;
        };
        match obj.get("type").and_then(Value::as_str).unwrap_or("") {
            "init" => {
                if let Some(s) = obj.get("session_id").and_then(Value::as_str) {
                    emit(AgentStreamEvent::Session {
                        session_id: self.session_id.clone(),
                        agent_session_id: s.into(),
                    });
                }
                emit(AgentStreamEvent::Init {
                    model: obj
                        .get("model")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned),
                    tools: None,
                    mcp_servers: None,
                    slash_commands: None,
                    skills: None,
                    agents: None,
                    permission_mode: None,
                });
            }
            "message" if obj.get("role").and_then(Value::as_str) == Some("assistant") => {
                if let Some(c) = obj.get("content").and_then(Value::as_str) {
                    emit(AgentStreamEvent::Delta { text: c.into() });
                }
            }
            "tool_use" => {
                let name = obj
                    .get("tool_name")
                    .and_then(Value::as_str)
                    .unwrap_or("tool");
                let tid = obj
                    .get("tool_id")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                if let Some(ref id) = tid {
                    self.tool_names.insert(id.clone(), name.into());
                }
                emit(AgentStreamEvent::ToolUse {
                    name: name.into(),
                    tool_use_id: tid,
                    summary: None,
                    input: obj.get("parameters").cloned(),
                });
            }
            "tool_result" => {
                let tid = obj
                    .get("tool_id")
                    .and_then(Value::as_str)
                    .map(ToOwned::to_owned);
                let name = tid
                    .as_ref()
                    .and_then(|id| self.tool_names.get(id))
                    .cloned()
                    .unwrap_or_else(|| "tool".into());
                emit(AgentStreamEvent::ToolResult {
                    name,
                    tool_use_id: tid,
                    ok: obj.get("status").and_then(Value::as_str) == Some("success"),
                    summary: None,
                    output: obj
                        .get("output")
                        .and_then(Value::as_str)
                        .map(|s| trunc_1000(s, false)),
                });
            }
            "error" => {
                emit(AgentStreamEvent::Error {
                    code: ErrorCode::ExecFailed,
                    message: obj
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("Gemini CLI error")
                        .into(),
                });
            }
            "result" => {
                let stats = obj.get("stats").and_then(Value::as_object);
                let usage = stats.map(|st| {
                    let mut m = serde_json::Map::new();
                    if let Some(v) = st.get("input_tokens").and_then(Value::as_u64) {
                        m.insert("inputTokens".into(), json!(v));
                    }
                    if let Some(v) = st.get("output_tokens").and_then(Value::as_u64) {
                        m.insert("outputTokens".into(), json!(v));
                    }
                    Value::Object(m)
                });
                emit(AgentStreamEvent::ResultMeta {
                    total_cost_usd: stats
                        .and_then(|st| st.get("total_cost_usd"))
                        .and_then(Value::as_f64),
                    num_turns: None,
                    usage,
                    stop_reason: None,
                    is_error: Some(obj.get("status").and_then(Value::as_str) != Some("success")),
                    structured_output: None,
                    permission_denials: None,
                });
            }
            _ => {}
        }
    }
}

// ── OpenCode ─────────────────────────────────────────────────────────────────

pub fn build_opencode_args(req: &NormalizedRunRequest) -> BuiltArgs {
    let opts = &req.opencode;
    let mut args = vec!["run".into()];
    if let Some(fmt) = opt_str(opts, "format") {
        args.extend(["--format".into(), fmt.into()]);
    }
    if let Some(m) = &req.model {
        args.extend(["--model".into(), m.clone()]);
    }
    if let Some(res) = &req.agent_session_id {
        args.extend(["--session".into(), res.clone()]);
    } else if opt_bool(opts, "continueLast") == Some(true) {
        args.push("--continue".into());
    }
    if let Some(a) = opt_str(opts, "agent") {
        args.extend(["--agent".into(), a.into()]);
    }
    for f in opt_str_vec(opts, "files") {
        if !f.trim().is_empty() {
            args.extend(["-f".into(), f.trim().into()]);
        }
    }
    if opt_bool(opts, "share") == Some(true) {
        args.push("--share".into());
    }
    if opt_bool(opts, "attach") == Some(true) {
        args.push("--attach".into());
    }
    if opt_bool(opts, "auto") == Some(true) && req.allow_unsafe_modes {
        args.push("--auto".into());
    }
    if opt_bool(opts, "standalone") == Some(true) {
        args.push("--standalone".into());
    }
    args.push(req.prompt.clone());
    BuiltArgs {
        args,
        stdin_text: None,
    }
}

struct OpenCodeStreamParser {
    session_id: String,
}

impl LineStreamParser for OpenCodeStreamParser {
    fn push_stdout_line(&mut self, line: &str, emit: &mut dyn FnMut(AgentStreamEvent)) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return;
        }
        let Ok(obj) = serde_json::from_str::<Value>(trimmed) else {
            emit(AgentStreamEvent::Delta {
                text: format!("{line}\n"),
            });
            return;
        };
        if let Some(s) = obj
            .get("sessionID")
            .or_else(|| obj.get("session_id"))
            .and_then(Value::as_str)
        {
            emit(AgentStreamEvent::Session {
                session_id: self.session_id.clone(),
                agent_session_id: s.into(),
            });
        }
        let part = obj.get("part").and_then(Value::as_object);
        match obj.get("type").and_then(Value::as_str).unwrap_or("") {
            "text" => {
                if let Some(t) = part.and_then(|p| p.get("text")).and_then(Value::as_str) {
                    emit(AgentStreamEvent::Delta { text: t.into() });
                }
            }
            "reasoning" => {
                if let Some(t) = part.and_then(|p| p.get("text")).and_then(Value::as_str) {
                    emit(AgentStreamEvent::Thinking { text: t.into() });
                }
            }
            "tool_use" => {
                if let Some(p) = part {
                    let name = p.get("tool").and_then(Value::as_str).unwrap_or("tool");
                    let tid = p
                        .get("callID")
                        .and_then(Value::as_str)
                        .map(ToOwned::to_owned);
                    let state = p.get("state").and_then(Value::as_object);
                    let status = state.and_then(|s| s.get("status")).and_then(Value::as_str);
                    if matches!(status, Some("completed") | Some("error")) {
                        emit(AgentStreamEvent::ToolResult {
                            name: name.into(),
                            tool_use_id: tid,
                            ok: status == Some("completed"),
                            summary: None,
                            output: state
                                .and_then(|s| s.get("output"))
                                .and_then(Value::as_str)
                                .map(|s| trunc_1000(s, false)),
                        });
                    } else {
                        emit(AgentStreamEvent::ToolUse {
                            name: name.into(),
                            tool_use_id: tid,
                            summary: None,
                            input: state.and_then(|s| s.get("input")).cloned(),
                        });
                    }
                }
            }
            "step_finish" => {
                let usage = part
                    .and_then(|p| p.get("tokens"))
                    .and_then(Value::as_object)
                    .map(|tk| {
                        let mut m = serde_json::Map::new();
                        if let Some(v) = tk.get("input").and_then(Value::as_u64) {
                            m.insert("inputTokens".into(), json!(v));
                        }
                        if let Some(v) = tk.get("output").and_then(Value::as_u64) {
                            m.insert("outputTokens".into(), json!(v));
                        }
                        Value::Object(m)
                    });
                emit(AgentStreamEvent::ResultMeta {
                    total_cost_usd: part.and_then(|p| p.get("cost")).and_then(Value::as_f64),
                    num_turns: None,
                    usage,
                    stop_reason: None,
                    is_error: Some(false),
                    structured_output: None,
                    permission_denials: None,
                });
            }
            "error" => {
                let msg = obj
                    .get("error")
                    .and_then(|e| e.get("message"))
                    .or_else(|| obj.get("message"))
                    .and_then(Value::as_str)
                    .unwrap_or("OpenCode run error");
                emit(AgentStreamEvent::Error {
                    code: ErrorCode::ExecFailed,
                    message: msg.into(),
                });
            }
            _ => {
                if let Some(t) = obj.get("text").and_then(Value::as_str) {
                    emit(AgentStreamEvent::Delta { text: t.into() });
                }
            }
        }
    }
}

// ── agy ──────────────────────────────────────────────────────────────────────

pub fn build_agy_args(req: &NormalizedRunRequest) -> BuiltArgs {
    let mut args = vec!["-p".into(), req.prompt.clone()];
    if let Some(fmt) = opt_str(&req.agy, "outputFormat") {
        args.extend(["--output-format".into(), fmt.into()]);
    }
    BuiltArgs {
        args,
        stdin_text: None,
    }
}

struct AgyStreamParser;

impl LineStreamParser for AgyStreamParser {
    fn push_stdout_line(&mut self, line: &str, emit: &mut dyn FnMut(AgentStreamEvent)) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return;
        }
        if let Ok(obj) = serde_json::from_str::<Value>(trimmed) {
            if let Some(s) = obj
                .get("response")
                .or_else(|| obj.get("result"))
                .or_else(|| obj.get("text"))
                .and_then(Value::as_str)
            {
                emit(AgentStreamEvent::Delta { text: s.into() });
                return;
            }
            if let Some(err) = obj.get("error").and_then(Value::as_str) {
                emit(AgentStreamEvent::Error {
                    code: ErrorCode::ExecFailed,
                    message: err.into(),
                });
                return;
            }
        }
        emit(AgentStreamEvent::Delta {
            text: format!("{line}\n"),
        });
    }
}

// ── Cursor ───────────────────────────────────────────────────────────────────

pub fn build_cursor_args(req: &NormalizedRunRequest) -> BuiltArgs {
    let opts = &req.cursor;
    let fmt = opt_str(opts, "outputFormat").unwrap_or("stream-json");
    let mut args = vec![
        "-p".into(),
        req.prompt.clone(),
        "--output-format".into(),
        fmt.into(),
    ];
    if fmt == "stream-json" && opt_bool(opts, "streamPartialOutput") != Some(false) {
        args.push("--stream-partial-output".into());
    }
    if let Some(m) = &req.model {
        args.extend(["--model".into(), m.clone()]);
    }
    if let Some(res) = &req.agent_session_id {
        args.extend(["--resume".into(), res.clone()]);
    } else if opt_bool(opts, "continueLast") == Some(true) {
        args.push("--continue".into());
    }
    if opt_bool(opts, "approveMcps") == Some(true) && req.allow_unsafe_modes {
        args.push("--approve-mcps".into());
    }
    BuiltArgs {
        args,
        stdin_text: None,
    }
}

struct CursorStreamParser {
    session_id: String,
    saw_stream_text: bool,
    accumulated: String,
    assistant_chunks: usize,
}

impl CursorStreamParser {
    fn reset_turn(&mut self) {
        self.saw_stream_text = false;
        self.accumulated.clear();
        self.assistant_chunks = 0;
    }
}

impl LineStreamParser for CursorStreamParser {
    fn push_stdout_line(&mut self, line: &str, emit: &mut dyn FnMut(AgentStreamEvent)) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return;
        }
        let Ok(obj) = serde_json::from_str::<Value>(trimmed) else {
            emit(AgentStreamEvent::Delta {
                text: format!("{line}\n"),
            });
            return;
        };
        if let Some(s) = obj.get("session_id").and_then(Value::as_str) {
            emit(AgentStreamEvent::Session {
                session_id: self.session_id.clone(),
                agent_session_id: s.into(),
            });
        }
        match obj.get("type").and_then(Value::as_str).unwrap_or("") {
            "stream_event" => {
                if let Some(ev) = obj.get("event").and_then(Value::as_object) {
                    if ev.get("type").and_then(Value::as_str) == Some("message_start") {
                        self.reset_turn();
                        return;
                    }
                    if let Some(delta) = ev.get("delta").and_then(Value::as_object) {
                        if delta.get("type").and_then(Value::as_str) == Some("text_delta") {
                            if let Some(t) = delta.get("text").and_then(Value::as_str) {
                                self.saw_stream_text = true;
                                emit(AgentStreamEvent::Delta { text: t.into() });
                            }
                        }
                    }
                }
            }
            "assistant" => {
                if let Some(msg) = obj.get("message").and_then(Value::as_object) {
                    let is_synth = msg.get("model").and_then(Value::as_str) == Some("<synthetic>");
                    let texts: Vec<&str> = msg
                        .get("content")
                        .and_then(Value::as_array)
                        .map(|arr| {
                            arr.iter()
                                .filter(|b| b.get("type").and_then(Value::as_str) == Some("text"))
                                .filter_map(|b| b.get("text").and_then(Value::as_str))
                                .collect()
                        })
                        .unwrap_or_default();
                    if texts.is_empty() || (self.saw_stream_text && !is_synth) {
                        return;
                    }
                    let combined = texts.join("");
                    if !is_synth
                        && self.assistant_chunks >= 1
                        && !combined.is_empty()
                        && combined == self.accumulated
                    {
                        return;
                    }
                    self.assistant_chunks += 1;
                    self.accumulated.push_str(&combined);
                    for t in texts {
                        emit(AgentStreamEvent::Delta { text: t.into() });
                    }
                }
            }
            "tool_call" => {
                self.reset_turn();
                let name = obj
                    .get("tool_call")
                    .and_then(|tc| tc.get("name"))
                    .and_then(Value::as_str)
                    .unwrap_or("tool");
                if obj.get("subtype").and_then(Value::as_str) == Some("completed") {
                    emit(AgentStreamEvent::ToolResult {
                        name: name.into(),
                        tool_use_id: None,
                        ok: true,
                        summary: None,
                        output: None,
                    });
                } else {
                    emit(AgentStreamEvent::ToolUse {
                        name: name.into(),
                        tool_use_id: None,
                        summary: None,
                        input: None,
                    });
                }
            }
            "result" => {
                self.reset_turn();
                emit(AgentStreamEvent::ResultMeta {
                    total_cost_usd: None,
                    num_turns: None,
                    usage: None,
                    stop_reason: None,
                    is_error: Some(obj.get("is_error").and_then(Value::as_bool) == Some(true)),
                    structured_output: None,
                    permission_denials: None,
                });
            }
            _ => {
                if let Some(t) = obj.get("text").and_then(Value::as_str) {
                    emit(AgentStreamEvent::Delta { text: t.into() });
                }
            }
        }
    }
}

// ── Kiro ─────────────────────────────────────────────────────────────────────

pub fn build_kiro_args(req: &NormalizedRunRequest) -> BuiltArgs {
    let opts = &req.kiro;
    let mut args = vec!["chat".into(), "--no-interactive".into()];
    if let Some(fmt) = opt_str(opts, "outputFormat") {
        args.extend(["--output-format".into(), fmt.into()]);
    }
    if let Some(a) = opt_str(opts, "agent") {
        args.extend(["--agent".into(), a.into()]);
    }
    if let Some(m) = &req.model {
        args.extend(["--model".into(), m.clone()]);
    }
    if opt_bool(opts, "sandbox") == Some(true) {
        args.push("--sandbox".into());
    }
    if opt_bool(opts, "requireMcpStartup") == Some(true) {
        args.push("--require-mcp-startup".into());
    }
    if let Some(e) = opt_str(opts, "agentEngine") {
        args.extend(["--agent-engine".into(), e.into()]);
    }
    let tt = opt_str_vec(opts, "trustTools");
    if !tt.is_empty() {
        args.extend(["--trust-tools".into(), tt.join(",")]);
    }
    if opt_bool(opts, "trustAllTools") == Some(true) && req.allow_unsafe_modes {
        args.push("--trust-all-tools".into());
    }
    args.push(req.prompt.clone());
    BuiltArgs {
        args,
        stdin_text: None,
    }
}

struct KiroStreamParser;

impl LineStreamParser for KiroStreamParser {
    fn push_stdout_line(&mut self, line: &str, emit: &mut dyn FnMut(AgentStreamEvent)) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return;
        }
        let Ok(obj) = serde_json::from_str::<Value>(trimmed) else {
            emit(AgentStreamEvent::Delta {
                text: format!("{line}\n"),
            });
            return;
        };
        if let Some(t) = obj.get("text").and_then(Value::as_str) {
            emit(AgentStreamEvent::Delta { text: t.into() });
            return;
        }
        match obj.get("type").and_then(Value::as_str).unwrap_or("") {
            "tool_use" => {
                if let Some(n) = obj.get("name").and_then(Value::as_str) {
                    emit(AgentStreamEvent::ToolUse {
                        name: n.into(),
                        tool_use_id: None,
                        summary: None,
                        input: None,
                    });
                }
            }
            "tool_result" => {
                if let Some(n) = obj.get("name").and_then(Value::as_str) {
                    emit(AgentStreamEvent::ToolResult {
                        name: n.into(),
                        tool_use_id: None,
                        ok: obj.get("ok").and_then(Value::as_bool) != Some(false),
                        summary: None,
                        output: None,
                    });
                }
            }
            "error" => {
                if let Some(m) = obj.get("message").and_then(Value::as_str) {
                    emit(AgentStreamEvent::Error {
                        code: ErrorCode::ExecFailed,
                        message: m.into(),
                    });
                }
            }
            "result" => emit(AgentStreamEvent::ResultMeta {
                total_cost_usd: None,
                num_turns: None,
                usage: None,
                stop_reason: None,
                is_error: Some(obj.get("is_error").and_then(Value::as_bool) == Some(true)),
                structured_output: None,
                permission_denials: None,
            }),
            _ => {}
        }
    }
}

// ── Grok ─────────────────────────────────────────────────────────────────────

pub fn build_grok_args(req: &NormalizedRunRequest) -> BuiltArgs {
    let opts = &req.grok;
    let fmt = opt_str(opts, "outputFormat").unwrap_or("streaming-json");
    let mut args = vec![
        "-p".into(),
        req.prompt.clone(),
        "--output-format".into(),
        fmt.into(),
    ];
    if let Some(m) = &req.model {
        args.extend(["--model".into(), m.clone()]);
    }
    if let Some(res) = &req.agent_session_id {
        args.extend(["-r".into(), res.clone()]);
    } else if opt_bool(opts, "continueLast") == Some(true) {
        args.push("-c".into());
    }
    if let Some(w) = opt_str(opts, "worktree") {
        args.extend(["-w".into(), w.into()]);
    }
    if let Some(s) = opt_str(opts, "sandbox") {
        args.extend(["--sandbox".into(), s.into()]);
    }
    for p in opt_str_vec(opts, "deny") {
        if !p.trim().is_empty() {
            args.extend(["--deny".into(), p.trim().into()]);
        }
    }
    if let Some(n) = opts
        .as_ref()
        .and_then(|o| o.get("maxTurns"))
        .and_then(Value::as_u64)
    {
        if n >= 1 {
            args.extend(["--max-turns".into(), n.to_string()]);
        }
    }
    if opt_bool(opts, "trust") == Some(true) && req.allow_unsafe_modes {
        args.push("--trust".into());
    }
    if opt_bool(opts, "yolo") == Some(true) && req.allow_unsafe_modes {
        args.push("--yolo".into());
    }
    BuiltArgs {
        args,
        stdin_text: None,
    }
}

struct GrokStreamParser {
    session_id: String,
}

impl LineStreamParser for GrokStreamParser {
    fn push_stdout_line(&mut self, line: &str, emit: &mut dyn FnMut(AgentStreamEvent)) {
        let trimmed = line.trim();
        if trimmed.is_empty() {
            return;
        }
        let Ok(obj) = serde_json::from_str::<Value>(trimmed) else {
            emit(AgentStreamEvent::Delta {
                text: format!("{line}\n"),
            });
            return;
        };
        if let Some(s) = obj.get("session_id").and_then(Value::as_str) {
            emit(AgentStreamEvent::Session {
                session_id: self.session_id.clone(),
                agent_session_id: s.into(),
            });
        }
        if let Some(t) = obj.get("text").and_then(Value::as_str) {
            emit(AgentStreamEvent::Delta { text: t.into() });
            return;
        }
        match obj.get("type").and_then(Value::as_str).unwrap_or("") {
            "tool_use" => {
                if let Some(n) = obj.get("name").and_then(Value::as_str) {
                    emit(AgentStreamEvent::ToolUse {
                        name: n.into(),
                        tool_use_id: None,
                        summary: None,
                        input: None,
                    });
                }
            }
            "tool_result" => {
                if let Some(n) = obj.get("name").and_then(Value::as_str) {
                    emit(AgentStreamEvent::ToolResult {
                        name: n.into(),
                        tool_use_id: None,
                        ok: obj.get("ok").and_then(Value::as_bool) != Some(false),
                        summary: None,
                        output: None,
                    });
                }
            }
            "error" => {
                if let Some(m) = obj.get("message").and_then(Value::as_str) {
                    emit(AgentStreamEvent::Error {
                        code: ErrorCode::ExecFailed,
                        message: m.into(),
                    });
                }
            }
            "result" => emit(AgentStreamEvent::ResultMeta {
                total_cost_usd: None,
                num_turns: None,
                usage: None,
                stop_reason: None,
                is_error: Some(obj.get("is_error").and_then(Value::as_bool) == Some(true)),
                structured_output: None,
                permission_denials: None,
            }),
            _ => {}
        }
    }
}

pub struct PlainTextParser;

impl LineStreamParser for PlainTextParser {
    fn push_stdout_line(&mut self, line: &str, emit: &mut dyn FnMut(AgentStreamEvent)) {
        emit(AgentStreamEvent::Delta {
            text: format!("{line}\n"),
        });
    }
}
