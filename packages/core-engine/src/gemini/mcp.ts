import type {
  McpServerSpec,
  RiskFinding,
  ValidationResult,
} from '@web-agent-link/protocol';
import { mergeMcpConfig, validateMcpSpec } from '../mcp.js';

export function validateGeminiMcpSpec(spec: McpServerSpec): ValidationResult {
  const base = validateMcpSpec(spec);
  const findings: RiskFinding[] = [...base.findings];

  if (spec.env && Object.keys(spec.env).length > 0) {
    findings.push({
      severity: 'info',
      reason: `Gemini MCP '${spec.name}' declares explicit env vars (${Object.keys(spec.env).join(', ')}); confirm consent before enabling`,
    });
  }

  return { valid: base.valid, errors: base.errors, findings };
}

/**
 * Non-destructively merges one or more MCP server specs into a Gemini
 * `.gemini/settings.json` document while preserving hooks and other settings.
 */
export function mergeGeminiMcpIntoSettings(
  existingSettingsJson: string | null | undefined,
  specs: McpServerSpec[],
): string {
  let out = existingSettingsJson ?? '';
  for (const spec of specs) {
    out = mergeMcpConfig(out, spec, 'gemini');
  }
  return out;
}
