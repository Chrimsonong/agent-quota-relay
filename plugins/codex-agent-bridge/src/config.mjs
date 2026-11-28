import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { expandHome, readJsonSync, writeJsonSync, which } from './util.mjs';

export const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
export const BRIDGE_HOME = path.resolve(expandHome(process.env.AGENT_BRIDGE_HOME || path.join(CODEX_HOME, 'agent-bridge')));
export const CONFIG_PATH = path.join(BRIDGE_HOME, 'config.json');
export const STATE_PATH = path.join(BRIDGE_HOME, 'state.json');
export const LEDGER_PATH = path.join(BRIDGE_HOME, 'ledger.jsonl');
export const RUNS_DIR = path.join(BRIDGE_HOME, 'runs');
export const LOGS_DIR = path.join(BRIDGE_HOME, 'logs');
export const CACHE_DIR = path.join(BRIDGE_HOME, 'cache');
export const RUN_LOCK = path.join(BRIDGE_HOME, 'run.lock');
const openCodeState = path.join(os.homedir(), '.config', 'opencode', 'agent-bridge', 'state');
const sameHome = process.platform === 'win32'
  ? BRIDGE_HOME.toLowerCase() === openCodeState.toLowerCase()
  : BRIDGE_HOME === openCodeState;
export const BRIDGE_HOST = process.env.AGENT_BRIDGE_HOST?.trim().toLowerCase() || (sameHome ? 'opencode' : null);

export const ADAPTER_IDS = ['opencode', 'qoder', 'codebuddy', 'copilot', 'trae'];

const DEFAULT_ORDER = [...ADAPTER_IDS];

export const DEFAULT_CONFIG = {
  version: 1,
  order: DEFAULT_ORDER,
  routing: {
    write: DEFAULT_ORDER,
    read: DEFAULT_ORDER,
  },
  probe: {
    ttlMs: 5 * 60 * 1000,
    versionTimeoutSec: 20,
    authTimeoutSec: 25,
    liveTimeoutSec: 120,
  },
  policy: {
    maxAttempts: 4,
    timeoutSec: 900,
    verifyTimeoutSec: 300,
    maxPromptChars: 120_000,
    maxOutputBytes: 8 * 1024 * 1024,
    cooldownMinutes: {
      auth: 120,
      quota: 60,
      env: 15,
      transient: 5,
      timeout: 10,
      verify: 0,
    },
    noPush: true,
    includeFailureContext: true,
  },
  adapters: {
    opencode: {
      enabled: true,
      models: {
        write: ['opencodego/glm-5.3#high'],
        read: ['opencodego/glm-5.3#high'],
        smoke: ['opencodego/glm-5.3#high'],
      },
      timeoutSec: 900,
    },
    qoder: {
      enabled: true,
      models: { write: ['Auto'], read: ['Fast'], smoke: ['Fast'] },
      timeoutSec: 900,
    },
    codebuddy: {
      enabled: true,
      models: {
        write: ['glm-5.3-flash', 'hy4flash-free'],
        read: ['glm-5.3-flash'],
        smoke: ['glm-5.3-flash'],
      },
      timeoutSec: 900,
    },
    copilot: {
      enabled: true,
      models: { write: ['auto'], read: ['auto'], smoke: ['auto'] },
      timeoutSec: 900,
      maxAiCredits: 30,
    },
    trae: {
      enabled: true,
      models: { write: ['glm-5.3-flash'], read: ['glm-5.3-flash'], smoke: ['glm-5.3-flash'] },
      timeoutSec: 900,
    },
  },
};

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

export function deepMerge(base, override) {
  if (override === undefined) return base;
  if (Array.isArray(override)) return override.slice();
  if (!isPlainObject(base) || !isPlainObject(override)) return override;
  const out = { ...base };
  for (const [key, value] of Object.entries(override)) {
    out[key] = deepMerge(base[key], value);
  }
  return out;
}

export function loadConfig({ createIfMissing = true } = {}) {
  const user = readJsonSync(CONFIG_PATH, null);
  if (!user && createIfMissing) {
    writeJsonSync(CONFIG_PATH, DEFAULT_CONFIG);
  }
  const config = deepMerge(DEFAULT_CONFIG, user || {});
  config.order = normalizeOrder(config.order);
  config.routing = {
    write: normalizeOrder(config.routing?.write || config.order),
    read: normalizeOrder(config.routing?.read || config.order),
  };
  return config;
}

export function saveModels(adapter, mode, models) {
  if (!ADAPTER_IDS.includes(adapter)) throw new Error('Choose a known adapter.');
  if (mode !== 'read' && mode !== 'write') throw new Error('Choose read or write mode.');
  if (!Array.isArray(models) || models.length < 1 || models.length > 20 ||
      models.some((model) => typeof model !== 'string' || model.length > 256 ||
        !model.trim() || /^-/.test(model.trim()) || /[\x00-\x1f\x7f]/.test(model))) {
    throw new Error('Provide 1–20 valid model identifiers.');
  }
  const selected = [...new Set(models.map((model) => model.trim()))];
  const stored = readJsonSync(CONFIG_PATH, null);
  if (!stored && fs.existsSync(CONFIG_PATH)) throw new Error('Cannot read existing configuration.');
  const raw = stored || {};
  raw.adapters ||= {};
  raw.adapters[adapter] ||= {};
  raw.adapters[adapter].models ||= {};
  raw.adapters[adapter].models[mode] = selected;
  writeJsonSync(CONFIG_PATH, raw);
  return selected;
}

export function normalizeOrder(order) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(order) ? order : []) {
    const id = String(item || '').toLowerCase();
    if (!ADAPTER_IDS.includes(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  for (const id of ADAPTER_IDS) if (!seen.has(id)) out.push(id);
  return out;
}

export function orderForMode(config, mode, explicitOrder) {
  if (Array.isArray(explicitOrder) && explicitOrder.length > 0) return normalizeOrder(explicitOrder);
  return normalizeOrder(mode === 'read' ? config.routing?.read : config.routing?.write);
}

function npmRoot() {
  return path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'npm', 'node_modules');
}

function localAppData() {
  return process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
}

function firstExisting(candidates) {
  for (const candidate of candidates) {
    if (!candidate) continue;
    const expanded = expandHome(candidate);
    try {
      if (fs.existsSync(expanded) && fs.statSync(expanded).isFile()) return expanded;
    } catch {
      // ignore unreadable candidates
    }
  }
  return null;
}

/**
 * npm bin entries on Windows often have no extension (for example
 * @tencent-ai/codebuddy-code/bin/codebuddy) but are still Node scripts with a
 * shebang. Spawning them directly fails, so detect the shebang and run them
 * through node instead of guessing from the extension alone.
 */
function looksLikeNodeScript(file) {
  try {
    const fd = fs.openSync(file, 'r');
    const buffer = Buffer.alloc(256);
    const read = fs.readSync(fd, buffer, 0, buffer.length, 0);
    fs.closeSync(fd);
    const head = buffer.subarray(0, read).toString('utf8');
    return /^#!.*\bnode\b/.test(head);
  } catch {
    return false;
  }
}

function jsOrExe(file) {
  if (!file) return null;
  if (/\.(?:cmd|bat)$/i.test(file)) {
    // Never spawn .cmd through a shell: argument quoting is what broke previous integrations.
    return { command: null, prefixArgs: [], entry: file, kind: 'unsupported-wrapper' };
  }
  if (/\.(?:mjs|cjs|js)$/i.test(file) || looksLikeNodeScript(file)) {
    return { command: process.execPath, prefixArgs: [file], entry: file, kind: 'node-js' };
  }
  return { command: file, prefixArgs: [], entry: file, kind: 'exe' };
}

export function resolveAdapterBin(id, config) {
  if (id === BRIDGE_HOST) return { available: false, reason: 'adapter matches the current host' };
  const cfg = config.adapters?.[id] || {};
  if (cfg.enabled === false) return { available: false, reason: 'disabled in config' };
  let file = null;

  if (cfg.bin) file = firstExisting([cfg.bin]);

  if (!file && id === 'opencode') {
    // The npm shim is a .cmd wrapper; resolve the real executable it launches.
    file = firstExisting([
      process.env.OPENCODE_BIN,
      path.join(npmRoot(), '@opencode', 'cli', 'bin', 'opencode.exe'),
      which('opencode.exe'),
    ]);
  }

  if (!file && id === 'qoder') {
    file = firstExisting([
      process.env.QODERCLI_CN_BIN,
      path.join(os.homedir(), '.qoder-cn', 'bin', 'qoderclicn', 'qoderclicn.exe'),
      which('qoderclicn.exe'),
      which('qoderclicn'),
    ]);
  }

  if (!file && id === 'codebuddy') {
    file = firstExisting([
      process.env.CODEBUDDY_CLI_JS,
      path.join(npmRoot(), '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy'),
      path.join(npmRoot(), '@tencent-ai', 'codebuddy-code', 'bin', 'codebuddy.js'),
    ]);
  }

  if (!file && id === 'copilot') {
    file = firstExisting([
      process.env.COPILOT_CLI_JS,
      path.join(npmRoot(), '@github', 'copilot', 'npm-loader.js'),
      path.join(npmRoot(), '@github', 'copilot', 'dist', 'index.js'),
    ]);
  }

  if (!file && id === 'trae') {
    file = firstExisting([
      process.env.TRAECLI_BIN,
      process.env.TRAEX_BIN,
      path.join(localAppData(), 'Programs', 'TraeCLI', 'bin', 'traex.exe'),
      which('traex.exe'),
      (() => {
        const wrapper = which('traecli.cmd');
        return wrapper ? path.join(path.dirname(wrapper), 'traex.exe') : null;
      })(),
    ]);
  }

  if (!file) return { available: false, reason: 'executable not found' };
  const resolved = jsOrExe(file);
  if (!resolved.command) {
    return { available: false, reason: `unsupported wrapper (${resolved.entry}); set bin to the real .exe or .js`, entry: resolved.entry };
  }
  return { available: true, ...resolved };
}

export function bridgePaths(id) {
  const runDir = path.join(RUNS_DIR, id);
  return {
    runFile: path.join(runDir, 'run.json'),
    requestFile: path.join(runDir, 'request.json'),
    logDir: path.join(LOGS_DIR, id),
    runDir,
  };
}
