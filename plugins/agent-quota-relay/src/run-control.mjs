import fs from 'node:fs';
import path from 'node:path';
import { nowIso, readJsonSync, writeJsonSync } from './util.mjs';
import { isAgentActivity } from './qoder-progress.mjs';

const POLL_MS = 250;
const ACTIVITY_WRITE_MS = 3000;
const stopPath = (runDir) => path.join(runDir, 'stop-requested');
const progressPath = (runDir) => path.join(runDir, 'progress.json');

export function stopRequestedAt(runDir) {
  try {
    const entry = fs.lstatSync(stopPath(runDir));
    return entry.isDirectory() ? entry.mtime.toISOString() : null;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
}

export function requestStop(runDir) {
  try {
    fs.mkdirSync(stopPath(runDir));
  } catch (error) {
    if (error.code !== 'EEXIST' || !stopRequestedAt(runDir)) throw error;
  }
  return stopRequestedAt(runDir);
}

export function readProgress(runDir) {
  const progress = readJsonSync(progressPath(runDir), null);
  if (progress && !isAgentActivity(progress.agentActivity)) delete progress.agentActivity;
  return progress;
}

export function monitorRun(runDir) {
  const controller = new AbortController();
  let progress;
  let requestedAt = null;
  let lastWrite = 0;
  let pendingWrite;

  function publish() {
    clearTimeout(pendingWrite);
    pendingWrite = undefined;
    lastWrite = Date.now();
    // Progress is observational. A failed update must not stop the worker.
    try { writeJsonSync(progressPath(runDir), progress); } catch {}
  }

  function check() {
    requestedAt ||= stopRequestedAt(runDir);
    if (requestedAt && !controller.signal.aborted) controller.abort();
    return requestedAt;
  }

  const timer = setInterval(() => {
    try { check(); } catch { /* retry the marker read on the next poll */ }
  }, POLL_MS);
  timer.unref();

  return {
    signal: controller.signal,
    check,
    phase(phase, timeoutMs = null) {
      progress = { phase, startedAt: nowIso(), lastActivityAt: null,
        deadlineAt: timeoutMs ? new Date(Date.now() + timeoutMs).toISOString() : null };
      publish();
    },
    activity(agentActivity) {
      if (!progress) return;
      const first = !progress.lastActivityAt;
      progress.lastActivityAt = nowIso();
      if (isAgentActivity(agentActivity)) progress.agentActivity = agentActivity;
      const remaining = ACTIVITY_WRITE_MS - (Date.now() - lastWrite);
      if (first || remaining <= 0) {
        publish();
      } else if (!pendingWrite) {
        pendingWrite = setTimeout(publish, remaining);
        pendingWrite.unref();
      }
    },
    close() {
      clearTimeout(pendingWrite);
      clearInterval(timer);
    },
  };
}
