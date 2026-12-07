import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runCommandCapture } from '../src/util.mjs';

test('Windows verification preserves quotes around a script path with spaces', {
  skip: process.platform !== 'win32',
}, async (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-verify-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'check result.mjs'), 'console.log("verified")\n');
  const result = await runCommandCapture('node "check result.mjs"', { cwd, timeoutMs: 10_000 });
  assert.equal(result.code, 0, result.stderr);
  assert.equal(result.stdout.trim(), 'verified');
});
