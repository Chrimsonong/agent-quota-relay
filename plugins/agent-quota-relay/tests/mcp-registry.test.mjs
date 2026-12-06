import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const handshake = path.join(root, 'tests', 'mcp-handshake.mjs');
const server = path.join(root, 'server', 'mcp-server.mjs');
const cli = path.join(root, 'bin', 'agent-bridge.mjs');

test('MCP exposes registered custom agent ids without fixed enums', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-mcp-registry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const registry = path.join(dir, 'registry.json');
  const result = spawnSync(process.execPath, [handshake], {
    cwd: root,
    env: { ...process.env, BRIDGE_MCP_REGISTRY: registry, AGENT_BRIDGE_REGISTRY: registry },
    encoding: 'utf8',
    timeout: 120_000,
  });
  assert.equal(result.status, 0, result.stderr || result.stdout);
  assert.match(result.stdout, /bridge_agents/);
  assert.match(result.stdout, /MCP handshake OK/);
});

test('invalid or overlong MCP framing reports a parse error and closes', () => {
  const limit = 8 * 1024 * 1024;
  for (const [input, message] of [
    ['Content-Length: 1x\r\n\r\n', /must specify one body/],
    ['Content-Length: 1\r\nContent-Length: 1\r\n\r\n', /must specify one body/],
    [`Content-Length: ${limit + 1}\r\n\r\n`, /must specify one body/],
    [`Content-Length: ${' '.repeat(8 * 1024)}`, /header exceeds/],
    [Buffer.alloc(limit + 1, 0x20), /NDJSON message exceeds/],
  ]) {
    const result = spawnSync(process.execPath, [server], { input, encoding: 'utf8', timeout: 15_000 });
    assert.equal(result.status, 1, result.error?.message || result.stderr);
    const response = JSON.parse(result.stdout);
    assert.equal(response.error.code, -32700);
    assert.match(response.error.message, message);
  }
});

test('CLI persists invalid mode failures without starting a worker', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-cli-mode-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const env = { ...process.env, AGENT_BRIDGE_HOME: path.join(dir, 'state') };
  const run = (args) => spawnSync(process.execPath, [cli, ...args], { env, encoding: 'utf8', timeout: 10_000 });
  const requestFile = path.join(dir, 'request.json');
  fs.writeFileSync(requestFile, JSON.stringify({ task: 'fixture', cwd: dir, mode: null, id: 'invalid-file-mode' }));
  for (const [id, args] of [
    ['invalid-cli-mode', ['--task', 'fixture', '--cwd', dir, '--id', 'invalid-cli-mode', '--mode=']],
    ['invalid-file-mode', ['--request-file', requestFile]],
  ]) {
    const raw = run(['run', ...args, '--json']);
    assert.equal(raw.status, 1, raw.stderr);
    const failed = JSON.parse(raw.stdout);
    assert.equal(failed.error.kind, 'input');
    assert.deepEqual(failed.attempts, []);
    const found = run(['run-status', id, '--json']);
    assert.equal(found.status, 0, found.stderr);
    assert.deepEqual(JSON.parse(found.stdout), failed);
  }
});
