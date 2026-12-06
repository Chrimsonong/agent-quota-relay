import fs from 'node:fs';
import path from 'node:path';

const PATH_KEYS = new Set([
  'path', 'filepath', 'file_path', 'cwd', 'workdir', 'directory', 'oldpath', 'newpath',
  'source', 'destination', 'target', 'targetpath', 'target_path',
]);
const PATH_LIST_KEYS = new Set(['paths', 'files', 'directories', 'resources']);
const EDIT_KINDS = new Set(['edit', 'write', 'create', 'delete', 'move', 'rename', 'patch', 'apply_patch']);
const EXECUTE_KINDS = new Set(['execute', 'terminal', 'shell', 'bash', 'command', 'run']);
const READ_KINDS = new Set(['read', 'search', 'grep', 'glob', 'list', 'find']);

function isObject(value) {
  return value != null && typeof value === 'object' && !Array.isArray(value);
}

function canonicalizeExistingAncestor(target) {
  let current = target;
  const suffix = [];
  for (;;) {
    try {
      const real = fs.realpathSync(current);
      return path.resolve(real, ...suffix.reverse());
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error;
      const parent = path.dirname(current);
      if (parent === current) throw error;
      suffix.push(path.basename(current));
      current = parent;
    }
  }
}

function insideWorkspace(workspaceRoot, candidate) {
  const relative = path.relative(workspaceRoot, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function normalizeCandidate(raw, workspaceRoot, { allowForeignDrive = false } = {}) {
  if (typeof raw !== 'string' || !raw.trim()) return { ok: false, reason: 'missing-path' };
  if (raw !== raw.trim()) return { ok: false, reason: 'invalid-path' };
  const value = raw;
  if (/[\x00-\x1f\x7f]/.test(value)) return { ok: false, reason: 'invalid-path' };
  if (/[?*]/.test(value)) return { ok: false, reason: 'ambiguous-path' };
  if (/^(?:~|\$|%[A-Za-z_])/.test(value)) return { ok: false, reason: 'expanded-path' };
  if (/^file:/i.test(value)) {
    try {
      const url = new URL(value);
      if (url.protocol !== 'file:' || url.hostname) return { ok: false, reason: 'nonlocal-path' };
      return normalizeCandidate(decodeURIComponent(url.pathname.replace(/^\/([A-Za-z]:)/, '$1')), workspaceRoot, { allowForeignDrive });
    } catch {
      return { ok: false, reason: 'invalid-path' };
    }
  }
  if (/^[A-Za-z]:/.test(value) && process.platform !== 'win32') return { ok: false, reason: 'foreign-drive' };
  if (process.platform === 'win32' && /^[A-Za-z]:/.test(value) && !/^[A-Za-z]:[\\/]/.test(value)) {
    return { ok: false, reason: 'ambiguous-drive-path' };
  }
  if (/^\\\\/.test(value)) return { ok: false, reason: 'unc-path' };
  const absolute = path.isAbsolute(value) ? path.resolve(value) : path.resolve(workspaceRoot, value);
  // A read-only tool may legitimately read a granted root on another drive. The
  // drive check only exists to keep write/execute inside the workspace, so it is
  // skipped here and containment is still enforced by the checks below.
  if (!allowForeignDrive
    && process.platform === 'win32'
    && path.parse(absolute).root.toLowerCase() !== path.parse(workspaceRoot).root.toLowerCase()) {
    return { ok: false, reason: 'foreign-drive' };
  }
  let canonical;
  try {
    canonical = canonicalizeExistingAncestor(absolute);
  } catch {
    return { ok: false, reason: 'unresolved-path' };
  }
  if (process.platform === 'win32') {
    const root = workspaceRoot.toLowerCase();
    const candidate = canonical.toLowerCase();
    const relative = path.relative(root, candidate);
    return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative))
      ? { ok: true, canonical }
      : { ok: false, reason: 'outside-workspace', canonical };
  }
  return insideWorkspace(workspaceRoot, canonical)
    ? { ok: true, canonical }
    : { ok: false, reason: 'outside-workspace', canonical };
}

function collectPaths(value, output, stringItemsArePaths = false) {
  if (typeof value === 'string') {
    if (stringItemsArePaths) output.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectPaths(item, output, stringItemsArePaths);
    return;
  }
  if (!isObject(value)) return;
  for (const [key, child] of Object.entries(value)) {
    const normalizedKey = key.toLowerCase();
    if (PATH_KEYS.has(normalizedKey) && typeof child === 'string') output.push(child);
    else if (PATH_LIST_KEYS.has(normalizedKey)) collectPaths(child, output, true);
    else if (isObject(child) || Array.isArray(child)) collectPaths(child, output);
  }
}

function toolCallFromRequest(params) {
  if (!isObject(params)) return null;
  if (isObject(params.toolCall)) return params.toolCall;
  if (params.subject?.type === 'tool_call' && isObject(params.subject.toolCall)) return params.subject.toolCall;
  return null;
}

function selectOption(options, kind) {
  const matches = options.filter((option) => option?.kind === kind && typeof option.optionId === 'string' && option.optionId);
  return matches.length === 1 ? matches[0] : null;
}

export function decideAcpPermission({ request, workspaceRoot, mode = 'write', activeSessionId, readRoots = [] }) {
  const params = isObject(request?.params) ? request.params : {};
  const toolCall = toolCallFromRequest(params);
  const options = Array.isArray(params.options) ? params.options.filter(isObject) : [];
  const reject = selectOption(options, 'reject_once');
  const cancelled = { outcome: { outcome: 'cancelled' } };
  const rejectResponse = reject ? { outcome: { outcome: 'selected', optionId: reject.optionId } } : cancelled;
  const allow = selectOption(options, 'allow_once');

  const finish = (allowed, reason, kind = 'unknown') => {
    const selectedAllow = allowed && allow;
    return {
      response: selectedAllow
        ? { outcome: { outcome: 'selected', optionId: allow.optionId } }
        : rejectResponse,
      audit: {
        toolCallId: toolCall?.toolCallId || null,
        kind: toolCall?.kind || kind,
        decision: selectedAllow ? 'allowed' : reject ? 'rejected' : 'cancelled',
        reason,
      },
    };
  };

  const workspace = path.resolve(workspaceRoot);
  let canonicalWorkspace;
  try {
    canonicalWorkspace = canonicalizeExistingAncestor(workspace);
  } catch {
    return finish(false, 'unresolved-workspace');
  }

  const allowedReadRoots = [];
  for (const raw of readRoots) {
    const value = typeof raw === 'string' ? raw : raw?.canonical;
    if (typeof value !== 'string' || !value.trim()) continue;
    try {
      allowedReadRoots.push(canonicalizeExistingAncestor(path.resolve(value)));
    } catch {
      // Unresolvable roots grant nothing.
    }
  }

  if (!activeSessionId || params.sessionId !== activeSessionId) return finish(false, 'wrong-session');
  if (!toolCall) return finish(false, 'missing-tool-call');

  const kind = String(toolCall.kind || '').toLowerCase();
  const inferredExecute = EXECUTE_KINDS.has(kind);
  const inferredEdit = EDIT_KINDS.has(kind);
  const inferredRead = READ_KINDS.has(kind);
  const classified = inferredExecute || inferredEdit || inferredRead;
  if (!classified) return finish(false, 'unknown-tool');

  const paths = [];
  collectPaths(toolCall, paths);
  const inputContainers = [toolCall.input, toolCall.rawInput, toolCall.arguments]
    .filter((value) => isObject(value));
  for (const input of inputContainers) collectPaths(input, paths);

  if (inferredExecute) {
    if (mode !== 'write') return finish(false, 'read-only', kind);
    if (!allow) return finish(false, 'ambiguous-allow-options', kind);
    const executionPaths = [];
    for (const input of inputContainers) {
      for (const key of ['cwd', 'workdir', 'directory']) {
        if (typeof input[key] === 'string') executionPaths.push(input[key]);
      }
    }
    if (!executionPaths.length) return finish(false, 'terminal-directory-unknown', kind);
    if (new Set(executionPaths.map((value) => value.trim())).size > 1) {
      return finish(false, 'terminal-directory-ambiguous', kind);
    }
    for (const candidate of executionPaths) {
      const checked = normalizeCandidate(candidate, canonicalWorkspace);
      if (!checked.ok) return finish(false, checked.reason, kind);
    }
    return finish(true, 'workspace-terminal', kind);
  }

  if (!paths.length) return finish(false, 'path-unknown', kind);
  if (!allow) return finish(false, 'ambiguous-allow-options', kind);
  let usedReadRoot = false;
  for (const candidate of paths) {
    const checked = normalizeCandidate(candidate, canonicalWorkspace, { allowForeignDrive: inferredRead });
    if (checked.ok) continue;
    if (!inferredRead || !checked.canonical || !allowedReadRoots.some((root) => insideWorkspace(root, checked.canonical))) {
      return finish(false, checked.reason, kind);
    }
    usedReadRoot = true;
  }
  if (inferredEdit && mode !== 'write') return finish(false, 'read-only', kind);
  return finish(true, inferredEdit ? 'workspace-edit' : usedReadRoot ? 'read-root' : 'workspace-read', kind);
}
