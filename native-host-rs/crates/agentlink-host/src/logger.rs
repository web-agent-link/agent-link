use std::fs::{self, OpenOptions};
use std::io::Write;
use std::path::PathBuf;
use std::sync::{Arc, LazyLock, Mutex};

use chrono::Utc;
use regex::Regex;
use serde_json::{Map, Value};

use crate::security::resolve_agentlink_home;

static PRIVATE_KEY_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?s)-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----.*?-----END (?:RSA |EC |OPENSSH )?PRIVATE KEY-----")
        .unwrap()
});
static BEARER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\bBearer\s+([^\s]+)").unwrap());
static ENV_PLACEHOLDER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\$\{env:[A-Za-z_][A-Za-z0-9_]*\}").unwrap());
static BEARER_CHARS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._~+/=-]{12,}").unwrap());
static SK_KEY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bsk-[A-Za-z0-9_-]{16,}").unwrap());
static GH_TOKEN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bgh[pousr]_[A-Za-z0-9_]{20,}").unwrap());
static AWS_KEY_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\bAKIA[0-9A-Z]{16}\b").unwrap());

pub fn redact_log_text(input: &str) -> String {
    let s = PRIVATE_KEY_RE.replace_all(input, "[REDACTED_PRIVATE_KEY]");
    let s = BEARER_RE.replace_all(&s, |caps: &regex::Captures<'_>| {
        let tok = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        if ENV_PLACEHOLDER_RE.is_match(tok) || !BEARER_CHARS_RE.is_match(tok) {
            caps[0].to_string()
        } else {
            "Bearer [REDACTED]".to_string()
        }
    });
    let s = SK_KEY_RE.replace_all(&s, "[REDACTED_SK_KEY]");
    let s = GH_TOKEN_RE.replace_all(&s, "[REDACTED_GH_TOKEN]");
    AWS_KEY_RE.replace_all(&s, "[REDACTED_AWS_KEY]").to_string()
}

#[derive(Debug, Clone)]
pub struct RotatingLoggerOptions {
    pub log_file: Option<PathBuf>,
    pub max_bytes: u64,
    pub max_files: usize,
    pub mirror_to_stderr: bool,
}

impl Default for RotatingLoggerOptions {
    fn default() -> Self {
        Self {
            log_file: None,
            max_bytes: 1024 * 1024,
            max_files: 3,
            mirror_to_stderr: true,
        }
    }
}

struct LoggerInner {
    log_file: PathBuf,
    max_bytes: u64,
    max_files: usize,
    mirror_to_stderr: bool,
    current_size: Option<u64>,
    dir_ensured: bool,
}

#[derive(Clone)]
pub struct RotatingLogger {
    inner: Arc<Mutex<LoggerInner>>,
}

impl Default for RotatingLogger {
    fn default() -> Self {
        Self::new(RotatingLoggerOptions::default())
    }
}

impl RotatingLogger {
    pub fn new(options: RotatingLoggerOptions) -> Self {
        let log_file = options
            .log_file
            .unwrap_or_else(|| resolve_agentlink_home().join("logs").join("host.log"));
        Self {
            inner: Arc::new(Mutex::new(LoggerInner {
                log_file,
                max_bytes: options.max_bytes,
                max_files: options.max_files.max(2),
                mirror_to_stderr: options.mirror_to_stderr,
                current_size: None,
                dir_ensured: false,
            })),
        }
    }

    pub fn log_file(&self) -> PathBuf {
        self.inner
            .lock()
            .map(|g| g.log_file.clone())
            .unwrap_or_default()
    }

    fn rotate_if_needed(inner: &mut LoggerInner, incoming_bytes: u64) -> std::io::Result<()> {
        if inner.current_size.is_none() {
            inner.current_size = Some(fs::metadata(&inner.log_file).map(|m| m.len()).unwrap_or(0));
        }
        if inner.current_size.unwrap_or(0) + incoming_bytes <= inner.max_bytes {
            return Ok(());
        }

        let base = inner.log_file.to_string_lossy().to_string();
        for i in (1..inner.max_files).rev() {
            let src = if i == 1 {
                PathBuf::from(&base)
            } else {
                PathBuf::from(format!("{base}.{}", i - 1))
            };
            let dst = PathBuf::from(format!("{base}.{i}"));
            if !src.exists() {
                continue;
            }
            if i == inner.max_files - 1 {
                let _ = fs::remove_file(&dst);
            }
            fs::rename(&src, &dst)?;
        }
        inner.current_size = Some(0);
        Ok(())
    }

    pub fn write_with_mirror(&self, level: &str, message: &str, mirror_override: Option<bool>) {
        let safe = redact_log_text(message);
        let line = format!("{} [{}] {}\n", Utc::now().to_rfc3339(), level, safe);
        let Ok(mut inner) = self.inner.lock() else {
            return;
        };
        if mirror_override.unwrap_or(inner.mirror_to_stderr) {
            let _ = writeln!(std::io::stderr(), "[agentlink-host] {safe}");
        }
        if !inner.dir_ensured {
            if let Some(parent) = inner.log_file.parent() {
                if fs::create_dir_all(parent).is_err() {
                    return;
                }
            }
            inner.dir_ensured = true;
        }
        let bytes = line.len() as u64;
        if Self::rotate_if_needed(&mut inner, bytes).is_err() {
            return;
        }
        if let Ok(mut file) = OpenOptions::new()
            .create(true)
            .append(true)
            .open(&inner.log_file)
        {
            if file.write_all(line.as_bytes()).is_ok() {
                inner.current_size = Some(inner.current_size.unwrap_or(0) + bytes);
            }
        }
    }

    pub fn info(&self, message: &str) {
        self.write_with_mirror("INFO", message, None);
    }

    pub fn warn(&self, message: &str) {
        self.write_with_mirror("WARN", message, None);
    }

    pub fn error(&self, message: &str) {
        self.write_with_mirror("ERROR", message, None);
    }

    pub fn metric(&self, name: &str, fields: Map<String, Value>) {
        let mut obj = Map::new();
        obj.insert("metric".to_string(), Value::String(name.to_string()));
        for (k, v) in fields {
            if !v.is_null() {
                obj.insert(k, v);
            }
        }
        let payload = serde_json::to_string(&Value::Object(obj)).unwrap_or_else(|_| "{}".into());
        self.write_with_mirror("INFO", &format!("[METRIC] {payload}"), Some(false));
    }
}
