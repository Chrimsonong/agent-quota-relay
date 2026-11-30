import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { BRIDGE_HOME, BRIDGE_HOST, CODEX_HOME } from '../src/config.mjs';
import { loadRegistry } from '../src/registry.mjs';
import { expandHome, readJsonSync } from '../src/util.mjs';

function location(value) {
  const resolved = path.resolve(expandHome(value));
  try { return fs.realpathSync.native(resolved); } catch { return resolved; }
}

function sameLocation(left, right) {
  return process.platform === 'win32' ? left.toLowerCase() === right.toLowerCase() : left === right;
}

function registeredState(entry) {
  const env = entry?.env || entry?.environment;
  const configured = env?.AGENT_BRIDGE_HOME;
  if (typeof configured !== 'string' || !path.isAbsolute(expandHome(configured))) return null;
  return {
    bridgeHome: location(configured),
    host: typeof env.AGENT_BRIDGE_HOST === 'string' ? env.AGENT_BRIDGE_HOST.trim().toLowerCase() : null,
  };
}

export function discoverConsoleHosts() {
  const home = os.homedir();
  const openHome = path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'opencode');
  const openConfig = readJsonSync(path.join(openHome, 'opencode.json'), {});
  const openEntry = registeredState(openConfig?.mcp?.['agent-bridge']);
  const opencode = openEntry?.bridgeHome || location(path.join(openHome, 'agent-bridge', 'state'));
  const codex = location(path.join(CODEX_HOME, 'agent-bridge'));
  const claudeFile = path.join(process.env.CLAUDE_CONFIG_DIR || home, '.claude.json');
  const claudeConfig = readJsonSync(claudeFile, {});
  const claude = registeredState(claudeConfig?.mcpServers?.['agent-bridge']);
  const hosts = [{ id: 'codex', label: 'Codex', host: 'codex', bridgeHome: codex }];
  if (openEntry || fs.existsSync(opencode)) {
    hosts.push({ id: 'opencode', label: 'OpenCode', host: openEntry?.host || 'opencode', bridgeHome: opencode });
  }
  if (claude) {
    const shared = hosts.find((candidate) => sameLocation(candidate.bridgeHome, claude.bridgeHome));
    hosts.push({
      id: 'claude', label: 'Claude Code', bridgeHome: claude.bridgeHome,
      host: claude.host || shared?.host || 'claude',
      ...(shared ? { sharedWith: shared.label } : {}),
    });
  }
  if (process.env.AGENT_BRIDGE_HOME && !hosts.some((item) => sameLocation(item.bridgeHome, location(BRIDGE_HOME)))) {
    hosts.push({ id: 'custom', label: '自定义主控', host: BRIDGE_HOST, bridgeHome: location(BRIDGE_HOME) });
  }
  const registry = loadRegistry();
  if (registry.enabled) {
    for (const controller of Object.values(registry.controllers)) {
      if (hosts.some((item) => item.id === controller.id || sameLocation(item.bridgeHome, location(controller.bridgeHome)))) continue;
      hosts.push({
        id: controller.id,
        label: controller.label,
        host: controller.id,
        bridgeHome: location(controller.bridgeHome),
        kind: 'custom',
      });
    }
  }
  return hosts;
}
