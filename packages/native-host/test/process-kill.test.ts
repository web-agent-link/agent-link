import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { spawnSafeProcess } from '../src/process.js';

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test('spawnSafeProcess cancel terminates child and grandchild processes (no orphans)', async () => {
  const grandchildScript = `setInterval(() => {}, 10000);`;
  const parentScript = `
    const { spawn } = require('node:child_process');
    const gc = spawn(process.execPath, ['-e', ${JSON.stringify(grandchildScript)}], { stdio: 'ignore' });
    console.log('GC_PID=' + gc.pid);
    setInterval(() => {}, 10000);
  `;

  let gcPid: number | null = null;
  let resolveGcPid!: () => void;
  const gcReady = new Promise<void>((resolve) => {
    resolveGcPid = resolve;
  });

  const proc = spawnSafeProcess({
    executable: process.execPath,
    args: ['-e', parentScript],
    cwd: os.tmpdir(),
    timeoutMs: 15_000,
    onStdoutLine(line) {
      const m = line.match(/^GC_PID=(\d+)$/);
      if (m?.[1]) {
        gcPid = Number(m[1]);
        resolveGcPid();
      }
    },
    onStderrLine() {},
  });

  await gcReady;
  assert.ok(proc.pid && isPidAlive(proc.pid));
  assert.ok(gcPid && isPidAlive(gcPid));

  proc.cancel();
  const outcome = await proc.done;
  assert.equal(outcome.cancelled, true);

  // Allow Windows taskkill / POSIX SIGKILL brief moment to reap grandchild
  await new Promise((r) => setTimeout(r, 400));
  assert.equal(isPidAlive(proc.pid!), false, 'parent process should be terminated');
  assert.equal(isPidAlive(gcPid!), false, 'grandchild process should be terminated (no orphan)');
});
