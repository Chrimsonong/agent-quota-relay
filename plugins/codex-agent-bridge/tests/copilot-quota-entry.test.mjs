import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../bin/agent-bridge.mjs', import.meta.url));

test('quota compares local identity before a metadata-only query and sanitizes failures', (t) => {
  const state = fs.mkdtempSync(path.join(os.tmpdir(), 'abr-quota-'));
  t.after(() => fs.rmSync(state, { recursive: true, force: true }));
  const sdk = path.join(state, 'copilot-sdk', 'node_modules', '@microsoft', 'copilot-sdk');
  fs.mkdirSync(sdk, { recursive: true });
  fs.writeFileSync(path.join(sdk, 'package.json'), '{"main":"index.cjs"}');
  fs.writeFileSync(path.join(sdk, 'index.cjs'), `
    const fs = require('node:fs');
    const path = require('node:path');
    const audit = (event) => fs.appendFileSync(path.join(process.env.AGENT_BRIDGE_HOME, 'audit'), event + '\\n');
    exports.RuntimeConnection = { forInProcess: () => ({}) };
    exports.CopilotClient = class {
      constructor(options) {
        if (options.mode !== 'empty') throw new Error('unexpected mode');
      }
      async start() {
        if (process.env.GH_TOKEN || process.env.COPILOT_GITHUB_TOKEN) throw new Error('unexpected credential');
        audit('start');
      }
      async getAuthStatus() {
        audit('auth');
        return { isAuthenticated: true, login: 'local-user', authType: 'gh-cli' };
      }
      async stop() { audit('stop'); }
      rpc = { account: { async getQuota() {
        audit('quota');
        if (process.env.QUOTA_TEST_FAIL) throw new Error('private provider details');
        return { quotaSnapshots: { premium_interactions: { entitlementRequests: 5, usedRequests: 5, remainingPercentage: 0 } } };
      } } };
    };
  `);

  function invoke(login, fail = '') {
    const result = spawnSync(process.execPath, [cli, 'quota', '--login', login, '--json'], {
      encoding: 'utf8',
      timeout: 5000,
      env: { ...process.env, AGENT_BRIDGE_HOME: state, GH_TOKEN: 'fake-gh-token', QUOTA_TEST_FAIL: fail },
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  }

  const auditPath = path.join(state, 'audit');
  assert.equal(invoke('different-user').reason, 'account-mismatch');
  assert.equal(fs.readFileSync(auditPath, 'utf8'), 'start\nauth\nstop\n');
  const snapshot = invoke('LOCAL-USER');
  assert.equal(snapshot.status, 'available');
  assert.equal(snapshot.authSource, 'gh-cli');
  assert.equal(snapshot.entitlements[0].remainingPercentage, 0);
  assert.equal(fs.readFileSync(auditPath, 'utf8'), 'start\nauth\nstop\nstart\nauth\nquota\nstop\n');
  const failure = invoke('local-user', 'yes');
  assert.equal(failure.status, 'unknown');
  assert.equal(failure.reason, 'sdk-error');
  assert.doesNotMatch(JSON.stringify(failure), /private provider details|local-user|fake-gh-token/);
});
