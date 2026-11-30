import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const scenario = process.env.FAKE_ACP_SCENARIO || 'success';
const logFile = process.env.FAKE_ACP_LOG || null;
const permissionRequest = process.env.FAKE_ACP_PERMISSION
  ? JSON.parse(process.env.FAKE_ACP_PERMISSION)
  : null;
const stopReason = process.env.FAKE_ACP_STOP_REASON || 'end_turn';
log({ direction: 'start', args, cwd: process.cwd() });

function log(entry) {
  if (!logFile) return;
  try {
    fs.appendFileSync(logFile, `${JSON.stringify({ pid: process.pid, scenario, ...entry })}\n`);
  } catch {}
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function notify(method, params) {
  send({ jsonrpc: '2.0', method, params });
}

function result(id, value) {
  send({ jsonrpc: '2.0', id, result: value });
}

function error(id, code, message, data = undefined) {
  send({ jsonrpc: '2.0', id, error: { code, message, ...(data ? { data } : {}) } });
}

if (args.includes('--version')) {
  process.stdout.write('9.9.9\n');
  process.exit(0);
}
if (args.includes('acp') && args.includes('--help')) {
  if (scenario === 'unsupported-acp') {
    process.stderr.write('unknown command: acp\n');
    process.exit(1);
  }
  process.stdout.write('Start an Agent Client Protocol server\n');
  process.exit(0);
}

let sessionId = 'ses_fake_acp';
let currentModel = scenario === 'partial-model-list' ? 'other/model' : 'provider/model';
let currentEffort = 'default';
let currentMode = 'daily';
let modelSwitched = false;
let modelSetAttempts = 0;
let permissionId = 700;
let pendingPermission = null;
let buffer = '';
let ending = false;

function configOptions(afterModelSwitch = false) {
  const useLegacyValues = scenario === 'legacy-values';
  const modelValues = scenario === 'partial-model-list' && !modelSwitched
    ? ['other/model']
    : scenario === 'native-variant'
      ? ['provider/model', 'provider/model/high']
      : ['provider/model'];
  const effortValues = scenario === 'effort-after-model' && !modelSwitched
    ? ['low']
    : scenario === 'effort-still-missing'
      ? ['low']
      : ['low', 'high', 'max'];
  const modeValues = ['daily', 'executor'];
  const pack = (values) => useLegacyValues
    ? values
    : values.map((value) => ({ value, name: value }));
  const options = [
    { id: 'model', name: 'Model', type: 'select', currentValue: currentModel, ...(useLegacyValues ? { values: pack(modelValues) } : { options: pack(modelValues) }) },
    { id: 'effort', name: 'Effort', type: 'select', currentValue: currentEffort, ...(useLegacyValues ? { values: pack(effortValues) } : { options: pack(effortValues) }) },
    { id: 'mode', name: 'Session Mode', type: 'select', currentValue: currentMode, ...(useLegacyValues ? { values: pack(modeValues) } : { options: pack(modeValues) }) },
  ];
  if (scenario === 'missing-mode') return options.filter((option) => option.id !== 'mode');
  if (scenario === 'missing-model') return options.filter((option) => option.id !== 'model');
  return options;
}

function writeChunks(text, chunkSize = 7) {
  for (let index = 0; index < text.length; index += chunkSize) {
    process.stdout.write(text.slice(index, index + chunkSize));
  }
}

async function askPermission(request) {
  const id = permissionId++;
  pendingPermission = id;
  log({ direction: 'send', message: { jsonrpc: '2.0', id, method: 'session/request_permission', params: request } });
  send({ jsonrpc: '2.0', id, method: 'session/request_permission', params: request });
  return new Promise((resolve) => {
    pendingPermission = { id, resolve };
  });
}

async function completePrompt(id) {
  if (scenario === 'prompt-auth-error') {
    error(id, -32000, 'Authentication required: not logged in');
    return;
  }
  if (scenario === 'prompt-quota-error') {
    error(id, -32000, '429 rate limit exceeded');
    return;
  }
  if (scenario === 'prompt-task-error') {
    error(id, -32603, 'Internal task failure');
    return;
  }
  if (scenario === 'malformed-json') {
    writeChunks('{not-json}\n');
    return;
  }
  if (scenario === 'invalid-envelope') {
    writeChunks('{"id":999,"result":{}}\n');
    return;
  }
  if (scenario === 'oversized-line') {
    writeChunks(`${JSON.stringify({ jsonrpc: '2.0', method: 'unknown/notification', params: { text: 'x'.repeat(1024 * 1024 + 10) } })}\n`, 64 * 1024);
    return;
  }
  if (scenario === 'early-exit') {
    process.exit(0);
  }

  notify('unknown/notification', { ignored: true });
  send({ jsonrpc: '2.0', id: 650, method: 'unknown/request', params: {} });

  const chunks = ['hel', 'lo\n', 'world'];
  for (const [index, text] of chunks.entries()) {
    const line = `${JSON.stringify({
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId,
        update: { sessionUpdate: 'agent_message_chunk', messageId: 'm1', content: { type: 'text', text } },
      },
    })}\r\n`;
    writeChunks(line, index === 0 ? 5 : 11);
    if (index === 0) process.stdout.write('\n');
  }
  notify('session/update', {
    sessionId,
    update: { sessionUpdate: 'tool_call', toolCallId: 't1', kind: 'read', status: 'pending', title: 'Read file' },
  });
  notify('session/update', {
    sessionId,
    update: { sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed' },
  });
  notify('session/update', {
    sessionId,
    update: { sessionUpdate: 'plan', entries: [{ content: 'one', status: 'completed' }, { content: 'two', status: 'pending' }] },
  });
  notify('session/update', {
    sessionId,
    update: { sessionUpdate: 'usage_update', used: 123, size: 1000, cost: { amount: 0.02, currency: 'USD' } },
  });
  notify('session/update', {
    sessionId,
    update: { sessionUpdate: 'current_mode_update', modeId: 'executor' },
  });

  if (permissionRequest || scenario.startsWith('permission-')) {
    const request = permissionRequest || {
      sessionId,
      toolCall: {
        toolCallId: 'permission-tool',
        kind: scenario === 'permission-terminal' ? 'execute' : 'read',
        status: 'pending',
        rawInput: scenario === 'permission-terminal'
          ? { command: 'node --version', cwd: process.cwd() }
          : { path: 'inside.txt' },
      },
      options: [
        { optionId: 'once', kind: 'allow_once' },
        { optionId: 'always', kind: 'allow_always' },
        { optionId: 'reject', kind: 'reject_once' },
      ],
    };
    await askPermission(request);
  }

  if (scenario === 'runner-write') {
    fs.writeFileSync(path.join(process.cwd(), 'acp-result.txt'), 'ACP runner result\n');
  }
  if (scenario === 'oversized-output') {
    notify('session/update', {
      sessionId,
      update: { sessionUpdate: 'agent_message_chunk', messageId: 'huge', content: { type: 'text', text: 'x'.repeat(4096) } },
    });
  }
  result(id, {
    stopReason,
    usage: { inputTokens: 10, outputTokens: 5, thoughtTokens: 2, cachedReadTokens: 3, cacheWriteTokens: 1 },
  });
  log({ direction: 'prompt-result', stopReason });
}

function finishWhenStdinCloses() {
  process.stdin.on('end', () => {
    if (ending) return;
    ending = true;
    if (pendingPermission) {
      const pending = pendingPermission;
      pendingPermission = null;
      if (typeof pending === 'object' && pending.resolve) pending.resolve(null);
    }
    if (scenario === 'linger' || scenario === 'timeout-linger') {
      setInterval(() => {}, 10_000);
      return;
    }
    process.exit(0);
  });
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', async (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, newline).replace(/\r$/, '').trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    log({ direction: 'receive', message });
    if (message.id !== undefined && (message.result || message.error)) {
      if (pendingPermission && typeof pendingPermission === 'object' && pendingPermission.id === message.id) {
        const pending = pendingPermission;
        pendingPermission = null;
        pending.resolve(message);
      }
      continue;
    }
    if (message.method === 'initialize') {
      if (scenario === 'version-mismatch') result(message.id, { protocolVersion: 2, agentInfo: { name: 'fake', version: '9.9.9' } });
      else result(message.id, { protocolVersion: 1, agentInfo: { name: 'fake', version: '9.9.9' } });
      continue;
    }
    if (message.method === 'session/new') {
      if (scenario === 'missing-mode') {
        result(message.id, { sessionId, configOptions: configOptions().filter((option) => option.id !== 'mode') });
      } else if (scenario === 'missing-model') {
        result(message.id, { sessionId, configOptions: configOptions().filter((option) => option.id !== 'model') });
      } else {
        result(message.id, { sessionId, configOptions: configOptions() });
      }
      continue;
    }
    if (message.method === 'session/set_config_option') {
      if (message.params.configId === 'model') {
        modelSetAttempts += 1;
        if (scenario === 'model-loading-race' && modelSetAttempts === 1) {
          error(message.id, -32602, 'Invalid params: model not found: provider/model');
          continue;
        }
        currentModel = message.params.value;
        modelSwitched = true;
      } else if (message.params.configId === 'effort') currentEffort = message.params.value;
      else if (message.params.configId === 'mode') currentMode = message.params.value;
      result(message.id, { configOptions: configOptions() });
      continue;
    }
    if (message.method === 'session/prompt') {
      if (scenario === 'timeout' || scenario === 'timeout-linger') {
        log({ direction: 'prompt-wait' });
      } else {
        await completePrompt(message.id);
      }
      continue;
    }
    if (message.method === 'session/cancel') {
      log({ direction: 'cancel' });
      if (pendingPermission && typeof pendingPermission === 'object' && pendingPermission.resolve) {
        const pending = pendingPermission;
        pendingPermission = null;
        pending.resolve(null);
      }
      continue;
    }
  }
});

finishWhenStdinCloses();
