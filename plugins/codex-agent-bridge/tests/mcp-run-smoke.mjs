#!/usr/bin/env node
/**
 * End-to-end MCP smoke for the write path:
 * initialize -> bridge_run -> bridge_wait -> bridge_report.
 * Uses the real bridge home unless AGENT_BRIDGE_HOME is set.
 */
import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const server = process.env.MCP_SERVER
  ? path.resolve(process.env.MCP_SERVER)
  : path.join(root, 'server', 'mcp-server.mjs');
const cwd = process.argv[2];
if (!cwd) {
  console.error('usage: node tests/mcp-run-smoke.mjs <workspace-dir> [task-file]');
  process.exit(2);
}
const task = process.argv[3]
  ? (await import('node:fs')).readFileSync(process.argv[3], 'utf8')
  : 'Create ok3.txt containing exactly OK followed by one newline. Do not modify other files. Run `node verify-ok3.mjs` once and stop.';

const child = spawn(process.execPath, [server], {
  cwd: path.dirname(path.dirname(server)),
  stdio: ['pipe', 'pipe', 'pipe'],
  env: { ...process.env },
});

let buffer = '';
const pending = new Map();
let nextId = 1;

child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buffer += chunk;
  let newline;
  while ((newline = buffer.indexOf('\n')) !== -1) {
    const line = buffer.slice(0, newline).trim();
    buffer = buffer.slice(newline + 1);
    if (!line) continue;
    let message;
    try { message = JSON.parse(line); } catch { continue; }
    const entry = pending.get(message.id);
    if (entry) {
      pending.delete(message.id);
      entry.resolve(message);
    }
  }
});

const stderr = [];
child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => stderr.push(chunk));

function request(method, params, timeoutMs = 60_000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`timeout waiting for ${method}`));
    }, timeoutMs);
    pending.set(id, {
      resolve: (message) => {
        clearTimeout(timer);
        resolve(message);
      },
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}

function notify(method, params) {
  child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
}

function parseToolResult(response) {
  if (response.error) return { isError: true, text: JSON.stringify(response.error) };
  const text = response.result?.content?.map((part) => part.text).join('\n') || '';
  let json = null;
  try { json = JSON.parse(text); } catch { /* not json */ }
  return { isError: !!response.result?.isError, text, json };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

try {
  await request('initialize', {
    protocolVersion: '2025-06-18',
    capabilities: {},
    clientInfo: { name: 'agent-bridge-run-smoke', version: '0.0.0' },
  });
  notify('notifications/initialized', {});

  const run = parseToolResult(await request('tools/call', {
    name: 'bridge_run',
    arguments: {
      task,
      cwd,
      verify: ['node verify-ok3.mjs'],
      timeout_sec: 240,
      ...(process.env.BRIDGE_SMOKE_ADAPTER ? {
        adapter: process.env.BRIDGE_SMOKE_ADAPTER,
        max_attempts: 1,
      } : {}),
      ...(process.env.BRIDGE_SMOKE_MODEL ? { model: process.env.BRIDGE_SMOKE_MODEL } : {}),
    },
  }, 120_000));
  if (run.isError) {
    console.error(`bridge_run error: ${run.text}`);
    process.exitCode = 1;
  } else {
    const runId = run.json?.run_id || run.json?.id;
    console.log(`run_id: ${runId} status: ${run.json?.status}`);
    let final = run.json;
    const deadline = Date.now() + 6 * 60_000;
    while (final && ['starting', 'running', 'queued'].includes(final.status) && Date.now() < deadline) {
      await sleep(3000);
      const waited = parseToolResult(await request('tools/call', {
        name: 'bridge_wait',
        arguments: { run_id: runId, wait_seconds: 30 },
      }, 120_000));
      if (waited.isError) {
        console.error(`bridge_wait error: ${waited.text}`);
        process.exitCode = 1;
        break;
      }
      final = waited.json;
    }
    console.log(`final status: ${final?.status}`);
    if (final?.error) console.log(`error: ${JSON.stringify(final.error)}`);
    if (final?.winner) console.log(`winner: ${JSON.stringify(final.winner)}`);
    if (final?.changed_files) console.log(`changed: ${JSON.stringify(final.changed_files)}`);
    const report = parseToolResult(await request('tools/call', {
      name: 'bridge_report',
      arguments: { run_id: runId },
    }));
    const verification = report.json?.attempts?.flatMap((attempt) => attempt.verify || []) || [];
    console.log(`verify: ${JSON.stringify(verification)}`);
    if (final?.status !== 'succeeded' || report.isError ||
        report.json?.run_id !== runId || report.json?.status !== 'succeeded' ||
        !verification.some((check) => check.command === 'node verify-ok3.mjs' && check.ok)) {
      process.exitCode = 1;
    }
  }
} catch (error) {
  console.error(`MCP run smoke failed: ${error?.stack || error}`);
  if (stderr.length) console.error(stderr.join(''));
  process.exitCode = 1;
} finally {
  child.stdin.end();
  setTimeout(() => child.kill(), 500);
}
