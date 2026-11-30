import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-registry-test-'));
const registryPath = path.join(root, 'registry.json');
const bridgeHome = path.join(root, 'bridge-home');
process.env.AGENT_BRIDGE_REGISTRY = registryPath;
process.env.AGENT_BRIDGE_HOME = bridgeHome;
process.env.AGENT_BRIDGE_HOST = 'codex';

const registry = await import('../src/registry.mjs');
const configModule = await import('../src/config.mjs');

const agentDefinition = {
  id: 'my-acp',
  label: 'My ACP Agent',
  transport: 'acp',
  command: ['node', 'agent.mjs', 'acp'],
  models: { write: ['provider/model'], read: ['provider/model'], smoke: ['provider/model'] },
  capabilities: { read: true, write: true },
  acp: { modelOptionId: 'model' },
};

const cliDefinition = {
  id: 'my-cli',
  label: 'My CLI Agent',
  transport: 'cli',
  command: ['node', 'cli.mjs'],
  args: ['--model', '{{model}}'],
  stdin: 'prompt',
  models: { write: ['model-a'], smoke: ['model-a'] },
  capabilities: { read: false, write: true },
  cli: { args: ['--model', '{{model}}'], output: { profile: 'bridge-result-v1' } },
};

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

test('registry validates and atomically saves ACP, CLI and controller definitions', () => {
  const acp = registry.saveAgentDefinition(agentDefinition);
  const cli = registry.saveAgentDefinition(cliDefinition);
  const controller = registry.saveControllerDefinition({ id: 'my-editor', label: 'My Editor', bridgeHome: path.join(root, 'editor-state') });
  assert.equal(acp.transport, 'acp');
  assert.equal(acp.permissions, 'workspace-v1');
  assert.equal(cli.permissions, 'agent-managed');
  assert.equal(cli.stdin, 'prompt');
  assert.equal(controller.kind, 'custom');
  const loaded = registry.loadRegistry();
  assert.deepEqual(Object.keys(loaded.agents), ['my-acp', 'my-cli']);
  assert.deepEqual(Object.keys(loaded.controllers), ['my-editor']);
  assert.equal(JSON.parse(fs.readFileSync(registryPath, 'utf8')).version, 1);
});

test('invalid definitions and credential-shaped fields fail closed', () => {
  assert.throws(() => registry.saveAgentDefinition({ ...agentDefinition, id: 'Bad ID' }), /lowercase letters/);
  assert.throws(() => registry.saveAgentDefinition({ ...agentDefinition, id: 'constructor' }), /reserved/);
  assert.throws(() => registry.saveAgentDefinition({ ...agentDefinition, id: 'bad-transport', transport: 'http' }), /transport/);
  assert.throws(() => registry.saveAgentDefinition({ ...agentDefinition, id: 'bad-command', command: [] }), /command/);
  assert.throws(() => registry.saveAgentDefinition({ ...agentDefinition, id: 'bad-cli', transport: 'cli', stdin: 'prompt', cli: { args: ['{{prompt}}'] } }), /cannot contain/);
  assert.throws(() => registry.saveAgentDefinition({ ...agentDefinition, id: 'missing-prompt', transport: 'cli', stdin: null, cli: { args: ['--flag'] } }), /must contain/);
  assert.throws(() => registry.saveAgentDefinition({ ...agentDefinition, id: 'secret-agent', apiKey: 'sk-secret' }), /credentials/);
  assert.throws(() => registry.saveAgentDefinition({ ...agentDefinition, id: 'secret-arg', command: ['node', 'agent.mjs', '--api-key=sk-1234567890'] }), /credentials/);
  assert.throws(() => registry.saveControllerDefinition({ id: 'bad-home', bridgeHome: 'relative/path' }), /absolute path|valid string/);
});

test('whitespace-padded ids are normalized and save APIs return the saved definition', () => {
  const saved = registry.saveAgentDefinition({ ...agentDefinition, id: ' Spaced-ID ' });
  assert.equal(saved.id, 'spaced-id');
  const controller = registry.saveControllerDefinition({ id: ' Spaced-Editor ', bridgeHome: path.join(root, 'spaced-editor') });
  assert.equal(controller.id, 'spaced-editor');
  registry.removeAgentDefinition('spaced-id');
  registry.removeControllerDefinition('spaced-editor');
});

test('host config merges built-ins, registry agents and host overrides in order', () => {
  fs.mkdirSync(bridgeHome, { recursive: true });
  fs.writeFileSync(path.join(bridgeHome, 'config.json'), JSON.stringify({
    adapters: {
      'my-acp': { enabled: false, models: { write: ['host/model'] } },
    },
  }, null, 2));
  const config = configModule.loadConfig();
  assert.ok(configModule.agentIds(config).includes('my-acp'));
  assert.ok(configModule.agentIds(config).includes('my-cli'));
  assert.equal(config.adapters['my-acp'].enabled, false);
  assert.deepEqual(config.adapters['my-acp'].models.write, ['host/model']);
  assert.equal(config.adapters['my-cli'].transport, 'cli');
  assert.deepEqual(config.order.slice(-2), ['my-acp', 'my-cli']);
  assert.equal(config.registry.enabled, true);
  assert.equal(config.registry.path, registryPath);
});

test('dynamic order and model saves accept registered agent ids', () => {
  const order = configModule.saveOrder(['my-cli', 'my-acp']);
  assert.deepEqual(order.slice(0, 2), ['my-cli', 'my-acp']);
  const models = configModule.saveModels('my-cli', 'write', ['model-b']);
  assert.deepEqual(models, ['model-b']);
  assert.throws(() => configModule.saveModels('missing-agent', 'write', ['m']), /known agent/);
});

test('registry disable removes custom agents from effective config without deleting definitions', () => {
  registry.setRegistryEnabled(false);
  const config = configModule.loadConfig();
  assert.equal(config.adapters['my-acp'], undefined);
  assert.equal(config.adapters['my-cli'], undefined);
  assert.equal(config.registry.enabled, false);
  assert.ok(registry.loadRegistry().agents['my-acp']);
  registry.setRegistryEnabled(true);
  assert.ok(configModule.loadConfig().adapters['my-acp']);
});

test('remove operations delete only registry entries and keep host history paths intact', () => {
  registry.removeAgentDefinition('my-cli');
  registry.removeControllerDefinition('my-editor');
  const loaded = registry.loadRegistry();
  assert.equal(loaded.agents['my-cli'], undefined);
  assert.equal(loaded.controllers['my-editor'], undefined);
  assert.ok(loaded.agents['my-acp']);
  assert.ok(fs.existsSync(bridgeHome));
});
