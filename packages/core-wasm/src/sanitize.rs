use serde::Serialize;

use crate::skill::{decode_base64_strict, normalize_safe_relative_path, SkillBundle};

const SCRIPT_EXTS: &[&str] = &[
    "sh", "bash", "zsh", "ps1", "psm1", "bat", "cmd", "py", "pyw", "js", "mjs", "cjs",
    "exe", "dll", "so", "dylib", "vbs", "wsf",
];

#[derive(Debug, Clone, Serialize)]
pub struct RiskFinding {
    pub severity: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    pub reason: String,
}

pub fn is_executable_script_path(path: &str) -> bool {
    let Some((_, ext)) = path.rsplit_once('.') else { return false };
    SCRIPT_EXTS.iter().any(|e| e.eq_ignore_ascii_case(ext))
}

pub fn scan_text_for_secrets(text: &str) -> Vec<&'static str> {
    let mut hits = Vec::new();
    if text.contains("AKIA") && text.as_bytes().windows(20).any(|w| {
        w.starts_with(b"AKIA") && w[4..].iter().all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
    }) {
        hits.push("AWS Access Key");
    }
    if text.contains("sk-") && text.split("sk-").skip(1).any(|rest| {
        let len = rest.chars().take_while(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-').count();
        len >= 20
    }) {
        hits.push("OpenAI/Anthropic Key");
    }
    if text.contains("PRIVATE KEY-----") {
        hits.push("Private Key Block");
    }
    hits
}

pub fn scan_bundle_safety(bundle: &SkillBundle) -> Vec<RiskFinding> {
    let mut findings = Vec::new();
    for f in &bundle.files {
        let Some(safe) = normalize_safe_relative_path(&f.path) else {
            findings.push(RiskFinding {
                severity: "high".into(),
                file: Some(f.path.clone()),
                reason: "Unsafe or invalid relative path".into(),
            });
            continue;
        };
        if is_executable_script_path(&safe) {
            findings.push(RiskFinding {
                severity: "warning".into(),
                file: Some(safe.clone()),
                reason: "Executable script detected — quarantined by default".into(),
            });
        }
        if let Ok(bytes) = decode_base64_strict(&f.content_base64) {
            let text = String::from_utf8_lossy(&bytes);
            for secret in scan_text_for_secrets(&text) {
                findings.push(RiskFinding {
                    severity: "high".into(),
                    file: Some(safe.clone()),
                    reason: format!("Potential hardcoded secret detected ({secret})"),
                });
            }
        }
    }
    findings
}
