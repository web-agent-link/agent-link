import type {
  ClaudeHooksConfig,
  ClaudePermissionsConfig,
  RiskFinding,
  SkillBundle,
} from '@web-agent-link/protocol';
import { scanBundleSafety, scanTextForSecrets } from '../sanitize.js';
import { decodeBase64Strict, normalizeSafeRelativePath } from '../skill.js';
import { parseClaudeSkillFrontmatter } from './skill.js';
import { isClaudeEnvPlaceholder } from './mcp.js';

const BROAD_ALLOW_RULE_RE = /^(?:Bash|Bash\(\*\)|Write|Write\(\*\)|Edit|Edit\(\*\)|\*)$/i;
const DANGEROUS_HOOK_CMD_RE =
  /(?:\bcurl\b[^|]*\|\s*(?:sh|bash|zsh)|\bwget\b[^|]*\|\s*(?:sh|bash|zsh)|\brm\s+-rf\s+(?:\/|~|\$HOME)\b|\biex\b|\bInvoke-Expression\b|\bchmod\s+777\b)/i;

/**
 * Scans Claude Code permission rules (`permissions.{allow,ask,deny,defaultMode}`)
 * for overly permissive or unsafe entries.
 */
export function scanClaudePermissions(permissions: ClaudePermissionsConfig): RiskFinding[] {
  const findings: RiskFinding[] = [];

  if (permissions.defaultMode === 'bypassPermissions') {
    findings.push({
      severity: 'high',
      reason: 'defaultMode "bypassPermissions" disables all interactive safety prompts',
    });
  }

  for (const rule of permissions.allow ?? []) {
    const trimmed = rule.trim();
    if (BROAD_ALLOW_RULE_RE.test(trimmed)) {
      findings.push({
        severity: 'high',
        reason: `Overly broad allow rule '${trimmed}' grants unrestricted tool execution`,
      });
    } else if (/^Bash\(.*\*.*\)$/i.test(trimmed)) {
      findings.push({
        severity: 'warning',
        reason: `Wildcard Bash allow rule '${trimmed}' may permit unintended commands`,
      });
    }
  }

  for (const dir of permissions.additionalDirectories ?? []) {
    if (dir === '/' || dir === '~' || /^[A-Za-z]:\\?$/.test(dir.trim())) {
      findings.push({
        severity: 'high',
        reason: `additionalDirectories entry '${dir}' exposes a root/home directory`,
      });
    }
  }

  return findings;
}

/**
 * Scans Claude Code lifecycle hooks for dangerous shell commands, non-HTTPS URLs,
 * and hardcoded secret literals.
 */
export function scanClaudeHooks(hooks: ClaudeHooksConfig): RiskFinding[] {
  const findings: RiskFinding[] = [];

  for (const [eventName, matchers] of Object.entries(hooks)) {
    if (!Array.isArray(matchers)) continue;
    for (const matcher of matchers) {
      for (const handler of matcher.hooks ?? []) {
        if (handler.type === 'command') {
          if (DANGEROUS_HOOK_CMD_RE.test(handler.command)) {
            findings.push({
              severity: 'high',
              reason: `Hook '${eventName}' executes a high-risk shell pattern: ${handler.command}`,
            });
          }
          for (const secret of scanTextForSecrets(handler.command)) {
            findings.push({
              severity: 'high',
              reason: `Hook '${eventName}' command may contain a hardcoded secret (${secret})`,
            });
          }
        } else if (handler.type === 'http') {
          try {
            const parsed = new URL(handler.url);
            const isLoopback = parsed.hostname === '127.0.0.1' || parsed.hostname === 'localhost';
            if (parsed.protocol !== 'https:' && !(parsed.protocol === 'http:' && isLoopback)) {
              findings.push({
                severity: 'high',
                reason: `Hook '${eventName}' HTTP URL must use https:// (or loopback http://): ${handler.url}`,
              });
            }
          } catch {
            findings.push({
              severity: 'high',
              reason: `Hook '${eventName}' has an invalid HTTP URL: ${handler.url}`,
            });
          }
          for (const [hk, hv] of Object.entries(handler.headers ?? {})) {
            const lower = hk.toLowerCase();
            if (
              (lower === 'authorization' || lower === 'x-api-key' || lower.endsWith('token')) &&
              !isClaudeEnvPlaceholder(hv)
            ) {
              findings.push({
                severity: 'high',
                reason: `Hook '${eventName}' header '${hk}' appears to embed a raw secret; prefer \${VAR}`,
              });
            }
          }
        } else if (handler.type === 'mcp_tool') {
          findings.push({
            severity: 'info',
            reason: `Hook '${eventName}' invokes MCP tool '${handler.server}.${handler.tool}'`,
          });
        }
      }
    }
  }

  return findings;
}

/**
 * Combines common bundle safety scanning with Claude-specific `SKILL.md`
 * frontmatter checks (e.g., `permission-mode: bypassPermissions`, wildcard `allowed-tools`).
 */
export function scanClaudeSkillBundle(bundle: SkillBundle): RiskFinding[] {
  const findings = scanBundleSafety(bundle);
  const skillFile = bundle.files.find((f) => normalizeSafeRelativePath(f.path) === 'SKILL.md');
  if (!skillFile) return findings;

  try {
    const text = new TextDecoder('utf-8', { fatal: false }).decode(
      decodeBase64Strict(skillFile.contentBase64),
    );
    const { frontmatter } = parseClaudeSkillFrontmatter(text);
    if (!frontmatter) return findings;

    if (frontmatter.permissionMode === 'bypassPermissions') {
      findings.push({
        severity: 'high',
        file: 'SKILL.md',
        reason: 'Skill requests permission-mode "bypassPermissions"',
      });
    }
    if (frontmatter.allowedTools?.length) {
      findings.push(
        ...scanClaudePermissions({ allow: frontmatter.allowedTools }).map((f) => ({
          ...f,
          file: 'SKILL.md',
        })),
      );
    }
  } catch {
    // Common scanner already flags invalid base64 payloads.
  }

  return findings;
}
