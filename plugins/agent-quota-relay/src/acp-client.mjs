import { spawn } from 'node:child_process';
import path from 'node:path';
import { cleanChildEnv, killTree, stopProcessTree } from './util.mjs';
import { decideAcpPermission } from './workspace-permission.mjs';

const DEFAULT_LINE_LIMIT = 1024 * 1024;
const SHUTDOWN_GRACE_MS = 1_000;
const EXIT_GRACE_MS = 2_000;

function finite(value) {
  const number = Number(value);
  return Number.isFinite(number) ? number : 0;
}

function normalizeUsage(usage) {
  if (!usage || typeof usage !== 'object') return {};
  return {
    inputTokens: finite(usage.inputTokens),
    outputTokens: finite(usage.outputTokens),
    reasoningTokens: finite(usage.thoughtTokens ?? usage.reasoningTokens),
    cacheReadTokens: finite(usage.cachedReadTokens ?? usage.cacheReadTokens),
    cacheWriteTokens: finite(usage.cachedWriteTokens ?? usage.cacheWriteTokens),
  };
}

function normalizeCost(cost) {
  if (!cost || typeof cost !== 'object' || !Number.isFinite(Number(cost.amount))) return { usd: null, unit: 'usd' };
  const amount = Number(cost.amount);
  const currency = typeof cost.currency === 'string' ? cost.currency.toUpperCase() : null;
  return { usd: currency === 'USD' ? amount : null, unit: 'usd', amount, currency };
}

function errorKind(error, fallback = 'task') {
  const text = `${error?.message || ''}\n${error?.data?.message || ''}\n${error?.data?.errorName || ''}`;
  if (/auth|unauthori[sz]ed|not logged in|login required|401|403/i.test(text)) return 'auth';
  if (/quota|rate.?limit|usage limit|429|402|payment required|credits? exhausted/i.test(text)) return 'quota';
  if (/timeout|timed out/i.test(text)) return 'timeout';
  return fallback;
}

function optionValues(option) {
  const values = Array.isArray(option?.values) ? option.values : option?.options;
  if (!Array.isArray(values)) return [];
  return values.map((item) => typeof item === 'string' ? item : item?.value).filter((item) => typeof item === 'string');
}

function selectModel(configOptions, model, modelOptionId = 'model', effortOptionId = null) {
  if (!model) return null;
  const options = Array.isArray(configOptions) ? configOptions : [];
  const option = options.find((item) => item?.id === modelOptionId || item?.configId === modelOptionId);
  if (!option) throw new Error(`ACP did not expose a ${modelOptionId} configuration option.`);
  const available = optionValues(option);
  const value = String(model).trim();
  const hash = value.lastIndexOf('#');
  if (hash > 0 && effortOptionId) {
    const base = value.slice(0, hash).trim();
    const effort = value.slice(hash + 1).trim();
    if (!base || !effort) throw new Error(`Invalid model identifier: ${model}`);
    return { model: base, effort };
  }
  if (available.includes(value)) return { model: value, effort: null };
  const slash = value.lastIndexOf('/');
  const base = slash > 0 ? value.slice(0, slash) : null;
  const variant = slash > 0 ? value.slice(slash + 1) : null;
  if (effortOptionId && base && variant && available.includes(base)) return { model: base, effort: variant };
  return { model: value, effort: null };
}

function selectMode(configOptions, optionId, value) {
  if (!optionId || !value) return null;
  const options = Array.isArray(configOptions) ? configOptions : [];
  const option = options.find((item) => item?.id === optionId || item?.configId === optionId);
  if (!option) throw new Error(`ACP did not expose a ${optionId} configuration option.`);
  return value;
}

async function setModelWithStartupRetry(request, sessionId, configId, value) {
  const delays = [0, 250, 750];
  let lastError;
  for (let attempt = 0; attempt < delays.length; attempt += 1) {
    if (delays[attempt]) await new Promise((resolve) => setTimeout(resolve, delays[attempt]));
    try {
      return await request('session/set_config_option', { sessionId, configId, value });
    } catch (error) {
      lastError = error;
      const message = `${error?.message || ''}\n${error?.data?.message || ''}`;
      if (error?.code !== -32602 || !/model not found/i.test(message)) throw error;
    }
  }
  throw lastError;
}

function appendText(target, update) {
  const content = update.content;
  let value = '';
  if (typeof content === 'string') value = content;
  else if (typeof content?.text === 'string') value = content.text;
  else if (Array.isArray(content)) {
    value = content.map((item) => typeof item === 'string' ? item : item?.text || '').join('');
  }
  if (!value) return;
  const messageId = update.messageId || '__default__';
  if (!target.messages.has(messageId)) {
    target.messageOrder.push(messageId);
    target.messages.set(messageId, '');
  }
  target.messages.set(messageId, target.messages.get(messageId) + value);
}

export async function runAcp({
  resolved,
  args,
  cwd,
  prompt,
  model,
  mode,
  timeoutMs,
  maxOutputBytes,
  allowPermissions = true,
  readRoots = [],
  acpOptions = {},
  signal,
  onActivity,
}) {
  const startedAt = Date.now();
  const workspaceRoot = path.resolve(cwd);
  let child;
  try {
    child = spawn(resolved.command, args, {
      cwd: workspaceRoot,
      env: cleanChildEnv(),
      shell: false,
      windowsHide: true,
      detached: !!signal && process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (error) {
    return {
      proc: {
        code: -1, signal: null, stdout: '', stderr: String(error?.message || error),
        timedOut: false, spawnError: true, durationMs: Date.now() - startedAt,
      },
      outcome: { ok: false, text: '', error: { kind: 'env', message: String(error?.message || error) } },
    };
  }

  let stdout = '';
  let stderr = '';
  let buffer = '';
  let totalBytes = 0;
  let timedOut = false;
  let spawnError = false;
  let spawned = false;
  let closed = false;
  let exitCode = null;
  let exitSignal = null;
  let forcedShutdown = false;
  let stopConfirmed;
  let sessionId = null;
  let stopReason = null;
  let finalUsage = {};
  let latestCost = { usd: null, unit: 'usd' };
  let contextUsed = null;
  let contextSize = null;
  let protocolError = null;
  let nextId = 1;
  const pending = new Map();
  const permissionIds = new Set();
  const tools = new Map();
  const messageState = { messages: new Map(), messageOrder: [] };
  const meta = {
    transport: 'acp',
    protocolVersion: null,
    agentInfo: null,
    stopReason: null,
    toolCalls: { total: 0, completed: 0, failed: 0 },
    plan: { total: 0, completed: 0 },
    permissions: { total: 0, allowed: 0, rejected: 0, cancelled: 0 },
    unknownUpdates: 0,
    outputTruncated: false,
    contextUsed: null,
    contextSize: null,
    currentMode: null,
  };

  function send(message) {
    if (!child.stdin || child.stdin.destroyed || closed) return false;
    try {
      child.stdin.write(`${JSON.stringify(message)}\n`);
      return true;
    } catch {
      return false;
    }
  }

  function request(method, params) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      pending.set(id, { resolve, reject, method });
      if (!send({ jsonrpc: '2.0', id, method, params })) {
        pending.delete(id);
        reject(new Error(`ACP stdin closed before ${method}.`));
      }
    });
  }

  function fail(message, kind = 'task') {
    if (protocolError) return;
    protocolError = { kind, message: String(message || 'ACP protocol error.') };
    if (sessionId) send({ jsonrpc: '2.0', method: 'session/cancel', params: { sessionId } });
    for (const id of permissionIds) {
      send({ jsonrpc: '2.0', id, result: { outcome: { outcome: 'cancelled' } } });
    }
    permissionIds.clear();
    for (const entry of pending.values()) entry.reject(new Error(protocolError.message));
    pending.clear();
    try { child.stdin?.end(); } catch { /* best effort */ }
  }

  function waitForClose(timeoutMs) {
    if (closed) return Promise.resolve(true);
    return new Promise((resolve) => {
      let timer;
      const finish = (didClose) => {
        child.off('close', onClose);
        clearTimeout(timer);
        resolve(didClose);
      };
      const onClose = () => finish(true);
      child.once('close', onClose);
      timer = setTimeout(() => finish(false), timeoutMs);
    });
  }

  function updateTool(update) {
    const id = update.toolCallId;
    if (!id) return;
    const previous = tools.get(id) || {};
    const next = { ...previous, ...update };
    tools.set(id, next);
    const values = [...tools.values()];
    meta.toolCalls.total = values.length;
    meta.toolCalls.completed = values.filter((item) => item.status === 'completed').length;
    meta.toolCalls.failed = values.filter((item) => item.status === 'failed').length;
  }

  function handleNotification(message) {
    if (message.method !== 'session/update') return;
    const params = message.params;
    if (!params || typeof params !== 'object') return;
    if (sessionId && params.sessionId !== sessionId) {
      fail('ACP returned an update for an unexpected session.');
      return;
    }
    const update = params.update;
    if (!update || typeof update !== 'object') return;
    switch (update.sessionUpdate) {
      case 'agent_message_chunk':
        appendText(messageState, update);
        break;
      case 'tool_call':
      case 'tool_call_update':
        updateTool(update);
        break;
      case 'plan': {
        const entries = Array.isArray(update.entries) ? update.entries : [];
        meta.plan.total = entries.length;
        meta.plan.completed = entries.filter((entry) => entry?.status === 'completed').length;
        break;
      }
      case 'usage_update':
        contextUsed = finite(update.used);
        contextSize = finite(update.size);
        if (update.cost) latestCost = normalizeCost(update.cost);
        break;
      case 'current_mode_update':
        meta.currentMode = update.modeId || update.mode || null;
        break;
      default:
        meta.unknownUpdates += 1;
    }
  }

  function handleAgentRequest(message) {
    if (message.method === 'session/request_permission') {
      const params = message.params && typeof message.params === 'object' ? message.params : {};
      permissionIds.add(message.id);
      meta.permissions.total += 1;
      if (!allowPermissions) {
        const rejects = Array.isArray(params.options)
          ? params.options.filter((option) => option?.kind === 'reject_once' && typeof option.optionId === 'string' && option.optionId)
          : [];
        const reject = rejects.length === 1 ? rejects[0] : null;
        const response = reject
          ? { outcome: { outcome: 'selected', optionId: reject.optionId } }
          : { outcome: { outcome: 'cancelled' } };
        if (reject) meta.permissions.rejected += 1;
        else meta.permissions.cancelled += 1;
        send({ jsonrpc: '2.0', id: message.id, result: response });
        permissionIds.delete(message.id);
        fail('ACP requested a permission while tool use was disabled.', 'task');
        return;
      }
      const decision = decideAcpPermission({
        request: message,
        workspaceRoot,
        mode,
        activeSessionId: sessionId,
        readRoots,
      });
      const selected = decision.response?.outcome?.outcome === 'selected';
      const allowed = selected && decision.audit?.decision === 'allowed';
      if (allowed) meta.permissions.allowed += 1;
      else if (decision.audit?.decision === 'cancelled') meta.permissions.cancelled += 1;
      else meta.permissions.rejected += 1;
      send({ jsonrpc: '2.0', id: message.id, result: decision.response });
      permissionIds.delete(message.id);
      return;
    }
    send({ jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'Method not supported by this ACP client.' } });
  }

  function handleLine(line) {
    if (!line.trim()) return;
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      fail('ACP returned malformed JSON.');
      return;
    }
    if (!message || typeof message !== 'object' || message.jsonrpc !== '2.0') {
      fail('ACP returned an invalid JSON-RPC envelope.');
      return;
    }
    if (message.id !== undefined && (Object.prototype.hasOwnProperty.call(message, 'result') || Object.prototype.hasOwnProperty.call(message, 'error'))) {
      const entry = pending.get(message.id);
      if (!entry) return;
      pending.delete(message.id);
      if (message.error) {
        const error = new Error(message.error.message || 'ACP request failed.');
        error.code = message.error.code;
        error.data = message.error.data;
        entry.reject(error);
      } else {
        entry.resolve(message.result);
      }
      return;
    }
    if (message.method && message.id !== undefined) {
      handleAgentRequest(message);
      return;
    }
    if (message.method) {
      handleNotification(message);
      return;
    }
    fail('ACP returned an unsupported JSON-RPC message.');
  }

  child.stdin.on('error', (error) => {
    if (!closed) fail(error?.message || String(error), 'task');
  });

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk) => {
    if (closed || protocolError) return;
    totalBytes += Buffer.byteLength(chunk);
    if (totalBytes > maxOutputBytes) {
      meta.outputTruncated = true;
      fail('ACP protocol output exceeded the configured limit.');
      return;
    }
    stdout += chunk;
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, newline).replace(/\r$/, '');
      buffer = buffer.slice(newline + 1);
      if (Buffer.byteLength(line) > DEFAULT_LINE_LIMIT) {
        fail('ACP protocol line exceeded the configured limit.');
        return;
      }
      handleLine(line);
      onActivity?.();
      if (protocolError) return;
    }
    if (Buffer.byteLength(buffer) > DEFAULT_LINE_LIMIT) fail('ACP protocol line exceeded the configured limit.');
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk) => {
    const next = stderr + chunk;
    stderr = next.length <= 1024 * 1024 ? next : next.slice(-1024 * 1024);
  });

  child.on('spawn', () => { spawned = true; });
  child.on('error', (error) => {
    if (!spawned) spawnError = true;
    fail(error?.message || String(error), spawnError ? 'env' : 'task');
  });
  child.on('close', (code, signal) => {
    closed = true;
    exitCode = code;
    exitSignal = signal;
    for (const entry of pending.values()) entry.reject(new Error('ACP process exited before the request completed.'));
    pending.clear();
    for (const id of permissionIds) {
      try { child.stdin?.end(); } catch { /* best effort */ }
    }
    permissionIds.clear();
  });

  const deadline = setTimeout(() => {
    timedOut = true;
    fail('ACP process exceeded its timeout.', 'timeout');
  }, Math.max(1000, timeoutMs));
  const cancel = () => fail('Stop requested by the controller.', 'cancelled');
  signal?.addEventListener('abort', cancel, { once: true });
  if (signal?.aborted) cancel();

  async function forceStop() {
    if (signal || (process.platform === 'win32' && child.pid)) {
      const treeStopped = await stopProcessTree(child.pid).catch(() => false);
      stopConfirmed = (await waitForClose(SHUTDOWN_GRACE_MS)) && treeStopped;
      if (!closed) {
        child.stdout.destroy();
        child.stderr.destroy();
        child.stdin.destroy();
        child.unref();
      }
    } else {
      killTree(child.pid, { force: true });
      await waitForClose(SHUTDOWN_GRACE_MS);
    }
  }

  try {
    if (protocolError) throw new Error(protocolError.message);
    const initialized = await request('initialize', {
      protocolVersion: 1,
      clientCapabilities: {},
      clientInfo: { name: 'agent-quota-relay', version: '0.5.3', title: 'Agent Quota Relay' },
    });
    if (initialized?.protocolVersion !== 1) throw new Error(`Unsupported ACP protocol version: ${initialized?.protocolVersion ?? 'missing'}`);
    meta.protocolVersion = initialized.protocolVersion;
    meta.agentInfo = initialized.agentInfo || null;

    const created = await request('session/new', { cwd: workspaceRoot, mcpServers: [] });
    if (!created?.sessionId || typeof created.sessionId !== 'string') throw new Error('ACP session/new did not return a sessionId.');
    sessionId = created.sessionId;
    let configOptions = created.configOptions;
    const modelOptionId = acpOptions.modelOptionId || 'model';
    const effortOptionId = acpOptions.effortOptionId || null;
    const selectedModel = selectModel(configOptions, model, modelOptionId, effortOptionId);
    if (selectedModel) {
      const modelResult = await setModelWithStartupRetry(request, sessionId, modelOptionId, selectedModel.model);
      if (!Array.isArray(modelResult?.configOptions)) {
        throw new Error('ACP did not return updated configOptions after model selection.');
      }
      configOptions = modelResult.configOptions;
      const currentModel = configOptions.find((item) => item?.id === modelOptionId || item?.configId === modelOptionId);
      if (currentModel?.currentValue !== selectedModel.model) {
        throw new Error(`ACP did not select the requested model: ${selectedModel.model}`);
      }
      if (selectedModel.effort && effortOptionId) {
        const effortOption = configOptions.find((item) => item?.id === effortOptionId || item?.configId === effortOptionId);
        if (!effortOption || !optionValues(effortOption).includes(selectedModel.effort)) {
          throw new Error(`ACP does not expose the requested model effort: ${selectedModel.effort}`);
        }
        const effortResult = await request('session/set_config_option', { sessionId, configId: effortOptionId, value: selectedModel.effort });
        if (Array.isArray(effortResult?.configOptions)) configOptions = effortResult.configOptions;
      }
    }
    const selectedMode = selectMode(configOptions, acpOptions.modeOptionId, acpOptions.modeValue);
    if (selectedMode) {
      const modeResult = await request('session/set_config_option', { sessionId, configId: acpOptions.modeOptionId, value: selectedMode });
      if (!Array.isArray(modeResult?.configOptions)) {
        throw new Error('ACP did not return updated configOptions after mode selection.');
      }
      configOptions = modeResult.configOptions;
      const currentMode = configOptions.find((item) => item?.id === acpOptions.modeOptionId || item?.configId === acpOptions.modeOptionId);
      if (currentMode?.currentValue !== selectedMode) {
        throw new Error(`ACP did not select the requested session mode: ${selectedMode}`);
      }
    }

    const completed = await request('session/prompt', { sessionId, prompt: [{ type: 'text', text: prompt }] });
    stopReason = completed?.stopReason || null;
    finalUsage = normalizeUsage(completed?.usage);
    meta.stopReason = stopReason;
    if (stopReason !== 'end_turn') throw new Error(`ACP prompt ended with stopReason: ${stopReason || 'missing'}.`);

    try { child.stdin?.end(); } catch { /* best effort */ }
    const exitedCleanly = await waitForClose(EXIT_GRACE_MS);
    if (!exitedCleanly) {
      forcedShutdown = true;
      await forceStop();
    }
    if (forcedShutdown) throw new Error('ACP process did not exit after the prompt completed.');
    if (exitCode !== 0) throw new Error(`ACP process exited with code ${exitCode ?? 'unknown'}.`);
  } catch (error) {
    if (!protocolError) fail(error?.message || String(error), errorKind(error));
  } finally {
    clearTimeout(deadline);
    signal?.removeEventListener('abort', cancel);
    try { child.stdin?.end(); } catch { /* best effort */ }
    if (!closed && !forcedShutdown) {
      const exitedDuringGrace = await waitForClose(SHUTDOWN_GRACE_MS);
      if (!exitedDuringGrace) {
        forcedShutdown = true;
        await forceStop();
      }
    }
    if (signal && child.pid && closed && stopConfirmed === undefined && (timedOut || protocolError?.kind === 'cancelled')) {
      // A Windows ACP process can exit gracefully before any tree operation
      // has confirmed that its descendants stopped.
      stopConfirmed = process.platform !== 'win32' && await stopProcessTree(child.pid).catch(() => false);
    }
  }

  meta.contextUsed = contextUsed;
  meta.contextSize = contextSize;
  const text = messageState.messageOrder.map((id) => messageState.messages.get(id)).join('\n').trim();
  const error = timedOut
    ? { kind: 'timeout', message: protocolError?.message || 'ACP process exceeded its timeout.' }
    : spawnError
      ? { kind: 'env', message: protocolError?.message || stderr || 'ACP process failed to start.' }
      : protocolError || (exitCode !== 0 ? { kind: errorKind({ message: stderr }), message: stderr || `ACP process exited with code ${exitCode ?? 'unknown'}.` } : null);

  return {
    proc: {
      code: exitCode,
      signal: exitSignal,
      stdout,
      stderr,
      timedOut,
      stopConfirmed,
      spawnError,
      durationMs: Date.now() - startedAt,
    },
    outcome: {
      ok: !error,
      text,
      sessionId,
      usage: finalUsage,
      cost: latestCost,
      meta,
      error,
    },
  };
}
