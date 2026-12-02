import { fileURLToPath } from 'node:url';
import { REWARDS, REWARD_IDS, loadRewardsState, normalizeReminderSettings, pendingRewardPlatforms, saveReminderSettings } from './rewards.mjs';
import { runProcess, which } from './util.mjs';

export const REMINDER_TASK_NAME = 'AgentBridge-RewardReminder';
const CLI = fileURLToPath(new URL('../bin/agent-bridge.mjs', import.meta.url));
const TOAST_HELPER = fileURLToPath(new URL('./windows-toast.ps1', import.meta.url));
const TOAST_APPS = {
  workbuddy: { appUserModelId: 'WorkBuddy.WorkBuddy' },
  trae: { appUserModelId: 'ByteDance.TraeCN' },
  qoder: { appUserModelId: 'com.qodercn.app' },
};
const FOREGROUND_PROCESSES = {
  workbuddy: ['WorkBuddy'],
  trae: ['Trae CN', 'TraeCN'],
  qoder: ['Qoder CN Launcher', 'Qoder'],
};

function quoteWindowsArg(value) {
  return `"${String(value).replace(/"/g, '\\"')}"`;
}

export function reminderTaskCommand(execPath = process.execPath, cliPath = CLI) {
  return `${quoteWindowsArg(execPath)} ${quoteWindowsArg(cliPath)} rewards remind`;
}

export function toastSpec(platform) {
  if (!REWARD_IDS.includes(platform)) throw Object.assign(new Error('Unknown reward platform.'), { code: 'invalid-reward' });
  const reward = REWARDS.find((item) => item.id === platform);
  return {
    title: `Agent Bridge · ${reward.reminder}`,
    message: '点击打开官方客户端，在官方入口手动签到或领取。本工具不会自动提交。',
    appUserModelId: TOAST_APPS[platform].appUserModelId,
    launchUri: reward.protocol,
  };
}

async function powershell(args, stdin) {
  const command = which('powershell.exe') || which('pwsh.exe');
  if (!command) throw Object.assign(new Error('PowerShell is required for Windows reminders.'), { code: 'reminder-unavailable' });
  return runProcess({
    command,
    args: ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ...args],
    stdin,
    timeoutMs: 20_000,
    maxOutputBytes: 64 * 1024,
  });
}

async function powershellEncoded(script) {
  const command = which('powershell.exe') || which('pwsh.exe');
  if (!command) throw Object.assign(new Error('PowerShell is required for Windows reminders.'), { code: 'reminder-unavailable' });
  return runProcess({
    command,
    args: [
      '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
      '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64'),
    ],
    timeoutMs: 20_000,
    maxOutputBytes: 64 * 1024,
  });
}

export function windowsLaunchScript(platform) {
  if (!REWARD_IDS.includes(platform)) throw Object.assign(new Error('Unknown reward platform.'), { code: 'invalid-reward' });
  const reward = REWARDS.find((item) => item.id === platform);
  const names = `@(${FOREGROUND_PROCESSES[platform].map((name) => `'${name}'`).join(',')})`;
  return `$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class AgentBridgeOfficialLaunch {
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  public static extern IntPtr ShellExecuteW(IntPtr hwnd, string verb, string file, string parameters, string directory, int showCmd);
}
'@

$launch = [AgentBridgeOfficialLaunch]::ShellExecuteW([IntPtr]::Zero, 'open', ${JSON.stringify(reward.protocol)}, $null, $null, 1)
if ([int]$launch -le 32) { Write-Output ('FAILED:' + [int]$launch); exit 1 }

$shell = New-Object -ComObject WScript.Shell
$foregrounded = $false
for ($attempt = 0; $attempt -lt 12 -and -not $foregrounded; $attempt++) {
  foreach ($name in ${names}) {
    foreach ($process in (Get-Process -Name $name -ErrorAction SilentlyContinue)) {
      if ($process.MainWindowHandle -ne [IntPtr]::Zero -and $shell.AppActivate($process.Id)) {
        $foregrounded = $true
        break
      }
    }
    if ($foregrounded) { break }
  }
  if (-not $foregrounded) { Start-Sleep -Milliseconds 400 }
}
if ($foregrounded) { Write-Output 'OPENED foreground=1' } else { Write-Output 'OPENED foreground=0' }
`;
}

export async function openOfficialEntry(platform) {
  const reward = REWARDS.find((item) => item.id === platform);
  if (!reward) throw Object.assign(new Error('Unknown reward platform.'), { code: 'invalid-reward' });
  if (process.platform === 'win32') {
    const result = await powershellEncoded(windowsLaunchScript(platform));
    const output = `${result.stdout || ''}\n${result.stderr || ''}`;
    if (result.code !== 0 || /^FAILED:/m.test(output)) {
      throw Object.assign(new Error('Could not open the official client.'), { code: 'open-failed' });
    }
    return { opened: true, foregrounded: /\bforeground=1\b/.test(output), platform };
  }
  const command = process.platform === 'darwin' ? 'open' : 'xdg-open';
  const result = await runProcess({ command, args: [reward.officialUrl], timeoutMs: 10_000, maxOutputBytes: 8 * 1024 });
  if (result.code !== 0) throw Object.assign(new Error('Could not open the official page.'), { code: 'open-failed' });
  return { opened: true, platform };
}

export async function showRewardToast(platform) {
  if (process.platform !== 'win32') throw Object.assign(new Error('Windows notifications are only available on Windows.'), { code: 'reminder-unavailable' });
  const spec = toastSpec(platform);
  const result = await powershell([
    TOAST_HELPER,
    '-Title', spec.title,
    '-Message', spec.message,
    '-AppUserModelId', spec.appUserModelId,
    '-LaunchUri', spec.launchUri,
  ]);
  if (result.code !== 0) throw Object.assign(new Error('Could not show the Windows reminder.'), { code: 'reminder-failed' });
  return spec;
}

async function schtasks(args) {
  const command = which('schtasks.exe');
  if (!command) throw Object.assign(new Error('Task Scheduler is not available.'), { code: 'reminder-unavailable' });
  return runProcess({ command, args, timeoutMs: 20_000, maxOutputBytes: 64 * 1024 });
}

export async function reminderStatus() {
  if (process.platform !== 'win32') return { supported: false, registered: false };
  const result = await schtasks(['/Query', '/TN', REMINDER_TASK_NAME, '/FO', 'LIST']);
  return { supported: true, registered: result.code === 0 };
}

export async function configureReminder(settings) {
  if (process.platform !== 'win32') throw Object.assign(new Error('Windows reminders are only available on Windows.'), { code: 'reminder-unavailable' });
  const normalized = normalizeReminderSettings(settings);
  if (!normalized.enabled) {
    const removed = await schtasks(['/Delete', '/TN', REMINDER_TASK_NAME, '/F']);
    if (removed.code !== 0 && !/not found|not exist|找不到|不存在/i.test(`${removed.stdout}\n${removed.stderr}`)) {
      throw Object.assign(new Error('Could not remove the Windows reminder task.'), { code: 'reminder-failed' });
    }
    const saved = await saveReminderSettings(normalized);
    return { ...saved, registered: false };
  }
  const created = await schtasks([
    '/Create', '/TN', REMINDER_TASK_NAME,
    '/SC', 'DAILY', '/ST', normalized.time,
    '/TR', reminderTaskCommand(),
    '/F', '/IT', '/RL', 'LIMITED',
  ]);
  if (created.code !== 0) throw Object.assign(new Error('Could not register the Windows reminder task.'), { code: 'reminder-failed' });
  const saved = await saveReminderSettings(normalized);
  return { ...saved, registered: true };
}

export async function runDailyReminder() {
  const pending = await pendingRewardPlatforms();
  const results = [];
  for (const platform of pending) {
    try {
      results.push({ platform, ...(await showRewardToast(platform)) });
    } catch (error) {
      results.push({ platform, ok: false, error: error?.code || 'reminder-failed' });
    }
  }
  return { pending, results };
}

export async function getReminderSettings() {
  return loadRewardsState().reminder;
}
