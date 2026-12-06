import { agentIds, loadConfig, readConfigSnapshot, resolveAdapterBin, saveConsoleSettings } from '../src/config.mjs';
import {
  listRegistry,
  removeAgentDefinition,
  removeControllerDefinition,
  saveAgentDefinition,
  saveControllerDefinition,
  setRegistryEnabled,
} from '../src/registry.mjs';
import { probeAll, probeSingle } from '../src/probe.mjs';
import { clearRewardConfirmation, confirmReward, getRewardsView } from '../src/rewards.mjs';
import { configureReminder, openOfficialEntry, reminderStatus } from '../src/reminder.mjs';
import { readConsoleRun, recentConsoleRuns, recommendFromRuns } from './console-history.mjs';
import { cancelRun } from '../src/runner.mjs';

function settingsView({ config, revision }) {
  const ids = agentIds(config);
  const models = Object.fromEntries(ids.map((id) => {
    const configured = config.adapters?.[id]?.models;
    return [id, {
      read: Array.isArray(configured?.read) ? configured.read.filter((model) => typeof model === 'string') : [],
      write: Array.isArray(configured?.write) ? configured.write.filter((model) => typeof model === 'string') : [],
    }];
  }));
  return {
    revision,
    settings: {
      routing: config.routing,
      models,
      lowQuotaStages: config.preferences?.lowQuotaStages === true,
    },
  };
}

async function dashboard() {
  const snapshot = readConfigSnapshot();
  const [{ adapters }, runs, rewards, reminder] = await Promise.all([
    probeAll({ config: snapshot.config, cachedOnly: true }),
    recentConsoleRuns(),
    getRewardsView(),
    reminderStatus(),
  ]);
  return {
    ...settingsView(snapshot),
    rewards,
    reminder,
    adapters: adapters.map(({ id, label, installed, disabled, currentHost, auth, ready, cooldown, lastError, quota, transport, capabilities, permissions, source }) => ({
      id, label, installed, disabled, currentHost, auth, ready, transport, capabilities, permissions, source,
      quotaStatus: quota.status,
      cooldown: cooldown ? { kind: cooldown.kind, until: cooldown.until } : null,
      lastError: lastError ? { kind: lastError.kind } : null,
    })),
    runs: runs.slice(0, 20).map(({ attempts, ...run }) => run),
    recommendations: {
      read: recommendFromRuns(runs, adapters, 'read'),
      write: recommendFromRuns(runs, adapters, 'write'),
    },
  };
}

async function probe(adapter) {
  const config = loadConfig({ createIfMissing: false });
  if (!resolveAdapterBin(adapter, config).available) {
    return { adapter, ok: false, errorKind: 'env', at: null, latencyMs: null };
  }
  const { ok, error, at, latencyMs } = await probeSingle(adapter, config);
  if (error?.kind === 'busy') throw Object.assign(new Error(error.message), { code: 'probe-busy' });
  return { adapter, ok, errorKind: error?.kind ?? null, at, latencyMs };
}

async function handle(action, input) {
  switch (action) {
    case 'dashboard':
      return dashboard();
    case 'settings':
      try {
        return settingsView(saveConsoleSettings(input.settings, input.revision));
      } catch (error) {
        if (error.code === 'conflict') throw error;
        if (/^(A settings revision|Invalid settings|Each priority list|Provide 1–20)/.test(error.message)) {
          throw Object.assign(error, { code: 'invalid-settings' });
        }
        throw error;
      }
    case 'registry':
      return listRegistry();
    case 'registry-enabled':
      return setRegistryEnabled(input.enabled);
    case 'agent-save':
      return saveAgentDefinition(input.definition);
    case 'agent-remove':
      return removeAgentDefinition(input.id);
    case 'controller-save':
      return saveControllerDefinition(input.definition);
    case 'controller-remove':
      return removeControllerDefinition(input.id);
    case 'rewards-confirm':
      return confirmReward(input.platform);
    case 'rewards-clear':
      return clearRewardConfirmation(input.platform);
    case 'rewards-open':
      return openOfficialEntry(input.platform);
    case 'rewards-reminder':
      return configureReminder(input.settings);
    case 'probe':
      return probe(input.adapter);
    case 'run':
      return readConsoleRun(input.id);
    case 'run-cancel':
      return cancelRun(input.id);
    default:
      throw new Error('Unknown console action.');
  }
}

process.once('message', async ({ action, input }) => {
  let response;
  try {
    response = { data: await handle(action, input) };
  } catch (error) {
    let code = 'operation-failed';
    if (['conflict', 'invalid-settings', 'invalid-reward', 'invalid-reminder',
      'reminder-unavailable', 'reminder-failed', 'open-failed', 'busy', 'probe-busy'].includes(error.code)) code = error.code;
    else if (error.code === 'CONFIG_INVALID') code = 'config-invalid';
    else if (/^(agent bridge config|agent bridge rewards) busy/.test(error.message)) code = 'busy';
    response = { error: code };
  }
  if (process.connected) process.send(response, () => process.disconnect?.());
});
