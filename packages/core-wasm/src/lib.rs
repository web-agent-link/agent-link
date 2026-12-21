pub mod mcp;
pub mod sanitize;
pub mod sig;
pub mod skill;

#[cfg(feature = "wasm")]
use wasm_bindgen::prelude::*;

#[cfg(feature = "wasm")]
#[wasm_bindgen]
pub fn normalize_path(raw: &str) -> Option<String> {
    skill::normalize_safe_relative_path(raw)
}

#[cfg(feature = "wasm")]
#[wasm_bindgen]
pub fn compute_digest_json(files_json: &str) -> Result<String, JsValue> {
    let files: Vec<skill::SkillFile> =
        serde_json::from_str(files_json).map_err(|e| JsValue::from_str(&e.to_string()))?;
    skill::compute_bundle_digest(&files).map_err(|e| JsValue::from_str(&e))
}

#[cfg(feature = "wasm")]
#[wasm_bindgen]
pub fn validate_skill_json(bundle_json: &str) -> Result<String, JsValue> {
    let bundle: skill::SkillBundle =
        serde_json::from_str(bundle_json).map_err(|e| JsValue::from_str(&e.to_string()))?;
    let errors = skill::validate_skill_bundle(&bundle);
    let findings = sanitize::scan_bundle_safety(&bundle);
    let out = serde_json::json!({
        "valid": errors.is_empty(),
        "errors": errors,
        "findings": findings,
    });
    serde_json::to_string(&out).map_err(|e| JsValue::from_str(&e.to_string()))
}

#[cfg(feature = "wasm")]
#[wasm_bindgen]
pub fn compile_mcp_json(spec_json: &str, agent_id: &str) -> Result<String, JsValue> {
    let spec: mcp::McpServerSpec =
        serde_json::from_str(spec_json).map_err(|e| JsValue::from_str(&e.to_string()))?;
    let compiled = mcp::compile_mcp_for_agent(&spec, agent_id);
    serde_json::to_string(&compiled).map_err(|e| JsValue::from_str(&e.to_string()))
}

#[cfg(feature = "wasm")]
#[wasm_bindgen]
pub fn verify_ed25519(digest_hex: &str, signature_hex: &str, public_key_hex: &str) -> bool {
    sig::verify_ed25519_signature(digest_hex, signature_hex, public_key_hex)
}

#[cfg(test)]
mod tests {
    use super::*;
    use base64::engine::general_purpose::STANDARD;
    use base64::Engine;
    use ed25519_dalek::{Signer, SigningKey};

    #[test]
    fn path_guard_matches_ts_core() {
        assert_eq!(skill::normalize_safe_relative_path("SKILL.md"), Some("SKILL.md".into()));
        assert_eq!(skill::normalize_safe_relative_path("refs\\a.md"), Some("refs/a.md".into()));
        for bad in ["", "../secret", "/etc/passwd", "C:\\Windows\\a", "//srv/share", "CON", "dir/NUL.txt", "a\0b"] {
            assert_eq!(skill::normalize_safe_relative_path(bad), None, "expected reject for {bad:?}");
        }
    }

    #[test]
    fn deterministic_digest_and_validation() {
        let f1 = skill::SkillFile {
            path: "SKILL.md".into(),
            content_base64: STANDARD.encode("---\nname: demo\ndescription: test\n---\n# Demo\n"),
            mime: "text/markdown".into(),
        };
        let f2 = skill::SkillFile {
            path: "references/a.md".into(),
            content_base64: STANDARD.encode("rules v1"),
            mime: "text/markdown".into(),
        };
        let d1 = skill::compute_bundle_digest(&[f1.clone(), f2.clone()]).unwrap();
        let d2 = skill::compute_bundle_digest(&[f2, f1.clone()]).unwrap();
        assert_eq!(d1, d2);
        assert_eq!(d1.len(), 64);

        let bundle = skill::SkillBundle {
            id: "demo".into(),
            version: "1.0.0".into(),
            scope: "session".into(),
            files: vec![f1],
            sha256: "0".repeat(64),
        };
        let errs = skill::validate_skill_bundle(&bundle);
        assert!(errs.iter().any(|e| e.contains("digest mismatch")));
    }

    #[test]
    fn ed25519_verify_roundtrip() {
        let signing = SigningKey::from_bytes(&[7u8; 32]);
        let verifying = signing.verifying_key();
        let digest = skill::sha256_hex(b"agentlink-vector");
        let sig = signing.sign(digest.as_bytes());
        assert!(sig::verify_ed25519_signature(&digest, &hex::encode(sig.to_bytes()), &hex::encode(verifying.to_bytes())));
        assert!(!sig::verify_ed25519_signature(&"0".repeat(64), &hex::encode(sig.to_bytes()), &hex::encode(verifying.to_bytes())));
    }

    #[test]
    fn sanitize_and_mcp_compile() {
        assert!(sanitize::is_executable_script_path("scripts/run.ps1"));
        assert!(!sanitize::is_executable_script_path("SKILL.md"));
        assert!(sanitize::scan_text_for_secrets("k=sk-1234567890abcdefghijklmnop").contains(&"OpenAI/Anthropic Key"));

        let spec = mcp::McpServerSpec {
            name: "quant".into(),
            transport: "http".into(),
            url: Some("https://term.local/mcp".into()),
            headers: None,
            command: None,
            args: None,
            scope: "session".into(),
        };
        let codex = mcp::compile_mcp_for_agent(&spec, "codex");
        assert_eq!(codex.format, "toml");
        assert!(codex.content.contains("[mcp_servers.quant]"));
        let oc = mcp::compile_mcp_for_agent(&spec, "opencode");
        assert_eq!(oc.root_key, "mcp");
    }
}
