import test from 'node:test';
import assert from 'node:assert/strict';
import {
  makeResponse,
  type McpServerSpec,
  type RequestEnvelope,
  type SkillBundle,
} from '@web-agent-link/protocol';
import {
  AgentLinkClient,
  AgentLinkError,
  buildCopyPrompt,
  buildExportPlan,
  createTsCoreEngine,
  createZipArchive,
  saveToDirectoryPicker,
  type ClientTransport,
  type DirectoryHandleLike,
} from '../src/index.js';

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const SKILL_MD = `---\nname: sample-orb\ndescription: "Sample ORB guide"\n---\n\n# Sample ORB\n`;

async function makeValidBundle(extra: SkillBundle['files'] = []): Promise<SkillBundle> {
  const engine = createTsCoreEngine();
  const files: SkillBundle['files'] = [
    { path: 'SKILL.md', contentBase64: b64(SKILL_MD), mime: 'text/markdown' },
    { path: 'references/rules.md', contentBase64: b64('rule 1'), mime: 'text/markdown' },
    ...extra,
  ];
  return {
    id: 'sample-orb',
    version: '1.0.0',
    scope: 'session',
    files,
    wasmTools: [],
    sha256: await engine.computeBundleDigest(files),
  };
}

const sampleMcp: McpServerSpec = {
  name: 'quant-ro',
  transport: 'http',
  url: 'https://quant.local/mcp',
  headers: { Authorization: 'Bearer ${env:QUANT_TOKEN}' },
  scope: 'session',
};

function mockDirHandle() {
  const files = new Map<string, Uint8Array | string>();
  const makeDir = (prefix: string): DirectoryHandleLike => ({
    async getDirectoryHandle(name) {
      return makeDir(prefix ? `${prefix}/${name}` : name);
    },
    async getFileHandle(name, opts) {
      const full = prefix ? `${prefix}/${name}` : name;
      if (!opts?.create && !files.has(full)) {
        throw new Error(`Not found: ${full}`);
      }
      return {
        async getFile() {
          const val = files.get(full);
          if (val === undefined) throw new Error('missing');
          const text = typeof val === 'string' ? val : Buffer.from(val).toString('utf8');
          return { text: async () => text };
        },
        async createWritable() {
          return {
            async write(data) {
              files.set(full, data);
            },
            async close() {},
          };
        },
      };
    },
  });
  return { handle: makeDir(''), files };
}

test('syncSkill and registerMcp reject invalid payloads locally before calling transport', async () => {
  let transportCalls = 0;
  const transport: ClientTransport = {
    post() {
      transportCalls += 1;
    },
    subscribe: () => () => {},
  };
  const client = new AgentLinkClient({ transport });

  const badBundle: SkillBundle = {
    id: 'bad',
    version: '1.0.0',
    scope: 'session',
    files: [
      { path: 'SKILL.md', contentBase64: b64(SKILL_MD), mime: 'text/markdown' },
      { path: '../../escape.txt', contentBase64: b64('no'), mime: 'text/plain' },
    ],
    wasmTools: [],
    sha256: '',
  };

  await assert.rejects(
    () => client.syncSkill({ bundle: badBundle, agentId: 'claude' }),
    (err: unknown) => err instanceof AgentLinkError && err.code === 'PATH_REJECTED',
  );

  const tampered = { ...(await makeValidBundle()), sha256: '0'.repeat(64) };
  await assert.rejects(
    () => client.syncSkill({ bundle: tampered, agentId: 'claude' }),
    (err: unknown) => err instanceof AgentLinkError && err.code === 'DIGEST_MISMATCH',
  );

  await assert.rejects(
    () => client.registerMcp({ spec: { ...sampleMcp, url: 'http://insecure.example.com/mcp' } }),
    (err: unknown) => err instanceof AgentLinkError && err.code === 'INVALID_REQUEST',
  );

  assert.equal(transportCalls, 0, 'invalid Skill/MCP payloads must never leave browser client');
  client.dispose();
});

test('client Skill/MCP APIs and local previews work end-to-end over transport', async () => {
  const seenTypes: string[] = [];
  const listeners = new Set<(msg: unknown) => void>();
  const client = new AgentLinkClient({
    transport: {
      post(raw) {
        const req = raw as RequestEnvelope;
        seenTypes.push(req.type);
        setImmediate(() => {
          const emit = (v: unknown) => listeners.forEach((cb) => cb(v));
          if (req.type === 'skills.sync') emit(makeResponse(req.id, { record: { id: 'sample-orb' }, writtenFiles: ['SKILL.md'], quarantinedFiles: [] }));
          if (req.type === 'skills.list') emit(makeResponse(req.id, { skills: [{ id: 'sample-orb' }] }));
          if (req.type === 'skills.remove') emit(makeResponse(req.id, { removed: true }));
          if (req.type === 'mcp.register') emit(makeResponse(req.id, { record: { name: 'quant-ro' } }));
          if (req.type === 'mcp.list') emit(makeResponse(req.id, { servers: [{ name: 'quant-ro' }] }));
          if (req.type === 'mcp.remove') emit(makeResponse(req.id, { removed: true }));
        });
      },
      subscribe(cb) {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    },
  });

  const bundle = await makeValidBundle();
  const prevSkill = await client.previewSkill(bundle);
  assert.equal(prevSkill.valid, true);
  assert.equal(prevSkill.digest, bundle.sha256);

  const prevMcp = client.previewMcp(sampleMcp, 'codex');
  assert.equal(prevMcp.validation.valid, true);
  assert.equal(prevMcp.compiled.format, 'toml');

  await client.syncSkill({ bundle, agentId: 'claude' });
  assert.equal((await client.listSkills()).length, 1);
  assert.equal((await client.removeSkill({ id: 'sample-orb' })).removed, true);

  await client.registerMcp({ spec: sampleMcp, agentId: 'claude' });
  assert.equal((await client.listMcp()).length, 1);
  assert.equal((await client.removeMcp({ name: 'quant-ro' })).removed, true);

  assert.deepEqual(seenTypes, [
    'skills.sync',
    'skills.list',
    'skills.remove',
    'mcp.register',
    'mcp.list',
    'mcp.remove',
  ]);
  client.dispose();
});

test('fallback buildExportPlan, createZipArchive, buildCopyPrompt, and saveToDirectoryPicker work accurately', async () => {
  const bundle = await makeValidBundle([
    { path: 'scripts/run.ps1', contentBase64: b64('echo hi'), mime: 'text/plain' },
  ]);

  // Export plan paths for all 5 agents
  const claudePlan = buildExportPlan({ bundle, mcpSpec: sampleMcp, agentId: 'claude' });
  assert.ok(claudePlan.some((e) => e.relativePath === '.claude/skills/sample-orb/SKILL.md'));
  assert.ok(claudePlan.some((e) => e.relativePath === '.mcp.json'));
  assert.ok(claudePlan.some((e) => e.relativePath === 'AGENTLINK-README.md'));

  const codexPlan = buildExportPlan({ bundle, mcpSpec: sampleMcp, agentId: 'codex' });
  assert.ok(codexPlan.some((e) => e.relativePath === '.codex/skills/sample-orb/SKILL.md'));
  assert.ok(codexPlan.some((e) => e.relativePath === '.codex/config.toml'));

  // Valid ZIP binary structure checks (local header PK\x03\x04, central dir PK\x01\x02, EOCD PK\x05\x06)
  const zip = createZipArchive(claudePlan);
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
  assert.equal(view.getUint32(0, true), 0x04034b50);
  const eocdOffset = zip.byteLength - 22;
  assert.equal(view.getUint32(eocdOffset, true), 0x06054b50);
  assert.equal(view.getUint16(eocdOffset + 8, true), claudePlan.length);
  assert.ok(Buffer.from(zip).includes(Buffer.from('.claude/skills/sample-orb/SKILL.md')));

  // Copy prompt
  const prompt = buildCopyPrompt({ bundle, mcpSpec: sampleMcp, agentId: 'opencode', note: 'Context note' });
  assert.match(prompt, /Context note/);
  assert.match(prompt, /## Skill: sample-orb/);
  assert.match(prompt, /opencode\.json/);

  // saveToDirectoryPicker: quarantines scripts, merges existing .mcp.json, honors overwrite warning
  const mock = mockDirHandle();
  mock.files.set('.mcp.json', JSON.stringify({ mcpServers: { keep: { type: 'http', url: 'https://keep.local/mcp' } } }));
  const prompted: string[] = [];
  const res = await saveToDirectoryPicker(
    mock.handle,
    { bundle, mcpSpec: sampleMcp, agentId: 'claude' },
    {
      onConfirmOverwrite(relPath) {
        prompted.push(relPath);
        return true;
      },
    },
  );
  assert.deepEqual(prompted, ['.mcp.json']);
  assert.deepEqual(res.quarantined, ['.claude/skills/sample-orb/scripts/run.ps1']);
  assert.equal(mock.files.has('.claude/skills/sample-orb/scripts/run.ps1'), false);
  const merged = JSON.parse(String(mock.files.get('.mcp.json')));
  assert.equal(merged.mcpServers.keep.url, 'https://keep.local/mcp');
  assert.equal(merged.mcpServers['quant-ro'].url, 'https://quant.local/mcp');
});
