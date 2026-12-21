import type { RiskFinding, SkillBundle } from '@web-agent-link/protocol';
import { decodeBase64Strict, normalizeSafeRelativePath } from './skill.js';

export const SCRIPT_EXT_RE = /\.(sh|bash|zsh|ps1|psm1|bat|cmd|py|pyw|js|mjs|cjs|exe|dll|so|dylib|vbs|wsf)$/i;

const SECRET_PATTERNS: Array<{ name: string; re: RegExp }> = [
  { name: 'AWS Access Key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { name: 'GitHub Token', re: /\bgh[pousr]_[A-Za-z0-9_]{36,}\b/ },
  { name: 'OpenAI/Anthropic Key', re: /\bsk-[A-Za-z0-9_-]{20,}\b/ },
  { name: 'Bearer Token Literal', re: /\bBearer\s+(?!\$\{env:[A-Za-z_][A-Za-z0-9_]*\})[A-Za-z0-9._~+/=-]{20,}/i },
  { name: 'Private Key Block', re: /-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----/ },
];

export function isExecutableScriptPath(filePath: string): boolean {
  return SCRIPT_EXT_RE.test(filePath);
}

export function scanTextForSecrets(text: string): string[] {
  const hits: string[] = [];
  for (const pat of SECRET_PATTERNS) {
    if (pat.re.test(text)) hits.push(pat.name);
  }
  return hits;
}

export function scanBundleSafety(bundle: SkillBundle): RiskFinding[] {
  const findings: RiskFinding[] = [];
  const decoder = new TextDecoder('utf-8', { fatal: false });

  for (const file of bundle.files) {
    const safePath = normalizeSafeRelativePath(file.path);
    if (!safePath) {
      findings.push({ severity: 'high', file: file.path, reason: 'Unsafe or invalid relative path' });
      continue;
    }
    if (isExecutableScriptPath(safePath)) {
      findings.push({
        severity: 'warning',
        file: safePath,
        reason: 'Executable script detected — quarantined by default',
      });
    }
    try {
      const text = decoder.decode(decodeBase64Strict(file.contentBase64));
      for (const secretName of scanTextForSecrets(text)) {
        findings.push({
          severity: 'high',
          file: safePath,
          reason: `Potential hardcoded secret detected (${secretName})`,
        });
      }
    } catch {
      findings.push({ severity: 'warning', file: safePath, reason: 'Invalid base64 payload' });
    }
  }
  return findings;
}
