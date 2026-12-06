import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Regression tests for the fixes made after the 2026-12-06 review.
//
// The bridge resolves AGENT_BRIDGE_HOME when its modules are first imported, so
// the environment is pinned once here and every test shares this sandbox. Tests
// that need different content (config, registry entries, cwd) write it in place;
// they run sequentially, so later tests can rely on that.

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-review-'));
const HOME = path.join(ROOT, 'home');
fs.mkdirSync(HOME, { recursive: true });
test.after(() => fs.rmSync(ROOT, { recursive: true, force: true }));
Object.assign(process.env, {
  AGENT_BRIDGE_HOME: HOME,
  AGENT_BRIDGE_REGISTRY: path.join(ROOT, 'registry.json'),
  AGENT_BRIDGE_HOST: 'codex',
});

const SRC = new URL('../src/', import.meta.url);
const FIXTURES = new URL('./fixtures/', import.meta.url);
const SERVER = fileURLToPath(new URL('../server/mcp-server.mjs', import.meta.url));
const CONFIG_FILE = path.join(HOME, 'config.json');

const load = (rel) => import(new URL(rel, SRC).href);

const { saveAgentDefinition } = await load('registry.mjs');
const { runTask, readRun, captureEvidence, compareEvidence } = await load('runner.mjs');
const { loadConfig } = await load('config.mjs');
const { parseInvocationOutput, ADAPTERS } = await load('adapters.mjs');
const { decideAcpPermission } = await load('workspace-permission.mjs');

function workDir(name) {
  const dir = path.join(ROOT, name);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test('an unrecognised mode fails instead of silently running as write', async () => {
  const cwd = workDir('mode');
  for (const [index, mode] of ['read-only', '', null, false, 0, ['read']].entries()) {
    const id = `invalid-mode-${index}`;
    const run = await runTask({ id, task: 'review only', cwd, mode });
    assert.equal(run.status, 'failed');
    assert.equal(run.error.kind, 'input');
    assert.match(run.error.message, /"read" or "write"/);
    assert.deepEqual(run.attempts, []);
    assert.deepEqual(await readRun(id), run);
  }
});

test('an agent that declares write:false is skipped for a write run', async () => {
  const cwd = workDir('write-capability');
  saveAgentDefinition({
    id: 'read-only-agent',
    label: 'Read only',
    transport: 'cli',
    command: [process.execPath, fileURLToPath(new URL('bridge-result-agent.mjs', FIXTURES))],
    stdin: 'prompt',
    models: { write: ['m'], read: ['m'], smoke: ['m'] },
    capabilities: { read: true, write: false },
    cli: { args: ['--mode', '{{mode}}'], output: { profile: 'bridge-result-v1' } },
  });
  const run = await runTask({ task: 'must not write', cwd, mode: 'write', adapter: 'read-only-agent', verify: ['node --version'] });
  assert.equal(run.attempts.length, 0);
  assert.ok(
    run.skipped.some((entry) => entry.adapter === 'read-only-agent' && /write tasks/.test(entry.reason)),
    `skipped=${JSON.stringify(run.skipped)}`,
  );
  assert.equal(fs.existsSync(path.join(cwd, 'cli-result.txt')), false);
});

test('a Copilot result emitted before a timeout is not a success', async () => {
  const result = await parseInvocationOutput('copilot', {
    model: 'auto',
    mode: 'read',
    code: -1,
    timedOut: true,
    durationMs: 1000,
    stdout: JSON.stringify({ type: 'result', exitCode: 0, sessionId: 's' }),
    stderr: '',
    spawnError: false,
  });
  assert.equal(result.ok, false);
  assert.equal(result.timedOut, true);
  assert.equal(result.error.kind, 'timeout');
});

test('Copilot timeout takes precedence over a simultaneous auth or quota event', async () => {
  for (const statusCode of [401, 403, 429]) {
    const result = await parseInvocationOutput('copilot', {
      model: 'auto', mode: 'read', code: -1, timedOut: true, durationMs: 1000, stderr: '',
      stdout: JSON.stringify({ type: 'session.error', data: { statusCode } }),
    });
    assert.equal(result.ok, false);
    assert.equal(result.error.kind, 'timeout');
  }
});

test('editing an already-untracked file is reported as a change during the run', () => {
  const before = { git: true, changedFiles: ['draft.txt'], diffHash: 'same', untracked: { 'draft.txt': { size: 5, mtimeMs: 1 } } };
  const after = { git: true, changedFiles: ['draft.txt'], diffHash: 'same', untracked: { 'draft.txt': { size: 9, mtimeMs: 2 } } };
  const diff = compareEvidence(before, after);
  assert.deepEqual(diff.changedDuringRun, ['draft.txt']);
  assert.equal(diff.contentChanged, true);

  const stable = compareEvidence(before, before);
  assert.deepEqual(stable.changedDuringRun, []);
  assert.equal(stable.contentChanged, false);
});

test('Git captures untracked content edits with preserved size and mtime', async () => {
  const cwd = workDir('git-evidence');
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8' });
  git('init', '-q');
  git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgsign=false', 'commit', '--allow-empty', '-qm', 'base');
  git('config', 'core.quotePath', 'true');
  const clean = await captureEvidence(cwd);
  const name = '中文.txt';
  const file = path.join(cwd, name);
  const oldTime = new Date('2026-01-01T00:00:00Z');
  fs.writeFileSync(file, 'first');
  fs.utimesSync(file, oldTime, oldTime);
  const before = await captureEvidence(cwd);
  assert.deepEqual(compareEvidence(clean, before).changedDuringRun, [name]);
  fs.writeFileSync(file, 'later');
  fs.utimesSync(file, oldTime, oldTime);
  const edited = await captureEvidence(cwd);
  assert.deepEqual(compareEvidence(before, edited).changedDuringRun, [name]);
  fs.utimesSync(file, oldTime, new Date('2026-01-02T00:00:00Z'));
  assert.equal(compareEvidence(edited, await captureEvidence(cwd)).contentChanged, false);
  fs.writeFileSync(path.join(cwd, 'tracked.txt'), 'a\n');
  git('add', 'tracked.txt');
  const small = await captureEvidence(cwd);
  fs.writeFileSync(path.join(cwd, 'tracked.txt'), 'line\n'.repeat(130_000));
  const large = await captureEvidence(cwd);
  assert.equal(compareEvidence(small, large).incomplete, true);
});

test('the MCP server frames non-ASCII and split Content-Length bodies by byte length', async () => {
  const dir = workDir('mcp-framing');
  const adapters = Object.fromEntries(['opencode', 'qoder', 'codebuddy', 'copilot', 'trae'].map((id) => [id, { enabled: false }]));
  const configFile = path.join(dir, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({ adapters }));
  const child = spawn(process.execPath, [SERVER], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: {
      ...process.env,
      AGENT_BRIDGE_HOME: dir,
      AGENT_BRIDGE_REGISTRY: path.join(dir, 'registry.json'),
    },
  });
  try {
    let buffer = Buffer.alloc(0);
    const replies = [];
    child.stdout.on('data', (chunk) => {
      buffer = Buffer.concat([buffer, chunk]);
      for (;;) {
        const newline = buffer.indexOf(0x0a);
        if (newline === -1) break;
        const line = buffer.subarray(0, newline).toString('utf8').trim();
        buffer = buffer.subarray(newline + 1);
        if (line) replies.push(JSON.parse(line));
      }
    });
    const frame = (message) => {
      const body = Buffer.from(JSON.stringify(message), 'utf8');
      return { header: Buffer.from(`Content-Length: ${body.length}\r\n\r\n`, 'latin1'), body };
    };
    const waitFor = async (count) => {
      for (let i = 0; i < 80 && replies.length < count; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    };

    const init = frame({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18' } });
    child.stdin.write(Buffer.concat([init.header, init.body]));
    await waitFor(1);

    const unicode = frame({ jsonrpc: '2.0', id: 2, method: 'ping', params: { label: '中文载荷' } });
    child.stdin.write(Buffer.concat([unicode.header, unicode.body]));
    await waitFor(2);

    const split = frame({ jsonrpc: '2.0', id: 3, method: 'ping', params: { label: '跨分片中文' } });
    const cut = split.body.indexOf(Buffer.from('跨')) + 1;
    child.stdin.write(Buffer.concat([split.header, split.body.subarray(0, cut)]));
    await new Promise((resolve) => setTimeout(resolve, 120));
    child.stdin.write(split.body.subarray(cut));
    await waitFor(3);

    assert.deepEqual(replies.map((reply) => reply.id), [1, 2, 3]);
    assert.equal(replies[0].result.serverInfo.name, 'agent-bridge');
  } finally {
    child.stdin.end();
    child.kill();
  }
});

test('an adapter-scoped timeout wins over the global policy default', async () => {
  const cwd = workDir('adapter-timeout');
  const agent = path.join(ROOT, 'slow-agent.mjs');
  fs.writeFileSync(agent, [
    "if (process.argv.includes('--version')) { console.log('1.0.0'); process.exit(0); }",
    'process.stdin.resume();',
    "process.stdin.on('end', () => setTimeout(() => console.log(JSON.stringify({ type: 'result', ok: true, text: 'late' })), 1600));",
  ].join('\n'));
  saveAgentDefinition({
    id: 'slow-agent',
    label: 'Slow',
    transport: 'cli',
    command: [process.execPath, agent],
    stdin: 'prompt',
    timeoutSec: 1,
    models: { write: ['m'], read: ['m'], smoke: ['m'] },
    capabilities: { read: true, write: true },
    cli: { args: [], output: { profile: 'bridge-result-v1' } },
  });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify({ policy: { timeoutSec: 5 } }));
  const run = await runTask({ task: 'slow', cwd, mode: 'write', adapter: 'slow-agent', verify: ['node --version'] });
  assert.equal(run.status, 'failed');
  // Wall-clock time is not asserted: after the kill the runner waits for stop
  // confirmation, which is platform-dependent and unrelated to the budget.
  assert.match(String(run.attempts[0]?.error?.message || ''), /Timed out after 1s/);
});

test('a malformed config file raises CONFIG_INVALID instead of resetting to defaults', () => {
  fs.writeFileSync(CONFIG_FILE, '{invalid json');
  assert.throws(() => loadConfig(), (error) => error.code === 'CONFIG_INVALID');
});

test('a read root on another drive is granted only to read tools', { skip: process.platform !== 'win32' }, (t) => {
  const workspace = fileURLToPath(new URL('../', import.meta.url));
  if (path.parse(workspace).root.toLowerCase() === path.parse(ROOT).root.toLowerCase()) {
    t.skip('checkout and temporary directory are on the same drive');
    return;
  }
  const readRoot = workDir('cross-drive');
  fs.writeFileSync(path.join(readRoot, 'a.txt'), 'fixture');
  const decide = (kind, readRoots = [readRoot]) => decideAcpPermission({
    workspaceRoot: workspace,
    mode: 'read',
    activeSessionId: 's',
    readRoots,
    request: {
      params: {
        sessionId: 's',
        toolCall: { toolCallId: 't', kind, rawInput: { path: path.join(readRoot, 'a.txt') } },
        options: [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'reject', kind: 'reject_once' }],
      },
    },
  });
  assert.equal(decide('read').audit.decision, 'allowed');
  assert.equal(decide('read').audit.reason, 'read-root');
  assert.equal(decide('read', []).audit.decision, 'rejected');
  assert.equal(decide('edit').audit.decision, 'rejected');
  assert.equal(decide('edit').audit.reason, 'foreign-drive');
});

test('the Copilot probe no longer claims auth from a host token the child never sees', async () => {
  const previous = process.env.GH_TOKEN;
  process.env.GH_TOKEN = 'fixture-token';
  try {
    const probe = await ADAPTERS.copilot.probeStatic({ command: process.execPath, prefixArgs: [] }, {});
    assert.equal(probe.auth, 'unknown');
    assert.ok(probe.warnings.some((warning) => /GH_TOKEN.*not passed/.test(warning)));
  } finally {
    if (previous === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = previous;
  }
});
