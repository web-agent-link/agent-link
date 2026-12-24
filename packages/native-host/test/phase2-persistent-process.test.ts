import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import { spawnPersistentProcess } from '../src/process.js';

test('spawnPersistentProcess supports multi-turn duplex NDJSON with U+2028/U+2029 and graceful EOF shutdown', async () => {
  const script = `
    let buf = '';
    process.stdin.on('data', (chunk) => {
      buf += chunk.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\\n')) !== -1) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        const msg = JSON.parse(line);
        process.stdout.write(JSON.stringify({ pid: process.pid, echo: msg.text }) + '\\n');
      }
    });
    process.stdin.on('end', () => process.exit(0));
  `;

  const proc = spawnPersistentProcess({
    executable: process.execPath,
    args: ['-e', script],
    cwd: os.tmpdir(),
  });

  const lines: Array<{ pid: number; echo: string }> = [];
  let waitNext!: () => void;
  const unsub = proc.onStdoutLine((line) => {
    if (!line.trim()) return;
    lines.push(JSON.parse(line) as { pid: number; echo: string });
    waitNext?.();
  });

  const expectCount = (n: number) =>
    new Promise<void>((resolve, reject) => {
      if (lines.length >= n) {
        resolve();
        return;
      }
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${n} lines (got ${lines.length})`)), 5_000);
      waitNext = () => {
        if (lines.length >= n) {
          clearTimeout(timer);
          resolve();
        }
      };
    });

  const msg1 = 'hello\u2028world\u2029🚀';
  const msg2 = 'turn-two';

  const w1 = expectCount(1);
  await proc.writeLine(JSON.stringify({ text: msg1 }));
  await w1;

  const w2 = expectCount(2);
  await proc.writeLine(JSON.stringify({ text: msg2 }));
  await w2;

  assert.equal(lines[0]?.echo, msg1);
  assert.equal(lines[1]?.echo, msg2);
  assert.equal(lines[0]?.pid, lines[1]?.pid, 'both turns must reuse the same live PID');
  assert.equal(lines[0]?.pid, proc.pid);

  // Unsubscribe stops further delivery
  unsub();

  const res = await proc.shutdown(1_500);
  assert.equal(res.exitCode, 0);
  assert.equal(proc.isExited, true);

  // Writing after exit rejects cleanly
  await assert.rejects(() => proc.writeLine('{"after":true}'));
});

test('spawnPersistentProcess escalates to killProcessTree when child ignores stdin EOF', async () => {
  const script = `
    process.stdin.resume();
    process.stdin.on('end', () => {});
    setInterval(() => {}, 10000);
  `;

  const proc = spawnPersistentProcess({
    executable: process.execPath,
    args: ['-e', script],
    cwd: os.tmpdir(),
  });

  const start = Date.now();
  const res = await proc.shutdown(120);
  const elapsed = Date.now() - start;

  assert.equal(proc.isExited, true);
  assert.ok(elapsed >= 80 && elapsed < 5_000, `expected shutdown escalation around 120ms, got ${elapsed}ms`);
  assert.ok(typeof res.exitCode === 'number');
});

test('spawnPersistentProcess rejects writeLine after closeStdin and supports immediate kill()', async () => {
  const script = `process.stdin.resume(); setInterval(() => {}, 10000);`;
  const proc = spawnPersistentProcess({
    executable: process.execPath,
    args: ['-e', script],
    cwd: os.tmpdir(),
  });

  proc.closeStdin();
  await assert.rejects(() => proc.writeLine('{"closed":true}'));

  proc.kill();
  const res = await proc.exited;
  assert.equal(proc.isExited, true);
  assert.ok(typeof res.exitCode === 'number');
});
