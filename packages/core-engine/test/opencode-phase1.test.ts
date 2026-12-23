import test from 'node:test';
import assert from 'node:assert/strict';
import {
  compileOpenCodeMcpEntry,
  isOpenCodeEnvPlaceholder,
  scanOpenCodePermissions,
  scanOpenCodePlugins,
  scanOpenCodeRunOptions,
  validateOpenCodeMcpSpec,
} from '../src/index.js';

test('OpenCode MCP supports {env:VAR}, timeout, oauth, and disabled', () => {
  assert.equal(isOpenCodeEnvPlaceholder('{env:API_KEY}'), true);
  assert.equal(isOpenCodeEnvPlaceholder('Bearer {env:API_KEY}'), true);
  assert.equal(isOpenCodeEnvPlaceholder('${env:LEGACY}'), true);
  assert.equal(isOpenCodeEnvPlaceholder('Bearer sk-raw-secret'), false);

  const remote = {
    name: 'remote-api',
    transport: 'http' as const,
    url: 'https://mcp.example.com/mcp',
    scope: 'project' as const,
    headers: { Authorization: 'Bearer {env:API_KEY}' },
    opencode: { oauth: false, timeout: { startup: 30000, catalog: 60000 } },
  };
  const res = validateOpenCodeMcpSpec(remote);
  assert.equal(res.valid, true);
  assert.equal(res.findings.some((f) => f.severity === 'high'), false);

  const compiled = compileOpenCodeMcpEntry(remote);
  assert.equal(compiled.type, 'remote');
  assert.equal(compiled.oauth, false);
  assert.deepEqual(compiled.timeout, { startup: 30000, catalog: 60000 });

  const local = compileOpenCodeMcpEntry({
    name: 'local-tool',
    transport: 'stdio',
    command: 'npx',
    args: ['-y', 'demo'],
    env: { KEY: '{env:LOCAL_KEY}' },
    scope: 'project',
    opencode: { disabled: false, timeout: 30000 },
  });
  assert.equal(local.type, 'local');
  assert.deepEqual(local.command, ['npx', '-y', 'demo']);
  assert.deepEqual(local.environment, { KEY: '{env:LOCAL_KEY}' });
  assert.equal(local.disabled, false);

  const bad = validateOpenCodeMcpSpec({
    ...remote,
    opencode: { timeout: { startup: -1, catalog: 0 } },
  });
  assert.equal(bad.valid, false);
  assert.equal(bad.errors.length, 2);
});

test('OpenCode scanners enforce last-rule-wins warnings, plugins, and run options', () => {
  const permFindings = scanOpenCodePermissions([
    { action: 'bash', resource: 'rm *', effect: 'deny' },
    { action: 'bash', resource: 'rm *', effect: 'allow' },
    { action: 'bash', resource: '*', effect: 'allow' },
  ]);
  assert.ok(permFindings.some((f) => f.reason.includes('shadows an earlier deny')));
  assert.ok(permFindings.some((f) => f.severity === 'high' && f.reason.includes('Broad OpenCode allow rule')));

  const pluginFindings = scanOpenCodePlugins(['./local-plugin', 'opencode-unpinned']);
  assert.ok(pluginFindings.some((f) => f.severity === 'warning' && f.reason.includes('Local OpenCode plugin')));
  assert.ok(pluginFindings.some((f) => f.severity === 'info' && f.reason.includes('not version-pinned')));

  const runFindings = scanOpenCodeRunOptions({ auto: true, share: true });
  assert.ok(runFindings.some((f) => f.severity === 'high' && f.reason.includes('--auto')));
  assert.ok(runFindings.some((f) => f.severity === 'warning' && f.reason.includes('--share')));
});
