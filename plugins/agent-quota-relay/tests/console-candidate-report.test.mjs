import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ab-console-report-'));
const runsDir = path.join(root, 'runs');
process.env.AGENT_BRIDGE_HOME = root;
process.env.CODEX_HOME = path.join(root, '.codex');
process.env.AGENT_BRIDGE_REGISTRY = path.join(root, 'registry.json');

const { readConsoleRun, recentConsoleRuns, recommendFromRuns } = await import('../server/console-history.mjs');

function writeRun(id, run) {
  fs.mkdirSync(path.join(runsDir, id), { recursive: true });
  fs.writeFileSync(path.join(runsDir, id, 'run.json'), JSON.stringify({ id, ...run }), 'utf8');
}

test.after(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

writeRun('2026-06-01-run-failed', {
  status: 'failed',
  createdAt: '2026-06-01T10:00:00.000Z',
  updatedAt: '2026-06-01T10:05:00.000Z',
  request: { mode: 'write' },
  error: { kind: 'task' },
  result: { adapter: 'copilot', model: 'c-model' },
  attempts: [
    {
      adapter: 'qoder', model: 'q-model', status: 'failed', durationMs: 1200,
      verify: [{ command: 'a', ok: true }, { command: 'b', ok: false }],
      error: { kind: 'task' },
      result: { ok: false, text: '候选失败详情 candidate failure details' },
    },
    {
      adapter: 'copilot', model: 'c-model', status: 'ok', durationMs: 800,
      verify: [{ command: 'a', ok: true }],
      error: null,
      result: { ok: true, text: 'winner text' },
    },
  ],
});

writeRun('2026-06-02-run-legacy', {
  status: 'failed',
  createdAt: '2026-06-02T10:00:00.000Z',
  updatedAt: '2026-06-02T10:01:00.000Z',
  request: { mode: 'read' },
  error: { kind: 'permission_denied' },
  attempts: [
    { adapter: 'claude', model: 'sonnet', status: 'failed', error: { kind: 'permission_denied' } },
    { adapter: 'claude', model: 'sonnet', status: 'failed', error: { kind: 'permission_denied' }, result: { ok: false, text: '   ' } },
    { adapter: 'claude', model: 'sonnet', status: 'failed', error: { kind: 'permission_denied' }, result: { ok: false, text: 42 } },
  ],
});

writeRun('2026-06-03-run-long', {
  status: 'failed',
  createdAt: '2026-06-03T10:00:00.000Z',
  updatedAt: '2026-06-03T10:00:10.000Z',
  request: { mode: 'write' },
  attempts: [
    {
      adapter: 'qoder', model: 'q-model', status: 'failed', durationMs: 300,
      error: { kind: 'timeout' },
      result: { ok: false, text: 'x'.repeat(25_000) },
    },
  ],
});

for (const [index, id] of ['2026-12-01-run-ok-a', '2026-12-01-run-ok-b', '2026-12-01-run-ok-c'].entries()) {
  writeRun(id, {
    status: 'succeeded',
    createdAt: `2026-12-01T0${index}:00:00.000Z`,
    updatedAt: `2026-12-01T0${index}:10:00.000Z`,
    request: { mode: 'read' },
    result: { adapter: 'qoder', model: 'q1' },
    attempts: [
      {
        adapter: 'qoder', model: 'q1', status: 'ok', durationMs: 1000 + index,
        verify: [], error: null, result: { ok: true, text: 'review ok' },
      },
    ],
  });
}

test('failed run details return candidateReport for failed attempts with text only', async () => {
  const detail = await readConsoleRun('2026-06-01-run-failed');
  assert.equal(detail.status, 'failed');
  assert.equal(detail.attempts[0].status, 'failed');
  assert.equal(detail.attempts[0].hasCandidateReport, true);
  assert.equal(detail.attempts[0].candidateReport, '候选失败详情 candidate failure details');
  assert.deepEqual(detail.attempts[0].verification, { passed: 1, total: 2 });
  assert.equal(detail.attempts[1].status, 'ok');
  assert.equal(detail.attempts[1].hasCandidateReport, false);
  assert.equal('candidateReport' in detail.attempts[1], false);
});

test('recent summaries expose hasCandidateReport but never candidate bodies', async () => {
  const runs = await recentConsoleRuns();
  const run = runs.find((item) => item.id === '2026-06-01-run-failed');
  assert.ok(run);
  assert.equal(run.status, 'failed');
  assert.deepEqual(run.attempts[0].verification, { passed: 1, total: 2 });
  assert.equal(run.attempts[0].hasCandidateReport, true);
  assert.equal(run.attempts[1].hasCandidateReport, false);
  for (const attempt of run.attempts) assert.equal('candidateReport' in attempt, false);
  const serialized = JSON.stringify(runs);
  assert.equal(serialized.includes('candidate failure details'), false);
  assert.equal(serialized.includes('winner text'), false);
  assert.equal(serialized.includes('review ok'), false);
});

test('legacy records keep permission_denied and never report empty text', async () => {
  const detail = await readConsoleRun('2026-06-02-run-legacy');
  assert.equal(detail.errorKind, 'permission_denied');
  assert.equal(detail.attempts.length, 3);
  for (const attempt of detail.attempts) {
    assert.equal(attempt.errorKind, 'permission_denied');
    assert.equal(attempt.hasCandidateReport, false);
    assert.equal('candidateReport' in attempt, false);
  }
});

test('candidate reports are capped at the stored inline text limit', async () => {
  const detail = await readConsoleRun('2026-06-03-run-long');
  assert.equal(detail.attempts[0].hasCandidateReport, true);
  assert.equal(detail.attempts[0].candidateReport.length, 20_000);
  assert.equal(detail.attempts[0].candidateReport.startsWith('xxxx'), true);
  const runs = await recentConsoleRuns();
  const run = runs.find((item) => item.id === '2026-06-03-run-long');
  assert.equal(run.attempts[0].hasCandidateReport, true);
  assert.equal('candidateReport' in run.attempts[0], false);
});

test('recommendations keep their previous shape and criteria', async () => {
  const runs = await recentConsoleRuns();
  const recommendation = recommendFromRuns(runs, [{ id: 'qoder', ready: true, capabilities: { read: true } }], 'read');
  assert.ok(recommendation);
  assert.equal(recommendation.adapter, 'qoder');
  assert.equal(recommendation.model, 'q1');
  assert.equal(recommendation.samples, 3);
  assert.equal(recommendation.passed, 3);
  assert.equal(recommendation.medianMs, 1001);
  assert.match(recommendation.reason, /本主控近 30 天同类任务/);
});
