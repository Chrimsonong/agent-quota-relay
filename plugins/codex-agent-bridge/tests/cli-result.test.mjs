import test from 'node:test';
import assert from 'node:assert/strict';
import { parseBridgeResult } from '../src/cli-result.mjs';

function result(payload, overrides = {}) {
  return parseBridgeResult({
    stdout: `${JSON.stringify({ type: 'result', ...payload })}\n`,
    code: 0,
    timedOut: false,
    spawnError: false,
    ...overrides,
  });
}

test('successful bridge-result-v1 ignores informational error fields', () => {
  for (const error of ['', 'warning only', {}, { kind: 'info', message: 'warning only' }]) {
    const parsed = result({ ok: true, text: 'hello', error });
    assert.equal(parsed.ok, true);
    assert.equal(parsed.error, null);
    assert.equal(parsed.text, 'hello');
  }
});

test('unsuccessful bridge-result-v1 preserves useful string and object errors', () => {
  const stringError = result({ ok: false, text: '', error: 'quota exceeded' });
  assert.equal(stringError.ok, false);
  assert.match(stringError.error.message, /quota exceeded/);

  const objectError = result({ ok: false, text: '', error: { kind: 'quota', message: 'rate limit' } });
  assert.equal(objectError.error.kind, 'quota');
  assert.match(objectError.error.message, /rate limit/);

  const emptyError = result({ ok: false, text: '', error: {} }, { stderr: 'real failure' });
  assert.equal(emptyError.ok, false);
  assert.match(emptyError.error.message, /real failure/);
});

test('process failures override a successful payload', () => {
  const nonzero = result({ ok: true, text: 'done', error: null }, { code: 3, stderr: 'exit failed' });
  assert.equal(nonzero.ok, false);
  assert.match(nonzero.error.message, /exit failed/);
  const timeout = result({ ok: true, text: 'done', error: null }, { timedOut: true });
  assert.equal(timeout.error.kind, 'timeout');
});
