import test from 'node:test';
import assert from 'node:assert/strict';

import { BridgeError, createApiClient, toWireError } from '../src/main/api-client.mjs';

const ORIGIN = 'http://127.0.0.1:43123';
const TOKEN = 'token-do-not-leak-7c1f';

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => payload,
  };
}

function makeClient(fetchImpl, timeoutMs = 8000) {
  return createApiClient({
    getSession: async () => ({ origin: ORIGIN, token: TOKEN }),
    timeoutMs,
    fetchImpl,
  });
}

function captureFetch(status = 200, payload = {}) {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return jsonResponse(status, payload);
  };
  return { calls, client: makeClient(fetchImpl) };
}

function abortError() {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

test('GET sends the bearer token and no Origin header', async () => {
  const { calls, client } = captureFetch(200, { hosts: [] });

  const data = await client('GET', '/api/hosts');

  assert.deepEqual(data, { hosts: [] });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${ORIGIN}/api/hosts`);
  assert.equal(calls[0].options.method, 'GET');
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal('Origin' in calls[0].options.headers, false);
  assert.equal('Content-Type' in calls[0].options.headers, false);
  assert.equal(calls[0].options.body, undefined);
});

test('POST sends Origin, JSON content type and a JSON body', async () => {
  const { calls, client } = captureFetch(200, { ok: true, latencyMs: 12 });

  await client('POST', '/api/hosts/host-1/probe', { adapter: 'opencode' });

  assert.equal(calls[0].options.method, 'POST');
  assert.equal(calls[0].options.headers.Authorization, `Bearer ${TOKEN}`);
  assert.equal(calls[0].options.headers.Origin, ORIGIN);
  assert.equal(calls[0].options.headers['Content-Type'], 'application/json');
  assert.equal(calls[0].options.body, JSON.stringify({ adapter: 'opencode' }));
});

test('PUT is treated as a write request', async () => {
  const { calls, client } = captureFetch(200, { ok: true });

  await client('PUT', '/api/hosts/host-1/settings', { routing: { read: [] } });

  assert.equal(calls[0].options.method, 'PUT');
  assert.equal(calls[0].options.headers.Origin, ORIGIN);
  assert.equal(calls[0].options.headers['Content-Type'], 'application/json');
  assert.equal(calls[0].options.body, JSON.stringify({ routing: { read: [] } }));
});

test('maps HTTP status codes to IPC error codes', async () => {
  const cases = [
    [401, 'SESSION_LOST', true],
    [403, 'ORIGIN_REJECTED', false],
    [404, 'NOT_FOUND', false],
    [409, 'CONFLICT', true],
  ];

  for (const [status, code, retryable] of cases) {
    const client = makeClient(async () => jsonResponse(status, { error: `server says ${code}` }));

    await assert.rejects(client('GET', '/api/hosts'), (error) => {
      assert.ok(error instanceof BridgeError);
      assert.equal(error.name, 'BridgeError');
      assert.equal(error.code, code);
      assert.equal(error.message, `server says ${code}`);
      assert.equal(error.retryable, retryable);
      return true;
    });
  }
});

test('uses the documented fallback message when the server sends no error text', async () => {
  const client = makeClient(async () => jsonResponse(401, {}));

  await assert.rejects(client('GET', '/api/hosts'), (error) => {
    assert.equal(error.code, 'SESSION_LOST');
    assert.equal(error.message, '本机控制台会话已失效，正在重连。');
    return true;
  });
});

test('reports live probe contention separately from a settings conflict', async () => {
  const message = '当前主控已有委派或试跑在运行。';
  const client = makeClient(async () => jsonResponse(409, { error: 'probe-busy', message }));
  await assert.rejects(client('POST', '/api/hosts/host-1/probe', { adapter: 'qoder' }), {
    code: 'PROBE_BUSY', message, retryable: false,
  });
});

test('maps a network failure to OFFLINE', async () => {
  const client = makeClient(async () => {
    throw new TypeError('fetch failed');
  });

  await assert.rejects(client('GET', '/api/hosts'), (error) => {
    assert.ok(error instanceof BridgeError);
    assert.equal(error.code, 'OFFLINE');
    assert.equal(error.message, '无法连接本机控制台服务。');
    assert.equal(error.retryable, true);
    return true;
  });
});

test('maps AbortError to TIMEOUT', async () => {
  const client = makeClient(async () => {
    throw abortError();
  });

  await assert.rejects(client('GET', '/api/hosts'), (error) => {
    assert.equal(error.code, 'TIMEOUT');
    assert.equal(error.message, '本机服务响应超时。');
    assert.equal(error.retryable, true);
    return true;
  });
});

test('aborts an unresponsive request and reports TIMEOUT', async () => {
  const client = makeClient(
    (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(abortError()));
      }),
    5,
  );

  await assert.rejects(client('GET', '/api/hosts'), (error) => {
    assert.equal(error.code, 'TIMEOUT');
    return true;
  });
});

test('a per-call timeout overrides the client default', async () => {
  const client = makeClient(
    (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(abortError()));
      }),
    60_000,
  );

  const started = Date.now();
  await assert.rejects(client('POST', '/api/hosts/host-1/probe', {}, { timeoutMs: 10 }), (error) => {
    assert.equal(error.code, 'TIMEOUT');
    return true;
  });
  assert.ok(Date.now() - started < 5_000, 'the per-call timeout should win over the 60s default');
});

test('error objects never include the session token', async () => {
  const client = makeClient(async () => jsonResponse(403, { error: '请求来源校验失败。' }));

  await assert.rejects(client('POST', '/api/hosts/host-1/probe', { adapter: 'opencode' }), (error) => {
    assert.ok(!JSON.stringify(error).includes(TOKEN), 'JSON form leaked the token');
    assert.ok(!error.message.includes(TOKEN), 'message leaked the token');
    assert.ok(!String(error.stack).includes(TOKEN), 'stack leaked the token');
    assert.ok(!JSON.stringify(toWireError(error)).includes(TOKEN), 'wire form leaked the token');
    return true;
  });
});

test('toWireError passes BridgeError through and hides everything else', () => {
  const bridge = new BridgeError('NOT_FOUND', '未找到对应的记录。');
  assert.deepEqual(toWireError(bridge), {
    code: 'NOT_FOUND',
    message: '未找到对应的记录。',
    retryable: false,
  });

  const generic = toWireError(new Error(`boom ${TOKEN}`));
  assert.deepEqual(generic, { code: 'OPERATION_FAILED', message: '操作失败，请稍后重试。', retryable: false });
  assert.ok(!JSON.stringify(generic).includes(TOKEN));
});
