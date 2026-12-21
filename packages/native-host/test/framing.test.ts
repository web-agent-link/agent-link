import test from 'node:test';
import assert from 'node:assert/strict';
import { CHUNK_THRESHOLD_BYTES, isChunkEnvelope, makeResponse } from '@web-agent-link/protocol';
import { encodeFrame, splitOutboundMessage, NativeFrameDecoder } from '../src/protocol.js';

test('encodeFrame and NativeFrameDecoder handle partial and coalesced chunks', () => {
  const m1 = makeResponse('r1', { hello: 'world' });
  const m2 = makeResponse('r2', { count: 42 });
  const combined = Buffer.concat([encodeFrame(m1), encodeFrame(m2)]);

  const decoder = new NativeFrameDecoder();
  // Feed byte-by-byte / irregular slices to simulate pipe fragmentation
  const decoded: unknown[] = [];
  for (let i = 0; i < combined.length; i += 3) {
    decoded.push(...decoder.push(combined.subarray(i, i + 3)));
  }
  assert.deepEqual(decoded, [m1, m2]);
});

test('NativeFrameDecoder rejects frames exceeding max size', () => {
  const decoder = new NativeFrameDecoder(128);
  const header = Buffer.allocUnsafe(4);
  header.writeUInt32LE(256, 0);
  assert.throws(() => decoder.push(header), /exceeds max/);
});

test('splitOutboundMessage keeps small payloads intact and chunks >1MB payloads safely', () => {
  const small = makeResponse('s1', { text: 'short' });
  const smallFrames = splitOutboundMessage('s1', small);
  assert.equal(smallFrames.length, 1);
  assert.deepEqual(smallFrames[0], small);

  const hugeText = 'A'.repeat(2_200_000);
  const huge = makeResponse('h1', { text: hugeText });
  const frames = splitOutboundMessage('h1', huge);
  assert.ok(frames.length >= 3);

  let reassembled = '';
  for (let i = 0; i < frames.length; i++) {
    const f = frames[i]!;
    assert.equal(isChunkEnvelope(f), true);
    if (isChunkEnvelope(f)) {
      assert.equal(f.seq, i);
      assert.equal(f.total, frames.length);
      assert.equal(f.isFinal, i === frames.length - 1);
      assert.ok(Buffer.byteLength(JSON.stringify(f), 'utf8') < 1024 * 1024);
      assert.ok(Buffer.byteLength(JSON.stringify(f), 'utf8') <= CHUNK_THRESHOLD_BYTES + 256);
      reassembled += f.chunk;
    }
  }
  assert.deepEqual(JSON.parse(reassembled), huge);
});
