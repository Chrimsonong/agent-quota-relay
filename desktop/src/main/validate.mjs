import { BridgeError, toWireError } from './api-client.mjs';

// Keep these patterns in sync with desktop/IPC.md.
export const HOST_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
export const ADAPTER_ID = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const RUN_ID = /^[a-z0-9][a-z0-9_-]{1,119}$/;
export const PLATFORMS = new Set(['workbuddy', 'trae', 'qoder']);
export const ACTIONS = new Set(['confirm', 'clear', 'open']);
export const MAX_BODY = 96 * 1024;

export const invalid = (message) => new BridgeError('INVALID', message, false);

export function validateHostId(value, hosts) {
  if (typeof value !== 'string' || !HOST_ID.test(value)) throw invalid('宿主标识不合法。');
  if (!hosts.has(value)) throw invalid('未知的宿主，请先刷新。');
  return value;
}

export function validateAdapterId(value) {
  if (typeof value !== 'string' || !ADAPTER_ID.test(value)) throw invalid('Agent 标识不合法。');
  return value;
}

export function validateRunId(value) {
  if (typeof value !== 'string' || !RUN_ID.test(value)) throw invalid('运行记录标识不合法。');
  return value;
}

export function validatePlatform(value) {
  if (!PLATFORMS.has(value)) throw invalid('未知的领取平台。');
  return value;
}

export function validateAction(value) {
  if (!ACTIONS.has(value)) throw invalid('未知的领取操作。');
  return value;
}

export function validatePayload(input) {
  if (input === undefined || input === null) return {};
  if (typeof input !== 'object' || Array.isArray(input)) throw invalid('参数格式不正确。');
  if (JSON.stringify(input).length > MAX_BODY) throw invalid('请求体过大。');
  return input;
}

export function okEnvelope(data) {
  return { ok: true, data };
}

export function errorEnvelope(error) {
  return { ok: false, error: toWireError(error) };
}

/**
 * Wraps a channel -> handler map into the single entry point used by ipcMain.
 * Unknown channels and invalid payloads never reach a handler; every outcome
 * is reported through the envelope documented in desktop/IPC.md.
 */
export function createRequestHandler(handlers) {
  return async function handle(channel, raw) {
    if (!Object.hasOwn(handlers, channel) || typeof handlers[channel] !== 'function') {
      return errorEnvelope(invalid('未知的通道。'));
    }
    try {
      return okEnvelope(await handlers[channel](validatePayload(raw)));
    } catch (error) {
      return errorEnvelope(error);
    }
  };
}
