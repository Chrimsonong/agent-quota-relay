#!/usr/bin/env node
/**
 * Minimal stdio MCP client used as a smoke test for server/mcp-server.mjs.
 * Sends initialize, tools/list and one tools/call, then asserts the shape.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
// MCP_SERVER lets the same smoke test run against the installed plugin copy.
const server = process.env.MCP_SERVER
  ? path.resolve(process.env.MCP_SERVER)
  : path.join(root, 'server', 'mcp-server.mjs');
const serverRoot = path.dirname(path.dirname(server));
const home = path.join(process.env.TEMP || root, `ab-mcp-test-${Date.now()}`);

const child = spawn(process.execPath, [server], {
  cwd: serverRoot,
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env, AGENT_BRIDGE_HOME: home },
});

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

function request(method, params) {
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
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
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
  for (const required of ['bridge_status', 'bridge_run', 'bridge_wait', 'bridge_report', 'bridge_config', 'bridge_copilot_quota']) {
    assert(names.includes(required), `tools/list missing ${required}`);
  }
  for (const tool of tools) {
    assert(tool.inputSchema?.type === 'object', `${tool.name} has no object inputSchema`);
    assert(typeof tool.description === 'string' && tool.description.length > 10, `${tool.name} has no description`);
  }

  const status = await request('tools/call', { name: 'bridge_status', arguments: {} });
  const text = status.result?.content?.[0]?.text || '';
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = null; }
  assert(parsed, 'bridge_status did not return JSON text');
  assert(Array.isArray(parsed.adapters) && parsed.adapters.length === 5, 'bridge_status should report five adapters');
  assert(parsed.adapters.every((item) => typeof item.ready === 'boolean'), 'adapter entries need ready');
  assert(parsed.summary && Array.isArray(parsed.summary.ready), 'bridge_status needs a summary');

  const config = await request('tools/call', { name: 'bridge_config', arguments: { action: 'get' } });
  const configText = config.result?.content?.[0]?.text || '';
  assert(configText.includes('"order"'), 'bridge_config did not return the config');

  const unknown = await request('tools/call', { name: 'bridge_report', arguments: { run_id: 'run-does-not-exist' } });
  assert(unknown.result?.isError === true, 'missing run should be an error result');

  const missingQuotaLogin = await request('tools/call', { name: 'bridge_copilot_quota', arguments: {} });
  assert(missingQuotaLogin.result?.isError === true, 'quota check without explicit login should be an error');
  const quota = await request('tools/call', { name: 'bridge_copilot_quota', arguments: { login: 'quota-test' } });
  const snapshot = JSON.parse(quota.result?.content?.[0]?.text || '{}');
  assert(snapshot.status === 'unknown' && snapshot.reason === 'sdk-missing', 'missing SDK should return unknown quota');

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
  setTimeout(() => child.kill(), 500);
}
