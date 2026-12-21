import test from 'node:test';
import assert from 'node:assert/strict';
import type { SkillBundle } from '@web-agent-link/protocol';
import {
  AGENT_SKILL_PATHS,
  SKILL_LIMITS,
  createTsCoreEngine,
  decodeBase64Strict,
  decodeUtf8Fatal,
  getAgentSkillPaths,
  normalizeSafeRelativePath,
  parseSkillFrontmatter,
} from '../src/index.js';

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const validSkillMd = `---\nname: orb-forensics\ndescription: "Inspect ORB breakout loss days"\nversion: '1.2.0'\n---\n\n# ORB Forensics\n`;

test('normalizeSafeRelativePath rejects traversal, absolute, UNC, drive, and Windows reserved names', () => {
  assert.equal(normalizeSafeRelativePath('SKILL.md'), 'SKILL.md');
  assert.equal(normalizeSafeRelativePath('references\\rules.md'), 'references/rules.md');

  for (const bad of [
    '',
    '../secret',
    'a/../../etc/passwd',
    '/etc/passwd',
    '\\windows\\system32',
    'C:\\Users\\x',
    'd:/foo/bar',
    '//server/share/file',
    'CON',
    'PRN.md',
    'AUX',
    'dir/NUL.txt',
    'COM1',
    'LPT9.log',
    'a\0b.md',
    './SKILL.md',
    'a//b.md',
  ]) {
    assert.equal(normalizeSafeRelativePath(bad), null, `expected rejection for ${JSON.stringify(bad)}`);
  }
});

test('parseSkillFrontmatter parses valid YAML frontmatter and rejects malformed headers', () => {
  const ok = parseSkillFrontmatter(validSkillMd);
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.frontmatter?.name, 'orb-forensics');
  assert.equal(ok.frontmatter?.description, 'Inspect ORB breakout loss days');
  assert.equal(ok.frontmatter?.metadata.version, '1.2.0');
  assert.match(ok.frontmatter?.body ?? '', /# ORB Forensics/);

  assert.ok(parseSkillFrontmatter('# No frontmatter').errors.length > 0);
  assert.ok(parseSkillFrontmatter('---\nname: only-name\n---').errors.some((e) => e.includes('description')));
  assert.ok(parseSkillFrontmatter('---\nname: bad name!\ndescription: x\n---').errors.some((e) => e.includes('match')));
  assert.ok(parseSkillFrontmatter('---\nname: unclosed\ndescription: x').errors.some((e) => e.includes('closing')));
});

test('validateSkillBundle enforces deterministic digest, strict base64, fatal UTF-8, and size/count caps', async () => {
  const engine = createTsCoreEngine();
  const f1 = { path: 'SKILL.md', contentBase64: b64(validSkillMd), mime: 'text/markdown' };
  const f2 = { path: 'references/a.md', contentBase64: b64('rules v1'), mime: 'text/markdown' };

  const d1 = await engine.computeBundleDigest([f1, f2]);
  const d2 = await engine.computeBundleDigest([f2, f1]);
  assert.equal(d1, d2);
  assert.match(d1, /^[0-9a-f]{64}$/);

  const dModified = await engine.computeBundleDigest([
    f1,
    { path: 'references/a.md', contentBase64: b64('rules v2'), mime: 'text/markdown' },
  ]);
  assert.notEqual(d1, dModified);

  const validBundle: SkillBundle = {
    id: 'orb-forensics',
    version: '1.0.0',
    scope: 'session',
    files: [f1, f2],
    wasmTools: [],
    sha256: d1,
  };
  const okRes = await engine.validateSkillBundle(validBundle);
  assert.equal(okRes.valid, true);
  assert.deepEqual(okRes.errors, []);

  const tampered = await engine.validateSkillBundle({ ...validBundle, sha256: '0'.repeat(64) });
  assert.equal(tampered.valid, false);
  assert.ok(tampered.errors.some((e) => e.includes('digest mismatch')));

  // Invalid base64
  assert.throws(() => decodeBase64Strict('not!valid!b64'));
  const badB64 = await engine.validateSkillBundle({
    ...validBundle,
    sha256: '',
    files: [f1, { path: 'references/bad.md', contentBase64: 'not!valid!', mime: 'text/markdown' }],
  });
  assert.equal(badB64.valid, false);
  assert.ok(badB64.errors.some((e) => e.includes('Invalid base64')));

  // Invalid UTF-8 in markdown file
  const invalidUtf8 = new Uint8Array([0xff, 0xfe, 0xfd]);
  assert.throws(() => decodeUtf8Fatal(invalidUtf8));
  const badUtf8 = await engine.validateSkillBundle({
    ...validBundle,
    sha256: '',
    files: [f1, { path: 'references/corrupt.md', contentBase64: Buffer.from(invalidUtf8).toString('base64'), mime: 'text/markdown' }],
  });
  assert.equal(badUtf8.valid, false);
  assert.ok(badUtf8.errors.some((e) => e.includes('Invalid UTF-8')));

  // Exceed max file count
  const tooMany = Array.from({ length: SKILL_LIMITS.maxFiles + 1 }, (_, i) => ({
    path: i === 0 ? 'SKILL.md' : `references/f${i}.md`,
    contentBase64: i === 0 ? b64(validSkillMd) : b64('x'),
    mime: 'text/markdown',
  }));
  const countRes = await engine.validateSkillBundle({ ...validBundle, sha256: '', files: tooMany });
  assert.equal(countRes.valid, false);
  assert.ok(countRes.errors.some((e) => e.includes('max file count')));

  // Exceed per-file size cap
  const bigBuf = Buffer.alloc(SKILL_LIMITS.maxFileBytes + 1, 0x61);
  const bigRes = await engine.validateSkillBundle({
    ...validBundle,
    sha256: '',
    files: [f1, { path: 'references/big.bin', contentBase64: bigBuf.toString('base64'), mime: 'application/octet-stream' }],
  });
  assert.equal(bigRes.valid, false);
  assert.ok(bigRes.errors.some((e) => e.includes('exceeds max size')));

  // Missing root SKILL.md
  const missingRes = await engine.validateSkillBundle({ ...validBundle, sha256: '', files: [f2] });
  assert.equal(missingRes.valid, false);
  assert.ok(missingRes.errors.some((e) => e.includes('SKILL.md')));
});

test('AGENT_SKILL_PATHS maps all 5 supported agents cleanly', () => {
  assert.deepEqual(Object.keys(AGENT_SKILL_PATHS).sort(), ['claude', 'codex', 'copilot', 'gemini', 'opencode']);
  assert.equal(getAgentSkillPaths('claude')?.projectDir, '.claude/skills');
  assert.equal(getAgentSkillPaths('claude')?.globalDir, '~/.claude/skills');
  assert.equal(getAgentSkillPaths('codex')?.projectDir, '.codex/skills');
  assert.equal(getAgentSkillPaths('copilot')?.projectDir, '.github/skills');
  assert.equal(getAgentSkillPaths('gemini')?.projectDir, '.gemini/skills');
  assert.equal(getAgentSkillPaths('opencode')?.globalDir, '~/.config/opencode/skills');
  assert.equal(getAgentSkillPaths('unknown-agent'), null);
});

test('verifySignature verifies valid Ed25519 signatures and rejects tampered digests/keys', async () => {
  const engine = createTsCoreEngine();
  const kp = (await globalThis.crypto.subtle.generateKey({ name: 'Ed25519' }, true, ['sign', 'verify'])) as CryptoKeyPair;
  const rawPub = new Uint8Array(await globalThis.crypto.subtle.exportKey('raw', kp.publicKey));
  const pubHex = Array.from(rawPub).map((b) => b.toString(16).padStart(2, '0')).join('');

  const digest = 'a'.repeat(64);
  const sigBuf = new Uint8Array(
    await globalThis.crypto.subtle.sign({ name: 'Ed25519' }, kp.privateKey, new TextEncoder().encode(digest)),
  );
  const sigHex = Array.from(sigBuf).map((b) => b.toString(16).padStart(2, '0')).join('');

  assert.equal(await engine.verifySignature(digest, sigHex, pubHex), true);
  assert.equal(await engine.verifySignature('b'.repeat(64), sigHex, pubHex), false);
  assert.equal(await engine.verifySignature(digest, 'bad', pubHex), false);
});
