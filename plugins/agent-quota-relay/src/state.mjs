import fs from 'node:fs';
import path from 'node:path';
import {
  LEDGER_PATH,
  RUNS_DIR,
  STATE_PATH,
} from './config.mjs';
import { appendJsonlSync, nowIso, readJsonSync, writeJsonSync } from './util.mjs';

const EMPTY_STATE = { version: 1, adapters: {}, lastRunId: null, updatedAt: null };

export function loadState() {
  const state = readJsonSync(STATE_PATH, null);
  if (!state || typeof state !== 'object') return structuredClone(EMPTY_STATE);
  return {
    ...structuredClone(EMPTY_STATE),
    ...state,
    adapters: { ...(state.adapters || {}) },
  };
}

export function saveState(state) {
  state.updatedAt = nowIso();
  writeJsonSync(STATE_PATH, state);
}

export function updateAdapterState(id, patch) {
  const state = loadState();
  state.adapters[id] = { ...(state.adapters[id] || {}), ...patch, updatedAt: nowIso() };
  saveState(state);
  return state.adapters[id];
}

export function getAdapterState(id) {
  return loadState().adapters[id] || {};
}

export function setCooldown(id, kind, minutes, details = {}) {
  const until = new Date(Date.now() + Math.max(0, minutes) * 60_000).toISOString();
  return updateAdapterState(id, {
    cooldownUntil: until,
    cooldownKind: kind,
    lastError: { kind, ...details, at: nowIso() },
  });
}

export function clearCooldown(id) {
  return updateAdapterState(id, { cooldownUntil: null, cooldownKind: null });
}

export function cooldownActive(id, state = loadState()) {
  const item = state.adapters?.[id] || {};
  if (!item.cooldownUntil) return null;
  const until = Date.parse(item.cooldownUntil);
  if (!Number.isFinite(until) || until <= Date.now()) return null;
  return { until: item.cooldownUntil, kind: item.cooldownKind || 'unknown', lastError: item.lastError || null };
}

export function recordLedger(entry) {
  appendJsonlSync(LEDGER_PATH, { at: nowIso(), ...entry });
}

export function readLedger({ limit = 500 } = {}) {
  try {
    const text = fs.readFileSync(LEDGER_PATH, 'utf8');
    const lines = text.split(/\r?\n/).filter(Boolean);
    const sliced = lines.slice(-limit);
    return sliced.map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

export function ledgerSummary(id) {
  const entries = readLedger({ limit: 5000 }).filter((e) => e.adapter === id);
  const credits = entries.reduce((sum, e) => sum + (Number(e.cost?.credits) || 0), 0);
  const usd = entries.reduce((sum, e) => sum + (Number(e.cost?.usd) || 0), 0);
  return {
    calls: entries.length,
    credits: Number(credits.toFixed(4)),
    usd: Number(usd.toFixed(6)),
    lastCallAt: entries.at(-1)?.at || null,
    lastOk: entries.at(-1)?.ok ?? null,
  };
}

export function latestRunId() {
  const state = loadState();
  if (state.lastRunId) return state.lastRunId;
  try {
    const dirs = fs.readdirSync(RUNS_DIR).filter((name) => fs.existsSync(path.join(RUNS_DIR, name, 'run.json')));
    dirs.sort();
    return dirs.at(-1) || null;
  } catch {
    return null;
  }
}

export function setLastRunId(runId) {
  const state = loadState();
  state.lastRunId = runId;
  saveState(state);
}

const ISO_RE = /\b(20\d{2}-\d{2}-\d{2}[T ]\d{2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?)\b/;
const CN_FULL_RE = /(?:将在|将于|会在|reset(?:s)?\s+(?:at|on)?)\s*(20\d{2}[-/]\d{2}[-/]\d{2}[ T]\d{2}:\d{2}(?::\d{2})?)\s*(?:重置|恢复|reset)?/i;
const CN_TIME_RE = /(?:将在|将于|会在)\s*(\d{1,2}:\d{2})\s*(?:重置|恢复)/;

/** Best-effort extraction of a provider reset timestamp from an error message. */
export function parseResetAt(message, now = new Date()) {
  if (!message || typeof message !== 'string') return null;
  // Prefer an explicit ISO timestamp (which may carry Z or an offset) before the
  // Chinese/local pattern, otherwise the offset is stripped and the time shifts.
  const full = message.match(ISO_RE) || message.match(CN_FULL_RE);
  if (full) {
    const raw = full[1].replace(/\//g, '-').replace(' ', 'T');
    const parsed = new Date(raw);
    if (Number.isFinite(parsed.getTime())) return parsed.toISOString();
  }
  const timeOnly = message.match(CN_TIME_RE);
  if (timeOnly) {
    const [h, m] = timeOnly[1].split(':').map(Number);
    const candidate = new Date(now);
    candidate.setHours(h, m, 0, 0);
    if (candidate.getTime() <= now.getTime()) candidate.setDate(candidate.getDate() + 1);
    return candidate.toISOString();
  }
  return null;
}

export function cooldownMinutesFor(config, kind) {
  const table = config?.policy?.cooldownMinutes || {};
  return Number(table[kind] ?? table.transient ?? 5);
}

export function applyFailureToState(config, id, error) {
  if (!error || !error.kind) return null;
  const minutes = cooldownMinutesFor(config, error.kind);
  if (error.kind === 'quota' && error.resetAt) {
    const untilMs = Date.parse(error.resetAt);
    if (Number.isFinite(untilMs) && untilMs > Date.now()) {
      return updateAdapterState(id, {
        cooldownUntil: new Date(untilMs).toISOString(),
        cooldownKind: 'quota',
        quota: { status: 'exhausted', resetAt: error.resetAt, source: 'provider error', observedAt: nowIso() },
        lastError: { ...error, at: nowIso() },
      });
    }
  }
  if (error.kind === 'auth' || error.kind === 'quota' || error.kind === 'env' || error.kind === 'timeout' || error.kind === 'transient') {
    return setCooldown(id, error.kind, minutes, {
      message: error.message,
      resetAt: error.resetAt || null,
    });
  }
  return null;
}
