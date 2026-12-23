import type {
  AgentId,
  CompiledMcpConfig,
  CoreEngine,
  McpServerSpec,
  RiskFinding,
  SkillBundle,
  SkillFile,
  ValidationResult,
} from '@web-agent-link/protocol';
import {
  AGENT_SKILL_PATHS,
  SKILL_LIMITS,
  computeBundleDigest,
  decodeBase64Strict,
  decodeUtf8Fatal,
  getAgentSkillPaths,
  isValidBase64,
  normalizeSafeRelativePath,
  parseSkillFrontmatter,
  validateSkillBundleCore,
  type AgentSkillPaths,
  type SkillFrontmatter,
} from './skill.js';
import {
  compileMcpForAgent,
  getMcpConfigMeta,
  isEnvPlaceholder,
  mergeMcpConfig,
  removeMcpFromConfig,
  validateMcpSpec,
} from './mcp.js';
import {
  isExecutableScriptPath,
  scanBundleSafety,
  scanTextForSecrets,
} from './sanitize.js';

export class TsCoreEngine implements CoreEngine {
  readonly kind = 'ts' as const;

  computeBundleDigest(files: SkillFile[]): Promise<string> {
    return computeBundleDigest(files);
  }

  scanBundleSafety(bundle: SkillBundle): RiskFinding[] {
    return scanBundleSafety(bundle);
  }

  async validateSkillBundle(bundle: SkillBundle): Promise<ValidationResult> {
    const { errors } = await validateSkillBundleCore(bundle);
    const findings = scanBundleSafety(bundle);
    return { valid: errors.length === 0, errors, findings };
  }

  validateMcpSpec(spec: McpServerSpec): ValidationResult {
    return validateMcpSpec(spec);
  }

  compileMcpForAgent(spec: McpServerSpec, agentId: AgentId): CompiledMcpConfig {
    return compileMcpForAgent(spec, agentId);
  }

  async verifySignature(digest: string, signature: string, publicKeyHex: string): Promise<boolean> {
    try {
      const hexToBytes = (h: string): Uint8Array => {
        const clean = h.trim().toLowerCase();
        if (!clean || clean.length % 2 !== 0 || !/^[0-9a-f]+$/.test(clean)) {
          throw new Error('Invalid hex');
        }
        const out = new Uint8Array(clean.length / 2);
        for (let i = 0; i < out.length; i++) {
          out[i] = parseInt(clean.slice(i * 2, i * 2 + 2), 16);
        }
        return out;
      };
      const pkBytes = hexToBytes(publicKeyHex);
      const sigBytes = hexToBytes(signature);
      if (pkBytes.byteLength !== 32 || sigBytes.byteLength !== 64) return false;
      const key = await globalThis.crypto.subtle.importKey(
        'raw',
        new Uint8Array(pkBytes),
        { name: 'Ed25519' },
        false,
        ['verify'],
      );
      const msg = new TextEncoder().encode(digest.trim().toLowerCase());
      return await globalThis.crypto.subtle.verify({ name: 'Ed25519' }, key, new Uint8Array(sigBytes), msg);
    } catch {
      return false;
    }
  }
}

export function createTsCoreEngine(): CoreEngine {
  return new TsCoreEngine();
}

export {
  AGENT_SKILL_PATHS,
  SKILL_LIMITS,
  compileMcpForAgent,
  computeBundleDigest,
  decodeBase64Strict,
  decodeUtf8Fatal,
  getAgentSkillPaths,
  getMcpConfigMeta,
  isEnvPlaceholder,
  isExecutableScriptPath,
  isValidBase64,
  mergeMcpConfig,
  normalizeSafeRelativePath,
  parseSkillFrontmatter,
  removeMcpFromConfig,
  scanBundleSafety,
  scanTextForSecrets,
  validateMcpSpec,
  type AgentSkillPaths,
  type SkillFrontmatter,
};

export * from './claude/index.js';
export * from './codex/index.js';
export * from './copilot/index.js';
export * from './opencode/index.js';
export * from './gemini/index.js';
export * from './agy/index.js';
export * from './cursor/index.js';
export * from './kiro/index.js';
export * from './grok/index.js';
