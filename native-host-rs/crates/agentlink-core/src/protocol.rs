use std::sync::LazyLock;

use regex::Regex;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

pub const PROTOCOL_VERSION: &str = "v1";
pub const NATIVE_HOST_NAME: &str = "dev.agentlink.host";
pub const WINDOW_CHANNEL: &str = "agentlink.v1";
pub const CHUNK_THRESHOLD_BYTES: usize = 768 * 1024;
pub const MAX_INBOUND_FRAME_BYTES: usize = 64 * 1024 * 1024;
pub const MAX_PROMPT_BYTES: usize = 256 * 1024;

static ORIGIN_KEY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^o_[0-9a-f]{16}$").expect("valid origin key regex"));
static SESSION_KEY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[a-zA-Z0-9_-]{1,128}$").expect("valid session key regex"));

const VALID_REQUEST_TYPES: &[&str] = &[
    "detect",
    "consent.request",
    "ping",
    "health",
    "agents.list",
    "workspaces.list",
    "skills.list",
    "skills.sync",
    "skills.remove",
    "mcp.list",
    "mcp.register",
    "mcp.remove",
    "chat.stream",
    "run.cancel",
    "session.warm",
    "session.close",
    "cache.get",
    "cache.set",
    "cache.delete",
    "cache.clear",
    "vault.wrapKey",
    "vault.unwrapKey",
    "origin.revoke",
];

const INTERNAL_ONLY_REQUEST_TYPES: &[&str] = &["vault.wrapKey", "vault.unwrapKey", "origin.revoke"];

pub fn is_origin_key(value: &str) -> bool {
    ORIGIN_KEY_RE.is_match(value)
}

pub fn is_session_key(value: &str) -> bool {
    SESSION_KEY_RE.is_match(value)
}

pub fn is_internal_only_request_type(request_type: &str) -> bool {
    INTERNAL_ONLY_REQUEST_TYPES.contains(&request_type)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum PermissionMode {
    #[serde(rename = "read-only")]
    ReadOnly,
    #[serde(rename = "default")]
    Default,
    #[serde(rename = "workspace-write")]
    WorkspaceWrite,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Scope {
    Session,
    Project,
    Global,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub enum ErrorCode {
    NotInstalled,
    HostMissing,
    OriginDenied,
    UserCancelled,
    PathRejected,
    StdioBlocked,
    DigestMismatch,
    SizeLimit,
    InvalidRequest,
    UnknownOp,
    ConcurrencyLimit,
    ExecFailed,
    Timeout,
    ProtocolMismatch,
    Disconnected,
    Unsupported,
    KeystoreUnavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProtocolError {
    pub code: ErrorCode,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub retryable: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RequestEnvelope {
    pub id: String,
    pub protocol: String,
    #[serde(rename = "type")]
    pub request_type: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub payload: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub origin_key: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ResponseEnvelope {
    pub id: String,
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub data: Option<Value>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<ProtocolError>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StreamEventEnvelope {
    pub id: String,
    pub kind: String,
    pub event: AgentStreamEvent,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ChunkEnvelope {
    pub id: String,
    pub kind: String,
    pub seq: usize,
    pub total: usize,
    pub chunk: String,
    pub is_final: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentCapabilities {
    pub acp: bool,
    pub skills: bool,
    pub mcp: bool,
    pub resume: bool,
    pub streaming_json: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AgentInfo {
    pub id: String,
    pub label: String,
    pub executable: String,
    pub version: Option<String>,
    pub available: bool,
    pub capabilities: AgentCapabilities,
    pub permission_modes: Vec<PermissionMode>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct WorkspaceInfo {
    pub id: String,
    pub path: String,
    pub label: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HealthInfo {
    pub ok: bool,
    pub protocol: String,
    pub version: String,
    pub platform: String,
    pub arch: String,
    pub engine: String,
    pub active_runs: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub queued_runs: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warm_workers: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_concurrent_runs: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub max_warm_workers: Option<usize>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AgentStreamEvent {
    #[serde(rename_all = "camelCase")]
    RunQueued {
        run_id: String,
        session_id: String,
        position: usize,
        reason: String,
    },
    #[serde(rename_all = "camelCase")]
    RunStarted {
        run_id: String,
        agent_id: String,
        session_id: String,
    },
    #[serde(rename_all = "camelCase")]
    Init {
        #[serde(skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        tools: Option<Vec<String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        mcp_servers: Option<Vec<Value>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        slash_commands: Option<Vec<String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        skills: Option<Vec<String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        agents: Option<Vec<String>>,
        #[serde(skip_serializing_if = "Option::is_none")]
        permission_mode: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    Session {
        session_id: String,
        agent_session_id: String,
    },
    Thinking {
        text: String,
    },
    Delta {
        text: String,
    },
    #[serde(rename_all = "camelCase")]
    ToolUse {
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        tool_use_id: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        input: Option<Value>,
    },
    #[serde(rename_all = "camelCase")]
    ToolResult {
        name: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        tool_use_id: Option<String>,
        ok: bool,
        #[serde(skip_serializing_if = "Option::is_none")]
        summary: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        output: Option<String>,
    },
    #[serde(rename_all = "camelCase")]
    PermissionRequest {
        request_id: String,
        tool: String,
        summary: String,
    },
    #[serde(rename_all = "camelCase")]
    ResultMeta {
        #[serde(skip_serializing_if = "Option::is_none")]
        total_cost_usd: Option<f64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        num_turns: Option<u64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        usage: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        stop_reason: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        is_error: Option<bool>,
        #[serde(skip_serializing_if = "Option::is_none")]
        structured_output: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        permission_denials: Option<Vec<Value>>,
    },
    Stderr {
        text: String,
    },
    #[serde(rename_all = "camelCase")]
    Done {
        exit_code: i32,
        duration_ms: u64,
        session_id: String,
    },
    Error {
        code: ErrorCode,
        message: String,
    },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillFile {
    pub path: String,
    pub content_base64: String,
    pub mime: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WasmToolPermissions {
    pub filesystem: Vec<String>,
    pub network: Vec<String>,
    pub env: Vec<String>,
    pub max_memory_mb: u64,
    pub max_timeout_ms: u64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WasmToolManifest {
    pub name: String,
    pub entry: String,
    pub sha256: String,
    pub permissions: WasmToolPermissions,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillBundle {
    pub id: String,
    pub version: String,
    pub scope: Scope,
    pub files: Vec<SkillFile>,
    #[serde(default)]
    pub wasm_tools: Vec<WasmToolManifest>,
    pub sha256: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub signature: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct McpServerSpec {
    pub name: String,
    pub transport: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub headers: Option<Map<String, Value>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub args: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub env: Option<Map<String, Value>>,
    pub scope: Scope,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub allowed_tools: Option<Vec<String>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum RiskSeverity {
    Info,
    Warning,
    High,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct RiskFinding {
    pub severity: RiskSeverity,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    pub reason: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ValidationResult {
    pub valid: bool,
    pub errors: Vec<String>,
    pub findings: Vec<RiskFinding>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CompiledMcpConfig {
    pub agent_id: String,
    pub format: String,
    pub root_key: String,
    pub project_path: String,
    pub global_path: String,
    pub content: String,
}

pub fn make_error(code: ErrorCode, message: impl Into<String>, retryable: bool) -> ProtocolError {
    ProtocolError {
        code,
        message: message.into(),
        retryable: Some(retryable),
    }
}

pub fn make_response(id: impl Into<String>, data: Value) -> ResponseEnvelope {
    ResponseEnvelope {
        id: id.into(),
        ok: true,
        data: Some(data),
        error: None,
    }
}

pub fn make_error_response(id: impl Into<String>, error: ProtocolError) -> ResponseEnvelope {
    ResponseEnvelope {
        id: id.into(),
        ok: false,
        data: None,
        error: Some(error),
    }
}

pub fn make_request(
    id: impl Into<String>,
    request_type: impl Into<String>,
    payload: Option<Value>,
) -> RequestEnvelope {
    RequestEnvelope {
        id: id.into(),
        protocol: PROTOCOL_VERSION.to_string(),
        request_type: request_type.into(),
        payload,
        origin_key: None,
    }
}

pub fn is_request_envelope(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    if let Some(origin_key) = obj.get("originKey") {
        let Some(s) = origin_key.as_str() else {
            return false;
        };
        if !is_origin_key(s) {
            return false;
        }
    }
    let Some(id) = obj.get("id").and_then(Value::as_str) else {
        return false;
    };
    if id.is_empty() || id.len() > 128 {
        return false;
    }
    if obj.get("protocol").and_then(Value::as_str) != Some(PROTOCOL_VERSION) {
        return false;
    }
    let Some(req_type) = obj.get("type").and_then(Value::as_str) else {
        return false;
    };
    VALID_REQUEST_TYPES.contains(&req_type)
}

pub fn is_chunk_envelope(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    if obj.get("kind").and_then(Value::as_str) != Some("chunk") {
        return false;
    }
    if obj.get("id").and_then(Value::as_str).is_none() {
        return false;
    }
    let Some(seq) = obj.get("seq").and_then(Value::as_u64) else {
        return false;
    };
    let Some(total) = obj.get("total").and_then(Value::as_u64) else {
        return false;
    };
    if total < 1 || seq >= total {
        return false;
    }
    obj.get("chunk").and_then(Value::as_str).is_some()
        && obj.get("isFinal").and_then(Value::as_bool).is_some()
}

pub fn is_stream_event_envelope(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    obj.get("kind").and_then(Value::as_str) == Some("event")
        && obj.get("id").and_then(Value::as_str).is_some()
        && obj
            .get("event")
            .and_then(Value::as_object)
            .and_then(|e| e.get("type"))
            .and_then(Value::as_str)
            .is_some()
}

pub fn is_response_envelope(value: &Value) -> bool {
    let Some(obj) = value.as_object() else {
        return false;
    };
    obj.get("id").and_then(Value::as_str).is_some()
        && obj.get("ok").and_then(Value::as_bool).is_some()
        && !obj.contains_key("kind")
}
