import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const handshake = path.join(root, 'tests', 'mcp-handshake.mjs');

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
