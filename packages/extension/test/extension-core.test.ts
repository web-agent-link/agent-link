import test from 'node:test';
import assert from 'node:assert/strict';
import { ChunkReassembler } from '../src/core/chunk-reassembler.js';
import {
  checkOriginDecision,
  isAllowedWebOrigin,
  normalizeOrigin,
} from '../src/core/consent.js';

test('ChunkReassembler reassembles out-of-order multi-chunk messages cleanly', () => {
  const reassembler = new ChunkReassembler();
  const original = { id: 'big-1', ok: true, data: { payload: 'x'.repeat(2000) } };
  const raw = JSON.stringify(original);
  const c0 = raw.slice(0, 700);
  const c1 = raw.slice(700, 1400);
  const c2 = raw.slice(1400);

  assert.equal(
    reassembler.push({ id: 'big-1', kind: 'chunk', seq: 2, total: 3, chunk: c2, isFinal: true }),
    null,
  );
  assert.equal(
    reassembler.push({ id: 'big-1', kind: 'chunk', seq: 0, total: 3, chunk: c0, isFinal: false }),
    null,
  );
  const out = reassembler.push({
    id: 'big-1',
    kind: 'chunk',
    seq: 1,
    total: 3,
    chunk: c1,
    isFinal: false,
  });
  assert.deepEqual(out, original);
  assert.equal(reassembler.pendingCount, 0);
});

test('ChunkReassembler rejects oversized payloads and sweeps stale buffers', () => {
  const reassembler = new ChunkReassembler(100, 500);
  assert.throws(
    () =>
      reassembler.push({
        id: 'too-big',
        kind: 'chunk',
        seq: 0,
        total: 2,
        chunk: 'a'.repeat(120),
        isFinal: false,
      }),
    /exceeds max size/,
  );

  reassembler.push(
    { id: 'stale', kind: 'chunk', seq: 0, total: 2, chunk: 'abc', isFinal: false },
    1000,
  );
  assert.equal(reassembler.pendingCount, 1);
  reassembler.sweep(2000);
  assert.equal(reassembler.pendingCount, 0);
});

test('origin consent checks enforce https/loopback and per-origin approval', () => {
  assert.equal(isAllowedWebOrigin('https://quant.example.com'), true);
  assert.equal(isAllowedWebOrigin('http://127.0.0.1:3000'), true);
  assert.equal(isAllowedWebOrigin('http://localhost:3000'), true);
  assert.equal(isAllowedWebOrigin('http://evil.example.com'), false);
  assert.equal(isAllowedWebOrigin('file:///etc/passwd'), false);
  assert.equal(normalizeOrigin('https://app.example.com/some/path?x=1'), 'https://app.example.com');

  const map = {
    'https://approved.example.com': {
      origin: 'https://approved.example.com',
      approved: true,
      updatedAt: 1,
    },
    'https://denied.example.com': {
      origin: 'https://denied.example.com',
      approved: false,
      updatedAt: 2,
    },
  };

  assert.equal(checkOriginDecision(map, 'https://approved.example.com/page'), 'approved');
  assert.equal(checkOriginDecision(map, 'https://denied.example.com'), 'denied');
  assert.equal(checkOriginDecision(map, 'https://new.example.com'), 'unknown');
  assert.equal(checkOriginDecision(map, 'http://evil.example.com'), 'denied');
});
