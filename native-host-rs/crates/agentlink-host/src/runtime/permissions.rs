use agentlink_core::{AgentStreamEvent, PermissionMode};

pub struct PermissionDecisionRequest {
    pub request_id: String,
    pub tool: String,
    pub summary: String,
    pub permission_mode: PermissionMode,
    pub allow_unsafe_modes: bool,
    pub allowed_tools: Vec<String>,
    pub disallowed_tools: Vec<String>,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PermissionDecision {
    pub allow: bool,
    pub reason: Option<String>,
}

const MUTATING_TOOLS: &[&str] = &[
    "write",
    "edit",
    "multiedit",
    "notebookedit",
    "bash",
    "shell",
    "execute",
    "terminal",
    "delete",
    "rm",
    "create_file",
    "modify_file",
    "apply_patch",
];

fn matches_tool_rule(tool: &str, rules: &[String]) -> bool {
    if rules.is_empty() {
        return false;
    }
    let lower = tool.to_ascii_lowercase();
    rules.iter().any(|rule| {
        let base = rule
            .trim()
            .to_ascii_lowercase()
            .split('(')
            .next()
            .unwrap_or("")
            .trim()
            .to_string();
        base == lower || base == "*"
    })
}

#[derive(Default)]
pub struct PermissionBroker;

impl PermissionBroker {
    pub fn decide<F>(
        &self,
        req: &PermissionDecisionRequest,
        mut emit: Option<&mut F>,
    ) -> PermissionDecision
    where
        F: FnMut(AgentStreamEvent),
    {
        if let Some(cb) = emit.as_mut() {
            cb(AgentStreamEvent::PermissionRequest {
                request_id: req.request_id.clone(),
                tool: req.tool.clone(),
                summary: req.summary.clone(),
            });
        }

        if matches_tool_rule(&req.tool, &req.disallowed_tools) {
            return PermissionDecision {
                allow: false,
                reason: Some(format!("Tool '{}' is explicitly disallowed", req.tool)),
            };
        }

        if matches_tool_rule(&req.tool, &req.allowed_tools) {
            return PermissionDecision {
                allow: true,
                reason: None,
            };
        }

        if req.permission_mode == PermissionMode::ReadOnly
            && MUTATING_TOOLS.contains(&req.tool.to_ascii_lowercase().as_str())
        {
            return PermissionDecision {
                allow: false,
                reason: Some(format!("Tool '{}' denied in read-only mode", req.tool)),
            };
        }

        PermissionDecision {
            allow: true,
            reason: None,
        }
    }
}
