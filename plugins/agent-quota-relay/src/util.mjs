import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const nowIso = () => new Date().toISOString();
export const homeDir = () => os.homedir();

export function expandHome(value) {
  if (typeof value !== 'string') return value;
  if (value === '~') return homeDir();
  if (value.startsWith('~/') || value.startsWith('~\\')) return path.join(homeDir(), value.slice(2));
  return value;
}

export function ensureDirSync(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export async function ensureDir(dir) {
  await fsp.mkdir(dir, { recursive: true });
}

export function readJsonSync(file, fallback = null) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export async function readJson(file, fallback = null) {
  try {
    return JSON.parse(await fsp.readFile(file, 'utf8'));
  } catch {
    return fallback;
  }
}

export function writeJsonSync(file, value) {
  ensureDirSync(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), 'utf8');
  try {
    fs.renameSync(tmp, file);
  } catch {
    fs.rmSync(file, { force: true });
    fs.renameSync(tmp, file);
  }
}

export async function writeJson(file, value) {
  ensureDirSync(path.dirname(file));
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(value, null, 2), 'utf8');
  try {
    await fsp.rename(tmp, file);
  } catch {
    await fsp.rm(file, { force: true });
    await fsp.rename(tmp, file);
  }
}

export function appendJsonlSync(file, value) {
  ensureDirSync(path.dirname(file));
  fs.appendFileSync(file, `${JSON.stringify(value)}\n`, 'utf8');
}

export function newId(prefix = 'run') {
  const d = new Date();
  const pad = (n) => String(n).padStart(2, '0');
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}-${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  return `${prefix}-${stamp}-${crypto.randomBytes(3).toString('hex')}`;
}

export function truncate(text, max = 8000) {
  if (typeof text !== 'string') return '';
  if (text.length <= max) return text;
  const head = Math.floor(max * 0.35);
  const tail = max - head;
  return `${text.slice(0, head)}\n… [${text.length - max} chars omitted] …\n${text.slice(-tail)}`;
}

export function sha256(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

export function safeFilePart(value) {
  return String(value ?? 'x').replace(/[^a-zA-Z0-9._-]+/g, '_').slice(0, 80) || 'x';
}

export function formatDuration(ms) {
  if (!Number.isFinite(ms)) return 'n/a';
  if (ms < 1000) return `${Math.round(ms)}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const m = Math.floor(ms / 60_000);
  const s = Math.round((ms % 60_000) / 1000);
  return `${m}m${String(s).padStart(2, '0')}s`;
}

export function flattenJson(value, out = [], depth = 0) {
  if (depth > 4 || value == null) return out;
  if (Array.isArray(value)) {
    for (const item of value) flattenJson(item, out, depth + 1);
    return out;
  }
  if (typeof value === 'object') {
    out.push(value);
    // Only descend into common wrapper containers, not every nested object.
    for (const key of ['events', 'items', 'content', 'message']) {
      if (value[key] != null) flattenJson(value[key], out, depth + 1);
    }
  }
  return out;
}

function extractBalancedJson(text) {
  const values = [];
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (ch !== '{' && ch !== '[') continue;
    const start = i;
    let depth = 0;
    let inString = false;
    let escaped = false;
    let closed = false;
    for (; i < text.length; i += 1) {
      const c = text[i];
      if (inString) {
        if (escaped) escaped = false;
        else if (c === '\\') escaped = true;
        else if (c === '"') inString = false;
        continue;
      }
      if (c === '"') {
        inString = true;
      } else if (c === '{' || c === '[') {
        depth += 1;
      } else if (c === '}' || c === ']') {
        depth -= 1;
        if (depth === 0) {
          try {
            values.push(JSON.parse(text.slice(start, i + 1)));
            closed = true;
          } catch {
            // Not valid JSON; keep scanning after this candidate.
          }
          break;
        }
      }
    }
    if (!closed) i = start + 1;
  }
  return values;
}

/** Parse JSON, JSONL, a JSON array, or JSON objects embedded in noisy output. */
export function parseJsonLoose(text) {
  if (!text || typeof text !== 'string') return [];
  const trimmed = text.trim();
  if (!trimmed) return [];
  const out = [];
  const push = (value) => {
    for (const item of flattenJson(value)) out.push(item);
  };
  try {
    push(JSON.parse(trimmed));
    return out;
  } catch {
    // Fall through to line-oriented and embedded parsing.
  }
  for (const line of trimmed.split(/\r?\n/)) {
    const l = line.trim();
    if (!l || (l[0] !== '{' && l[0] !== '[')) continue;
    try {
      push(JSON.parse(l));
    } catch {
      // ignore non-JSON log lines
    }
  }
  if (out.length > 0) return out;
  for (const value of extractBalancedJson(trimmed)) push(value);
  return out;
}

export function findLast(objects, predicate) {
  for (let i = objects.length - 1; i >= 0; i -= 1) {
    if (predicate(objects[i])) return objects[i];
  }
  return null;
}

export function collectText(value, out = []) {
  if (value == null) return out;
  if (typeof value === 'string') {
    out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectText(item, out);
    return out;
  }
  if (typeof value === 'object') {
    for (const key of ['text', 'content', 'result', 'message']) {
      if (value[key] != null) collectText(value[key], out);
    }
  }
  return out;
}

export function firstFinite(...values) {
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) return v;
  }
  return null;
}

export function sumFinite(values) {
  let total = 0;
  let seen = false;
  for (const v of values) {
    if (typeof v === 'number' && Number.isFinite(v)) {
      total += v;
      seen = true;
    }
  }
  return seen ? total : null;
}

export function findDeep(value, key) {
  if (value == null || typeof value !== 'object') return undefined;
  if (Object.prototype.hasOwnProperty.call(value, key)) return value[key];
  for (const child of Object.values(value)) {
    if (child && typeof child === 'object') {
      const found = findDeep(child, key);
      if (found !== undefined) return found;
    }
  }
  return undefined;
}

/** Locate an executable in PATH, respecting PATHEXT on Windows. */
export function which(command) {
  if (!command) return null;
  if (path.isAbsolute(command) || command.includes('/') || command.includes('\\')) {
    return fs.existsSync(command) ? command : null;
  }
  const pathValue = process.env.PATH || process.env.Path || '';
  const dirs = pathValue.split(path.delimiter).filter(Boolean);
  const exts = process.platform === 'win32'
    ? (process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean)
    : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = path.join(dir, command + ext);
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    }
    const exact = path.join(dir, command);
    if (fs.existsSync(exact) && fs.statSync(exact).isFile()) return exact;
  }
  return null;
}

export function isPidAlive(pid) {
  if (!pid || !Number.isInteger(pid)) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code === 'EPERM';
  }
}

/**
 * Names that look like credentials. Delegated CLIs authenticate through their
 * own login state, so a bridge child has no reason to inherit the host's keys.
 */
const CREDENTIAL_ENV_RE = /(API[_-]?KEY|APIKEY|ACCESS[_-]?TOKEN|REFRESH[_-]?TOKEN|AUTH[_-]?TOKEN|SESSION[_-]?TOKEN|PRIVATE[_-]?KEY|CLIENT[_-]?SECRET|SECRET|PASSWORD|PASSWD|CREDENTIAL|BEARER)/i;
// Suffix matches catch names the long pattern would miss (MY_FAKE_TOKEN,
// DEPLOY_KEY) without eating TOKENIZERS_PARALLELISM or KEYBOARD_LAYOUT.
const CREDENTIAL_ENV_SUFFIX = /(^|_)(TOKEN|KEY|PWD)$/i;
const CREDENTIAL_ENV_EXACT = /^(GH_TOKEN|GITHUB_TOKEN|NPM_TOKEN|COPILOT_GITHUB_TOKEN|ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|GOOGLE_API_KEY|DEEPSEEK_API_KEY|ZHIPU_API_KEY|MOONSHOT_API_KEY|DASHSCOPE_API_KEY)$/i;
const CREDENTIAL_ENV_PREFIX = /^(AWS_|AZURE_|GCP_|GOOGLE_APPLICATION_)/i;

export function isCredentialEnvKey(key) {
  if (!key) return false;
  if (CREDENTIAL_ENV_EXACT.test(key)) return true;
  if (CREDENTIAL_ENV_RE.test(key)) return true;
  if (CREDENTIAL_ENV_SUFFIX.test(key)) return true;
  // Cloud credential bundles are only secrets when they carry a secret-ish
  // suffix; AWS_REGION and friends are harmless and sometimes required.
  if (CREDENTIAL_ENV_PREFIX.test(key) && /(KEY|SECRET|TOKEN|CREDENTIAL|PASSWORD)/i.test(key)) return true;
  return false;
}

/**
 * Build the environment for a delegated CLI. Credential-shaped variables from
 * the host are dropped; anything passed explicitly in `env` wins and is kept
 * verbatim, so an adapter that genuinely needs a key must declare it.
 */
export function cleanChildEnv(env = {}, base = process.env) {
  const out = {};
  for (const [key, value] of Object.entries(base || {})) {
    if (value === undefined) continue;
    if (isCredentialEnvKey(key)) continue;
    out[key] = value;
  }
  for (const [key, value] of Object.entries(env || {})) {
    if (value === undefined) continue;
    out[key] = value;
  }
  return out;
}

/**
 * Run a process without a shell so argument quoting is preserved exactly.
 * On Windows, .cmd/.bat wrappers are rejected: callers must resolve the real
 * executable or the underlying JS entrypoint.
 */
export function runProcess({
  command,
  args = [],
  cwd,
  env,
  stdin,
  timeoutMs = 900_000,
  maxOutputBytes = 8 * 1024 * 1024,
  windowsHide = true,
  windowsVerbatimArguments = false,
  signal,
  onActivity,
  onStdout,
} = {}) {
  return new Promise((resolve) => {
    const startedAt = Date.now();
    let child;
    try {
      child = spawn(command, args, {
        cwd,
        env: cleanChildEnv(env),
        shell: false,
        windowsVerbatimArguments,
        windowsHide,
        detached: !!signal && process.platform !== 'win32',
        stdio: ['pipe', 'pipe', 'pipe'],
      });
    } catch (error) {
      resolve({
        code: -1,
        signal: null,
        stdout: '',
        stderr: String(error?.message ?? error),
        timedOut: false,
        spawnError: true,
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    let stdout = '';
    let stderr = '';
    let outTruncated = false;
    let errTruncated = false;
    const keep = (current, chunk, isErr) => {
      const next = current + chunk;
      if (Buffer.byteLength(next) <= maxOutputBytes) return next;
      if (!isErr) outTruncated = true;
      else errTruncated = true;
      const limit = Math.floor(maxOutputBytes * 0.8);
      return next.slice(-limit);
    };

    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdout = keep(stdout, chunk, false);
      onActivity?.();
      onStdout?.(chunk);
    });
    child.stderr.on('data', (chunk) => { stderr = keep(stderr, chunk, true); });

    let settled = false;
    let timedOut = false;
    let forceTimer = null;
    let stopPending = false;
    let stopConfirmed;
    let exit;
    const finish = (code, exitSignal, spawnError = false) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener('abort', stop);
      if (forceTimer) clearTimeout(forceTimer);
      resolve({
        code,
        signal: exitSignal,
        stdout: outTruncated ? `[output truncated]\n${stdout}` : stdout,
        stderr: errTruncated ? `[output truncated]\n${stderr}` : stderr,
        timedOut,
        stopConfirmed,
        spawnError,
        durationMs: Date.now() - startedAt,
      });
    };

    async function stop() {
      if (settled || stopPending) return;
      if (!child.pid) { finish(-1, null, true); return; }
      stopPending = true;
      clearTimeout(timer);
      const treeStopped = await stopProcessTree(child.pid).catch(() => false);
      if (!exit) await waitForProcessClose(child, 2000);
      stopConfirmed = treeStopped && !!exit;
      if (!exit) {
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
        child.unref();
      }
      finish(exit?.code ?? -1, exit?.signal ?? null);
    }

    const timer = setTimeout(() => {
      timedOut = true;
      if (signal) { void stop(); return; }
      killTree(child.pid);
      forceTimer = setTimeout(() => finish(-1, 'SIGKILL'), 5000);
    }, Math.max(1000, timeoutMs));

    child.on('error', (error) => {
      stderr = keep(stderr, String(error?.message ?? error), true);
      finish(-1, null, true);
    });
    child.on('close', (code, exitSignal) => {
      exit = { code, signal: exitSignal };
      if (!stopPending) finish(code, exitSignal);
    });

    child.stdin.on('error', () => {});
    if (stdin == null) child.stdin.end();
    else child.stdin.end(stdin);
    signal?.addEventListener('abort', stop, { once: true });
    if (signal?.aborted) void stop();
  });
}

function waitForProcessClose(child, timeoutMs) {
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      child.off('close', finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    child.once('close', finish);
  });
}

/** The caller must put a controlled child in its own process group on POSIX. */
export async function stopProcessTree(pid) {
  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    // Bound the helper itself; runProcess would launch another tree kill
    // when the helper times out. Any helper failure remains unconfirmed.
    return new Promise((resolve) => {
      execFile(taskkill, ['/pid', String(pid), '/T', '/F'], {
        timeout: 15_000,
        windowsHide: true,
      }, (error) => resolve(!error));
    });
  }
  try { process.kill(-pid, 'SIGTERM'); } catch (error) { return error?.code === 'ESRCH'; }
  for (let attempt = 0; attempt < 20; attempt += 1) {
    if (attempt === 10) {
      try { process.kill(-pid, 'SIGKILL'); } catch (error) { return error?.code === 'ESRCH'; }
    }
    try { process.kill(-pid, 0); } catch (error) { return error?.code === 'ESRCH'; }
    await sleep(100);
  }
  return false;
}

export function killTree(pid, { force = false } = {}) {
  if (!pid) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
        detached: true,
      }).unref();
    } catch {
      try { process.kill(pid); } catch {}
    }
    return;
  }
  try { process.kill(pid, force ? 'SIGKILL' : 'SIGTERM'); } catch {}
}

export function tryAcquireFileLock(lockFile, { staleMs = 6 * 60 * 60 * 1000, label = 'lock' } = {}) {
  ensureDirSync(path.dirname(lockFile));
  try {
    const fd = fs.openSync(lockFile, 'wx');
    try {
      fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, at: nowIso(), label }), 'utf8');
    } finally {
      fs.closeSync(fd);
    }
    return () => {
      try { fs.rmSync(lockFile, { force: true }); } catch {}
    };
  } catch (error) {
    if (error?.code !== 'EEXIST') throw error;
  }
  const current = readJsonSync(lockFile, {}) || {};
  // The owner record can be empty briefly after exclusive creation.
  let age;
  try {
    age = Date.now() - fs.statSync(lockFile).mtimeMs;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  if ((!current.pid && age > 2_000) || (current.pid && (!isPidAlive(current.pid) || age > staleMs))) {
    try { fs.rmSync(lockFile, { force: true }); } catch {}
  }
  return null;
}

export async function acquireFileLock(lockFile, { timeoutMs = 30_000, staleMs, label = 'lock' } = {}) {
  const startedAt = Date.now();
  while (Date.now() - startedAt <= timeoutMs) {
    const release = tryAcquireFileLock(lockFile, { staleMs, label });
    if (release) return release;
    await sleep(400);
  }
  const holder = readJsonSync(lockFile, {});
  throw new Error(`${label} busy: held by pid ${holder.pid ?? 'unknown'} since ${holder.at ?? 'unknown'}`);
}

export function isGitRepo(cwd) {
  return fs.existsSync(path.join(cwd, '.git'));
}

export async function runCommandCapture(command, { cwd, timeoutMs = 300_000, env, signal, onActivity } = {}) {
  if (process.platform === 'win32') {
    return runProcess({
      command: process.env.ComSpec || 'cmd.exe',
      // cmd.exe strips the outer pair after /s /c. Do not let Node escape inner quotes.
      args: ['/d', '/s', '/c', '"' + command + '"'],
      windowsVerbatimArguments: true,
      cwd,
      env,
      timeoutMs,
      maxOutputBytes: 2 * 1024 * 1024,
      signal,
      onActivity,
    });
  }
  return runProcess({ command: '/bin/sh', args: ['-lc', command], cwd, env, timeoutMs, signal, onActivity });
}
