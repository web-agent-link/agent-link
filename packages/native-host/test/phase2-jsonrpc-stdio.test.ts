import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import {
  JSONRPC_BUSY_CODE,
  JSONRPC_METHOD_NOT_FOUND,
  JsonRpcError,
  JsonRpcStdioClient,
  isJsonRpcBusyError,
} from '../src/runtime/jsonrpc-stdio.js';

const MOCK_SERVER_SCRIPT = `
  const omitHeader = process.argv.includes('--headerless');
  let busyRemaining = 2;
  let buf = '';
  const send = (obj) => {
    const out = omitHeader ? obj : { jsonrpc: '2.0', ...obj };
    process.stdout.write(JSON.stringify(out) + '\\n');
  };
  process.stdin.on('data', (chunk) => {
    buf += chunk.toString('utf8');
    let idx;
    while ((idx = buf.indexOf('\\n')) !== -1) {
      const raw = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      if (!raw.trim()) continue;
      const msg = JSON.parse(raw);
      if (msg.method === 'echo') {
        send({ id: msg.id, result: { params: msg.params, sawHeader: 'jsonrpc' in msg } });
      } else if (msg.method === 'trigger_notification') {
        send({ method: 'session/update', params: { text: 'hi' } });
        send({ id: msg.id, result: { ok: true } });
      } else if (msg.method === 'trigger_server_req') {
        send({ id: 'srv_1', method: msg.params.target, params: { tool: 'Bash' } });
        pendingId = msg.id;
      } else if (msg.method === 'flaky_busy') {
        if (busyRemaining > 0) {
          busyRemaining -= 1;
          send({ id: msg.id, error: { code: -32001, message: 'Server busy' } });
        } else {
          send({ id: msg.id, result: { recovered: true } });
        }
      } else if (msg.method === 'never_reply') {
        // intentionally silent for timeout test
      } else if (msg.method === 'crash_now') {
        process.exit(42);
      } else if (msg.id === 'srv_1') {
        send({ id: pendingId, result: { reply: msg.result ?? null, error: msg.error ?? null } });
      } else if (msg.method === 'ping_notify') {
        process.stdout.write('non-json banner\\n');
      }
    }
  });
  let pendingId = null;
  process.stdin.on('end', () => process.exit(0));
`;

test('JsonRpcStdioClient handles JSON-RPC 2.0 calls, notifications, bidirectional requests, and non-JSON lines', async () => {
  const nonJson: string[] = [];
  const notifs: Array<{ method: string; params: unknown }> = [];

  const client = JsonRpcStdioClient.spawn(
    { executable: process.execPath, args: ['-e', MOCK_SERVER_SCRIPT], cwd: os.tmpdir() },
    { onNonJsonLine: (line) => nonJson.push(line) },
  );

  try {
    client.onNotification((method, params) => notifs.push({ method, params }));

    // Outbound includes "jsonrpc": "2.0"
    const echo = await client.call<{ params: { a: number }; sawHeader: boolean }>('echo', { a: 1 });
    assert.deepEqual(echo, { params: { a: 1 }, sawHeader: true });

    // Notification
    await client.call('trigger_notification');
    assert.deepEqual(notifs, [{ method: 'session/update', params: { text: 'hi' } }]);

    // Non-JSON line forwarded via notify
    await client.notify('ping_notify');
    await new Promise((r) => setTimeout(r, 30));
    assert.deepEqual(nonJson, ['non-json banner']);

    // Unregistered server request gets -32601 Method not found automatically
    const unhandled = await client.call<{ error: { code: number } }>('trigger_server_req', { target: 'unknown/op' });
    assert.equal(unhandled.error.code, JSONRPC_METHOD_NOT_FOUND);

    // Registered server request handler resolves cleanly
    const unsub = client.onRequest(async (method, params) => ({
      handled: method,
      params,
      decision: 'allow',
    }));
    const handled = await client.call<{ reply: { handled: string; decision: string } }>('trigger_server_req', {
      target: 'session/request_permission',
    });
    assert.equal(handled.reply.handled, 'session/request_permission');
    assert.equal(handled.reply.decision, 'allow');
    unsub();

    // Per-call timeout rejects cleanly
    await assert.rejects(
      () => client.call('never_reply', {}, { timeoutMs: 40 }),
      (err: unknown) => err instanceof JsonRpcError && err.code === -32004,
    );
  } finally {
    await client.close(500);
  }
});

test('JsonRpcStdioClient supports headerless codex app-server frames, -32001 busy backoff, and exit rejection', async () => {
  const client = JsonRpcStdioClient.spawn(
    { executable: process.execPath, args: ['-e', MOCK_SERVER_SCRIPT, '--', '--headerless'], cwd: os.tmpdir() },
    { omitJsonRpcHeader: true },
  );

  try {
    const echo = await client.call<{ sawHeader: boolean }>('echo', { hi: true });
    assert.equal(echo.sawHeader, false, 'headerless mode must omit jsonrpc field');

    assert.equal(isJsonRpcBusyError(new JsonRpcError(JSONRPC_BUSY_CODE, 'busy')), true);
    const recovered = await client.callWithBusyBackoff<{ recovered: boolean }>('flaky_busy', undefined, {
      delaysMs: [5, 5, 5],
    });
    assert.equal(recovered.recovered, true);

    // Pending promise rejects deterministically when child crashes
    await assert.rejects(
      () => client.call('crash_now'),
      (err: unknown) => err instanceof JsonRpcError && err.code === -32000,
    );
    assert.equal(client.pendingCount, 0);
  } finally {
    await client.close(500);
  }
});
