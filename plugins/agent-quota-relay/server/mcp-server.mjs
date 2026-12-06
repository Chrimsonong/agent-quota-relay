#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  BRIDGE_HOME,
  BRIDGE_HOST,
  RUNS_DIR,
  agentIds,
  bridgePaths,
  loadConfig,
  normalizeOrder,
  parseRunTimeout,
  saveModels,
  saveOrder,
} from '../src/config.mjs';
import { probeStatus } from '../src/probe.mjs';
import { cancelRun, formatRun, interruptedStop, isTerminal, isValidRunId, parseRunMode, readRun } from '../src/runner.mjs';
import { latestRunId } from '../src/state.mjs';
import {
  newId,
  nowIso,
  sleep,
  truncate,
  writeJson,
} from '../src/util.mjs';
import { workspaceStateConflict } from '../src/workspace-lock.mjs';
import { normalizeStage } from '../src/stage.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLI = path.join(__dirname, '..', 'bin', 'agent-bridge.mjs');
const VERSION = '0.5.2';
const AGENT_ID = { type: 'string', pattern: '^[a-z0-9][a-z0-9._-]{0,63}$', description: 'Registered agent id. Call bridge_agents to list available ids.' };
const RUN_ID = { type: 'string', pattern: '^[A-Za-z0-9][A-Za-z0-9_-]{0,119}$', description: 'Run id returned by bridge_run.' };

const TOOLS = [
  {
    name: 'bridge_status',
    description: 'Probe the configured agent CLIs: installation, authentication, availability/cooldown state, observed cost and call order. Static by default; live=true sends one tiny real request per adapter (costs a small amount of quota).',
    inputSchema: {
      type: 'object',
      properties: {
        live: { type: 'boolean', description: 'Send one tiny request to verify callability and measure latency/cost.' },
        adapter: { ...AGENT_ID, description: 'Limit a live probe to one registered agent.' },
        refresh: { type: 'boolean', description: 'Ignore the static probe cache.' },
        order: { type: 'array', items: AGENT_ID, description: 'Override the displayed order.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'bridge_run',
    description: 'Delegate a scoped coding or read-only review task to the first usable agent CLI. Read bridge_status preferences before planning eligible staged work. Runs detached; always pass verify commands for write tasks.',
    inputSchema: {
      type: 'object',
      required: ['task', 'cwd'],
      properties: {
        task: { type: 'string', description: 'Self-contained task specification: goal, scope, constraints, expected report.' },
        cwd: { type: 'string', description: 'Absolute workspace directory for the delegated CLI.' },
        read_roots: {
          type: 'array',
          items: { type: 'string', description: 'Absolute read-only file or directory outside the workspace.' },
          maxItems: 16,
          description: 'Explicit read-only roots. Adapters that cannot grant read-only access are skipped.',
        },
        mode: { type: 'string', enum: ['write', 'read'], description: 'write (default) or read-only review.' },
        verify: { type: 'array', items: { type: 'string' }, description: 'Commands the bridge reruns itself; all must exit 0 for success.' },
        order: { type: 'array', items: AGENT_ID, description: 'Override agent order for this run.' },
        adapter: { ...AGENT_ID, description: 'Use only this registered agent.' },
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
        timeout_sec: { type: 'number', minimum: 1, maximum: 86400, description: 'Override the per-attempt adapter or policy timeout in seconds.' },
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
        run_id: RUN_ID,
        wait_seconds: { type: 'number', description: 'Maximum wait (default 30, max 90).' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'bridge_cancel',
    description: 'Request a stop for a supported run in this host. Use bridge_wait or bridge_report to confirm the outcome and inspect workspace changes before retrying.',
    inputSchema: {
      type: 'object',
      required: ['run_id'],
      properties: { run_id: RUN_ID },
      additionalProperties: false,
    },
  },
  {
    name: 'bridge_report',
    description: 'Read the full evidence bundle for a run: attempts, verification output, changed files, cost, logs and final report.',
    inputSchema: {
      type: 'object',
      properties: { run_id: { ...RUN_ID, description: 'Defaults to the latest run.' } },
      additionalProperties: false,
    },
  },
  {
    name: 'bridge_agents',
    description: 'Read-only discovery of registered execution agents, their transport, capabilities, permissions and configured models. Agent registration is local-only.',
    inputSchema: {
      type: 'object',
      properties: {
        adapter: { ...AGENT_ID, description: 'Optional agent id; omit to list all registered agents.' },
      },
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
        order: { type: 'array', items: AGENT_ID },
        adapter: AGENT_ID,
        mode: { type: 'string', enum: ['read', 'write'], description: 'Required for set_models. Optional for set_order; omitted updates both modes.' },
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
    progress: run.progress ?? null,
    stop: run.stop ?? null,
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
      ...(a.timeoutSec === undefined ? {} : { timeout_sec: a.timeoutSec }),
      error: a.error ? { kind: a.error.kind, message: truncate(a.error.message, 900) } : null,
      verify: (a.verify || []).map((v) => ({ command: v.command, ok: v.ok, code: v.code })),
      changed_files: a.evidence?.changedFiles || [],
      ...(a.evidence?.incomplete ? { evidence_incomplete: true } : {}),
      candidate_report_available: a.status === 'failed' && typeof a.result?.text === 'string' && !!a.result.text.trim(),
      report: truncate(a.result?.text || '', 2500),
    })),
    changed_files: run.evidence?.summary?.changedFiles || run.result?.changedFiles || [],
    changed_during_run: run.evidence?.summary?.changedDuringRun || [],
    ...(run.evidence?.summary?.incomplete ? { evidence_incomplete: true } : {}),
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
  let mode, timeoutSec;
  try {
    mode = parseRunMode(args.mode);
    if (args.timeout_sec !== undefined && typeof args.timeout_sec !== 'number') {
      throw new Error('timeout_sec must be a number.');
    }
    timeoutSec = parseRunTimeout(args.timeout_sec, 'timeout_sec');
  } catch (error) {
    return textResult(error.message, true);
  }
  const config = loadConfig();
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
    if (stage && mode === 'read') throw new Error('Staged runs require write mode.');
  } catch (error) {
    return textResult(error.message, true);
  }
  if (args.adapter && !agentIds(config).includes(args.adapter)) return textResult(`Unknown agent: ${args.adapter}`, true);
  if (Array.isArray(args.order) && args.order.some((agent) => !agentIds(config).includes(agent))) {
    return textResult('Run order contains an unknown agent.', true);
  }
  const request = {
    id,
    task,
    cwd,
    mode,
    readRoots: Array.isArray(args.read_roots) ? args.read_roots.map(String) : [],
    verify: Array.isArray(args.verify) ? args.verify.map(String) : [],
    order: stage ? args.order : (Array.isArray(args.order) && args.order.length ? normalizeOrder(args.order, config) : undefined),
    adapter: args.adapter || undefined,
    model: args.model || undefined,
    timeoutSec,
    maxAttempts: args.max_attempts,
    force: !!args.force,
    ...(stage ? { stage } : {}),
  };
  const { requestFile, runFile, logDir } = bridgePaths(id);
  const createdAt = nowIso();
  const starting = { id, request, status: 'starting', controlVersion: 1, createdAt, updatedAt: createdAt, attempts: [] };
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
      progress: null,
      stop: interruptedStop(run),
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
  }, ['failed', 'cancelled'].includes(waited?.status));
}

async function statusTool(args) {
  const config = loadConfig();
  const live = !!args.live;
  let order = Array.isArray(args.order) && args.order.length ? normalizeOrder(args.order, config) : config.order;
  if (live && args.adapter) {
    if (!agentIds(config).includes(args.adapter)) return textResult(`Unknown agent: ${args.adapter}`, true);
    order = [args.adapter];
  }
  const status = await probeStatus({ config, order, live, refresh: !!args.refresh, bridgeHome: BRIDGE_HOME });
  return textResult(status, status.liveProbe?.status === 'busy');
}

async function reportTool(args) {
  const id = args.run_id || latestRunId();
  if (!id) return textResult('No runs yet.', true);
  if (!isValidRunId(id)) return textResult('Invalid run_id.', true);
  const run = await readRun(id);
  if (!run) return textResult(`Run not found: ${id}`, true);
  return textResult({ ...summarizeRun(run), full: run, report: runText(run) });
}

async function agentsTool(args) {
  const config = loadConfig();
  const ids = agentIds(config);
  if (args.adapter && !ids.includes(args.adapter)) return textResult(`Unknown agent: ${args.adapter}`, true);
  const selected = args.adapter ? [args.adapter] : ids;
  const agents = selected.map((id) => {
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
      hostId: cfg.hostId || null,
    };
  });
  return textResult({ host: BRIDGE_HOST, registry: config.registry, agents });
}

async function configTool(args) {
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
    try {
      const order = saveOrder(args.order || [], args.mode);
      return textResult({ ok: true, order, ...(args.mode ? { mode: args.mode } : {}) });
    } catch (error) {
      return textResult(error.message, true);
    }
  }
  return textResult(`Unknown action: ${action}`, true);
}

async function callTool(name, args) {
  switch (name) {
    case 'bridge_status':
      return statusTool(args || {});
    case 'bridge_run':
      return startRun(args || {});
    case 'bridge_wait': {
      if (!args?.run_id) return textResult('run_id is required', true);
      if (!isValidRunId(args.run_id)) return textResult('Invalid run_id.', true);
      const run = await waitForRun(args.run_id, args.wait_seconds ?? 30);
      if (!run) return textResult(`Run not found: ${args.run_id}`, true);
      return textResult({ ...summarizeRun(run), report: runText(run) }, ['failed', 'cancelled'].includes(run.status));
    }
    case 'bridge_report':
      return reportTool(args || {});
    case 'bridge_cancel': {
      if (!isValidRunId(args?.run_id)) return textResult('Invalid run_id.', true);
      const result = await cancelRun(args.run_id);
      if (!result) return textResult(`Run not found: ${args.run_id}`, true);
      return textResult(result);
    }
    case 'bridge_agents':
      return agentsTool(args || {});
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
            'Agent Bridge delegates scoped coding and verification to registered local agents.',
            'Call bridge_agents or bridge_status before delegating; call bridge_run with explicit verify commands for write tasks.',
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

// Content-Length counts bytes, not characters. Keep the read buffer as a Buffer
// so a non-ASCII payload (Chinese prompt text, escaped code) is sliced by the
// same unit the header declares.
const MAX_FRAME_BYTES = 8 * 1024 * 1024;
const MAX_HEADER_BYTES = 8 * 1024;
const FRAME_HEADER_END = Buffer.from('\r\n\r\n', 'latin1');
const FRAME_LENGTH_PREFIX = 'content-length:';
let buffer = Buffer.alloc(0);
let framingFailed = false;

function rejectFraming(message) {
  framingFailed = true;
  buffer = Buffer.alloc(0);
  process.stdin.pause();
  // An invalid frame boundary cannot be resynchronized safely.
  const error = { jsonrpc: '2.0', id: null, error: { code: -32700, message } };
  process.stdout.write(`${JSON.stringify(error)}\n`, () => process.exit(1));
}

function dispatchFrame(payload) {
  try {
    void handleMessage(JSON.parse(payload.toString('utf8')));
  } catch {
    send({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON message.' } });
  }
}

function consumeBuffer() {
  while (buffer.length > 0) {
    if (buffer.toString('latin1', 0, FRAME_LENGTH_PREFIX.length).toLowerCase() === FRAME_LENGTH_PREFIX) {
      const headerEnd = buffer.indexOf(FRAME_HEADER_END);
      if (headerEnd > MAX_HEADER_BYTES || (headerEnd === -1 && buffer.length > MAX_HEADER_BYTES + FRAME_HEADER_END.length - 1)) {
        return rejectFraming('Content-Length header exceeds 8 KiB.');
      }
      if (headerEnd === -1) return;
      const lengths = buffer.toString('latin1', 0, headerEnd).split('\r\n')
        .filter((line) => /^content-length:/i.test(line));
      const match = lengths.length === 1 && /^content-length:[ \t]*([0-9]+)[ \t]*$/i.exec(lengths[0]);
      const start = headerEnd + FRAME_HEADER_END.length;
      const length = match ? Number(match[1]) : NaN;
      if (!Number.isSafeInteger(length) || length < 1 || length > MAX_FRAME_BYTES) {
        return rejectFraming('Content-Length must specify one body between 1 byte and 8 MiB.');
      }
      if (buffer.length < start + length) return;
      const payload = buffer.subarray(start, start + length);
      buffer = buffer.subarray(start + length);
      dispatchFrame(payload);
      continue;
    }
    const newline = buffer.indexOf(0x0a);
    if (newline > MAX_FRAME_BYTES || (newline === -1 && buffer.length > MAX_FRAME_BYTES)) {
      return rejectFraming('NDJSON message exceeds 8 MiB.');
    }
    if (newline === -1) return;
    const line = buffer.subarray(0, newline);
    buffer = buffer.subarray(newline + 1);
    if (!line.toString('utf8').trim()) continue;
    dispatchFrame(line);
  }
}

process.stdin.on('data', (chunk) => {
  if (framingFailed) return;
  buffer = Buffer.concat([buffer, Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8')]);
  consumeBuffer();
});
process.stdin.on('end', () => {
  if (!framingFailed) process.exit(0);
});
process.on('uncaughtException', (error) => console.error(`[agent-bridge] uncaught: ${error?.stack || error}`));
process.on('unhandledRejection', (error) => console.error(`[agent-bridge] unhandled: ${error?.stack || error}`));

console.error(`[agent-bridge] MCP server ${VERSION} ready · ${BRIDGE_HOME}`);
