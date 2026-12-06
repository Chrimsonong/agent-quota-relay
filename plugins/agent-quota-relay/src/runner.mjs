import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import {
  BRIDGE_HOME,
  agentIds,
  bridgePaths,
  loadConfig,
  orderForMode,
  parseRunTimeout,
  resolveAdapterBin,
} from './config.mjs';
import { buildInvocation, executeInvocation, getAgentAdapter } from './adapters.mjs';
import { probeAdapter } from './probe.mjs';
import {
  applyFailureToState,
  cooldownActive,
  loadState,
  recordLedger,
  setLastRunId,
  updateAdapterState,
} from './state.mjs';
import {
  acquireFileLock,
  ensureDir,
  formatDuration,
  isGitRepo,
  newId,
  nowIso,
  readJson,
  readJsonSync,
  runCommandCapture,
  runProcess,
  sha256,
  truncate,
  writeJson,
} from './util.mjs';
import { RUN_LOCK, RUNS_DIR } from './config.mjs';
import { acquireWorkspaceWriteLock, workspaceRecoveryPath, workspaceStateConflict } from './workspace-lock.mjs';
import { checkStageBaseline, normalizeStage } from './stage.mjs';
import {
  canGrantReadRoots,
  collectRootInputs,
  evaluateDenials,
  mergeDenials,
  normalizeDenials,
  normalizeReadRoots,
  parseNeedsAccess,
} from './access.mjs';
import { monitorRun, readProgress, requestStop, stopRequestedAt } from './run-control.mjs';

const MAX_INLINE_TEXT = 20_000;
const MAX_VERIFY_TEXT = 12_000;
const SNAPSHOT_LIMIT = 5000;
const SKIP_DIRS = new Set(['.git', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', 'coverage', '.next', 'target', '.cache']);
const RUN_ID_PATTERN = /^[a-z0-9][a-z0-9_-]{0,119}$/i;

export function isValidRunId(id) {
  return typeof id === 'string' && RUN_ID_PATTERN.test(id);
}

const DANGEROUS_VERIFY_RE = /(?:^|\s)(?:git\s+push|rm\s+-rf|Remove-Item\s+.*-Recurse|format\s+[a-z]:|shutdown\b|Stop-Computer\b)/i;

function clip(text, max = MAX_INLINE_TEXT) {
  return truncate(typeof text === 'string' ? text : '', max);
}

function buildPrompt({ request, mode, verify, priorFailures, readRoots = [] }) {
  const lines = [];
  lines.push('You are a coding worker delegated by the controlling agent. It owns the plan, the review and the final decision.');
  lines.push('## Access');
  lines.push(`Workspace (${mode === 'read' ? 'read-only' : 'writable'}): ${request.cwd}`);
  lines.push(`Read-only roots: ${readRoots.length ? readRoots.map((root) => root.canonical).join(', ') : 'none'}`);
  lines.push('Only these locations are accessible. Do not probe others.');
  lines.push('If a needed path is missing, stop and output exactly: NEEDS_ACCESS: <absolute path>');
  lines.push('Never edit files under read-only roots.');
  lines.push('');
  lines.push('## Task');
  lines.push(request.task.trim());
  lines.push('');
  if (request.stage) {
    lines.push(`## Stage: ${request.stage.id}`);
    lines.push(`Start from the checked-out baseline ${request.stage.baseline}.`);
    if (request.stage.handoff) lines.push('Accepted work from previous stages:', request.stage.handoff);
    lines.push('');
  }
  lines.push('## Rules');
  lines.push('- Stay inside the workspace and read-only roots listed above. Do not touch other paths.');
  lines.push('- Do not push, publish, create releases, or rewrite git history. Do not delete files outside the workspace.');
  lines.push('- Do not read or write credentials, tokens, .env secrets, or key material.');
  lines.push('- Keep the change minimal and scoped. Do not refactor unrelated code.');
  if (mode === 'read') {
    lines.push('- This is a READ-ONLY review. Do not modify, create, or delete any file. Report findings only.');
    lines.push('- Use native file reading and search tools (Read, Glob, Grep or equivalents). If a permitted terminal tool is necessary, set its working directory explicitly to the workspace and run a single read-only command without directory changes or chained commands.');
  } else {
    lines.push('- Run only the exact verification commands listed below after making the change, then immediately submit the final report. The controller handles wider CI and full-suite tests.');
    if (request.stage) {
      lines.push('- Leave Git HEAD and the current branch unchanged. Leave the edits for the controller to review and commit.');
      lines.push('- Record any external effects and what the next stage needs to know.');
    }
  }
  if (verify.length > 0) {
    lines.push('');
    lines.push('## Verification commands (Codex will rerun these independently)');
    for (const command of verify) lines.push(`- \`${command}\``);
  } else if (mode === 'write') {
    lines.push('');
    lines.push('## Verification');
    lines.push('No verification command was supplied by the delegator. Be explicit about what you inspected or ran, and do not claim more than you verified.');
  }
  lines.push('');
  lines.push('## Final report');
  lines.push('- Files changed (or "none" for review) and why.');
  lines.push('- Commands run, with the real result of each.');
  lines.push('- Risks, blockers, or anything Codex must double-check.');
  if (priorFailures?.length) {
    lines.push('');
    lines.push('## Previous failed attempts');
    lines.push('Fix the remaining problem. Do not repeat the same mistake.');
    for (const failure of priorFailures.slice(-3)) {
      lines.push(`### ${failure.adapter} / ${failure.model} — ${failure.kind}`);
      lines.push(clip(failure.message, 2500));
    }
  }
  return lines.join('\n');
}

async function git(args, cwd, timeoutMs = 20_000) {
  return runProcess({ command: 'git', args, cwd, timeoutMs, maxOutputBytes: 512 * 1024 });
}

function parsePorcelainPaths(text) {
  const changed = new Set();
  const untracked = [];
  const entries = text.split('\0');
  for (let i = 0; i < entries.length - 1; i += 1) {
    const flags = entries[i].slice(0, 2);
    const file = entries[i].slice(3);
    changed.add(file);
    if (flags === '??') untracked.push(file);
    // Porcelain -z lists the new path first, then the original path.
    if (/[RC]/.test(flags)) i += 1;
  }
  return { changed: [...changed], untracked };
}

async function scanTree(root) {
  const out = {};
  let count = 0;
  async function walk(dir, depth) {
    if (depth > 5 || count >= SNAPSHOT_LIMIT) return;
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      if (count >= SNAPSHOT_LIMIT) return;
      if (entry.name === '.git' || SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        await walk(full, depth + 1);
      } else if (entry.isFile()) {
        try {
          const stat = await fsp.stat(full);
          out[path.relative(root, full).replace(/\\/g, '/')] = { size: stat.size, mtimeMs: Math.round(stat.mtimeMs) };
          count += 1;
        } catch {
          // ignore unreadable files
        }
      }
    }
  }
  await walk(root, 0);
  return out;
}

async function fingerprintUntracked(root, paths) {
  const files = Object.create(null);
  let complete = paths.length <= SNAPSHOT_LIMIT;
  let remainingBytes = 128 * 1024 * 1024;
  for (const rel of paths.slice(0, SNAPSHOT_LIMIT)) {
    const file = path.join(root, rel);
    try {
      const stat = await fsp.lstat(file);
      if (stat.isSymbolicLink()) {
        files[rel] = { fingerprint: `link:${sha256(await fsp.readlink(file))}` };
      } else if (stat.isFile() && stat.size <= remainingBytes) {
        const hash = createHash('sha256');
        for await (const chunk of fs.createReadStream(file)) {
          remainingBytes -= chunk.length;
          if (remainingBytes < 0) break;
          hash.update(chunk);
        }
        if (remainingBytes < 0) complete = false;
        else files[rel] = { fingerprint: `file:${hash.digest('hex')}` };
      } else {
        complete = false;
      }
    } catch {
      complete = false;
    }
  }
  return { files, complete };
}

export async function captureEvidence(cwd) {
  if (!isGitRepo(cwd)) {
    return { git: false, files: await scanTree(cwd), at: nowIso() };
  }
  const [branch, head, upstreamName, upstreamSha, status, diffStat, diffText, topLevel] = await Promise.all([
    git(['rev-parse', '--abbrev-ref', 'HEAD'], cwd),
    git(['rev-parse', 'HEAD'], cwd),
    git(['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}'], cwd),
    git(['rev-parse', '@{u}'], cwd),
    // -uall expands untracked directories into individual files. Without it git
    // reports one "dir/" entry, so files newly written inside an already
    // untracked directory never show up as changed.
    git(['status', '--porcelain=v1', '-z', '-uall'], cwd),
    git(['diff', '--stat'], cwd),
    // Hash the tracked working-tree diff so a second edit of an already-dirty
    // file is still detected, which plain status/mtime comparison would miss.
    git(['diff', '--binary', 'HEAD'], cwd),
    git(['rev-parse', '--show-toplevel'], cwd),
  ]);
  const statusComplete = status.code === 0 && !status.stdoutTruncated
    && (!status.stdout || status.stdout.endsWith('\0'));
  const paths = statusComplete ? parsePorcelainPaths(status.stdout) : { changed: [], untracked: [] };
  const repositoryRoot = topLevel.code === 0 && !topLevel.stdoutTruncated
    ? topLevel.stdout.replace(/\r?\n$/, '') : null;
  const untracked = statusComplete && repositoryRoot
    ? await fingerprintUntracked(repositoryRoot, paths.untracked)
    : { files: null, complete: false };
  const evidence = {
    git: true,
    at: nowIso(),
    branch: branch.code === 0 ? branch.stdout.trim() : null,
    head: head.code === 0 ? head.stdout.trim() : null,
    upstream: upstreamName.code === 0 ? upstreamName.stdout.trim() : null,
    upstreamSha: upstreamSha.code === 0 ? upstreamSha.stdout.trim() : null,
    status: statusComplete ? status.stdout : '',
    statusComplete,
    changedFiles: paths.changed,
    diffStat: diffStat.code === 0 ? diffStat.stdout : '',
    diffHash: diffText.code === 0 && !diffText.stdoutTruncated ? sha256(diffText.stdout) : null,
    untracked: untracked.files,
    untrackedPaths: paths.untracked,
    incomplete: !untracked.complete || diffText.stdoutTruncated || (head.code === 0 && diffText.code !== 0),
  };
  // An unborn HEAD (repository without commits) makes `git diff HEAD` fail, so
  // there is no content hash to compare. Keep a stat snapshot as a second
  // source of truth so files edited during the run are still detected.
  if (head.code !== 0 && statusComplete) {
    evidence.files = await scanTree(repositoryRoot ?? cwd);
    for (const file of paths.untracked) delete evidence.files[file];
  }
  return evidence;
}

function diffTrees(beforeFiles, afterFiles) {
  const changed = [];
  for (const [file, meta] of Object.entries(afterFiles)) {
    const old = beforeFiles[file];
    if (!Object.hasOwn(beforeFiles, file) || old.fingerprint !== meta.fingerprint
      || old.size !== meta.size || old.mtimeMs !== meta.mtimeMs) changed.push(file);
  }
  for (const file of Object.keys(beforeFiles)) {
    if (!Object.hasOwn(afterFiles, file)) changed.push(file);
  }
  return changed;
}

export function compareEvidence(before, after) {
  if (!before || !after) return { changedFiles: [], changedDuringRun: [], pushDetected: false };
  const pushDetected = !!(before.git && after.git && before.upstreamSha && after.upstreamSha && before.upstreamSha !== after.upstreamSha);
  if (before.git && after.git) {
    const beforeFiles = new Set(before.changedFiles || []);
    const afterFiles = after.changedFiles || [];
    const changedDuringRun = new Set(before.statusComplete === false ? [] : afterFiles.filter((file) => !beforeFiles.has(file)));
    let contentChanged = before.diffHash !== null && after.diffHash !== null && before.diffHash !== after.diffHash;
    // Untracked files are invisible to `git diff HEAD`: an edit to a file that
    // was already untracked keeps both the path list and the diff hash stable.
    if (before.untracked && after.untracked) {
      const beforePaths = new Set(before.untrackedPaths ?? Object.keys(before.untracked));
      const afterPaths = new Set(after.untrackedPaths ?? Object.keys(after.untracked));
      const fromUntracked = diffTrees(before.untracked, after.untracked).filter((file) =>
        (Object.hasOwn(before.untracked, file) && Object.hasOwn(after.untracked, file))
        || !beforePaths.has(file) || !afterPaths.has(file));
      for (const file of fromUntracked) {
        changedDuringRun.add(file);
      }
      if (fromUntracked.length > 0) contentChanged = true;
    }
    // No content hash (e.g. unborn HEAD): fall back to the stat snapshots so
    // edits to already-untracked files are not silently ignored.
    if (before.diffHash == null && after.diffHash == null && before.files && after.files) {
      const fromTree = diffTrees(before.files, after.files);
      for (const file of fromTree) {
        changedDuringRun.add(file);
      }
      contentChanged ||= fromTree.length > 0;
    }
    return {
      // Files still dirty at the end, for review context.
      changedFiles: [...new Set([...afterFiles, ...changedDuringRun])],
      // Files that were clean (or absent) before the attempt.
      changedDuringRun: [...changedDuringRun],
      contentChanged,
      ...(before.incomplete || after.incomplete ? { incomplete: true } : {}),
      branchChanged: before.branch !== after.branch,
      pushDetected,
      upstreamBefore: before.upstreamSha,
      upstreamAfter: after.upstreamSha,
    };
  }
  const changed = diffTrees(before.files || {}, after.files || {});
  return { changedFiles: changed, changedDuringRun: changed, contentChanged: changed.length > 0, pushDetected: false };
}

async function writeLog(file, content) {
  await fsp.writeFile(file, content ?? '', 'utf8');
}

async function runVerification({ commands, cwd, logDir, attemptIndex, timeoutSec, run, control }) {
  const results = [];
  for (let i = 0; i < commands.length; i += 1) {
    if (control.check() || results.at(-1)?.stopConfirmed === false) break;
    const command = commands[i];
    if (DANGEROUS_VERIFY_RE.test(command)) {
      results.push({
        command,
        ok: false,
        code: null,
        timedOut: false,
        durationMs: 0,
        stdout: '',
        stderr: 'Refused by Agent Bridge policy: destructive or push command in verification list.',
      });
      continue;
    }
    const startedAt = Date.now();
    const timeoutMs = Math.max(10, Number(timeoutSec) || 300) * 1000;
    control.phase('verification', timeoutMs);
    const result = await runCommandCapture(command, {
      cwd,
      timeoutMs,
      signal: control.signal,
      onActivity: control.activity,
    });
    const entry = {
      command,
      ok: result.code === 0 && !result.timedOut && !control.signal.aborted,
      code: result.code,
      timedOut: !!result.timedOut,
      stopConfirmed: result.stopConfirmed,
      durationMs: Date.now() - startedAt,
      stdout: clip(result.stdout, MAX_VERIFY_TEXT),
      stderr: clip(result.stderr, MAX_VERIFY_TEXT),
    };
    await writeLog(
      path.join(logDir, `verify-${attemptIndex}-${i + 1}.log`),
      `$ ${command}\n\nexit=${entry.code} timedOut=${entry.timedOut}\n\n--- stdout ---\n${result.stdout}\n\n--- stderr ---\n${result.stderr}`,
    );
    results.push(entry);
    if (typeof run._onUpdate === 'function') run._onUpdate(run);
  }
  return results;
}

function verificationFailed(results) {
  return results.filter((r) => !r.ok);
}

function failureSummary(attempts) {
  return attempts
    .filter((a) => a.status === 'failed')
    .map((a) => ({
      adapter: a.adapter,
      model: a.model,
      kind: a.error?.kind || 'task',
      message: clip([a.error?.message, ...(a.verify || []).filter((v) => !v.ok).map((v) => `verify failed: ${v.command}\n${v.stderr || v.stdout}`)].filter(Boolean).join('\n'), 3000),
    }));
}

async function markStaleRuns() {
  let dirs = [];
  try { dirs = await fsp.readdir(RUNS_DIR); } catch { return; }
  for (const dir of dirs) {
    const file = path.join(RUNS_DIR, dir, 'run.json');
    const run = await readJson(file, null);
    if (!run || run.status !== 'running') continue;
    const stop = interruptedStop(run);
    if (stop) run.stop = stop;
    run.status = 'interrupted';
    run.error = { kind: 'interrupted', message: 'Bridge process stopped before this run completed.' };
    run.finishedAt = nowIso();
    run.updatedAt = nowIso();
    await writeJson(file, run);
  }
}

export function parseRunMode(mode = 'write') {
  if (mode !== 'read' && mode !== 'write') throw new Error('mode must be "read" or "write".');
  return mode;
}

function normalizeRequest(request, config, mode, explicitTimeout) {
  const cwd = path.resolve(request.cwd || process.cwd());
  const rawRoots = request.read_roots ?? request.readRoots;
  let order = orderForMode(config, mode, request.order);
  if (request.adapter) order = [String(request.adapter).toLowerCase()];
  const timeoutSec = explicitTimeout ?? Number(config.policy.timeoutSec);
  const maxAttempts = Number(request.maxAttempts) > 0 ? Number(request.maxAttempts) : Number(config.policy.maxAttempts) || 4;
  return {
    id: request.id || newId('run'),
    task: String(request.task || '').trim(),
    cwd,
    mode,
    readRoots: Array.isArray(rawRoots)
      ? rawRoots.filter((root) => typeof root === 'string').map((root) => root.trim()).filter(Boolean)
      : [],
    order,
    verify: Array.isArray(request.verify)
      ? request.verify.filter((command) => typeof command === 'string').map((command) => command.trim()).filter(Boolean)
      : [],
    model: request.model ? String(request.model) : null,
    adapter: request.adapter ? String(request.adapter).toLowerCase() : null,
    timeoutSec,
    maxAttempts,
    maxPromptChars: Number(config.policy.maxPromptChars) || 120_000,
  };
}

export async function runTask(input, { onUpdate } = {}) {
  let mode, explicitTimeout;
  try {
    mode = parseRunMode(input?.mode);
    explicitTimeout = parseRunTimeout(input?.timeoutSec);
  } catch (error) {
    const id = input?.id ?? newId('run');
    const at = nowIso();
    const failed = {
      id,
      request: { id, cwd: typeof input?.cwd === 'string' ? input.cwd : undefined },
      status: 'failed',
      createdAt: at,
      updatedAt: at,
      finishedAt: at,
      attempts: [],
      skipped: [],
      error: { kind: 'input', message: error.message },
    };
    if (isValidRunId(id)) {
      const { runDir, runFile } = bridgePaths(id);
      await ensureDir(runDir);
      try {
        await fsp.writeFile(runFile, JSON.stringify(failed, null, 2), { encoding: 'utf8', flag: 'wx' });
      } catch (writeError) {
        if (writeError.code !== 'EEXIST') throw writeError;
      }
    }
    return failed;
  }
  const config = loadConfig();
  const request = normalizeRequest(input ?? {}, config, mode, explicitTimeout);
  if (!isValidRunId(request.id)) {
    return {
      id: String(request.id || ''), request, status: 'failed', finishedAt: nowIso(),
      attempts: [], skipped: [], error: { kind: 'input', message: 'Invalid run id.' },
    };
  }
  if (fs.existsSync(request.cwd)) {
    const conflict = workspaceStateConflict(request.cwd, BRIDGE_HOME);
    if (conflict) {
      return {
        id: request.id, request, status: 'failed', finishedAt: nowIso(),
        attempts: [], skipped: [], error: { kind: 'input', message: conflict },
      };
    }
  }
  const paths = bridgePaths(request.id);
  await ensureDir(paths.logDir);
  await ensureDir(paths.runDir);

  const run = {
    id: request.id,
    status: 'running',
    controlVersion: 1,
    createdAt: nowIso(),
    updatedAt: nowIso(),
    finishedAt: null,
    request: { ...request },
    order: request.order,
    attempts: [],
    skipped: [],
    preflight: [],
    evidence: {},
    result: null,
    error: null,
    diagnostics: {
      readRoots: [],
      inputs: [],
      permissionDenials: { count: 0, items: [] },
      needsAccess: [],
      warnings: [],
    },
    _onUpdate: onUpdate,
  };

  if (!request.task) {
    run.status = 'failed';
    run.error = { kind: 'input', message: 'task is empty' };
    await writeJson(paths.runFile, run);
    return run;
  }
  if (request.mode === 'write' && request.verify.length === 0) {
    run.status = 'failed';
    run.finishedAt = nowIso();
    run.error = { kind: 'input', message: 'Write tasks require at least one verification command.' };
    await writeJson(paths.runFile, run);
    return run;
  }
  if (!fs.existsSync(request.cwd)) {
    run.status = 'failed';
    run.error = { kind: 'input', message: `cwd does not exist: ${request.cwd}` };
    await writeJson(paths.runFile, run);
    return run;
  }
  if (request.task.length > request.maxPromptChars) {
    run.status = 'failed';
    run.error = { kind: 'input', message: `task is too long (${request.task.length} > ${request.maxPromptChars})` };
    await writeJson(paths.runFile, run);
    return run;
  }

  const preparedRoots = normalizeReadRoots(request.readRoots, request.cwd);
  if (!preparedRoots.ok) {
    run.status = 'failed';
    run.finishedAt = nowIso();
    run.error = preparedRoots.error;
    await writeJson(paths.runFile, run);
    return run;
  }
  const readRoots = preparedRoots.roots;
  run.diagnostics.readRoots = readRoots.map((root) => ({
    path: root.canonical,
    kind: root.kind,
    sensitive: root.sensitive,
    insideWorkspace: root.insideWorkspace,
  }));
  run.diagnostics.inputs = collectRootInputs(readRoots);
  run.diagnostics.warnings.push(...preparedRoots.warnings);

  let releaseHost = null;
  let releaseWorkspace = null;
  let recoveryFile = null;
  let ownsRecoveryFile = false;
  let processMayBeRunning = false;
  const control = monitorRun(paths.runDir);
  try {
    releaseHost = await acquireFileLock(RUN_LOCK, { timeoutMs: 10_000, label: 'agent-bridge run' });
  } catch (error) {
    control.close();
    if (control.check()) return await finishStopped();
    run.status = 'failed';
    run.error = { kind: 'busy', message: String(error?.message ?? error) };
    await writeJson(paths.runFile, run);
    return run;
  }

  try {
    if (control.check()) return await finishStopped();
    // Write runs are serialized per workspace across hosts that share the
    // directory but use different AGENT_BRIDGE_HOME values. Read runs are not
    // affected because they do not modify the workspace.
    if (request.mode === 'write') {
      try {
        releaseWorkspace = await acquireWorkspaceWriteLock(request.cwd);
      } catch (error) {
        const busy = error?.code === 'WORKSPACE_BUSY';
        run.status = 'failed';
        run.error = {
          kind: busy ? 'busy' : 'internal',
          message: busy
            ? `Workspace write lock busy: another bridge run is already writing to ${request.cwd}. ${error?.message ?? error}`
            : `Workspace write lock unavailable; refusing to start write work. ${error?.message ?? error}`,
        };
        run.finishedAt = nowIso();
        run.updatedAt = nowIso();
        delete run._onUpdate;
        await writeJson(paths.runFile, run);
        return run;
      }
      recoveryFile = workspaceRecoveryPath(request.cwd);
      if (fs.existsSync(recoveryFile)) {
        return await finishStageError('workspace_recovery', new Error(
          `Verify the previous process tree and inspect the workspace before clearing ${recoveryFile}.`));
      }
    }
    await markStaleRuns();
    await writeJson(paths.runFile, run);
    setLastRunId(run.id);
    control.phase('preflight');

    try {
      request.stage = normalizeStage(input.stage);
      if (request.stage && request.mode !== 'write') {
        throw new Error('Staged runs require write mode.');
      }
      if (request.stage) {
        if (!request.adapter && input.order !== undefined) {
          if (!Array.isArray(input.order) || input.order.length === 0 || input.order.some((id) => !agentIds(config).includes(id))) {
            throw new Error('Staged order must list one or more known agents.');
          }
          // Only use the controller's candidates for this stage.
          request.order = [...new Set(input.order)];
        }
        run.request = { ...request };
        run.order = request.order;
      }
    } catch (error) {
      return await finishStageError('input', error);
    }
    try {
      await checkStageBaseline(request.cwd, request.stage);
    } catch (error) {
      return await finishStageError('stage_baseline', error);
    }
    run.evidence.before = await captureEvidence(request.cwd);
    await writeJson(paths.runFile, run);

    // Preflight is deliberately sequential: probe functions update the shared state file.
    for (const id of request.order) {
      if (control.check()) return await finishStopped();
      const cfg = config.adapters?.[id];
      const adapter = getAgentAdapter(id, config);
      const caps = cfg?.capabilities ?? adapter?.capabilities ?? { read: true, write: true };
      if (request.mode === 'read' && caps.read === false) {
        run.skipped.push({ adapter: id, reason: 'read mode: this agent does not support read tasks' });
        continue;
      }
      if (request.mode === 'write' && caps.write === false) {
        run.skipped.push({ adapter: id, reason: 'write mode: this agent does not support write tasks' });
        continue;
      }
      if (!cfg || cfg.enabled === false) {
        run.skipped.push({ adapter: id, reason: 'disabled in config' });
        continue;
      }
      if (!adapter) {
        run.skipped.push({ adapter: id, reason: 'unknown agent' });
        continue;
      }
      if (!canGrantReadRoots(adapter, cfg?.transport === 'acp' ? 'acp' : 'cli', readRoots, request.mode)) {
        run.skipped.push({ adapter: id, reason: 'read_roots_unsupported' });
        continue;
      }
      const resolved = resolveAdapterBin(id, config);
      if (!resolved.available) {
        run.skipped.push({ adapter: id, reason: resolved.reason });
        continue;
      }
      const cooldown = cooldownActive(id);
      if (cooldown && !input.force) {
        run.skipped.push({ adapter: id, reason: `cooldown:${cooldown.kind} until ${cooldown.until}` });
        continue;
      }
      let probe;
      try {
        probe = await probeAdapter(id, { config });
      } catch (error) {
        run.skipped.push({ adapter: id, reason: `probe failed: ${error?.message ?? error}` });
        continue;
      }
      run.preflight.push({
        adapter: id,
        ready: probe.ready,
        supported: probe.supported !== false,
        transport: probe.transport,
        auth: probe.auth,
        quota: probe.quota.status,
        version: probe.version,
        cooldown: probe.cooldown,
      });
      if (!probe.installed) {
        run.skipped.push({ adapter: id, reason: 'not installed' });
        continue;
      }
      if (probe.supported === false) {
        run.skipped.push({ adapter: id, reason: `${probe.transport} transport is not supported` });
        continue;
      }
      if (probe.auth === 'missing' && !input.force) {
        run.skipped.push({ adapter: id, reason: 'not authenticated' });
        continue;
      }
      if (probe.quota.status === 'exhausted' && !input.force) {
        run.skipped.push({ adapter: id, reason: `quota exhausted${probe.quota.resetAt ? ` until ${probe.quota.resetAt}` : ''}` });
      }
    }

    const candidates = request.order.filter((id) => !run.skipped.some((s) => s.adapter === id));
    run.updatedAt = nowIso();
    await writeJson(paths.runFile, run);

    if (control.check()) return await finishStopped();
    if (candidates.length === 0) {
      run.status = 'failed';
      run.error = { kind: 'no_adapter', message: 'No adapter is currently usable. Inspect skipped reasons and run status --live.' };
      run.finishedAt = nowIso();
      await writeJson(paths.runFile, run);
      return run;
    }

    let attemptIndex = 0;
    let stopAll = false;
    let lastFailure = null;
    let launchedFailureStopped = false;

    for (const id of candidates) {
      if (stopAll) break;
      const adapter = getAgentAdapter(id, config);
      const adapterConfig = config.adapters?.[id] || {};
      const version = run.preflight.find((entry) => entry.adapter === id)?.version;
      const modelList = request.model
        ? [request.model]
        : (adapterConfig.models?.[request.mode] || adapterConfig.models?.write || [adapter.smokeModel]).filter(Boolean);
      // Precedence: explicit request > this adapter's configured budget > global policy.
      // `request.timeoutSec` already folds in the policy default, so read the raw
      // input to tell an explicit value apart from that default.
      const attemptTimeoutSec = explicitTimeout ?? parseRunTimeout(adapterConfig.timeoutSec) ?? request.timeoutSec;

      for (const model of modelList) {
        if (attemptIndex >= request.maxAttempts) { stopAll = true; break; }
        if (request.stage) {
          try {
            await checkStageBaseline(request.cwd, request.stage);
          } catch (error) {
            return await finishStageError('stage_baseline', error);
          }
        }
        const priorFailures = failureSummary(run.attempts);
        const prompt = buildPrompt({
          request,
          mode: request.mode,
          verify: request.verify,
          priorFailures,
          readRoots,
        });
        const promptFile = path.join(paths.logDir, `prompt-attempt-${attemptIndex + 1}.md`);
        await writeLog(promptFile, prompt);

        const attempt = {
          index: attemptIndex + 1,
          adapter: id,
          model,
          timeoutSec: attemptTimeoutSec,
          status: 'running',
          startedAt: nowIso(),
          finishedAt: null,
          durationMs: null,
          promptFile,
          log: {},
          result: null,
          verify: [],
          evidence: null,
          error: null,
        };
        run.attempts.push(attempt);
        run.updatedAt = nowIso();
        await writeJson(paths.runFile, run);
        if (typeof onUpdate === 'function') onUpdate(run);

        const attemptBefore = await captureEvidence(request.cwd);
        const usageFile = id === 'copilot'
          ? path.join(paths.logDir, `copilot-usage-${attemptIndex + 1}.json`)
          : null;
        const invocation = buildInvocation(id, {
          config,
          mode: request.mode,
          model,
          cwd: request.cwd,
          prompt,
          usageFile,
          readRoots,
          version,
        });

        let result;
        let launched = false;
        if (control.check()) {
          run.attempts.pop();
          return await finishStopped();
        }
        if (invocation.error) {
          result = {
            adapter: id, model, mode: request.mode, ok: false, code: null, timedOut: false,
            durationMs: 0, sessionId: null, text: '', cost: {}, usage: {}, error: invocation.error, meta: {},
          };
        } else {
          if (recoveryFile && !ownsRecoveryFile) {
            fs.writeFileSync(recoveryFile, JSON.stringify({ runId: run.id, at: nowIso() }), { flag: 'wx' });
            ownsRecoveryFile = true;
          }
          control.phase('execution', attemptTimeoutSec * 1000);
          processMayBeRunning = true;
          const { proc, result: invocationResult } = await executeInvocation(invocation, {
            cwd: request.cwd,
            prompt,
            stdin: adapter.stdin ? prompt : undefined,
            model,
            mode: request.mode,
            usageFile,
            timeoutMs: attemptTimeoutSec * 1000,
            maxOutputBytes: config.policy.maxOutputBytes || 8 * 1024 * 1024,
            readRoots,
            signal: control.signal,
            onActivity: control.activity,
            verify: request.verify,
          });
          processMayBeRunning = proc.stopConfirmed === false;
          // A spawn failure means the CLI never started, so it is not a
          // launched attempt and may still fall back to another adapter.
          launched = !proc.spawnError;
          await writeLog(path.join(paths.logDir, `attempt-${attempt.index}.stdout.log`), proc.stdout);
          await writeLog(path.join(paths.logDir, `attempt-${attempt.index}.stderr.log`), proc.stderr);
          attempt.log = {
            stdout: path.join(paths.logDir, `attempt-${attempt.index}.stdout.log`),
            stderr: path.join(paths.logDir, `attempt-${attempt.index}.stderr.log`),
          };
          result = invocationResult;
        }

        const denialVerdict = evaluateDenials({
          mode: request.mode,
          denials: result.meta?.permissionDenials,
          cwd: request.cwd,
          readRoots,
        });
        run.diagnostics.permissionDenials = mergeDenials(
          run.diagnostics.permissionDenials,
          result.meta?.permissionDenials,
        );
        run.diagnostics.warnings.push(...denialVerdict.warnings);
        if (!denialVerdict.ok && result.ok) {
          result.ok = false;
          result.error = denialVerdict.error;
        }
        const needsAccess = parseNeedsAccess(result.text);
        if (needsAccess.length) {
          run.diagnostics.needsAccess = [...new Set([...run.diagnostics.needsAccess, ...needsAccess])];
          if (result.ok) {
            result.ok = false;
            result.error = {
              kind: 'needs_access',
              message: `The delegated agent requested access to: ${needsAccess.join(', ')}`,
              paths: needsAccess,
            };
          }
        }

        if (result.ok && request.mode === 'read' && !result.text.trim()) {
          result.ok = false;
          result.error = { kind: 'task', message: 'Adapter returned an empty review response.' };
        }

        if (result.ok && !control.check() && !processMayBeRunning && request.mode === 'write' && request.verify.length > 0) {
          processMayBeRunning = true;
          attempt.verify = await runVerification({
            commands: request.verify,
            cwd: request.cwd,
            logDir: paths.logDir,
            attemptIndex: attempt.index,
            timeoutSec: config.policy.verifyTimeoutSec,
            run,
            control,
          });
          processMayBeRunning = attempt.verify.some((check) => check.stopConfirmed === false);
          const failed = verificationFailed(attempt.verify);
          if (failed.length > 0) {
            result.ok = false;
            result.error = {
              kind: 'verify',
              message: failed.map((v) => `${v.command}\n${v.stderr || v.stdout}`).join('\n---\n'),
            };
          }
        }

        // Capture again after verification in case it changed the checkout.
        control.phase('evidence');
        const attemptAfter = await captureEvidence(request.cwd);
        const evidence = compareEvidence(attemptBefore, attemptAfter);
        if (request.stage && (attemptAfter.head !== request.stage.baseline || evidence.branchChanged)) {
          result.ok = false;
          result.error = { kind: 'policy', message: 'The stage changed HEAD or the current branch. Inspect the checkout before retrying.' };
          stopAll = true;
        }
        if (processMayBeRunning || control.check()) {
          result.ok = false;
          result.error = stopError();
          stopAll = true;
        }
        if (evidence.pushDetected && config.policy.noPush !== false) {
          result.ok = false;
          result.error = {
            kind: 'policy',
            message: `Push detected: upstream moved from ${evidence.upstreamBefore} to ${evidence.upstreamAfter}. The run is marked failed; inspect the remote immediately.`,
          };
          stopAll = true;
        }

        attempt.finishedAt = nowIso();
        attempt.durationMs = result.durationMs;
        attempt.status = result.ok ? 'ok' : 'failed';
        attempt.result = {
          ok: result.ok,
          sessionId: result.sessionId,
          text: clip(result.text),
          cost: result.cost,
          usage: result.usage,
          meta: result.meta,
        };
        attempt.evidence = evidence;
        attempt.error = result.error ? {
          kind: result.error.kind,
          message: clip(
            result.timedOut
              ? `Timed out after ${attemptTimeoutSec}s.\n${result.error.message}`
              : result.error.message,
            5000,
          ),
          resetAt: result.error.resetAt || null,
          exitCode: result.error.exitCode ?? null,
          timedOut: !!result.timedOut,
        } : null;

        recordLedger({
          runId: run.id,
          adapter: id,
          model,
          mode: request.mode,
          ok: result.ok,
          cost: result.cost,
          usage: result.usage,
          errorKind: result.error?.kind || null,
          durationMs: result.durationMs,
          verify: attempt.verify.map((v) => ({ command: v.command, ok: v.ok })),
        });

        if (result.ok) {
          updateAdapterState(id, {
            quota: {
              status: 'ok',
              resetAt: null,
              unit: result.cost?.unit || 'unknown',
              lastCost: result.cost,
              observedAt: nowIso(),
              source: 'last successful call',
            },
          });
        } else {
          applyFailureToState(config, id, result.error);
        }

        attemptIndex += 1;
        lastFailure = result.error || null;
        run.updatedAt = nowIso();
        await writeJson(paths.runFile, run);
        if (typeof onUpdate === 'function') onUpdate(run);

        if (result.ok) {
          stopAll = true;
          break;
        }
        if (evidence.pushDetected || processMayBeRunning || control.check()) {
          stopAll = true;
          break;
        }
        if (launched) {
          // Once a delegated CLI has run, a failed attempt ends the whole run.
          // Workspace snapshots cannot prove nothing changed (and timeouts or
          // verify failures may follow partial edits), so retrying another
          // model or adapter here could compound an unknown state.
          stopAll = true;
          launchedFailureStopped = true;
          break;
        }
        // Invocation unavailable or process never launched: safe to fall back.
        break;
      }
    }

    run.evidence.after = await captureEvidence(request.cwd);
    run.evidence.summary = compareEvidence(run.evidence.before, run.evidence.after);
    run.finishedAt = nowIso();
    const success = run.attempts.find((a) => a.status === 'ok');
    if (!run.evidence.summary.pushDetected && (processMayBeRunning || (!success && control.check()))) {
      return await finishStopped();
    } else if (success) {
      run.status = 'succeeded';
      run.result = {
        adapter: success.adapter,
        model: success.model,
        sessionId: success.result?.sessionId || null,
        text: success.result?.text || '',
        cost: success.result?.cost || {},
        usage: success.result?.usage || {},
        verify: success.verify,
        changedFiles: run.evidence.summary.changedDuringRun,
        dirtyFiles: run.evidence.summary.changedFiles,
        contentChanged: run.evidence.summary.contentChanged,
      };
      run.error = null;
    } else {
      run.status = 'failed';
      const lastAttempt = run.attempts.filter((a) => a.status === 'failed').at(-1) || null;
      run.error = { ...(lastFailure || { kind: 'task', message: 'All adapters failed without a structured error.' }) };
      if (launchedFailureStopped) {
        const where = lastAttempt ? `attempt #${lastAttempt.index} (${lastAttempt.adapter}/${lastAttempt.model})` : 'a launched attempt';
        run.error = {
          ...run.error,
          message: `Automatic fallback stopped: ${where} failed with kind '${run.error.kind || 'task'}' and no later model or adapter was tried. Workspace snapshots cannot prove the workspace is unchanged, so inspect the attempt error, logs and evidence before retrying.\n${run.error.message || ''}`.trim(),
          fallbackStopped: true,
        };
      }
      if (run.evidence.summary.pushDetected) {
        run.error = { kind: 'policy', message: 'Push detected; inspect the remote immediately.' };
      }
      if (request.stage && launchedFailureStopped && run.error.kind === 'quota') {
        run.error.message += `\nBefore retrying stage ${request.stage.id} with another adapter, review this attempt and use a clean checkout at ${request.stage.baseline}.`;
      }
    }
    run.updatedAt = nowIso();
    delete run._onUpdate;
    await writeJson(paths.runFile, run);
    if (typeof onUpdate === 'function') onUpdate(run);
    return run;
  } catch (error) {
    if (processMayBeRunning || control.check()) return await finishStopped();
    run.status = 'failed';
    run.error = { kind: 'internal', message: String(error?.stack || error) };
    run.finishedAt = nowIso();
    run.updatedAt = nowIso();
    delete run._onUpdate;
    await writeJson(paths.runFile, run);
    return run;
  } finally {
    control.close();
    if (ownsRecoveryFile && !processMayBeRunning) {
      try { fs.rmSync(recoveryFile, { force: true }); } catch { /* keep recovery protection on removal failure */ }
    }
    if (releaseWorkspace) {
      try { await releaseWorkspace(); } catch { /* release failure must not mask the run result */ }
    }
    if (releaseHost) releaseHost();
  }

  function stopError() {
    return processMayBeRunning
      ? { kind: 'stop_unconfirmed', message: 'Process tree exit could not be confirmed. Inspect the workspace before resuming.' }
      : { kind: 'cancelled', message: 'Stopped at the controller’s request. Review existing changes before handing off.' };
  }

  async function finishStopped() {
    const requestedAt = control.check();
    if (run.evidence.before && !run.evidence.summary) {
      try {
        run.evidence.after = await captureEvidence(request.cwd);
        run.evidence.summary = compareEvidence(run.evidence.before, run.evidence.after);
      } catch { /* a failed snapshot cannot confirm the workspace is clean */ }
    }
    run.status = processMayBeRunning ? 'failed' : 'cancelled';
    run.error = stopError();
    run.stop = { requestedAt, state: processMayBeRunning ? 'unconfirmed' : 'confirmed' };
    if (processMayBeRunning && ownsRecoveryFile) run.stop.recoveryFile = recoveryFile;
    run.finishedAt = run.updatedAt = nowIso();
    delete run._onUpdate;
    await writeJson(paths.runFile, run);
    if (typeof onUpdate === 'function') onUpdate(run);
    return run;
  }

  async function finishStageError(kind, error) {
    run.status = 'failed';
    run.error = { kind, message: String(error?.message ?? error) };
    run.finishedAt = run.updatedAt = nowIso();
    delete run._onUpdate;
    await writeJson(paths.runFile, run);
    return run;
  }
}

export async function readRun(id) {
  if (!isValidRunId(id)) return null;
  const paths = bridgePaths(id);
  const run = await readJson(paths.runFile, null);
  if (run?.controlVersion === 1 && !isTerminal(run)) {
    const requestedAt = stopRequestedAt(paths.runDir);
    run.progress = readProgress(paths.runDir);
    run.stop = requestedAt ? { requestedAt, state: 'requested' } : null;
  }
  return run;
}

export function interruptedStop(run) {
  if (run.controlVersion !== 1 || !isValidRunId(run.id)) return null;
  const requestedAt = stopRequestedAt(bridgePaths(run.id).runDir);
  let recoveryFile;
  if (run.request?.mode === 'write') {
    try {
      const candidate = workspaceRecoveryPath(run.request.cwd);
      if (readJsonSync(candidate)?.runId === run.id) recoveryFile = candidate;
    } catch { /* the workspace can have moved since this run was started */ }
  }
  return requestedAt || recoveryFile ? {
    requestedAt, state: 'unconfirmed', ...(recoveryFile ? { recoveryFile } : {}),
  } : null;
}

export function isTerminal(run) {
  return run && ['succeeded', 'failed', 'interrupted', 'cancelled'].includes(run.status);
}

export async function cancelRun(id) {
  if (!isValidRunId(id)) return null;
  const { runDir, runFile } = bridgePaths(id);
  let run;
  try {
    if (!fs.lstatSync(runDir).isDirectory() || !fs.lstatSync(runFile).isFile()) return null;
    run = await readRun(id);
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if (!run) return null;
  if (isTerminal(run) || run.controlVersion !== 1) {
    return { id, status: run.status, requested: false, supported: run.controlVersion === 1 };
  }
  const requestedAt = requestStop(runDir);
  return { id, status: run.status, requested: true, supported: true, requestedAt };
}

export function formatRun(run) {
  if (!run) return 'No run found.';
  const lines = [];
  lines.push(`Agent Bridge run ${run.id} - ${run.status}`);
  if (run.stop?.state === 'requested') lines.push('Stop requested; waiting for process exit.');
  if (run.stop?.state === 'unconfirmed') lines.push('Process tree exit could not be confirmed.');
  if (run.stop?.recoveryFile) lines.push(`Workspace recovery marker: ${run.stop.recoveryFile}`);
  if (run.progress) {
    lines.push(`Phase: ${run.progress.phase}`);
    if (run.progress.agentActivity) lines.push(`Latest agent activity: ${run.progress.agentActivity}`);
    if (run.progress.lastActivityAt) lines.push(`Last output: ${run.progress.lastActivityAt}`);
    if (run.progress.deadlineAt) lines.push(`Phase deadline: ${run.progress.deadlineAt}`);
  }
  if (run.diagnostics) {
    const diagnostics = run.diagnostics;
    const denials = normalizeDenials(diagnostics.permissionDenials);
    const deniedPaths = [...new Set(denials.items.map((item) => item.path).filter(Boolean))];
    lines.push('Access:');
    lines.push(`  read-only roots: ${diagnostics.readRoots?.length ? diagnostics.readRoots.map((root) => root.path).join(', ') : 'none'}`);
    if (denials.count) {
      lines.push(`  permission denials: ${denials.count}${deniedPaths.length ? ` (${deniedPaths.slice(0, 4).join(', ')})` : ''}`);
    }
    if (diagnostics.needsAccess?.length) lines.push(`  needs access: ${diagnostics.needsAccess.join(', ')}`);
    for (const warning of diagnostics.warnings || []) lines.push(`  warning: ${truncate(warning, 220)}`);
    lines.push('');
  }
  lines.push(`mode: ${run.request?.mode} - cwd: ${run.request?.cwd}`);
  if (run.request?.stage) {
    lines.push(`stage: ${run.request.stage.id} - baseline: ${run.request.stage.baseline}`);
  }
  if (run.result) {
    lines.push(`winner: ${run.result.adapter} / ${run.result.model}`);
    lines.push(`cost: ${JSON.stringify(run.result.cost)}`);
    if (run.result.changedFiles?.length) lines.push(`changed files: ${run.result.changedFiles.join(', ')}`);
    else if (run.request?.mode === 'write') lines.push('changed files: none detected during the run');
  }
  if (run.error) lines.push(`error: ${run.error.kind} — ${truncate(run.error.message, 1200)}`);
  for (const skipped of run.skipped || []) lines.push(`skipped ${skipped.adapter}: ${skipped.reason}`);
  for (const attempt of run.attempts || []) {
    lines.push('');
    lines.push(`#${attempt.index} ${attempt.adapter}/${attempt.model} - ${attempt.status} - ${formatDuration(attempt.durationMs)}`);
    if (attempt.error) lines.push(`   ${attempt.error.kind}: ${truncate(attempt.error.message, 500)}`);
    if (attempt.verify?.length) {
      lines.push(`   verify: ${attempt.verify.map((v) => `${v.ok ? 'PASS' : 'FAIL'} ${v.command}`).join(' | ')}`);
    }
    const changedDuringRun = attempt.evidence?.changedDuringRun || [];
    const stillDirty = attempt.evidence?.changedFiles || [];
    if (attempt.evidence?.incomplete) lines.push('   workspace evidence is incomplete');
    if (changedDuringRun.length) {
      lines.push(`   changed during run: ${changedDuringRun.join(', ')}`);
    } else if (stillDirty.length) {
      lines.push(`   no new changes; dirty before the run: ${stillDirty.join(', ')}`);
    }
    if (attempt.result?.text) lines.push(`   report: ${truncate(attempt.result.text, 1200)}`);
  }
  return lines.join('\n');
}
