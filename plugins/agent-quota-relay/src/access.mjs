import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { parseJsonLoose, truncate } from './util.mjs';

export const MAX_READ_ROOTS = 16;
const MAX_INPUT_BYTES = 64 * 1024 * 1024;
const SENSITIVE_NAME_RE = /(?:^|[._-])(?:env|credentials?|secrets?|tokens?)(?:[._-]|$)|runtime-config\.json|private[_-]?key/i;

function isObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function normalized(value) {
  return process.platform === 'win32' ? value.toLowerCase() : value;
}

function inside(root, candidate) {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function canonicalize(raw) {
  try {
    return fs.realpathSync(raw);
  } catch {
    return null;
  }
}

function firstString(source, keys) {
  for (const key of keys) {
    const value = source?.[key];
    if (typeof value === 'string' && value.trim()) return value.trim();
  }
  return null;
}

/** Validates caller-declared read-only roots. Nothing is inferred from the task text. */
export function normalizeReadRoots(input, cwd) {
  if (input === undefined || input === null) return { ok: true, roots: [], warnings: [] };
  if (!Array.isArray(input)) return { ok: false, error: { kind: 'input', message: 'read_roots must be an array of absolute paths.' } };
  if (input.length > MAX_READ_ROOTS) {
    return { ok: false, error: { kind: 'input', message: `read_roots accepts at most ${MAX_READ_ROOTS} paths.` } };
  }
  const workspace = path.resolve(cwd);
  const home = normalized(path.resolve(os.homedir()));
  const roots = [];
  const seen = new Set();
  const warnings = [];
  for (const raw of input) {
    if (typeof raw !== 'string' || !raw.trim() || raw !== raw.trim() || raw.length > 2048) {
      return { ok: false, error: { kind: 'input', message: 'Each read root must be a non-empty path of at most 2048 characters.' } };
    }
    if (/[\x00-\x1f\x7f?*]/.test(raw) || /^(?:~|\$|%[A-Za-z_])/.test(raw) || /^file:/i.test(raw)) {
      return { ok: false, error: { kind: 'input', message: `Invalid read root: ${raw}` } };
    }
    if (/^\\\\/.test(raw) || (process.platform === 'win32' && /^[A-Za-z]:/.test(raw) && !/^[A-Za-z]:[\\/]/.test(raw))) {
      return { ok: false, error: { kind: 'input', message: `UNC and ambiguous drive paths are not allowed: ${raw}` } };
    }
    if (!path.isAbsolute(raw)) {
      return { ok: false, error: { kind: 'input', message: `read_roots must be absolute: ${raw}` } };
    }
    const absolute = path.resolve(raw);
    const parsed = path.parse(absolute);
    if (normalized(absolute) === normalized(parsed.root) || normalized(absolute) === home) {
      return { ok: false, error: { kind: 'input', message: `Drive roots and the user home directory cannot be read roots: ${raw}` } };
    }
    let stat;
    try {
      stat = fs.statSync(absolute);
      fs.accessSync(absolute, fs.constants.R_OK);
    } catch {
      return { ok: false, error: { kind: 'input_missing', message: `Read root is missing or unreadable: ${absolute}` } };
    }
    if (!stat.isDirectory() && !stat.isFile()) {
      return { ok: false, error: { kind: 'input_missing', message: `Read root must be a file or directory: ${absolute}` } };
    }
    const canonical = canonicalize(absolute);
    if (!canonical) {
      return { ok: false, error: { kind: 'input_missing', message: `Read root could not be resolved: ${absolute}` } };
    }
    const key = normalized(canonical);
    if (seen.has(key)) continue;
    seen.add(key);
    const sensitive = SENSITIVE_NAME_RE.test(path.basename(canonical));
    if (sensitive) warnings.push(`Read root ${canonical} may contain credentials; prefer a redacted projection.`);
    roots.push({
      raw,
      path: absolute,
      canonical,
      kind: stat.isDirectory() ? 'directory' : 'file',
      dir: stat.isDirectory() ? canonical : path.dirname(canonical),
      sensitive,
      insideWorkspace: inside(workspace, canonical),
    });
  }
  return { ok: true, roots, warnings };
}

export function readRootDirs(roots) {
  return [...new Set((roots || []).map((root) => root.dir))];
}

/** Records enough input metadata for a controller to verify what was authorized. */
export function collectRootInputs(roots) {
  return (roots || []).map((root) => {
    let size = null;
    let sha256 = null;
    try {
      const stat = fs.statSync(root.canonical);
      size = stat.size;
      if (root.kind === 'file' && stat.size <= MAX_INPUT_BYTES) {
        sha256 = createHash('sha256').update(fs.readFileSync(root.canonical)).digest('hex');
      }
    } catch {
      // A root that disappeared after preflight is reported by the run itself.
    }
    return { path: root.canonical, kind: root.kind, size, sha256, sensitive: !!root.sensitive };
  });
}

/** Accepts both the legacy count and structured CLI denial records. */
export function normalizeDenials(value) {
  if (typeof value === 'number') return { count: Number.isFinite(value) ? Math.max(0, value) : 0, items: [] };
  if (isObject(value) && !Array.isArray(value.items) && Number.isFinite(value.count)) {
    return { count: Math.max(0, value.count), items: normalizeDenials(value.items || []).items };
  }
  const source = Array.isArray(value) ? value : isObject(value) && Array.isArray(value.items) ? value.items : [];
  const items = [];
  for (const entry of source) {
    if (typeof entry === 'string') {
      if (entry.trim()) items.push({ tool: null, path: null, reason: truncate(entry, 500), reasonType: null });
      continue;
    }
    if (!isObject(entry)) continue;
    const input = isObject(entry.tool_input) ? entry.tool_input : {};
    items.push({
      tool: firstString(entry, ['tool_name', 'tool', 'name']),
      path: firstString(entry, ['file_path', 'path', 'filepath', 'target', 'file'])
        || firstString(input, ['file_path', 'path', 'filepath', 'target', 'file']),
      reason: truncate(firstString(entry, ['message', 'decision_reason', 'reason']) || '', 500),
      reasonType: firstString(entry, ['decision_reason_type', 'reasonType']),
    });
  }
  return { count: items.length, items };
}

export function denialsFromText(text) {
  const found = [];
  for (const object of parseJsonLoose(text)) {
    for (const key of ['permission_denials', 'permissionDenials', 'denials']) {
      if (object?.[key] !== undefined) found.push(...normalizeDenials(object[key]).items);
    }
  }
  return normalizeDenials(found);
}

export function mergeDenials(...values) {
  const items = [];
  const seen = new Set();
  for (const value of values) {
    const normalized = normalizeDenials(value);
    for (const item of normalized.items) {
      const key = JSON.stringify([item.tool, item.path, item.reason, item.reasonType]);
      if (seen.has(key)) continue;
      seen.add(key);
      items.push(item);
    }
  }
  const largestCount = Math.max(0, ...values.map((value) => normalizeDenials(value).count));
  return { count: Math.max(items.length, largestCount), items };
}

/** NEEDS_ACCESS is the adapter's explicit request for a path the controller missed. */
export function parseNeedsAccess(text) {
  const paths = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    const match = line.match(/NEEDS_ACCESS:\s*(.+)$/i);
    if (!match) continue;
    const value = match[1].trim().replace(/^["'`]|["'`]$/g, '').trim();
    if (value && !paths.includes(value)) paths.push(value);
  }
  return paths.slice(0, MAX_READ_ROOTS);
}

function isAuthorizedPath(candidate, workspaceRoot, roots) {
  if (!candidate) return false;
  const absolute = path.resolve(candidate);
  if (inside(workspaceRoot, absolute)) return true;
  return roots.some((root) => {
    const rootPath = path.resolve(root);
    return inside(rootPath, absolute);
  });
}

/** Read-mode denials always fail; write-mode denials fail only inside granted roots. */
export function evaluateDenials({ mode = 'write', denials, cwd, readRoots = [] }) {
  const normalized = normalizeDenials(denials);
  if (!normalized.count) return { ok: true, warnings: [] };
  const workspaceRoot = path.resolve(cwd);
  const granted = (readRoots || []).map((root) => (typeof root === 'string' ? root : root.canonical));
  const blockers = [];
  const warnings = [];
  for (const item of normalized.items) {
    const hit = isAuthorizedPath(item.path, workspaceRoot, granted);
    if (mode === 'read' || hit || !item.path) {
      blockers.push(item);
    } else {
      warnings.push(`Permission denial outside the workspace and read roots was recorded: ${item.path}`);
    }
  }
  if (!blockers.length) return { ok: true, warnings };
  const paths = [...new Set(blockers.map((item) => item.path).filter(Boolean))];
  const details = blockers.slice(0, 8).map((item) => {
    const parts = [item.tool || 'tool', item.path || 'unknown path'];
    if (item.reasonType) parts.push(item.reasonType);
    return parts.join(': ');
  }).join('\n');
  return {
    ok: false,
    warnings,
    error: {
      kind: 'permission_denied',
      message: `Permission denied while reading authorized locations:\n${details}${paths.length > 8 ? `\n… ${paths.length - 8} more path(s)` : ''}`,
      paths,
    },
  };
}

/** Capability check: a root is only useful if the transport can honor its boundary. */
export function canGrantReadRoots(adapter, transport, roots, mode = 'read') {
  if (!roots?.length) return true;
  if (transport === 'acp') return true;
  // CLI add-dir flags expand the whole session workspace; a write-mode agent
  // could write there. Only read runs can rely on the agent's read-only mode.
  if (mode !== 'read') return false;
  const workspace = adapter?.workspace;
  return !!workspace && workspace.addDir !== 'none' && workspace.grants === 'session';
}

export function addDirArgsForAdapter(adapter, roots) {
  const dirs = readRootDirs(roots);
  if (!dirs.length) return [];
  const spec = adapter?.workspace;
  if (!spec || spec.addDir === 'none') return [];
  if (spec.addDir === 'variadic') {
    return typeof spec.addDirArgs === 'function' ? spec.addDirArgs(dirs) : ['--add-dir', ...dirs];
  }
  if (typeof spec.addDirArgs === 'function') return dirs.flatMap((dir) => spec.addDirArgs(dir));
  return dirs.flatMap((dir) => ['--add-dir', dir]);
}
