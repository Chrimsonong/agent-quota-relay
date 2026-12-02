import assert from 'node:assert/strict';
import test from 'node:test';
import { REMINDER_TASK_NAME, reminderTaskCommand, toastSpec, windowsLaunchScript } from '../src/reminder.mjs';

test('Windows reminder task uses a fixed name and quotes node and CLI paths', () => {
  assert.equal(REMINDER_TASK_NAME, 'AgentBridge-RewardReminder');
  const command = reminderTaskCommand('D:\\nodejs\\node.exe', 'D:\\Agent Bridge\\bin\\agent-bridge.mjs');
  assert.equal(command, '"D:\\nodejs\\node.exe" "D:\\Agent Bridge\\bin\\agent-bridge.mjs" rewards remind');
  assert.doesNotMatch(command, /quota|claim|token|cookie/i);
});

test('toast activation uses official app protocols and verified AUMIDs', () => {
  assert.deepEqual(toastSpec('workbuddy'), {
    title: 'Agent Bridge · 打开 WorkBuddy 查看官方积分与活动入口',
    message: '点击打开官方客户端，在官方入口手动签到或领取。本工具不会自动提交。',
    appUserModelId: 'WorkBuddy.WorkBuddy',
    launchUri: 'workbuddy://home',
  });
  assert.equal(toastSpec('trae').appUserModelId, 'ByteDance.TraeCN');
  assert.equal(toastSpec('trae').launchUri, 'trae-cn://');
  assert.equal(toastSpec('qoder').appUserModelId, 'com.qodercn.app');
  assert.equal(toastSpec('qoder').launchUri, 'qoder-cn://');
  assert.throws(() => toastSpec('unknown'), (error) => error.code === 'invalid-reward');
});

test('Windows launch reports ShellExecute failures and foregrounds the right client', () => {
  const script = windowsLaunchScript('workbuddy');
  assert.match(script, /ShellExecuteW/);
  assert.match(script, /workbuddy:\/\/home/);
  assert.match(script, /@\('WorkBuddy'\)/);
  assert.match(script, /AppActivate/);
  assert.match(script, /FAILED:/);
  assert.match(script, /foreground=1/);
  assert.match(windowsLaunchScript('trae'), /@\('Trae CN','TraeCN'\)/);
  assert.match(windowsLaunchScript('qoder'), /@\('Qoder CN Launcher','Qoder'\)/);
  assert.throws(() => windowsLaunchScript('unknown'), (error) => error.code === 'invalid-reward');
});
