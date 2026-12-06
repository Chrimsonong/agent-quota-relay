#!/usr/bin/env node
/**
 * Minimal stdio MCP client used as a smoke test for server/mcp-server.mjs.
 * Sends initialize, tools/list and one tools/call, then asserts the shape.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// MCP_SERVER lets the same smoke test run against the installed plugin copy.
const server = process.env.MCP_SERVER
  ? path.resolve(process.env.MCP_SERVER)
  : path.join(root, 'server', 'mcp-server.mjs');
const serverRoot = path.dirname(path.dirname(server));
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-mcp-test-'));
const home = path.join(sandbox, 'home');
const workspace = path.join(sandbox, 'workspace');
const configFile = path.join(home, 'config.json');
fs.mkdirSync(home);
fs.mkdirSync(workspace);
const fixtureConfig = JSON.stringify({
  adapters: process.env.BRIDGE_MCP_PROBE_INSTALLED === '1' ? {} : Object.fromEntries(
    ['opencode', 'qoder', 'codebuddy', 'copilot', 'trae'].map((id) => [id, { enabled: false }]),
  ),
});
fs.writeFileSync(configFile, fixtureConfig);
const customRegistry = process.env.BRIDGE_MCP_REGISTRY || null;
const expectedAgents = customRegistry ? 6 : 5;
if (customRegistry) {
  fs.mkdirSync(path.dirname(customRegistry), { recursive: true });
  fs.writeFileSync(customRegistry, JSON.stringify({
    version: 1,
    enabled: true,
    agents: {
      'mcp-custom': {
        id: 'mcp-custom', label: 'MCP Custom', transport: 'cli', enabled: true,
        command: [process.execPath, path.join(root, 'tests', 'fixtures', 'bridge-result-agent.mjs')],
        stdin: 'prompt',
        models: { read: ['model-a'], smoke: ['model-a'] },
        capabilities: { read: true, write: true },
        cli: { args: ['--mode', '{{mode}}'], output: { profile: 'bridge-result-v1' } },
      },
    },
    controllers: {},
  }, null, 2));
}

const child = spawn(process.execPath, [server], {
  cwd: serverRoot,
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, AGENT_BRIDGE_HOME: home },
});
const closed = once(child, 'close');

let buffer = '';
const pending = new Map();
let nextId = 1;

child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    const entry = pending.get(message.id);
    if (entry) {
      pending.delete(message.id);
      entry.resolve(message);
    }
  }
});

const stderr = [];
child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => stderr.push(chunk));

function request(method, params, framed = false) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout waiting for ${method}`));
    }, 60_000);
    pending.set(id, {
      resolve: (message) => {
        clearTimeout(timer);
        resolve(message);
      },
    });
    const body = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id, method, params }));
    if (!framed) {
      child.stdin.write(`${body}\n`);
      return;
    }
    const cut = body.indexOf(Buffer.from('中')) + 1;
    child.stdin.write(Buffer.concat([Buffer.from(`Content-Length: ${body.length}\r\n\r\n`), body.subarray(0, cut)]));
    setTimeout(() => child.stdin.write(body.subarray(cut)), 25);
  });
}

function notify(method, params) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
}

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

try {
  const init = await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'agent-bridge-smoke', version: '0.0.0' },
  });
  assert(init.result?.serverInfo?.name === 'agent-bridge', 'initialize returned wrong serverInfo');
  if (process.env.BRIDGE_EXPECT_VERSION) {
    assert(init.result?.serverInfo?.version === process.env.BRIDGE_EXPECT_VERSION, 'initialize returned wrong version');
  }
  notify('notifications/initialized', {});

  const list = await request('tools/list', {});
  const tools = list.result?.tools || [];
  const names = tools.map((tool) => tool.name);
  for (const required of ['bridge_status', 'bridge_agents', 'bridge_run', 'bridge_wait', 'bridge_report', 'bridge_config', 'bridge_cancel']) {
    assert(names.includes(required), `tools/list missing ${required}`);
  }
  assert(!names.includes('bridge_quota'), 'removed balance tool must not be exposed');
  assert(!names.includes('bridge_copilot_quota'), 'removed Copilot balance tool must not be exposed');
  for (const tool of tools) {
    assert(tool.inputSchema?.type === 'object', `${tool.name} has no object inputSchema`);
    assert(typeof tool.description === 'string' && tool.description.length > 10, `${tool.name} has no description`);
  }

  const agents = await request('tools/call', { name: 'bridge_agents', arguments: {} });
  const agentsValue = JSON.parse(agents.result?.content?.[0]?.text || 'null');
  assert(Array.isArray(agentsValue?.agents), 'bridge_agents did not return an agent list');
  assert(agentsValue.agents.every((item) => typeof item.id === 'string' && typeof item.transport === 'string'), 'agent entries need id and transport');
  if (customRegistry) assert(agentsValue.agents.some((item) => item.id === 'mcp-custom'), 'bridge_agents omitted the registered custom agent');

  const status = await request('tools/call', { name: 'bridge_status', arguments: {} });
  const text = status.result?.content?.[0]?.text || '';
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  assert(parsed, 'bridge_status did not return JSON text');
  assert(Array.isArray(parsed.adapters) && parsed.adapters.length === expectedAgents, `bridge_status should report ${expectedAgents} agents`);
  assert(parsed.adapters.every((item) => typeof item.ready === 'boolean'), 'adapter entries need ready');
  assert(parsed.summary && Array.isArray(parsed.summary.ready), 'bridge_status needs a summary');

  const invalid = await request('tools/call', {
    name: 'bridge_run', arguments: { task: 'fixture', cwd: workspace, mode: '' },
  });
  assert(invalid.result?.isError && invalid.result.content[0].text.includes('mode must'), 'MCP must reject empty mode');
  for (const broken of ['{broken', '{"policy":null}']) {
    fs.writeFileSync(configFile, broken);
    const response = await request('tools/call', { name: 'bridge_status', arguments: {} });
    assert(response.error?.code === -32603 && response.error.message.includes(configFile), 'config error must include a path');
  }
  fs.writeFileSync(configFile, fixtureConfig);
  const repaired = await request('tools/call', { name: 'bridge_config', arguments: { action: 'get' } });
  assert(!repaired.error && repaired.result?.isError === false, 'config should recover in the same MCP process');

  if (customRegistry) {
    const task = '中文夹具';
    const started = await request('tools/call', {
      name: 'bridge_run', arguments: { task, cwd: workspace, mode: 'read', adapter: 'mcp-custom', timeout_sec: 20 },
    }, true);
    const run = JSON.parse(started.result?.content?.[0]?.text || 'null');
    assert(run?.run_id, 'bridge_run should return a run ID');
    const waited = await request('tools/call', { name: 'bridge_wait', arguments: { run_id: run.run_id } });
    const waitedRun = JSON.parse(waited.result?.content?.[0]?.text || 'null');
    assert(waitedRun?.status === 'succeeded' && waitedRun.attempts[0]?.timeout_sec === 20, 'worker should succeed with the requested timeout');
    const result = await request('tools/call', { name: 'bridge_report', arguments: { run_id: run.run_id } });
    const report = JSON.parse(result.result?.content?.[0]?.text || 'null');
    assert(report?.full?.request?.task === task, 'worker must receive the intact multibyte payload');
    assert(!fs.existsSync(path.join(workspace, 'cli-result.txt')), 'read-mode fixture must not write');
  }

  const lockPath = path.join(home, 'run.lock');
  fs.writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { flag: 'wx' });
  try {
    const busy = await request('tools/call', { name: 'bridge_status', arguments: { live: true, adapter: 'qoder', refresh: true } });
    const snapshot = JSON.parse(busy.result?.content?.[0]?.text || 'null');
    assert(busy.result?.isError === true && snapshot?.liveProbe?.status === 'busy', 'busy live status should return a cached snapshot');
    assert(snapshot.adapters.length === 1 && snapshot.adapters[0].id === 'qoder', 'cached snapshot should retain the adapter filter');
  } finally {
    fs.rmSync(lockPath);
  }

  const config = await request('tools/call', { name: 'bridge_config', arguments: { action: 'get' } });
  const configText = config.result?.content?.[0]?.text || '';
  assert(configText.includes('"order"'), 'bridge_config did not return the config');
  const configValue = JSON.parse(configText);
  assert(configValue.quota === undefined, 'bridge_config must not return removed balance settings');
  assert(!configText.includes('opencodeApiKey'), 'bridge_config must not return the removed OpenCode key field');

  const unknown = await request('tools/call', { name: 'bridge_report', arguments: { run_id: 'run-does-not-exist' } });
  assert(unknown.result?.isError === true, 'missing run should be an error result');

  const traversal = await request('tools/call', { name: 'bridge_report', arguments: { run_id: '../../..' } });
  assert(traversal.result?.isError === true, 'path traversal run_id must be rejected');
  assert((traversal.result?.content?.[0]?.text || '').includes('Invalid run_id'), 'path traversal should return invalid run_id');
  const invalidCancel = await request('tools/call', { name: 'bridge_cancel', arguments: { run_id: '../another-run' } });
  assert(invalidCancel.result?.isError === true, 'cancel must reject a path outside the run directory');

  console.log('MCP handshake OK');
  console.log(`tools: ${names.join(', ')}`);
  console.log(`ready: ${parsed.summary.ready.join(', ') || 'none'}`);
  console.log(`blocked: ${parsed.summary.blocked.map((item) => `${item.id}(${item.reason})`).join(', ') || 'none'}`);
} catch (error) {
  console.error(`MCP smoke failed: ${error?.stack || error}`);
  if (stderr.length) console.error(stderr.join(''));
  process.exitCode = 1;
} finally {
  child.stdin.end();
  const timer = setTimeout(() => child.kill(), 500);
  try { await closed; } finally {
    clearTimeout(timer);
    fs.rmSync(sandbox, { recursive: true, force: true });
  }
}
