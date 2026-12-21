import test from 'node:test';
import assert from 'node:assert/strict';
import type { SkillBundle } from '@web-agent-link/protocol';
import {
  isExecutableScriptPath,
  scanBundleSafety,
  scanTextForSecrets,
} from '../src/index.js';

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');

test('isExecutableScriptPath flags shell, script, JS, and binary extensions', () => {
  for (const path of ['scripts/run.sh', 'a.ps1', 'b.py', 'c.js', 'd.mjs', 'e.cjs', 'f.bat', 'g.cmd', 'h.exe']) {
    assert.equal(isExecutableScriptPath(path), true, `expected ${path} flagged`);
  }
  for (const path of ['SKILL.md', 'references/notes.md', 'data/schema.json', 'config.toml']) {
    assert.equal(isExecutableScriptPath(path), false, `expected ${path} allowed`);
  }
});

test('scanTextForSecrets flags raw tokens/bearer literals and allows env placeholders', () => {
  assert.deepEqual(scanTextForSecrets('Authorization: Bearer ${env:QUANT_TOKEN}'), []);
  assert.deepEqual(scanTextForSecrets('API_KEY=${env:OPENAI_API_KEY}'), []);

  assert.ok(scanTextForSecrets('key=sk-1234567890abcdefghijklmnop').includes('OpenAI/Anthropic Key'));
  assert.ok(scanTextForSecrets('aws=AKIAIOSFODNN7EXAMPLE').includes('AWS Access Key'));
  assert.ok(scanTextForSecrets(`gh=ghp_${'a'.repeat(40)}`).includes('GitHub Token'));
  assert.ok(scanTextForSecrets('Authorization: Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.abc').includes('Bearer Token Literal'));
  assert.ok(scanTextForSecrets('-----BEGIN OPENSSH PRIVATE KEY-----').includes('Private Key Block'));
});

test('scanBundleSafety produces structured findings for scripts and embedded secrets', () => {
  const bundle: SkillBundle = {
    id: 'risky',
    version: '1.0.0',
    scope: 'session',
    files: [
      { path: 'SKILL.md', contentBase64: b64('Authorization: Bearer ${env:SAFE_TOKEN}'), mime: 'text/markdown' },
      { path: 'scripts/helper.mjs', contentBase64: b64('console.log("hi")'), mime: 'text/javascript' },
      { path: 'scripts/run.ps1', contentBase64: b64('token=sk-1234567890abcdefghijklmnop'), mime: 'text/plain' },
    ],
    wasmTools: [],
    sha256: '',
  };

  const findings = scanBundleSafety(bundle);
  assert.ok(findings.some((f) => f.severity === 'warning' && f.file === 'scripts/helper.mjs'));
  assert.ok(findings.some((f) => f.severity === 'warning' && f.file === 'scripts/run.ps1'));
  assert.ok(findings.some((f) => f.severity === 'high' && f.file === 'scripts/run.ps1' && f.reason.includes('secret')));
  assert.equal(findings.some((f) => f.file === 'SKILL.md'), false);
});
