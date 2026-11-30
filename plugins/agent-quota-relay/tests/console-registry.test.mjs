import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-console-registry-'));
const registryPath = path.join(root, 'registry.json');
const codexHome = path.join(root, '.codex', 'agent-bridge');
const customHome = path.join(root, 'custom-state');
process.env.AGENT_BRIDGE_REGISTRY = registryPath;
process.env.AGENT_BRIDGE_HOME = codexHome;
process.env.AGENT_BRIDGE_HOST = 'codex';
process.env.USERPROFILE = root;
process.env.HOME = root;
process.env.CODEX_HOME = path.join(root, '.codex');
process.env.XDG_CONFIG_HOME = path.join(root, '.config');
process.env.CLAUDE_CONFIG_DIR = root;

const { startLocalConsole } = await import('../server/local-console.mjs');

function client(local) {
  const token = new URLSearchParams(new URL(local.url).hash.slice(1)).get('token');
  return async (route, options = {}) => {
    const { method = 'GET', body } = options;
    const response = await fetch(`${local.origin}${route}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(method !== 'GET' ? { Origin: local.origin } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, data: await response.json() };
  };
}

const agent = {
  id: 'console-agent',
  label: 'Console Agent',
  transport: 'cli',
  command: [process.execPath, '-e', 'console.log("9.9.9")'],
  stdin: 'prompt',
  models: { smoke: ['model-a'] },
  capabilities: { read: true, write: true },
  cli: { args: [], output: { profile: 'bridge-result-v1' } },
};

test.after(async () => {
  fs.rmSync(root, { recursive: true, force: true });
});

test('local console manages user registry and discovers custom controllers', async (t) => {
  const local = await startLocalConsole();
  t.after(() => local.close());
  const api = client(local);

  assert.equal((await api('/api/registry')).status, 200);
  const savedAgent = await api('/api/registry/agents', { method: 'POST', body: { definition: agent } });
  assert.equal(savedAgent.status, 200, JSON.stringify(savedAgent.data));
  assert.equal(savedAgent.data.id, 'console-agent');
  const savedController = await api('/api/registry/controllers', {
    method: 'POST', body: { definition: { id: 'custom-editor', label: 'Custom Editor', bridgeHome: customHome } },
  });
  assert.equal(savedController.status, 200, JSON.stringify(savedController.data));

  const registry = (await api('/api/registry')).data;
  assert.ok(registry.agents['console-agent']);
  assert.ok(registry.controllers['custom-editor']);
  const hosts = (await api('/api/hosts')).data.hosts;
  assert.ok(hosts.some((host) => host.id === 'custom-editor' && host.bridgeHome.toLowerCase() === customHome.toLowerCase()));

  const dashboard = (await api('/api/hosts/codex')).data;
  assert.ok(dashboard.adapters.some((item) => item.id === 'console-agent'));
  assert.ok(dashboard.settings.routing.write.includes('console-agent'));

  const invalid = await api('/api/registry/agents', {
    method: 'POST', body: { definition: { ...agent, id: 'bad agent', apiKey: 'secret' } },
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.error, 'invalid-registry');

  const disabled = await api('/api/registry/enabled', { method: 'POST', body: { enabled: false } });
  assert.equal(disabled.status, 200);
  assert.equal((await api('/api/hosts')).data.hosts.some((host) => host.id === 'custom-editor'), false);
  assert.equal((await api('/api/hosts/codex')).data.adapters.some((item) => item.id === 'console-agent'), false);

  assert.equal((await api('/api/registry/agents/console-agent', { method: 'DELETE' })).status, 200);
  assert.equal((await api('/api/registry/controllers/custom-editor', { method: 'DELETE' })).status, 200);
  assert.equal((await api('/api/registry')).data.agents['console-agent'], undefined);
});
