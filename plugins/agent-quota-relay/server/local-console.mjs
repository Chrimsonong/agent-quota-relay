import { fork, spawn } from 'node:child_process';
import { randomBytes, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  listRegistry,
  removeAgentDefinition,
  removeControllerDefinition,
  saveAgentDefinition,
  saveControllerDefinition,
  setRegistryEnabled,
} from '../src/registry.mjs';
import { REWARD_IDS } from '../src/rewards.mjs';
import { cleanChildEnv, killTree } from '../src/util.mjs';
import { discoverConsoleHosts } from './console-hosts.mjs';

const LOOPBACK = '127.0.0.1';
const WORKER = fileURLToPath(new URL('./console-worker.mjs', import.meta.url));
const MAX_BODY = 96 * 1024;
const ASSETS = new Map([
  ['/', ['index.html', 'text/html; charset=utf-8']],
  ['/assets/app.mjs', ['app.mjs', 'text/javascript; charset=utf-8']],
  ['/assets/style.css', ['style.css', 'text/css; charset=utf-8']],
  ['/assets/tabler.min.css', ['vendor/tabler.min.css', 'text/css; charset=utf-8']],
]);
const errors = {
  'invalid-settings': [400, '检查顺序及模型格式。每组模型填写 1 至 20 个有效标识。'],
  'invalid-registry': [400, 'Agent 或主控定义无效。请检查 ID、命令、模型和权限设置。'],
  conflict: [409, '配置已被另一个会话修改。请刷新后再保存。'],
  busy: [409, '当前正在更新配置或已有派活在运行，请稍后再试。'],
  'probe-busy': [409, '当前主控已有委派或试跑在运行。可查看现有状态和运行详情。'],
  'operation-failed': [500, '本机桥接器未能完成操作，请检查对应主控的配置。'],
  'config-invalid': [500, '无法加载当前主控的 config.json，请修复配置格式后重试。'],
  'invalid-reward': [400, '不支持的官方领取平台。'],
  'invalid-reminder': [400, '提醒时间或平台设置无效。'],
  'reminder-unavailable': [500, '当前系统不支持 Windows 提醒，或缺少 PowerShell。'],
  'reminder-failed': [500, 'Windows 提醒任务未能更新。'],
  'open-failed': [500, '未能打开官方客户端。'],
  timeout: [504, '本机桥接器未在预期时间内完成操作。'],
};

function sendJson(res, status, value) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

function sendError(res, status, error, message) {
  sendJson(res, status, { error, message });
}

async function readBody(req) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] || '')) return null;
  const chunks = [];
  let size = 0;
  for await (const chunk of req.iterator({ destroyOnReturn: false })) {
    size += chunk.length;
    if (size > MAX_BODY) {
      // Do not retain or parse an oversized request.
      req.resume();
      return null;
    }
    chunks.push(chunk);
  }
  try {
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return body && typeof body === 'object' && !Array.isArray(body) ? body : null;
  } catch {
    return null;
  }
}

function authMatches(value, token) {
  return typeof value === 'string' && /^Bearer [a-f\d]{64}$/.test(value) &&
    timingSafeEqual(Buffer.from(value.slice(7)), Buffer.from(token));
}

function runWorker(host, action, input, children) {
  const env = { AGENT_BRIDGE_HOME: host.bridgeHome, AGENT_BRIDGE_HOST: host.host || '' };
  return new Promise((resolve) => {
    const child = fork(WORKER, [], {
      env: cleanChildEnv(env), execArgv: [], stdio: ['ignore', 'ignore', 'ignore', 'ipc'], windowsHide: true,
    });
    children.add(child);
    const timeout = setTimeout(() => {
      if (child.pid) killTree(child.pid);
      resolve({ error: 'timeout' });
    }, action === 'probe' ? 150_000 : 35_000);
    function finish(result) {
      clearTimeout(timeout);
      resolve(result);
    }
    child.once('message', finish);
    child.once('error', () => finish({ error: 'operation-failed' }));
    child.once('close', () => {
      children.delete(child);
      finish({ error: 'operation-failed' });
    });
    child.send({ action, input }, (error) => {
      if (error) finish({ error: 'operation-failed' });
    });
  });
}

function validInput(action, body) {
  if (!body) return false;
  if (action === 'settings') return typeof body.revision === 'string' && !!body.settings;
  if (['rewards-confirm', 'rewards-clear', 'rewards-open'].includes(action)) return REWARD_IDS.includes(body.platform);
  if (action === 'rewards-reminder') {
    return typeof body.settings?.enabled === 'boolean' &&
      /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(body.settings?.time || '') &&
      Array.isArray(body.settings?.platforms) &&
      body.settings.platforms.every((id) => REWARD_IDS.includes(id));
  }
  return action === 'probe' && typeof body.adapter === 'string' && /^[a-z0-9][a-z0-9._-]{0,63}$/.test(body.adapter);
}

async function handleRegistry(req, res, url) {
  if (url.pathname === '/api/registry' && req.method === 'GET') {
    sendJson(res, 200, listRegistry());
    return true;
  }
  if (url.pathname === '/api/registry/enabled' && req.method === 'POST') {
    const body = await readBody(req);
    if (!body || typeof body.enabled !== 'boolean') {
      sendError(res, 400, 'invalid-registry', 'enabled 必须为布尔值。');
      return true;
    }
    try {
      sendJson(res, 200, setRegistryEnabled(body.enabled));
    } catch {
      sendError(res, 400, 'invalid-registry', '无法更新注册表开关。');
    }
    return true;
  }
  const match = /^\/api\/registry\/(agents|controllers)(?:\/([a-z0-9][a-z0-9._-]{0,63}))?$/.exec(url.pathname);
  if (!match) return false;
  const [, kind, id] = match;
  try {
    if (req.method === 'POST' && !id) {
      const body = await readBody(req);
      if (!body?.definition) {
        sendError(res, 400, 'invalid-registry', '缺少 definition。');
        return true;
      }
      const saved = kind === 'agents' ? saveAgentDefinition(body.definition) : saveControllerDefinition(body.definition);
      sendJson(res, 200, saved);
      return true;
    }
    if (req.method === 'DELETE' && id) {
      const registry = kind === 'agents' ? removeAgentDefinition(id) : removeControllerDefinition(id);
      sendJson(res, 200, registry);
      return true;
    }
  } catch (error) {
    sendError(res, 400, 'invalid-registry', String(error?.message || error));
    return true;
  }
  sendError(res, 404, 'not-found', '未找到此注册表操作。');
  return true;
}

export async function startLocalConsole({ hosts, port = 0 } = {}) {
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error('Console port must be between 0 and 65535.');
  const dynamicHosts = hosts === undefined;
  const initialHosts = hosts || discoverConsoleHosts();
  const listHosts = () => dynamicHosts ? discoverConsoleHosts() : initialHosts;
  const token = randomBytes(32).toString('hex');
  const children = new Set();
  const assets = new Map(await Promise.all([...ASSETS].map(async ([route, [file, type]]) => [
    route, { type, body: await fs.readFile(new URL(`./console/${file}`, import.meta.url)) },
  ])));
  const byId = new Map(initialHosts.map((host) => [host.id, host]));
  let origin;
  let address;

  async function respond(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self' data:; font-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'");
    if (req.headers.host !== address || (req.headers.origin && req.headers.origin !== origin)) {
      return sendError(res, 403, 'invalid-origin', '此请求不来自本机控制台。');
    }
    const url = new URL(req.url, origin);
    if (url.origin !== origin) return sendError(res, 403, 'invalid-origin', '此请求不来自本机控制台。');
    const asset = assets.get(url.pathname);
    if (req.method === 'GET' && asset) {
      res.writeHead(200, { 'Content-Type': asset.type });
      return res.end(asset.body);
    }
    if (!url.pathname.startsWith('/api/')) return sendError(res, 404, 'not-found', '页面不存在。');
    if ((req.headers['sec-fetch-site'] && req.headers['sec-fetch-site'] !== 'same-origin') ||
        (!['GET', 'HEAD'].includes(req.method) && req.headers.origin !== origin)) {
      return sendError(res, 403, 'invalid-origin', '此请求不来自本机控制台。');
    }
    if (!authMatches(req.headers.authorization, token)) {
      return sendError(res, 401, 'launch-required', '请使用启动器提供的链接打开控制台。');
    }
    if (await handleRegistry(req, res, url)) return;
    if (req.method === 'GET' && url.pathname === '/api/hosts') {
      const discovered = listHosts();
      byId.clear();
      for (const host of discovered) byId.set(host.id, host);
      return sendJson(res, 200, { hosts: discovered });
    }
    const match = /^\/api\/hosts\/([a-z0-9][a-z0-9._-]{0,63})(?:\/(settings|probe|runs|rewards)(?:\/([a-z0-9][a-z0-9_-]{0,119})(\/cancel)?)?)?$/i.exec(url.pathname);
    const host = byId.get(match?.[1]);
    if (!host) return sendError(res, 404, 'not-found', '未找到此主控或记录。');

    const [, , route, id, cancel] = match;
    let action;
    let input = {};
    if (cancel) {
      if (route !== 'runs' || req.method !== 'POST') return sendError(res, 404, 'not-found', '未找到此操作。');
      action = 'run-cancel';
      input = { id };
    } else if (req.method === 'GET' && !route) action = 'dashboard';
    else if (req.method === 'GET' && route === 'runs' && id) {
      action = 'run';
      input = { id };
    } else if (!id && req.method === 'PUT' && route === 'settings') {
      action = 'settings';
      input = await readBody(req);
      if (!validInput(action, input)) return sendError(res, 400, 'invalid-input', '请检查提交的数据。');
    } else if (route === 'rewards' && id && req.method === 'POST') {
      action = `rewards-${id}`;
      input = await readBody(req);
      if (!validInput(action, input)) return sendError(res, 400, 'invalid-input', '请检查提交的数据。');
    } else if (!id && req.method === 'POST' && route === 'probe') {
      action = 'probe';
      input = await readBody(req);
      if (!validInput(action, input)) return sendError(res, 400, 'invalid-input', '请检查提交的数据。');
    } else return sendError(res, 404, 'not-found', '未找到此操作。');

    const response = await runWorker(host, action, input, children);
    if (response.error) {
      const [status, message] = errors[response.error] || errors['operation-failed'];
      return sendError(res, status, response.error, message);
    }
    if ((action === 'run' || action === 'run-cancel') && !response.data) {
      return sendError(res, 404, 'not-found', '未找到此运行记录。');
    }
    return sendJson(res, 200, response.data);
  }

  const server = http.createServer({ requestTimeout: 10_000, headersTimeout: 10_000 }, (req, res) => {
    respond(req, res).catch(() => {
      if (!res.headersSent && !res.destroyed) sendError(res, 500, 'operation-failed', errors['operation-failed'][1]);
      else res.destroy();
    });
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, LOOPBACK, () => {
      server.removeListener('error', reject);
      address = `${LOOPBACK}:${server.address().port}`;
      origin = `http://${address}`;
      resolve();
    });
  });
  function close() {
    for (const child of children) if (child.pid) killTree(child.pid);
    const closed = new Promise((resolve) => server.close(resolve));
    server.closeAllConnections();
    return closed;
  }
  return { origin, url: `${origin}/#token=${token}`, close };
}

export async function launchLocalConsole({ open = true, port = 0 } = {}) {
  const console = await startLocalConsole({ port });
  process.stdout.write(`Agent Bridge 本机控制台\n${console.url}\n按 Ctrl+C 停止服务。\n`);
  if (open) {
    const platform = process.platform;
    const command = platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : platform === 'darwin' ? 'open' : 'xdg-open';
    const args = platform === 'win32' ? ['/d', '/s', '/c', 'start', '', console.url] : [console.url];
    const child = spawn(command, args, { windowsHide: true, stdio: 'ignore' });
    child.on('error', () => {
      process.stderr.write('无法自动打开浏览器，请使用上方链接。\n');
    });
    child.unref();
  }
  const stop = () => {
    process.removeListener('SIGINT', stop);
    process.removeListener('SIGTERM', stop);
    void console.close();
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
