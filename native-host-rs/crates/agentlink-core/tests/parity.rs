use agentlink_core::{
    compile_mcp_for_agent, compute_bundle_digest, decode_base64_strict, decode_utf8_fatal,
    get_agent_skill_paths, is_chunk_envelope, is_env_placeholder, is_executable_script_path,
    is_internal_only_request_type, is_origin_key, is_request_envelope, is_response_envelope,
    is_session_key, is_stream_event_envelope, make_error, make_error_response, make_request,
    make_response, merge_mcp_config, normalize_safe_relative_path, parse_skill_frontmatter,
    remove_mcp_from_config, scan_text_for_secrets, validate_mcp_spec, validate_skill_bundle,
    verify_signature, AgentStreamEvent, ErrorCode, McpServerSpec, RiskSeverity, Scope, SkillBundle,
    SkillFile, CHUNK_THRESHOLD_BYTES, MAX_INBOUND_FRAME_BYTES, MAX_PROMPT_BYTES, NATIVE_HOST_NAME,
    PROTOCOL_VERSION,
};
use base64::engine::general_purpose::STANDARD;
use base64::Engine;
use ed25519_dalek::{Signer, SigningKey};
use serde_json::{json, Map, Value};

fn b64(text: &str) -> String {
    STANDARD.encode(text.as_bytes())
}

#[test]
fn protocol_constants_guards_and_envelopes_match_v1() {
    assert_eq!(PROTOCOL_VERSION, "v1");
    assert_eq!(NATIVE_HOST_NAME, "dev.agentlink.host");
    assert_eq!(CHUNK_THRESHOLD_BYTES, 768 * 1024);
    assert_eq!(MAX_INBOUND_FRAME_BYTES, 64 * 1024 * 1024);
    assert_eq!(MAX_PROMPT_BYTES, 256 * 1024);

    assert!(is_origin_key("o_0123456789abcdef"));
    assert!(!is_origin_key("o_0123456789ABCEDF"));
    assert!(!is_origin_key("o_short"));
    assert!(is_session_key("o_0123456789abcdef__sess-1"));
    assert!(!is_session_key("../escape"));

    assert!(is_internal_only_request_type("vault.wrapKey"));
    assert!(is_internal_only_request_type("vault.unwrapKey"));
    assert!(is_internal_only_request_type("origin.revoke"));
    assert!(!is_internal_only_request_type("ping"));

    let req = serde_json::to_value(make_request("r1", "ping", None)).unwrap();
    assert!(is_request_envelope(&req));
    let bad_origin = json!({ "id": "r1", "protocol": "v1", "type": "ping", "originKey": "bad" });
    assert!(!is_request_envelope(&bad_origin));
    let bad_op = json!({ "id": "r1", "protocol": "v1", "type": "nope" });
    assert!(!is_request_envelope(&bad_op));

    let resp = serde_json::to_value(make_response("r1", json!({ "pong": true }))).unwrap();
    assert!(is_response_envelope(&resp));
    assert!(!is_chunk_envelope(&resp));
    assert!(!is_stream_event_envelope(&resp));

    let err_resp = serde_json::to_value(make_error_response(
        "r2",
        make_error(ErrorCode::UnknownOp, "nope", false),
    ))
    .unwrap();
    assert_eq!(err_resp["error"]["code"], "UNKNOWN_OP");
    assert_eq!(err_resp["ok"], false);

    let chunk = json!({ "id": "c1", "kind": "chunk", "seq": 0, "total": 2, "chunk": "abc", "isFinal": false });
    assert!(is_chunk_envelope(&chunk));
    assert!(!is_response_envelope(&chunk));
    let bad_chunk = json!({ "id": "c1", "kind": "chunk", "seq": 2, "total": 2, "chunk": "abc", "isFinal": true });
    assert!(!is_chunk_envelope(&bad_chunk));

    let ev = json!({ "id": "e1", "kind": "event", "event": AgentStreamEvent::Delta { text: "hi".into() } });
    assert!(is_stream_event_envelope(&ev));
    assert_eq!(ev["event"]["type"], "delta");
    assert!(!is_response_envelope(&ev));
}

#[test]
fn safe_paths_base64_utf8_and_frontmatter() {
    assert_eq!(
        normalize_safe_relative_path("scripts\\run.sh"),
        Some("scripts/run.sh".to_string())
    );
    assert_eq!(normalize_safe_relative_path("../secret"), None);
    assert_eq!(normalize_safe_relative_path("/etc/passwd"), None);
    assert_eq!(normalize_safe_relative_path("\\\\server\\share\\x"), None);
    assert_eq!(normalize_safe_relative_path("C:\\Windows\\win.ini"), None);
    assert_eq!(normalize_safe_relative_path("CON.txt"), None);
    assert_eq!(normalize_safe_relative_path("a/nul/b"), None);
    assert_eq!(normalize_safe_relative_path("a\0b"), None);

    assert_eq!(decode_base64_strict(&b64("hello")).unwrap(), b"hello");
    assert!(decode_base64_strict("not!base64").is_err());
    assert!(decode_utf8_fatal(&[0xff, 0xfe]).is_err());

    let md = "\u{FEFF}---\r\nname: demo-skill\r\ndescription: \"A demo\"\r\n---\r\nBody\r\n";
    let (fm, errs) = parse_skill_frontmatter(md);
    assert!(errs.is_empty());
    let fm = fm.unwrap();
    assert_eq!(fm.name, "demo-skill");
    assert_eq!(fm.description, "A demo");
    assert_eq!(fm.body, "Body\n");

    let (missing, errs) = parse_skill_frontmatter("no frontmatter");
    assert!(missing.is_none());
    assert!(!errs.is_empty());

    assert_eq!(
        get_agent_skill_paths("claude").unwrap().project_dir,
        ".claude/skills"
    );
    assert!(get_agent_skill_paths("unknown-agent").is_none());
}

#[test]
fn bundle_digest_matches_typescript_reference_and_validates_safety() {
    let files = vec![
        SkillFile {
            path: "scripts/run.sh".to_string(),
            content_base64: b64("echo hi\n"),
            mime: "text/x-shellscript".to_string(),
        },
        SkillFile {
            path: "SKILL.md".to_string(),
            content_base64: b64("---\nname: demo-skill\ndescription: Demo\n---\nHello\n"),
            mime: "text/markdown".to_string(),
        },
    ];
    let digest = compute_bundle_digest(&files).unwrap();
    // Exact value computed by @web-agent-link/core-engine computeBundleDigest.
    assert_eq!(
        digest,
        "65d7be6a8b567962358c7260b0accf200237443e9626a8045997901519190f27"
    );

    let bundle = SkillBundle {
        id: "demo-skill".to_string(),
        version: "1.0.0".to_string(),
        scope: Scope::Project,
        files,
        wasm_tools: Vec::new(),
        sha256: digest.clone(),
        signature: None,
    };
    let result = validate_skill_bundle(&bundle);
    assert!(result.valid, "errors: {:?}", result.errors);
    assert!(result.findings.iter().any(
        |f| f.severity == RiskSeverity::Warning && f.file.as_deref() == Some("scripts/run.sh")
    ));

    assert!(is_executable_script_path("a/b.ps1"));
    assert!(!is_executable_script_path("README.md"));

    // Secret scanning matches TS patterns and permits ${env:VAR} placeholders.
    let gh_token = format!("ghp_{}", "a".repeat(36));
    let secret_hits = scan_text_for_secrets(&format!(
        "AKIAIOSFODNN7EXAMPLE {gh_token} Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9"
    ));
    assert!(secret_hits.contains(&"AWS Access Key"));
    assert!(secret_hits.contains(&"GitHub Token"));
    assert!(secret_hits.contains(&"Bearer Token Literal"));
    assert!(scan_text_for_secrets("Authorization: Bearer ${env:API_TOKEN}").is_empty());

    // Ed25519 signature verification round-trip.
    let signing_key = SigningKey::from_bytes(&[7u8; 32]);
    let sig = signing_key.sign(digest.as_bytes());
    let pk_hex = hex::encode(signing_key.verifying_key().to_bytes());
    let sig_hex = hex::encode(sig.to_bytes());
    assert!(verify_signature(&digest, &sig_hex, &pk_hex));
    assert!(!verify_signature("deadbeef", &sig_hex, &pk_hex));
}

#[test]
fn mcp_validation_compilation_and_non_destructive_merge_remove() {
    assert!(is_env_placeholder("${env:API_KEY}"));
    assert!(is_env_placeholder("Bearer ${env:API_KEY}"));
    assert!(!is_env_placeholder("Bearer raw-secret-token"));

    let mut headers = Map::new();
    headers.insert(
        "Authorization".to_string(),
        Value::String("Bearer ${env:API_KEY}".to_string()),
    );
    let http_spec = McpServerSpec {
        name: "docs".to_string(),
        transport: "http".to_string(),
        url: Some("https://mcp.example.com/v1".to_string()),
        headers: Some(headers),
        command: None,
        args: None,
        env: None,
        scope: Scope::Project,
        allowed_tools: None,
    };
    let val = validate_mcp_spec(&http_spec);
    assert!(val.valid, "errors: {:?}", val.errors);

    let bad_http = McpServerSpec {
        url: Some("http://evil.example.com".to_string()),
        ..http_spec.clone()
    };
    assert!(!validate_mcp_spec(&bad_http).valid);

    let loopback_http = McpServerSpec {
        url: Some("http://127.0.0.1:8080/mcp".to_string()),
        ..http_spec.clone()
    };
    assert!(validate_mcp_spec(&loopback_http).valid);

    // JSON merge/remove preserves unrelated keys.
    let existing_json = r#"{"theme":"dark","mcpServers":{"other":{"type":"http","url":"https://other.example.com"}}}"#;
    let merged_json = merge_mcp_config(Some(existing_json), &http_spec, "claude").unwrap();
    let parsed: Value = serde_json::from_str(&merged_json).unwrap();
    assert_eq!(parsed["theme"], "dark");
    assert!(parsed["mcpServers"]["other"].is_object());
    assert_eq!(
        parsed["mcpServers"]["docs"]["url"],
        "https://mcp.example.com/v1"
    );

    let removed_json = remove_mcp_from_config(&merged_json, "docs", "claude").unwrap();
    let parsed_rm: Value = serde_json::from_str(&removed_json).unwrap();
    assert_eq!(parsed_rm["theme"], "dark");
    assert!(parsed_rm["mcpServers"]["other"].is_object());
    assert!(parsed_rm["mcpServers"].get("docs").is_none());

    // OpenCode uses `mcp` root key with `type: "remote"`.
    let compiled_oc = compile_mcp_for_agent(&http_spec, "opencode");
    let oc_val: Value = serde_json::from_str(&compiled_oc.content).unwrap();
    assert_eq!(oc_val["mcp"]["docs"]["type"], "remote");

    // Codex TOML merge/remove preserves unrelated sections and nested tables.
    let existing_toml =
        "model = \"gpt-5\"\n\n[mcp_servers.keep]\nurl = \"https://keep.example.com\"\n";
    let merged_toml = merge_mcp_config(Some(existing_toml), &http_spec, "codex").unwrap();
    assert!(merged_toml.contains("model = \"gpt-5\""));
    assert!(merged_toml.contains("[mcp_servers.keep]"));
    assert!(merged_toml.contains("[mcp_servers.docs]"));
    assert!(merged_toml.contains("[mcp_servers.docs.http_headers]"));

    let removed_toml = remove_mcp_from_config(&merged_toml, "docs", "codex").unwrap();
    assert!(removed_toml.contains("[mcp_servers.keep]"));
    assert!(!removed_toml.contains("[mcp_servers.docs]"));
}
