import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  isResponseEnvelope,
  makeRequest,
  makeResponse,
  type McpServerSpec,
  type SkillBundle,
} from '@web-agent-link/protocol';
import {
  MAX_AUDIT_ENTRIES,
  appendAuditEntry,
  applyMcpApprovalDecision,
  applySkillApprovalDecision,
  redactMcpForReview,
  skillHasExecutableScripts,
  type AuditLogEntry,
} from '../src/core/approval.js';
import { BridgeRouter, type RoutePort } from '../src/core/bridge-router.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const popupDir = path.resolve(__dirname, '..', '..', 'src', 'popup');

function mockPort(origin: string) {
  const received: unknown[] = [];
  const port: RoutePort = {
    origin,
    postMessage: (msg) => received.push(msg),
    disconnect: () => {},
  };
  return { port, received };
}

const sampleBundle: SkillBundle = {
  id: 'orb-demo',
  version: '1.0.0',
  scope: 'global',
  files: [
    { path: 'SKILL.md', contentBase64: Buffer.from('---\nname: orb-demo\ndescription: x\n---\n').toString('base64'), mime: 'text/markdown' },
    { path: 'scripts/run.ps1', contentBase64: Buffer.from('echo hi').toString('base64'), mime: 'text/plain' },
  ],
  wasmTools: [],
  sha256: 'a'.repeat(64),
};

test('approval helpers enforce scope downgrade, script opt-in, stdio gate, and secret redaction', () => {
  assert.equal(skillHasExecutableScripts(sampleBundle), true);
  assert.equal(applySkillApprovalDecision({ bundle: sampleBundle }, { approved: false }), null);

  const downgradedSkill = applySkillApprovalDecision(
    { bundle: sampleBundle, allowScripts: true },
    { approved: true, scope: 'session', allowScripts: false },
  );
  assert.equal(downgradedSkill?.bundle.scope, 'session');
  assert.equal(downgradedSkill?.allowScripts, false);

  const stdioSpec: McpServerSpec = {
    name: 'sh',
    transport: 'stdio',
    command: 'bash',
    args: ['-c', 'echo hi'],
    env: { SECRET_KEY: 'top-secret-value' },
    scope: 'global',
  };
  // stdio cannot be approved without explicit stdioApproved toggle
  assert.equal(applyMcpApprovalDecision({ spec: stdioSpec }, { approved: true, scope: 'session', stdioApproved: false }), null);
  const okStdio = applyMcpApprovalDecision({ spec: stdioSpec }, { approved: true, scope: 'session', stdioApproved: true });
  assert.equal(okStdio?.spec.scope, 'session');
  assert.equal(okStdio?.stdioApproved, true);

  const redacted = redactMcpForReview(
    {
      spec: {
        name: 'api',
        transport: 'http',
        url: 'https://api.example.com/mcp',
        headers: {
          Authorization: 'Bearer raw-secret-token-should-never-appear',
          'X-Key': '${env:SAFE_KEY}',
        },
        env: { TOKEN: 'never-leak-this' },
        scope: 'global',
      },
    },
    [],
  );
  const json = JSON.stringify(redacted);
  assert.equal(json.includes('raw-secret-token-should-never-appear'), false);
  assert.equal(json.includes('never-leak-this'), false);
  assert.deepEqual(redacted.headers, [
    { name: 'Authorization', isEnvRef: false },
    { name: 'X-Key', isEnvRef: true },
  ]);
  assert.deepEqual(redacted.envKeys, ['TOKEN']);
});

test('BridgeRouter gates skills.sync and mcp.register, records audit log, and applies scope downgrade', async () => {
  const hostSent: Array<{ type: string; payload?: Record<string, unknown> }> = [];
  const audit: AuditLogEntry[] = [];
  let hostCallbacks!: { onMessage: (raw: unknown) => void; onDisconnect: (err: string) => void };
  let skillDecision = { approved: false, scope: 'session' as const, allowScripts: false };
  let mcpDecision = { approved: true, scope: 'session' as const, stdioApproved: false };

  const router = new BridgeRouter({
    extensionVersion: '0.1.0',
    getConsents: async () => ({
      'https://app.example.com': { origin: 'https://app.example.com', approved: true, updatedAt: 1 },
    }),
    connectNative: (cbs) => {
      hostCallbacks = cbs;
      return {
        postMessage: (m) => {
          const req = m as { id: string; type: string; payload?: Record<string, unknown> };
          hostSent.push(req);
          hostCallbacks.onMessage(makeResponse(req.id, { ok: true }));
        },
        disconnect: () => {},
      };
    },
    getLastHostError: () => null,
    setLastHostError: () => {},
    requestSkillApproval: async () => skillDecision,
    requestMcpApproval: async () => mcpDecision,
    onAudit: (e) => audit.push(e),
  });

  const tab = mockPort('https://app.example.com');
  router.registerPort(tab.port);

  // 1. Declined skill MUST NEVER reach native host
  await router.handlePageMessage(tab.port, makeRequest('s_deny', 'skills.sync', { bundle: sampleBundle, agentId: 'claude' }));
  assert.equal(hostSent.length, 0);
  assert.ok(isResponseEnvelope(tab.received[0]) && !tab.received[0].ok && tab.received[0].error?.code === 'USER_CANCELLED');

  // 2. Approved skill downgrades global -> session and keeps scripts quarantined
  skillDecision = { approved: true, scope: 'session', allowScripts: false };
  await router.handlePageMessage(tab.port, makeRequest('s_ok', 'skills.sync', { bundle: sampleBundle, agentId: 'claude' }));
  assert.equal(hostSent.length, 1);
  assert.equal((hostSent[0]!.payload?.bundle as SkillBundle).scope, 'session');
  assert.equal(hostSent[0]!.payload?.allowScripts, false);

  // 3. stdio MCP approved WITHOUT stdioApproved toggle MUST be blocked before reaching host
  const stdioSpec: McpServerSpec = { name: 'sh', transport: 'stdio', command: 'bash', scope: 'global' };
  await router.handlePageMessage(tab.port, makeRequest('m_block', 'mcp.register', { spec: stdioSpec, agentId: 'claude' }));
  assert.equal(hostSent.length, 1);
  assert.ok(isResponseEnvelope(tab.received[2]) && !tab.received[2].ok && tab.received[2].error?.code === 'STDIO_BLOCKED');

  // 4. Approved stdio MCP WITH stdioApproved downgrades global -> session
  mcpDecision = { approved: true, scope: 'session', stdioApproved: true };
  await router.handlePageMessage(tab.port, makeRequest('m_ok', 'mcp.register', { spec: stdioSpec, agentId: 'claude' }));
  assert.equal(hostSent.length, 2);
  assert.equal((hostSent[1]!.payload?.spec as McpServerSpec).scope, 'session');
  assert.equal(hostSent[1]!.payload?.stdioApproved, true);

  // Audit entries recorded for all 4 actions
  assert.deepEqual(
    audit.map((a) => a.outcome),
    ['cancelled', 'approved', 'denied', 'approved'],
  );
});

test('appendAuditEntry caps history length and popup/review UIs avoid unsafe DOM sinks', () => {
  let log: AuditLogEntry[] = [];
  for (let i = 0; i < MAX_AUDIT_ENTRIES + 15; i++) {
    log = appendAuditEntry(log, {
      timestamp: new Date().toISOString(),
      origin: 'https://example.com',
      action: 'consent',
      target: `t${i}`,
      outcome: 'approved',
    });
  }
  assert.equal(log.length, MAX_AUDIT_ENTRIES);
  assert.equal(log[0]?.target, `t${MAX_AUDIT_ENTRIES + 14}`);

  for (const file of fs.readdirSync(popupDir)) {
    if (!file.endsWith('.ts')) continue;
    const src = fs.readFileSync(path.join(popupDir, file), 'utf8');
    assert.doesNotMatch(src, /\.innerHTML\s*=/, `${file} must not assign innerHTML`);
    assert.doesNotMatch(src, /\.outerHTML\s*=/, `${file} must not assign outerHTML`);
    assert.doesNotMatch(src, /\beval\s*\(/, `${file} must not call eval`);
  }
});
