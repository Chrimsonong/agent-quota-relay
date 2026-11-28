/**
 * Stage checkpoint metadata normalization and baseline verification.
 *
 * Dependency-free: node builtins only. Git is invoked via execFile with
 * no shell, read-only subcommands only; this module never mutates Git
 * state and fails closed (throws) whenever a Git command errors.
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileP = promisify(execFile);

const STAGE_ID_RE = /^[A-Za-z0-9._-]{1,80}$/;
const BASELINE_RE = /^[0-9a-f]{40}$|^[0-9a-f]{64}$/;
const HANDOFF_MAX = 4000;

const ALLOWED_FIELDS = new Set(['id', 'baseline', 'handoff']);

const GIT_TIMEOUT_MS = 30_000;

/**
 * Files/directories inside the Git dir whose presence means an interrupted
 * operation is in progress in the checkout being checked.
 */
const SEQUENCER_MARKERS = [
  ['MERGE_HEAD', 'merge'],
  ['CHERRY_PICK_HEAD', 'cherry-pick'],
  ['REVERT_HEAD', 'revert'],
  ['rebase-merge', 'rebase'],
  ['rebase-apply', 'rebase (or git am)'],
  ['sequencer', 'cherry-pick/revert sequencer'],
];

function describeValue(value) {
  if (value === null) return 'null';
  if (Array.isArray(value)) return 'array';
  return typeof value;
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

/**
 * Validate stage checkpoint metadata.
 * - `undefined` means "no stage mode" and normalizes to `undefined`.
 * - Otherwise the value must be a plain object with exactly the fields
 *   `id`, `baseline` and optionally `handoff`; unknown fields are rejected.
 * Returns a fresh object containing only the allowed fields, so callers
 * cannot accidentally carry extra properties into checks.
 */
export function normalizeStage(stage) {
  if (stage === undefined) return undefined;
  if (!isPlainObject(stage)) {
    throw new TypeError(
      `stage must be undefined or a plain object {id, baseline, handoff?}; got ${describeValue(stage)}`,
    );
  }
  const unknown = Object.keys(stage).filter((key) => !ALLOWED_FIELDS.has(key));
  if (unknown.length > 0) {
    throw new Error(
      `stage has unknown field(s): ${unknown.join(', ')}; allowed: id, baseline, handoff`,
    );
  }
  if (typeof stage.id !== 'string' || !STAGE_ID_RE.test(stage.id)) {
    throw new Error(
      `stage.id must be 1-80 characters drawn from [A-Za-z0-9._-]; got ${JSON.stringify(stage.id ?? null)}`,
    );
  }
  if (typeof stage.baseline !== 'string' || !BASELINE_RE.test(stage.baseline)) {
    throw new Error(
      `stage.baseline must be a full lowercase hex Git commit id (40 or 64 characters); got ${JSON.stringify(stage.baseline ?? null)}`,
    );
  }
  let handoff;
  if (stage.handoff !== undefined) {
    if (typeof stage.handoff !== 'string') {
      throw new Error(`stage.handoff must be a string when present; got ${describeValue(stage.handoff)}`);
    }
    if (stage.handoff.length > HANDOFF_MAX) {
      throw new Error(`stage.handoff must be at most ${HANDOFF_MAX} characters; got ${stage.handoff.length}`);
    }
    if (stage.handoff.trim() !== stage.handoff) {
      throw new Error('stage.handoff must not have leading or trailing whitespace (must be trimmed)');
    }
    handoff = stage.handoff;
  }
  const out = { id: stage.id, baseline: stage.baseline };
  if (handoff !== undefined) out.handoff = handoff;
  return out;
}

/**
 * Run a read-only Git command. Fails closed: any spawn error, non-zero
 * exit, or timeout becomes a thrown Error carrying Git's own diagnostics.
 * GIT_DIR / GIT_WORK_TREE / GIT_INDEX_FILE and friends are stripped from
 * the environment so the host process cannot silently redirect the check
 * to a different repository.
 */
async function runGit(args, cwd) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (/^GIT_(DIR|WORK_TREE|INDEX_FILE|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES)$/i.test(key)) continue;
    env[key] = value;
  }
  let stdout;
  try {
    ({ stdout } = await execFileP('git', ['--no-optional-locks', ...args], {
      cwd,
      shell: false,
      windowsHide: true,
      timeout: GIT_TIMEOUT_MS,
      maxBuffer: 8 * 1024 * 1024,
      env,
    }));
  } catch (error) {
    const detail = [error?.stderr, error?.stdout, error?.message]
      .map((part) => (typeof part === 'string' ? part.trim() : ''))
      .filter(Boolean)
      .join(' | ');
    throw new Error(`git ${args.join(' ')} failed (exit ${error?.code ?? 'unknown'}): ${detail || 'no output'}`);
  }
  return stdout;
}

function realpathSafe(target) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    return null;
  }
}

function samePath(a, b) {
  if (a === b) return true;
  if (process.platform === 'win32' && a && b) return a.toLowerCase() === b.toLowerCase();
  return false;
}

/**
 * Verify that `cwd` sits exactly at a clean Git repository root whose HEAD
 * equals `stage.baseline` and where no merge/rebase/cherry-pick/revert
 * sequencer operation is in progress. Throws a useful Error on any
 * violation or Git failure. `stage === undefined` is a no-op.
 */
export async function checkStageBaseline(cwd, stage) {
  if (stage === undefined) return { checked: false };
  const norm = normalizeStage(stage);

  const cwdAbs = path.resolve(cwd ?? '.');
  const realCwd = realpathSafe(cwdAbs);
  if (!realCwd) {
    throw new Error(`stage "${norm.id}": cwd does not exist or is not accessible: ${cwdAbs}`);
  }

  const toplevel = path.resolve((await runGit(['rev-parse', '--show-toplevel'], realCwd)).trim());
  const realToplevel = realpathSafe(toplevel);
  if (!samePath(realToplevel, realCwd)) {
    throw new Error(
      `stage "${norm.id}": cwd must be the Git repository root; the repository root is ${toplevel}`,
    );
  }

  const gitDir = (await runGit(['rev-parse', '--absolute-git-dir'], realCwd)).trim();

  const head = (await runGit(['rev-parse', 'HEAD'], realCwd)).trim();
  if (head !== norm.baseline) {
    throw new Error(`stage "${norm.id}": HEAD ${head} does not match stage.baseline ${norm.baseline}`);
  }

  const statusOut = await runGit(
    ['status', '--porcelain=v1', '--untracked-files=all', '--ignore-submodules=none'],
    realCwd,
  );
  if (statusOut.trim() !== '') {
    const lines = statusOut.trim().split(/\r?\n/);
    throw new Error(
      `stage "${norm.id}": working tree is not clean (${lines.length} entr${lines.length === 1 ? 'y' : 'ies'}); first: ${lines[0]}`,
    );
  }

  for (const [marker, label] of SEQUENCER_MARKERS) {
    const markerPath = path.join(gitDir, marker);
    try {
      fs.lstatSync(markerPath);
    } catch (error) {
      if (error.code === 'ENOENT') continue;
      throw error;
    }
    throw new Error(`stage "${norm.id}": interrupted Git operation in progress (${label}; ${markerPath} exists)`);
  }

  return { checked: true, id: norm.id, head };
}
