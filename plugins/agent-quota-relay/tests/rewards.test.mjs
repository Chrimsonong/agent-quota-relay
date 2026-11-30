import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  REWARD_IDS,
  clearRewardConfirmation,
  confirmReward,
  getRewardsView,
  loadRewardsState,
  localDay,
  pendingRewardPlatforms,
  saveReminderSettings,
} from '../src/rewards.mjs';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'abr-rewards-'));
const stateFile = path.join(root, 'rewards.json');
const original = process.env.AGENT_BRIDGE_REWARDS_FILE;
process.env.AGENT_BRIDGE_REWARDS_FILE = stateFile;

test.after(() => {
  if (original === undefined) delete process.env.AGENT_BRIDGE_REWARDS_FILE;
  else process.env.AGENT_BRIDGE_REWARDS_FILE = original;
  fs.rmSync(root, { recursive: true, force: true });
});

test('official reward matrix contains only fixed first-party entry points', async () => {
  const view = await getRewardsView();
  assert.deepEqual(view.items.map((item) => item.id), REWARD_IDS);
  assert.deepEqual(view.items.map((item) => item.protocol), ['workbuddy://home', 'trae-cn://', 'qoder-cn://']);
  assert(view.items.every((item) => /^https:\/\//.test(item.officialUrl)));
  assert(view.items.every((item) => !item.confirmed));
  assert.doesNotMatch(JSON.stringify(view), /token|cookie|authorization|deviceId/i);
});

test('manual confirmation is per local day and shared through the user-level state file', async () => {
  const today = new Date();
  const view = await confirmReward('trae', today);
  assert.equal(view.items.find((item) => item.id === 'trae').confirmed, true);
  assert.deepEqual(await pendingRewardPlatforms(today), ['workbuddy', 'qoder']);
  const stored = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
  assert.equal(stored.days[localDay(today)].trae.by, 'manual');
  assert.doesNotMatch(JSON.stringify(stored), /token|cookie|authorization/i);

  const cleared = await clearRewardConfirmation('trae', today);
  assert.equal(cleared.items.find((item) => item.id === 'trae').confirmed, false);
  assert.deepEqual(await pendingRewardPlatforms(today), REWARD_IDS);
});

test('reminder settings validate time and platform allowlist', async () => {
  const saved = await saveReminderSettings({ enabled: true, time: '10:05', platforms: ['trae', 'qoder'] });
  assert.deepEqual(saved, { enabled: true, time: '10:05', platforms: ['trae', 'qoder'] });
  await assert.rejects(
    saveReminderSettings({ enabled: true, time: '25:99', platforms: ['trae'] }),
    (error) => error.code === 'invalid-reminder',
  );
  await assert.rejects(
    saveReminderSettings({ enabled: true, time: '10:05', platforms: ['unknown'] }),
    (error) => error.code === 'invalid-reminder',
  );
  assert.deepEqual(loadRewardsState().reminder, saved);
});
