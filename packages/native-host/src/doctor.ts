import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { NATIVE_HOST_NAME, PROTOCOL_VERSION, type AgentInfo } from '@web-agent-link/protocol';
import { createBuiltinAdapters, createCustomAdapters } from './runtime/adapters.js';
import { BinaryCache, supportsClaudeDuplexStreamJson } from './runtime/resolve-bin.js';
import { supportsAcpFlag } from './runtime/acp.js';
import { supportsCodexAppServer } from './runtime/codex-app-server.js';
import { LockfileStore, loadHostConfig, resolveAgentlinkHome } from './security.js';
import { SessionStore } from './sessions.js';
import { createDefaultKeyProtector } from './keystore.js';

export type ProbedTransportMode =
  | 'persistent-stream-json'
  | 'acp-v1'
  | 'codex-app-server'
  | 'codex-app-server-shared'
  | 'one-shot';

export interface DoctorAgentInfo extends AgentInfo {
  transportMode: ProbedTransportMode;
}

export interface BrowserManifestStatus {
  browser: string;
  registered: boolean;
  location: string;
  manifestPath?: string;
}

export interface DoctorConcurrencyConfig {
  maxConcurrentRuns: number;
  maxConcurrentPerAgent: number;
  maxQueuedRuns: number;
  maxWarmWorkers: number;
  workerIdleTtlMs: number;
  deltaCoalesceMs: number;
  sameCwdWritePolicy: string;
  enablePersistentWorkers: boolean;
  enableAcpTransports: boolean;
  enableCodexAppServer: boolean;
  enableSharedCodexAppServer: boolean;
}

export interface DoctorReport {
  ok: boolean;
  hostVersion: string;
  protocol: string;
  nodeVersion: string;
  platform: string;
  arch: string;
  agentlinkHome: string;
  workspaces: Array<{ path: string; exists: boolean }>;
  agents: DoctorAgentInfo[];
  concurrency: DoctorConcurrencyConfig;
  browserManifests: BrowserManifestStatus[];
  lockfile: {
    managedSkills: number;
    managedMcpServers: number;
    mcpNames: string[];
  };
  sessionCount: number;
  keystore: {
    backend: string;
    available: boolean;
  };
}

function checkBrowserManifests(): BrowserManifestStatus[] {
  const results: BrowserManifestStatus[] = [];

  if (process.platform === 'win32') {
    const keys: Array<[string, string]> = [
      ['Chrome', `HKCU\\Software\\Google\\Chrome\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`],
      ['Edge', `HKCU\\Software\\Microsoft\\Edge\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`],
      ['Brave', `HKCU\\Software\\BraveSoftware\\Brave-Browser\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`],
      ['Firefox', `HKCU\\Software\\Mozilla\\NativeMessagingHosts\\${NATIVE_HOST_NAME}`],
    ];
    for (const [browser, key] of keys) {
      try {
        const out = execFileSync('reg', ['query', key, '/ve'], {
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'ignore'],
          windowsHide: true,
        });
        const match = out.match(/REG_SZ\s+(.+)$/im);
        const manifestPath = match?.[1]?.trim();
        results.push({
          browser,
          registered: Boolean(manifestPath && fs.existsSync(manifestPath)),
          location: key,
          ...(manifestPath ? { manifestPath } : {}),
        });
      } catch {
        results.push({ browser, registered: false, location: key });
      }
    }
    return results;
  }

  const paths: Array<[string, string]> =
    process.platform === 'darwin'
      ? [
          ['Chrome', path.join(os.homedir(), 'Library/Application Support/Google/Chrome/NativeMessagingHosts', `${NATIVE_HOST_NAME}.json`)],
          ['Edge', path.join(os.homedir(), 'Library/Application Support/Microsoft Edge/NativeMessagingHosts', `${NATIVE_HOST_NAME}.json`)],
          ['Brave', path.join(os.homedir(), 'Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts', `${NATIVE_HOST_NAME}.json`)],
          ['Firefox', path.join(os.homedir(), 'Library/Application Support/Mozilla/NativeMessagingHosts', `${NATIVE_HOST_NAME}.json`)],
        ]
      : [
          ['Chrome', path.join(os.homedir(), '.config/google-chrome/NativeMessagingHosts', `${NATIVE_HOST_NAME}.json`)],
          ['Chromium', path.join(os.homedir(), '.config/chromium/NativeMessagingHosts', `${NATIVE_HOST_NAME}.json`)],
          ['Edge', path.join(os.homedir(), '.config/microsoft-edge/NativeMessagingHosts', `${NATIVE_HOST_NAME}.json`)],
          ['Brave', path.join(os.homedir(), '.config/BraveSoftware/Brave-Browser/NativeMessagingHosts', `${NATIVE_HOST_NAME}.json`)],
          ['Firefox', path.join(os.homedir(), '.mozilla/native-manifests', `${NATIVE_HOST_NAME}.json`)],
        ];

  for (const [browser, filePath] of paths) {
    results.push({
      browser,
      registered: fs.existsSync(filePath),
      location: filePath,
      ...(fs.existsSync(filePath) ? { manifestPath: filePath } : {}),
    });
  }
  return results;
}

export async function runDoctorReport(
  hostVersion: string,
  agentlinkHome = resolveAgentlinkHome(),
): Promise<DoctorReport> {
  const config = loadHostConfig(process.cwd(), agentlinkHome);
  const binaryCache = new BinaryCache();
  const adapters = [
    ...createBuiltinAdapters({ binaryCache }),
    ...createCustomAdapters(config.customAgents, { binaryCache }),
  ];

  const probeAgent = async (adapter: (typeof adapters)[number]): Promise<DoctorAgentInfo | null> => {
    const info = await adapter.detect();
    if (!info) return null;
    let transportMode: ProbedTransportMode = 'one-shot';
    if (config.enablePersistentWorkers !== false && (config.maxWarmWorkers ?? 4) > 0) {
      const resolved = await binaryCache.resolve(adapter.command);
      if (resolved) {
        const helpText = await binaryCache.probeHelp(resolved, info.version ?? null);
        if (adapter.id === 'claude' && supportsClaudeDuplexStreamJson(helpText)) {
          transportMode = 'persistent-stream-json';
        } else if (
          adapter.id === 'codex' &&
          config.enableCodexAppServer !== false &&
          supportsCodexAppServer(helpText)
        ) {
          transportMode = config.enableSharedCodexAppServer
            ? 'codex-app-server-shared'
            : 'codex-app-server';
        } else if (config.enableAcpTransports !== false && supportsAcpFlag(adapter.id, helpText)) {
          transportMode = 'acp-v1';
        }
      }
    }
    return { ...info, transportMode };
  };

  const settled = await Promise.allSettled(adapters.map((a) => probeAgent(a)));
  const agents: DoctorAgentInfo[] = [];
  for (const s of settled) {
    if (s.status === 'fulfilled' && s.value) agents.push(s.value);
  }

  const concurrency: DoctorConcurrencyConfig = {
    maxConcurrentRuns: config.maxConcurrentRuns,
    maxConcurrentPerAgent: config.maxConcurrentPerAgent ?? 2,
    maxQueuedRuns: config.maxQueuedRuns ?? 16,
    maxWarmWorkers: config.maxWarmWorkers ?? 4,
    workerIdleTtlMs: config.workerIdleTtlMs ?? 300_000,
    deltaCoalesceMs: config.deltaCoalesceMs ?? 16,
    sameCwdWritePolicy: config.sameCwdWritePolicy ?? 'queue',
    enablePersistentWorkers: config.enablePersistentWorkers !== false,
    enableAcpTransports: config.enableAcpTransports !== false,
    enableCodexAppServer: config.enableCodexAppServer !== false,
    enableSharedCodexAppServer: Boolean(config.enableSharedCodexAppServer),
  };

  const lock = new LockfileStore(agentlinkHome).read();
  const sessions = new SessionStore(agentlinkHome).list();
  const keyProtector = createDefaultKeyProtector();
  const workspaces = config.allowedWorkspaces.map((p) => ({
    path: p,
    exists: fs.existsSync(p),
  }));

  return {
    ok: true,
    hostVersion,
    protocol: PROTOCOL_VERSION,
    nodeVersion: process.version,
    platform: process.platform,
    arch: process.arch,
    agentlinkHome,
    workspaces,
    agents,
    concurrency,
    browserManifests: checkBrowserManifests(),
    lockfile: {
      managedSkills: lock.skills.length,
      managedMcpServers: lock.mcp.length,
      mcpNames: lock.mcp.map((m) => m.name),
    },
    sessionCount: sessions.length,
    keystore: {
      backend: keyProtector.backend,
      available: keyProtector.available(),
    },
  };
}

export function formatDoctorReport(report: DoctorReport): string {
  const c = report.concurrency;
  const lines = [
    `AgentLink Host Doctor (v${report.hostVersion}, protocol ${report.protocol})`,
    `Node: ${report.nodeVersion} | OS: ${report.platform}/${report.arch}`,
    `Home: ${report.agentlinkHome}`,
    '',
    `Detected Agents (${report.agents.length}):`,
    ...(report.agents.length
      ? report.agents.map((a) => `  - ${a.id}: ${a.version ?? 'installed'} [${a.transportMode}] (${a.executable})`)
      : ['  - (none detected)']),
    '',
    'Concurrency & Warm Pool Config:',
    `  - Runs: maxConcurrent=${c.maxConcurrentRuns}, perAgent=${c.maxConcurrentPerAgent}, queue=${c.maxQueuedRuns}, writePolicy=${c.sameCwdWritePolicy}`,
    `  - Pool: maxWarmWorkers=${c.maxWarmWorkers}, idleTtlMs=${c.workerIdleTtlMs}, deltaCoalesceMs=${c.deltaCoalesceMs}`,
    `  - Transports: persistent=${c.enablePersistentWorkers}, acp=${c.enableAcpTransports}, codexAppServer=${c.enableCodexAppServer}, sharedCodex=${c.enableSharedCodexAppServer}`,
    '',
    'Browser Native Messaging Manifests:',
    ...report.browserManifests.map(
      (b) => `  - ${b.browser}: ${b.registered ? 'REGISTERED' : 'not registered'} (${b.manifestPath ?? b.location})`,
    ),
    '',
    'Allowlisted Workspaces:',
    ...report.workspaces.map((w) => `  - ${w.path} (${w.exists ? 'ok' : 'MISSING'})`),
    '',
    `Managed Skills: ${report.lockfile.managedSkills} | Managed MCP: ${report.lockfile.managedMcpServers}${report.lockfile.mcpNames.length ? ` [${report.lockfile.mcpNames.join(', ')}]` : ''}`,
    `Persisted Sessions: ${report.sessionCount}`,
    `Vault Keystore: ${report.keystore.backend} (${report.keystore.available ? 'available' : 'unavailable'})`,
  ];
  return lines.join('\n');
}
