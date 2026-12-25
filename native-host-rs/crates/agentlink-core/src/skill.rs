use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use ed25519_dalek::{Signature, Verifier, VerifyingKey};
use regex::Regex;
use sha2::{Digest, Sha256};

use crate::protocol::{SkillBundle, SkillFile, ValidationResult};
use crate::sanitize::scan_bundle_safety;

pub const MAX_SKILL_FILES: usize = 64;
pub const MAX_SKILL_FILE_BYTES: usize = 1024 * 1024;
pub const MAX_SKILL_TOTAL_BYTES: usize = 8 * 1024 * 1024;

static WINDOWS_RESERVED_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^(CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(\..*)?$").unwrap());
static SAFE_ID_RE: LazyLock<Regex> =
    LazyLock::new(|| Regex::new(r"(?i)^[a-z0-9][a-z0-9_-]{0,63}$").unwrap());
static STRICT_BASE64_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$").unwrap()
});
static TEXT_EXT_RE: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(
        r"(?i)\.(md|markdown|txt|json|ya?ml|toml|csv|ts|tsx|js|mjs|cjs|py|sh|bash|zsh|ps1|psm1|bat|cmd|xml|html|css)$",
    )
    .unwrap()
});
static DRIVE_PREFIX_RE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[A-Za-z]:").unwrap());

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SkillFrontmatter {
    pub name: String,
    pub description: String,
    pub metadata: HashMap<String, String>,
    pub body: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AgentSkillPaths {
    pub agent_id: &'static str,
    pub project_dir: &'static str,
    pub global_dir: &'static str,
}

pub const AGENT_SKILL_PATHS: &[AgentSkillPaths] = &[
    AgentSkillPaths {
        agent_id: "claude",
        project_dir: ".claude/skills",
        global_dir: "~/.claude/skills",
    },
    AgentSkillPaths {
        agent_id: "codex",
        project_dir: ".codex/skills",
        global_dir: "~/.codex/skills",
    },
    AgentSkillPaths {
        agent_id: "copilot",
        project_dir: ".github/skills",
        global_dir: "~/.copilot/skills",
    },
    AgentSkillPaths {
        agent_id: "gemini",
        project_dir: ".gemini/skills",
        global_dir: "~/.gemini/skills",
    },
    AgentSkillPaths {
        agent_id: "opencode",
        project_dir: ".opencode/skills",
        global_dir: "~/.config/opencode/skills",
    },
];

pub fn get_agent_skill_paths(agent_id: &str) -> Option<AgentSkillPaths> {
    AGENT_SKILL_PATHS
        .iter()
        .copied()
        .find(|p| p.agent_id == agent_id)
}

pub fn is_safe_id(value: &str) -> bool {
    SAFE_ID_RE.is_match(value)
}

pub fn normalize_safe_relative_path(raw_path: &str) -> Option<String> {
    if raw_path.is_empty() || raw_path.contains('\0') {
        return None;
    }
    let posix = raw_path.replace('\\', "/");
    if posix.starts_with('/') || posix.starts_with("//") || DRIVE_PREFIX_RE.is_match(&posix) {
        return None;
    }
    let parts: Vec<&str> = posix.split('/').collect();
    if parts
        .iter()
        .any(|p| p.is_empty() || *p == "." || *p == ".." || WINDOWS_RESERVED_RE.is_match(p))
    {
        return None;
    }
    Some(parts.join("/"))
}

pub fn is_valid_base64(value: &str) -> bool {
    let clean: String = value.chars().filter(|c| !c.is_whitespace()).collect();
    if clean.is_empty() {
        return true;
    }
    if !clean.len().is_multiple_of(4) {
        return false;
    }
    STRICT_BASE64_RE.is_match(&clean)
}

pub fn decode_base64_strict(b64: &str) -> Result<Vec<u8>, String> {
    let clean: String = b64.chars().filter(|c| !c.is_whitespace()).collect();
    if !is_valid_base64(&clean) {
        return Err("Invalid base64 encoding".to_string());
    }
    STANDARD
        .decode(clean.as_bytes())
        .map_err(|_| "Invalid base64 encoding".to_string())
}

pub fn is_text_skill_file(file_path: &str, mime: Option<&str>) -> bool {
    if let Some(m) = mime {
        if m.starts_with("text/") || m == "application/json" || m == "application/yaml" {
            return true;
        }
    }
    TEXT_EXT_RE.is_match(file_path)
}

pub fn decode_utf8_fatal(bytes: &[u8]) -> Result<String, std::str::Utf8Error> {
    std::str::from_utf8(bytes).map(ToOwned::to_owned)
}

pub fn parse_skill_frontmatter(markdown: &str) -> (Option<SkillFrontmatter>, Vec<String>) {
    let normalized = markdown
        .strip_prefix('\u{FEFF}')
        .unwrap_or(markdown)
        .replace("\r\n", "\n");
    if !normalized.starts_with("---\n") {
        return (
            None,
            vec!["SKILL.md must begin with YAML frontmatter delimited by ---".to_string()],
        );
    }
    let Some(rel_end) = normalized[4..].find("\n---") else {
        return (
            None,
            vec!["SKILL.md YAML frontmatter is missing closing --- delimiter".to_string()],
        );
    };
    let end_idx = 4 + rel_end;
    let header_text = &normalized[4..end_idx];
    let after = &normalized[end_idx + 4..];
    let body = after.strip_prefix('\n').unwrap_or(after).to_string();

    let mut metadata = HashMap::new();
    for raw_line in header_text.split('\n') {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let Some(colon) = line.find(':') else {
            continue;
        };
        let key = line[..colon].trim();
        let mut value = line[colon + 1..].trim();
        if value.len() >= 2
            && ((value.starts_with('"') && value.ends_with('"'))
                || (value.starts_with('\'') && value.ends_with('\'')))
        {
            value = &value[1..value.len() - 1];
        }
        if !key.is_empty() {
            metadata.insert(key.to_string(), value.to_string());
        }
    }

    let mut errors = Vec::new();
    let name = metadata.get("name").cloned().unwrap_or_default();
    let description = metadata.get("description").cloned().unwrap_or_default();
    if name.is_empty() {
        errors.push("SKILL.md frontmatter missing required \"name\" field".to_string());
    }
    if description.is_empty() {
        errors.push("SKILL.md frontmatter missing required \"description\" field".to_string());
    }
    if !name.is_empty() && !is_safe_id(&name) {
        errors.push(format!(
            "SKILL.md frontmatter \"name\" ({name}) must match ^[a-z0-9][a-z0-9_-]{{0,63}}$"
        ));
    }

    if !errors.is_empty() {
        return (None, errors);
    }

    (
        Some(SkillFrontmatter {
            name,
            description,
            metadata,
            body,
        }),
        Vec::new(),
    )
}

pub fn sha256_hex(input: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input);
    hex::encode(hasher.finalize())
}

pub fn compute_bundle_digest(files: &[SkillFile]) -> Result<String, String> {
    let mut entries: Vec<(String, &str)> = files
        .iter()
        .map(|f| {
            let norm = normalize_safe_relative_path(&f.path).unwrap_or_else(|| f.path.clone());
            (norm, f.content_base64.as_str())
        })
        .collect();
    // Case-insensitive primary sort with byte tie-breaker for localeCompare parity on ASCII paths.
    entries.sort_by(|a, b| {
        a.0.to_ascii_lowercase()
            .cmp(&b.0.to_ascii_lowercase())
            .then_with(|| a.0.cmp(&b.0))
    });

    let mut lines = Vec::with_capacity(entries.len());
    for (path, b64) in entries {
        let hash = sha256_hex(&decode_base64_strict(b64)?);
        lines.push(format!("{path}\0{hash}"));
    }
    Ok(sha256_hex(lines.join("\n").as_bytes()))
}

pub fn validate_skill_bundle_core(bundle: &SkillBundle) -> (Vec<String>, Option<SkillFrontmatter>) {
    let mut errors = Vec::new();
    let mut frontmatter = None;

    if !is_safe_id(&bundle.id) {
        errors.push(format!("Invalid skill id '{}'", bundle.id));
    }
    if bundle.version.trim().is_empty() {
        errors.push("Skill bundle requires a non-empty version".to_string());
    }
    if bundle.files.is_empty() {
        errors.push("Skill bundle contains no files".to_string());
    }
    if bundle.files.len() > MAX_SKILL_FILES {
        errors.push(format!(
            "Skill bundle exceeds max file count ({} > {MAX_SKILL_FILES})",
            bundle.files.len()
        ));
    }

    let mut has_skill_md = false;
    let mut total_bytes: usize = 0;
    let mut has_decode_error = false;
    let mut seen = HashSet::new();

    for file in &bundle.files {
        let Some(safe) = normalize_safe_relative_path(&file.path) else {
            errors.push(format!("Rejected unsafe path '{}'", file.path));
            continue;
        };
        if !seen.insert(safe.to_lowercase()) {
            errors.push(format!("Duplicate path '{safe}'"));
        }

        let Ok(bytes) = decode_base64_strict(&file.content_base64) else {
            has_decode_error = true;
            errors.push(format!("Invalid base64 payload in '{safe}'"));
            continue;
        };

        if bytes.len() > MAX_SKILL_FILE_BYTES {
            errors.push(format!(
                "File '{safe}' exceeds max size ({} > {MAX_SKILL_FILE_BYTES} bytes)",
                bytes.len()
            ));
        }
        total_bytes = total_bytes.saturating_add(bytes.len());

        if is_text_skill_file(&safe, Some(&file.mime)) {
            match decode_utf8_fatal(&bytes) {
                Ok(text) => {
                    if safe == "SKILL.md" {
                        has_skill_md = true;
                        let (parsed, fm_errors) = parse_skill_frontmatter(&text);
                        frontmatter = parsed;
                        errors.extend(fm_errors);
                    }
                }
                Err(_) => {
                    errors.push(format!("Invalid UTF-8 encoding in text file '{safe}'"));
                    if safe == "SKILL.md" {
                        has_skill_md = true;
                    }
                }
            }
        } else if safe == "SKILL.md" {
            has_skill_md = true;
        }
    }

    if total_bytes > MAX_SKILL_TOTAL_BYTES {
        errors.push(format!(
            "Skill bundle exceeds max total size ({total_bytes} > {MAX_SKILL_TOTAL_BYTES} bytes)"
        ));
    }

    if !has_skill_md {
        errors.push("Missing required root SKILL.md".to_string());
    }

    if !bundle.sha256.is_empty() && !has_decode_error {
        match compute_bundle_digest(&bundle.files) {
            Ok(actual) => {
                if actual != bundle.sha256.to_lowercase() {
                    errors.push(format!(
                        "SHA-256 digest mismatch (expected {}, got {actual})",
                        bundle.sha256
                    ));
                }
            }
            Err(err) => errors.push(err),
        }
    }

    (errors, frontmatter)
}

pub fn validate_skill_bundle(bundle: &SkillBundle) -> ValidationResult {
    let (errors, _) = validate_skill_bundle_core(bundle);
    let findings = scan_bundle_safety(bundle);
    ValidationResult {
        valid: errors.is_empty(),
        errors,
        findings,
    }
}

pub fn verify_signature(digest: &str, signature_hex: &str, public_key_hex: &str) -> bool {
    let Ok(pk_bytes) = hex::decode(public_key_hex.trim()) else {
        return false;
    };
    let Ok(sig_bytes) = hex::decode(signature_hex.trim()) else {
        return false;
    };
    let Ok(pk_array): Result<[u8; 32], _> = pk_bytes.try_into() else {
        return false;
    };
    let Ok(sig_array): Result<[u8; 64], _> = sig_bytes.try_into() else {
        return false;
    };
    let Ok(verifying_key) = VerifyingKey::from_bytes(&pk_array) else {
        return false;
    };
    let signature = Signature::from_bytes(&sig_array);
    let msg = digest.trim().to_lowercase();
    verifying_key.verify(msg.as_bytes(), &signature).is_ok()
}
