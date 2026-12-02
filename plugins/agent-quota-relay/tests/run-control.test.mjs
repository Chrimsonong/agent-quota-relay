import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as wait } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-stop-'));
const home = path.join(scratch, 'state');
const workspace = path.join(scratch, 'checkout');
fs.mkdirSync(home);
fs.mkdirSync(workspace);
process.env.AGENT_BRIDGE_HOME = home;
const via = fileURLToPath(new URL('./fixtures/stop-tree-agent.mjs', import.meta.url));
fs.writeFileSync(path.join(home, 'config.json'), JSON.stringify({ adapters: { codebuddy: { bin: via } } }));

const { bridgePaths } = await import('../src/config.mjs');
const { startLocalConsole } = await import('../server/local-console.mjs');
const { readRun, runTask, cancelRun, isTerminal } = await import('../src/runner.mjs');
const { isPidAlive, stopProcessTree } = await import('../src/util.mjs');
const { workspaceRecoveryPath } = await import('../src/workspace-lock.mjs');

test.after(() => {
  fs.rmSync(workspaceRecoveryPath(workspace), { force: true });
  fs.rmSync(scratch, { recursive: true, force: true });
});

function prepare(id, controlled = true) {
  const { runDir, runFile } = bridgePaths(id);
  fs.mkdirSync(runDir, { recursive: true });
  fs.writeFileSync(runFile, JSON.stringify({ id, status: 'starting', controlVersion: controlled ? 1 : undefined }));
}

function run(id) {
  return runTask({
    id, cwd: workspace, task: 'Run the fixture.', mode: 'write', adapter: 'codebuddy',
    verify: ['node -e "process.exit(0)"'], force: true, timeoutSec: 30,
  });
}

test('a starting run can be stopped once, before launching any process', async () => {
  const id = 'run-pre-start';
  prepare(id);
  const first = await cancelRun(id);
  assert.equal(first.requested, true);
  assert.equal((await cancelRun(id)).requestedAt, first.requestedAt);
  assert.equal((await readRun(id)).stop.state, 'requested');
  const stopped = await run(id);
  assert.equal(stopped.status, 'cancelled');
  assert.equal(stopped.attempts.length, 0);
  assert.equal((await cancelRun(id)).requested, false);
  assert.equal(isTerminal(await readRun(id)), true);
  assert.equal(await cancelRun('../other'), null);
  prepare('run-old', false);
  assert.equal((await cancelRun('run-old')).supported, false);
});

test('console shows progress and the stop request ends a real parent and child writer', { timeout: 45_000 }, async (t) => {
  const id = 'run-process-tree';
  prepare(id);
  const local = await startLocalConsole({ hosts: [{ id: 'fixture', host: 'fixture', bridgeHome: home, label: 'Fixture' }] });
  t.after(() => local.close());
  const token = new URLSearchParams(new URL(local.url).hash.slice(1)).get('token');
  const route = `${local.origin}/api/hosts/fixture/runs/${id}`;
  const auth = { Authorization: `Bearer ${token}` };
  const processLog = path.join(workspace, 'processes.json');
  const file = path.join(workspace, 'partial.txt');
  const running = run(id);
  t.after(async () => { await cancelRun(id); await running; });
  const expires = Date.now() + 20_000;
  let active;
  do {
    await wait(100);
    active = await readRun(id);
  } while (Date.now() < expires && (!active?.progress?.lastActivityAt || !fs.existsSync(file)));
  assert.ok(fs.existsSync(file), 'fixture must write before stopping');
  const pids = JSON.parse(fs.readFileSync(processLog, 'utf8'));
  assert.ok(pids.every(isPidAlive));
  const detail = await (await fetch(route, { headers: auth })).json();
  assert.equal(detail.canCancel, true);
  assert.equal(detail.progress.phase, 'execution');
  assert.ok(detail.progress.lastActivityAt);
  assert.ok(Date.parse(detail.progress.deadlineAt) > Date.now());
  assert.equal((await fetch(`${route}/cancel`, { method: 'POST', headers: auth })).status, 403);
  const response = await fetch(`${route}/cancel`, { method: 'POST', headers: { ...auth, Origin: local.origin } });
  assert.equal(response.status, 200);
  assert.equal((await response.json()).requested, true);
  const stopped = await running;
  assert.equal(stopped.status, 'cancelled', JSON.stringify(stopped.stop));
  assert.equal(stopped.stop.state, 'confirmed');
  assert.ok(stopped.evidence.summary.changedDuringRun.includes('partial.txt'));
  assert.ok(pids.every((pid) => !isPidAlive(pid)));
  const snapshot = fs.readFileSync(file, 'utf8');
  await wait(300);
  assert.equal(fs.readFileSync(file, 'utf8'), snapshot);
  assert.equal(fs.existsSync(workspaceRecoveryPath(workspace)), false);
  const final = await (await fetch(route, { headers: auth })).json();
  assert.equal(final.stopState, 'confirmed');
  assert.equal(final.canCancel, false);
});

test('an unresolved workspace guard blocks a new write before an adapter starts', async () => {
  const guard = workspaceRecoveryPath(workspace);
  fs.writeFileSync(guard, '{ "runId": "different-host-interrupted" }');
  try {
    const blocked = await run('run-blocked-handoff');
    assert.equal(blocked.status, 'failed');
    assert.equal(blocked.error.kind, 'workspace_recovery');
    assert.equal(blocked.attempts.length, 0);
  } finally {
    fs.rmSync(guard);
  }
});

test('stop also ends a running verification command and skips subsequent verification', { timeout: 35_000 }, async (t) => {
  const id = 'run-verification-stop';
  const file = path.join(workspace, 'verification-started.txt');
  const script = path.join(workspace, 'verification-fixture.mjs');
  fs.writeFileSync(script, "import fs from 'node:fs'; fs.writeFileSync('verification-started.txt', 'ready'); setTimeout(() => {}, 20000);");
  prepare(id);
  const running = runTask({
    id, cwd: workspace, task: 'Run the verification fixture.', mode: 'write', adapter: 'codebuddy', force: true,
    verify: [
      'node verification-fixture.mjs',
      `node -e "require('node:fs').writeFileSync('extra-verification.txt','unexpected')"`,
    ],
  });
  t.after(async () => { await cancelRun(id); await running; fs.rmSync(script, { force: true }); });
  const expires = Date.now() + 15_000;
  while (!fs.existsSync(file) && Date.now() < expires) await wait(100);
  const active = await readRun(id);
  assert.ok(fs.existsSync(file), `verification must start (${active.status}: ${active.error?.message || 'waiting'})`);
  assert.equal((await readRun(id)).progress.phase, 'verification');
  await cancelRun(id);
  const stopped = await running;
  assert.equal(stopped.status, 'cancelled');
  assert.equal(stopped.attempts[0].verify.length, 1);
  assert.equal(stopped.attempts[0].verify[0].ok, false);
  assert.equal(fs.existsSync(path.join(workspace, 'extra-verification.txt')), false);
});

test('a failed Windows tree termination keeps the recovery marker and the next write waits', {
  skip: process.platform !== 'win32', timeout: 40_000,
}, async (t) => {
  const id = 'run-unconfirmed-stop';
  const processLog = path.join(workspace, 'processes.json');
  fs.rmSync(processLog, { force: true });
  prepare(id);
  const running = run(id);
  t.after(async () => { await cancelRun(id); await running; });
  const expires = Date.now() + 15_000;
  while (!fs.existsSync(processLog) && Date.now() < expires) await wait(100);
  assert.ok(fs.existsSync(processLog), 'fixture process must start');
  const [parent, child] = JSON.parse(fs.readFileSync(processLog, 'utf8'));
  const originalSystemRoot = process.env.SystemRoot;
  const marker = workspaceRecoveryPath(workspace);
  try {
    process.env.SystemRoot = path.join(scratch, 'missing-windows-directory');
    await cancelRun(id);
    const stopped = await running;
    assert.equal(stopped.status, 'failed');
    assert.equal(stopped.error.kind, 'stop_unconfirmed');
    assert.equal(stopped.stop.recoveryFile, marker);
    assert.ok(isPidAlive(child), 'fixture child is still active after termination failure');
    const next = await run('run-after-unconfirmed-stop');
    assert.equal(next.error.kind, 'workspace_recovery');
    assert.deepEqual(next.attempts, []);
  } finally {
    if (originalSystemRoot === undefined) delete process.env.SystemRoot;
    else process.env.SystemRoot = originalSystemRoot;
    if (isPidAlive(parent)) await stopProcessTree(parent);
    fs.rmSync(marker, { force: true });
  }
});
