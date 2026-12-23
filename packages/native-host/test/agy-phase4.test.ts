import test from 'node:test';
import assert from 'node:assert/strict';
import type { AgentStreamEvent } from '@web-agent-link/protocol';
import { buildAgyArgs, createAgyStreamParser } from '../src/runtime/agy.js';
import { createBuiltinAdapters } from '../src/runtime/adapters.js';

test('agy builtin adapter is registered and builds headless args', () => {
  const agy = createBuiltinAdapters().find((a) => a.id === 'agy');
  assert.ok(agy);

  assert.deepEqual(
    buildAgyArgs({
      runId: 'r1',
      sessionId: 's1',
      prompt: 'List routes',
      cwd: '/ws',
      permissionMode: 'read-only',
      agy: { outputFormat: 'json' },
    }).args,
    ['-p', 'List routes', '--output-format', 'json'],
  );
});

test('createAgyStreamParser handles JSON output, errors, and plain-text fallback', () => {
  const events: AgentStreamEvent[] = [];
  const parser = createAgyStreamParser((e) => events.push(e));
  parser.pushStdoutLine(JSON.stringify({ response: 'hello json' }));
  parser.pushStdoutLine(JSON.stringify({ error: 'auth required' }));
  parser.pushStdoutLine('plain line');
  parser.pushStderrLine('warn');

  assert.ok(events.some((e) => e.type === 'delta' && e.text === 'hello json'));
  assert.ok(events.some((e) => e.type === 'error' && e.message === 'auth required'));
  assert.ok(events.some((e) => e.type === 'delta' && e.text === 'plain line\n'));
  assert.ok(events.some((e) => e.type === 'stderr' && e.text === 'warn\n'));
});
