use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use regex::Regex;
use serde_json::{json, Value};
use thiserror::Error;
use tokio::sync::oneshot;

use crate::process::PersistentProcess;

pub const ACP_PROTOCOL_VERSION: u32 = 1;
pub const ACP_CANCEL_GRACE_MS: u64 = 2_000;

static ACP_WORD_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\bacp\b").unwrap());
static AGENT_WORD_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\bagent\b").unwrap());

pub fn get_acp_launch_args(agent_id: &str, help_text: Option<&str>) -> Option<Vec<&'static str>> {
    match agent_id {
        "copilot" => Some(vec!["--acp", "--stdio"]),
        "gemini" => {
            if let Some(h) = help_text {
                if !h.contains("--acp") && h.contains("--experimental-acp") {
                    return Some(vec!["--experimental-acp"]);
                }
            }
            Some(vec!["--acp"])
        }
        "opencode" | "cursor" | "kiro" => Some(vec!["acp"]),
        "grok" => Some(vec!["agent", "stdio"]),
        _ => None,
    }
}

pub fn supports_acp_flag(agent_id: &str, help_text: Option<&str>) -> bool {
    let Some(h) = help_text else {
        return false;
    };
    match agent_id {
        "copilot" => h.contains("--acp"),
        "gemini" => h.contains("--acp") || h.contains("--experimental-acp"),
        "opencode" | "cursor" | "kiro" => ACP_WORD_RE.is_match(h),
        "grok" => AGENT_WORD_RE.is_match(h),
        _ => false,
    }
}

pub fn supports_codex_app_server(help_text: Option<&str>) -> bool {
    help_text.is_some_and(|h| h.contains("app-server"))
}

#[derive(Debug, Error)]
#[error("{message}")]
pub struct JsonRpcError {
    pub code: i64,
    pub message: String,
    pub data: Option<Value>,
}

impl JsonRpcError {
    pub fn new(code: i64, message: impl Into<String>) -> Self {
        Self {
            code,
            message: message.into(),
            data: None,
        }
    }
}

pub type NotificationHandler = Arc<dyn Fn(String, Value) + Send + Sync>;
pub type PendingRequests = Arc<Mutex<HashMap<u64, oneshot::Sender<Result<Value, JsonRpcError>>>>>;

/// Lightweight newline-delimited JSON-RPC 2.0 client over `PersistentProcess`.
pub struct JsonRpcStdioClient {
    proc: Arc<PersistentProcess>,
    next_id: AtomicU64,
    pending: PendingRequests,
}

impl JsonRpcStdioClient {
    pub fn new(proc: Arc<PersistentProcess>) -> (Self, PendingRequests) {
        let pending = Arc::new(Mutex::new(HashMap::new()));
        (
            Self {
                proc,
                next_id: AtomicU64::new(1),
                pending: pending.clone(),
            },
            pending,
        )
    }

    pub fn dispatch_line(
        pending: &PendingRequests,
        line: &str,
        on_notification: &NotificationHandler,
    ) {
        let trimmed = line.trim();
        if trimmed.is_empty() || !trimmed.starts_with('{') {
            return;
        }
        let Ok(msg) = serde_json::from_str::<Value>(trimmed) else {
            return;
        };
        let method = msg.get("method").and_then(Value::as_str);
        let id = msg.get("id").and_then(Value::as_u64);

        if let (Some(req_id), None) = (id, method) {
            let tx = pending.lock().ok().and_then(|mut g| g.remove(&req_id));
            if let Some(tx) = tx {
                if let Some(err) = msg.get("error").and_then(Value::as_object) {
                    let code = err.get("code").and_then(Value::as_i64).unwrap_or(-32000);
                    let message = err
                        .get("message")
                        .and_then(Value::as_str)
                        .unwrap_or("JSON-RPC error")
                        .to_string();
                    let _ = tx.send(Err(JsonRpcError {
                        code,
                        message,
                        data: err.get("data").cloned(),
                    }));
                } else {
                    let _ = tx.send(Ok(msg.get("result").cloned().unwrap_or(Value::Null)));
                }
            }
            return;
        }

        if let Some(m) = method {
            let params = msg.get("params").cloned().unwrap_or(Value::Null);
            on_notification(m.to_string(), params);
        }
    }

    pub async fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        let frame = json!({
            "jsonrpc": "2.0",
            "method": method,
            "params": params,
        });
        self.proc.write_line(&frame.to_string()).await
    }

    pub async fn request(
        &self,
        method: &str,
        params: Value,
        timeout: Duration,
    ) -> Result<Value, JsonRpcError> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        if let Ok(mut g) = self.pending.lock() {
            g.insert(id, tx);
        }
        let frame = json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": method,
            "params": params,
        });
        if let Err(err) = self.proc.write_line(&frame.to_string()).await {
            if let Ok(mut g) = self.pending.lock() {
                g.remove(&id);
            }
            return Err(JsonRpcError::new(-32000, err));
        }

        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(res)) => res,
            Ok(Err(_)) => Err(JsonRpcError::new(
                -32000,
                "JSON-RPC response channel closed",
            )),
            Err(_) => {
                if let Ok(mut g) = self.pending.lock() {
                    g.remove(&id);
                }
                Err(JsonRpcError::new(
                    -32000,
                    format!("JSON-RPC request '{method}' timed out"),
                ))
            }
        }
    }

    pub async fn shutdown(&self, grace_ms: Option<u64>) -> i32 {
        self.proc.shutdown(grace_ms).await
    }
}
