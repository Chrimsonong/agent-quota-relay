import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const execFileP = promisify(execFile);

const { normalizeStage, checkStageBaseline } = await import('../src/stage.mjs');

// ---------------------------------------------------------------------------
// Offline Git sandbox: every repository lives in a temp dir with an isolated
// identity and config, so the host's Git setup cannot affect results.
// ---------------------------------------------------------------------------

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'stage-test-'));
const GIT_ENV = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_CONFIG_GLOBAL: path.join(TMP_ROOT, 'gitconfig'),
  GIT_AUTHOR_NAME: 'Stage Test',
  GIT_AUTHOR_EMAIL: 'stage-test@example.invalid',
  GIT_COMMITTER_NAME: 'Stage Test',
  GIT_COMMITTER_EMAIL: 'stage-test@example.invalid',
};
fs.writeFileSync(
  GIT_ENV.GIT_CONFIG_GLOBAL,
  '[init]\n\tdefaultBranch = main\n[commit]\n\tgpgsign = false\n[core]\n\tautocrlf = false\n',
  'utf8',
);

test.after(() => {
  fs.rmSync(TMP_ROOT, { recursive: true, force: true, maxRetries: 3 });
});

async function git(args, cwd) {
  const { stdout } = await execFileP('git', args, { cwd, env: GIT_ENV, windowsHide: true });
  return stdout;
}

let gitAvailable = true;
try {
  await git(['--version']);
} catch {
  gitAvailable = false;
}
const gitTest = gitAvailable ? test : test.skip;

/** Create a repo with one tracked file committed; returns {dir, head}. */
async function initRepoWithCommit() {
  const dir = fs.mkdtempSync(path.join(TMP_ROOT, 'repo-'));
  await git(['init'], dir);
  fs.writeFileSync(path.join(dir, 'file.txt'), 'one\n', 'utf8');
  await git(['add', '.'], dir);
  await git(['commit', '-m', 'c1'], dir);
  const head = (await git(['rev-parse', 'HEAD'], dir)).trim();
  return { dir, head };
}

function gitDirOf(dir) {
  return path.join(dir, '.git');
}

// ---------------------------------------------------------------------------
// normalizeStage
// ---------------------------------------------------------------------------

test('normalizeStage: undefined means no stage mode', () => {
  assert.equal(normalizeStage(undefined), undefined);
});

test('normalizeStage: valid metadata returns a fresh normalized object', () => {
  const baseline40 = 'a'.repeat(40);
  const baseline64 = 'b'.repeat(64);
  const raw = { id: 'stage-1', baseline: baseline40, handoff: 'resume from here' };
  const out = normalizeStage(raw);
  assert.notEqual(out, raw);
  assert.deepEqual(out, { id: 'stage-1', baseline: baseline40, handoff: 'resume from here' });
  assert.deepEqual(normalizeStage({ id: 'A._-9', baseline: baseline64 }), {
    id: 'A._-9',
    baseline: baseline64,
  });
  // explicit undefined handoff counts as absent
  assert.deepEqual(
    normalizeStage({ id: 's', baseline: baseline40, handoff: undefined }),
    { id: 's', baseline: baseline40 },
  );
});

test('normalizeStage: invalid metadata rejected', () => {
  const h40 = 'a'.repeat(40);
  const cases = [
    [null, /plain object/],
    ['stage', /plain object/],
    [42, /plain object/],
    [[], /plain object/],
    [{}, /id/],
    [{ id: 's' }, /baseline/],
    [{ id: '', baseline: h40 }, /id/],
    [{ id: 'x'.repeat(81), baseline: h40 }, /id/],
    [{ id: 'bad id!', baseline: h40 }, /id/],
    [{ id: 'bad/slash', baseline: h40 }, /id/],
    [{ id: 'ok', baseline: 'A'.repeat(40) }, /baseline/],
    [{ id: 'ok', baseline: 'a'.repeat(39) }, /baseline/],
    [{ id: 'ok', baseline: 'a'.repeat(41) }, /baseline/],
    [{ id: 'ok', baseline: 'a'.repeat(63) }, /baseline/],
    [{ id: 'ok', baseline: 'a'.repeat(65) }, /baseline/],
    [{ id: 'ok', baseline: 'z'.repeat(40) }, /baseline/],
    [{ id: 'ok', baseline: h40, extra: 1 }, /unknown field/],
    [{ id: 'ok', baseline: h40, handoff: ' padded' }, /trimmed/],
    [{ id: 'ok', baseline: h40, handoff: 'padded ' }, /trimmed/],
    [{ id: 'ok', baseline: h40, handoff: 'x'.repeat(4001) }, /4000/],
    [{ id: 'ok', baseline: h40, handoff: 5 }, /handoff/],
  ];
  for (const [input, re] of cases) {
    assert.throws(() => normalizeStage(input), re, JSON.stringify(input));
  }
});

// ---------------------------------------------------------------------------
// checkStageBaseline
// ---------------------------------------------------------------------------

test('checkStageBaseline: undefined stage is a no-op even outside a repository', async () => {
  const result = await checkStageBaseline(path.join(TMP_ROOT, 'does-not-exist'), undefined);
  assert.deepEqual(result, { checked: false });
});

gitTest('checkStageBaseline: clean checkpoint at matching HEAD passes', async () => {
  const { dir, head } = await initRepoWithCommit();
  const result = await checkStageBaseline(dir, { id: 'stage-1', baseline: head });
  assert.deepEqual(result, { checked: true, id: 'stage-1', head });
});

gitTest('checkStageBaseline: untracked file makes the tree dirty', async () => {
  const { dir, head } = await initRepoWithCommit();
  fs.writeFileSync(path.join(dir, 'untracked.txt'), 'stray\n', 'utf8');
  await assert.rejects(
    checkStageBaseline(dir, { id: 'stage-1', baseline: head }),
    /not clean/,
  );
});

gitTest('checkStageBaseline: modified tracked file makes the tree dirty', async () => {
  const { dir, head } = await initRepoWithCommit();
  fs.writeFileSync(path.join(dir, 'file.txt'), 'changed\n', 'utf8');
  await assert.rejects(
    checkStageBaseline(dir, { id: 'stage-1', baseline: head }),
    /not clean/,
  );
});

gitTest('checkStageBaseline: wrong HEAD is rejected', async () => {
  const { dir, head } = await initRepoWithCommit();
  fs.writeFileSync(path.join(dir, 'file.txt'), 'two\n', 'utf8');
  await git(['add', '.'], dir);
  await git(['commit', '-m', 'c2'], dir);
  await assert.rejects(
    checkStageBaseline(dir, { id: 'stage-1', baseline: head }),
    /does not match stage\.baseline/,
  );
});

gitTest('checkStageBaseline: cwd below the repository root is rejected', async () => {
  const { dir, head } = await initRepoWithCommit();
  const sub = path.join(dir, 'sub');
  fs.mkdirSync(sub);
  await assert.rejects(
    checkStageBaseline(sub, { id: 'stage-1', baseline: head }),
    /repository root/,
  );
});

gitTest('checkStageBaseline: non-repository cwd fails closed', async () => {
  const plain = fs.mkdtempSync(path.join(TMP_ROOT, 'plain-'));
  await assert.rejects(
    checkStageBaseline(plain, { id: 'stage-1', baseline: 'a'.repeat(40) }),
    /not a git repository/,
  );
});

gitTest('checkStageBaseline: bare repository fails closed', async () => {
  const bare = path.join(TMP_ROOT, 'bare.git');
  await git(['init', '--bare', bare]);
  await assert.rejects(
    checkStageBaseline(bare, { id: 'stage-1', baseline: 'a'.repeat(40) }),
    /failed/,
  );
});

gitTest('checkStageBaseline: nonexistent cwd fails closed', async () => {
  await assert.rejects(
    checkStageBaseline(path.join(TMP_ROOT, 'missing-dir'), { id: 'stage-1', baseline: 'a'.repeat(40) }),
    /failed|not accessible/,
  );
});

gitTest('checkStageBaseline: interrupted merge is detected', async () => {
  const { dir, head } = await initRepoWithCommit();
  // Simulate a merge left in progress by writing the marker Git itself
  // writes when a merge stops short; no Git mutation commands are run.
  fs.writeFileSync(path.join(gitDirOf(dir), 'MERGE_HEAD'), `${head}\n`, 'utf8');
  await assert.rejects(
    checkStageBaseline(dir, { id: 'stage-1', baseline: head }),
    /merge/,
  );
});

gitTest('checkStageBaseline: interrupted rebase is detected', async () => {
  const { dir, head } = await initRepoWithCommit();
  fs.mkdirSync(path.join(gitDirOf(dir), 'rebase-merge'));
  fs.writeFileSync(path.join(gitDirOf(dir), 'rebase-merge', 'head-name'), 'refs/heads/main\n', 'utf8');
  await assert.rejects(
    checkStageBaseline(dir, { id: 'stage-1', baseline: head }),
    /rebase/,
  );
});

gitTest('checkStageBaseline: a linked checkout can retry while the original checkout has a sequencer marker', async () => {
  const { dir, head } = await initRepoWithCommit();
  const retry = path.join(TMP_ROOT, path.basename(dir) + '-retry');
  await git(['worktree', 'add', '--detach', retry, head], dir);
  fs.mkdirSync(path.join(gitDirOf(dir), 'sequencer'));
  const stage = { id: 'retry', baseline: head };
  await assert.rejects(checkStageBaseline(dir, stage), /sequencer/);
  assert.deepEqual(await checkStageBaseline(retry, stage), { checked: true, id: 'retry', head });
});

gitTest('checkStageBaseline: interrupted cherry-pick and revert sequencer are detected', async () => {
  const { dir, head } = await initRepoWithCommit();
  fs.writeFileSync(path.join(gitDirOf(dir), 'CHERRY_PICK_HEAD'), `${head}\n`, 'utf8');
  await assert.rejects(
    checkStageBaseline(dir, { id: 'stage-1', baseline: head }),
    /cherry-pick/,
  );

  const { dir: dir2, head: head2 } = await initRepoWithCommit();
  fs.mkdirSync(path.join(gitDirOf(dir2), 'sequencer'));
  fs.writeFileSync(path.join(gitDirOf(dir2), 'REVERT_HEAD'), `${head2}\n`, 'utf8');
  await assert.rejects(
    checkStageBaseline(dir2, { id: 'stage-2', baseline: head2 }),
    /revert|sequencer/,
  );
});
