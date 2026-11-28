import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readCopilotLogQuotaHint } from './adapters.mjs';
import { BRIDGE_HOME } from './config.mjs';
import { runProcess } from './util.mjs';

const queryScript = fileURLToPath(new URL('./copilot-quota-worker.mjs', import.meta.url));
export const COPILOT_LOGIN_PATTERN = '^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$';
const loginPattern = new RegExp(COPILOT_LOGIN_PATTERN);

export const isCopilotLogin = (login) => typeof login === 'string' && loginPattern.test(login);

const UNKNOWN_MESSAGES = {
  'sdk-missing': 'Install the optional Copilot SDK in this host’s state directory.',
  'sdk-error': 'The Copilot SDK could not query account quota.',
  'not-signed-in': 'Sign in to GitHub with Copilot CLI or GitHub CLI.',
  'unsupported-auth': 'Quota checks use Copilot CLI or GitHub CLI sign-in.',
  'account-mismatch': 'The active GitHub login does not match the requested account.',
  'no-entitlements': 'The account did not return recognized Copilot quota entitlements.',
  'timeout': 'The Copilot account quota check timed out.',
};

export async function queryCopilotQuota(login) {
  if (!isCopilotLogin(login)) throw new Error('A valid GitHub login is required.');
  const sdkHome = path.join(BRIDGE_HOME, 'copilot-sdk');
  const result = await runProcess({
    command: process.execPath,
    args: [queryScript, sdkHome, login],
    timeoutMs: 20_000,
    maxOutputBytes: 32 * 1024,
  });

  let snapshot;
  let reason = result.timedOut ? 'timeout' : 'sdk-error';
  if (!result.timedOut && result.code === 0) {
    try {
      const response = JSON.parse(result.stdout);
      snapshot = response.snapshot;
      if (Object.hasOwn(UNKNOWN_MESSAGES, response.reason)) reason = response.reason;
    } catch {
      // The child may fail before it can return a machine-readable result.
    }
  }
  if (snapshot?.status === 'available') return snapshot;

  const hint = readCopilotLogQuotaHint();
  return {
    status: 'unknown',
    source: 'github-copilot-sdk',
    observedAt: snapshot?.observedAt ?? null,
    entitlements: [],
    reason,
    message: UNKNOWN_MESSAGES[reason],
    localSignal: hint && {
      status: hint.status,
      source: hint.source,
      observedAt: hint.observedAt,
      resetAt: hint.resetAt,
    },
  };
}

export function formatCopilotQuota(snapshot) {
  if (snapshot.status !== 'available') {
    const hint = snapshot.localSignal;
    return [
      `Copilot account quota: unknown (${snapshot.message})`,
      ...(hint ? [`Unverified for this account: recent local quota error at ${hint.observedAt}.`] : []),
    ].join('\n');
  }
  const lines = [`Copilot account quota via ${snapshot.source} | ${snapshot.observedAt}`];
  for (const item of snapshot.entitlements) {
    const remaining = item.unlimited ? 'unlimited' : item.remainingPercentage === null ? 'unknown' : `${item.remainingPercentage}% remaining`;
    const usage = !item.unlimited && item.usedRequests !== null && item.entitlementRequests !== null
      ? ` | ${item.usedRequests}/${item.entitlementRequests} requests used`
      : '';
    lines.push(`  ${item.type}: ${remaining}${usage}${item.resetAt ? ` | reported reset ${item.resetAt}` : ''}`);
  }
  return lines.join('\n');
}
