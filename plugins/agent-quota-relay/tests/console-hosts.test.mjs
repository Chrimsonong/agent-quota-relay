import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const hostsModule = fileURLToPath(new URL('../server/console-hosts.mjs', import.meta.url));

test('console discovery keeps Codex, OpenCode and Claude Code state directories separate', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'abr-console-hosts-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const openHome = path.join(home, '.config', 'opencode');
  const claudeState = path.join(home, '.claude', 'agent-bridge', 'state');
  const openState = path.join(openHome, 'agent-bridge', 'state');
  fs.mkdirSync(openHome, { recursive: true });
  fs.writeFileSync(path.join(openHome, 'opencode.json'), JSON.stringify({
    mcp: {
      'agent-bridge': {
        command: 'node', args: ['opencode/server.mjs'],
        environment: { AGENT_BRIDGE_HOME: openState, AGENT_BRIDGE_HOST: 'opencode' },
      },
    },
  }));
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({
    mcpServers: {
      'agent-bridge': {
        command: 'node', args: ['claude/server.mjs'],
        env: { AGENT_BRIDGE_HOME: claudeState, AGENT_BRIDGE_HOST: 'claude' },
      },
    },
  }));
  const script = `import { discoverConsoleHosts } from ${JSON.stringify(new URL(`file://${hostsModule.replaceAll('\\', '/')}`).href)}; console.log(JSON.stringify(discoverConsoleHosts()));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    encoding: 'utf8', timeout: 10_000,
    env: {
      ...process.env, USERPROFILE: home, HOME: home, XDG_CONFIG_HOME: path.join(home, '.config'),
      CLAUDE_CONFIG_DIR: home, CODEX_HOME: path.join(home, '.codex'),
    },
  });
  assert.equal(result.status, 0, result.stderr);
  const hosts = JSON.parse(result.stdout);
  assert.deepEqual(hosts.map((host) => host.id), ['codex', 'opencode', 'claude']);
  assert.equal(hosts.find((host) => host.id === 'claude').host, 'claude');
  assert.equal(hosts.find((host) => host.id === 'claude').sharedWith, undefined);
  assert.equal(new Set(hosts.map((host) => host.bridgeHome.toLowerCase())).size, 3);
});
