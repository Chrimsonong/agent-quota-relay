import os from 'node:os';
import path from 'node:path';
import { acquireFileLock, nowIso, readJsonSync, writeJsonSync } from './util.mjs';

export const REWARD_IDS = ['workbuddy', 'trae', 'qoder'];

export const REWARDS = Object.freeze(REWARD_IDS.map((id) => {
  const items = {
    workbuddy: {
      id: 'workbuddy',
      label: 'WorkBuddy / CodeBuddy CN',
      appName: 'WorkBuddy',
      protocol: 'workbuddy://home',
      officialUrl: 'https://www.workbuddy.cn/docs/workbuddy/Overview',
      entry: '官方客户端首页；积分与活动入口以当前客户端显示为准',
      rule: '官方未公开统一的每日签到规则，本工具只负责打开官方客户端。',
      eligibility: '以官方客户端显示为准',
      reminder: '打开 WorkBuddy 查看官方积分与活动入口',
    },
    trae: {
      id: 'trae',
      label: 'TRAE CN',
      appName: 'TRAE CN',
      protocol: 'trae-cn://',
      officialUrl: 'https://docs.trae.cn/ide_plans-and-billing',
      entry: '头像菜单 → 签到',
      rule: '官方说明：免费用户每日 100 积分，会员每日 200 积分。',
      eligibility: '已登录 TRAE CN 个人账户',
      reminder: 'TRAE CN 今日签到',
    },
    qoder: {
      id: 'qoder',
      label: 'Qoder CN',
      appName: 'Qoder CN',
      protocol: 'qoder-cn://',
      officialUrl: 'https://docs.qoder.cn/zh/events/100credits',
      entry: '左下角用量面板 → 礼物图标',
      rule: '符合资格可每日领取 100 Credits；免费体验版自 2026-11-19 起不再开放。',
      eligibility: '试用期、个人付费订阅或有效会员卡用户',
      reminder: 'Qoder CN 今日领取',
    },
  };
  return Object.freeze(items[id]);
}));

const EMPTY_STATE = {
  version: 1,
  days: {},
  reminder: { enabled: false, time: '10:05', platforms: [...REWARD_IDS] },
};

function statePath() {
  return process.env.AGENT_BRIDGE_REWARDS_FILE || path.join(
    process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local'),
    'AgentBridge',
    'rewards.json',
  );
}

function lockPath() {
  return `${statePath()}.lock`;
}

export function localDay(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

function normalizeState(value) {
  const state = value && typeof value === 'object' ? value : {};
  const reminder = state.reminder && typeof state.reminder === 'object' ? state.reminder : {};
  const platforms = Array.isArray(reminder.platforms)
    ? reminder.platforms.filter((id) => REWARD_IDS.includes(id))
    : [...REWARD_IDS];
  return {
    version: 1,
    days: state.days && typeof state.days === 'object' ? state.days : {},
    reminder: {
      enabled: reminder.enabled === true,
      time: /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(reminder.time || '') ? reminder.time : '10:05',
      platforms: [...new Set(platforms)],
    },
  };
}

function pruneDays(days) {
  const cutoff = new Date();
  cutoff.setDate(cutoff.getDate() - 14);
  const min = localDay(cutoff);
  return Object.fromEntries(Object.entries(days).filter(([day]) => day >= min && /^\d{4}-\d{2}-\d{2}$/.test(day)));
}

export function loadRewardsState() {
  return normalizeState(readJsonSync(statePath(), null));
}

async function updateRewardsState(change) {
  const release = await acquireFileLock(lockPath(), { timeoutMs: 10_000, label: 'agent bridge rewards' });
  try {
    const state = normalizeState(readJsonSync(statePath(), null));
    const result = await change(state);
    state.days = pruneDays(state.days);
    writeJsonSync(statePath(), state);
    return result;
  } finally {
    release();
  }
}

export async function getRewardsView(date = new Date()) {
  const state = loadRewardsState();
  const day = localDay(date);
  const confirmed = state.days[day] || {};
  return {
    day,
    items: REWARDS.map((item) => ({
      ...item,
      confirmed: Boolean(confirmed[item.id]?.confirmedAt),
      confirmedAt: confirmed[item.id]?.confirmedAt || null,
    })),
    reminder: state.reminder,
  };
}

export async function confirmReward(platform, date = new Date()) {
  if (!REWARD_IDS.includes(platform)) throw Object.assign(new Error('Unknown reward platform.'), { code: 'invalid-reward' });
  const day = localDay(date);
  await updateRewardsState((state) => {
    state.days[day] ||= {};
    state.days[day][platform] = { confirmedAt: nowIso(), by: 'manual' };
  });
  return getRewardsView(date);
}

export async function clearRewardConfirmation(platform, date = new Date()) {
  if (!REWARD_IDS.includes(platform)) throw Object.assign(new Error('Unknown reward platform.'), { code: 'invalid-reward' });
  const day = localDay(date);
  await updateRewardsState((state) => {
    if (state.days[day]) delete state.days[day][platform];
  });
  return getRewardsView(date);
}

export function normalizeReminderSettings(settings) {
  if (!settings || typeof settings.enabled !== 'boolean' ||
      !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(settings.time || '') ||
      !Array.isArray(settings.platforms) || settings.platforms.some((id) => !REWARD_IDS.includes(id))) {
    throw Object.assign(new Error('Invalid reminder settings.'), { code: 'invalid-reminder' });
  }
  return {
    enabled: settings.enabled,
    time: settings.time,
    platforms: [...new Set(settings.platforms)],
  };
}

export async function saveReminderSettings(settings) {
  const normalized = normalizeReminderSettings(settings);
  await updateRewardsState((state) => {
    state.reminder = normalized;
  });
  return loadRewardsState().reminder;
}

export async function pendingRewardPlatforms(date = new Date()) {
  const state = loadRewardsState();
  const day = localDay(date);
  const confirmed = state.days[day] || {};
  return state.reminder.platforms.filter((id) => !confirmed[id]?.confirmedAt);
}
