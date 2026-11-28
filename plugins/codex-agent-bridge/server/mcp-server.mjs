#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ADAPTER_IDS,
  BRIDGE_HOME,
  BRIDGE_HOST,
  CONFIG_PATH,
  RUNS_DIR,
  bridgePaths,
  loadConfig,
  normalizeOrder,
  saveModels,
} from '../src/config.mjs';
import { probeAll, runLiveProbe } from '../src/probe.mjs';
import { COPILOT_LOGIN_PATTERN, isCopilotLogin, queryCopilotQuota } from '../src/copilot-quota-client.mjs';
import { formatRun, isTerminal, readRun } from '../src/runner.mjs';
import { latestRunId } from '../src/state.mjs';
import {
  acquireFileLock,
  newId,
  nowIso,
  readJsonSync,
  sleep,
  truncate,
  writeJson,
  writeJsonSync,
} from '../src/util.mjs';
import { RUN_LOCK } from '../src/config.mjs';
import { workspaceStateConflict } from '../src/workspace-lock.mjs';
import { normalizeStage } from '../src/stage.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, '..', 'bin', 'agent-bridge.mjs');
const VERSION = '0.1.6';

const TOOLS = [
  {
    name: 'bridge_status',
    description: 'Probe the configured agent CLIs: installation, authentication, quota/cooldown state, observed cost and call order. Static by default; live=true sends one tiny real request per adapter (costs a small amount of quota).',
    inputSchema: {
      type: 'object',
      properties: {
        live: { type: 'boolean', description: 'Send one tiny request to verify callability and measure latency/cost.' },
        adapter: { type: 'string', enum: ADAPTER_IDS, description: 'Limit a live probe to one adapter.' },
        refresh: { type: 'boolean', description: 'Ignore the static probe cache.' },
        order: { type: 'array', items: { type: 'string', enum: ADAPTER_IDS }, description: 'Override the displayed order.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'bridge_copilot_quota',
    description: 'Query the named GitHub account’s Copilot entitlement via the optional Copilot SDK. No model session is started. Ask the user for the exact GitHub login if it is unknown.',
    inputSchema: {
      type: 'object',
      required: ['login'],
      properties: {
        login: { type: 'string', pattern: COPILOT_LOGIN_PATTERN, description: 'Expected GitHub login, checked against the current local sign-in.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'bridge_run',
    description: 'Delegate a scoped coding or read-only review task to the first usable agent CLI in priority order. Runs detached; returns a run_id immediately if the task is still in progress. Always pass verify commands for write tasks.',
    inputSchema: {
      type: 'object',
      required: ['task', 'cwd'],
      properties: {
        task: { type: 'string', description: 'Self-contained task specification: goal, scope, constraints, expected report.' },
        cwd: { type: 'string', description: 'Absolute workspace directory for the delegated CLI.' },
        mode: { type: 'string', enum: ['write', 'read'], description: 'write (default) or read-only review.' },
        verify: { type: 'array', items: { type: 'string' }, description: 'Commands the bridge reruns itself; all must exit 0 for success.' },
        order: { type: 'array', items: { type: 'string', enum: ADAPTER_IDS }, description: 'Override adapter order for this run.' },
        adapter: { type: 'string', enum: ADAPTER_IDS, description: 'Use only this adapter.' },
        stage: {
          type: 'object',
          description: 'Opt into a controller-planned write stage. Requires a clean checkout of the accepted baseline.',
          required: ['id', 'baseline'],
          properties: {
            id: { type: 'string', pattern: '^[A-Za-z0-9._-]+$', maxLength: 80 },
            baseline: { type: 'string', pattern: '^(?:[0-9a-f]{40}|[0-9a-f]{64})$' },
            handoff: { type: 'string', maxLength: 4000, description: 'Accepted artifacts, verification and assumptions the next adapter needs.' },
          },
          additionalProperties: false,
        },
        model: { type: 'string', description: 'Override model for this run.' },
        timeout_sec: { type: 'number', description: 'Per-attempt timeout in seconds (default 900).' },
        max_attempts: { type: 'number', description: 'Total attempts across adapters (default 4).' },
        force: { type: 'boolean', description: 'Ignore auth/quota/cooldown preflight blocks.' },
        wait_seconds: { type: 'number', description: 'How long to wait for completion before returning run_id (default 20, max 90).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'bridge_wait',
    description: 'Wait for a detached bridge run to finish, or return its current progress.',
    inputSchema: {
      type: 'object',
      required: ['run_id'],
      properties: {
        run_id: { type: 'string' },
        wait_seconds: { type: 'number', description: 'Maximum wait (default 30, max 90).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'bridge_report',
    description: 'Read the full evidence bundle for a run: attempts, verification output, changed files, cost, logs and final report.',
    inputSchema: {
      type: 'object',
      properties: { run_id: { type: 'string', description: 'Defaults to the latest run.' } },
      additionalProperties: false,
    },
  },
  {
    name: 'bridge_config',
    description: 'Read the host configuration or save adapter order and model preferences.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'set_order', 'set_models'], description: 'Default get.' },
        order: { type: 'array', items: { type: 'string', enum: ADAPTER_IDS } },
        adapter: { type: 'string', enum: ADAPTER_IDS },
        mode: { type: 'string', enum: ['read', 'write'] },
        models: { type: 'array', items: { type: 'string' }, minItems: 1, maxItems: 20 },
      },
      additionalProperties: false,
    },
  },
];

function textResult(value, isError = false) {
  const text = typeof value === 'string' ? value : JSON.stringify(value, null, 2);
  return { content: [{ type: 'text', text }], isError };
}

function summarizeRun(run) {
  if (!run) return null;
  return {
    run_id: run.id,
    status: run.status,
    mode: run.request?.mode,
    cwd: run.request?.cwd,
    created_at: run.createdAt,
    finished_at: run.finishedAt,
    winner: run.result ? { adapter: run.result.adapter, model: run.result.model } : null,
    ...(run.request?.stage ? { stage: run.request.stage } : {}),
    error: run.error ? { kind: run.error.kind, message: truncate(run.error.message, 1600) } : null,
    skipped: run.skipped || [],
    attempts: (run.attempts || []).map((a) => ({
      index: a.index,
      adapter: a.adapter,
      model: a.model,
      status: a.status,
      duration_ms: a.durationMs,
      error: a.error ? { kind: a.error.kind, message: truncate(a.error.message, 900) } : null,
      verify: (a.verify || []).map((v) => ({ command: v.command, ok: v.ok, code: v.code })),
      changed_files: a.evidence?.changedFiles || [],
      report: truncate(a.result?.text || '', 2500),
    })),
    changed_files: run.evidence?.summary?.changedFiles || run.result?.changedFiles || [],
    push_detected: !!run.evidence?.summary?.pushDetected,
    logs: path.join(BRIDGE_HOME, 'logs', run.id),
    run_file: path.join(RUNS_DIR, run.id, 'run.json'),
  };
}

function runText(run) {
  const summary = summarizeRun(run);
  const lines = [formatRun(run)];
  if (summary && ['starting', 'running'].includes(summary.status)) {
    lines.push('');
    lines.push(`Still running. Call bridge_wait with run_id=${run.id}.`);
  }
  return lines.join('\n');
}

async function waitForRun(id, seconds) {
  const deadline = Date.now() + Math.max(0, Math.min(90, Number(seconds) || 0)) * 1000;
  let run = await readRun(id);
  while (!isTerminal(run) && Date.now() < deadline) {
    await sleep(600);
    run = await readRun(id);
  }
  return run;
}

async function startRun(args) {
  const id = newId('run');
  const cwd = path.resolve(String(args.cwd));
  if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
    return textResult(`cwd is not a directory: ${cwd}`, true);
  }
  const conflict = workspaceStateConflict(cwd, BRIDGE_HOME);
  if (conflict) return textResult(conflict, true);
  const task = String(args.task || '').trim();
  if (!task) return textResult('task is empty', true);
  if (task.length > 120_000) return textResult('task is too long (max 120000 chars)', true);
  let stage;
  try {
    stage = normalizeStage(args.stage);
    if (stage && args.mode === 'read') throw new Error('Staged runs require write mode.');
  } catch (error) {
    return textResult(error.message, true);
  }
  const request = {
    id,
    task,
    cwd,
    mode: args.mode === 'read' ? 'read' : 'write',
    verify: Array.isArray(args.verify) ? args.verify.map(String) : [],
    order: stage ? args.order : (Array.isArray(args.order) && args.order.length ? normalizeOrder(args.order) : undefined),
    adapter: args.adapter || undefined,
    model: args.model || undefined,
    timeoutSec: args.timeout_sec,
    maxAttempts: args.max_attempts,
    force: !!args.force,
    ...(stage ? { stage } : {}),
  };
  const { requestFile, runFile, logDir } = bridgePaths(id);
  const createdAt = nowIso();
  const starting = { id, request, status: 'starting', createdAt, updatedAt: createdAt, attempts: [] };
  await writeJson(requestFile, request);
  await writeJson(runFile, starting);

  async function recordWorkerExit(detail) {
    const run = await readRun(id) || starting;
    if (isTerminal(run)) return;
    const booting = run.status === 'starting';
    const finishedAt = nowIso();
    await writeJson(runFile, {
      ...run,
      status: booting ? 'failed' : 'interrupted',
      finishedAt,
      updatedAt: finishedAt,
      error: {
        kind: booting ? 'worker_start' : 'interrupted',
        message: `Bridge worker exited ${booting ? 'before starting the run' : 'before completing the run'} (${detail}). See worker.stderr.log in the run log directory.`,
      },
    });
  }

  let child;
  let stderr;
  try {
    fs.mkdirSync(logDir, { recursive: true });
    stderr = fs.openSync(path.join(logDir, 'worker.stderr.log'), 'a');
    child = spawn(process.execPath, [CLI, 'run', '--request-file', requestFile, '--json'], {
      cwd,
      detached: true,
      stdio: ['ignore', 'ignore', stderr],
      windowsHide: true,
      env: { ...process.env, AGENT_BRIDGE_HOME: BRIDGE_HOME },
    });
  } catch (error) {
    await recordWorkerExit(error.code || 'spawn failed');
  } finally {
    if (stderr !== undefined) fs.closeSync(stderr);
  }
  if (child) {
    let launchError;
    child.once('error', (error) => { launchError = error.code || 'spawn failed'; });
    child.once('close', (code, signal) => {
      recordWorkerExit(launchError || signal || `exit code ${code}`).catch(() => {
        process.stderr.write(`Could not save worker exit for run ${id}.\n`);
      });
    });
    child.unref();
  }
  const waited = await waitForRun(id, args.wait_seconds ?? 20);
  return textResult({
    ...summarizeRun(waited || starting),
    report: runText(waited || starting),
  }, waited?.status === 'failed');
}

async function statusTool(args) {
  const config = loadConfig();
  const live = !!args.live;
  let release = null;
  if (live) {
    try {
      release = await acquireFileLock(RUN_LOCK, { timeoutMs: 5_000, label: 'agent-bridge status' });
    } catch (error) {
      return textResult(`Cannot run live probe while another run is active: ${error?.message ?? error}`, true);
    }
  }
  try {
    const order = Array.isArray(args.order) && args.order.length ? normalizeOrder(args.order) : config.order;
    if (live && args.adapter) {
      if (!ADAPTER_IDS.includes(args.adapter)) return textResult(`Unknown adapter: ${args.adapter}`, true);
      const configWithOne = { ...config, order: [args.adapter] };
      const status = await probeAll({ config: configWithOne, order: [args.adapter], live: true, refresh: !!args.refresh });
      status.bridgeHome = BRIDGE_HOME;
      return textResult(status);
    }
    const status = await probeAll({ config, order, live, refresh: !!args.refresh });
    status.bridgeHome = BRIDGE_HOME;
    return textResult(status);
  } finally {
    if (release) release();
  }
}

async function reportTool(args) {
  const id = args.run_id || latestRunId();
  if (!id) return textResult('No runs yet.', true);
  const run = await readRun(id);
  if (!run) return textResult(`Run not found: ${id}`, true);
  return textResult({ ...summarizeRun(run), full: run, report: runText(run) });
}

function configTool(args) {
  const action = args.action || 'get';
  if (action === 'get') return textResult({ ...loadConfig(), host: BRIDGE_HOST, bridgeHome: BRIDGE_HOME });
  if (action === 'set_models') {
    try {
      const models = saveModels(args.adapter, args.mode, args.models);
      return textResult({ ok: true, host: BRIDGE_HOST, adapter: args.adapter, mode: args.mode, models });
    } catch (error) {
      return textResult(error.message, true);
    }
  }
  if (action === 'set_order') {
    const order = normalizeOrder(args.order || []);
    const raw = readJsonSync(CONFIG_PATH, {}) || {};
    raw.order = order;
    raw.routing = { ...(raw.routing || {}), write: order, read: order };
    writeJsonSync(CONFIG_PATH, raw);
    return textResult({ ok: true, order });
  }
  return textResult(`Unknown action: ${action}`, true);
}

async function callTool(name, args) {
  switch (name) {
    case 'bridge_status':
      return statusTool(args || {});
    case 'bridge_copilot_quota':
      if (!isCopilotLogin(args?.login)) return textResult('A valid GitHub login is required.', true);
      return textResult(await queryCopilotQuota(args.login));
    case 'bridge_run':
      return startRun(args || {});
    case 'bridge_wait': {
      if (!args?.run_id) return textResult('run_id is required', true);
      const run = await waitForRun(args.run_id, args.wait_seconds ?? 30);
      if (!run) return textResult(`Run not found: ${args.run_id}`, true);
      return textResult({ ...summarizeRun(run), report: runText(run) }, isTerminal(run) && run.status === 'failed');
    }
    case 'bridge_report':
      return reportTool(args || {});
    case 'bridge_config':
      return configTool(args || {});
    default:
      return textResult(`Unknown tool: ${name}`, true);
  }
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function handleMessage(message) {
  if (!message || typeof message !== 'object') return;
  const { id, method, params } = message;
  if (message.id === undefined && method) {
    // Notification: initialized, cancelled, etc.
    return;
  }
  try {
    if (method === 'initialize') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'agent-bridge', version: VERSION },
          instructions: [
            'Agent Bridge delegates scoped coding and verification to local agent CLIs.',
            'Call bridge_status before delegating; call bridge_run with explicit verify commands for write tasks.',
            'Never accept a delegated CLI self-report: read bridge_report, inspect changed files, and rerun important validation yourself.',
          ].join(' '),
        },
      });
      return;
    }
    if (method === 'ping') {
      send({ jsonrpc: '2.0', id, result: {} });
      return;
    }
    if (method === 'tools/list') {
      send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }
    if (method === 'tools/call') {
      const name = params?.name;
      const result = await callTool(name, params?.arguments || {});
      send({ jsonrpc: '2.0', id, result });
      return;
    }
    if (method === 'notifications/initialized' || method === 'notifications/cancelled') {
      return;
    }
    send({ jsonrpc: '2.0', id, error: { code: -32601, message: `Method not found: ${method}` } });
  } catch (error) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: -32603, message: String(error?.message || error) },
    });
  }
}

let buffer = '';
function consumeBuffer() {
  while (true) {
    if (buffer.startsWith('Content-Length:')) {
      const headerEnd = buffer.indexOf('\r\n\r\n');
      if (headerEnd === -1) return;
      const header = buffer.slice(0, headerEnd);
      const match = header.match(/Content-Length:\s*(\d+)/i);
      if (!match) {
        buffer = buffer.slice(headerEnd + 4);
        continue;
      }
      const length = Number(match[1]);
      const start = headerEnd + 4;
      if (buffer.length < start + length) return;
      const payload = buffer.slice(start, start + length);
      buffer = buffer.slice(start + length);
      try { void handleMessage(JSON.parse(payload)); } catch (error) { console.error(`[agent-bridge] bad JSON: ${error.message}`); }
      continue;
    }
    const newline = buffer.indexOf('\n');
    if (newline === -1) return;
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    try { void handleMessage(JSON.parse(line)); } catch (error) { console.error(`[agent-bridge] bad JSON line: ${error.message}`); }
  }
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  buffer += chunk;
  consumeBuffer();
});
process.stdin.on('end', () => process.exit(0));
process.on('uncaughtException', (error) => console.error(`[agent-bridge] uncaught: ${error?.stack || error}`));
process.on('unhandledRejection', (error) => console.error(`[agent-bridge] unhandled: ${error?.stack || error}`));

console.error(`[agent-bridge] MCP server ${VERSION} ready · ${BRIDGE_HOME}`);
