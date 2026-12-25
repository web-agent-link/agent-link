use std::sync::LazyLock;

use regex::Regex;

use crate::protocol::{RiskFinding, RiskSeverity, SkillBundle};
use crate::skill::{decode_base64_strict, normalize_safe_relative_path};

static SCRIPT_EXT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"(?i)\.(sh|bash|zsh|ps1|psm1|bat|cmd|py|pyw|js|mjs|cjs|exe|dll|so|dylib|vbs|wsf)$")
        .unwrap()
});
static AWS_KEY_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\bAKIA[0-9A-Z]{16}\b").unwrap());
static GITHUB_TOKEN_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bgh[pousr]_[A-Za-z0-9_]{36,}\b").unwrap());
static AI_KEY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"\bsk-[A-Za-z0-9_-]{20,}\b").unwrap());
static BEARER_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)\bBearer\s+([^\s]+)").unwrap());
static ENV_PLACEHOLDER_FULL_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^\$\{env:[A-Za-z_][A-Za-z0-9_]*\}").unwrap());
static BEARER_TOKEN_CHARS_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"^[A-Za-z0-9._~+/=-]{20,}").unwrap());
static PRIVATE_KEY_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----").unwrap());

pub fn is_executable_script_path(file_path: &str) -> bool {
    SCRIPT_EXT_RE.is_match(file_path)
}

fn has_raw_bearer_token(text: &str) -> bool {
    for cap in BEARER_RE.captures_iter(text) {
        if let Some(tok) = cap.get(1) {
            let val = tok.as_str();
            if ENV_PLACEHOLDER_FULL_RE.is_match(val) {
                continue;
            }
            if BEARER_TOKEN_CHARS_RE.is_match(val) {
                return true;
            }
        }
    }
    false
}

pub fn scan_text_for_secrets(text: &str) -> Vec<&'static str> {
    let mut hits = Vec::new();
    if AWS_KEY_RE.is_match(text) {
        hits.push("AWS Access Key");
    }
    if GITHUB_TOKEN_RE.is_match(text) {
        hits.push("GitHub Token");
    }
    if AI_KEY_RE.is_match(text) {
        hits.push("OpenAI/Anthropic Key");
    }
    if has_raw_bearer_token(text) {
        hits.push("Bearer Token Literal");
    }
    if PRIVATE_KEY_RE.is_match(text) {
        hits.push("Private Key Block");
    }
    hits
}

pub fn scan_bundle_safety(bundle: &SkillBundle) -> Vec<RiskFinding> {
    let mut findings = Vec::new();

    for file in &bundle.files {
        let Some(safe_path) = normalize_safe_relative_path(&file.path) else {
            findings.push(RiskFinding {
                severity: RiskSeverity::High,
                file: Some(file.path.clone()),
                reason: "Unsafe or invalid relative path".to_string(),
            });
            continue;
        };

        if is_executable_script_path(&safe_path) {
            findings.push(RiskFinding {
                severity: RiskSeverity::Warning,
                file: Some(safe_path.clone()),
                reason: "Executable script detected — quarantined by default".to_string(),
            });
        }

        match decode_base64_strict(&file.content_base64) {
            Ok(bytes) => {
                let text = String::from_utf8_lossy(&bytes);
                for secret_name in scan_text_for_secrets(&text) {
                    findings.push(RiskFinding {
                        severity: RiskSeverity::High,
                        file: Some(safe_path.clone()),
                        reason: format!("Potential hardcoded secret detected ({secret_name})"),
                    });
                }
            }
            Err(_) => {
                findings.push(RiskFinding {
                    severity: RiskSeverity::Warning,
                    file: Some(safe_path),
                    reason: "Invalid base64 payload".to_string(),
                });
            }
        }
    }

    findings
}
