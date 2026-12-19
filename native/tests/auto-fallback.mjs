import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, writeFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const exe = process.argv[2];
const root = mkdtempSync(join(tmpdir(), 'relay-fallback-'));
const home = join(root, 'state');
const registry = join(root, 'registry.json');
mkdirSync(home);
const pre = "if(process.argv.includes('--version')){console.log('1.2.3');process.exit(0)}\n";
const env = { ...process.env, AGENT_BRIDGE_HOME: home, AGENT_BRIDGE_HOST: 'codex', AGENT_BRIDGE_REGISTRY: registry };
const baseConfig = { version: 2, policy: { maxOutputBytes: 1024 }, adapters: Object.fromEntries(['opencode', 'qoder', 'codebuddy', 'copilot', 'trae'].map(id => [id, { enabled: false }])) };
function setConfig(extra = {}) { writeFileSync(join(home, 'config.json'), JSON.stringify({ ...baseConfig, ...extra })); }
setConfig();

function workspace(name) { const dir = join(root, name); mkdirSync(dir); return dir; }
function fixture(name, workspaceDir, body) {
  const marker = join(root, name + '.launched');
  const file = join(root, name + '.mjs');
  const lines = [
    pre,
    "import fs from 'node:fs';",
    "process.stdin.resume();",
    "process.stdin.on('end',()=>{",
    '  fs.writeFileSync(' + JSON.stringify(marker) + ",'1');",
    '  ' + (typeof body === 'function' ? body(workspaceDir) : body),
    '});',
    '',
  ];
  writeFileSync(file, lines.join('\n'));
  return { file, marker };
}
const failedTask = () => "console.log(JSON.stringify({type:'result',ok:false,error:{kind:'task',message:'clean failure'}}));";
const succeeded = text => "console.log(JSON.stringify({type:'result',ok:true,text:" + JSON.stringify(text) + "}));";

const wsFallback = workspace('ws-fallback');
const alpha = fixture('alpha', wsFallback, failedTask);
const beta = fixture('beta', wsFallback, succeeded('fallback ok'));
const gamma = fixture('gamma', wsFallback, failedTask);
const promptOnly = fixture('prompt-only', wsFallback, failedTask);
const wsDirty = workspace('ws-dirty');
const dirty = fixture('dirty', wsDirty, "fs.writeFileSync(" + JSON.stringify(join(wsDirty, 'dirty.txt')) + ",'x');" + failedTask());
const dirtyBeta = fixture('dirty-beta', wsDirty, succeeded('should not launch'));
const deniedFail = fixture('denied-fail', wsFallback, "console.log(JSON.stringify({type:'result',ok:false,error:{kind:'task',message:'denied task'},permission_denials:[{tool_name:'Read',tool_input:{file_path:" + JSON.stringify(join(wsFallback, 'required.txt')) + "}}]}));");
const truncated = fixture('truncated', wsFallback, "console.log(JSON.stringify({type:'result',ok:false,error:{kind:'task',message:'overflow'}})); console.log('x'.repeat(4096));");
const disabledBeta = fixture('disabled-beta', wsFallback, succeeded('disabled should not launch'));
const needsAccess = fixture('needs-access', wsFallback, "console.log(JSON.stringify({type:'result',ok:false,error:{kind:'task',message:'NEEDS_ACCESS: C:/required/file'}}));");

function agent(def, isolation = 'sandbox') {
  return { transport: 'cli', command: [process.execPath, def.file], stdin: 'prompt', capabilities: { read: true, write: true, readIsolation: isolation }, models: { read: ['test'], write: ['test'], smoke: ['test'] } };
}
writeFileSync(registry, JSON.stringify({ agents: {
  alpha: agent(alpha, 'sandbox'),
  beta: agent(beta, 'permission'),
  gamma: agent(gamma, 'permission'),
  promptonly: agent(promptOnly, 'prompt'),
  dirty: agent(dirty, 'sandbox'),
  dirtybeta: agent(dirtyBeta, 'permission'),
  deniedfail: agent(deniedFail, 'sandbox'),
  truncated: agent(truncated, 'sandbox'),
  disabledbeta: { ...agent(disabledBeta, 'permission'), enabled: false },
  needsaccess: agent(needsAccess, 'sandbox'),
} }));

function call(name, args) {
  const request = { jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'bridge_' + name, arguments: args } };
  const res = spawnSync(exe, ['mcp'], { env, input: JSON.stringify(request) + '\n', encoding: 'utf8', timeout: 30000 });
  assert.equal(res.status, 0, res.stderr);
  const answer = JSON.parse(res.stdout).result;
  assert.equal(answer.isError, false, answer.content[0].text);
  return JSON.parse(answer.content[0].text);
}
function clear(...defs) { for (const def of defs) { try { rmSync(def.marker); } catch {} } }
function cli(args, expectedStatus = 0) {
  const res = spawnSync(exe, args, { env, encoding: 'utf8', timeout: 30000 });
  assert.equal(res.status, expectedStatus, res.stderr + '\n' + res.stdout);
  return JSON.parse(res.stdout);
}

try {
  const base = { task: 'read only review', cwd: wsFallback, mode: 'read', wait_seconds: 20 };
  const off = call('run', { ...base, order: ['alpha', 'beta'] });
  assert.equal(off.status, 'failed');
  assert.equal(off.attempts.length, 1);
  assert.equal(off.full.autoFallback.enabled, false);
  assert.equal(off.full.autoFallback.used, 0);
  assert.equal(existsSync(beta.marker), false);
  assert.equal(off.attempts[0].fallback.gates.enabled, false);
  clear(alpha, beta, gamma);

  const on = call('run', { ...base, order: ['alpha', 'beta'], auto_fallback: true });
  assert.equal(on.status, 'succeeded', JSON.stringify(on));
  assert.equal(on.report, 'fallback ok');
  assert.equal(on.attempts.length, 2);
  assert.equal(on.attempts[0].adapter, 'alpha');
  assert.equal(on.attempts[0].status, 'failed');
  assert.equal(on.attempts[0].fallback.allowed, true);
  assert.equal(on.attempts[1].adapter, 'beta');
  assert.equal(on.attempts[1].status, 'ok');
  assert.equal(on.auto_fallback.enabled, true);
  assert.equal(on.auto_fallback.max, 1);
  assert.equal(on.auto_fallback.used, 1);
  assert.equal(on.full.autoFallback.events.length, 1);
  assert.equal(on.full.autoFallback.events[0].from.adapter, 'alpha');
  assert.equal(on.full.autoFallback.events[0].to.adapter, 'beta');
  assert.equal(on.full.result.adapter, 'beta');
  assert.equal(on.full.result.fallbackUsed, 1);
  assert.equal(existsSync(beta.marker), true);
  clear(alpha, beta, gamma);

  const capped = call('run', { ...base, order: ['alpha', 'gamma', 'beta'], auto_fallback: true, max_auto_fallbacks: 1 });
  assert.equal(capped.status, 'failed');
  assert.equal(capped.attempts.length, 2);
  assert.equal(capped.attempts[1].adapter, 'gamma');
  assert.equal(capped.attempts[1].fallback.allowed, false);
  assert.equal(capped.attempts[1].fallback.gates.budget, false);
  assert.equal(capped.auto_fallback.used, 1);
  assert.equal(existsSync(beta.marker), false);
  clear(alpha, beta, gamma);

  const two = call('run', { ...base, order: ['alpha', 'gamma', 'beta'], auto_fallback: true, max_auto_fallbacks: 2 });
  assert.equal(two.status, 'succeeded', JSON.stringify(two));
  assert.equal(two.attempts.length, 3);
  assert.equal(two.auto_fallback.used, 2);
  assert.equal(two.full.autoFallback.events.length, 2);
  assert.equal(existsSync(beta.marker), true);
  clear(alpha, beta, gamma);

  const policyOn = (() => { setConfig({ policy: { autoFallback: true, maxAutoFallbacks: 2 } }); return call('run', { ...base, order: ['alpha', 'beta'] }); })();
  setConfig();
  assert.equal(policyOn.status, 'succeeded', JSON.stringify(policyOn));
  assert.equal(policyOn.auto_fallback.used, 1);
  assert.equal(policyOn.auto_fallback.max, 2);
  clear(alpha, beta);

  const prompt = call('run', { ...base, order: ['promptonly', 'beta'], auto_fallback: true });
  assert.equal(prompt.status, 'failed');
  assert.equal(prompt.attempts.length, 1);
  assert.equal(prompt.attempts[0].fallback.allowed, false);
  assert.equal(prompt.attempts[0].fallback.gates.readIsolation, false);
  assert.equal(existsSync(beta.marker), false);
  clear(alpha, beta, gamma, promptOnly);

  const dirtyRun = call('run', { task: 'read only review', cwd: wsDirty, mode: 'read', wait_seconds: 20, order: ['dirty', 'dirtybeta'], auto_fallback: true });
  assert.equal(dirtyRun.status, 'failed');
  assert.equal(dirtyRun.attempts.length, 1);
  assert.equal(dirtyRun.attempts[0].fallback.allowed, false);
  assert.equal(dirtyRun.attempts[0].fallback.gates.evidenceClean, false);
  assert.equal(dirtyRun.error.kind, 'permission');
  assert.equal(existsSync(dirtyBeta.marker), false);
  clear(dirty, dirtyBeta);

  const deniedFallback = call('run', { ...base, order: ['deniedfail', 'beta'], auto_fallback: true });
  assert.equal(deniedFallback.status, 'failed');
  assert.equal(deniedFallback.attempts.length, 1);
  assert.equal(deniedFallback.attempts[0].fallback.allowed, false);
  assert.equal(deniedFallback.attempts[0].fallback.gates.noAccessBlock, false);
  assert.equal(existsSync(beta.marker), false);
  clear(deniedFail, beta);

  const accessRun = call('run', { ...base, order: ['needsaccess', 'beta'], auto_fallback: true });
  assert.equal(accessRun.status, 'failed');
  assert.equal(accessRun.attempts.length, 1);
  assert.equal(accessRun.attempts[0].fallback.allowed, false);
  assert.equal(accessRun.attempts[0].fallback.gates.noAccessBlock, false);
  assert.equal(existsSync(beta.marker), false);
  clear(needsAccess, beta);

  const truncatedRun = call('run', { ...base, order: ['truncated', 'beta'], auto_fallback: true });
  assert.equal(truncatedRun.status, 'failed');
  assert.equal(truncatedRun.attempts.length, 1);
  assert.equal(truncatedRun.attempts[0].fallback.allowed, false);
  assert.equal(truncatedRun.attempts[0].fallback.gates.outputComplete, false);
  assert.equal(existsSync(beta.marker), false);
  clear(truncated, beta);

  const skipped = call('run', { ...base, order: ['alpha', 'disabledbeta', 'beta'], auto_fallback: true });
  assert.equal(skipped.status, 'succeeded', JSON.stringify(skipped));
  assert.equal(skipped.attempts.length, 2);
  assert.equal(skipped.attempts[1].adapter, 'beta');
  assert.equal(skipped.auto_fallback.used, 1);
  assert.equal(skipped.full.autoFallback.events.length, 1);
  assert.equal(skipped.full.autoFallback.events[0].to.adapter, 'beta');
  assert.equal(existsSync(disabledBeta.marker), false);
  clear(alpha, beta, disabledBeta);

  const exhausted = call('run', { ...base, order: ['alpha', 'beta'], auto_fallback: true, max_attempts: 1 });
  assert.equal(exhausted.status, 'failed');
  assert.equal(exhausted.attempts.length, 1);
  assert.equal(exhausted.auto_fallback.used, 0);
  assert.equal(exhausted.full.autoFallback.events.length, 0);
  assert.equal(existsSync(beta.marker), false);
  clear(alpha, beta);

  const writeRun = call('run', { task: 'write task', cwd: wsFallback, mode: 'write', verify: ['exit /b 0'], wait_seconds: 20, order: ['alpha', 'beta'], auto_fallback: true });
  assert.equal(writeRun.status, 'failed');
  assert.equal(writeRun.attempts.length, 1);
  assert.equal(writeRun.attempts[0].fallback.allowed, false);
  assert.equal(writeRun.attempts[0].fallback.gates.enabled, false);
  assert.equal(existsSync(beta.marker), false);
  clear(alpha, beta, gamma);

  const cliRun = cli(['run', '--task', 'cli read only', '--cwd', wsFallback, '--mode', 'read', '--order', 'alpha,beta', '--auto-fallback']);
  assert.equal(cliRun.status, 'succeeded', JSON.stringify(cliRun));
  assert.equal(cliRun.result.adapter, 'beta');
  assert.equal(cliRun.autoFallback.used, 1);
  clear(alpha, beta, gamma);

  const requestFile = join(root, 'request.json');
  writeFileSync(requestFile, JSON.stringify({ task: 'request file', cwd: wsFallback, mode: 'read', order: ['alpha', 'beta'], autoFallback: true }));
  const cliNo = cli(['run', '--request-file', requestFile, '--no-auto-fallback'], 1);
  assert.equal(cliNo.status, 'failed');
  assert.equal(cliNo.attempts.length, 1);
  assert.equal(cliNo.autoFallback.enabled, false);
  clear(alpha, beta, gamma);

  const cliMax = cli(['run', '--task', 'cli cap', '--cwd', wsFallback, '--mode', 'read', '--order', 'alpha,gamma,beta', '--auto-fallback', '--max-auto-fallbacks', '2']);
  assert.equal(cliMax.status, 'succeeded', JSON.stringify(cliMax));
  assert.equal(cliMax.autoFallback.used, 2);
  assert.equal(cliMax.attempts.length, 3);
  const definitionFile = join(root, 'edit-agent.json');
  const editDefinition = { id: 'editcheck', label: 'Edit Check', transport: 'cli', command: [process.execPath, beta.file], stdin: 'prompt', capabilities: { read: true, write: true, readIsolation: 'sandbox' }, models: { write: ['test'], read: ['test'], smoke: ['test'] } };
  writeFileSync(definitionFile, JSON.stringify(editDefinition));
  cli(['agents', 'add', '--file', definitionFile, '--json']);
  let listed = cli(['agents', 'list', '--json']);
  assert.equal(listed.agents.find(agent => agent.id === 'editcheck').capabilities.readIsolation, 'sandbox');
  editDefinition.capabilities = { read: true, write: true };
  writeFileSync(definitionFile, JSON.stringify(editDefinition));
  cli(['agents', 'add', '--file', definitionFile, '--json']);
  listed = cli(['agents', 'list', '--json']);
  assert.equal(listed.agents.find(agent => agent.id === 'editcheck').capabilities.readIsolation, 'sandbox');

  console.log('PASS automatic fallback gates, events, policy default, budget caps, CLI/MCP flags, denial/truncation blocks, deferred handoff, readIsolation preservation');
} finally {
  rmSync(root, { recursive: true, force: true, maxRetries: 3 });
}
