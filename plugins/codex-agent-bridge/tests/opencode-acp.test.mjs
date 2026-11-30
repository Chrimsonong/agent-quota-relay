import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(TEST_DIR);
const FIXTURE = path.join(TEST_DIR, 'fixtures', 'opencode-acp-agent.mjs');
const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-acp-home-'));
const TEMP_DIRS = [TEST_HOME];
const ALL_IDS = ['opencode', 'qoder', 'codebuddy', 'copilot', 'trae'];
const ENV_KEYS = ['FAKE_ACP_SCENARIO', 'FAKE_ACP_LOG', 'FAKE_ACP_PERMISSION', 'FAKE_ACP_STOP_REASON'];

process.env.AGENT_BRIDGE_HOME = TEST_HOME;
process.env.AGENT_BRIDGE_HOST = 'codex';

const { runOpenCodeAcp } = await import('../src/opencode-acp.mjs');
const { buildInvocation, executeInvocation } = await import('../src/adapters.mjs');const { DEFAULT_CONFIG, deepMerge } = await import('../src/config.mjs');
const { runTask } = await import('../src/runner.mjs');
const { probeAdapter, runLiveProbe } = await import('../src/probe.mjs');
const { isPidAlive, killTree, sleep } = await import('../src/util.mjs');

function tempDir(prefix = 'ab-acp-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

function readLog(file) {
  try {
    return fs.readFileSync(file, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

async function withFakeEnv(scenario, run, extra = {}) {
  const root = tempDir('ab-acp-env-');
  const log = path.join(root, 'calls.jsonl');
  const previous = Object.fromEntries(ENV_KEYS.map((key) => [key, process.env[key]]));
  process.env.FAKE_ACP_SCENARIO = scenario;
  process.env.FAKE_ACP_LOG = log;
  if (extra.permission) process.env.FAKE_ACP_PERMISSION = JSON.stringify(extra.permission);
  else delete process.env.FAKE_ACP_PERMISSION;
  if (extra.stopReason) process.env.FAKE_ACP_STOP_REASON = extra.stopReason;
  else delete process.env.FAKE_ACP_STOP_REASON;
  try {
    return await run(log);
  } finally {
    for (const key of ENV_KEYS) {
      if (previous[key] === undefined) delete process.env[key];
      else process.env[key] = previous[key];
    }
  }
}

async function runFake(scenario = 'success', overrides = {}) {
  const root = tempDir('ab-acp-run-');
  const cwd = path.join(root, 'workspace');
  fs.mkdirSync(cwd);
  const log = path.join(root, 'calls.jsonl');
  return withFakeEnv(scenario, async (activeLog) => {
    const execution = await runOpenCodeAcp({
      resolved: { command: process.execPath, prefixArgs: [FIXTURE], entry: FIXTURE, kind: 'node-js' },
      args: [FIXTURE, 'acp'],
      cwd,
      prompt: 'ACP test prompt',
      model: overrides.model || 'provider/model#high',
      mode: overrides.mode || 'write',
      timeoutMs: overrides.timeoutMs ?? 5000,
      maxOutputBytes: overrides.maxOutputBytes ?? 2 * 1024 * 1024,
      allowPermissions: overrides.allowPermissions ?? true,
    });
    return { ...execution, root, cwd, log: activeLog, entries: readLog(activeLog) };
  }, overrides);
}

function received(entries) {
  return entries.filter((entry) => entry.direction === 'receive').map((entry) => entry.message);
}

function methods(entries) {
  return received(entries).filter((message) => message.method).map((message) => message.method);
}

function permissionChoices({ reject = true } = {}) {
  return [
    { optionId: 'once', kind: 'allow_once' },
    { optionId: 'always', kind: 'allow_always' },
    ...(reject ? [{ optionId: 'reject', kind: 'reject_once' }] : []),
  ];
}

function resetBridgeState() {
  for (const name of ['state.json', 'ledger.jsonl', 'config.lock', 'run.lock']) {
    fs.rmSync(path.join(TEST_HOME, name), { force: true });
  }
  for (const name of ['runs', 'logs']) fs.rmSync(path.join(TEST_HOME, name), { recursive: true, force: true });
}

function adapterConfig(transport = 'acp') {
  return deepMerge(DEFAULT_CONFIG, {
    adapters: {
      opencode: {
        enabled: true,
        bin: FIXTURE,
        transport,
        models: { write: ['provider/model#high'], read: ['provider/model#high'], smoke: ['provider/model#high'] },
      },
    },
  });
}

function writeBridgeConfig(transport = 'acp') {
  const adapters = Object.fromEntries(ALL_IDS.map((id) => [id, { enabled: false }]));
  adapters.opencode = {
    enabled: true,
    bin: FIXTURE,
    transport,
    models: { write: ['provider/model#high'], read: ['provider/model#high'], smoke: ['provider/model#high'] },
  };
  fs.writeFileSync(path.join(TEST_HOME, 'config.json'), JSON.stringify({
    order: ALL_IDS,
    routing: { write: ALL_IDS, read: ALL_IDS },
    adapters,
  }, null, 2));
}

async function waitForProcessExit(pid, timeoutMs = 4000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!isPidAlive(pid)) return true;
    await sleep(100);
  }
  return !isPidAlive(pid);
}

test.after(() => {
  for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

test('ACP initializes, creates a private session, selects model/effort/executor and sends one prompt', async () => {
  const { proc, outcome, entries } = await runFake();
  assert.equal(proc.spawnError, false);
  assert.equal(proc.timedOut, false);
  assert.equal(proc.code, 0);
  assert.equal(outcome.ok, true, outcome.error?.message);
  assert.equal(outcome.text, 'hello\nworld');
  assert.equal(outcome.sessionId, 'ses_fake_acp');
  assert.deepEqual(outcome.usage, {
    inputTokens: 10,
    outputTokens: 5,
    reasoningTokens: 2,
    cacheReadTokens: 3,
    cacheWriteTokens: 1,
  });
  assert.deepEqual(outcome.cost, { usd: 0.02, unit: 'usd', amount: 0.02, currency: 'USD' });
  assert.equal(outcome.meta.transport, 'acp');
  assert.equal(outcome.meta.protocolVersion, 1);
  assert.equal(outcome.meta.stopReason, 'end_turn');
  assert.deepEqual(outcome.meta.toolCalls, { total: 1, completed: 1, failed: 0 });
  assert.deepEqual(outcome.meta.plan, { total: 2, completed: 1 });
  assert.deepEqual(outcome.meta.permissions, { total: 0, allowed: 0, rejected: 0, cancelled: 0 });
  assert.equal(outcome.meta.contextUsed, 123);
  assert.equal(outcome.meta.contextSize, 1000);
  assert.equal(outcome.meta.currentMode, 'executor');

  assert.deepEqual(methods(entries), [
    'initialize',
    'session/new',
    'session/set_config_option',
    'session/set_config_option',
    'session/set_config_option',
    'session/prompt',
  ]);
  const messages = received(entries);
  assert.deepEqual(messages[0].params, {
    protocolVersion: 1,
    clientCapabilities: {},
    clientInfo: { name: 'codex-agent-bridge', version: '0.4.0', title: 'Agent Quota Relay' },
  });
  assert.deepEqual(messages[1].params, { cwd: path.resolve(entries.find((entry) => entry.direction === 'start').cwd), mcpServers: [] });
  assert.deepEqual(messages[2].params, { sessionId: 'ses_fake_acp', configId: 'model', value: 'provider/model' });
  assert.deepEqual(messages[3].params, { sessionId: 'ses_fake_acp', configId: 'effort', value: 'high' });
  assert.deepEqual(messages[4].params, { sessionId: 'ses_fake_acp', configId: 'mode', value: 'executor' });
  assert.deepEqual(messages[5].params, {
    sessionId: 'ses_fake_acp',
    prompt: [{ type: 'text', text: 'ACP test prompt' }],
  });
  const unknownResponse = messages.find((message) => message.id === 650);
  assert.equal(unknownResponse.error.code, -32601);
  assert.deepEqual(entries.find((entry) => entry.direction === 'start').args, ['acp']);
});

test('native ACP model variants are selected directly without a separate effort call', async () => {
  const { outcome, entries } = await runFake('native-variant', { model: 'provider/model/high' });
  assert.equal(outcome.ok, true, outcome.error?.message);
  const configCalls = received(entries).filter((message) => message.method === 'session/set_config_option');
  assert.deepEqual(configCalls.map((message) => message.params), [
    { sessionId: 'ses_fake_acp', configId: 'model', value: 'provider/model/high' },
    { sessionId: 'ses_fake_acp', configId: 'mode', value: 'executor' },
  ]);
});

test('legacy configOptions values remain supported', async () => {
  const { outcome, entries } = await runFake('legacy-values');
  assert.equal(outcome.ok, true, outcome.error?.message);
  assert.ok(received(entries).some((message) => message.params?.configId === 'effort' && message.params.value === 'high'));
});

test('partial startup model lists are validated by set_config_option before prompt', async () => {
  const { outcome, entries } = await runFake('partial-model-list');
  assert.equal(outcome.ok, true, outcome.error?.message);
  const configCalls = received(entries).filter((message) => message.method === 'session/set_config_option');
  assert.deepEqual(configCalls.map((message) => message.params), [
    { sessionId: 'ses_fake_acp', configId: 'model', value: 'provider/model' },
    { sessionId: 'ses_fake_acp', configId: 'effort', value: 'high' },
    { sessionId: 'ses_fake_acp', configId: 'mode', value: 'executor' },
  ]);
});

test('transient model-not-found during provider startup is retried before prompt', async () => {
  const { outcome, entries } = await runFake('model-loading-race');
  assert.equal(outcome.ok, true, outcome.error?.message);
  const modelCalls = received(entries).filter((message) => message.method === 'session/set_config_option' && message.params.configId === 'model');
  assert.equal(modelCalls.length, 2);
  assert.deepEqual(modelCalls.map((message) => message.params.value), ['provider/model', 'provider/model']);
  const promptIndex = methods(entries).indexOf('session/prompt');
  assert.ok(promptIndex > 0);
});

test('effort is validated against configOptions returned after switching model', async () => {
  const updated = await runFake('effort-after-model');
  assert.equal(updated.outcome.ok, true, updated.outcome.error?.message);
  const configCalls = received(updated.entries).filter((message) => message.method === 'session/set_config_option');
  assert.deepEqual(configCalls.map((message) => message.params), [
    { sessionId: 'ses_fake_acp', configId: 'model', value: 'provider/model' },
    { sessionId: 'ses_fake_acp', configId: 'effort', value: 'high' },
    { sessionId: 'ses_fake_acp', configId: 'mode', value: 'executor' },
  ]);

  const missing = await runFake('effort-still-missing');
  assert.equal(missing.outcome.ok, false);
  assert.match(missing.outcome.error.message, /requested model effort: high/);
  assert.ok(!methods(missing.entries).includes('session/prompt'));
});

test('protocol version mismatch and missing model/mode options fail before prompt', async () => {
  const version = await runFake('version-mismatch');
  assert.equal(version.outcome.ok, false);
  assert.match(version.outcome.error.message, /Unsupported ACP protocol version: 2/);
  assert.ok(!methods(version.entries).includes('session/prompt'));

  for (const scenario of ['missing-model', 'missing-mode']) {
    const result = await runFake(scenario);
    assert.equal(result.outcome.ok, false);
    assert.match(result.outcome.error.message, /did not expose/);
    assert.ok(!methods(result.entries).includes('session/prompt'));
  }
});

test('every non-success stop reason is a task failure', async () => {
  for (const stopReason of ['cancelled', 'max_tokens', 'max_turn_requests', 'refusal']) {
    const { outcome } = await runFake('success', { stopReason });
    assert.equal(outcome.ok, false, stopReason);
    assert.equal(outcome.error.kind, 'task');
    assert.equal(outcome.meta.stopReason, stopReason);
    assert.match(outcome.error.message, new RegExp(stopReason));
  }
});

test('JSON-RPC errors classify auth, quota and task failures', async () => {
  const cases = [
    ['prompt-auth-error', 'auth'],
    ['prompt-quota-error', 'quota'],
    ['prompt-task-error', 'task'],
  ];
  for (const [scenario, kind] of cases) {
    const { outcome } = await runFake(scenario);
    assert.equal(outcome.ok, false);
    assert.equal(outcome.error.kind, kind);
  }
});

test('malformed JSON, invalid envelopes, oversized lines and output caps fail closed', async () => {
  for (const scenario of ['malformed-json', 'invalid-envelope', 'oversized-line']) {
    const { outcome } = await runFake(scenario);
    assert.equal(outcome.ok, false, scenario);
    assert.equal(outcome.error.kind, 'task');
  }
  const capped = await runFake('oversized-output', { maxOutputBytes: 3000 });
  assert.equal(capped.outcome.ok, false);
  assert.equal(capped.outcome.meta.outputTruncated, true);
  assert.match(capped.outcome.error.message, /output exceeded/);
});

test('an agent exit before the prompt response is not success', async () => {
  const { proc, outcome } = await runFake('early-exit');
  assert.equal(proc.code, 0);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.kind, 'task');
  assert.match(outcome.error.message, /exited before the request completed/);
});

test('workspace permission selects allow_once and records the audit count', async () => {
  const permission = {
    sessionId: 'ses_fake_acp',
    toolCall: { toolCallId: 'read-1', kind: 'read', status: 'pending', rawInput: { path: 'inside.txt' } },
    options: permissionChoices(),
  };
  const { outcome, entries } = await runFake('permission-custom', { permission });
  assert.equal(outcome.ok, true, outcome.error?.message);
  assert.deepEqual(outcome.meta.permissions, { total: 1, allowed: 1, rejected: 0, cancelled: 0 });
  const response = received(entries).find((message) => message.id === 700);
  assert.deepEqual(response.result, { outcome: { outcome: 'selected', optionId: 'once' } });
});

test('outside-workspace permission is rejected and missing reject option is cancelled', async () => {
  const rejected = await runFake('permission-custom', {
    permission: {
      sessionId: 'ses_fake_acp',
      toolCall: { toolCallId: 'read-2', kind: 'read', rawInput: { path: '../outside.txt' } },
      options: permissionChoices(),
    },
  });
  assert.equal(rejected.outcome.ok, true);
  assert.deepEqual(rejected.outcome.meta.permissions, { total: 1, allowed: 0, rejected: 1, cancelled: 0 });
  assert.equal(received(rejected.entries).find((message) => message.id === 700).result.outcome.optionId, 'reject');

  const cancelled = await runFake('permission-custom', {
    permission: {
      sessionId: 'ses_fake_acp',
      toolCall: { toolCallId: 'read-3', kind: 'read', rawInput: { path: '../outside.txt' } },
      options: permissionChoices({ reject: false }),
    },
  });
  assert.equal(cancelled.outcome.ok, true);
  assert.deepEqual(cancelled.outcome.meta.permissions, { total: 1, allowed: 0, rejected: 0, cancelled: 1 });
  assert.deepEqual(received(cancelled.entries).find((message) => message.id === 700).result, { outcome: { outcome: 'cancelled' } });
});

test('smoke mode rejects the first permission request and fails the probe', async () => {
  const { proc, outcome, entries } = await runFake('permission-terminal', { allowPermissions: false, mode: 'read' });
  assert.equal(proc.code, 0);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.kind, 'task');
  assert.match(outcome.error.message, /tool use was disabled/);
  assert.deepEqual(outcome.meta.permissions, { total: 1, allowed: 0, rejected: 1, cancelled: 0 });
  assert.equal(received(entries).find((message) => message.id === 700).result.outcome.optionId, 'reject');
});

test('read-mode ACP rejects workspace terminal permission requests', async () => {
  const { outcome, entries } = await runFake('permission-terminal', { mode: 'read' });
  assert.equal(outcome.ok, true);
  assert.deepEqual(outcome.meta.permissions, { total: 1, allowed: 0, rejected: 1, cancelled: 0 });
  assert.equal(received(entries).find((message) => message.id === 700).result.outcome.optionId, 'reject');
});

test('timeout sends session/cancel and closes a cooperative agent', async () => {
  const { proc, outcome, entries } = await runFake('timeout', { timeoutMs: 1000 });
  assert.equal(proc.timedOut, true);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.kind, 'timeout');
  assert.ok(received(entries).some((message) => message.method === 'session/cancel'));
});

test('timeout force-kills a lingering agent and waits for process cleanup', async () => {
  const { proc, outcome, entries } = await runFake('timeout-linger', { timeoutMs: 1000 });
  const pid = entries.find((entry) => entry.direction === 'start').pid;
  assert.equal(proc.timedOut, true);
  assert.equal(outcome.error.kind, 'timeout');
  assert.equal(await waitForProcessExit(pid), true, `ACP child ${pid} is still alive`);
});

test('a successful prompt with a lingering process is killed and marked failed', async () => {
  const { outcome, entries } = await runFake('linger', { timeoutMs: 10_000 });
  const pid = entries.find((entry) => entry.direction === 'start').pid;
  assert.equal(outcome.ok, false);
  assert.equal(outcome.meta.stopReason, 'end_turn');
  assert.match(outcome.error.message, /did not exit/);
  assert.equal(await waitForProcessExit(pid), true, `ACP child ${pid} is still alive`);
});

test('spawn errors preserve the existing launched=false fallback semantics', async () => {
  const cwd = tempDir();
  const { proc, outcome } = await runOpenCodeAcp({
    resolved: { command: path.join(cwd, 'missing-opencode.exe'), prefixArgs: [], entry: 'missing-opencode.exe', kind: 'exe' },
    args: ['acp'],
    cwd,
    prompt: 'test',
    model: 'provider/model#high',
    mode: 'write',
    timeoutMs: 2000,
    maxOutputBytes: 1024,
  });
  assert.equal(proc.spawnError, true);
  assert.equal(outcome.ok, false);
  assert.equal(outcome.error.kind, 'env');
});

test('CLI spawnError is classified as env and keeps fallback semantics', async () => {
  const cwd = tempDir();
  const missing = path.join(cwd, 'missing-cli.exe');
  const { proc, result } = await executeInvocation({
    transport: 'cli',
    adapter: { id: 'qoder' },
    resolved: { command: missing, prefixArgs: [] },
    args: [],
  }, {
    cwd,
    model: 'Fast',
    mode: 'write',
    timeoutMs: 2000,
    maxOutputBytes: 1024,
  });
  assert.equal(proc.spawnError, true);
  assert.match(proc.stderr, /ENOENT|spawn/i);
  assert.equal(result.ok, false);
  assert.equal(result.error.kind, 'env');
  assert.match(result.error.message, /ENOENT|spawn/i);
});

test('POSIX force kill terminates a child that ignores SIGTERM', { skip: process.platform === 'win32' }, async () => {
  const child = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], {
    stdio: 'ignore',
  });
  await new Promise((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', reject);
  });
  try {
    killTree(child.pid, { force: true });
    assert.equal(await waitForProcessExit(child.pid), true);
  } finally {
    if (isPidAlive(child.pid)) killTree(child.pid, { force: true });
  }
});

test('ACP invocation keeps the prompt out of argv and executeInvocation normalizes the result', async () => {
  const config = adapterConfig('acp');
  const cwd = tempDir();
  const invocation = buildInvocation('opencode', { config, mode: 'write', model: 'provider/model#high', cwd, prompt: 'ARG_SENTINEL' });
  assert.equal(invocation.transport, 'acp');
  assert.deepEqual(invocation.args, [FIXTURE, 'acp']);
  assert.ok(!JSON.stringify(invocation.args).includes('ARG_SENTINEL'));
  await withFakeEnv('success', async () => {
    const { proc, result } = await executeInvocation(invocation, {
      cwd,
      prompt: 'ACP test prompt',
      model: 'provider/model#high',
      mode: 'write',
      timeoutMs: 5000,
      maxOutputBytes: 2 * 1024 * 1024,
    });
    assert.equal(proc.code, 0);
    assert.equal(result.ok, true, result.error?.message);
    assert.equal(result.adapter, 'opencode');
    assert.equal(result.meta.transport, 'acp');
  });
});

test('CLI remains the default and invalid transport values fall back to CLI', () => {
  const cwd = tempDir();
  const cli = buildInvocation('opencode', {
    config: adapterConfig('cli'), mode: 'write', model: 'provider/model#high', cwd, prompt: 'CLI_SENTINEL',
  });
  assert.equal(cli.transport, 'cli');
  assert.ok(cli.args.includes('run'));
  assert.ok(cli.args.includes('--auto'));
  assert.equal(cli.args.at(-1), 'CLI_SENTINEL');
  for (const transport of [undefined, 'ACP', 'invalid']) {
    const config = adapterConfig(transport || 'cli');
    config.adapters.opencode.transport = transport;
    assert.equal(buildInvocation('opencode', { config, mode: 'write', model: 'm', cwd, prompt: 'p' }).transport, 'cli');
  }
});

test('static cache is separated by transport and ACP help marks unsupported installs', async () => {
  resetBridgeState();
  await withFakeEnv('success', async (log) => {
    const cli = await probeAdapter('opencode', { config: adapterConfig('cli'), refresh: true });
    assert.equal(cli.transport, 'cli');
    assert.equal(cli.cacheHit, false);
    const acp = await probeAdapter('opencode', { config: adapterConfig('acp') });
    assert.equal(acp.transport, 'acp');
    assert.equal(acp.cacheHit, false, 'CLI cache must not satisfy an ACP probe');
    assert.equal(acp.supported, true);
    const cached = await probeAdapter('opencode', { config: adapterConfig('acp') });
    assert.equal(cached.cacheHit, true);
    const starts = readLog(log).filter((entry) => entry.direction === 'start');
    assert.equal(starts.filter((entry) => entry.args.includes('--version')).length, 2);
    assert.equal(starts.filter((entry) => entry.args.includes('--help')).length, 1);
  });
  resetBridgeState();
  await withFakeEnv('unsupported-acp', async () => {
    const unsupported = await probeAdapter('opencode', { config: adapterConfig('acp'), refresh: true });
    assert.equal(unsupported.supported, false);
    assert.equal(unsupported.ready, false);
    assert.match(unsupported.warnings.join('\n'), /ACP is unavailable/);
  });
});

test('live ACP smoke exposes transport and permission evidence and removes its temporary workspace', async () => {
  resetBridgeState();
  const permission = {
    sessionId: 'ses_fake_acp',
    toolCall: { toolCallId: 'smoke-read', kind: 'read', rawInput: { path: 'inside.txt' } },
    options: permissionChoices(),
  };
  await withFakeEnv('permission-custom', async (log) => {
    const live = await runLiveProbe('opencode', { config: adapterConfig('acp') });
    assert.equal(live.ok, false);
    assert.equal(live.transport, 'acp');
    assert.equal(live.meta.transport, 'acp');
    assert.equal(live.stopReason, null);
    assert.deepEqual(live.permissions, { total: 1, allowed: 0, rejected: 1, cancelled: 0 });
    assert.equal(live.processExited, true);
    const start = readLog(log).find((entry) => entry.direction === 'start' && entry.args.includes('acp'));
    assert.ok(start);
    assert.equal(fs.existsSync(start.cwd), false, 'smoke workspace must be removed');
    const ledger = fs.readFileSync(path.join(TEST_HOME, 'ledger.jsonl'), 'utf8').trim().split(/\r?\n/);
    assert.equal(ledger.length, 1);
    assert.equal(JSON.parse(ledger[0]).adapter, 'opencode');
  }, { permission });
});

test('ACP write task completes runner verification, evidence, ledger and run.json', async () => {
  resetBridgeState();
  writeBridgeConfig('acp');
  const cwd = tempDir('ab-acp-runner-ws-');
  fs.writeFileSync(path.join(cwd, 'verify.mjs'), [
    "import fs from 'node:fs';",
    "if (fs.readFileSync('acp-result.txt', 'utf8') !== 'ACP runner result\\n') process.exit(1);",
  ].join('\n'));
  await withFakeEnv('runner-write', async (log) => {
    const run = await runTask({
      id: 'acp-runner-test',
      task: 'Create acp-result.txt with the required content.',
      cwd,
      mode: 'write',
      verify: ['node verify.mjs'],
      adapter: 'opencode',
    });
    assert.equal(run.status, 'succeeded', JSON.stringify(run.error));
    assert.equal(run.attempts.length, 1);
    assert.equal(run.attempts[0].result.meta.transport, 'acp');
    assert.equal(run.attempts[0].result.meta.stopReason, 'end_turn');
    assert.equal(run.attempts[0].verify[0].ok, true);
    assert.ok(run.attempts[0].evidence.changedDuringRun.includes('acp-result.txt'));
    assert.ok(run.result.changedFiles.includes('acp-result.txt'));
    const stored = JSON.parse(fs.readFileSync(path.join(TEST_HOME, 'runs', 'acp-runner-test', 'run.json'), 'utf8'));
    assert.equal(stored.status, 'succeeded');
    assert.equal(stored.attempts[0].result.meta.transport, 'acp');
    const ledger = fs.readFileSync(path.join(TEST_HOME, 'ledger.jsonl'), 'utf8').trim().split(/\r?\n/);
    assert.equal(ledger.length, 1);
    assert.equal(JSON.parse(ledger[0]).adapter, 'opencode');
    const entries = readLog(log);
    assert.equal(methods(entries).filter((method) => method === 'session/prompt').length, 1);
  });
});

test('OpenCode read mode skips ACP before static or live calls', async () => {
  resetBridgeState();
  writeBridgeConfig('acp');
  const cwd = tempDir();
  await withFakeEnv('success', async (log) => {
    const run = await runTask({ id: 'acp-read-skip', task: 'review', cwd, mode: 'read', adapter: 'opencode', force: true });
    assert.equal(run.status, 'failed');
    assert.equal(run.error.kind, 'no_adapter');
    assert.equal(run.preflight.length, 0);
    assert.match(run.skipped[0].reason, /read mode/);
    assert.deepEqual(readLog(log), []);
  });
});
