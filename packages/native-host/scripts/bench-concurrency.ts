import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { performance } from 'node:perf_hooks';
import { isResponseEnvelope, isStreamEventEnvelope, makeRequest } from '@web-agent-link/protocol';
import { NativeFrameDecoder, NativeOutboundWriter } from '../src/protocol.js';
import { NativeHostRouter } from '../src/router.js';
import type { WorkerTransport } from '../src/runtime/worker-pool.js';

function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round(sorted[idx]! * 100) / 100;
}

async function benchWarmVsCold(): Promise<{
  coldTurn1Ms: number;
  warmPrewarmMs: number;
  warmTurn1DispatchMs: number;
  warmTurn2DispatchMs: number;
  coalescerTtftMs: number;
}> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'al-bench-home-'));
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'al-bench-ws-'));
  const spawnDelayMs = 40;
  let ttftMs = 0;
  let runStartTs = 0;

  const makeWorker = (): WorkerTransport => {
    let alive = true;
    return {
      kind: 'stream-json',
      pid: process.pid,
      agentSessionId: 'bench_sess',
      get isAlive() {
        return alive;
      },
      async executeTurn(req) {
        req.onEvent({ type: 'delta', text: 'first' });
        req.onEvent({ type: 'delta', text: ' second' });
        return { exitCode: 0, timedOut: false, cancelled: false, agentSessionId: 'bench_sess' };
      },
      async cancelTurn() {
        return true;
      },
      async close() {
        alive = false;
      },
    };
  };

  const router = new NativeHostRouter({
    agentlinkHome: home,
    config: {
      allowedWorkspaces: [ws],
      allowUnsafeModes: false,
      allowStdioMcp: false,
      maxConcurrentRuns: 4,
      maxConcurrentPerAgent: 4,
      maxQueuedRuns: 16,
      maxWarmWorkers: 4,
      workerIdleTtlMs: 60_000,
      runTimeoutMs: 10_000,
      deltaCoalesceMs: 16,
      customAgents: [],
    },
    resolveExecFn: () => ({ executable: process.execPath, baseArgs: [], originalPath: 'bench-claude' }),
    createWarmTransportFn: async () => {
      await new Promise((r) => setTimeout(r, spawnDelayMs));
      return makeWorker();
    },
    send(_id, msg) {
      if (isStreamEventEnvelope(msg) && msg.event.type === 'delta' && ttftMs === 0 && runStartTs > 0) {
        ttftMs = performance.now() - runStartTs;
      }
    },
  });

  try {
    // Unwarmed Turn 1 (pays mock spawnDelayMs)
    const c0 = performance.now();
    await router.handleMessage(
      makeRequest('c1', 'chat.stream', { agentId: 'claude', sessionId: 'cold_s', cwd: ws, prompt: 'hi' }),
    );
    const coldTurn1Ms = Math.round((performance.now() - c0) * 100) / 100;

    // Pre-warm session
    const pw0 = performance.now();
    await router.handleMessage(
      makeRequest('pw', 'session.warm', { agentId: 'claude', sessionId: 'warm_s', cwd: ws }),
    );
    const warmPrewarmMs = Math.round((performance.now() - pw0) * 100) / 100;

    // Warm Turn 1 (0ms spawn!)
    ttftMs = 0;
    runStartTs = performance.now();
    await router.handleMessage(
      makeRequest('w1', 'chat.stream', { agentId: 'claude', sessionId: 'warm_s', cwd: ws, prompt: 'hi' }),
    );
    const warmTurn1DispatchMs = Math.round((performance.now() - runStartTs) * 100) / 100;
    const coalescerTtftMs = Math.round(ttftMs * 100) / 100;

    // Warm Turn 2
    const w2 = performance.now();
    await router.handleMessage(
      makeRequest('w2', 'chat.stream', { agentId: 'claude', sessionId: 'warm_s', cwd: ws, prompt: 'hi2' }),
    );
    const warmTurn2DispatchMs = Math.round((performance.now() - w2) * 100) / 100;

    return { coldTurn1Ms, warmPrewarmMs, warmTurn1DispatchMs, warmTurn2DispatchMs, coalescerTtftMs };
  } finally {
    await router.shutdown();
    await fs.rm(home, { recursive: true, force: true }).catch(() => {});
    await fs.rm(ws, { recursive: true, force: true }).catch(() => {});
  }
}

async function benchFourStreamThroughputAndFairness(): Promise<{
  fourStreamWallMs: number;
  fourStreamEvents: number;
  eventsPerSec: number;
  controlPingP99Ms: number;
  streamBFirstDeltaMs: number;
}> {
  const sink = new PassThrough();
  const decoder = new NativeFrameDecoder();
  const writer = new NativeOutboundWriter(sink);
  const pingSentAt = new Map<string, number>();
  const pingLatencies: number[] = [];
  let streamBStart = 0;
  let streamBFirstDeltaMs = 0;
  let totalEvents = 0;

  sink.on('data', (chunk: Buffer) => {
    const msgs = decoder.push(chunk);
    for (const msg of msgs) {
      totalEvents += 1;
      if (isResponseEnvelope(msg) && pingSentAt.has(msg.id)) {
        pingLatencies.push(performance.now() - pingSentAt.get(msg.id)!);
      } else if (
        isStreamEventEnvelope(msg) &&
        msg.id === 'streamB' &&
        msg.event.type === 'delta' &&
        streamBFirstDeltaMs === 0
      ) {
        streamBFirstDeltaMs = performance.now() - streamBStart;
      }
    }
  });

  // Queue a 1 MiB tool output on Stream A alongside Stream B deltas + control pings.
  const t0 = performance.now();
  const bigOutput = 'x'.repeat(1024 * 1024);
  writer.write('streamA', {
    id: 'streamA',
    kind: 'event',
    event: { type: 'tool_result', name: 'read_file', ok: true, output: bigOutput },
  });

  streamBStart = performance.now();
  for (let i = 0; i < 40; i++) {
    const pingId = `ping_${i}`;
    pingSentAt.set(pingId, performance.now());
    writer.write(pingId, { id: pingId, ok: true, data: { pong: true } });
    for (const s of ['streamB', 'streamC', 'streamD']) {
      writer.write(s, { id: s, kind: 'event', event: { type: 'delta', text: `tok_${i} ` } });
    }
  }
  await writer.flush();
  const wallMs = Math.max(0.1, performance.now() - t0);
  writer.close();
  sink.end();

  return {
    fourStreamWallMs: Math.round(wallMs * 100) / 100,
    fourStreamEvents: totalEvents,
    eventsPerSec: Math.round((totalEvents / (wallMs / 1000)) * 10) / 10,
    controlPingP99Ms: percentile(pingLatencies, 99),
    streamBFirstDeltaMs: Math.round(streamBFirstDeltaMs * 100) / 100,
  };
}

async function benchAgentsListEventLoopLag(): Promise<{
  agentsListMs: number;
  maxEventLoopLagMs: number;
}> {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'al-bench-lag-'));
  const ws = await fs.mkdtemp(path.join(os.tmpdir(), 'al-bench-lagws-'));
  const router = new NativeHostRouter({
    agentlinkHome: home,
    config: {
      allowedWorkspaces: [ws],
      allowUnsafeModes: false,
      allowStdioMcp: false,
      maxConcurrentRuns: 4,
      runTimeoutMs: 10_000,
      customAgents: [],
    },
    send: () => {},
  });

  let maxLag = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    const lag = Math.max(0, now - last - 10);
    if (lag > maxLag) maxLag = lag;
    last = now;
  }, 10);

  try {
    const t0 = performance.now();
    await router.handleMessage(makeRequest('al1', 'agents.list', { refresh: true }));
    const agentsListMs = Math.round((performance.now() - t0) * 100) / 100;
    return { agentsListMs, maxEventLoopLagMs: Math.round(maxLag * 100) / 100 };
  } finally {
    clearInterval(timer);
    await router.shutdown();
    await fs.rm(home, { recursive: true, force: true }).catch(() => {});
    await fs.rm(ws, { recursive: true, force: true }).catch(() => {});
  }
}

async function main(): Promise<void> {
  const rssStartMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;
  const warmVsCold = await benchWarmVsCold();
  const fairness = await benchFourStreamThroughputAndFairness();
  const eventLoop = await benchAgentsListEventLoopLag();
  const rssEndMb = Math.round((process.memoryUsage().rss / (1024 * 1024)) * 10) / 10;

  console.log(
    JSON.stringify(
      {
        timestamp: new Date().toISOString(),
        nodeVersion: process.version,
        platform: process.platform,
        rssStartMb,
        rssEndMb,
        warmVsCold,
        fairness,
        eventLoop,
      },
      null,
      2,
    ),
  );
}

void main();
