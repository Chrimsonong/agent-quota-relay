import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { startLocalConsole } from '../server/local-console.mjs';

const cli = fileURLToPath(new URL('../bin/agent-bridge.mjs', import.meta.url));
const exec = promisify(execFile);

function consoleClient(local) {
  const token = new URLSearchParams(new URL(local.url).hash.slice(1)).get('token');
  const auth = { Authorization: `Bearer ${token}` };
  return async (route, options = {}) => {
    const { method = 'GET', body, headers = {} } = options;
    const response = await fetch(`${local.origin}${route}`, {
      method,
      headers: { ...auth, ...(method !== 'GET' ? { Origin: local.origin } : {}),
        ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body ? JSON.stringify(body) : undefined,
    });
    return { status: response.status, data: await response.json() };
  };
}

test('local console saves isolated settings, exposes official reward entries, and never exposes balance controls', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abr-console-'));
  const rewardsFile = path.join(root, 'rewards.json');
  const originalRewardsFile = process.env.AGENT_BRIDGE_REWARDS_FILE;
  process.env.AGENT_BRIDGE_REWARDS_FILE = rewardsFile;
  const codex = path.join(root, 'codex');
  const opencode = path.join(root, 'opencode');
  const workspace = path.join(root, 'workspace');
  for (const dir of [codex, opencode, workspace]) fs.mkdirSync(dir);
  const fake = path.join(root, 'fake-codebuddy.mjs');
  fs.writeFileSync(fake, `
    import fs from 'node:fs';
    if (process.argv.includes('--version')) {
      console.log('fixture 1.0.0');
    } else {
      const model = process.argv[process.argv.indexOf('--model') + 1];
      fs.writeFileSync('proof.txt', model);
      console.log(JSON.stringify({ type: 'result', is_error: false, result: 'private task result' }));
    }
  `);
  fs.writeFileSync(path.join(workspace, 'verify.mjs'), "import fs from 'node:fs'; if (fs.readFileSync('proof.txt', 'utf8') !== 'console-fixture') process.exit(1);");
  const adapters = Object.fromEntries(['opencode', 'qoder', 'copilot', 'trae'].map((id) => [id, { enabled: false }]));
  adapters.codebuddy = { bin: fake, models: { read: ['old-read'], write: ['old-write'] } };
  const configFile = path.join(codex, 'config.json');
  fs.writeFileSync(configFile, JSON.stringify({
    adapters, preserved: { example: 'unchanged' },
    quota: { opencodeApiKey: 'legacy-secret-must-not-survive' },
  }));
  fs.writeFileSync(path.join(opencode, 'config.json'), JSON.stringify({ preferences: { lowQuotaStages: false } }));
  for (const index of [1, 2, 3]) {
    const id = `run-recommendation-${index}`;
    const dir = path.join(codex, 'runs', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'run.json'), JSON.stringify({
      id, status: 'succeeded', updatedAt: new Date().toISOString(),
      request: { mode: 'write', task: 'private task body' },
      result: { adapter: 'codebuddy', model: 'console-fixture' },
      attempts: [{
        adapter: 'codebuddy', model: 'console-fixture', status: 'ok', durationMs: index * 100,
        verify: [{ ok: true, command: 'private command', stdout: 'private evidence' }],
      }],
    }));
  }
  const local = await startLocalConsole({ hosts: [
    { id: 'codex', host: 'codex', bridgeHome: codex, label: 'Codex' },
    { id: 'opencode', host: 'opencode', bridgeHome: opencode, label: 'OpenCode' },
  ] });
  t.after(async () => {
    await local.close();
    if (originalRewardsFile === undefined) delete process.env.AGENT_BRIDGE_REWARDS_FILE;
    else process.env.AGENT_BRIDGE_REWARDS_FILE = originalRewardsFile;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const api = consoleClient(local);
  const env = { ...process.env, AGENT_BRIDGE_HOME: codex, AGENT_BRIDGE_HOST: 'codex' };

  assert.equal((await fetch(`${local.origin}/api/hosts`)).status, 401);
  assert.equal((await api('/api/hosts', { headers: { Origin: 'https://example.test' } })).status, 403);
  assert.equal((await api('/api/hosts/codex/settings', { method: 'PUT', body: {}, headers: { Origin: '' } })).status, 403);
  assert.deepEqual((await api('/api/hosts')).data.hosts.map((host) => host.id), ['codex', 'opencode']);
  const page = await fetch(`${local.origin}/`);
  assert.equal(page.status, 200);
  assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/);
  const pageText = await page.text();
  assert.match(pageText, /Agent Quota Relay/);
  assert.match(pageText, /官方领取与每日提醒/);
  assert.doesNotMatch(pageText, /刷新全部额度|查询额度|OpenCode Go API Key/);
  assert.equal((await fetch(`${local.origin}/assets/tabler.min.css`)).status, 200);

  const initial = (await api('/api/hosts/codex')).data;
  assert.equal(initial.settings.lowQuotaStages, false);
  assert.equal(initial.settings.quota, undefined);
  assert.deepEqual(initial.rewards.items.map((item) => item.id), ['workbuddy', 'trae', 'qoder']);
  assert(initial.rewards.items.every((item) => /^https:\/\//.test(item.officialUrl)));
  assert.doesNotMatch(JSON.stringify(initial), /legacy-secret-must-not-survive|opencodeApiKey|entitlements|remaining/);
  const visibleConfig = JSON.parse((await exec(process.execPath, [cli, 'config', 'get', '--json'], { env })).stdout);
  assert.equal(visibleConfig.quota, undefined);
  assert.doesNotMatch(JSON.stringify(visibleConfig), /legacy-secret-must-not-survive|opencodeApiKey/);
  assert.equal(initial.recommendations.write.samples, 3);
  assert.equal(initial.recommendations.write.medianMs, 200);
  assert.equal(initial.recommendations.read, null);
  assert.doesNotMatch(JSON.stringify(initial), /private task body|private evidence|private command/);

  const invalidSettings = await api('/api/hosts/codex/settings', {
    method: 'PUT',
    body: { revision: initial.revision, settings: { ...initial.settings, lowQuotaStages: 'yes' } },
  });
  assert.equal(invalidSettings.status, 400);
  assert.equal(invalidSettings.data.error, 'invalid-settings');
  const runDetails = await api('/api/hosts/codex/runs/run-recommendation-1');
  assert.equal(runDetails.data.attempts[0].verification.passed, 1);
  assert.doesNotMatch(JSON.stringify(runDetails.data), /private task body|private evidence|private command/);

  const draft = structuredClone(initial.settings);
  draft.routing.write = ['codebuddy', ...draft.routing.write.filter((id) => id !== 'codebuddy')];
  draft.models.codebuddy.write = ['console-fixture'];
  draft.lowQuotaStages = true;
  const [resultA, resultB] = await Promise.all([
    api('/api/hosts/codex/settings', { method: 'PUT', body: { revision: initial.revision, settings: draft } }),
    api('/api/hosts/codex/settings', { method: 'PUT', body: { revision: initial.revision, settings: draft } }),
  ]);
  assert.deepEqual([resultA.status, resultB.status].sort(), [200, 409]);
  const stale = await api('/api/hosts/codex/settings', { method: 'PUT', body: { revision: initial.revision, settings: draft } });
  assert.equal(stale.data.error, 'conflict');
  assert.equal((await api('/api/hosts/opencode')).data.settings.lowQuotaStages, false);
  const stored = JSON.parse(fs.readFileSync(configFile, 'utf8'));
  assert.equal(stored.preserved.example, 'unchanged');
  assert.equal(stored.quota, undefined);
  assert.doesNotMatch(JSON.stringify(stored), /legacy-secret-must-not-survive|opencodeApiKey/);
  assert.deepEqual(stored.routing.read, initial.settings.routing.read);
  assert.deepEqual(stored.adapters.codebuddy.models.read, ['old-read']);
  assert.equal((await api('/api/hosts/codex')).data.settings.lowQuotaStages, true);
  const status = JSON.parse((await exec(process.execPath, [cli, 'status', '--json'], { env })).stdout);
  assert.equal(status.preferences.lowQuotaStages, true);
  assert.equal(status.routing.write[0], 'codebuddy');

  const actualRun = JSON.parse((await exec(process.execPath, [
    cli, 'run', '--cwd', workspace, '--task', 'Verify the saved model.',
    '--verify', 'node verify.mjs', '--json',
  ], { env, timeout: 25_000 })).stdout);
  assert.equal(actualRun.status, 'succeeded');
  assert.equal(actualRun.result.adapter, 'codebuddy');
  assert.equal(actualRun.result.model, 'console-fixture');
  const history = await api(`/api/hosts/codex/runs/${actualRun.id}`);
  assert.equal(history.data.verification.passed, 1);
  assert.doesNotMatch(JSON.stringify(history.data), /private task result|verify\.mjs|proof\.txt/);

  assert.equal((await api('/api/hosts/codex/quota', { method: 'POST', body: { adapter: 'codebuddy' } })).status, 404);
  const lockPath = path.join(path.dirname(configFile), 'run.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: 'wx' });
  try {
    const busy = await api('/api/hosts/codex/probe', { method: 'POST', body: { adapter: 'codebuddy' } });
    assert.equal(busy.status, 409);
    assert.equal(busy.data.error, 'probe-busy');
    assert.equal((await api('/api/hosts/codex')).status, 200);
  } finally {
    fs.rmSync(lockPath);
  }
  const probe = await api('/api/hosts/codex/probe', { method: 'POST', body: { adapter: 'codebuddy' } });
  assert.equal(probe.data.ok, true);
});

test('official reward confirmations are user-local, shared across hosts, and never call platform APIs', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abr-console-rewards-'));
  const rewardsFile = path.join(root, 'rewards.json');
  const originalRewardsFile = process.env.AGENT_BRIDGE_REWARDS_FILE;
  process.env.AGENT_BRIDGE_REWARDS_FILE = rewardsFile;
  const codex = path.join(root, 'codex');
  const opencode = path.join(root, 'opencode');
  fs.mkdirSync(codex);
  fs.mkdirSync(opencode);
  fs.writeFileSync(path.join(codex, 'config.json'), JSON.stringify({}));
  fs.writeFileSync(path.join(opencode, 'config.json'), JSON.stringify({}));
  const local = await startLocalConsole({ hosts: [
    { id: 'codex', host: 'codex', bridgeHome: codex, label: 'Codex' },
    { id: 'opencode', host: 'opencode', bridgeHome: opencode, label: 'OpenCode' },
  ] });
  t.after(async () => {
    await local.close();
    if (originalRewardsFile === undefined) delete process.env.AGENT_BRIDGE_REWARDS_FILE;
    else process.env.AGENT_BRIDGE_REWARDS_FILE = originalRewardsFile;
    fs.rmSync(root, { recursive: true, force: true });
  });
  const api = consoleClient(local);

  const initial = (await api('/api/hosts/codex')).data;
  assert(initial.rewards.items.every((item) => !item.confirmed));
  const confirmed = await api('/api/hosts/codex/rewards/confirm', {
    method: 'POST', body: { platform: 'trae' },
  });
  assert.equal(confirmed.status, 200, JSON.stringify(confirmed.data));
  assert.equal(confirmed.data.items.find((item) => item.id === 'trae').confirmed, true);
  assert.equal((await api('/api/hosts/opencode')).data.rewards.items.find((item) => item.id === 'trae').confirmed, true);
  assert.doesNotMatch(JSON.stringify(confirmed.data), /token|cookie|authorization|deviceId/i);

  const invalid = await api('/api/hosts/codex/rewards/confirm', {
    method: 'POST', body: { platform: 'unknown' },
  });
  assert.equal(invalid.status, 400);
  assert.equal(invalid.data.error, 'invalid-input');
  const invalidReminder = await api('/api/hosts/codex/rewards/reminder', {
    method: 'POST', body: { settings: { enabled: true, time: '25:99', platforms: ['trae'] } },
  });
  assert.equal(invalidReminder.status, 400);
  assert.equal(invalidReminder.data.error, 'invalid-input');

  const cleared = await api('/api/hosts/opencode/rewards/clear', {
    method: 'POST', body: { platform: 'trae' },
  });
  assert.equal(cleared.status, 200, JSON.stringify(cleared.data));
  assert.equal(cleared.data.items.find((item) => item.id === 'trae').confirmed, false);
  assert.equal((await api('/api/hosts/codex')).data.rewards.items.find((item) => item.id === 'trae').confirmed, false);
});
