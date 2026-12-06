import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { decideAcpPermission } from '../src/workspace-permission.mjs';

const TEMP_DIRS = [];
function tempDir(prefix = 'ab-permission-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  TEMP_DIRS.push(dir);
  return dir;
}

function options({ allow = true, reject = true, always = true } = {}) {
  const values = [];
  if (allow) values.push({ optionId: 'once', kind: 'allow_once' });
  if (always) values.push({ optionId: 'always', kind: 'allow_always' });
  if (reject) values.push({ optionId: 'reject', kind: 'reject_once' });
  return values;
}

function request({ toolCall, sessionId = 'ses_1', choices = options() } = {}) {
  return {
    jsonrpc: '2.0',
    id: 10,
    method: 'session/request_permission',
    params: { sessionId, toolCall, options: choices },
  };
}

function decide(root, toolCall, extra = {}) {
  return decideAcpPermission({
    request: request({ toolCall, ...extra }),
    workspaceRoot: root,
    mode: extra.mode || 'write',
    activeSessionId: 'ses_1',
    readRoots: extra.readRoots || [],
  });
}

test.after(() => {
  for (const dir of TEMP_DIRS) fs.rmSync(dir, { recursive: true, force: true });
});

test('workspace read and write requests select allow_once even when allow_always is offered', () => {
  const root = tempDir();
  const read = decide(root, { toolCallId: 'r1', kind: 'read', rawInput: { path: 'src/a.mjs' } });
  assert.equal(read.audit.decision, 'allowed');
  assert.equal(read.audit.reason, 'workspace-read');
  assert.deepEqual(read.response, { outcome: { outcome: 'selected', optionId: 'once' } });

  const edit = decide(root, { toolCallId: 'e1', kind: 'edit', locations: [{ path: 'src/a.mjs' }] });
  assert.equal(edit.audit.decision, 'allowed');
  assert.equal(edit.audit.reason, 'workspace-edit');
  assert.equal(edit.response.outcome.optionId, 'once');
});

test('read mode rejects edits and unknown tool kinds are never inferred from titles', () => {
  const root = tempDir();
  const edit = decide(root, { toolCallId: 'e1', kind: 'edit', rawInput: { path: 'a.txt' } }, { mode: 'read' });
  assert.equal(edit.audit.decision, 'rejected');
  assert.equal(edit.audit.reason, 'read-only');

  const unknown = decide(root, { toolCallId: 'u1', kind: 'other', title: 'read file', rawInput: { path: 'a.txt' } });
  assert.equal(unknown.audit.decision, 'rejected');
  assert.equal(unknown.audit.reason, 'unknown-tool');
});

test('outside paths, sibling prefixes, wildcards and expanded paths are rejected', () => {
  const parent = tempDir();
  const root = path.join(parent, 'workspace');
  const sibling = path.join(parent, 'workspace-evil');
  fs.mkdirSync(root);
  fs.mkdirSync(sibling);
  const cases = [
    path.join(sibling, 'a.txt'),
    '../workspace-evil/a.txt',
    '*.txt',
    '%TEMP%\\a.txt',
    '$HOME/a.txt',
    '\\\\server\\share\\a.txt',
    ' inside.txt ',
  ];
  for (const candidate of cases) {
    const decision = decide(root, { toolCallId: 'x', kind: 'read', rawInput: { path: candidate } });
    assert.equal(decision.audit.decision, 'rejected', candidate);
    assert.notEqual(decision.audit.reason, 'workspace-read', candidate);
  }
  if (process.platform === 'win32') {
    const driveRelative = decide(root, { toolCallId: 'x', kind: 'read', rawInput: { path: 'C:secret.txt' } });
    assert.equal(driveRelative.audit.reason, 'ambiguous-drive-path');
    const foreign = decide(root, { toolCallId: 'x', kind: 'read', rawInput: { path: 'Z:\\secret.txt' } });
    // A read on another drive is no longer refused by the drive check alone; it
    // must still be rejected because no read root grants it.
    assert.equal(foreign.audit.decision, 'rejected');
    assert.notEqual(foreign.audit.reason, 'workspace-read');
  }
});

test('path list keys validate string arrays instead of silently dropping them', () => {
  const root = tempDir();
  for (const key of ['paths', 'files', 'directories', 'resources']) {
    const decision = decide(root, { toolCallId: 'x', kind: 'read', rawInput: { [key]: ['../outside.txt'] } });
    assert.equal(decision.audit.decision, 'rejected', key);
    assert.equal(decision.audit.reason, 'outside-workspace', key);
  }
  const mixed = decide(root, {
    toolCallId: 'x', kind: 'read', rawInput: { path: 'inside.txt', files: ['../outside.txt'] },
  });
  assert.equal(mixed.audit.decision, 'rejected');
  assert.equal(mixed.audit.reason, 'outside-workspace');
});

test('nearest existing ancestor catches symlink and junction escapes', () => {
  const parent = tempDir();
  const root = path.join(parent, 'workspace');
  const outside = path.join(parent, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  const link = path.join(root, 'link');
  try {
    fs.symlinkSync(outside, link, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (error) {
    if (error?.code === 'EPERM' || error?.code === 'EACCES') {
      test.skip('symlink creation is not permitted for this user');
      return;
    }
    throw error;
  }
  const decision = decide(root, { toolCallId: 'x', kind: 'edit', rawInput: { path: 'link/new/secret.txt' } });
  assert.equal(decision.audit.decision, 'rejected');
  assert.equal(decision.audit.reason, 'outside-workspace');
});

test('terminal requests require one concrete workspace-local cwd', () => {
  const parent = tempDir();
  const root = path.join(parent, 'workspace');
  const outside = path.join(parent, 'outside');
  fs.mkdirSync(root);
  fs.mkdirSync(outside);
  const allowed = decide(root, {
    toolCallId: 't1', kind: 'execute', rawInput: { command: 'node --version', cwd: '.' },
  });
  assert.equal(allowed.audit.decision, 'allowed');
  assert.equal(allowed.audit.reason, 'workspace-terminal');

  const missing = decide(root, { toolCallId: 't2', kind: 'execute', rawInput: { command: 'node --version' } });
  assert.equal(missing.audit.reason, 'terminal-directory-unknown');
  const outsideDecision = decide(root, { toolCallId: 't3', kind: 'execute', rawInput: { command: 'node --version', cwd: outside } });
  assert.equal(outsideDecision.audit.reason, 'outside-workspace');
  const ambiguous = decide(root, {
    toolCallId: 't4', kind: 'execute', rawInput: { command: 'node --version', cwd: '.', workdir: 'src' },
  });
  assert.equal(ambiguous.audit.reason, 'terminal-directory-ambiguous');
});

test('read mode rejects terminal requests even when cwd is inside the workspace', () => {
  const root = tempDir();
  const decision = decide(root, {
    toolCallId: 't-read', kind: 'execute', rawInput: { command: 'node --version', cwd: '.' },
  }, { mode: 'read' });
  assert.equal(decision.audit.decision, 'rejected');
  assert.equal(decision.audit.reason, 'read-only');
});

test('wrong sessions, missing paths and ambiguous allow options fail closed', () => {
  const root = tempDir();
  const wrongSession = decideAcpPermission({
    request: request({ toolCall: { toolCallId: 'r', kind: 'read', rawInput: { path: 'a.txt' } }, sessionId: 'other' }),
    workspaceRoot: root,
    activeSessionId: 'ses_1',
  });
  assert.equal(wrongSession.audit.reason, 'wrong-session');

  const missingPath = decide(root, { toolCallId: 'r', kind: 'read', rawInput: { command: 'cat a.txt' } });
  assert.equal(missingPath.audit.reason, 'path-unknown');

  const duplicateAllow = decide(root, { toolCallId: 'r', kind: 'read', rawInput: { path: 'a.txt' } }, {
    choices: [
      { optionId: 'one', kind: 'allow_once' },
      { optionId: 'two', kind: 'allow_once' },
      { optionId: 'reject', kind: 'reject_once' },
    ],
  });
  assert.equal(duplicateAllow.audit.decision, 'rejected');
  assert.equal(duplicateAllow.audit.reason, 'ambiguous-allow-options');
});

test('missing reject option returns cancelled rather than inventing a selection', () => {
  const root = tempDir();
  const decision = decide(root, { toolCallId: 'r', kind: 'read', rawInput: { path: '../outside.txt' } }, {
    choices: options({ reject: false }),
  });
  assert.equal(decision.audit.decision, 'cancelled');
  assert.deepEqual(decision.response, { outcome: { outcome: 'cancelled' } });
});

test('read roots allow reads outside the workspace but never edits or terminal work', () => {
  const parent = tempDir();
  const root = path.join(parent, 'workspace');
  const readRoot = path.join(parent, 'docs');
  fs.mkdirSync(root);
  fs.mkdirSync(readRoot);
  const document = path.join(readRoot, 'architecture.md');
  fs.writeFileSync(document, '# notes\n');
  const extra = { readRoots: [readRoot] };

  const read = decide(root, { toolCallId: 'r1', kind: 'read', rawInput: { path: document } }, extra);
  assert.equal(read.audit.decision, 'allowed');
  assert.equal(read.audit.reason, 'read-root');

  const edit = decide(root, { toolCallId: 'e1', kind: 'edit', rawInput: { path: document } }, extra);
  assert.equal(edit.audit.decision, 'rejected');
  assert.equal(edit.audit.reason, 'outside-workspace');

  const terminal = decide(root, { toolCallId: 't1', kind: 'terminal', rawInput: { command: 'ls', cwd: readRoot } }, extra);
  assert.equal(terminal.audit.decision, 'rejected');
  assert.equal(terminal.audit.reason, 'outside-workspace');

  const unknown = decide(root, { toolCallId: 'r2', kind: 'read', rawInput: { path: path.join(parent, 'other', 'x.md') } }, extra);
  assert.equal(unknown.audit.decision, 'rejected');
});
