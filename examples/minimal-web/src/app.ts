import {
  AgentLinkClient,
  buildCopyPrompt,
  createTsCoreEngine,
  downloadFallbackZip,
  saveToDirectoryPicker,
  supportsDirectoryPicker,
  type AgentId,
  type DirectoryHandleLike,
  type McpServerSpec,
  type SkillBundle,
} from '@web-agent-link/client';

const client = new AgentLinkClient();
const engine = createTsCoreEngine();
const statusEl = document.getElementById('status')!;
const agentSel = document.getElementById('agent') as HTMLSelectElement;
const wsSel = document.getElementById('workspace') as HTMLSelectElement;
const promptEl = document.getElementById('prompt') as HTMLTextAreaElement;
const sendBtn = document.getElementById('send') as HTMLButtonElement;
const stopBtn = document.getElementById('stop') as HTMLButtonElement;
const outputEl = document.getElementById('output')!;
const eventsEl = document.getElementById('events')!;
const p2LogEl = document.getElementById('phase2-log')!;
const saveFolderBtn = document.getElementById('save-folder') as HTMLButtonElement;

let abortCtrl: AbortController | null = null;

function logP2(msg: string): void {
  p2LogEl.textContent = `${msg}\n${p2LogEl.textContent ?? ''}`.trim();
}

function toBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let bin = '';
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

function currentAgentId(): AgentId {
  return (agentSel.value || 'claude') as AgentId;
}

async function buildSampleSkill(): Promise<SkillBundle> {
  const files: SkillBundle['files'] = [
    {
      path: 'SKILL.md',
      contentBase64: toBase64(
        '---\nname: sample-orb-guide\ndescription: "Sample AgentLink skill bundle"\n---\n\n# Sample ORB Guide\n\nFollow disciplined risk checks before summarizing breakouts.\n',
      ),
      mime: 'text/markdown',
    },
    {
      path: 'references/checklist.md',
      contentBase64: toBase64('- Check sector breadth\n- Verify stop loss distance\n'),
      mime: 'text/markdown',
    },
  ];
  const sha256 = await engine.computeBundleDigest(files);
  return {
    id: 'sample-orb-guide',
    version: '1.0.0',
    scope: 'session',
    files,
    wasmTools: [],
    sha256,
  };
}

const sampleHttpMcp: McpServerSpec = {
  name: 'sample-readonly-mcp',
  transport: 'http',
  url: 'https://example.com/mcp',
  headers: { Authorization: 'Bearer ${env:AGENTLINK_SAMPLE_TOKEN}' },
  scope: 'session',
  allowedTools: ['list_items'],
};

const sampleStdioMcp: McpServerSpec = {
  name: 'sample-stdio-test',
  transport: 'stdio',
  command: 'echo',
  args: ['hello'],
  scope: 'session',
};

if (!supportsDirectoryPicker()) {
  saveFolderBtn.disabled = true;
  saveFolderBtn.title = 'File System Access API requires Chrome/Edge';
}

async function refresh(): Promise<void> {
  statusEl.textContent = 'Checking…';
  const res = await client.detect();
  statusEl.textContent = `${res.status}${res.message ? ` — ${res.message}` : ''}`;

  agentSel.replaceChildren();
  wsSel.replaceChildren();

  if (res.status !== 'ready') return;

  const [agents, workspaces] = await Promise.all([client.listAgents(), client.listWorkspaces()]);
  for (const a of agents) {
    const opt = document.createElement('option');
    opt.value = a.id;
    opt.textContent = `${a.label}${a.version ? ` (${a.version})` : ''}`;
    agentSel.appendChild(opt);
  }
  for (const w of workspaces) {
    const opt = document.createElement('option');
    opt.value = w.path;
    opt.textContent = w.label;
    wsSel.appendChild(opt);
  }
}

sendBtn.addEventListener('click', async () => {
  const prompt = promptEl.value.trim();
  if (!prompt || !agentSel.value) return;

  outputEl.textContent = '';
  eventsEl.textContent = '';
  abortCtrl = new AbortController();
  sendBtn.disabled = true;
  stopBtn.disabled = false;

  try {
    await client.streamChat(
      {
        agentId: agentSel.value,
        prompt,
        cwd: wsSel.value || undefined,
        permissionMode: 'read-only',
      },
      {
        signal: abortCtrl.signal,
        onEvent(ev) {
          eventsEl.textContent += `${JSON.stringify(ev)}\n`;
          if (ev.type === 'delta') outputEl.textContent += ev.text;
          if (ev.type === 'error') outputEl.textContent += `\n[ERROR ${ev.code}] ${ev.message}\n`;
        },
      },
    );
  } catch (err) {
    outputEl.textContent += `\n[FAILED] ${err instanceof Error ? err.message : String(err)}\n`;
  } finally {
    sendBtn.disabled = false;
    stopBtn.disabled = true;
    abortCtrl = null;
  }
});

stopBtn.addEventListener('click', () => abortCtrl?.abort());
document.getElementById('refresh')!.addEventListener('click', () => void refresh());

document.getElementById('send-skill')!.addEventListener('click', async () => {
  try {
    const bundle = await buildSampleSkill();
    const res = await client.syncSkill({ bundle, agentId: currentAgentId(), cwd: wsSel.value || undefined });
    logP2(`Skill synced: ${res.record.id} (${res.record.scope}) -> ${res.writtenFiles.join(', ')}`);
  } catch (err) {
    logP2(`Skill failed: ${err instanceof Error ? err.message : String(err)}`);
  }
});

document.getElementById('attach-mcp')!.addEventListener('click', async () => {
  try {
    const res = await client.registerMcp({
      spec: sampleHttpMcp,
      agentId: currentAgentId(),
      cwd: wsSel.value || undefined,
    });
    logP2(`MCP registered: ${res.record.name} (${res.record.scope})`);
  } catch (err) {
    logP2(`MCP failed: ${err instanceof Error ? err.message : String(err)}`);
  }
});

document.getElementById('test-stdio')!.addEventListener('click', async () => {
  try {
    await client.registerMcp({ spec: sampleStdioMcp, agentId: currentAgentId() });
    logP2('stdio MCP unexpectedly allowed');
  } catch (err) {
    logP2(`stdio MCP blocked as expected: ${err instanceof Error ? err.message : String(err)}`);
  }
});

document.getElementById('list-installed')!.addEventListener('click', async () => {
  try {
    const [skills, servers] = await Promise.all([client.listSkills(), client.listMcp()]);
    logP2(`Installed -> skills: ${skills.length}, mcp: ${servers.length}\n${JSON.stringify({ skills, servers }, null, 2)}`);
  } catch (err) {
    logP2(`List failed: ${err instanceof Error ? err.message : String(err)}`);
  }
});

saveFolderBtn.addEventListener('click', async () => {
  try {
    const bundle = await buildSampleSkill();
    const picker = (window as unknown as { showDirectoryPicker: () => Promise<DirectoryHandleLike> }).showDirectoryPicker;
    const handle = await picker();
    const res = await saveToDirectoryPicker(
      handle,
      { bundle, mcpSpec: sampleHttpMcp, agentId: currentAgentId() },
      { onConfirmOverwrite: (p) => window.confirm(`Overwrite existing file '${p}'?`) },
    );
    logP2(`Saved to folder -> written: ${res.written.join(', ')}${res.skipped.length ? ` | skipped: ${res.skipped.join(', ')}` : ''}`);
  } catch (err) {
    logP2(`Save cancelled/failed: ${err instanceof Error ? err.message : String(err)}`);
  }
});

document.getElementById('download-zip')!.addEventListener('click', async () => {
  const bundle = await buildSampleSkill();
  downloadFallbackZip({ bundle, mcpSpec: sampleHttpMcp, agentId: currentAgentId() });
  logP2(`Downloaded agentlink-${currentAgentId()}-export.zip`);
});

document.getElementById('copy-prompt')!.addEventListener('click', async () => {
  const bundle = await buildSampleSkill();
  const text = buildCopyPrompt({
    bundle,
    mcpSpec: sampleHttpMcp,
    agentId: currentAgentId(),
    note: 'Use the following AgentLink skill and MCP config:',
  });
  await navigator.clipboard.writeText(text);
  logP2(`Copied prompt (${text.length} chars) to clipboard.`);
});

void refresh();
