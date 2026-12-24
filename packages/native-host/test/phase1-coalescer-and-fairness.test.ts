import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import {
  isResponseEnvelope,
  isStreamEventEnvelope,
  makeResponse,
  type HostOutboundMessage,
} from '@web-agent-link/protocol';
import { DeltaCoalescer } from '../src/coalescer.js';
import { NativeFrameDecoder, NativeOutboundWriter } from '../src/protocol.js';

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

test('DeltaCoalescer flushes first token in 0ms, coalesces burst tokens, and preserves structural event order', async () => {
  const sent: Array<{ id: string; msg: HostOutboundMessage }> = [];
  let clock = 100;

  const coalescer = new DeltaCoalescer({
    coalesceMs: 25,
    earlyFlushBytes: 16 * 1024,
    now: () => clock,
    send: (id, msg) => sent.push({ id, msg }),
  });

  // Token 1 on idle stream -> immediate 0ms leading-edge flush!
  coalescer.emit('h_1', { id: 'h_1', kind: 'event', event: { type: 'delta', text: 'First' } });
  assert.equal(sent.length, 1);
  assert.ok(isStreamEventEnvelope(sent[0]!.msg) && sent[0]!.msg.event.type === 'delta' && sent[0]!.msg.event.text === 'First');

  // Rapid burst of 100 tokens within window -> buffered into one combined event
  for (let i = 0; i < 100; i++) {
    clock += 0.1;
    coalescer.emit('h_1', { id: 'h_1', kind: 'event', event: { type: 'delta', text: 'x' } });
  }
  assert.equal(sent.length, 1, 'burst deltas must wait for trailing window');
  assert.equal(coalescer.pendingStreamCount, 1);

  // Structural event (tool_use) flushes buffered text synchronously BEFORE tool_use
  coalescer.emit('h_1', { id: 'h_1', kind: 'event', event: { type: 'tool_use', name: 'Read' } });
  assert.equal(sent.length, 3);
  assert.ok(isStreamEventEnvelope(sent[1]!.msg) && sent[1]!.msg.event.type === 'delta' && sent[1]!.msg.event.text === 'x'.repeat(100));
  assert.ok(isStreamEventEnvelope(sent[2]!.msg) && sent[2]!.msg.event.type === 'tool_use');

  // Switching delta -> thinking flushes delta first
  coalescer.emit('h_1', { id: 'h_1', kind: 'event', event: { type: 'delta', text: 'A' } });
  coalescer.emit('h_1', { id: 'h_1', kind: 'event', event: { type: 'thinking', text: 'T' } });
  assert.equal(sent.length, 4);
  assert.ok(isStreamEventEnvelope(sent[3]!.msg) && sent[3]!.msg.event.type === 'delta' && sent[3]!.msg.event.text === 'A');

  // Wait for trailing window timer to flush thinking
  await delay(45);
  assert.equal(sent.length, 5);
  assert.ok(isStreamEventEnvelope(sent[4]!.msg) && sent[4]!.msg.event.type === 'thinking' && sent[4]!.msg.event.text === 'T');

  // After idle period (>= coalesceMs), next token emits immediately in 0ms again
  clock += 50;
  coalescer.emit('h_1', { id: 'h_1', kind: 'event', event: { type: 'delta', text: 'IdleAgain' } });
  assert.equal(sent.length, 6);

  // Early-flush at 16 KiB threshold
  coalescer.emit('h_1', { id: 'h_1', kind: 'event', event: { type: 'delta', text: 'B'.repeat(17 * 1024) } });
  assert.equal(sent.length, 7);

  // Final ResponseEnvelope flushes trailing delta first and releases stream state
  coalescer.emit('h_1', { id: 'h_1', kind: 'event', event: { type: 'delta', text: 'Tail' } });
  coalescer.emit('h_1', makeResponse('h_1', { ok: true }));
  assert.equal(sent.length, 9);
  assert.ok(isStreamEventEnvelope(sent[7]!.msg) && sent[7]!.msg.event.type === 'delta' && sent[7]!.msg.event.text === 'Tail');
  assert.ok(isResponseEnvelope(sent[8]!.msg));
  assert.equal(coalescer.pendingStreamCount, 0);
  coalescer.clear();
});

test('NativeOutboundWriter Lane 0 control frames jump ahead of bulk Lane 1 chunks while preserving per-id order', async () => {
  class BackpressureStream extends EventEmitter {
    written: Buffer[] = [];
    pauseAll = true;
    write(buf: Buffer): boolean {
      this.written.push(buf);
      return !this.pauseAll;
    }
  }

  const fake = new BackpressureStream();
  const writer = new NativeOutboundWriter(fake as unknown as NodeJS.WritableStream, { quantumBytes: 1024 });

  // First write fills pipe (triggers backpressure), starting Stream A's 1.2 MiB multi-chunk payload
  writer.write('streamA', makeResponse('streamA', { payload: 'A'.repeat(1_200_000) }));
  // While Stream A's chunk 1 is still queued in Lane 1:
  // - Stream B emits a live delta (Lane 1 sibling stream)
  // - ping emits a Lane 0 control response
  // - Stream A emits done (MUST stay behind Stream A's own chunk 1!)
  writer.write('streamB', { id: 'streamB', kind: 'event', event: { type: 'delta', text: 'live-B' } });
  writer.write('ping1', makeResponse('ping1', { ok: true }));
  writer.write('streamA', { id: 'streamA', kind: 'event', event: { type: 'done', exitCode: 0, durationMs: 1, sessionId: 'sA' } });

  // Drain all queued frames
  fake.pauseAll = false;
  while (fake.listeners('drain').length > 0) {
    fake.emit('drain');
    await Promise.resolve();
  }
  await writer.flush();

  const decoder = new NativeFrameDecoder();
  const msgs = fake.written.flatMap((b) => decoder.push(b)) as Array<{ id: string; kind?: string; event?: { type: string } }>;

  const idxPing = msgs.findIndex((m) => m.id === 'ping1');
  const idxB = msgs.findIndex((m) => m.id === 'streamB');
  const idxAChunk2 = msgs.findIndex((m, i) => i > 0 && m.id === 'streamA' && m.kind === 'chunk');
  const idxADone = msgs.findIndex((m) => m.id === 'streamA' && m.event?.type === 'done');

  assert.equal(idxPing, 1, 'Lane 0 ping must preempt queued Lane 1 chunks and deltas');
  assert.ok(idxB < idxAChunk2, 'Stream B live delta must interleave ahead of Stream A second chunk');
  assert.ok(idxAChunk2 < idxADone, 'Stream A done must stay strictly after Stream A own pending chunk');
  writer.close();
});
