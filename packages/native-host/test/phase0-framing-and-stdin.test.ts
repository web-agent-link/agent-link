import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  isChunkEnvelope,
  makeResponse,
  type ChunkEnvelope,
} from '@web-agent-link/protocol';
import {
  MAX_OUTBOUND_FRAME_BYTES,
  NativeFrameDecoder,
  NativeOutboundWriter,
  encodeFrame,
  splitOutboundMessage,
} from '../src/protocol.js';
import { buildClaudeArgs } from '../src/runtime/claude.js';
import { buildCodexArgs } from '../src/runtime/codex.js';
import { STDIN_PROMPT_THRESHOLD_BYTES } from '../src/runtime/types.js';

test('splitOutboundMessage handles heavy escaping, CJK, and emoji surrogates under 960 KiB', () => {
  // Worst-case escape expansion: quotes, backslashes, control chars, CJK, and 4-byte emoji surrogate pairs
  const pattern = '"\\ \x01 日本語 🚀 ';
  const huge = makeResponse('x'.repeat(128), { text: pattern.repeat(120_000) });
  const frames = splitOutboundMessage('x'.repeat(128), huge);
  assert.ok(frames.length >= 2);

  let reassembled = '';
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]!;
    assert.equal(isChunkEnvelope(f), true);
    const env = f as ChunkEnvelope;
    const wireBytes = encodeFrame(env).byteLength;
    assert.ok(wireBytes <= MAX_OUTBOUND_FRAME_BYTES, `chunk ${i} wire size ${wireBytes} exceeded ${MAX_OUTBOUND_FRAME_BYTES}`);
    // Ensure we never split a UTF-16 surrogate pair across chunk boundaries
    const lastCode = env.chunk.charCodeAt(env.chunk.length - 1);
    const firstCode = env.chunk.charCodeAt(0);
    assert.ok(!(lastCode >= 0xd800 && lastCode <= 0xdbff), `chunk ${i} ended on lone high surrogate`);
    assert.ok(!(firstCode >= 0xdc00 && firstCode <= 0xdfff), `chunk ${i} started on lone low surrogate`);
    reassembled += env.chunk;
  }

  assert.deepEqual(JSON.parse(reassembled), huge);
});

test('NativeFrameDecoder decodes fragmented 4-byte headers, large frames, and detaches small tails', () => {
  const decoder = new NativeFrameDecoder(16 * 1024 * 1024);

  // Fragment a 4 MiB frame into 64 KiB chunks with a tiny trailing frame prefix attached
  const big = makeResponse('big', { text: 'B'.repeat(4 * 1024 * 1024) });
  const small = makeResponse('small', { ok: true });
  const bigFrame = encodeFrame(big);
  const smallFrame = encodeFrame(small);
  const combined = Buffer.concat([bigFrame, smallFrame.subarray(0, 2)]);

  const decoded: unknown[] = [];
  for (let off = 0; off < combined.length; off += 64 * 1024) {
    decoded.push(...decoder.push(combined.subarray(off, off + 64 * 1024)));
  }
  assert.equal(decoded.length, 1);
  assert.deepEqual(decoded[0], big);

  // Feed remaining bytes of small frame split across header boundary
  const decodedRest = decoder.push(smallFrame.subarray(2));
  assert.deepEqual(decodedRest, [small]);
});

test('NativeOutboundWriter pauses on backpressure and drains queued frames in order', async () => {
  class FakeStream extends EventEmitter {
    written: Buffer[] = [];
    pauseNext = true;
    write(buf: Buffer): boolean {
      this.written.push(buf);
      if (this.pauseNext) {
        this.pauseNext = false;
        return false;
      }
      return true;
    }
  }

  const fake = new FakeStream();
  const writer = new NativeOutboundWriter(fake as unknown as NodeJS.WritableStream);

  writer.write('1', makeResponse('1', { seq: 1 }));
  writer.write('2', makeResponse('2', { seq: 2 }));
  writer.write('3', makeResponse('3', { seq: 3 }));

  assert.equal(fake.written.length, 1, 'writer must wait for drain after write() returns false');
  const flushed = writer.flush();
  fake.emit('drain');
  await flushed;

  assert.equal(fake.written.length, 3);
  const decoder = new NativeFrameDecoder();
  const msgs = fake.written.flatMap((b) => decoder.push(b));
  assert.deepEqual(
    msgs.map((m) => (m as { id: string }).id),
    ['1', '2', '3'],
  );
  writer.close();
});

test('claude and codex route large (>16 KiB) prompts via stdinText instead of CLI args', () => {
  const bigPrompt = 'P'.repeat(STDIN_PROMPT_THRESHOLD_BYTES + 1024);

  const claudeCmd = buildClaudeArgs({
    runId: 'r1',
    sessionId: 's1',
    prompt: bigPrompt,
    cwd: '/ws',
    permissionMode: 'read-only',
  });
  assert.equal(claudeCmd.stdinText, bigPrompt);
  assert.equal(claudeCmd.args.includes(bigPrompt), false);

  const codexCmd = buildCodexArgs({
    runId: 'r2',
    sessionId: 's2',
    prompt: bigPrompt,
    cwd: '/ws',
    permissionMode: 'read-only',
  });
  assert.equal(codexCmd.stdinText, bigPrompt);
  assert.equal(codexCmd.args.at(-1), '-');
  assert.equal(codexCmd.args.includes(bigPrompt), false);
});
