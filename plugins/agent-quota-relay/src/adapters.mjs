import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  findDeep,
  findLast,
  firstFinite,
  parseJsonLoose,
  runProcess,
  sumFinite,
  truncate,
} from './util.mjs';
import { DEFAULT_CONFIG, agentIds, opencodeTransport, resolveAdapterBin } from './config.mjs';
import { runAcp } from './acp-client.mjs';
import { parseBridgeResult } from './cli-result.mjs';
import { parseResetAt } from './state.mjs';
import { addDirArgsForAdapter, denialsFromText, mergeDenials, normalizeDenials } from './access.mjs';
import { createQoderProgress } from './qoder-progress.mjs';

export const SMOKE_PROMPT = 'Reply with exactly OK and nothing else. Do not run commands, do not use tools, do not modify any files.';

const AUTH_RE = /(not logged in|not authenticated|authentication required|unauthori[sz]ed|incorrect api key|invalid api key|invalid token|401|请登录|未登录|登录已过期|oauth[^\n]*(?:expired|failed)|re-?authenticate)/i;
const QUOTA_RE = /(quota|usage limit|rate limit|429|402|额度|频率限制|余额不足|无可用资源包|exceeded your|monthly quota|weekly rate limit|payment required|limits? reached)/i;
const ENV_RE = /(ENOENT|EACCES|EPERM|EADDRINUSE|spawn [^\n]* ENOENT|not recognized as an internal|无法识别|command not found)/i;

/**
 * Timeout output is usually a huge JSONL stream; a truncated full dump hides
 * the useful bit. Keep the last few short lines instead.
 */
function meaningfulTail(text, lines = 5, maxChars = 900) {
  const tail = String(text || '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(-lines)
    .map((line) => (line.length > 220 ? `${line.slice(0, 220)}…` : line))
    .join('\n');
  return tail.length > maxChars ? tail.slice(-maxChars) : tail;
}

export function classifyError({ text = '', stderr = '', stdout = '', code = null, timedOut = false, spawnError = false } = {}) {
  const haystack = `${text}\n${stderr}\n${stdout.slice(-8000)}`.trim();
  const message = truncate(haystack || 'no output', 2500);
  if (timedOut) {
    const tail = meaningfulTail(haystack);
    return {
      kind: 'timeout',
      message: tail
        ? `Process exceeded its timeout; last output:\n${tail}`
        : 'Process exceeded its timeout and produced no output.',
    };
  }
  if (spawnError || ENV_RE.test(haystack)) return { kind: 'env', message };
  if (QUOTA_RE.test(haystack)) return { kind: 'quota', message, resetAt: parseResetAt(haystack) };
  if (AUTH_RE.test(haystack)) return { kind: 'auth', message };
  if (code !== 0 && code != null) return { kind: 'task', message, exitCode: code };
  return { kind: 'task', message };
}

function resultBase({ id, model, mode, code, timedOut, durationMs, sessionId, text, cost, usage, error, meta }) {
  return {
    adapter: id,
    model,
    mode,
    ok: !error,
    code,
    timedOut: !!timedOut,
    durationMs,
    sessionId: sessionId || null,
    text: text || '',
    cost: cost || {},
    usage: usage || {},
    error: error || null,
    meta: meta || {},
  };
}

/** Permission denials stay structured so the runner can fail closed on them. */
function withDenials(result, text = '') {
  const merged = mergeDenials(result.meta?.permissionDenials, denialsFromText(text));
  if (merged.count > 0 || result.meta?.permissionDenials !== undefined) {
    result.meta = { ...result.meta, permissionDenials: merged };
  }
  return result;
}

function parseQoderStream(stdout) {
  return stdout.split(/\r?\n/).flatMap((line) => {
    try { return [JSON.parse(line)]; } catch { return []; }
  });
}

function qoderStreamError(events) {
  const event = findLast(events, (item) => item?.type === 'error');
  const message = event?.error?.message ?? event?.message ?? event?.error;
  return typeof message === 'string' ? truncate(message, 1600) : '';
}

function parseQoder({ id, model, mode, code, timedOut, durationMs, stdout, stderr, qoderStream, qoderEvents }) {
  const objects = qoderStream ? qoderEvents ?? parseQoderStream(stdout) : parseJsonLoose(stdout);
  const r = findLast(objects, (o) => o?.type === 'result')
    || (!qoderStream && findLast(objects, (o) => o.result !== undefined));
  const diagnostics = qoderStream ? qoderStreamError(objects) : '';
  const transportError = qoderStream && (timedOut
    ? { kind: 'timeout', message: 'Qoder exceeded its execution deadline. Inspect the attempt logs and workspace evidence.' }
    : stdout.startsWith('[output truncated]\n')
      ? { kind: 'task', message: 'Qoder stream exceeded the output limit; the full permission evidence is unavailable.' }
      : null);
  if (!r) {
    return resultBase({
      id, model, mode, code, timedOut, durationMs,
      error: transportError || classifyError({
        code, timedOut, stderr, stdout: qoderStream ? '' : stdout,
        text: qoderStream ? diagnostics : stdout.slice(-4000),
      }),
      meta: qoderStream ? { outputFormat: 'stream-json' } : {},
    });
  }
  const text = typeof r.result === 'string' ? r.result : '';
  const subtype = r.subtype || null;
  // A result emitted just before a kill must not count as success.
  const ok = !transportError && !timedOut && code === 0 && r.is_error !== true && (subtype == null || subtype === 'success')
    && (!qoderStream || (subtype === 'success' && r.is_error === false && Array.isArray(r.permission_denials)));
  const credits = firstFinite(
    r.total_credits,
    r.total_cost_usd === 0 ? null : null,
    sumFinite(Object.values(r.modelUsage || {}).map((m) => m?.credits)),
  );
  const usage = {
    inputTokens: firstFinite(r.usage?.input_tokens, r.usage?.inputTokens),
    outputTokens: firstFinite(r.usage?.output_tokens, r.usage?.outputTokens),
    cacheReadTokens: firstFinite(r.usage?.cache_read_input_tokens),
    cacheWriteTokens: firstFinite(r.usage?.cache_creation_input_tokens),
    contextUsageRatio: firstFinite(r.usage?.context_usage_ratio),
  };
  const error = ok ? null : transportError || classifyError({
    code, timedOut, stdout: qoderStream ? '' : stdout, stderr, text: `${subtype || ''}\n${text}\n${diagnostics}`,
  });
  return resultBase({
    id, model, mode, code, timedOut, durationMs,
    sessionId: r.session_id || r.sessionId,
    text,
    cost: { credits, usd: firstFinite(r.total_cost_usd), unit: 'credits' },
    usage,
    error,
    meta: {
      subtype,
      stopReason: r.stop_reason || null,
      permissionDenials: Array.isArray(r.permission_denials) ? r.permission_denials : [],
      fastModeState: r.fast_mode_state || null,
      ...(qoderStream ? { outputFormat: 'stream-json' } : {}),
    },
  });
}

function parseOpencode({ id, model, mode, code, timedOut, durationMs, stdout, stderr }) {
  const objects = parseJsonLoose(stdout);
  const errorEvent = findLast(objects, (o) => o.type === 'error' && (o.error || o.message));
  const texts = [];
  const usage = {
    inputTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
  };
  let sessionId = null;
  let usd = null;
  let steps = 0;
  let finishReason = null;
  for (const o of objects) {
    if (!o || typeof o !== 'object') continue;
    if (typeof o.sessionID === 'string' && o.sessionID) sessionId = o.sessionID;
    if (o.type === 'text' && typeof o.part?.text === 'string') texts.push(o.part.text);
    if (o.type === 'step_finish') {
      steps += 1;
      finishReason = o.part?.reason || finishReason;
      const stepCost = Number(o.part?.cost);
      if (Number.isFinite(stepCost)) usd = (usd || 0) + stepCost;
      const t = o.part?.tokens || {};
      usage.inputTokens += Number(t.input) || 0;
      usage.outputTokens += Number(t.output) || 0;
      usage.reasoningTokens += Number(t.reasoning) || 0;
      usage.cacheReadTokens += Number(t.cache?.read) || 0;
      usage.cacheWriteTokens += Number(t.cache?.write) || 0;
    }
  }
  const text = texts.join('\n').trim();
  const ok = !timedOut && code === 0 && !errorEvent;
  const errorText = errorEvent
    ? `${errorEvent.error?.type || errorEvent.type}: ${errorEvent.error?.message || errorEvent.message || ''}`
    : (text || stdout.slice(-4000));
  const error = ok ? null : classifyError({ code, timedOut, stdout, stderr, text: errorText });
  return resultBase({
    id, model, mode, code, timedOut, durationMs,
    sessionId,
    text,
    cost: { usd: usd ?? null, unit: 'usd' },
    usage,
    error,
    meta: { steps, finishReason },
  });
}

function parseCodeBuddy({ id, model, mode, code, timedOut, durationMs, stdout, stderr }) {
  const objects = parseJsonLoose(stdout);
  const r = findLast(objects, (o) => o.type === 'result');
  const explicitError = findLast(objects, (o) => o.type === 'error' && (o.message || o.error));
  if (!r) {
    const text = explicitError ? String(explicitError.message || explicitError.error || '') : stdout.slice(-4000);
    return resultBase({
      id, model, mode, code, timedOut, durationMs,
      error: classifyError({ code, timedOut, stdout, stderr, text }),
    });
  }
  const text = typeof r.result === 'string' ? r.result : '';
  const ok = !timedOut && code === 0 && r.is_error !== true && (r.subtype == null || r.subtype === 'success');
  const credit = firstFinite(findDeep(r, 'credit'), findDeep(r, 'credits'));
  const usage = r.usage || {};
  const error = ok ? null : classifyError({
    code, timedOut, stdout, stderr, text: `${r.subtype || ''}\n${text}`,
  });
  return resultBase({
    id, model, mode, code, timedOut, durationMs,
    sessionId: r.session_id || r.sessionId,
    text,
    cost: { credits: credit, usd: firstFinite(r.total_cost_usd), unit: 'credits' },
    usage: {
      inputTokens: firstFinite(usage.input_tokens, usage.inputTokens),
      outputTokens: firstFinite(usage.output_tokens, usage.outputTokens),
      cacheReadTokens: firstFinite(usage.cache_read_input_tokens, usage.cacheReadInputTokens),
      cacheWriteTokens: firstFinite(usage.cache_creation_input_tokens, usage.cacheCreationInputTokens),
    },
    error,
    meta: {
      subtype: r.subtype || null,
      numTurns: firstFinite(r.num_turns),
      permissionDenials: Array.isArray(r.permission_denials) ? r.permission_denials : [],
    },
  });
}

function readUsageFile(file) {
  if (!file) return null;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function parseCopilot({ id, model, mode, code, timedOut, durationMs, stdout, stderr, usageFile }) {
  const objects = parseJsonLoose(stdout);
  const result = findLast(objects, (o) => o.type === 'result');
  const sessionError = findLast(objects, (o) => o.type === 'session.error');
  const messages = objects
    .filter((o) => o.type === 'assistant.message')
    .map((o) => o?.data?.content)
    .filter((v) => typeof v === 'string' && v.trim());
  const text = messages.at(-1) || '';
  const usage = readUsageFile(usageFile);
  const exitCode = result?.exitCode ?? code;
  // A result record emitted just before a kill must not count as success; every
  // other parser in this file also gates on `timedOut`.
  const ok = !timedOut && !sessionError && exitCode === 0;
  let error = null;
  if (!ok) {
    const data = sessionError?.data || {};
    const base = classifyError({
      code: exitCode,
      timedOut,
      stdout: stdout.slice(-6000),
      stderr,
      text: [data.message, data.errorType, text].filter(Boolean).join('\n'),
    });
    const status = Number(data.statusCode);
    if (timedOut) error = base;
    else if (status === 401 || status === 403) error = { ...base, kind: 'auth' };
    else if (data.errorType === 'quota' || status === 402 || status === 429) {
      error = { ...base, kind: 'quota', resetAt: base.resetAt || parseResetAt(data.message) };
    } else error = base;
  }
  const credits = usage?.totalNanoAiu != null ? Number(usage.totalNanoAiu) / 1e9 : null;
  return resultBase({
    id, model, mode, code: exitCode, timedOut, durationMs,
    sessionId: result?.sessionId,
    text,
    cost: {
      credits: Number.isFinite(credits) ? credits : null,
      premiumRequests: firstFinite(usage?.totalPremiumRequestCost, result?.usage?.premiumRequests),
      usd: null,
      unit: 'credits',
    },
    usage: {
      inputTokens: firstFinite(usage?.lastCallInputTokens),
      outputTokens: firstFinite(usage?.lastCallOutputTokens),
      premiumRequests: firstFinite(usage?.totalPremiumRequestCost, result?.usage?.premiumRequests),
    },
    error,
    meta: {
      model: usage?.currentModel || null,
      filesModified: usage?.codeChanges?.filesModifiedCount ?? null,
      sessionErrorType: sessionError?.data?.errorType || null,
    },
  });
}

function parseTrae({ id, model, mode, code, timedOut, durationMs, stdout, stderr }) {
  const objects = parseJsonLoose(stdout);
  const started = findLast(objects, (o) => o.type === 'thread.started');
  const completed = findLast(objects, (o) => o.type === 'turn.completed');
  const failed = findLast(objects, (o) => o.type === 'turn.failed');
  const messages = objects
    .filter((o) => (o.type === 'item.completed' || o.type === 'item.updated') && o.item?.type === 'agent_message')
    .map((o) => o.item.text)
    .filter((v) => typeof v === 'string' && v.trim());
  const text = messages.at(-1) || '';
  const errorEvent = failed?.error || (objects.find((o) => o.type === 'error' && o.message) || null)?.message;
  const ok = !timedOut && code === 0 && !!completed && !failed;
  const error = ok ? null : classifyError({
    code, timedOut, stdout, stderr,
    text: typeof errorEvent === 'string' ? errorEvent : JSON.stringify(errorEvent || ''),
  });
  const usage = completed?.usage || {};
  return resultBase({
    id, model, mode, code, timedOut, durationMs,
    sessionId: started?.thread_id,
    text,
    cost: { unit: 'tokens' },
    usage: {
      inputTokens: firstFinite(usage.input_tokens),
      outputTokens: firstFinite(usage.output_tokens),
      cachedInputTokens: firstFinite(usage.cached_input_tokens),
      reasoningOutputTokens: firstFinite(usage.reasoning_output_tokens),
    },
    error,
    meta: {},
  });
}

function denyArgs(prefix, values) {
  const out = [];
  for (const value of values) out.push(prefix, value);
  return out;
}

/**
 * Copilot has no headless quota command, but it records every session under
 * ~/.copilot/session-state/<id>/events.jsonl. A recent session.error with
 * errorType=quota that is newer than the newest real assistant reply means the
 * plan is still exhausted, so we can skip a 60-90s doomed call. Log evidence
 * with no reset timestamp is only trusted for a day; a future reset timestamp
 * stays authoritative until it passes.
 */
const COPILOT_QUOTA_LOG_TTL_MS = 24 * 60 * 60 * 1000;

export function readCopilotLogQuotaHint() {
  const root = path.join(os.homedir(), '.copilot', 'session-state');
  let names = [];
  try {
    names = fs.readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.'))
      .map((entry) => entry.name);
  } catch {
    return null;
  }
  const candidates = [];
  for (const name of names) {
    const file = path.join(root, name, 'events.jsonl');
    try {
      candidates.push({ file, mtime: fs.statSync(file).mtimeMs });
    } catch {
      // session without an event log
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  let latestQuota = null;
  let latestSuccess = null;
  for (const candidate of candidates.slice(0, 8)) {
    let text = '';
    try {
      const size = fs.statSync(candidate.file).size;
      const start = Math.max(0, size - 300_000);
      const length = size - start;
      const buffer = Buffer.alloc(length);
      const fd = fs.openSync(candidate.file, 'r');
      fs.readSync(fd, buffer, 0, length, start);
      fs.closeSync(fd);
      text = buffer.toString('utf8');
    } catch {
      continue;
    }
    for (const line of text.split(/\r?\n/)) {
      if (!line.startsWith('{')) continue;
      let event;
      try { event = JSON.parse(line); } catch { continue; }
      const at = event.timestamp ? Date.parse(event.timestamp) : candidate.mtime;
      if (!Number.isFinite(at)) continue;
      if (event.type === 'session.error' && event.data?.errorType === 'quota') {
        if (!latestQuota || at > latestQuota.at) {
          latestQuota = { at, message: event.data.message || 'quota exceeded' };
        }
      } else if (event.type === 'assistant.message') {
        const hasReply = typeof event.data?.content === 'string' && event.data.content.trim();
        const hasTools = Array.isArray(event.data?.toolRequests) && event.data.toolRequests.length > 0;
        if ((hasReply || hasTools) && (!latestSuccess || at > latestSuccess.at)) latestSuccess = { at };
      }
    }
  }
  if (!latestQuota) return null;
  if (latestSuccess && latestSuccess.at > latestQuota.at) return null;
  const message = String(latestQuota.message || 'quota exceeded');
  const resetAt = parseResetAt(message);
  const resetMs = resetAt ? Date.parse(resetAt) : NaN;
  const fresh = Date.now() - latestQuota.at < COPILOT_QUOTA_LOG_TTL_MS;
  if (!fresh && !(Number.isFinite(resetMs) && resetMs > Date.now())) return null;
  return {
    status: 'exhausted',
    observedAt: new Date(latestQuota.at).toISOString(),
    resetAt,
    message,
    source: 'local copilot session log',
  };
}

/** Reads `<qodercli> status` for version, account and login state. */
async function probeQoderStatus(resolved, config, { loginCommand }) {
  const timeoutMs = (config.probe?.authTimeoutSec || 25) * 1000;
  const status = await runProcess({
    command: resolved.command,
    args: [...resolved.prefixArgs, 'status'],
    timeoutMs,
  });
  const text = `${status.stdout}\n${status.stderr}`.trim();
  const version = text.match(/Version:\s*([^\r\n]+)/i)?.[1]?.trim() || null;
  const account = text.match(/Username:\s*([^\r\n]+)/i)?.[1]?.trim() || null;
  const userType = text.match(/User Type:\s*([^\r\n]+)/i)?.[1]?.trim() || null;
  const loginMethod = text.match(/Login Method:\s*([^\r\n]+)/i)?.[1]?.trim() || null;
  const missing = status.code !== 0 || /not logged in|未登录/i.test(text) || !account;
  return {
    version,
    account,
    plan: userType,
    auth: missing ? 'missing' : 'ok',
    notes: [loginMethod ? `login: ${loginMethod}` : null, userType ? `plan: ${userType}` : null].filter(Boolean),
    warnings: missing ? [`Run \`${loginCommand}\` and complete the device authorization.`] : [],
    rawStatus: truncate(text, 1200),
  };
}

export const ADAPTERS = {
  // OpenCode CLI driven through its `executor` agent. This is the same local
  // opencode install the user runs interactively; the agent owns the model,
  // permissions and subagent policy.
  opencode: {
    id: 'opencode',
    label: 'OpenCode CLI (executor agent)',
    stdin: false,
    buildArgs({ mode, model, prompt }) {
      const args = ['run', '--agent', 'executor', '--format', 'json', '--archived'];
      // --auto approves everything not explicitly denied, so only write mode
      // asks for it. The prompt is positional and comes last.
      if (mode !== 'read') args.push('--auto');
      if (model) args.push('--model', model);
      args.push(prompt);
      return args;
    },
    parse: parseOpencode,
    smokeModel: 'opencodego/glm-5.3#high',
    async probeStatic(resolved, config) {
      const timeoutMs = (config.probe?.versionTimeoutSec || 20) * 1000;
      const versionRun = await runProcess({
        command: resolved.command,
        args: [...resolved.prefixArgs, '--version'],
        timeoutMs,
      });
      const versionText = `${versionRun.stdout}\n${versionRun.stderr}`.trim();
      if (opencodeTransport(config) !== 'acp') {
        return {
          version: versionText.match(/\d+\.\d+\.\d+/)?.[0] || null,
          auth: 'unknown',
          notes: [
            'auth comes from the local opencode config; verified on the first live call',
            'each run initializes .opencode/memory/{project.md,.gitignore} in the target workspace (self-gitignored)',
          ],
          warnings: [],
          rawStatus: truncate(versionText, 300),
        };
      }
      const acpRun = await runProcess({
        command: resolved.command,
        args: [...resolved.prefixArgs, 'acp', '--help'],
        timeoutMs,
      });
      const acpText = `${acpRun.stdout}\n${acpRun.stderr}`.trim();
      const supported = versionRun.code === 0 && acpRun.code === 0;
      return {
        version: versionText.match(/\d+\.\d+\.\d+/)?.[0] || null,
        supported,
        auth: 'unknown',
        notes: [
          'ACP v1 over newline-delimited JSON-RPC on stdio',
          'auth comes from the local opencode config; verified on the first live call',
        ],
        warnings: supported ? [] : ['OpenCode ACP is unavailable; check `opencode --version` and `opencode acp --help`.'],
        rawStatus: truncate(`${versionText}\n${acpText}`, 600),
      };
    },
  },

  // Qoder CN (qoder.cn).
  qoder: {
    id: 'qoder',
    label: 'Qoder CN CLI',
    stdin: true,
    workspace: { addDir: 'repeat', grants: 'session' },
    buildArgs({ mode, model, cwd, qoderStream }) {
      const args = ['-p', '--permission-mode', mode === 'read' ? 'default' : 'auto', '-o', qoderStream ? 'stream-json' : 'json', '-w', cwd];
      if (model) args.push('-m', model);
      return args;
    },
    parse: parseQoder,
    smokeModel: 'Fast',
    probeStatic(resolved, config) {
      return probeQoderStatus(resolved, config, { loginCommand: 'qoderclicn login' });
    },
  },

  codebuddy: {
    id: 'codebuddy',
    label: 'CodeBuddy CLI (WorkBuddy kernel)',
    stdin: true,
    workspace: { addDir: 'variadic', grants: 'session' },
    buildArgs({ mode, model }) {
      const args = ['-p', '--output-format', 'json'];
      if (mode !== 'read') args.push('-y');
      if (model) args.push('--model', model);
      return args;
    },
    parse: parseCodeBuddy,
    smokeModel: 'glm-5.3-flash',
    async probeStatic(resolved, config) {
      const timeoutMs = (config.probe?.versionTimeoutSec || 20) * 1000;
      const versionRun = await runProcess({
        command: resolved.command,
        args: [...resolved.prefixArgs, '--version'],
        timeoutMs,
      });
      const version = `${versionRun.stdout}\n${versionRun.stderr}`.match(/\d+\.\d+\.\d+(?:[-+][^\s]+)?/)?.[0] || null;
      const hasState = fs.existsSync(path.join(os.homedir(), '.codebuddy'));
      return {
        version,
        auth: 'unknown',
        notes: [
          hasState ? 'local state found; auth is verified on first live call' : 'no ~/.codebuddy state found',
        ],
        warnings: [],
      };
    },
  },

  copilot: {
    id: 'copilot',
    label: 'GitHub Copilot CLI',
    stdin: false,
    workspace: { addDir: 'repeat', grants: 'session' },
    buildArgs({ mode, model, prompt, usageFile, config }) {
      const args = [];
      // Variadic permission flags must come before -p, and each flag keeps its
      // own value so a following option can never be swallowed as a tool name.
      if (mode === 'read') {
        args.push(
          ...denyArgs('--allow-tool', ['view', 'glob', 'rg', 'shell(git diff:*)', 'shell(git status:*)', 'shell(git log:*)']),
        );
      } else {
        args.push('--allow-all-tools');
      }
      args.push(
        ...denyArgs('--deny-tool', [
          'shell(git push)',
          'shell(git push:*)',
          'shell(git push --force:*)',
          'shell(git remote add:*)',
          'shell(gh repo sync:*)',
        ]),
      );
      const maxCredits = Number(config.adapters?.copilot?.maxAiCredits);
      if (mode !== 'read' && Number.isFinite(maxCredits) && maxCredits > 0) {
        args.push('--max-ai-credits', String(Math.max(30, Math.round(maxCredits))));
      }
      args.push('--output-format', 'json');
      if (usageFile) args.push('--usage-output-file', usageFile);
      if (model) args.push('--model', model);
      args.push('-p', prompt);
      return args;
    },
    parse: parseCopilot,
    smokeModel: 'auto',
    async probeStatic(resolved, config) {
      const timeoutMs = (config.probe?.versionTimeoutSec || 20) * 1000;
      const versionRun = await runProcess({
        command: resolved.command,
        args: [...resolved.prefixArgs, '--version'],
        timeoutMs,
      });
      const version = `${versionRun.stdout}\n${versionRun.stderr}`.match(/\d+\.\d+\.\d+/)?.[0] || null;
      // cleanChildEnv strips credential-shaped variables (including these three)
      // from the CLI child, and this adapter does not re-inject them. Seeing a
      // token in the bridge's own environment therefore says nothing about the
      // child's auth state, so report 'unknown' instead of a false 'ok'.
      const tokenEnv = ['COPILOT_GITHUB_TOKEN', 'GH_TOKEN', 'GITHUB_TOKEN'].filter((k) => !!process.env[k]);
      const providers = path.join(os.homedir(), '.copilot', 'providers.json');
      const warnings = [];
      if (fs.existsSync(providers)) {
        warnings.push('~/.copilot/providers.json exists: GitHub-hosted models are disabled in this CLI (BYOK takes over).');
      }
      if (tokenEnv.length > 0) {
        warnings.push(`${tokenEnv.join('/')} is set for the bridge but is not passed to the agent; use the CLI's own login.`);
      }
      const quotaHint = readCopilotLogQuotaHint();
      if (quotaHint) {
        warnings.push(`Last Copilot session failed with a quota error at ${quotaHint.observedAt}; it will be skipped until quota returns.`);
      }
      return {
        version,
        auth: 'unknown',
        quota: quotaHint,
        notes: [
          'OAuth login state is verified on first live call',
          quotaHint
            ? `quota signal from ${quotaHint.source}`
            : 'no recent local quota error; remaining quota is only visible in the provider response',
        ],
        warnings,
      };
    },
  },

  trae: {
    id: 'trae',
    label: 'TRAE CLI',
    stdin: true,
    // TRAE documents --add-dir as writable, so it must never receive read roots.
    workspace: { addDir: 'none', grants: 'write' },
    buildArgs({ mode, model, cwd }) {
      const args = ['exec', '-C', cwd, '--skip-git-repo-check'];
      // TRAE rejects `--permission-mode default`; in read mode omit the flag
      // entirely and rely on the sandbox (`-s read-only`).
      if (mode === 'read') args.push('-s', 'read-only');
      else args.push('--permission-mode', 'auto');
      if (model) args.push('-m', model);
      args.push('--json', '-');
      return args;
    },
    parse: parseTrae,
    smokeModel: 'glm-5.3-flash',
    async probeStatic(resolved, config) {
      const timeoutMs = (config.probe?.authTimeoutSec || 25) * 1000;
      const [versionRun, loginRun] = await Promise.all([
        runProcess({ command: resolved.command, args: [...resolved.prefixArgs, '--version'], timeoutMs }),
        runProcess({ command: resolved.command, args: [...resolved.prefixArgs, 'login', 'status'], timeoutMs }),
      ]);
      const versionText = `${versionRun.stdout}\n${versionRun.stderr}`;
      const version = versionText.match(/\d+\.\d+\.\d+/)?.[0] || null;
      const loginText = `${loginRun.stdout}\n${loginRun.stderr}`.trim();
      const loggedIn = loginRun.code === 0 && /logged in|已登录/i.test(loginText) && !/not logged in|未登录/i.test(loginText);
      return {
        version,
        auth: loggedIn ? 'ok' : 'missing',
        account: loginText.match(/using\s+([^\r\n]+)/i)?.[1]?.trim() || null,
        notes: [truncate(loginText, 300)].filter(Boolean),
        warnings: loggedIn ? [] : ['Run `traecli login` (personal_user_login) and complete the browser flow.'],
        rawStatus: truncate(loginText, 1200),
      };
    },
  },
};

function renderCliArgs(template, context) {
  const values = {
    model: context.model || '',
    prompt: context.prompt || '',
    cwd: context.cwd || '',
    usageFile: context.usageFile || '',
    mode: context.mode || 'write',
    dir: context.dir || '',
  };
  return template.map((arg) => arg.replace(/\{\{(model|prompt|cwd|usageFile|mode|dir)\}\}/g, (_, key) => values[key]));
}

function genericAdapter(id, cfg) {
  return {
    id,
    label: cfg.label || id,
    transport: cfg.transport,
    stdin: cfg.stdin === 'prompt',
    smokeModel: cfg.models?.smoke?.[0] || null,
    capabilities: cfg.capabilities || { read: true, write: true },
    permissions: cfg.permissions || 'agent-managed',
    source: cfg.source || 'registry',
    workspace: cfg.cli?.addDirArgs?.length
      ? { addDir: 'repeat', grants: 'session', addDirArgs: (dir) => renderCliArgs(cfg.cli.addDirArgs, { dir }) }
      : undefined,
    buildArgs(context) {
      return renderCliArgs(cfg.cli?.args || [], context);
    },
    parse(input) {
      const parsed = parseBridgeResult(input);
      return resultBase({
        id,
        model: input.model,
        mode: input.mode,
        code: input.code,
        timedOut: input.timedOut,
        durationMs: input.durationMs,
        sessionId: parsed.sessionId,
        text: parsed.text,
        cost: parsed.cost,
        usage: parsed.usage,
        error: parsed.error,
        meta: parsed.meta,
      });
    },
    async probeStatic(resolved, config) {
      const timeoutMs = Number(config.probe?.versionTimeoutSec || 20) * 1000;
      const versionRun = await runProcess({
        command: resolved.command,
        args: [...resolved.prefixArgs, '--version'],
        timeoutMs,
      });
      const versionText = `${versionRun.stdout}\n${versionRun.stderr}`.trim();
      if (cfg.transport !== 'acp') {
        return {
          version: versionText.match(/\d+\.\d+\.\d+(?:[-+][^\s]+)?/)?.[0] || null,
          supported: true,
          auth: 'unknown',
          notes: ['custom CLI agent; authentication is managed by the agent'],
          warnings: versionRun.code === 0 ? [] : ['The agent did not accept --version; static version is unknown.'],
          rawStatus: truncate(versionText, 600),
        };
      }
      const helpRun = await runProcess({
        command: resolved.command,
        args: [...resolved.prefixArgs, '--help'],
        timeoutMs,
      });
      const helpText = `${helpRun.stdout}\n${helpRun.stderr}`.trim();
      const supported = helpRun.code === 0;
      return {
        version: versionText.match(/\d+\.\d+\.\d+(?:[-+][^\s]+)?/)?.[0] || null,
        supported,
        auth: 'unknown',
        notes: ['custom ACP v1 agent; authentication is managed by the agent'],
        warnings: supported ? [] : ['The configured ACP command did not accept --help.'],
        rawStatus: truncate(`${versionText}\n${helpText}`, 600),
      };
    },
  };
}

export function getAgentAdapter(id, config) {
  if (Object.prototype.hasOwnProperty.call(ADAPTERS, id)) return ADAPTERS[id];
  const cfg = config?.adapters && Object.prototype.hasOwnProperty.call(config.adapters, id) ? config.adapters[id] : null;
  return cfg ? genericAdapter(id, cfg) : null;
}

export function adapterIds(config = DEFAULT_CONFIG) {
  return agentIds(config);
}

export function buildInvocation(id, { config, mode, model, cwd, prompt, usageFile, readRoots = [], version }) {
  const adapter = getAgentAdapter(id, config);
  const cfg = config.adapters?.[id];
  if (!adapter || !cfg) return { resolved: { available: false, reason: 'unknown agent' }, error: { kind: 'env', message: 'unknown agent' } };
  const resolved = resolveAdapterBin(id, config);
  if (!resolved.available) {
    return { resolved, error: { kind: 'env', message: resolved.reason } };
  }
  const transport = cfg.transport === 'acp' ? 'acp' : 'cli';
  const customCommand = Array.isArray(cfg.command) && cfg.command.length > 0;
  // Only enable the wire format for the Qoder version validated on both run modes.
  const qoderStream = id === 'qoder' && transport === 'cli' && version === '1.1.98';
  // Extra read roots are injected before the adapter's own positional prompt,
  // which is where CodeBuddy and Copilot require variadic permission flags.
  const addDirArgs = transport === 'cli' ? addDirArgsForAdapter(adapter, readRoots) : [];
  const args = transport === 'acp'
    ? (customCommand ? [...resolved.prefixArgs] : [...resolved.prefixArgs, 'acp'])
    : [
      ...resolved.prefixArgs,
      ...addDirArgs,
      ...adapter.buildArgs({ mode, model, cwd, prompt, usageFile, config, qoderStream }),
    ];
  return { adapter, resolved, args, transport, agentConfig: cfg, qoderStream };
}

export async function executeInvocation(invocation, {
  cwd, prompt, stdin, model, mode, usageFile, timeoutMs, maxOutputBytes,
  allowPermissions = true, readRoots = [], signal, onActivity, verify,
}) {
  if (invocation.transport === 'acp') {
    const { proc, outcome } = await runAcp({
      resolved: invocation.resolved,
      args: invocation.args,
      cwd,
      prompt,
      model,
      mode,
      timeoutMs,
      maxOutputBytes,
      allowPermissions,
      readRoots,
      signal,
      onActivity,
      acpOptions: invocation.agentConfig?.acp || {},
    });
    const rejected = Number(outcome.meta?.permissions?.rejected || 0);
    const denialItems = rejected > 0 ? Array.from({ length: rejected }, () => ({
      tool: 'acp', path: null, reason: 'ACP permission request was rejected', reasonType: 'permission-rejected',
    })) : [];
    return {
      proc,
      result: withDenials(resultBase({
        id: invocation.adapter.id,
        model,
        mode,
        code: proc.code,
        timedOut: proc.timedOut,
        durationMs: proc.durationMs,
        sessionId: outcome.sessionId,
        text: outcome.text,
        cost: outcome.cost,
        usage: outcome.usage,
        error: outcome.error,
        meta: { ...(outcome.meta || {}), permissionDenials: denialItems },
      })),
    };
  }

  const startedAt = Date.now();
  let lastAgentActivity;
  const onStdout = invocation.qoderStream ? createQoderProgress((activity) => {
    lastAgentActivity = activity;
    onActivity?.(activity);
  }, verify) : undefined;
  const proc = await runProcess({
    command: invocation.resolved.command,
    args: invocation.args,
    cwd,
    stdin,
    timeoutMs,
    maxOutputBytes,
    signal,
    onActivity: invocation.qoderStream ? undefined : onActivity,
    onStdout,
  });
  const qoderEvents = invocation.qoderStream ? parseQoderStream(proc.stdout) : undefined;
  const result = await parseInvocationOutput(invocation.adapter.id, {
    model,
    mode,
    code: proc.code,
    timedOut: proc.timedOut,
    durationMs: Date.now() - startedAt,
    stdout: proc.stdout,
    stderr: proc.stderr,
    spawnError: proc.spawnError,
    implementation: invocation.adapter,
    qoderStream: invocation.qoderStream,
    qoderEvents,
    usageFile,
  });
  if (qoderEvents) {
    // Keep the previous scope of the Qoder attempt log. The transcript may
    // contain file contents, prompts and shell commands from intermediate tools.
    const records = [];
    if (lastAgentActivity) {
      records.push({ type: 'relay_progress', lastAgentActivity });
      result.meta.lastAgentActivity = lastAgentActivity;
    }
    const error = qoderStreamError(qoderEvents);
    if (error) records.push({ type: 'error', message: error });
    const final = findLast(qoderEvents, (event) => event?.type === 'result');
    if (final) records.push(final);
    proc.stdout = records.map((event) => JSON.stringify(event)).join('\n');
  }
  return { proc, result };
}

export async function parseInvocationOutput(id, input) {
  const adapter = input.implementation || ADAPTERS[id];
  const outputText = `${input.stdout || ''}\n${input.stderr || ''}`;
  if (input.spawnError) {
    return withDenials(resultBase({
      id,
      model: input.model,
      mode: input.mode,
      code: input.code,
      timedOut: input.timedOut,
      durationMs: input.durationMs,
      error: classifyError({
        code: input.code,
        timedOut: input.timedOut,
        stdout: input.stdout,
        stderr: input.stderr,
        text: input.stderr,
        spawnError: true,
      }),
    }), outputText);
  }
  return withDenials(adapter.parse({ id, ...input }), outputText);
}

export function missingAdapterError(id) {
  const resolved = resolveAdapterBin(id, { adapters: {} });
  return { kind: 'env', message: resolved.reason || 'adapter not found' };
}
