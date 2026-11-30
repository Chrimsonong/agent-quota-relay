import { parseJsonLoose } from './util.mjs';

function object(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function isObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function textOf(value) {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  try { return JSON.stringify(value); } catch { return String(value); }
}

export function parseBridgeResult({ stdout = '', stderr = '', code = null, timedOut = false, spawnError = false } = {}) {
  const objects = parseJsonLoose(stdout);
  const result = objects.findLast((item) => item?.type === 'result' || typeof item?.ok === 'boolean');
  if (!result) {
    return {
      ok: false,
      text: '',
      error: { kind: spawnError ? 'env' : timedOut ? 'timeout' : 'task', message: textOf(stderr || stdout).slice(-4000) || 'CLI did not return a bridge-result-v1 result.' },
    };
  }
  const payload = object(result);
  const processOk = !spawnError && !timedOut && code === 0;
  const ok = processOk && payload.ok === true;
  let error = null;
  if (!ok) {
    if (spawnError) {
      error = { kind: 'env', message: textOf(stderr).slice(-4000) || 'CLI failed to start.' };
    } else if (timedOut) {
      error = { kind: 'timeout', message: 'CLI exceeded its timeout.' };
    } else if (payload.ok !== true) {
      const raw = payload.error;
      const detail = isObject(raw) ? raw : null;
      const kind = typeof detail?.kind === 'string' ? detail.kind : 'task';
      const message = typeof raw === 'string' ? raw.trim() : typeof detail?.message === 'string' ? detail.message.trim() : '';
      error = {
        kind: ['auth', 'quota', 'timeout', 'env', 'task', 'transient', 'verify', 'policy'].includes(kind) ? kind : 'task',
        message: message || textOf(stderr || stdout).slice(-4000) || 'CLI reported an unsuccessful result.',
      };
    } else {
      error = { kind: 'task', message: textOf(stderr || stdout).slice(-4000) || `CLI exited with code ${code ?? 'unknown'}.` };
    }
  }
  return {
    ok,
    text: typeof payload.text === 'string' ? payload.text : '',
    sessionId: typeof payload.sessionId === 'string' ? payload.sessionId : null,
    cost: object(payload.cost),
    usage: object(payload.usage),
    meta: { ...object(payload.meta), transport: 'cli', profile: 'bridge-result-v1' },
    error,
  };
}
