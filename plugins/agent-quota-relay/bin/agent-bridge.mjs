#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import {
  BRIDGE_HOME,
  CONFIG_PATH,
  LOGS_DIR,
  RUNS_DIR,
  agentIds,
  loadConfig,
  normalizeOrder,
  saveOrder,
} from '../src/config.mjs';
import {
  REGISTRY_PATH,
  listRegistry,
  loadRegistry,
  removeAgentDefinition,
  removeControllerDefinition,
  saveAgentDefinition,
  saveControllerDefinition,
  setRegistryEnabled,
} from '../src/registry.mjs';
import { probeAll, probeAdapter, formatStatus, runLiveProbe } from '../src/probe.mjs';
import { cancelRun, runTask, readRun, isTerminal, formatRun } from '../src/runner.mjs';
import { REWARD_IDS, clearRewardConfirmation, confirmReward, getRewardsView } from '../src/rewards.mjs';
import { configureReminder, getReminderSettings, openOfficialEntry, reminderStatus, runDailyReminder, showRewardToast } from '../src/reminder.mjs';
import { latestRunId } from '../src/state.mjs';
import {
  acquireFileLock,
  formatDuration,
  nowIso,
  truncate,
} from '../src/util.mjs';
import { RUN_LOCK } from '../src/config.mjs';

const HELP = `Agent Quota Relay - delegate coding and verification work across local agent CLIs using their existing quotas and plans.

Usage:
  agent-bridge status [--live] [--refresh] [--json] [--order opencode,qoder,codebuddy,copilot,trae]
  agent-bridge rewards status [--json]
  agent-bridge rewards open <workbuddy|trae|qoder>
  agent-bridge rewards confirm <workbuddy|trae|qoder>
  agent-bridge rewards clear <workbuddy|trae|qoder>
  agent-bridge rewards reminder on|off [--time HH:MM]
  agent-bridge rewards remind
  agent-bridge run --task <text> --cwd <dir> [options]
  agent-bridge run --task-file <file> --cwd <dir> [options]
  agent-bridge run --request-file <json> [options]
  agent-bridge run-status <run-id> [--json]
  agent-bridge cancel <run-id>
  agent-bridge report [run-id] [--json]
  agent-bridge smoke --adapter <id> [--json]
  agent-bridge doctor [--json]
  agent-bridge agents list [--json]
  agent-bridge agents add --file <agent.json>
  agent-bridge agents remove <id>
  agent-bridge agents test <id> [--json]
  agent-bridge controllers list [--json]
  agent-bridge controllers add --id <id> --label <name> --bridge-home <dir>
  agent-bridge controllers remove <id>
  agent-bridge registry status [--json]
  agent-bridge registry on|off
  agent-bridge config [get|set-order <order> [--mode read|write]]
  agent-bridge console [--no-open] [--port <port>]

Run options:
  --mode write|read          write (default) or read-only review
  --read-root <path>         extra read-only path; repeatable, max 16
  --verify <command>         verification command; repeatable
  --order <ids>              comma-separated adapter order
  --adapter <id>             use only this adapter
  --model <model>            override the adapter model
  --timeout <seconds>        per-attempt timeout (default 900)
  --max-attempts <n>         total attempts across adapters (default 4)
  --force                    ignore cooldowns/auth/quota preflight blocks
  --id <run-id>              explicit run id (used by the MCP server)
  --json                     machine-readable output

Optional staged runs use "stage": { "id", "baseline", "handoff" } in --request-file.

Adapters: dynamic registry plus built-in agents (run agents list)
State: ${BRIDGE_HOME}
Registry: ${REGISTRY_PATH}
`;

function fail(message, code = 2) {
  process.stderr.write(`${message}\n`);
  process.exitCode = code;
}

function parse(argv) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: {
      help: { type: 'boolean', short: 'h' },
      json: { type: 'boolean' },
      live: { type: 'boolean' },
      'no-open': { type: 'boolean' },
      port: { type: 'string' },
      refresh: { type: 'boolean' },
      time: { type: 'string' },
      force: { type: 'boolean' },
      task: { type: 'string' },
      'task-file': { type: 'string' },
      'request-file': { type: 'string' },
      cwd: { type: 'string' },
      mode: { type: 'string' },
      verify: { type: 'string', multiple: true },
      'read-root': { type: 'string', multiple: true },
      order: { type: 'string' },
      adapter: { type: 'string' },
      model: { type: 'string' },
      timeout: { type: 'string' },
      'max-attempts': { type: 'string' },
      id: { type: 'string' },
      file: { type: 'string' },
      label: { type: 'string' },
      'bridge-home': { type: 'string' },
    },
  });
}

function orderList(value, config) {
  return normalizeOrder(String(value || '').split(/[,\s]+/).filter(Boolean), config);
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function cmdStatus(values) {
  const config = loadConfig();
  const order = values.order ? orderList(values.order, config) : config.order;
  const live = !!values.live;
  let release = null;
  if (live) {
    try {
      release = await acquireFileLock(RUN_LOCK, { timeoutMs: 15_000, label: 'agent-bridge live probe' });
    } catch (error) {
      fail(`Cannot run live probe: ${error?.message ?? error}`, 3);
      return;
    }
  }
  try {
    const status = await probeAll({ config, order, live, refresh: !!values.refresh });
    status.bridgeHome = BRIDGE_HOME;
    if (values.json) printJson(status);
    else process.stdout.write(`${formatStatus(status)}\n`);
    return status;
  } finally {
    if (release) release();
  }
}

async function cmdRun(values, positionals) {
  let request = {};
  if (values['request-file']) {
    try {
      request = JSON.parse(fs.readFileSync(path.resolve(values['request-file']), 'utf8'));
    } catch (error) {
      fail(`Cannot read request file: ${error?.message ?? error}`);
      return;
    }
  }
  let task = values.task ?? request.task;
  if (!task && values['task-file']) {
    try { task = fs.readFileSync(path.resolve(values['task-file']), 'utf8'); } catch (error) {
      fail(`Cannot read task file: ${error?.message ?? error}`);
      return;
    }
  }
  if (!task) task = request.task;
  if (!task) {
    fail('Missing --task, --task-file, or --request-file.');
    return;
  }
  const run = await runTask({
    ...request,
    task,
    cwd: values.cwd || request.cwd || positionals[0] || process.cwd(),
    mode: values.mode || request.mode || 'write',
    readRoots: values['read-root'] ?? request.readRoots ?? [],
    verify: values.verify ?? request.verify ?? [],
    order: values.order
      ? (request.stage === undefined ? orderList(values.order, loadConfig()) : values.order.split(/[,\s]+/).filter(Boolean))
      : request.order,
    adapter: values.adapter || request.adapter,
    model: values.model || request.model,
    timeoutSec: values.timeout || request.timeoutSec,
    maxAttempts: values['max-attempts'] || request.maxAttempts,
    force: !!values.force || !!request.force,
    id: values.id || request.id,
  });
  if (values.json) printJson(run);
  else process.stdout.write(`${formatRun(run)}\n`);
  process.exitCode = run.status === 'succeeded' ? 0 : 1;
}

async function cmdRunStatus(values, positionals) {
  const id = positionals[0] || values.id || latestRunId();
  if (!id) { fail('No run id given and no previous run found.'); return; }
  const run = await readRun(id);
  if (!run) { fail(`Run not found: ${id}`, 1); return; }
  if (values.json) printJson(run);
  else process.stdout.write(`${formatRun(run)}\n`);
}

async function cmdReport(values, positionals) {
  const id = positionals[0] || values.id || latestRunId();
  if (!id) { fail('No run id given and no previous run found.'); return; }
  const run = await readRun(id);
  if (!run) { fail(`Run not found: ${id}`, 1); return; }
  if (values.json) {
    printJson(run);
    return;
  }
  const lines = [formatRun(run)];
  lines.push('');
  lines.push(`run file: ${path.join(RUNS_DIR, id, 'run.json')}`);
  lines.push(`logs: ${path.join(LOGS_DIR, id)}`);
  process.stdout.write(`${lines.join('\n')}\n`);
}

async function cmdSmoke(values) {
  const id = values.adapter;
  if (!id) { fail('smoke requires --adapter <registered-agent-id>.'); return; }
  const config = loadConfig();
  if (!agentIds(config).includes(id)) { fail(`Unknown agent: ${id}`); return; }
  let release = null;
  try {
    release = await acquireFileLock(RUN_LOCK, { timeoutMs: 15_000, label: 'agent-bridge smoke' });
  } catch (error) {
    fail(`Cannot run smoke: ${error?.message ?? error}`, 3);
    return;
  }
  try {
    const result = await runLiveProbe(id, { config });
    if (values.json) printJson(result);
    else {
      const lines = [
        `smoke ${id}: ${result.ok ? 'OK' : 'FAIL'}`,
        `latency: ${formatDuration(result.latencyMs)}`,
        `cost: ${JSON.stringify(result.cost)}`,
        result.error ? `error: ${result.error.kind} - ${truncate(result.error.message, 1200)}` : null,
      ].filter(Boolean);
      process.stdout.write(`${lines.join('\n')}\n`);
    }
    process.exitCode = result.ok ? 0 : 1;
  } finally {
    if (release) release();
  }
}

async function cmdDoctor(values) {
  const config = loadConfig();
  const status = await probeAll({ config, order: config.order });
  const checks = [];
  checks.push({ name: 'node', ok: Number(process.versions.node.split('.')[0]) >= 22, detail: process.version });
  checks.push({ name: 'bridge-home', ok: fs.existsSync(BRIDGE_HOME), detail: BRIDGE_HOME });
  checks.push({ name: 'config', ok: fs.existsSync(CONFIG_PATH), detail: CONFIG_PATH });
  checks.push({
    name: 'mcp-server',
    ok: fs.existsSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server', 'mcp-server.mjs')),
    detail: 'server/mcp-server.mjs',
  });
  for (const item of status.adapters) {
    checks.push({
      name: `adapter:${item.id}`,
      ok: item.installed && item.auth !== 'missing',
      detail: `installed=${item.installed} auth=${item.auth} quota=${item.quota.status}${item.entry ? ` entry=${item.entry}` : ''}`,
    });
  }
  const ok = checks.every((c) => c.ok);
  if (values.json) printJson({ ok, at: nowIso(), checks, status });
  else {
    const lines = [`Agent Bridge doctor | ${ok ? 'OK' : 'ISSUES FOUND'}`];
    for (const c of checks) lines.push(`${c.ok ? 'PASS' : 'WARN'} ${c.name}: ${c.detail}`);
    lines.push('');
    lines.push(formatStatus(status));
    process.stdout.write(`${lines.join('\n')}\n`);
  }
  process.exitCode = ok ? 0 : 1;
}

async function cmdConfig(values, positionals) {
  const action = positionals[0] || 'get';
  if (action === 'get') {
    const config = loadConfig();
    if (values.json) printJson(config);
    else process.stdout.write(`${JSON.stringify(config, null, 2)}\n`);
    return;
  }
  if (action === 'set-order') {
    const order = orderList(positionals[1] || values.order, loadConfig());
    if (!positionals[1] && !values.order) { fail('set-order requires an order, e.g. opencode,qoder,codebuddy,copilot,trae'); return; }
    const saved = saveOrder(order, values.mode);
    process.stdout.write(`order set: ${saved.join(' -> ')}\n`);
    return;
  }
  fail(`Unknown config action: ${action}. Use get or set-order.`);
}

async function cmdAgents(values, positionals) {
  const action = positionals[0] || 'list';
  const config = loadConfig();
  if (action === 'list') {
    const agents = agentIds(config).map((id) => {
      const cfg = config.adapters[id];
      return {
        id,
        label: cfg.label || id,
        enabled: cfg.enabled !== false,
        transport: cfg.transport === 'acp' ? 'acp' : 'cli',
        capabilities: cfg.capabilities || { read: true, write: true },
        permissions: cfg.permissions || 'agent-managed',
        models: cfg.models || {},
        source: cfg.source || 'builtin',
      };
    });
    if (values.json) printJson({ registry: REGISTRY_PATH, agents });
    else process.stdout.write(`${agents.map((agent) => `${agent.id}\t${agent.transport}\t${agent.label}\t${agent.enabled ? 'enabled' : 'disabled'}`).join('\n')}\n`);
    return;
  }
  if (action === 'add') {
    if (!values.file) { fail('agents add requires --file <agent.json>.'); return; }
    try {
      const definition = JSON.parse(fs.readFileSync(path.resolve(values.file), 'utf8'));
      const saved = saveAgentDefinition(definition);
      if (values.json) printJson(saved);
      else process.stdout.write(`agent added: ${saved.id}\n`);
    } catch (error) {
      fail(error.message);
    }
    return;
  }
  if (action === 'remove') {
    const id = positionals[1];
    if (!id) { fail('agents remove requires <id>.'); return; }
    try {
      const registry = removeAgentDefinition(id);
      if (values.json) printJson(registry);
      else process.stdout.write(`agent removed: ${id.toLowerCase()}\n`);
    } catch (error) {
      fail(error.message);
    }
    return;
  }
  if (action === 'test') {
    const id = positionals[1];
    if (!id) { fail('agents test requires <id>.'); return; }
    if (!agentIds(config).includes(id)) { fail(`Unknown agent: ${id}`); return; }
    const result = await probeAdapter(id, { config, refresh: true });
    if (values.json) printJson(result);
    else process.stdout.write(`${formatStatus({ generatedAt: nowIso(), order: [id], routing: config.routing, adapters: [{ ...result, order: 1 }], summary: { ready: result.ready ? [id] : [], blocked: result.ready ? [] : [{ id, reason: 'not ready' }] } })}\n`);
    process.exitCode = result.ready ? 0 : 1;
    return;
  }
  fail(`Unknown agents action: ${action}. Use list, add, remove, or test.`);
}

async function cmdControllers(values, positionals) {
  const action = positionals[0] || 'list';
  const registry = loadRegistry();
  if (action === 'list') {
    const controllers = Object.values(registry.controllers);
    if (values.json) printJson({ registry: REGISTRY_PATH, controllers });
    else process.stdout.write(`${controllers.map((item) => `${item.id}\t${item.label}\t${item.bridgeHome}`).join('\n')}\n`);
    return;
  }
  if (action === 'add') {
    const id = values.id || positionals[1];
    if (!id || !values['bridge-home']) { fail('controllers add requires --id <id> and --bridge-home <dir>.'); return; }
    try {
      const saved = saveControllerDefinition({ id, label: values.label || id, bridgeHome: values['bridge-home'] });
      if (values.json) printJson(saved);
      else process.stdout.write(`controller added: ${saved.id}\n`);
    } catch (error) {
      fail(error.message);
    }
    return;
  }
  if (action === 'remove') {
    const id = positionals[1];
    if (!id) { fail('controllers remove requires <id>.'); return; }
    try {
      const next = removeControllerDefinition(id);
      if (values.json) printJson(next);
      else process.stdout.write(`controller removed: ${id.toLowerCase()}\n`);
    } catch (error) {
      fail(error.message);
    }
    return;
  }
  fail(`Unknown controllers action: ${action}. Use list, add, or remove.`);
}

async function cmdRegistry(values, positionals) {
  const action = positionals[0] || 'status';
  if (action === 'status') {
    const registry = listRegistry();
    if (values.json) printJson(registry);
    else process.stdout.write(`${JSON.stringify(registry, null, 2)}\n`);
    return;
  }
  if (action === 'on' || action === 'off') {
    const registry = setRegistryEnabled(action === 'on');
    if (values.json) printJson(registry);
    else process.stdout.write(`registry ${action === 'on' ? 'enabled' : 'disabled'}\n`);
    return;
  }
  fail(`Unknown registry action: ${action}. Use status, on, or off.`);
}

async function cmdRewards(values, positionals) {
  const action = positionals[0] || 'status';
  const platform = positionals[1];
  if (action === 'status') {
    const result = { rewards: await getRewardsView(), reminder: await reminderStatus() };
    if (values.json) printJson(result);
    else process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
    return;
  }
  if (action === 'open') {
    if (!REWARD_IDS.includes(platform)) { fail('rewards open requires workbuddy, trae, or qoder.'); return; }
    printJson(await openOfficialEntry(platform));
    return;
  }
  if (action === 'confirm') {
    if (!REWARD_IDS.includes(platform)) { fail('rewards confirm requires workbuddy, trae, or qoder.'); return; }
    printJson(await confirmReward(platform));
    return;
  }
  if (action === 'clear') {
    if (!REWARD_IDS.includes(platform)) { fail('rewards clear requires workbuddy, trae, or qoder.'); return; }
    printJson(await clearRewardConfirmation(platform));
    return;
  }
  if (action === 'reminder') {
    const mode = positionals[1];
    if (mode === 'status') {
      printJson({ settings: await getReminderSettings(), task: await reminderStatus() });
      return;
    }
    if (!['on', 'off'].includes(mode)) { fail('rewards reminder requires on, off, or status.'); return; }
    const current = await getReminderSettings();
    const result = await configureReminder({
      enabled: mode === 'on',
      time: values.time || current.time,
      platforms: current.platforms,
    });
    printJson(result);
    return;
  }
  if (action === 'remind') {
    printJson(await runDailyReminder());
    return;
  }
  if (action === 'toast') {
    if (!REWARD_IDS.includes(platform)) { fail('rewards toast requires workbuddy, trae, or qoder.'); return; }
    printJson(await showRewardToast(platform));
    return;
  }
  fail(`Unknown rewards action: ${action}. Use status, open, confirm, clear, reminder, remind, or toast.`);
}

async function main() {
  const { values, positionals } = parse(process.argv.slice(2));
  if (values.help || positionals[0] === 'help') {
    process.stdout.write(HELP);
    return;
  }
  const command = positionals[0] || 'status';
  switch (command) {
    case 'status':
      await cmdStatus(values);
      break;
    case 'rewards':
      await cmdRewards(values, positionals.slice(1));
      break;
    case 'run':
      await cmdRun(values, positionals.slice(1));
      break;
    case 'run-status':
      await cmdRunStatus(values, positionals.slice(1));
      break;
    case 'cancel': {
      const result = await cancelRun(positionals[1] || values.id);
      if (!result) fail('Invalid or unknown run id.', 1);
      else printJson(result);
      break;
    }
    case 'report':
      await cmdReport(values, positionals.slice(1));
      break;
    case 'smoke':
      await cmdSmoke(values);
      break;
    case 'doctor':
      await cmdDoctor(values);
      break;
    case 'agents':
      await cmdAgents(values, positionals.slice(1));
      break;
    case 'controllers':
      await cmdControllers(values, positionals.slice(1));
      break;
    case 'registry':
      await cmdRegistry(values, positionals.slice(1));
      break;
    case 'config':
      await cmdConfig(values, positionals.slice(1));
      break;
    case 'console': {
      const port = values.port === undefined ? 0 : Number(values.port);
      if (!Number.isSafeInteger(port) || port < 0 || port > 65535) {
        fail('Console port must be between 0 and 65535.');
        return;
      }
      const { launchLocalConsole } = await import('../server/local-console.mjs');
      await launchLocalConsole({ open: !values['no-open'], port });
      break;
    }
    default:
      fail(`Unknown command: ${command}\n\n${HELP}`);
  }
}

main().catch((error) => {
  process.stderr.write(`${error?.stack || error}\n`);
  process.exitCode = 1;
});
