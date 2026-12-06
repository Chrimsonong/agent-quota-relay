import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
import { expandHome, tryAcquireFileLock, which } from './util.mjs';
import { REGISTRY_PATH, loadRegistry, registryRevision } from './registry.mjs';

export const CODEX_HOME = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
export const BRIDGE_HOME = path.resolve(expandHome(process.env.AGENT_BRIDGE_HOME || path.join(CODEX_HOME, 'agent-bridge')));
export const CONFIG_PATH = path.join(BRIDGE_HOME, 'config.json');
export const STATE_PATH = path.join(BRIDGE_HOME, 'state.json');
export const LEDGER_PATH = path.join(BRIDGE_HOME, 'ledger.jsonl');
export const RUNS_DIR = path.join(BRIDGE_HOME, 'runs');
export const LOGS_DIR = path.join(BRIDGE_HOME, 'logs');
export const RUN_LOCK = path.join(BRIDGE_HOME, 'run.lock');
const CONFIG_LOCK = path.join(BRIDGE_HOME, 'config.lock');
const openCodeState = path.join(os.homedir(), '.config', 'opencode', 'agent-bridge', 'state');
const sameHome = process.platform === 'win32'
  ? BRIDGE_HOME.toLowerCase() === openCodeState.toLowerCase()
  : BRIDGE_HOME === openCodeState;
export const BRIDGE_HOST = process.env.AGENT_BRIDGE_HOST?.trim().toLowerCase() || (sameHome ? 'opencode' : null);

export const ADAPTER_IDS = ['opencode', 'qoder', 'codebuddy', 'copilot', 'trae'];
export { REGISTRY_PATH };

export function agentIds(config = DEFAULT_CONFIG) {
  if (!config?.adapters || typeof config.adapters !== 'object') return [...ADAPTER_IDS];
  return Object.keys(config.adapters);
}

export function isKnownAgent(id, config = DEFAULT_CONFIG) {
  return typeof id === 'string' && Object.prototype.hasOwnProperty.call(config?.adapters || {}, id);
}

const DEFAULT_ORDER = [...ADAPTER_IDS];

export const DEFAULT_CONFIG = {
  version: 2,
  preferences: { lowQuotaStages: false },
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
      transport: 'cli',
      hostId: 'opencode',
      capabilities: { read: false, write: true },
      acp: {
        protocolVersion: 1,
        modelOptionId: 'model',
        effortOptionId: 'effort',
        modeOptionId: 'mode',
        modeValue: 'executor',
      },
      models: {
        write: ['opencodego/glm-5.3#high'],
        read: ['opencodego/glm-5.3#high'],
        smoke: ['opencodego/glm-5.3#high'],
      },
    },
    qoder: {
      enabled: true,
      models: { write: ['Auto'], read: ['Fast'], smoke: ['Fast'] },
    },
    codebuddy: {
      enabled: true,
      models: {
        write: ['glm-5.3-flash', 'hy4flash-free'],
        read: ['glm-5.3-flash'],
        smoke: ['glm-5.3-flash'],
      },
    },
    copilot: {
      enabled: true,
      models: { write: ['auto'], read: ['auto'], smoke: ['auto'] },
      maxAiCredits: 30,
    },
    trae: {
      enabled: true,
      models: { write: ['glm-5.3-flash'], read: ['glm-5.3-flash'], smoke: ['glm-5.3-flash'] },
    },
  },
};

function isPlainObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

export function opencodeTransport(config) {
  return config?.adapters?.opencode?.transport === 'acp' ? 'acp' : 'cli';
}

export function deepMerge(base, override) {
  if (override === undefined) return base;
  if (Array.isArray(override)) return override.slice();
  if (!isPlainObject(base) || !isPlainObject(override)) return override;
  const out = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
    out[key] = deepMerge(base[key], value);
  }
  return out;
}

function effectiveConfig(user) {
  const registry = loadRegistry();
  const registryLayer = registry.enabled ? { adapters: registry.agents } : {};
  const config = deepMerge(DEFAULT_CONFIG, registryLayer);
  const merged = deepMerge(config, migrateConfig(user) || {});
  delete merged.quota;
  const allowedAgents = new Set(registry.enabled ? [...ADAPTER_IDS, ...Object.keys(registry.agents)] : ADAPTER_IDS);
  for (const id of Object.keys(merged.adapters || {})) {
    if (!allowedAgents.has(id)) delete merged.adapters[id];
  }
  merged.registry = {
    path: REGISTRY_PATH,
    enabled: registry.enabled,
    revision: registryRevision(registry),
    agents: Object.keys(registry.agents),
    controllers: Object.keys(registry.controllers),
  };
  merged.order = normalizeOrder(merged.order, merged);
  merged.routing = {
    write: normalizeOrder(merged.routing?.write || merged.order, merged),
    read: normalizeOrder(merged.routing?.read || merged.order, merged),
  };
  return merged;
}

function migrateConfig(raw) {
  if (!raw || raw.version === 2) return raw;
  const adapters = { ...raw.adapters };
  // Version 1 installations wrote 900 for every built-in even when the user
  // only set a global budget. Treat those persisted defaults as inheritance.
  for (const id of ADAPTER_IDS) {
    if (adapters[id]?.timeoutSec === 900) {
      const { timeoutSec, ...settings } = adapters[id];
      adapters[id] = settings;
    }
  }
  return { ...raw, version: 2, ...(raw.adapters ? { adapters } : {}) };
}

export function parseRunTimeout(value, name = 'timeoutSec') {
  if (value === undefined) return undefined;
  const seconds = typeof value === 'string' && value.trim() ? Number(value) : value;
  if (!Number.isFinite(seconds) || seconds < 1 || seconds > 86_400) {
    throw new Error(`${name} must be between 1 and 86400 seconds.`);
  }
  return seconds;
}

function invalidConfig(detail, cause) {
  return Object.assign(new Error(`Invalid configuration at ${CONFIG_PATH}: ${detail}`, { cause }), {
    code: 'CONFIG_INVALID',
  });
}

function readStoredConfig() {
  let text;
  try {
    text = fs.readFileSync(CONFIG_PATH, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw invalidConfig(`Cannot read the file (${error.code || 'read error'}).`, error);
  }
  let raw;
  try {
    raw = JSON.parse(text);
  } catch (error) {
    throw invalidConfig('Fix the JSON or move the file aside.', error);
  }
  if (!isPlainObject(raw)) throw invalidConfig('Expected a JSON object.');
  for (const section of ['policy', 'adapters', 'probe', 'routing', 'preferences']) {
    if (raw[section] !== undefined && !isPlainObject(raw[section])) {
      throw invalidConfig(`${section} must be an object.`);
    }
  }
  try {
    parseRunTimeout(raw.policy?.timeoutSec, 'policy.timeoutSec');
    for (const [id, adapter] of Object.entries(raw.adapters || {})) {
      if (!isPlainObject(adapter)) throw new Error(`adapters.${id} must be an object.`);
      parseRunTimeout(adapter.timeoutSec, `adapters.${id}.timeoutSec`);
    }
  } catch (error) {
    throw invalidConfig(error.message, error);
  }
  return raw;
}

function writeConfig(raw) {
  fs.mkdirSync(BRIDGE_HOME, { recursive: true });
  const tmp = `${CONFIG_PATH}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(raw, null, 2), { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tmp, CONFIG_PATH);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function initializeConfig() {
  fs.mkdirSync(BRIDGE_HOME, { recursive: true });
  const tmp = `${CONFIG_PATH}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(DEFAULT_CONFIG, null, 2), { encoding: 'utf8', flag: 'wx' });
    // Publish the complete file only if another host has not created it.
    fs.linkSync(tmp, CONFIG_PATH);
  } catch (error) {
    if (!['EEXIST', 'EPERM', 'ENOSYS', 'ENOTSUP'].includes(error.code)) throw error;
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

export function loadConfig({ createIfMissing = true } = {}) {
  // readStoredConfig tells "no file yet" apart from "file exists but is broken".
  // Falling back to defaults on a malformed file silently discarded the user's
  // adapter order and model preferences.
  let user = readStoredConfig();
  if (user === null) {
    if (!createIfMissing) return effectiveConfig(null);
    initializeConfig();
    user = readStoredConfig();
  }
  return effectiveConfig(user);
}

function revisionOf(raw) {
  return createHash('sha256').update(JSON.stringify(raw)).digest('hex');
}

export function readConfigSnapshot() {
  const raw = readStoredConfig();
  return { config: effectiveConfig(raw), revision: revisionOf(raw) };
}

function updateConfig(change, expectedRevision) {
  const options = { label: 'agent bridge config' };
  const release = tryAcquireFileLock(CONFIG_LOCK, options) || tryAcquireFileLock(CONFIG_LOCK, options);
  if (!release) throw new Error('agent bridge config busy');
  try {
    const current = readStoredConfig();
    if (expectedRevision !== undefined && revisionOf(current) !== expectedRevision) {
      throw Object.assign(new Error('Settings changed in another session. Reload before saving.'), { code: 'conflict' });
    }
    const raw = migrateConfig(current) || { version: 2 };
    const result = change(raw, effectiveConfig(current));
    writeConfig(raw);
    return { result, config: effectiveConfig(raw), revision: revisionOf(raw) };
  } finally {
    release();
  }
}

function modeIsValid(mode) {
  return mode === 'read' || mode === 'write';
}

function validateModels(models) {
  if (!Array.isArray(models) || models.length < 1 || models.length > 20 ||
      models.some((model) => typeof model !== 'string' || model.length > 256 ||
        !model.trim() || /^-/.test(model.trim()) || /[\x00-\x1f\x7f]/.test(model))) {
    throw new Error('Provide 1–20 valid model identifiers.');
  }
  return [...new Set(models.map((model) => model.trim()))];
}

function assignModels(raw, adapter, mode, models) {
  raw.adapters ||= {};
  raw.adapters[adapter] ||= {};
  raw.adapters[adapter].models ||= {};
  raw.adapters[adapter].models[mode] = models;
}

export function saveModels(adapter, mode, models) {
  const current = loadConfig({ createIfMissing: false });
  if (!isKnownAgent(adapter, current)) throw new Error('Choose a known agent.');
  if (!modeIsValid(mode)) throw new Error('Choose read or write mode.');
  const selected = validateModels(models);
  updateConfig((raw) => assignModels(raw, adapter, mode, selected));
  return selected;
}

export function saveOrder(order, mode) {
  if (mode !== undefined && !modeIsValid(mode)) throw new Error('Choose read or write mode.');
  const current = loadConfig({ createIfMissing: false });
  const selected = normalizeOrder(order, current);
  updateConfig((raw) => {
    raw.routing ||= {};
    if (mode) raw.routing[mode] = selected;
    else {
      raw.order = selected;
      raw.routing.read = selected;
      raw.routing.write = selected;
    }
  });
  return selected;
}

export function saveConsoleSettings(settings, revision) {
  if (typeof revision !== 'string' || !/^[a-f\d]{64}$/.test(revision)) throw new Error('A settings revision is required.');
  if (!isPlainObject(settings) || typeof settings.lowQuotaStages !== 'boolean') throw new Error('Invalid settings.');
  return updateConfig((raw, current) => {
    raw.routing ||= {};
    for (const mode of ['read', 'write']) {
      const order = settings.routing?.[mode];
      const ids = agentIds(current);
      if (!Array.isArray(order) || order.length !== ids.length ||
          new Set(order).size !== ids.length || order.some((id) => !ids.includes(id))) {
        throw new Error('Each priority list must contain every registered agent once.');
      }
      raw.routing[mode] = order;
      for (const adapter of ids) {
        const models = settings.models?.[adapter]?.[mode];
        const before = current.adapters?.[adapter]?.models?.[mode] ?? [];
        if (JSON.stringify(models) !== JSON.stringify(before)) {
          assignModels(raw, adapter, mode, validateModels(models));
        }
      }
    }
    delete raw.quota;
    raw.preferences = { ...raw.preferences, lowQuotaStages: settings.lowQuotaStages };
  }, revision);
}

export function normalizeOrder(order, config = DEFAULT_CONFIG) {
  const valid = agentIds(config);
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(order) ? order : []) {
    const id = String(item || '').toLowerCase();
    if (!valid.includes(id) || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  for (const id of valid) if (!seen.has(id)) out.push(id);
  return out;
}

export function orderForMode(config, mode, explicitOrder) {
  if (Array.isArray(explicitOrder) && explicitOrder.length > 0) return normalizeOrder(explicitOrder, config);
  return normalizeOrder(mode === 'read' ? config.routing?.read : config.routing?.write, config);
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

export function resolveAdapterBin(id, config, { accountOnly = false } = {}) {
  const cfg = config.adapters?.[id] || {};
  if ((cfg.hostId || id) === BRIDGE_HOST && !accountOnly) return { available: false, reason: 'agent matches the current host' };
  // An explicit account query does not take part in delegation routing.
  if (cfg.enabled === false && !accountOnly) return { available: false, reason: 'disabled in config' };
  let file = null;
  let prefixArgs = [];

  if (Array.isArray(cfg.command) && cfg.command.length) {
    const [executable, ...rest] = cfg.command;
    file = path.isAbsolute(expandHome(executable)) || executable.includes('/') || executable.includes('\\')
      ? firstExisting([expandHome(executable)])
      : firstExisting([which(executable)]);
    prefixArgs = rest;
  } else if (cfg.bin) {
    file = firstExisting([cfg.bin]);
  }

  if (!file && !cfg.command && id === 'opencode') {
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
    return { available: false, reason: `unsupported wrapper (${resolved.entry}); set command/bin to the real .exe or .js`, entry: resolved.entry };
  }
  return { available: true, ...resolved, prefixArgs: [...resolved.prefixArgs, ...prefixArgs] };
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
