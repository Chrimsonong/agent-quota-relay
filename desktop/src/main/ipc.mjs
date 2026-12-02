import { ipcMain } from 'electron';
import { BridgeError, createApiClient } from './api-client.mjs';
import { ensureConsole, restartConsole } from './console-service.mjs';
import {
  createRequestHandler,
  validateAction,
  validateAdapterId,
  validateHostId,
  validatePlatform,
  validateRunId,
} from './validate.mjs';

function session() {
  return ensureConsole();
}

async function call(method, pathname, body, options) {
  const request = createApiClient({ getSession: session });
  try {
    return await request(method, pathname, body, options);
  } catch (error) {
    if (error instanceof BridgeError && error.code === 'SESSION_LOST') {
      await restartConsole();
      return await createApiClient({ getSession: session })(method, pathname, body, options);
    }
    throw error;
  }
}

export function registerBridgeIpc({ hidePanel, quitApp, openConsole }) {
  let hosts = new Map();

  async function refreshHosts() {
    const data = await call('GET', '/api/hosts');
    hosts = new Map((data.hosts || []).map((host) => [host.id, host]));
    return data;
  }

  function hostId(value) {
    return validateHostId(value, hosts);
  }

  const handlers = {
    hosts: () => refreshHosts(),

    dashboard: async (input) => {
      if (hosts.size === 0) await refreshHosts();
      return call('GET', `/api/hosts/${hostId(input.hostId)}`);
    },

    run: async (input) => {
      if (hosts.size === 0) await refreshHosts();
      validateRunId(input.runId);
      return call('GET', `/api/hosts/${hostId(input.hostId)}/runs/${input.runId}`);
    },

    'run-cancel': async (input) => {
      if (hosts.size === 0) await refreshHosts();
      validateRunId(input.runId);
      return call('POST', `/api/hosts/${hostId(input.hostId)}/runs/${input.runId}/cancel`, {});
    },

    probe: async (input) => {
      if (hosts.size === 0) await refreshHosts();
      validateAdapterId(input.adapterId);
      // The worker allows 150s for a live probe; the client must outlast it.
      return call('POST', `/api/hosts/${hostId(input.hostId)}/probe`, { adapter: input.adapterId }, { timeoutMs: 170_000 });
    },

    reward: async (input) => {
      if (hosts.size === 0) await refreshHosts();
      validatePlatform(input.platform);
      validateAction(input.action);
      const data = await call('POST', `/api/hosts/${hostId(input.hostId)}/rewards/${input.action}`, { platform: input.platform });
      return data;
    },

    hide: () => {
      hidePanel();
      return null;
    },

    console: () => {
      openConsole();
      return null;
    },

    quit: () => {
      quitApp();
      return null;
    },
  };

  const handle = createRequestHandler(handlers);
  for (const channel of Object.keys(handlers)) {
    ipcMain.handle(channel, (_event, raw) => handle(channel, raw));
  }

  return { refreshHosts };
}
