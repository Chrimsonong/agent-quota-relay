import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { request as httpRequest } from 'node:http';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const exe = process.argv[2];
const root = mkdtempSync(join(tmpdir(), 'relay-console-'));
for (const name of ['state', 'user', 'appdata', 'localappdata', 'codex', 'xdg', 'claude']) mkdirSync(join(root, name));
const state = join(root, 'state');
const env = {
  ...process.env,
  USERPROFILE: join(root, 'user'),
  APPDATA: join(root, 'appdata'),
  LOCALAPPDATA: join(root, 'localappdata'),
  CODEX_HOME: join(root, 'codex'),
  XDG_CONFIG_HOME: join(root, 'xdg'),
  CLAUDE_CONFIG_DIR: join(root, 'claude'),
  AGENT_BRIDGE_HOME: state,
  AGENT_BRIDGE_HOST: 'codex',
  AGENT_BRIDGE_REGISTRY: join(root, 'registry.json'),
};
writeFileSync(join(state, 'config.json'), JSON.stringify({
  version: 2,
  adapters: Object.fromEntries(['opencode', 'qoder', 'codebuddy', 'copilot', 'trae'].map(id => [id, { enabled: false }])),
}));
const runDir = join(state, 'runs', 'run-live');
mkdirSync(runDir, { recursive: true });
const startedAt = new Date().toISOString();
writeFileSync(join(runDir, 'run.json'), JSON.stringify({ id: 'run-live', controlVersion: 1, status: 'running', createdAt: startedAt, updatedAt: startedAt, request: { mode: 'read' }, attempts: [], autoFallback: { enabled: true, max: 1, used: 1, events: [] } }));
writeFileSync(join(runDir, 'progress.json'), JSON.stringify({ phase: 'agent', startedAt, deadlineAt: startedAt }));
mkdirSync(join(runDir, 'stop-requested'));

function request(port, path, headers = {}) {
  return new Promise((resolve, reject) => {
    const r = httpRequest({ hostname: '127.0.0.1', port, path, method: 'GET', headers }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    r.on('error', reject);
    r.end();
  });
}

let child;
try {
  child = spawn(exe, ['console', '--no-open', '--port', '0'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '', stderr = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  const match = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Console did not print URL: ' + stdout + stderr)), 8000);
    child.stdout.on('data', chunk => {
      stdout += chunk;
      const found = stdout.match(/http:\/\/127\.0\.0\.1:(\d+)\/#token=([a-f0-9]{64})/);
      if (found) { clearTimeout(timer); resolve(found); }
    });
    child.once('exit', code => { clearTimeout(timer); reject(new Error('Console exited ' + code + ': ' + stderr)); });
  });
  const port = Number(match[1]);
  const token = match[2];
  const host = '127.0.0.1:' + port;
  const auth = { Host: host, Authorization: 'Bearer ' + token };

  const page = await request(port, '/', { Host: host });
  assert.equal(page.status, 200);
  assert.match(page.headers['content-security-policy'], /default-src 'none'/);
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.match(page.body, /<html/i);

  const unauth = await request(port, '/api/hosts', { Host: host });
  assert.equal(unauth.status, 401);
  assert.equal(JSON.parse(unauth.body).error, 'launch-required');

  const foreign = await request(port, '/api/hosts', { ...auth, Host: 'evil.example' });
  assert.equal(foreign.status, 403);

  const hosts = await request(port, '/api/hosts', auth);
  assert.equal(hosts.status, 200, hosts.body);
  const list = JSON.parse(hosts.body).hosts;
  assert.ok(list.some(h => h.id === 'custom' && h.bridgeHome.toLowerCase() === state.toLowerCase()), hosts.body);

  const dashboard = await request(port, '/api/hosts/custom', auth);
  assert.equal(dashboard.status, 200, dashboard.body);
  const view = JSON.parse(dashboard.body);
  assert.equal(view.adapters.length, 5);
  assert.equal(view.revision.length, 64);
  const listed = view.runs.find(r => r.id === 'run-live');
  assert.equal(listed.progress.phase, 'execution');
  assert.equal(listed.stopState, 'requested');
  assert.equal(listed.autoFallbackUsed, 1);

  const live = await request(port, '/api/hosts/custom/runs/run-live', auth);
  assert.equal(live.status, 200, live.body);
  const liveRun = JSON.parse(live.body);
  assert.equal(liveRun.status, 'running');
  assert.equal(liveRun.progress.phase, 'execution');
  assert.equal(liveRun.stopState, 'requested');
  assert.equal(liveRun.autoFallbackUsed, 1);

  const missing = await request(port, '/api/hosts/custom/runs/not-found', auth);
  assert.equal(missing.status, 404);

  const badPort = spawnSync(exe, ['console', '--no-open', '--port', '70000'], { env, encoding: 'utf8', timeout: 10000 });
  assert.notEqual(badPort.status, 0);
  assert.match(badPort.stderr, /Console port must be between 0 and 65535/);
  console.log('PASS loopback console CLI, token auth, origin check, hosts and dashboard routes');
} finally {
  if (child && !child.killed) child.kill();
  await new Promise(resolve => setTimeout(resolve, 200));
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
