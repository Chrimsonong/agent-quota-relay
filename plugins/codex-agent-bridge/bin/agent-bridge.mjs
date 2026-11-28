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
  loadConfig,
  normalizeOrder,
} from '../src/config.mjs';
import { ADAPTER_IDS } from '../src/config.mjs';
import { probeAll, formatStatus, runLiveProbe } from '../src/probe.mjs';
import { formatCopilotQuota, isCopilotLogin, queryCopilotQuota } from '../src/copilot-quota-client.mjs';
import { runTask, readRun, isTerminal, formatRun } from '../src/runner.mjs';
import { latestRunId } from '../src/state.mjs';
import {
  acquireFileLock,
  formatDuration,
  nowIso,
  readJsonSync,
  truncate,
  writeJsonSync,
} from '../src/util.mjs';
import { RUN_LOCK } from '../src/config.mjs';

const HELP = `Agent Quota Relay - delegate coding and verification work across local agent CLIs using their existing quotas and plans.

Usage:
  agent-bridge status [--live] [--refresh] [--json] [--order opencode,qoder,codebuddy,copilot,trae]
  agent-bridge quota --login <github-login> [--json]
  agent-bridge run --task <text> --cwd <dir> [options]
  agent-bridge run --task-file <file> --cwd <dir> [options]
  agent-bridge run --request-file <json> [options]
  agent-bridge run-status <run-id> [--json]
  agent-bridge report [run-id] [--json]
  agent-bridge smoke --adapter <id> [--json]
  agent-bridge doctor [--json]
  agent-bridge config [get|set-order <order>]

Run options:
  --mode write|read          write (default) or read-only review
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

Adapters: opencode, qoder, codebuddy, copilot, trae
State: ${BRIDGE_HOME}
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
      refresh: { type: 'boolean' },
      login: { type: 'string' },
      force: { type: 'boolean' },
      task: { type: 'string' },
      'task-file': { type: 'string' },
      'request-file': { type: 'string' },
      cwd: { type: 'string' },
      mode: { type: 'string' },
      verify: { type: 'string', multiple: true },
      order: { type: 'string' },
      adapter: { type: 'string' },
      model: { type: 'string' },
      timeout: { type: 'string' },
      'max-attempts': { type: 'string' },
      id: { type: 'string' },
    },
  });
}

function orderList(value) {
  return normalizeOrder(String(value || '').split(/[,\s]+/).filter(Boolean));
}

function printJson(value) {
  process.stdout.write(`${JSON.stringify(value, null, 2)}\n`);
}

async function cmdStatus(values) {
  const config = loadConfig();
  const order = values.order ? orderList(values.order) : config.order;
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
    verify: values.verify ?? request.verify ?? [],
    order: values.order
      ? (request.stage === undefined ? orderList(values.order) : values.order.split(/[,\s]+/).filter(Boolean))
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
  if (!id) { fail('smoke requires --adapter <opencode|qoder|codebuddy|copilot|trae>.'); return; }
  if (!ADAPTER_IDS.includes(id)) { fail(`Unknown adapter: ${id}`); return; }
  const config = loadConfig();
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
  checks.push({ name: 'node', ok: Number(process.versions.node.split('.')[0]) >= 20, detail: process.version });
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

function cmdConfig(values, positionals) {
  const action = positionals[0] || 'get';
  if (action === 'get') {
    const config = loadConfig();
    if (values.json) printJson(config);
    else process.stdout.write(`${JSON.stringify(config, null, 2)}\n`);
    return;
  }
  if (action === 'set-order') {
    const order = orderList(positionals[1] || values.order);
    if (!positionals[1] && !values.order) { fail('set-order requires an order, e.g. opencode,qoder,codebuddy,copilot,trae'); return; }
    const existing = readJsonSync(CONFIG_PATH, {}) || {};
    existing.order = order;
    existing.routing = { ...(existing.routing || {}), write: order, read: order };
    writeJsonSync(CONFIG_PATH, existing);
    process.stdout.write(`order set: ${order.join(' -> ')}\n`);
    return;
  }
  fail(`Unknown config action: ${action}. Use get or set-order.`);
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
    case 'quota': {
      if (!isCopilotLogin(values.login)) {
        fail('quota requires --login <github-login>.');
        return;
      }
      const snapshot = await queryCopilotQuota(values.login);
      if (values.json) printJson(snapshot);
      else process.stdout.write(`${formatCopilotQuota(snapshot)}\n`);
      break;
    }
    case 'run':
      await cmdRun(values, positionals.slice(1));
      break;
    case 'run-status':
      await cmdRunStatus(values, positionals.slice(1));
      break;
    case 'report':
      await cmdReport(values, positionals.slice(1));
      break;
    case 'smoke':
      await cmdSmoke(values);
      break;
    case 'doctor':
      await cmdDoctor(values);
      break;
    case 'config':
      cmdConfig(values, positionals.slice(1));
      break;
    default:
      fail(`Unknown command: ${command}\n\n${HELP}`);
  }
}

main().catch((error) => {
  process.stderr.write(`${error?.stack || error}\n`);
  process.exitCode = 1;
});
