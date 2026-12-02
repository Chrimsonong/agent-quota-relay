import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const testsDir = path.dirname(fileURLToPath(import.meta.url));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-read-access-'));
const workspace = path.join(home, 'workspace');
const rootA = path.join(home, 'root-a');
const rootB = path.join(home, 'root-b');
for (const dir of [workspace, rootA, rootB]) fs.mkdirSync(dir);
const secret = path.join(rootB, 'runtime-config.json');
fs.writeFileSync(secret, '{"redacted":true}\n');
const outsideFile = path.join(rootB, 'outside.md');
fs.writeFileSync(outsideFile, 'outside evidence\n');
const fixture = path.join(testsDir, 'fixtures', 'read-access-agent.mjs');

process.env.AGENT_BRIDGE_HOME = path.join(home, 'bridge');
process.env.AGENT_BRIDGE_REGISTRY = path.join(home, 'registry.json');
process.env.AGENT_BRIDGE_HOST = 'test';

const { saveAgentDefinition } = await import('../src/registry.mjs');
const { ADAPTERS, buildInvocation, parseInvocationOutput } = await import('../src/adapters.mjs');
const { loadConfig } = await import('../src/config.mjs');
const { runTask, formatRun } = await import('../src/runner.mjs');
const {
  addDirArgsForAdapter,
  canGrantReadRoots,
  collectRootInputs,
  denialsFromText,
  evaluateDenials,
  normalizeDenials,
  normalizeReadRoots,
  parseNeedsAccess,
} = await import('../src/access.mjs');

saveAgentDefinition({
  id: 'read-access-cli',
  label: 'Read access fixture',
  transport: 'cli',
  command: [process.execPath, fixture],
  stdin: 'prompt',
  models: { write: ['model-a'], read: ['model-a'], smoke: ['model-a'] },
  capabilities: { read: true, write: true },
  cli: {
    args: ['--mode', '{{mode}}', '--model', '{{model}}'],
    addDirArgs: ['--add-dir', '{{dir}}'],
    output: { profile: 'bridge-result-v1' },
  },
});
const config = loadConfig();

test.after(() => {
  fs.rmSync(home, { recursive: true, force: true });
});

function denial(pathValue) {
  return {
    tool_name: 'Read',
    tool_input: { file_path: pathValue },
    message: `Allow reading ${pathValue}?`,
    decision_reason_type: 'workingDir',
  };
}

test('read roots are canonicalized, deduplicated, bounded and hashed when files', () => {
  const valid = normalizeReadRoots([rootA, path.join(rootA, 'sub', '..'), secret], workspace);
  assert.equal(valid.ok, true);
  assert.equal(valid.roots.length, 2);
  assert.deepEqual(valid.roots.map((root) => root.kind), ['directory', 'file']);
  assert.equal(valid.roots[1].sensitive, true);
  assert.ok(valid.warnings.some((warning) => warning.includes('credentials')));
  const inputs = collectRootInputs(valid.roots);
  assert.equal(inputs[1].size, Buffer.byteLength('{"redacted":true}\n'));
  assert.match(inputs[1].sha256, /^[a-f0-9]{64}$/);

  assert.equal(normalizeReadRoots(['relative/path'], workspace).error.kind, 'input');
  assert.equal(normalizeReadRoots(['*.txt'], workspace).error.kind, 'input');
  assert.equal(normalizeReadRoots(['\\\\server\\share'], workspace).error.kind, 'input');
  assert.equal(normalizeReadRoots([path.parse(rootA).root], workspace).error.kind, 'input');
  assert.equal(normalizeReadRoots([os.homedir()], workspace).error.kind, 'input');
  assert.equal(normalizeReadRoots(Array(17).fill(rootA), workspace).error.kind, 'input');
  assert.equal(normalizeReadRoots([path.join(home, 'does-not-exist')], workspace).error.kind, 'input_missing');
});

test('denial details are parsed from CLI JSONL and fail closed in read mode', async () => {
  const record = denial(outsideFile);
  const stdout = `${JSON.stringify({
    type: 'result', subtype: 'success', is_error: false, result: 'partial report',
    session_id: 's1', total_credits: 0.01, permission_denials: [record],
  })}\n`;
  const result = await parseInvocationOutput('qoder', { stdout, stderr: '', code: 0, timedOut: false, durationMs: 10 });
  assert.equal(result.ok, true);
  assert.equal(result.meta.permissionDenials.count, 1);
  assert.equal(result.meta.permissionDenials.items[0].path, outsideFile);

  const roots = normalizeReadRoots([rootA], workspace).roots;
  const denied = evaluateDenials({ mode: 'read', denials: result.meta.permissionDenials, cwd: workspace, readRoots: roots });
  assert.equal(denied.ok, false);
  assert.equal(denied.error.kind, 'permission_denied');
  assert.deepEqual(denied.error.paths, [outsideFile]);
  assert.ok(denied.error.message.includes(outsideFile));

  const outsideWrite = evaluateDenials({ mode: 'write', denials: result.meta.permissionDenials, cwd: workspace, readRoots: roots });
  assert.equal(outsideWrite.ok, true);
  assert.ok(outsideWrite.warnings.some((warning) => warning.includes(outsideFile)));

  const insideWrite = evaluateDenials({
    mode: 'write', denials: normalizeDenials([denial(path.join(workspace, 'src', 'a.mjs'))]), cwd: workspace, readRoots: roots,
  });
  assert.equal(insideWrite.ok, false);
  assert.equal(insideWrite.error.kind, 'permission_denied');
  assert.equal(denialsFromText(stdout).items[0].reasonType, 'workingDir');
});

test('NEEDS_ACCESS lines are captured as explicit missing-path requests', () => {
  const text = ['report', 'NEEDS_ACCESS: D:\\chrome\\architecture.md', 'NEEDS_ACCESS: `D:/ScopeRecall/docs/overview.md`'].join('\n');
  assert.deepEqual(parseNeedsAccess(text), [
    'D:\\chrome\\architecture.md',
    'D:/ScopeRecall/docs/overview.md',
  ]);
});

test('adapter argv snapshots inject read roots before the prompt and skip unsafe adapters', () => {
  const roots = normalizeReadRoots([rootA, secret], workspace).roots;
  assert.deepEqual(addDirArgsForAdapter(ADAPTERS.qoder, roots), ['--add-dir', rootA, '--add-dir', rootB]);
  assert.deepEqual(addDirArgsForAdapter(ADAPTERS.codebuddy, roots), ['--add-dir', rootA, rootB]);
  assert.deepEqual(addDirArgsForAdapter(ADAPTERS.copilot, roots), ['--add-dir', rootA, '--add-dir', rootB]);
  assert.deepEqual(addDirArgsForAdapter(ADAPTERS.trae, roots), []);
  assert.equal(canGrantReadRoots(ADAPTERS.copilot, 'cli', roots), true);
  assert.equal(canGrantReadRoots(ADAPTERS.copilot, 'cli', roots, 'write'), false);
  assert.equal(canGrantReadRoots(ADAPTERS.trae, 'cli', roots), false);
  assert.equal(canGrantReadRoots(ADAPTERS.copilot, 'acp', roots, 'write'), true);

  const invocation = buildInvocation('read-access-cli', {
    config, mode: 'read', model: 'model-a', cwd: workspace, prompt: 'review', readRoots: roots,
  });
  assert.deepEqual(invocation.args, [
    fixture, '--add-dir', rootA, '--add-dir', rootB, '--mode', 'read', '--model', 'model-a',
  ]);
});

test('a read-mode denial turns an otherwise successful run into a failure', async () => {
  process.env.FAKE_DENIALS = JSON.stringify([denial(outsideFile)]);
  try {
    const run = await runTask({
      id: 'read-access-denial', adapter: 'read-access-cli', mode: 'read', task: 'review',
      cwd: workspace, readRoots: [rootA], force: true, maxAttempts: 1,
    });
    assert.equal(run.status, 'failed');
    assert.equal(run.error.kind, 'permission_denied');
    assert.deepEqual(run.error.paths, [outsideFile]);
    assert.equal(run.diagnostics.permissionDenials.count, 1);
    assert.match(formatRun(run), /Access:/);
    assert.ok(formatRun(run).includes(outsideFile));
  } finally {
    delete process.env.FAKE_DENIALS;
  }
});

test('NEEDS_ACCESS from the delegated agent fails the run with the requested path', async () => {
  process.env.FAKE_TEXT = `partial report\nNEEDS_ACCESS: ${outsideFile}`;
  try {
    const run = await runTask({
      id: 'read-access-needs', adapter: 'read-access-cli', mode: 'read', task: 'review',
      cwd: workspace, readRoots: [rootA], force: true, maxAttempts: 1,
    });
    assert.equal(run.status, 'failed');
    assert.equal(run.error.kind, 'needs_access');
    assert.deepEqual(run.diagnostics.needsAccess, [outsideFile]);
  } finally {
    delete process.env.FAKE_TEXT;
  }
});

test('write-mode denials outside the workspace are warnings, not failures', async () => {
  fs.writeFileSync(path.join(workspace, 'verify.mjs'), 'process.exit(0);\n');
  process.env.FAKE_DENIALS = JSON.stringify([denial(outsideFile)]);
  try {
    const run = await runTask({
      id: 'read-access-write', adapter: 'read-access-cli', mode: 'write', task: 'edit a file',
      cwd: workspace, verify: ['node verify.mjs'], force: true, maxAttempts: 1,
    });
    assert.equal(run.status, 'succeeded', run.error?.message);
    assert.equal(run.diagnostics.permissionDenials.count, 1);
    assert.ok(run.diagnostics.warnings.some((warning) => warning.includes(outsideFile)));
  } finally {
    delete process.env.FAKE_DENIALS;
  }
});

test('adapters that cannot grant read-only roots are skipped before launch', async () => {
  const run = await runTask({
    id: 'read-access-trae', adapter: 'trae', mode: 'read', task: 'review',
    cwd: workspace, readRoots: [rootA], force: true, maxAttempts: 1,
  });
  assert.ok(run.skipped.some((entry) => entry.adapter === 'trae' && entry.reason === 'read_roots_unsupported'));
  assert.equal(run.status, 'failed');
  assert.equal(run.error.kind, 'no_adapter');

  const writeRun = await runTask({
    id: 'read-access-cli-write', adapter: 'read-access-cli', mode: 'write', task: 'edit a file',
    cwd: workspace, readRoots: [rootA], verify: ['node --version'], force: true, maxAttempts: 1,
  });
  assert.ok(writeRun.skipped.some((entry) => entry.adapter === 'read-access-cli' && entry.reason === 'read_roots_unsupported'));
  assert.equal(writeRun.error.kind, 'no_adapter');
});
