import fs from 'node:fs';
import path from 'node:path';
import { RUNS_DIR } from '../src/config.mjs';
import { readRun } from '../src/runner.mjs';

const RUN_ID = /^[a-z0-9][a-z0-9_-]{0,119}$/i;
const RECENT_LIMIT = 60;
const RECENT_MS = 30 * 24 * 60 * 60_000;
const MIN_SAMPLE = 3;
const RUN_STATES = ['starting', 'running', 'succeeded', 'failed', 'interrupted', 'queued', 'cancelled'];
const ERROR_KINDS = ['auth', 'env', 'quota', 'timeout', 'verify', 'task', 'policy', 'transient', 'input', 'busy'];

function stringValue(value, limit = 256) {
  return typeof value === 'string' && value.length <= limit && !/[\x00-\x1f\x7f]/.test(value) ? value : null;
}

function timestamp(value) {
  return typeof value === 'string' && Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null;
}

function countChecks(checks) {
  const list = Array.isArray(checks) ? checks : [];
  return { passed: list.filter((check) => check?.ok === true).length, total: list.length };
}

function errorKind(error) {
  return error ? (ERROR_KINDS.includes(error.kind) ? error.kind : 'unknown') : null;
}

function summarizeAttempt(attempt) {
  return {
    adapter: typeof attempt.adapter === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(attempt.adapter) ? attempt.adapter : null,
    model: stringValue(attempt.model),
    status: ['running', 'ok', 'failed'].includes(attempt.status) ? attempt.status : 'unknown',
    durationMs: Number.isFinite(attempt.durationMs) && attempt.durationMs >= 0 ? attempt.durationMs : null,
    verification: countChecks(attempt.verify),
    errorKind: errorKind(attempt.error),
  };
}

function summarize(run, id) {
  const attempts = Array.isArray(run.attempts) ? run.attempts.filter(Boolean).map(summarizeAttempt) : [];
  const winner = attempts.findLast((attempt) =>
    attempt.adapter === run.result?.adapter && attempt.model === run.result?.model && attempt.status === 'ok');
  const last = winner || attempts.at(-1);
  return {
    id,
    mode: run.request?.mode === 'read' ? 'read' : 'write',
    status: RUN_STATES.includes(run.status) ? run.status : 'unknown',
    adapter: last?.adapter ?? null,
    model: last?.model ?? null,
    durationMs: last?.durationMs ?? null,
    updatedAt: timestamp(run.updatedAt || run.finishedAt || run.createdAt),
    verification: last?.verification || countChecks(run.verify),
    errorKind: errorKind(run.error) || last?.errorKind || null,
    stageId: stringValue(run.request?.stage?.id, 80),
    attempts,
  };
}

export async function readConsoleRun(id) {
  if (!RUN_ID.test(id)) return null;
  try {
    const runDirectory = path.join(RUNS_DIR, id);
    if (!fs.lstatSync(runDirectory).isDirectory() ||
        !fs.lstatSync(path.join(runDirectory, 'run.json')).isFile()) return null;
    const data = await readRun(id);
    return data ? summarize(data, id) : null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export async function recentConsoleRuns() {
  let dirs;
  try {
    dirs = fs.readdirSync(RUNS_DIR, { withFileTypes: true });
  } catch (error) {
    if (error.code === 'ENOENT') return [];
    throw error;
  }
  const ids = dirs.filter((dir) => dir.isDirectory() && RUN_ID.test(dir.name)).map((dir) => dir.name);
  // Default run IDs include a sortable start time. Bound reads of old records.
  const runs = await Promise.all(ids.sort().slice(-RECENT_LIMIT).map(readConsoleRun));
  return runs.filter(Boolean).sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));
}

function median(numbers) {
  const sorted = numbers.toSorted((a, b) => a - b);
  if (!sorted.length) return null;
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle] : Math.round((sorted[middle - 1] + sorted[middle]) / 2);
}

export function recommendFromRuns(runs, adapters, mode, now = Date.now()) {
  const eligible = new Set(adapters.filter((item) => item.ready && (mode !== 'read' || item.capabilities?.read !== false)).map((item) => item.id));
  const groups = new Map();
  for (const run of runs) {
    if (run.mode !== mode || !['succeeded', 'failed'].includes(run.status) ||
        !run.updatedAt || Date.parse(run.updatedAt) < now - RECENT_MS) continue;
    const seen = new Set();
    for (const attempt of run.attempts.toReversed()) {
      if (!eligible.has(attempt.adapter) || !attempt.model || !['ok', 'failed'].includes(attempt.status)) continue;
      const key = JSON.stringify([attempt.adapter, attempt.model]);
      if (seen.has(key)) continue;
      seen.add(key);
      const group = groups.get(key) || { adapter: attempt.adapter, model: attempt.model, samples: 0, passed: 0, times: [] };
      group.samples += 1;
      const { total, passed } = attempt.verification;
      if (attempt.status === 'ok' && passed === total && (total > 0 || mode === 'read')) {
        group.passed += 1;
        if (attempt.durationMs != null) group.times.push(attempt.durationMs);
      }
      groups.set(key, group);
    }
  }
  const candidates = [...groups.values()]
    .filter((group) => group.samples >= MIN_SAMPLE && group.passed > 0)
    .map(({ times, ...group }) => ({ ...group, medianMs: median(times) }));
  candidates.sort((a, b) => b.passed / b.samples - a.passed / a.samples || b.samples - a.samples ||
    (a.medianMs ?? Infinity) - (b.medianMs ?? Infinity));
  const selected = candidates[0];
  if (!selected) return null;
  return {
    ...selected,
    reason: `本主控近 30 天同类任务，${selected.passed}/${selected.samples} 次成功，按成功率、样本量及耗时排序。`,
  };
}
