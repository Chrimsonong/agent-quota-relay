import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.join(__dirname, '..');
const ALL_IDS = ['opencode', 'qoder', 'codebuddy', 'copilot', 'trae'];

const TEMP_DIRS = [];
function tempDir(prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

const TEST_HOME = tempDir('ab-p0-home-');
const FAKE_DIR = tempDir('ab-p0-fake-');
const CALL_LOG = path.join(FAKE_DIR, 'calls.log');

// config.mjs resolves BRIDGE_HOME at import time, so point it at a scratch home
// before loading the runner.
process.env.AGENT_BRIDGE_HOME = TEST_HOME;
process.env.FAKE_CALL_LOG = CALL_LOG;

const { runTask } = await import('../src/runner.mjs');
const { acquireWorkspaceWriteLock } = await import('../src/workspace-lock.mjs');

const FAKE_SOURCE = [
  "import fs from 'node:fs';",
  "import path from 'node:path';",
  "import { fileURLToPath } from 'node:url';",
  '',
  'const self = fileURLToPath(import.meta.url);',
  'const base = path.basename(self);',
  "const mode = (base.match(/^fake-([a-z]+)-/) || [])[1] || 'ok';",
  'const args = process.argv.slice(2);',
  'const callLog = process.env.FAKE_CALL_LOG;',
  'if (callLog) {',
  '  try { fs.appendFileSync(callLog, JSON.stringify({ file: base, mode, args }) + "\\n"); } catch {}',
  '}',
  '',
  'function drainStdin() {',
  '  return new Promise((resolve) => {',
  '    let done = false;',
  '    const go = () => { if (!done) { done = true; resolve(); } };',
  "    process.stdin.on('data', () => {});",
  "    process.stdin.on('error', go);",
  "    process.stdin.on('end', go);",
  '    process.stdin.resume();',
  '    setTimeout(go, 300);',
  '  });',
  '}',
  '',
  'function successOutput() {',
  "  const text = 'fake report';",
  '  const events = [',
  "    { type: 'thread.started', thread_id: 't1' },",
  "    { type: 'assistant.message', data: { content: text } },",
  "    { type: 'text', part: { text: text } },",
  "    { type: 'step_finish', part: { reason: 'stop', cost: 0.01, tokens: {} } },",
  "    { type: 'item.completed', item: { type: 'agent_message', text: text } },",
  "    { type: 'turn.completed', usage: {} },",
  "    { type: 'result', subtype: 'success', is_error: false, result: text, exitCode: 0, session_id: 's1', total_credits: 0.01 },",
  '  ];',
  "  return events.map((event) => JSON.stringify(event)).join('\\n') + '\\n';",
  '}',
  '',
  'async function main() {',
  '  await drainStdin();',
  "  if (mode === 'selfdelete') {",
  "    if (args.includes('--version') || args.includes('status')) {",
  '      try { fs.rmSync(self, { force: true }); } catch {}',
  "      process.stdout.write('9.9.9\\n');",
  '      process.exit(0);',
  '    }',
  "    process.stderr.write('fake CLI was self-deleted\\n');",
  '    process.exit(1);',
  '  }',
  "  if (args.includes('--version')) {",
  "    process.stdout.write('9.9.9\\n');",
  '    process.exit(0);',
  '  }',
  "  if (args.includes('login')) {",
  "    process.stdout.write('logged in as fake\\n');",
  '    process.exit(0);',
  '  }',
  "  if (args.includes('status')) {",
  "    process.stdout.write('Version: 9.9.9\\nUsername: fake\\nUser Type: pro\\nLogin Method: fake\\n');",
  '    process.exit(0);',
  '  }',
  "  if (mode === 'timeout') {",
  "    fs.writeFileSync('partial.txt', 'unfinished');",
  '    setTimeout(() => process.exit(0), 8000);',
  '    return;',
  '  }',
  "  if (mode === 'fail') {",
  "    process.stdout.write(JSON.stringify({ type: 'error', error: { type: 'fake.failure', message: 'fake launched failure' } }) + '\\n');",
  '    process.exit(1);',
  '  }',
  "  if (mode === 'quota') {",
  "    process.stdout.write(JSON.stringify({ type: 'error', error: { type: 'fake.quota', message: '429 rate limit exceeded' } }) + '\\n');",
  '    process.exit(1);',
  '  }',
  '  process.stdout.write(successOutput());',
  '  process.exit(0);',
  '}',
  '',
  'main().catch((error) => {',
  "  process.stderr.write(String((error && error.stack) || error) + '\\n');",
  '  process.exit(1);',
  '});',
  '',
].join('\n');

let fakeCounter = 0;
function fakePath(mode, label) {
  fakeCounter += 1;
  const file = path.join(FAKE_DIR, `fake-${mode}-${label}-${fakeCounter}.mjs`);
  fs.writeFileSync(file, FAKE_SOURCE, 'utf8');
  return file;
}

function adapterEntry(bin, models) {
  return {
    enabled: true,
    bin,
    models: { write: models, read: models, smoke: models.slice(0, 1) },
  };
}

function baseAdapters(overrides) {
  const adapters = {};
  for (const id of ALL_IDS) adapters[id] = { enabled: false };
  return { ...adapters, ...overrides };
}

function writeConfig(adapters, order = ALL_IDS) {
  const config = {
    order,
    routing: { write: order, read: order },
    adapters,
  };
  fs.writeFileSync(path.join(TEST_HOME, 'config.json'), JSON.stringify(config, null, 2), 'utf8');
}

function resetHome() {
  fs.rmSync(path.join(TEST_HOME, 'state.json'), { force: true });
  fs.rmSync(CALL_LOG, { force: true });
}

function readCalls() {
  try {
    return fs.readFileSync(CALL_LOG, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean)
      .map((line) => {
        try { return JSON.parse(line); } catch { return null; }
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

function workspace() {
  return tempDir('ab-p0-ws-');
}

function runCli(args, env) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [path.join(ROOT, 'bin', 'agent-bridge.mjs'), ...args], {
      cwd: ROOT,
      env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => { stdout += chunk; });
    child.stderr.on('data', (chunk) => { stderr += chunk; });
    child.on('close', (code) => resolve({ code, stdout, stderr }));
  });
}

test.after(() => {
  for (const dir of TEMP_DIRS) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ }
  }
});

test('read mode skips opencode before probing even for an explicit adapter or force', async () => {
  resetHome();
  writeConfig(baseAdapters({
    opencode: adapterEntry(fakePath('ok', 'opencode'), ['m1']),
    codebuddy: adapterEntry(fakePath('ok', 'codebuddy'), ['m1']),
  }));

  const explicit = await runTask({ task: 'review', cwd: workspace(), mode: 'read', adapter: 'opencode', force: true });
  assert.equal(explicit.status, 'failed');
  assert.equal(explicit.error.kind, 'no_adapter');
  assert.ok(explicit.skipped.some((s) => s.adapter === 'opencode' && /read mode/i.test(s.reason)));
  assert.equal(explicit.preflight.length, 0, 'skipped adapter must not be probed');
  assert.ok(!readCalls().some((call) => call.file.includes('opencode')), 'opencode CLI must not be invoked at all');

  // Preflight fallback remains: the next adapter still runs a read task.
  resetHome();
  const fallback = await runTask({ task: 'review', cwd: workspace(), mode: 'read', order: ['opencode', 'codebuddy'] });
  assert.equal(fallback.status, 'succeeded', JSON.stringify(fallback.error));
  assert.equal(fallback.result.adapter, 'codebuddy');
  assert.ok(fallback.skipped.some((s) => s.adapter === 'opencode' && /read mode/i.test(s.reason)));
  assert.ok(!readCalls().some((call) => call.file.includes('opencode')), 'opencode CLI must not be invoked at all');
});

test('opencode write runs are unaffected and still pass --auto', async () => {
  resetHome();
  writeConfig(baseAdapters({
    opencode: adapterEntry(fakePath('ok', 'opencode'), ['m1']),
  }));
  const run = await runTask({ task: 'fix it', cwd: workspace(), mode: 'write', adapter: 'opencode' });
  assert.equal(run.status, 'succeeded', JSON.stringify(run.error));
  assert.equal(run.attempts.length, 1);
  assert.equal(run.attempts[0].adapter, 'opencode');
  assert.equal(run.result.text, 'fake report');
  const attemptCall = readCalls().find((call) => call.file.includes('opencode') && call.args.includes('run'));
  assert.ok(attemptCall, 'opencode attempt should have been launched');
  assert.ok(attemptCall.args.includes('--auto'));
});

test('a failed launched CLI stops the whole run instead of falling back', async () => {
  resetHome();
  writeConfig(baseAdapters({
    qoder: adapterEntry(fakePath('fail', 'qoder'), ['m1', 'm2']),
    codebuddy: adapterEntry(fakePath('ok', 'codebuddy'), ['m1']),
  }));
  const run = await runTask({ task: 'fix it', cwd: workspace(), mode: 'write', order: ['qoder', 'codebuddy'] });

  assert.equal(run.status, 'failed');
  assert.equal(run.attempts.length, 1, 'no second model or adapter may be tried after a launched failure');
  assert.equal(run.attempts[0].adapter, 'qoder');
  assert.equal(run.attempts[0].status, 'failed');
  assert.equal(run.attempts[0].error.kind, 'task');
  assert.match(run.attempts[0].error.message, /fake launched failure/);
  assert.ok(run.attempts[0].evidence, 'attempt evidence must be preserved');

  assert.equal(run.error.kind, 'task');
  assert.equal(run.error.fallbackStopped, true);
  assert.match(run.error.message, /Automatic fallback stopped/);
  assert.match(run.error.message, /attempt #1 \(qoder\/m1\)/);
  assert.ok(!run.attempts.some((a) => a.adapter === 'codebuddy'));
});

test('a timed-out launched CLI stops the run and keeps timeout evidence', async () => {
  resetHome();
  writeConfig(baseAdapters({
    qoder: adapterEntry(fakePath('timeout', 'qoder'), ['m1', 'm2']),
    codebuddy: adapterEntry(fakePath('ok', 'codebuddy'), ['m1']),
  }));
  const run = await runTask({ task: 'fix it', cwd: workspace(), mode: 'write', order: ['qoder', 'codebuddy'], timeoutSec: 1 });

  assert.equal(run.status, 'failed');
  assert.equal(run.attempts.length, 1);
  assert.equal(run.attempts[0].error.kind, 'timeout');
  assert.equal(run.attempts[0].error.timedOut, true);
  assert.ok(run.attempts[0].evidence.changedDuringRun.includes('partial.txt'));
  assert.equal(run.error.kind, 'timeout');
  assert.equal(run.error.fallbackStopped, true);
  assert.ok(!run.attempts.some((a) => a.adapter === 'codebuddy'));
});

test('a failed verify stops the run even when workspace snapshots look unchanged', async () => {
  resetHome();
  writeConfig(baseAdapters({
    qoder: adapterEntry(fakePath('ok', 'qoder'), ['m1']),
    codebuddy: adapterEntry(fakePath('ok', 'codebuddy'), ['m1']),
  }));
  const run = await runTask({
    task: 'fix it',
    cwd: workspace(),
    mode: 'write',
    order: ['qoder', 'codebuddy'],
    verify: ['node -e process.exit(3)'],
  });

  assert.equal(run.status, 'failed');
  assert.equal(run.attempts.length, 1);
  assert.equal(run.attempts[0].verify.length, 1);
  assert.equal(run.attempts[0].verify[0].ok, false);
  assert.equal(run.attempts[0].verify[0].code, 3);
  assert.equal(run.attempts[0].error.kind, 'verify');
  assert.deepEqual(run.attempts[0].evidence.changedDuringRun, []);
  assert.equal(run.attempts[0].evidence.contentChanged, false);
  assert.equal(run.error.kind, 'verify');
  assert.equal(run.error.fallbackStopped, true);
  assert.match(run.error.message, /cannot prove/i);
});

test('a quota failure no longer retries another model of the same adapter', async () => {
  resetHome();
  writeConfig(baseAdapters({
    qoder: adapterEntry(fakePath('quota', 'qoder'), ['m1', 'm2']),
    codebuddy: adapterEntry(fakePath('ok', 'codebuddy'), ['m1']),
  }));
  const run = await runTask({ task: 'fix it', cwd: workspace(), mode: 'write', order: ['qoder', 'codebuddy'] });

  assert.equal(run.status, 'failed');
  assert.equal(run.attempts.length, 1);
  assert.equal(run.attempts[0].error.kind, 'quota');
  assert.equal(run.error.fallbackStopped, true);
});

test('an unavailable invocation (CLI never launched) still falls back', async () => {
  resetHome();
  const selfDeleting = fakePath('selfdelete', 'opencode');
  writeConfig(baseAdapters({
    opencode: adapterEntry(selfDeleting, ['m1']),
    codebuddy: adapterEntry(fakePath('ok', 'codebuddy'), ['m1']),
  }));

  // The fake opencode binary deletes itself during the --version probe. Block
  // the real-install fallbacks so the attempt resolves as unavailable.
  const emptyDir = tempDir('ab-p0-empty-');
  const saved = {
    APPDATA: process.env.APPDATA,
    OPENCODE_BIN: process.env.OPENCODE_BIN,
    PATH: process.env.PATH,
  };
  process.env.APPDATA = emptyDir;
  process.env.OPENCODE_BIN = path.join(emptyDir, 'missing-opencode.exe');
  process.env.PATH = '';
  let run;
  try {
    run = await runTask({ task: 'fix it', cwd: workspace(), mode: 'write', order: ['opencode', 'codebuddy'] });
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }

  assert.equal(run.status, 'succeeded', JSON.stringify(run.error));
  assert.equal(run.attempts.length, 2);
  assert.equal(run.attempts[0].adapter, 'opencode');
  assert.equal(run.attempts[0].status, 'failed');
  assert.equal(run.attempts[0].error.kind, 'env');
  assert.equal(run.attempts[1].adapter, 'codebuddy');
  assert.equal(run.attempts[1].status, 'ok');
  assert.equal(run.result.adapter, 'codebuddy');
  assert.equal(run.error, null);
});

test('write runs serialize per workspace across different AGENT_BRIDGE_HOME values', { skip: process.platform !== 'win32' }, async () => {
  resetHome();
  const ws = workspace();
  const home2 = tempDir('ab-p0-home2-');
  const release = await acquireWorkspaceWriteLock(ws);
  try {
    const child = await runCli(
      ['run', '--task', 'blocked write', '--cwd', ws, '--json'],
      { ...process.env, AGENT_BRIDGE_HOME: home2 },
    );
    assert.notEqual(child.code, 0, child.stderr);
    let run;
    try {
      run = JSON.parse(child.stdout);
    } catch {
      assert.fail(`child did not print run JSON: ${child.stdout}\n${child.stderr}`);
    }
    assert.equal(run.status, 'failed');
    assert.equal(run.error.kind, 'busy');
    assert.match(run.error.message, /Workspace write lock busy/i);
    assert.equal(
      fs.existsSync(path.join(home2, 'run.lock')),
      false,
      'host lock must be released after a workspace-lock busy result',
    );
    await assert.rejects(acquireWorkspaceWriteLock(ws), (error) => error?.code === 'WORKSPACE_BUSY');
  } finally {
    await release();
  }
  const again = await acquireWorkspaceWriteLock(ws);
  await again();
});

test('workspace lock canonicalizes Windows path case and trailing separators', { skip: process.platform !== 'win32' }, async () => {
  const root = tempDir('ab-p0-case-');
  const dir = path.join(root, 'LockCase');
  fs.mkdirSync(dir);
  const release = await acquireWorkspaceWriteLock(dir);
  try {
    await assert.rejects(
      acquireWorkspaceWriteLock(path.join(root, 'lockcase')),
      (error) => error?.code === 'WORKSPACE_BUSY',
    );
    await assert.rejects(
      acquireWorkspaceWriteLock(`${dir}${path.sep}`),
      (error) => error?.code === 'WORKSPACE_BUSY',
    );
  } finally {
    await release();
  }
  const again = await acquireWorkspaceWriteLock(path.join(root, 'lockcase'));
  await again();
});

test('the POSIX lock helper is exclusive and release is awaited', async () => {
  const ws = workspace();
  const release = await acquireWorkspaceWriteLock(ws, { platform: 'posix' });
  try {
    await assert.rejects(
      acquireWorkspaceWriteLock(ws, { platform: 'posix' }),
      (error) => error?.code === 'WORKSPACE_BUSY',
    );
  } finally {
    await release();
  }
  const again = await acquireWorkspaceWriteLock(ws, { platform: 'posix' });
  await again();
});

test('read runs do not take the workspace write lock', async () => {
  resetHome();
  writeConfig(baseAdapters({
    codebuddy: adapterEntry(fakePath('ok', 'codebuddy'), ['m1']),
  }));
  const ws = workspace();
  const release = await acquireWorkspaceWriteLock(ws);
  try {
    const run = await runTask({ task: 'review', cwd: ws, mode: 'read', order: ['codebuddy'] });
    assert.equal(run.status, 'succeeded', JSON.stringify(run.error));
    assert.equal(run.result.adapter, 'codebuddy');
  } finally {
    await release();
  }
});
