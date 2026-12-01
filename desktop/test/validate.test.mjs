import test from 'node:test';
import assert from 'node:assert/strict';

import { BridgeError } from '../src/main/api-client.mjs';
import {
  ACTIONS,
  MAX_BODY,
  PLATFORMS,
  createRequestHandler,
  validateAction,
  validateAdapterId,
  validateHostId,
  validatePayload,
  validatePlatform,
  validateRunId,
} from '../src/main/validate.mjs';

function throwsInvalid(fn, message) {
  assert.throws(fn, (error) => {
    assert.ok(error instanceof BridgeError, 'expected a BridgeError');
    assert.equal(error.name, 'BridgeError');
    assert.equal(error.code, 'INVALID');
    assert.equal(error.retryable, false);
    if (message !== undefined) assert.equal(error.message, message);
    return true;
  });
}

test('unknown channels are rejected without reaching a handler', async () => {
  let called = false;
  const handle = createRequestHandler({
    hosts: async () => {
      called = true;
      return { hosts: [] };
    },
  });

  for (const channel of ['settings', 'unknown', 'toString', '__proto__', '']) {
    const envelope = await handle(channel, {});
    assert.deepEqual(envelope, {
      ok: false,
      error: { code: 'INVALID', message: '未知的通道。', retryable: false },
    });
  }
  assert.equal(called, false);
});

test('known channels return the success envelope', async () => {
  const handle = createRequestHandler({
    hosts: async () => ({ hosts: [{ id: 'host-1' }] }),
    echo: async (input) => input,
  });

  assert.deepEqual(await handle('hosts', undefined), { ok: true, data: { hosts: [{ id: 'host-1' }] } });
  assert.deepEqual(await handle('hosts', null), { ok: true, data: { hosts: [{ id: 'host-1' }] } });
  assert.deepEqual(await handle('echo', { a: 1 }), { ok: true, data: { a: 1 } });
  assert.deepEqual(await handle('echo', undefined), { ok: true, data: {} });
});

test('handler failures are converted to the error envelope', async () => {
  const handle = createRequestHandler({
    offline: async () => {
      throw new BridgeError('OFFLINE', '无法连接本机控制台服务。');
    },
    crash: async () => {
      throw new Error('boom');
    },
  });

  assert.deepEqual(await handle('offline', {}), {
    ok: false,
    error: { code: 'OFFLINE', message: '无法连接本机控制台服务。', retryable: true },
  });
  assert.deepEqual(await handle('crash', {}), {
    ok: false,
    error: { code: 'OPERATION_FAILED', message: '操作失败，请稍后重试。', retryable: false },
  });
});

test('host ids must be well formed and present in the latest host list', () => {
  const hosts = new Map([
    ['host-1', {}],
    ['A'.repeat(64), {}],
  ]);

  assert.equal(validateHostId('host-1', hosts), 'host-1');
  assert.equal(validateHostId('A'.repeat(64), hosts), 'A'.repeat(64));
  assert.equal(validateHostId('host-1', new Set(['host-1'])), 'host-1');

  for (const value of [undefined, null, 42, '', '-bad', '.bad', '_bad', 'has space', 'a/b', 'a'.repeat(65)]) {
    throwsInvalid(() => validateHostId(value, hosts), '宿主标识不合法。');
  }

  throwsInvalid(() => validateHostId('missing', hosts), '未知的宿主，请先刷新。');
});

test('adapter ids follow the documented pattern', () => {
  for (const value of ['a', '0', 'opencode', 'a.b_c-d', 'a'.repeat(64)]) {
    assert.equal(validateAdapterId(value), value);
  }

  for (const value of [undefined, null, 7, '', '-a', '.a', '_a', 'A', 'a b', 'a/b', 'a'.repeat(65)]) {
    throwsInvalid(() => validateAdapterId(value), 'Agent 标识不合法。');
  }
});

test('run ids follow the documented pattern and length', () => {
  for (const value of ['ab', 'a-b_c', 'a'.repeat(120)]) {
    assert.equal(validateRunId(value), value);
  }

  for (const value of [undefined, null, 7, '', 'a', 'A', 'A'.repeat(2), '-a', 'a b', 'a/b', 'a'.repeat(121)]) {
    throwsInvalid(() => validateRunId(value), '运行记录标识不合法。');
  }
});

test('platforms and actions are restricted to the known sets', () => {
  assert.deepEqual([...PLATFORMS].sort(), ['qoder', 'trae', 'workbuddy']);
  assert.deepEqual([...ACTIONS].sort(), ['clear', 'confirm', 'open']);

  for (const value of PLATFORMS) assert.equal(validatePlatform(value), value);
  for (const value of ACTIONS) assert.equal(validateAction(value), value);

  for (const value of ['opencode', 'codebuddy', 'copilot', 'unknown', 'Trae', '', undefined, null]) {
    throwsInvalid(() => validatePlatform(value), '未知的领取平台。');
  }
  for (const value of ['delete', 'CONFIRM', 'hide', '', undefined, null]) {
    throwsInvalid(() => validateAction(value), '未知的领取操作。');
  }
});

test('payloads default to an empty object and reject non-objects', () => {
  assert.deepEqual(validatePayload(undefined), {});
  assert.deepEqual(validatePayload(null), {});

  const payload = { hostId: 'host-1' };
  assert.equal(validatePayload(payload), payload);

  for (const value of [[], 'text', 42, true]) {
    throwsInvalid(() => validatePayload(value), '参数格式不正确。');
  }
});

test('payloads at the 96KB boundary are accepted and larger ones rejected', () => {
  const base = JSON.stringify({ blob: '' }).length;
  const exact = { blob: 'x'.repeat(MAX_BODY - base) };
  assert.equal(JSON.stringify(exact).length, MAX_BODY);
  assert.equal(validatePayload(exact), exact);

  const over = { blob: 'x'.repeat(MAX_BODY - base + 1) };
  assert.equal(JSON.stringify(over).length, MAX_BODY + 1);
  throwsInvalid(() => validatePayload(over), '请求体过大。');
});

test('an oversized payload is reported through the envelope', async () => {
  const handle = createRequestHandler({ echo: async (input) => input });
  const over = { blob: 'x'.repeat(MAX_BODY) };

  assert.deepEqual(await handle('echo', over), {
    ok: false,
    error: { code: 'INVALID', message: '请求体过大。', retryable: false },
  });
});
