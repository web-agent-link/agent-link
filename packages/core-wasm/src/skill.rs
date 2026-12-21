use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::HashSet;

pub const MAX_FILES: usize = 64;
pub const MAX_FILE_BYTES: usize = 1024 * 1024;
pub const MAX_TOTAL_BYTES: usize = 8 * 1024 * 1024;

const WINDOWS_RESERVED: &[&str] = &[
    "CON", "PRN", "AUX", "NUL",
    "COM1", "COM2", "COM3", "COM4", "COM5", "COM6", "COM7", "COM8", "COM9",
    "LPT1", "LPT2", "LPT3", "LPT4", "LPT5", "LPT6", "LPT7", "LPT8", "LPT9",
];

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct SkillFile {
    pub path: String,
    #[serde(rename = "contentBase64")]
    pub content_base64: String,
    pub mime: String,
}

#[derive(Debug, Clone, Deserialize, Serialize)]
pub struct SkillBundle {
    pub id: String,
    pub version: String,
    pub scope: String,
    pub files: Vec<SkillFile>,
    #[serde(default)]
    pub sha256: String,
}

pub fn is_safe_id(value: &str) -> bool {
    let mut chars = value.chars();
    let Some(first) = chars.next() else { return false };
    if !first.is_ascii_alphanumeric() {
        return false;
    }
    if value.len() > 64 {
        return false;
    }
    chars.all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
}

fn is_windows_reserved(segment: &str) -> bool {
    let stem = segment.split('.').next().unwrap_or(segment);
    WINDOWS_RESERVED.iter().any(|r| r.eq_ignore_ascii_case(stem))
}

pub fn normalize_safe_relative_path(raw: &str) -> Option<String> {
    if raw.is_empty() || raw.contains('\0') {
        return None;
    }
    let posix = raw.replace('\\', "/");
    if posix.starts_with('/') || posix.starts_with("//") {
        return None;
    }
    let bytes = posix.as_bytes();
    if bytes.len() >= 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
        return None;
    }

    let mut out = Vec::new();
    for part in posix.split('/') {
        if part.is_empty() || part == "." || part == ".." || is_windows_reserved(part) {
            return None;
        }
        out.push(part);
    }
    Some(out.join("/"))
}

pub fn decode_base64_strict(b64: &str) -> Result<Vec<u8>, String> {
    let clean: String = b64.chars().filter(|c| !c.is_whitespace()).collect();
    if clean.is_empty() {
        return Ok(Vec::new());
    }
    STANDARD.decode(clean.as_bytes()).map_err(|_| "Invalid base64 encoding".to_string())
}

pub fn sha256_hex(bytes: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hex::encode(hasher.finalize())
}

pub fn compute_bundle_digest(files: &[SkillFile]) -> Result<String, String> {
    let mut entries: Vec<(String, String)> = files
        .iter()
        .map(|f| {
            let p = normalize_safe_relative_path(&f.path).unwrap_or_else(|| f.path.clone());
            (p, f.content_base64.clone())
        })
        .collect();
    entries.sort_by(|a, b| a.0.cmp(&b.0));

    let mut lines = Vec::with_capacity(entries.len());
    for (p, b64) in entries {
        let bytes = decode_base64_strict(&b64)?;
        let hash = sha256_hex(&bytes);
        lines.push(format!("{p}\0{hash}"));
    }
    Ok(sha256_hex(lines.join("\n").as_bytes()))
}

pub fn parse_frontmatter_errors(markdown: &str) -> Vec<String> {
    let normalized = markdown.trim_start_matches('\u{feff}').replace("\r\n", "\n");
    if !normalized.starts_with("---\n") {
        return vec!["SKILL.md must begin with YAML frontmatter delimited by ---".into()];
    }
    let Some(end_idx) = normalized[4..].find("\n---") else {
        return vec!["SKILL.md YAML frontmatter is missing closing --- delimiter".into()];
    };
    let header = &normalized[4..4 + end_idx];
    let mut name = String::new();
    let mut description = String::new();
    for line in header.lines() {
        let trimmed = line.trim();
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        if let Some((k, v)) = trimmed.split_once(':') {
            let key = k.trim();
            let val = v.trim().trim_matches('"').trim_matches('\'');
            if key == "name" {
                name = val.to_string();
            } else if key == "description" {
                description = val.to_string();
            }
        }
    }
    let mut errors = Vec::new();
    if name.is_empty() {
        errors.push("SKILL.md frontmatter missing required \"name\" field".into());
    } else if !is_safe_id(&name) {
        errors.push(format!("SKILL.md frontmatter \"name\" ({name}) is invalid"));
    }
    if description.is_empty() {
        errors.push("SKILL.md frontmatter missing required \"description\" field".into());
    }
    errors
}

pub fn validate_skill_bundle(bundle: &SkillBundle) -> Vec<String> {
    let mut errors = Vec::new();
    if !is_safe_id(&bundle.id) {
        errors.push(format!("Invalid skill id '{}'", bundle.id));
    }
    if bundle.files.is_empty() {
        errors.push("Skill bundle contains no files".into());
    }
    if bundle.files.len() > MAX_FILES {
        errors.push(format!("Skill bundle exceeds max file count ({} > {MAX_FILES})", bundle.files.len()));
    }

    let mut seen = HashSet::new();
    let mut has_skill_md = false;
    let mut total_bytes = 0usize;
    let mut decode_err = false;

    for f in &bundle.files {
        let Some(safe) = normalize_safe_relative_path(&f.path) else {
            errors.push(format!("Rejected unsafe path '{}'", f.path));
            continue;
        };
        if !seen.insert(safe.to_ascii_lowercase()) {
            errors.push(format!("Duplicate path '{safe}'"));
        }
        let bytes = match decode_base64_strict(&f.content_base64) {
            Ok(b) => b,
            Err(_) => {
                decode_err = true;
                errors.push(format!("Invalid base64 payload in '{safe}'"));
                continue;
            }
        };
        if bytes.len() > MAX_FILE_BYTES {
            errors.push(format!("File '{safe}' exceeds max size ({} > {MAX_FILE_BYTES} bytes)", bytes.len()));
        }
        total_bytes += bytes.len();

        if safe == "SKILL.md" {
            has_skill_md = true;
            match std::str::from_utf8(&bytes) {
                Ok(text) => errors.extend(parse_frontmatter_errors(text)),
                Err(_) => errors.push("Invalid UTF-8 encoding in text file 'SKILL.md'".into()),
            }
        }
    }

    if total_bytes > MAX_TOTAL_BYTES {
        errors.push(format!("Skill bundle exceeds max total size ({total_bytes} > {MAX_TOTAL_BYTES} bytes)"));
    }
    if !has_skill_md {
        errors.push("Missing required root SKILL.md".into());
    }
    if !bundle.sha256.is_empty() && !decode_err {
        if let Ok(actual) = compute_bundle_digest(&bundle.files) {
            if actual != bundle.sha256.to_ascii_lowercase() {
                errors.push(format!("SHA-256 digest mismatch (expected {}, got {actual})", bundle.sha256));
            }
        }
    }
    errors
}
