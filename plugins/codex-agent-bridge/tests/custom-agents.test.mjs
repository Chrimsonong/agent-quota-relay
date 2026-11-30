import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const root = path.dirname(testsDir);
const acpFixture = path.join(testsDir, 'fixtures', 'opencode-acp-agent.mjs');
const cliFixture = path.join(testsDir, 'fixtures', 'bridge-result-agent.mjs');
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-custom-agents-'));
const registryPath = path.join(home, 'registry.json');
const bridgeHome = path.join(home, 'bridge');
const workspace = path.join(home, 'workspace');
fs.mkdirSync(workspace);
process.env.AGENT_BRIDGE_REGISTRY = registryPath;
process.env.AGENT_BRIDGE_HOME = bridgeHome;
process.env.AGENT_BRIDGE_HOST = 'codex';

const { saveAgentDefinition } = await import('../src/registry.mjs');
const { buildInvocation, executeInvocation } = await import('../src/adapters.mjs');
const { loadConfig } = await import('../src/config.mjs');
const { runTask } = await import('../src/runner.mjs');

const acpDefinition = {
  id: 'custom-acp',
  label: 'Custom ACP',
  transport: 'acp',
  command: [process.execPath, acpFixture, 'acp'],
  models: { write: ['provider/model'], read: ['provider/model'], smoke: ['provider/model'] },
  capabilities: { read: true, write: true },
  acp: { modelOptionId: 'model' },
};
const cliDefinition = {
  id: 'custom-cli',
  label: 'Custom CLI',
  transport: 'cli',
  command: [process.execPath, cliFixture],
  stdin: 'prompt',
  models: { write: ['model-a'], read: ['model-a'], smoke: ['model-a'] },
  capabilities: { read: true, write: true },
  cli: { args: ['--mode', '{{mode}}', '--model', '{{model}}'], output: { profile: 'bridge-result-v1' } },
};

test.after(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

test('registered ACP agent runs without OpenCode-specific effort or mode options', async () => {
  saveAgentDefinition(acpDefinition);
  const config = loadConfig();
  const cwd = path.join(home, 'acp-workspace');
  fs.mkdirSync(cwd);
  const invocation = buildInvocation('custom-acp', { config, mode: 'write', model: 'provider/model', cwd, prompt: 'test' });
  assert.equal(invocation.transport, 'acp');
  assert.deepEqual(invocation.args, [acpFixture, 'acp']);
  const previousScenario = process.env.FAKE_ACP_SCENARIO;
  const previousLog = process.env.FAKE_ACP_LOG;
  process.env.FAKE_ACP_SCENARIO = 'success';
  process.env.FAKE_ACP_LOG = path.join(home, 'acp-calls.jsonl');
  try {
    const { proc, result } = await executeInvocation(invocation, {
      cwd, prompt: 'test', model: 'provider/model', mode: 'write', timeoutMs: 5000, maxOutputBytes: 1024 * 1024,
    });
    assert.equal(proc.code, 0);
    assert.equal(result.ok, true, result.error?.message);
    assert.equal(result.text, 'hello\nworld');
    assert.equal(result.meta.transport, 'acp');
    const calls = fs.readFileSync(process.env.FAKE_ACP_LOG, 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
    const methods = calls.filter((entry) => entry.direction === 'receive' && entry.message.method).map((entry) => entry.message.method);
    assert.deepEqual(methods, ['initialize', 'session/new', 'session/set_config_option', 'session/prompt']);
  } finally {
    if (previousScenario === undefined) delete process.env.FAKE_ACP_SCENARIO;
    else process.env.FAKE_ACP_SCENARIO = previousScenario;
    if (previousLog === undefined) delete process.env.FAKE_ACP_LOG;
    else process.env.FAKE_ACP_LOG = previousLog;
  }
});

test('registered CLI agent sends prompt on stdin and parses bridge-result-v1', async () => {
  saveAgentDefinition(cliDefinition);
  const config = loadConfig();
  const cwd = path.join(home, 'cli-workspace');
  fs.mkdirSync(cwd);
  const invocation = buildInvocation('custom-cli', { config, mode: 'write', model: 'model-a', cwd, prompt: 'PROMPT_SENTINEL' });
  assert.equal(invocation.transport, 'cli');
  assert.ok(!invocation.args.includes('PROMPT_SENTINEL'));
  assert.deepEqual(invocation.args, [cliFixture, '--mode', 'write', '--model', 'model-a']);
  const { proc, result } = await executeInvocation(invocation, {
    cwd, prompt: 'PROMPT_SENTINEL', stdin: 'PROMPT_SENTINEL', model: 'model-a', mode: 'write', timeoutMs: 5000, maxOutputBytes: 1024 * 1024,
  });
  assert.equal(proc.code, 0);
  assert.equal(result.ok, true, result.error?.message);
  assert.equal(result.text, 'cli report');
  assert.equal(result.sessionId, 'ses_fake_cli');
  assert.equal(result.meta.transport, 'cli');
  assert.equal(result.meta.profile, 'bridge-result-v1');
  assert.equal(fs.readFileSync(path.join(cwd, 'cli-result.txt'), 'utf8'), 'CLI runner result\n');
});

test('custom ACP and CLI agents complete runner verification, evidence, ledger and run.json', async () => {
  saveAgentDefinition(acpDefinition);
  saveAgentDefinition(cliDefinition);
  fs.writeFileSync(path.join(workspace, 'verify.mjs'), [
    "import fs from 'node:fs';",
    "const file = process.argv[2];",
    "const expected = file === 'acp-result.txt' ? 'ACP runner result\\n' : 'CLI runner result\\n';",
    "if (fs.readFileSync(file, 'utf8') !== expected) process.exit(1);",
  ].join('\n'));
  for (const [adapter, file, scenario] of [['custom-acp', 'acp-result.txt', 'runner-write'], ['custom-cli', 'cli-result.txt', null]]) {
    const previousScenario = process.env.FAKE_ACP_SCENARIO;
    const previousLog = process.env.FAKE_ACP_LOG;
    if (scenario) process.env.FAKE_ACP_SCENARIO = scenario;
    process.env.FAKE_ACP_LOG = path.join(home, `${adapter}-calls.jsonl`);
    try {
      const run = await runTask({
        id: `run-${adapter}`,
        task: `Create ${file}.`,
        cwd: workspace,
        mode: 'write',
        verify: ['node verify.mjs ' + file],
        adapter,
      });
      assert.equal(run.status, 'succeeded', JSON.stringify(run.error));
      assert.equal(run.attempts.length, 1);
      assert.equal(run.attempts[0].result.meta.transport, adapter === 'custom-acp' ? 'acp' : 'cli');
      assert.equal(run.attempts[0].verify[0].ok, true);
      assert.ok(run.attempts[0].evidence.changedDuringRun.includes(file));
      const stored = JSON.parse(fs.readFileSync(path.join(bridgeHome, 'runs', `run-${adapter}`, 'run.json'), 'utf8'));
      assert.equal(stored.status, 'succeeded');
    } finally {
      if (previousScenario === undefined) delete process.env.FAKE_ACP_SCENARIO;
      else process.env.FAKE_ACP_SCENARIO = previousScenario;
      if (previousLog === undefined) delete process.env.FAKE_ACP_LOG;
      else process.env.FAKE_ACP_LOG = previousLog;
    }
  }
  const ledger = fs.readFileSync(path.join(bridgeHome, 'ledger.jsonl'), 'utf8').trim().split(/\r?\n/).map((line) => JSON.parse(line));
  assert.equal(ledger.length, 2);
  assert.deepEqual(ledger.map((entry) => entry.adapter), ['custom-acp', 'custom-cli']);
});
