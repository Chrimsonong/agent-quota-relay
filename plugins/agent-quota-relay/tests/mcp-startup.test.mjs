import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

test('a detached worker that exits before recording a run remains queryable', { timeout: 15_000 }, async (t) => {
  const scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'ab-startup-'));
  const work = path.join(scratch, 'work');
  await fs.mkdir(work);
  for (const dir of ['server', 'src']) {
    await fs.cp(path.join(root, dir), path.join(scratch, dir), { recursive: true });
  }
  await fs.mkdir(path.join(scratch, 'bin'));
  await fs.writeFile(path.join(scratch, 'bin', 'agent-bridge.mjs'), `
    import fs from 'node:fs';
    import path from 'node:path';
    const file = process.argv[process.argv.indexOf('--request-file') + 1];
    const request = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (request.task === 'startup fixture') {
      process.stderr.write('synthetic worker diagnostic');
      process.exitCode = 19;
    } else {
      const run = { id: request.id, request, status: request.task, attempts: [] };
      fs.writeFileSync(path.join(path.dirname(file), 'run.json'), JSON.stringify(run));
    }
  `);
  const child = spawn(process.execPath, [path.join(scratch, 'server', 'mcp-server.mjs')], {
    stdio: ['pipe', 'pipe', 'ignore'],
    env: { ...process.env, AGENT_BRIDGE_HOST: 'opencode', AGENT_BRIDGE_HOME: path.join(scratch, 'state') },
  });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const responses = lines[Symbol.asyncIterator]();
  t.after(async () => {
    child.kill();
    await closed;
    await fs.rm(scratch, { recursive: true, force: true });
  });

  let id = 0;
  async function request(method, params) {
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: ++id, method, params }) + '\n');
    const reply = JSON.parse((await responses.next()).value);
    assert.equal(reply.id, id);
    assert.equal(reply.error, undefined);
    return reply.result;
  }
  async function call(name, args) {
    const result = await request('tools/call', { name, arguments: args });
    return JSON.parse(result.content[0].text);
  }

  await request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'startup-test', version: '1' } });
  const conflict = await request('tools/call', {
    name: 'bridge_run',
    arguments: { cwd: scratch, task: 'overlap fixture', mode: 'read' },
  });
  assert.equal(conflict.isError, true);
  assert.match(conflict.content[0].text, /AGENT_BRIDGE_HOME must be separate/);
  await assert.rejects(fs.access(path.join(scratch, 'state', 'runs')), { code: 'ENOENT' });
  const run = await call('bridge_run', { cwd: work, task: 'startup fixture', mode: 'read', wait_seconds: 0 });
  const waited = await call('bridge_wait', { run_id: run.run_id, wait_seconds: 5 });
  const report = await call('bridge_report', { run_id: run.run_id });
  for (const result of [waited, report]) {
    assert.equal(result.run_id, run.run_id);
    assert.equal(result.status, 'failed');
    assert.equal(result.error.kind, 'worker_start');
    assert.match(result.error.message, /19/);
  }
  assert.equal(await fs.readFile(path.join(report.logs, 'worker.stderr.log'), 'utf8'), 'synthetic worker diagnostic');
  assert.doesNotMatch(JSON.stringify(report), /synthetic worker diagnostic/);

  const interrupted = await call('bridge_run', { cwd: work, task: 'running', mode: 'read', wait_seconds: 5 });
  assert.equal(interrupted.status, 'interrupted');
  assert.equal(interrupted.error.kind, 'interrupted');
  const successful = await call('bridge_run', { cwd: work, task: 'succeeded', mode: 'read', wait_seconds: 5 });
  assert.equal(successful.status, 'succeeded');
  assert.equal((await call('bridge_report', { run_id: successful.run_id })).status, 'succeeded');

  const stage = { id: 'tests', baseline: 'a'.repeat(40), handoff: 'Implementation accepted.' };
  const staged = await call('bridge_run', { cwd: work, task: 'succeeded', verify: ['git diff --check'], stage, wait_seconds: 5 });
  assert.equal(staged.status, 'succeeded');
  assert.deepEqual(staged.stage, stage, 'stage metadata must reach the worker and return through the MCP response');
  assert.deepEqual((await call('bridge_report', { run_id: staged.run_id })).stage, stage);
  const invalidStage = await request('tools/call', {
    name: 'bridge_run', arguments: { cwd: work, task: 'succeeded', stage: { ...stage, baseline: 'HEAD' } },
  });
  assert.equal(invalidStage.isError, true);

  const before = await call('bridge_config', { action: 'get' });
  assert.equal(before.host, 'opencode');
  const saved = await call('bridge_config', {
    action: 'set_models', adapter: 'codebuddy', mode: 'write', models: [' custom-model ', 'custom-model'],
  });
  assert.deepEqual(saved.models, ['custom-model']);
  const invalid = await request('tools/call', {
    name: 'bridge_config',
    arguments: { action: 'set_models', adapter: 'codebuddy', mode: 'write', models: ['--flag'] },
  });
  assert.equal(invalid.isError, true);
  const after = await call('bridge_config', { action: 'get' });
  assert.deepEqual(after.adapters.codebuddy.models.write, ['custom-model']);
  assert.deepEqual(after.adapters.codebuddy.models.read, before.adapters.codebuddy.models.read);
});
