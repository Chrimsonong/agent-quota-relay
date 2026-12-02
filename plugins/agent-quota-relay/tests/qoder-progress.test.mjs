import assert from 'node:assert/strict';
import process from 'node:process';
import test from 'node:test';
import { ADAPTERS, executeInvocation, parseInvocationOutput } from '../src/adapters.mjs';
import { evaluateDenials } from '../src/access.mjs';
import { createQoderProgress } from '../src/qoder-progress.mjs';

const terminal = {
  type: 'result', subtype: 'success', is_error: false, result: 'checked',
  stop_reason: 'end_turn', session_id: 'fixture-session',
  total_credits: 0.2, usage: { input_tokens: 17 }, permission_denials: [],
};
const assistant = (...content) => ({ type: 'assistant', message: { content } });
const tool = (name, input) => ({ type: 'tool_use', name, input });
const stream = (...events) => events.map((event) => JSON.stringify(event)).join('\r\n') + '\r\n';
const parse = (stdout, overrides) => parseInvocationOutput('qoder', {
  model: 'Fast', mode: 'read', code: 0, timedOut: false,
  durationMs: 400, stderr: '', qoderStream: true, stdout, ...overrides,
});

test('Qoder progress frames can span chunks and only expose recognized activity labels', () => {
  const activity = [];
  const check = 'node --check accepted.mjs';
  const receive = createQoderProgress((event) => activity.push(event), [check]);
  const text = stream(
    { type: 'system', subtype: 'init' },
    assistant(tool('Read', { file_path: 'private.txt' })),
    assistant(tool('Write', { content: 'x'.repeat(300_000) })),
    assistant(tool('Edit', { file_path: 'private.txt' })),
    assistant(tool('Bash', { command: check })),
    assistant(tool('Bash', { command: `${check} && echo CHECK_OK` })),
    assistant(tool('Bash', { command: `${check} && npm run test:ci` })),
    assistant(tool('Bash', { command: 'unlisted command' })),
    { type: 'user', message: { content: [tool('Edit', {})] } },
    assistant({ type: 'text', text: 'private output' }),
    terminal,
  );
  for (let offset = 0; offset < text.length; offset += 1001) receive(text.slice(offset, offset + 1001));
  assert.deepEqual(activity, ['reading', 'editing', 'checking', 'checking', 'command', 'command', 'replying']);
});

test('streamed terminal success keeps the session, usage and permission evidence', async () => {
  const r = await parse(stream(assistant(tool('Read', {})), terminal));
  assert.equal(r.ok, true);
  assert.equal(r.text, 'checked');
  assert.equal(r.sessionId, 'fixture-session');
  assert.equal(r.usage.inputTokens, 17);
  assert.deepEqual(r.meta.permissionDenials, { count: 0, items: [] });
  assert.equal(r.meta.outputFormat, 'stream-json');
});

test('a recovered read response with a streamed permission denial still fails policy', async () => {
  const denial = { tool_name: 'Bash', tool_input: { command: 'ls' }, decision_reason_type: 'other' };
  const r = await parse(stream(assistant(tool('Read', {})), { ...terminal, permission_denials: [denial] }));
  const policy = evaluateDenials({ mode: 'read', denials: r.meta.permissionDenials, cwd: process.cwd() });
  assert.equal(policy.ok, false);
  assert.equal(policy.error.kind, 'permission_denied');
  assert.equal(r.meta.permissionDenials.count, 1);
});

test('incomplete streams, synthetic results, and clipped permission evidence cannot pass', async () => {
  const noDenials = { ...terminal };
  delete noDenials.permission_denials;
  for (const stdout of [
    stream(assistant({ type: 'text', text: 'checked' })),
    stream({ type: 'assistant', result: 'checked' }),
    stream(noDenials),
    `[output truncated]\n${stream(terminal)}`,
  ]) {
    assert.equal((await parse(stdout)).ok, false);
  }
  assert.equal((await parse(stream(terminal), { code: 1 })).ok, false);
  assert.equal((await parse(stream({ type: 'error', error: { message: 'rate limit' } }))).error.kind, 'quota');
});

test('an emitted success cannot bypass an actual execution timeout', async () => {
  const output = stream(assistant(tool('Read', { file_path: 'private-intermediate-file.txt' })), terminal);
  const activity = [];
  const { proc, result } = await executeInvocation({
    adapter: ADAPTERS.qoder,
    resolved: { command: process.execPath },
    args: ['-e', `process.stdout.write(${JSON.stringify(output)}); setTimeout(() => {}, 20000);`],
    transport: 'cli',
    qoderStream: true,
  }, {
    model: 'Fast', mode: 'read', timeoutMs: 1500, signal: new AbortController().signal,
    onActivity: (value) => activity.push(value),
  });
  assert.equal(proc.timedOut, true);
  assert.equal(result.ok, false);
  assert.equal(result.error.kind, 'timeout');
  assert.deepEqual(activity, ['reading']);
  assert.equal(result.meta.lastAgentActivity, 'reading');
  assert.match(proc.stdout, /"type":"result"/);
  assert.doesNotMatch(proc.stdout, /private-intermediate-file/);
});
