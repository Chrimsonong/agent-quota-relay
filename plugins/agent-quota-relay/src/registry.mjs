import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { expandHome, tryAcquireFileLock } from './util.mjs';

export const REGISTRY_PATH = path.resolve(expandHome(process.env.AGENT_BRIDGE_REGISTRY || path.join(os.homedir(), '.agent-bridge', 'registry.json')));
const REGISTRY_LOCK = `${REGISTRY_PATH}.lock`;
const ID_PATTERN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const RESERVED_IDS = new Set([
  'codex', 'claude', 'opencode', 'qoder', 'codebuddy', 'copilot', 'trae',
  ...Object.getOwnPropertyNames(Object.prototype),
]);
const CREDENTIAL_KEY = /(API[_-]?KEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTH[_-]?TOKEN|SESSION[_-]?TOKEN|PRIVATE[_-]?KEY|CLIENT[_-]?SECRET|SECRET|PASSWORD|PASSWD|CREDENTIAL|BEARER)/i;
const CREDENTIAL_VALUE = /(?:--)?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|session[_-]?token|password|passwd|secret)\s*[=:]\s*\S+|(?:bearer\s+|github_pat_|oc_sk_|sk-)[A-Za-z0-9._-]{8,}/i;

function isObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function cleanString(value, field, { max = 256, allowEmpty = false } = {}) {
  if (typeof value !== 'string' || value.length > max || /[\x00-\x1f\x7f]/.test(value) || (!allowEmpty && !value.trim())) {
    throw new Error(`${field} must be a valid string.`);
  }
  return value.trim();
}

function cleanId(value, field = 'id') {
  const id = cleanString(value, field, { max: 64 }).toLowerCase();
  if (!ID_PATTERN.test(id)) throw new Error(`${field} must contain only lowercase letters, digits, dots, underscores or dashes.`);
  return id;
}

function stringArray(value, field, { max = 32, maxItem = 512, required = false } = {}) {
  if (!Array.isArray(value) || (required && value.length === 0) || value.length > max) {
    throw new Error(`${field} must be an array with ${required ? 'at least one' : 'up to'} ${max} item(s).`);
  }
  return value.map((item) => cleanString(item, field, { max: maxItem }));
}

function cleanModels(value) {
  if (!isObject(value)) throw new Error('models must be an object.');
  const out = {};
  for (const mode of ['write', 'read', 'smoke']) {
    if (value[mode] !== undefined) out[mode] = stringArray(value[mode], `models.${mode}`, { max: 20, maxItem: 256, required: true });
  }
  if (!out.smoke?.length) throw new Error('models.smoke must contain at least one model.');
  return out;
}

function cleanCommand(value) {
  return stringArray(value, 'command', { max: 24, maxItem: 1024, required: true });
}

function cleanAcp(value) {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error('acp must be an object.');
  const out = {};
  if (value.protocolVersion !== undefined && value.protocolVersion !== 1) throw new Error('Only ACP protocolVersion 1 is supported.');
  out.protocolVersion = 1;
  if (value.modelOptionId !== undefined) out.modelOptionId = cleanString(value.modelOptionId, 'acp.modelOptionId', { max: 80 });
  if (value.effortOptionId !== undefined) out.effortOptionId = cleanString(value.effortOptionId, 'acp.effortOptionId', { max: 80 });
  if (value.modeOptionId !== undefined || value.modeValue !== undefined) {
    if (!value.modeOptionId || !value.modeValue) throw new Error('acp.modeOptionId and acp.modeValue must be provided together.');
    out.modeOptionId = cleanString(value.modeOptionId, 'acp.modeOptionId', { max: 80 });
    out.modeValue = cleanString(value.modeValue, 'acp.modeValue', { max: 80 });
  }
  return out;
}

function cleanCli(value, stdin) {
  if (value === undefined) value = {};
  if (!isObject(value)) throw new Error('cli must be an object.');
  const out = {};
  if (value.args !== undefined) out.args = stringArray(value.args, 'cli.args', { max: 64, maxItem: 4096 });
  if (value.output !== undefined) {
    if (!isObject(value.output) || value.output.profile !== 'bridge-result-v1') {
      throw new Error('cli.output.profile must be bridge-result-v1.');
    }
    out.output = { profile: 'bridge-result-v1' };
  }
  if (stdin === 'prompt' && out.args?.some((arg) => arg.includes('{{prompt}}'))) {
    throw new Error('cli.args cannot contain {{prompt}} when stdin is prompt.');
  }
  if (stdin === null && !out.args?.some((arg) => arg.includes('{{prompt}}'))) {
    throw new Error('cli.args must contain {{prompt}} when stdin is null.');
  }
  return out;
}

export function validateAgentDefinition(input, { existing = [] } = {}) {
  if (!isObject(input)) throw new Error('Agent definition must be an object.');
  assertNoCredentialFields(input);
  const id = cleanId(input.id);
  if (RESERVED_IDS.has(id) && !existing.includes(id)) throw new Error(`Agent id is reserved: ${id}`);
  const transport = input.transport === 'acp' ? 'acp' : input.transport === 'cli' ? 'cli' : null;
  if (!transport) throw new Error('transport must be acp or cli.');
  const stdin = input.stdin === undefined || input.stdin === null ? null : input.stdin;
  if (stdin !== null && stdin !== 'prompt') throw new Error('stdin must be prompt or null.');
  if (transport === 'acp' && stdin !== null) throw new Error('ACP agents send prompts through session/prompt, not stdin.');
  const permissions = input.permissions || (transport === 'acp' ? 'workspace-v1' : 'agent-managed');
  if (transport === 'acp' && permissions !== 'workspace-v1') throw new Error('ACP agents support permissions workspace-v1.');
  if (transport === 'cli' && permissions !== 'agent-managed') throw new Error('CLI agents must use permissions agent-managed.');
  const capabilities = input.capabilities || { read: true, write: true };
  if (!isObject(capabilities) || typeof capabilities.read !== 'boolean' || typeof capabilities.write !== 'boolean') {
    throw new Error('capabilities.read and capabilities.write must be booleans.');
  }
  const definition = {
    id,
    label: cleanString(input.label || id, 'label', { max: 120 }),
    transport,
    command: cleanCommand(input.command),
    enabled: input.enabled !== false,
    models: cleanModels(input.models),
    capabilities: { read: capabilities.read, write: capabilities.write },
    permissions,
    source: 'registry',
  };
  if (input.hostId !== undefined) definition.hostId = cleanId(input.hostId, 'hostId');
  if (input.timeoutSec !== undefined) {
    const timeout = Number(input.timeoutSec);
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 86_400) throw new Error('timeoutSec must be between 1 and 86400.');
    definition.timeoutSec = timeout;
  }
  if (stdin !== null) definition.stdin = stdin;
  if (transport === 'acp') {
    definition.acp = cleanAcp(input.acp) || {};
    if (!definition.acp.modelOptionId) definition.acp.modelOptionId = 'model';
  } else {
    definition.cli = cleanCli(input.cli, stdin) || { output: { profile: 'bridge-result-v1' } };
    if (!definition.cli.output) definition.cli.output = { profile: 'bridge-result-v1' };
    if (input.cli?.addDirArgs !== undefined) {
      if (transport !== 'cli') throw new Error('cli.addDirArgs is only supported for CLI agents.');
      definition.cli.addDirArgs = stringArray(input.cli.addDirArgs, 'cli.addDirArgs', { max: 16, maxItem: 4096, required: true });
      if (!definition.cli.addDirArgs.some((arg) => arg.includes('{{dir}}'))) {
        throw new Error('cli.addDirArgs must include a {{dir}} token.');
      }
    }
  }
  return definition;
}

export function validateControllerDefinition(input, { existing = [] } = {}) {
  if (!isObject(input)) throw new Error('Controller definition must be an object.');
  assertNoCredentialFields(input);
  const id = cleanId(input.id);
  if (RESERVED_IDS.has(id) && !existing.includes(id)) throw new Error(`Controller id is reserved: ${id}`);
  const rawBridgeHome = cleanString(input.bridgeHome, 'bridgeHome', { max: 1024 });
  if (!path.isAbsolute(expandHome(rawBridgeHome))) throw new Error('bridgeHome must be an absolute path.');
  const bridgeHome = path.resolve(expandHome(rawBridgeHome));
  return {
    id,
    label: cleanString(input.label || id, 'label', { max: 120 }),
    bridgeHome,
    kind: 'custom',
  };
}

function emptyRegistry() {
  return { version: 1, enabled: true, agents: Object.create(null), controllers: Object.create(null) };
}

function validateRegistry(raw) {
  if (!isObject(raw)) throw new Error('Registry must be an object.');
  if (raw.version !== undefined && raw.version !== 1) throw new Error('Unsupported registry version.');
  if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') throw new Error('registry.enabled must be boolean.');
  const out = emptyRegistry();
  out.enabled = raw.enabled !== false;
  if (raw.agents !== undefined) {
    if (!isObject(raw.agents)) throw new Error('registry.agents must be an object.');
    for (const [key, value] of Object.entries(raw.agents)) {
      const definition = validateAgentDefinition({ ...value, id: value?.id || key });
      if (definition.id !== key.toLowerCase()) throw new Error(`Agent key does not match id: ${key}`);
      out.agents[definition.id] = definition;
    }
  }
  if (raw.controllers !== undefined) {
    if (!isObject(raw.controllers)) throw new Error('registry.controllers must be an object.');
    for (const [key, value] of Object.entries(raw.controllers)) {
      const definition = validateControllerDefinition({ ...value, id: value?.id || key });
      if (definition.id !== key.toLowerCase()) throw new Error(`Controller key does not match id: ${key}`);
      out.controllers[definition.id] = definition;
    }
  }
  return out;
}

export function loadRegistry() {
  let raw;
  try {
    raw = JSON.parse(fs.readFileSync(REGISTRY_PATH, 'utf8'));
  } catch (error) {
    if (error.code === 'ENOENT') return emptyRegistry();
    throw new Error(`Cannot read Agent Bridge registry: ${error.message}`);
  }
  return validateRegistry(raw);
}

function writeRegistry(raw) {
  fs.mkdirSync(path.dirname(REGISTRY_PATH), { recursive: true });
  const tmp = `${REGISTRY_PATH}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, `${JSON.stringify(raw, null, 2)}\n`, { encoding: 'utf8', flag: 'wx' });
    fs.renameSync(tmp, REGISTRY_PATH);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function updateRegistry(change) {
  const release = tryAcquireFileLock(REGISTRY_LOCK, { label: 'agent bridge registry' }) || tryAcquireFileLock(REGISTRY_LOCK, { label: 'agent bridge registry' });
  if (!release) throw new Error('agent bridge registry busy');
  try {
    const current = loadRegistry();
    const next = change(current);
    writeRegistry(validateRegistry(next));
    return next;
  } finally {
    release();
  }
}

export function listRegistry() {
  const registry = loadRegistry();
  return {
    path: REGISTRY_PATH,
    revision: registryRevision(registry),
    ...registry,
  };
}

export function saveAgentDefinition(input) {
  const id = cleanId(input.id);
  return updateRegistry((current) => {
    const definition = validateAgentDefinition(input, { existing: Object.keys(current.agents) });
    current.agents[definition.id] = definition;
    return current;
  }).agents[id];
}

export function removeAgentDefinition(id) {
  const clean = cleanId(id);
  return updateRegistry((current) => {
    delete current.agents[clean];
    return current;
  });
}

export function saveControllerDefinition(input) {
  const id = cleanId(input.id);
  return updateRegistry((current) => {
    const definition = validateControllerDefinition(input, { existing: Object.keys(current.controllers) });
    current.controllers[definition.id] = definition;
    return current;
  }).controllers[id];
}

export function removeControllerDefinition(id) {
  const clean = cleanId(id);
  return updateRegistry((current) => {
    delete current.controllers[clean];
    return current;
  });
}

export function setRegistryEnabled(enabled) {
  if (typeof enabled !== 'boolean') throw new Error('enabled must be boolean.');
  return updateRegistry((current) => ({ ...current, enabled }));
}

export function registryRevision(registry = loadRegistry()) {
  return createHash('sha256').update(JSON.stringify(registry)).digest('hex');
}

export function assertNoCredentialFields(value) {
  if (Array.isArray(value)) {
    for (const child of value) assertNoCredentialFields(child);
    return;
  }
  if (typeof value === 'string') {
    if (CREDENTIAL_VALUE.test(value)) throw new Error('Registry values cannot contain credentials.');
    return;
  }
  if (!isObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    if (CREDENTIAL_KEY.test(key)) throw new Error(`Registry fields cannot contain credentials: ${key}`);
    assertNoCredentialFields(child);
  }
}
