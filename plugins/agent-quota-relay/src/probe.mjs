import { BRIDGE_HOST, RUN_LOCK, loadConfig, resolveAdapterBin } from './config.mjs';
import { SMOKE_PROMPT, buildInvocation, executeInvocation, getAgentAdapter } from './adapters.mjs';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  applyFailureToState,
  clearCooldown,
  cooldownActive,
  ledgerSummary,
  loadState,
  recordLedger,
  updateAdapterState,
} from './state.mjs';
import { acquireFileLock, nowIso, runProcess, truncate } from './util.mjs';

export const LIVE_PROBE_BUSY_MESSAGE = 'A Relay task or live probe already holds this host’s run lock. Use the available status or check the active run.';

// Providers that report "monthly quota" without a reset timestamp never give us
// a hard expiry, so an observed exhaustion stays authoritative for one day and
// then degrades to "unknown" to allow one cheap re-check.
const EXHAUSTED_TTL_MS = 24 * 60 * 60 * 1000;
const STATUS_ERROR_MESSAGES = new Map([
  ['auth', 'The CLI requires authentication.'],
  ['env', 'The CLI failed to start or access a required local resource.'],
  ['quota', 'The CLI reported a quota or rate limit.'],
  ['timeout', 'The CLI exceeded its time limit.'],
  ['verify', 'A verification command did not pass.'],
  ['task', 'The CLI did not complete the task successfully.'],
]);

function statusError(error) {
  if (!error) return null;
  const kind = STATUS_ERROR_MESSAGES.has(error.kind) ? error.kind : 'unknown';
  const summary = { kind, message: STATUS_ERROR_MESSAGES.get(kind) || 'The adapter reported an error.' };
  for (const field of ['at', 'resetAt']) {
    const timestamp = Date.parse(error[field]);
    if (Number.isFinite(timestamp)) summary[field] = new Date(timestamp).toISOString();
  }
  if (Number.isInteger(error.exitCode)) summary.exitCode = error.exitCode;
  if (typeof error.timedOut === 'boolean') summary.timedOut = error.timedOut;
  return summary;
}

export function quotaFromState(id, state, cooldown, staticInfo) {
  const item = state.adapters?.[id] || {};
  const quota = item.quota || null;
  const successAt = quota?.status === 'ok' ? Date.parse(quota.observedAt || 0) : -Infinity;
  const hints = [];

  if (cooldown?.kind === 'quota') {
    hints.push({
      status: 'exhausted',
      remaining: null,
      resetAt: cooldown.until,
      unit: quota?.unit || 'unknown',
      source: quota?.source || 'cooldown',
      observedAt: cooldown.lastError?.at || null,
      note: 'A recent call failed with a quota error.',
    });
  }

  if (quota?.status === 'exhausted') {
    const observed = Date.parse(quota.observedAt || 0);
    const stillValid = quota.resetAt
      ? Date.parse(quota.resetAt) > Date.now()
      : (Number.isFinite(observed) && Date.now() - observed < EXHAUSTED_TTL_MS);
    if (stillValid && !(Number.isFinite(observed) && observed < successAt)) {
      hints.push({ ...quota, remaining: null });
    }
  }

  const staticQuota = staticInfo?.quota;
  if (staticQuota?.status === 'exhausted') {
    const observed = Date.parse(staticQuota.observedAt || 0);
    const reset = staticQuota.resetAt ? Date.parse(staticQuota.resetAt) : NaN;
    // Cached log evidence with no reset timestamp expires after a day; an
    // explicit future reset keeps older evidence authoritative until then.
    const fresh = Number.isFinite(observed) && Date.now() - observed < EXHAUSTED_TTL_MS;
    const stillValid = Number.isFinite(reset) ? reset > Date.now() : fresh;
    if (Number.isFinite(observed) && observed >= successAt && stillValid) {
      hints.push({
        status: 'exhausted',
        remaining: null,
        resetAt: staticQuota.resetAt || null,
        unit: 'unknown',
        source: staticQuota.source || 'local provider log',
        observedAt: staticQuota.observedAt,
        note: 'A recent provider call failed with a quota error.',
      });
    }
  }

  if (hints.length > 0) {
    hints.sort((a, b) => Date.parse(a.observedAt || a.resetAt || 0) - Date.parse(b.observedAt || b.resetAt || 0));
    return { ...hints.at(-1), note: 'A recent provider call failed with a quota error.' };
  }

  return {
    status: 'unknown',
    remaining: null,
    resetAt: quota?.resetAt || null,
    unit: quota?.unit || 'unknown',
    source: quota ? 'last observed call' : 'provider does not expose remaining quota to this CLI',
    lastCost: quota?.lastCost ?? null,
    note: 'Remaining quota is not exposed headlessly; use --live to verify callability (costs one tiny request).',
  };
}

export async function probeAdapter(id, { config = loadConfig(), live = false, refresh = false, cachedOnly = false } = {}) {
  const state = loadState();
  const cooldown = cooldownActive(id, state);
  const resolved = resolveAdapterBin(id, config);
  const cfg = config.adapters?.[id] || {};
  const adapter = getAgentAdapter(id, config);
  const currentHost = (cfg.hostId || id) === BRIDGE_HOST;
  const transport = cfg.transport === 'acp' ? 'acp' : 'cli';
  const cached = state.adapters?.[id]?.staticCache;
  const ttl = Number(config.probe?.ttlMs || 300_000);
  let staticInfo = null;
  let cacheHit = false;

  if (!currentHost && !refresh && cached?.transport === transport && cached?.at && Date.now() - Date.parse(cached.at) < ttl) {
    staticInfo = cached.data;
    cacheHit = true;
  }

  if (!staticInfo) {
    if (!resolved.available) {
      const disabled = resolved.reason === 'disabled in config';
      staticInfo = {
        version: null,
        auth: currentHost ? 'unknown' : 'missing',
        notes: [resolved.reason],
        warnings: [currentHost
          ? 'Adapter matches the current host and is excluded to prevent recursive delegation.'
          : disabled
          ? 'Adapter is disabled in config; it is listed but never selected.'
          : 'Adapter is not installed or its configured path is invalid.'],
      };
    } else if (cachedOnly) {
      staticInfo = { version: null, auth: 'unknown', notes: [], warnings: [] };
    } else {
      try {
        staticInfo = await adapter.probeStatic(resolved, config);
      } catch {
        staticInfo = {
          version: null,
          auth: 'unknown',
          notes: [],
          warnings: ['Static probe failed. Check the CLI installation and login.'],
        };
      }
    }
    if (resolved.available && !cachedOnly) {
      updateAdapterState(id, { staticCache: { at: nowIso(), transport, data: staticInfo } });
    }
  }

  const liveInfo = state.adapters?.[id]?.live || null;
  const ledger = ledgerSummary(id);
  const quota = quotaFromState(id, state, cooldown, staticInfo);
  const auth = cooldown?.kind === 'auth' ? 'missing' : (staticInfo.auth || 'unknown');
  const ready = !!resolved.available && !cooldown && auth !== 'missing' && quota.status !== 'exhausted' && staticInfo?.supported !== false;

  const item = {
    id,
    label: cfg.label || adapter.label,
    transport,
    capabilities: cfg.capabilities || adapter.capabilities || { read: true, write: true },
    permissions: cfg.permissions || adapter.permissions || 'agent-managed',
    source: cfg.source || adapter.source || 'builtin',
    installed: !!resolved.available,
    disabled: resolved.reason === 'disabled in config' || currentHost,
    currentHost,
    entry: resolved.entry || null,
    entryKind: resolved.kind || null,
    version: staticInfo.version || null,
    supported: staticInfo?.supported !== false,
    auth,
    account: staticInfo.account || null,
    plan: staticInfo.plan || null,
    ready,
    cacheHit,
    cooldown: cooldown ? { until: cooldown.until, kind: cooldown.kind, message: statusError(cooldown.lastError)?.message || null } : null,
    quota,
    ledger,
    notes: staticInfo.notes || [],
    warnings: staticInfo.warnings || [],
    lastError: statusError(state.adapters?.[id]?.lastError),
    live: liveInfo
      ? {
        at: liveInfo.at,
        ok: liveInfo.ok,
        latencyMs: liveInfo.latencyMs,
        cost: liveInfo.cost || null,
        error: statusError(liveInfo.error),
      }
      : null,
  };

  if (live && resolved.available && staticInfo?.supported !== false) {
    // A known-exhausted adapter would just burn 60-90s to fail again. Recheck
    // only when the caller explicitly asks to refresh.
    if (quota.status === 'exhausted' && !refresh) {
      item.live = {
        at: null,
        skipped: true,
        ok: false,
        latencyMs: 0,
        cost: null,
        error: { kind: 'quota', message: 'Skipped live probe: recent quota exhaustion. Use --refresh to recheck.' },
      };
    } else {
      const outcome = await runLiveProbe(id, { config, resolved });
      item.live = { ...outcome, error: statusError(outcome.error) };
    }
  }
  return item;
}

async function withLiveProbeLock(probe) {
  let release;
  try {
    release = await acquireFileLock(RUN_LOCK, { timeoutMs: 500, label: 'agent-bridge live probe' });
  } catch (error) {
    if (error.code !== 'LOCK_BUSY') throw error;
    return { error: { kind: 'busy', message: LIVE_PROBE_BUSY_MESSAGE } };
  }
  try {
    return await probe();
  } finally {
    release();
  }
}

export async function probeStatus(options) {
  if (!options.live) return probeAll(options);
  const outcome = await withLiveProbeLock(() => probeAll(options));
  if (!outcome.error) return outcome;
  const status = await probeAll({ ...options, live: false, refresh: false, cachedOnly: true });
  return { ...status, liveProbe: { status: 'busy', message: outcome.error.message } };
}

export async function probeSingle(id, config) {
  return withLiveProbeLock(() => runLiveProbe(id, { config }));
}

export async function runLiveProbe(id, { config = loadConfig(), resolved = null } = {}) {
  const bin = resolved || resolveAdapterBin(id, config);
  const cfg = config.adapters?.[id] || {};
  const adapter = getAgentAdapter(id, config);
  const started = Date.now();
  if (!bin.available) {
    const error = { kind: 'env', message: bin.reason };
    updateAdapterState(id, { live: { at: nowIso(), ok: false, latencyMs: 0, error } });
    return { at: nowIso(), ok: false, latencyMs: 0, error };
  }
  const model = config.adapters?.[id]?.models?.smoke?.[0] || adapter.smokeModel;
  const mode = 'read';
  // Never smoke-test inside the plugin source tree: a read-mode CLI that still
  // has write permission would otherwise be able to edit the bridge itself.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-bridge-smoke-'));
  const usageFile = id === 'copilot' ? `${process.env.TEMP || process.cwd()}\\agent-bridge-copilot-${Date.now()}.json` : null;
  const invocation = buildInvocation(id, { config, mode, model, cwd, prompt: SMOKE_PROMPT, usageFile });
  const timeoutMs = Number(config.probe?.liveTimeoutSec || 120) * 1000;
  let executed;
  try {
    executed = await executeInvocation(invocation, {
      cwd,
      prompt: SMOKE_PROMPT,
      stdin: adapter.stdin ? SMOKE_PROMPT : undefined,
      model,
      mode,
      usageFile,
      timeoutMs,
      maxOutputBytes: 2 * 1024 * 1024,
      allowPermissions: false,
    });
  } finally {
    try { fs.rmSync(cwd, { recursive: true, force: true }); } catch { /* best effort */ }
  }
  const result = executed.result;
  const live = {
    at: nowIso(),
    ok: result.ok,
    latencyMs: Date.now() - started,
    cost: result.cost,
    error: result.error ? { kind: result.error.kind, message: truncate(result.error.message, 800) } : null,
    model,
    transport: invocation.transport,
    sessionId: result.sessionId || null,
    text: truncate(result.text || '', 800),
    stopReason: result.meta?.stopReason || null,
    permissions: result.meta?.permissions || null,
    toolCalls: result.meta?.toolCalls || null,
    meta: result.meta || null,
    processExited: executed.proc.code === 0 && !executed.proc.spawnError && !executed.proc.timedOut,
    quotaExceeded: result.error?.kind === 'quota',
  };
  updateAdapterState(id, { live });
  recordLedger({
    adapter: id, model, mode: 'smoke', ok: result.ok, cost: result.cost,
    errorKind: result.error?.kind || null, durationMs: live.latencyMs,
  });
  if (result.ok) {
    clearCooldown(id);
    updateAdapterState(id, {
      quota: { status: 'ok', resetAt: null, unit: result.cost?.unit || 'unknown', lastCost: result.cost, observedAt: nowIso(), source: 'live probe' },
    });
  } else if (result.error) {
    applyFailureToState(config, id, result.error);
    updateAdapterState(id, {
      quota: {
        status: result.error.kind === 'quota' ? 'exhausted' : 'unknown',
        resetAt: result.error.resetAt || null,
        unit: result.cost?.unit || 'unknown',
        lastCost: result.cost,
        observedAt: nowIso(),
        source: 'live probe',
        note: truncate(result.error.message, 500),
      },
    });
  }
  return live;
}

export async function probeAll(options = {}) {
  const config = options.config || loadConfig();
  const order = options.order || config.order;
  const items = [];
  for (const id of order) {
    items.push(await probeAdapter(id, { ...options, config }));
  }
  return {
    bridgeHome: options.bridgeHome || undefined,
    host: BRIDGE_HOST,
    generatedAt: nowIso(),
    order,
    routing: config.routing,
    preferences: { lowQuotaStages: config.preferences?.lowQuotaStages === true },
    adapters: items.map((item, index) => ({ ...item, order: index + 1 })),
    summary: {
      ready: items.filter((i) => i.ready).map((i) => i.id),
      blocked: items.filter((i) => !i.ready).map((i) => ({ id: i.id, reason: i.currentHost ? 'current host' : i.disabled ? 'disabled' : !i.installed ? 'not installed' : i.supported === false ? `${i.transport} unsupported` : i.cooldown ? `cooldown:${i.cooldown.kind}` : i.auth === 'missing' ? 'not authenticated' : i.quota.status === 'exhausted' ? 'quota exhausted' : 'unknown' })),
    },
  };
}

export function formatStatus(status) {
  const lines = [];
  lines.push(`Agent Bridge - ${status.generatedAt}`);
  if (status.liveProbe?.status === 'busy') lines.push(`Live probe skipped: ${status.liveProbe.message}`);
  lines.push(`order: ${status.order.join(' → ')}`);
  for (const mode of ['write', 'read']) {
    if (status.routing?.[mode]) lines.push(`${mode}: ${status.routing[mode].join(' → ')}`);
  }
  for (const item of status.adapters) {
    const badge = item.ready ? 'READY' : 'BLOCKED';
    lines.push('');
    lines.push(`${item.order}. ${item.id} (${item.label}) - ${badge}`);
    lines.push(`   version: ${item.version || 'unknown'}${item.plan ? ` - plan: ${item.plan}` : ''}${item.account ? ` - account: ${item.account}` : ''}`);
    lines.push(`   transport: ${item.transport}`);
    lines.push(`   auth: ${item.auth} - quota: ${item.quota.status}${item.quota.resetAt ? ` (reset ${item.quota.resetAt})` : ''}`);
    lines.push(`   calls: ${item.ledger.calls}, observed cost: ${item.ledger.credits} credits${item.ledger.usd ? ` / $${item.ledger.usd}` : ''}`);
    if (item.cooldown) lines.push(`   cooldown: ${item.cooldown.kind} until ${item.cooldown.until}`);
    if (item.live) {
      if (item.live.skipped) {
        lines.push('   live: skipped (known quota exhaustion; use --refresh to recheck)');
      } else {
        lines.push(`   live: ${item.live.ok ? 'OK' : 'FAIL'} - ${item.live.latencyMs}ms${item.live.error ? ` - ${item.live.error.kind}: ${truncate(item.live.error.message, 160)}` : ''}`);
      }
    }
    for (const warning of item.warnings) lines.push(`   ! ${warning}`);
  }
  lines.push('');
  lines.push(`ready: ${status.summary.ready.join(', ') || 'none'}`);
  if (status.summary.blocked.length) {
    lines.push(`blocked: ${status.summary.blocked.map((b) => `${b.id} (${b.reason})`).join(', ')}`);
  }
  return lines.join('\n');
}
