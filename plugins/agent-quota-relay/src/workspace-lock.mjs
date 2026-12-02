import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

export class WorkspaceLockBusyError extends Error {
  constructor(message) {
    super(message);
    this.name = 'WorkspaceLockBusyError';
    this.code = 'WORKSPACE_BUSY';
  }
}

export class WorkspaceLockError extends Error {
  constructor(message, cause) {
    super(message);
    this.name = 'WorkspaceLockError';
    this.code = 'WORKSPACE_LOCK_ERROR';
    this.cause = cause;
  }
}

export function canonicalWorkspacePath(cwd) {
  const resolved = path.resolve(String(cwd));
  let real;
  try {
    real = fs.realpathSync.native(resolved);
  } catch (nativeError) {
    try {
      real = fs.realpathSync(resolved);
    } catch {
      throw new WorkspaceLockError(`Cannot resolve workspace path for locking: ${resolved}`, nativeError);
    }
  }
  // realpathSync.native may return an extended-length path on Windows.
  real = real.replace(/^\\\\\?\\/, '');
  // Windows paths are case-insensitive, so C:\Foo and c:\foo are one workspace.
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

export function workspaceLockKey(cwd) {
  return crypto.createHash('sha256').update(canonicalWorkspacePath(cwd)).digest('hex');
}

export function workspaceRecoveryPath(cwd) {
  return path.join(os.tmpdir(), `agent-bridge-write-${workspaceLockKey(cwd)}.recovery.json`);
}

function canonicalPathWithMissingTail(target) {
  const absolute = path.resolve(target);
  try {
    return canonicalWorkspacePath(absolute);
  } catch (error) {
    const parent = path.dirname(absolute);
    if (error.cause?.code !== 'ENOENT' || parent === absolute) throw error;
    const name = path.basename(absolute);
    return path.join(canonicalPathWithMissingTail(parent), process.platform === 'win32' ? name.toLowerCase() : name);
  }
}

export function workspaceStateConflict(cwd, stateDir) {
  const workspace = canonicalWorkspacePath(cwd);
  const state = canonicalPathWithMissingTail(stateDir);
  function within(parent, child) {
    const relative = path.relative(parent, child);
    return relative === '' || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`));
  }
  return within(workspace, state) || within(state, workspace)
    ? 'Task cwd and AGENT_BRIDGE_HOME must be separate directories. Use sibling folders so bridge logs and state stay outside the task workspace.'
    : null;
}

async function acquireWindowsNamedPipeLock(cwd, key) {
  const pipePath = `\\\\.\\pipe\\agent-bridge-write-${key}`;
  const server = net.createServer((socket) => {
    // Nobody should talk to the lock pipe; drop any client immediately.
    socket.on('error', () => {});
    socket.destroy();
  });
  // An error after acquisition must not crash the host process.
  server.on('error', () => {});
  try {
    await new Promise((resolve, reject) => {
      const onListening = () => {
        cleanup();
        resolve();
      };
      const onError = (error) => {
        cleanup();
        reject(error);
      };
      const cleanup = () => {
        server.removeListener('listening', onListening);
        server.removeListener('error', onError);
      };
      server.once('listening', onListening);
      server.once('error', onError);
      server.listen(pipePath);
    });
  } catch (error) {
    try { server.close(() => {}); } catch { /* not listening */ }
    if (error?.code === 'EADDRINUSE') {
      throw new WorkspaceLockBusyError(`another bridge run is writing to ${cwd} (lock pipe ${pipePath})`);
    }
    throw new WorkspaceLockError(`cannot listen on workspace lock pipe ${pipePath}: ${error?.message ?? error}`, error);
  }
  let released = false;
  return async function release() {
    if (released) return;
    released = true;
    await new Promise((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  };
}

function acquirePosixDirLock(cwd, key) {
  const dir = path.join(os.tmpdir(), `agent-bridge-write-${key}.lock`);
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if (error?.code === 'EEXIST') {
      throw new WorkspaceLockBusyError(`workspace write lock exists for ${cwd}: ${dir}`);
    }
    throw new WorkspaceLockError(`cannot create workspace lock ${dir}: ${error?.message ?? error}`, error);
  }
  let released = false;
  return function release() {
    if (released) return;
    fs.rmdirSync(dir);
    released = true;
  };
}

/**
 * Cross-host write lock keyed by the canonical workspace path, not by
 * AGENT_BRIDGE_HOME. On Windows an exclusive named-pipe listener is the lock:
 * the OS rejects a second listener with EADDRINUSE and frees the name when the
 * owning process dies. Any other listen error fails closed.
 */
export async function acquireWorkspaceWriteLock(cwd, { platform = process.platform } = {}) {
  const key = workspaceLockKey(cwd);
  return platform === 'win32' ? acquireWindowsNamedPipeLock(cwd, key) : acquirePosixDirLock(cwd, key);
}
