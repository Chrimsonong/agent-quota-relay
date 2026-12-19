import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  classifyError,
  buildInvocation,
  parseInvocationOutput,
  readCopilotLogQuotaHint,
} from '../src/adapters.mjs';
import { parseJsonLoose, truncate, cleanChildEnv, isCredentialEnvKey } from '../src/util.mjs';
import { parseResetAt } from '../src/state.mjs';
import { quotaFromState } from '../src/probe.mjs';
import { DEFAULT_CONFIG, deepMerge, normalizeOrder, orderForMode, resolveAdapterBin } from '../src/config.mjs';
import { compareEvidence } from '../src/runner.mjs';

const HOUR_MS = 60 * 60 * 1000;

function isoAgo(ms) {
  return new Date(Date.now() - ms).toISOString();
}

function withFakeCopilotHome(run) {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-copilot-home-'));
  const stateDir = path.join(fakeHome, '.copilot', 'session-state', 's1');
  fs.mkdirSync(stateDir, { recursive: true });
  const previous = { USERPROFILE: process.env.USERPROFILE, HOME: process.env.HOME };
  process.env.USERPROFILE = fakeHome;
  process.env.HOME = fakeHome;
  try {
    return run(path.join(stateDir, 'events.jsonl'));
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
}

function fakeAdapterConfig(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-adapter-bins-'));
  const adapters = {};
  for (const [id, cfg] of Object.entries(DEFAULT_CONFIG.adapters)) {
    const bin = path.join(dir, `${id}.exe`);
    fs.writeFileSync(bin, '');
    adapters[id] = { ...cfg, bin };
  }
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return { ...DEFAULT_CONFIG, adapters };
}

function writeEvents(file, entries) {
  fs.writeFileSync(file, entries.map((entry) => JSON.stringify(entry)).join('\n'));
}

test('parseJsonLoose parses plain JSON, JSONL and noisy output', () => {
  assert.equal(parseJsonLoose('{"a":1}')[0].a, 1);

  const lines = parseJsonLoose('log line\n{"type":"result","result":"ok"}\nmore noise');
  assert.ok(lines.some((entry) => entry.type === 'result'));

  const array = parseJsonLoose('[{"type":"item.completed"},{"type":"turn.completed"}]');
  assert.ok(array.some((entry) => entry.type === 'turn.completed'));

  const embedded = parseJsonLoose('prefix {"type":"result","result":"hi"} suffix');
  assert.ok(embedded.some((entry) => entry.result === 'hi'));
});

test('classifyError separates quota, auth, env and timeout', () => {
  assert.equal(classifyError({ text: '429 Too Many Requests' }).kind, 'quota');
  assert.equal(classifyError({ text: '402 payment required' }).kind, 'quota');
  assert.equal(classifyError({ text: 'not logged in' }).kind, 'auth');
  assert.equal(classifyError({ text: '401 Unauthorized' }).kind, 'auth');
  assert.equal(classifyError({ text: "spawn x ENOENT" }).kind, 'env');
  assert.equal(classifyError({ timedOut: true }).kind, 'timeout');
  assert.equal(classifyError({ code: 1, stderr: 'test failed' }).kind, 'task');
});

test('parseResetAt reads ISO and Chinese reset messages', () => {
  const iso = parseResetAt('quota exhausted, resets at 2026-12-01T00:00:00Z');
  assert.equal(iso, '2026-12-01T00:00:00.000Z');

  // A timestamp without a zone is a wall-clock time in local time (Asia/Shanghai).
  const cn = parseResetAt('额度已用完，将在 2026/12/01 08:30 重置');
  assert.equal(cn, new Date('2026-12-01T08:30:00').toISOString());

  assert.equal(parseResetAt('no date here'), null);
});

test('Copilot credential lookup failure is auth even when JSONL contains quota-like numbers', async () => {
  const parsed = await parseInvocationOutput('copilot', {
    code: 1,
    stdout: [
      JSON.stringify({ type: 'session.start', data: { sessionId: 'fixture-429' } }),
      JSON.stringify({ type: 'result', data: { exitCode: 1 } }),
    ].join('\n'),
    stderr: 'Error: Failed to load models\nGitHub credential authority error: GitHub CLI could not provide a token for the selected account',
  });
  assert.equal(parsed.error.kind, 'auth');
  assert.equal(parsed.error.resetAt, undefined);
});

test('Copilot model replies only count as success if the CLI exits successfully before its deadline', async () => {
  const stdout = JSON.stringify({ type: 'result', exitCode: 0 });
  const failed = await parseInvocationOutput('copilot', { code: 1, stdout, stderr: '' });
  assert.equal(failed.ok, false);
  const nested = await parseInvocationOutput('copilot', {
    code: 0, stdout: JSON.stringify({ type: 'result', data: { exitCode: 1 } }), stderr: '',
  });
  assert.equal(nested.ok, false);
  const timedOut = await parseInvocationOutput('copilot', { code: null, timedOut: true, stdout, stderr: '' });
  assert.equal(timedOut.error.kind, 'timeout');
});

test('normalizeOrder dedupes and appends every known adapter', () => {
  assert.deepEqual(normalizeOrder(['trae', 'trae', 'nope']), ['trae', 'opencode', 'qoder', 'codebuddy', 'copilot']);
  assert.deepEqual(normalizeOrder([]), ['opencode', 'qoder', 'codebuddy', 'copilot', 'trae']);
});

test('deepMerge replaces arrays and keeps unrelated nested values', () => {
  const merged = deepMerge(
    { order: ['a'], policy: { timeoutSec: 900, noPush: true } },
    { policy: { timeoutSec: 10 } },
  );
  assert.equal(merged.policy.timeoutSec, 10);
  assert.equal(merged.policy.noPush, true);
  assert.deepEqual(merged.order, ['a']);
  assert.deepEqual(deepMerge({ list: [1, 2] }, { list: [3] }).list, [3]);
  const polluted = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"prototype":{"polluted":true}}}');
  const safeMerged = deepMerge({ safe: true }, polluted);
  assert.equal({}.polluted, undefined);
  assert.equal(Object.prototype.hasOwnProperty.call(safeMerged, '__proto__'), false);
  assert.equal(Object.prototype.hasOwnProperty.call(safeMerged, 'constructor'), false);
});

test('orderForMode honours read/write routing and explicit order', () => {
  const config = {
    order: ['opencode', 'qoder', 'codebuddy', 'copilot', 'trae'],
    routing: { write: ['trae'], read: ['codebuddy'] },
  };
  assert.deepEqual(orderForMode(config, 'write'), ['trae', 'opencode', 'qoder', 'codebuddy', 'copilot']);
  assert.deepEqual(orderForMode(config, 'read'), ['codebuddy', 'opencode', 'qoder', 'copilot', 'trae']);
  assert.deepEqual(orderForMode(config, 'write', ['copilot']), ['copilot', 'opencode', 'qoder', 'codebuddy', 'trae']);
});

test('adapter resolution never returns a shell wrapper', () => {
  for (const id of ['opencode', 'qoder', 'codebuddy', 'copilot', 'trae']) {
    const resolved = resolveAdapterBin(id, DEFAULT_CONFIG);
    if (!resolved.available) continue; // CLI may be absent on another machine
    assert.ok(resolved.command, `${id} should resolve to a spawnable command`);
    assert.ok(!/\.(cmd|bat)$/i.test(resolved.entry), `${id} must not resolve to a .cmd shim`);
    if (/codebuddy|copilot/.test(resolved.entry)) {
      assert.equal(resolved.kind, 'node-js', `${id} should run through node`);
      assert.equal(resolved.command, process.execPath);
    }
  }
});

test('opencode write mode runs the executor agent with --auto', (t) => {
  const config = fakeAdapterConfig(t);
  const invocation = buildInvocation('opencode', {
    config,
    mode: 'write',
    model: 'opencodego/glm-5.3#high',
    cwd: process.cwd(),
    prompt: 'PROMPT_SENTINEL',
  });
  assert.ok(invocation.args, invocation.error?.message);
  assert.deepEqual(invocation.args.slice(0, 6), ['run', '--agent', 'executor', '--format', 'json', '--archived']);
  assert.ok(invocation.args.includes('--auto'));
  assert.equal(invocation.args.at(-1), 'PROMPT_SENTINEL');
  const modelIndex = invocation.args.indexOf('--model');
  assert.ok(modelIndex > 0, 'model flag should be present');
  assert.ok(modelIndex < invocation.args.length - 1, 'model value must precede the prompt');
});

test('opencode read mode omits --auto', (t) => {
  const config = fakeAdapterConfig(t);
  const invocation = buildInvocation('opencode', {
    config,
    mode: 'read',
    model: 'opencodego/glm-5.3#high',
    cwd: process.cwd(),
    prompt: 'review',
  });
  assert.ok(invocation.args, invocation.error?.message);
  assert.ok(!invocation.args.includes('--auto'));
  assert.equal(invocation.args.at(-1), 'review');
});

test('opencode parser joins text and reads step-finish usage', async () => {
  const result = await parseInvocationOutput('opencode', {
    model: 'opencodego/glm-5.3#high',
    mode: 'write',
    code: 0,
    timedOut: false,
    durationMs: 5,
    stdout: [
      { type: 'step_start', sessionID: 'ses_x' },
      { type: 'text', sessionID: 'ses_x', part: { text: 'done' } },
      { type: 'step_finish', sessionID: 'ses_x', part: { reason: 'stop', cost: 0.02, tokens: { input: 10, output: 2, reasoning: 0, cache: { read: 3, write: 0 } } } },
    ].map((item) => JSON.stringify(item)).join('\n'),
    stderr: '',
  });
  assert.equal(result.ok, true);
  assert.equal(result.text, 'done');
  assert.equal(result.sessionId, 'ses_x');
  assert.equal(result.cost.usd, 0.02);
  assert.equal(result.usage.inputTokens, 10);
  assert.equal(result.usage.cacheReadTokens, 3);
  assert.equal(result.meta.steps, 1);
});

test('opencode parser treats an error event as failure', async () => {
  const result = await parseInvocationOutput('opencode', {
    model: 'opencodego/no-such-model',
    mode: 'read',
    code: 1,
    timedOut: false,
    durationMs: 5,
    stdout: JSON.stringify({ type: 'error', error: { type: 'provider.no-route', message: 'Model unavailable: opencodego/no-such-model' } }),
    stderr: '',
  });
  assert.equal(result.ok, false);
  assert.match(result.error.message, /Model unavailable/);
});

test('copilot invocation keeps variadic flags before the prompt', (t) => {
  const config = fakeAdapterConfig(t);
  const invocation = buildInvocation('copilot', {
    config,
    mode: 'write',
    model: 'auto',
    cwd: process.cwd(),
    prompt: 'PROMPT_SENTINEL',
    usageFile: null,
  });
  assert.ok(invocation.args, invocation.error?.message);
  const promptIndex = invocation.args.lastIndexOf('PROMPT_SENTINEL');
  assert.ok(promptIndex > 0);
  assert.equal(invocation.args[promptIndex - 1], '-p');
  for (const variadic of ['--allow-tool', '--deny-tool']) {
    const index = invocation.args.indexOf(variadic);
    if (index !== -1) assert.ok(index < promptIndex, `${variadic} must precede -p`);
  }
});

test('trae invocation adds skip-git-repo-check and stdin marker', (t) => {
  const config = fakeAdapterConfig(t);
  const invocation = buildInvocation('trae', {
    config,
    mode: 'write',
    model: 'glm-5.3-flash',
    cwd: process.cwd(),
    prompt: 'hello',
  });
  assert.ok(invocation.args, invocation.error?.message);
  assert.ok(invocation.args.includes('--skip-git-repo-check'));
  assert.equal(invocation.args.at(-1), '-');
  assert.ok(invocation.args.includes('--permission-mode'));
});

test('trae read mode never passes the unsupported default permission mode', (t) => {
  const config = fakeAdapterConfig(t);
  const invocation = buildInvocation('trae', {
    config,
    mode: 'read',
    model: 'glm-5.3-flash',
    cwd: process.cwd(),
    prompt: 'review',
  });
  assert.ok(invocation.args, invocation.error?.message);
  assert.ok(invocation.args.includes('-s'));
  assert.ok(invocation.args.includes('read-only'));
  const modeIndex = invocation.args.indexOf('--permission-mode');
  if (modeIndex !== -1) assert.notEqual(invocation.args[modeIndex + 1], 'default');
});

test('qoder read mode stays read-only', (t) => {
  const config = fakeAdapterConfig(t);
  const invocation = buildInvocation('qoder', {
    config,
    mode: 'read',
    model: 'Fast',
    cwd: process.cwd(),
    prompt: 'review',
  });
  assert.ok(invocation.args, invocation.error?.message);
  const modeIndex = invocation.args.indexOf('--permission-mode');
  assert.equal(invocation.args[modeIndex + 1], 'default');
});

test('Qoder 1.1.98 uses streaming and unverified versions keep final JSON', (t) => {
  const config = fakeAdapterConfig(t);
  for (const [version, format] of [['1.1.98', 'stream-json'], ['1.1.99', 'json'], [undefined, 'json']]) {
    const invocation = buildInvocation('qoder', { config, mode: 'write', model: 'Auto', cwd: process.cwd(), version });
    assert.equal(invocation.args[invocation.args.indexOf('-o') + 1], format);
    assert.equal(invocation.args[invocation.args.indexOf('--permission-mode') + 1], 'auto');
  }
});

test('codebuddy read mode omits -y', (t) => {
  const config = fakeAdapterConfig(t);
  const read = buildInvocation('codebuddy', {
    config, mode: 'read', model: 'glm-5.3-flash', cwd: process.cwd(), prompt: 'review',
  });
  const write = buildInvocation('codebuddy', {
    config, mode: 'write', model: 'glm-5.3-flash', cwd: process.cwd(), prompt: 'fix',
  });
  assert.ok(read.args, read.error?.message);
  assert.ok(!read.args.includes('-y'));
  assert.ok(write.args.includes('-y'));
});

test('qoder parser extracts result, cost and session', async () => {
  const result = await parseInvocationOutput('qoder', {
    model: 'Fast',
    mode: 'read',
    code: 0,
    timedOut: false,
    durationMs: 5,
    stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'OK', total_credits: 1.25, session_id: 'ses_1' }),
    stderr: '',
  });
  assert.equal(result.ok, true);
  assert.equal(result.text, 'OK');
  assert.equal(result.cost.credits, 1.25);
  assert.equal(result.sessionId, 'ses_1');
});

test('trae parser requires turn.completed', async () => {
  const ok = await parseInvocationOutput('trae', {
    model: 'glm-5.3-flash',
    mode: 'read',
    code: 0,
    timedOut: false,
    durationMs: 5,
    stdout: [
      {'type': 'thread.started', thread_id: 't1'},
      {'type': 'item.completed', item: { type: 'agent_message', text: 'review text' }},
      {'type': 'turn.completed', usage: { input_tokens: 10, output_tokens: 5 }},
    ].map((value) => JSON.stringify(value)).join('\n'),
    stderr: '',
  });
  assert.equal(ok.ok, true);
  assert.equal(ok.text, 'review text');
  assert.equal(ok.sessionId, 't1');

  const failed = await parseInvocationOutput('trae', {
    model: 'glm-5.3-flash', mode: 'read', code: 0, timedOut: false, durationMs: 5,
    stdout: JSON.stringify({ type: 'turn.failed', error: { message: 'quota exceeded' } }),
    stderr: '',
  });
  assert.equal(failed.ok, false);
  assert.equal(failed.error.kind, 'quota');
});

test('copilot log scan sees a quota error only while it is the newest event', () => {
  withFakeCopilotHome((events) => {
    const successAt = isoAgo(3 * HOUR_MS);
    const quotaAt = isoAgo(2 * HOUR_MS);
    writeEvents(events, [
      { type: 'assistant.message', data: { content: 'earlier success' }, timestamp: successAt },
      { type: 'session.error', data: { errorType: 'quota', message: 'monthly quota exceeded' }, timestamp: quotaAt },
    ]);

    const hint = readCopilotLogQuotaHint();
    assert.equal(hint?.status, 'exhausted');
    assert.equal(hint?.observedAt, quotaAt);

    fs.appendFileSync(events, `\n${JSON.stringify({ type: 'assistant.message', data: { content: 'recovered' }, timestamp: isoAgo(HOUR_MS) })}`);
    assert.equal(readCopilotLogQuotaHint(), null);
  });
});

test('copilot quota logs older than 24 hours without a reset time no longer block', () => {
  withFakeCopilotHome((events) => {
    writeEvents(events, [
      { type: 'session.error', data: { errorType: 'quota', message: 'monthly quota exceeded' }, timestamp: isoAgo(25 * HOUR_MS) },
    ]);
    assert.equal(readCopilotLogQuotaHint(), null);

    const recentAt = isoAgo(2 * HOUR_MS);
    writeEvents(events, [
      { type: 'session.error', data: { errorType: 'quota', message: 'monthly quota exceeded' }, timestamp: recentAt },
    ]);
    const hint = readCopilotLogQuotaHint();
    assert.equal(hint?.status, 'exhausted');
    assert.equal(hint?.observedAt, recentAt);
  });
});

test('copilot quota logs with a future reset time stay authoritative past 24 hours', () => {
  withFakeCopilotHome((events) => {
    const resetAt = new Date(Date.now() + 2 * HOUR_MS).toISOString();
    const quotaAt = isoAgo(30 * HOUR_MS);
    writeEvents(events, [
      { type: 'session.error', data: { errorType: 'quota', message: `monthly quota exceeded, resets at ${resetAt}` }, timestamp: quotaAt },
    ]);
    const hint = readCopilotLogQuotaHint();
    assert.equal(hint?.status, 'exhausted');
    assert.equal(hint?.resetAt, resetAt);

    writeEvents(events, [
      { type: 'session.error', data: { errorType: 'quota', message: 'quota exceeded, resets at 2020-01-01T00:00:00Z' }, timestamp: quotaAt },
    ]);
    assert.equal(readCopilotLogQuotaHint(), null);
  });
});

test('probe ignores stale cached copilot quota evidence but keeps fresh evidence blocking', () => {
  const base = {
    status: 'exhausted',
    remaining: null,
    resetAt: null,
    unit: 'unknown',
    source: 'local copilot session log',
  };
  const emptyState = { adapters: {} };

  assert.equal(quotaFromState('copilot', emptyState, null, { quota: { ...base, observedAt: isoAgo(25 * HOUR_MS) } }).status, 'unknown');

  const recentAt = isoAgo(HOUR_MS);
  const recent = quotaFromState('copilot', emptyState, null, { quota: { ...base, observedAt: recentAt } });
  assert.equal(recent.status, 'exhausted');
  assert.equal(recent.observedAt, recentAt);

  const resetAt = new Date(Date.now() + 2 * HOUR_MS).toISOString();
  const withReset = quotaFromState('copilot', emptyState, null, {
    quota: { ...base, observedAt: isoAgo(30 * HOUR_MS), resetAt },
  });
  assert.equal(withReset.status, 'exhausted');
  assert.equal(withReset.resetAt, resetAt);

  const recoveredState = { adapters: { copilot: { quota: { status: 'ok', observedAt: isoAgo(10 * 60 * 1000) } } } };
  assert.equal(quotaFromState('copilot', recoveredState, null, { quota: { ...base, observedAt: recentAt } }).status, 'unknown');
});

test('a killed process is never a success, even if it emitted a result', async () => {
  const qoder = await parseInvocationOutput('qoder', {
    model: 'Fast', mode: 'write', code: -1, timedOut: true, durationMs: 300000,
    stdout: JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'done' }),
    stderr: '',
  });
  assert.equal(qoder.ok, false);
  assert.equal(qoder.error.kind, 'timeout');

  const trae = await parseInvocationOutput('trae', {
    model: 'glm-5.3-flash', mode: 'write', code: -1, timedOut: true, durationMs: 300000,
    stdout: JSON.stringify({ type: 'turn.completed', usage: {} }),
    stderr: '',
  });
  assert.equal(trae.ok, false);
});

test('timeout message keeps the last lines instead of a JSONL dump', () => {
  const lines = Array.from({ length: 50 }, (_, index) => JSON.stringify({
    type: 'item.completed',
    item: { text: 'x'.repeat(500) },
    index,
  }));
  const error = classifyError({ timedOut: true, stdout: lines.join('\n') });
  assert.equal(error.kind, 'timeout');
  assert.ok(error.message.includes('exceeded its timeout'));
  assert.ok(error.message.length < 1200, `timeout message too long: ${error.message.length}`);
});

test('truncate keeps head and tail', () => {
  const value = truncate('a'.repeat(100) + 'b'.repeat(100), 40);
  assert.ok(value.length < 260);
  assert.ok(value.includes('omitted'));
});

test('files added inside an already-untracked directory count as changed', () => {
  const before = {
    git: true,
    changedFiles: ['validation/old.py', 'setup.py'],
    diffHash: null,
    files: {
      'validation/old.py': { size: 10, mtimeMs: 1000 },
      'setup.py': { size: 5, mtimeMs: 1000 },
    },
  };
  const after = {
    git: true,
    changedFiles: ['validation/old.py', 'validation/new.py', 'setup.py'],
    diffHash: null,
    files: {
      'validation/old.py': { size: 10, mtimeMs: 1000 },
      'validation/new.py': { size: 20, mtimeMs: 2000 },
      'setup.py': { size: 5, mtimeMs: 1000 },
    },
  };
  const evidence = compareEvidence(before, after);
  assert.deepEqual(evidence.changedDuringRun, ['validation/new.py']);
  assert.ok(evidence.changedFiles.includes('validation/new.py'));
  assert.equal(evidence.contentChanged, true);
});

test('stat snapshot still detects edits inside untracked files when HEAD is unborn', () => {
  const before = {
    git: true,
    changedFiles: ['dir/keep.txt'],
    diffHash: null,
    files: { 'dir/keep.txt': { size: 4, mtimeMs: 100 }, 'dir/gone.txt': { size: 1, mtimeMs: 100 } },
  };
  const after = {
    git: true,
    changedFiles: ['dir/keep.txt'],
    diffHash: null,
    files: { 'dir/keep.txt': { size: 6, mtimeMs: 200 } },
  };
  const evidence = compareEvidence(before, after);
  assert.deepEqual(evidence.changedDuringRun.sort(), ['dir/gone.txt', 'dir/keep.txt']);
  assert.equal(evidence.contentChanged, true);
});

test('a tracked repository without changes reports nothing during the run', () => {
  const snapshot = { git: true, changedFiles: ['src/a.mjs'], diffHash: 'abc' };
  const evidence = compareEvidence(snapshot, { ...snapshot });
  assert.deepEqual(evidence.changedDuringRun, []);
  assert.equal(evidence.contentChanged, false);
  assert.equal(evidence.pushDetected, false);
});

test('credential-shaped variables are stripped before a delegated CLI starts', () => {
  const base = {
    PATH: 'C:\\Windows',
    APPDATA: 'C:\\Users\\me\\AppData\\Roaming',
    AGENT_BRIDGE_HOME: 'C:\\state',
    OPENAI_API_KEY: 'sk-secret',
    ANTHROPIC_API_KEY: 'sk-ant',
    GH_TOKEN: 'ghp_x',
    AWS_SECRET_ACCESS_KEY: 'aws',
    MY_CUSTOM_PASSWORD: 'pw',
    NVIDIA_API_KEY: 'nv',
  };
  const env = cleanChildEnv({}, base);
  assert.equal(env.PATH, 'C:\\Windows');
  assert.equal(env.APPDATA, 'C:\\Users\\me\\AppData\\Roaming');
  assert.equal(env.AGENT_BRIDGE_HOME, 'C:\\state');
  for (const key of ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GH_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'MY_CUSTOM_PASSWORD', 'NVIDIA_API_KEY']) {
    assert.equal(env[key], undefined, `${key} should be stripped`);
  }
});

test('an explicitly passed variable survives scrubbing and wins over the host', () => {
  const env = cleanChildEnv(
    { COPILOT_GITHUB_TOKEN: 'explicit', EXTRA: 'kept' },
    { PATH: 'C:\\Windows', COPILOT_GITHUB_TOKEN: 'host' },
  );
  assert.equal(env.COPILOT_GITHUB_TOKEN, 'explicit');
  assert.equal(env.EXTRA, 'kept');
  assert.equal(env.PATH, 'C:\\Windows');
  // Undefined explicit values must not create the key.
  const withUndefined = cleanChildEnv({ DEEPSEEK_API_KEY: undefined }, { PATH: 'x' });
  assert.equal('DEEPSEEK_API_KEY' in withUndefined, false);
});

test('harmless cloud variables are not treated as credentials', () => {
  assert.equal(isCredentialEnvKey('AWS_REGION'), false);
  assert.equal(isCredentialEnvKey('GOOGLE_CLOUD_PROJECT'), false);
  assert.equal(isCredentialEnvKey('AWS_SECRET_ACCESS_KEY'), true);
  assert.equal(isCredentialEnvKey('GOOGLE_APPLICATION_CREDENTIALS'), true);
  assert.equal(isCredentialEnvKey('PATH'), false);
  // Suffix rules must not eat unrelated names.
  assert.equal(isCredentialEnvKey('MY_FAKE_TOKEN'), true);
  assert.equal(isCredentialEnvKey('DEPLOY_KEY'), true);
  assert.equal(isCredentialEnvKey('TOKENIZERS_PARALLELISM'), false);
  assert.equal(isCredentialEnvKey('KEYBOARD_LAYOUT'), false);
  assert.equal(isCredentialEnvKey('MONKEY'), false);
});
