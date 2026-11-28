import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { normalizeCopilotQuotas } from './copilot-quota.mjs';
import { nowIso } from './util.mjs';

const [sdkHome, login] = process.argv.slice(2);
const load = createRequire(import.meta.url);

async function query() {
  const sdk = path.join(sdkHome, 'node_modules', '@microsoft', 'copilot-sdk');
  if (!fs.existsSync(path.join(sdk, 'package.json'))) return { reason: 'sdk-missing' };
  const { CopilotClient, RuntimeConnection } = load(sdk);
  const client = new CopilotClient({
    mode: 'empty',
    runtime: RuntimeConnection.forInProcess({ baseDirectory: sdkHome }),
    observability: { logLevel: 'none' },
  });
  try {
    await client.start();
    const auth = await client.getAuthStatus();
    if (!auth.isAuthenticated) return { reason: 'not-signed-in' };
    if (auth.authType !== 'user' && auth.authType !== 'gh-cli') return { reason: 'unsupported-auth' };
    if (auth.login?.toLowerCase() !== login.toLowerCase()) return { reason: 'account-mismatch' };
    const result = await client.rpc.account.getQuota({});
    const snapshot = normalizeCopilotQuotas(result, nowIso());
    if (snapshot.status === 'unknown') return { reason: 'no-entitlements', snapshot };
    return { snapshot: { ...snapshot, authSource: auth.authType } };
  } finally {
    await client.stop();
  }
}

let response;
try {
  response = await query();
} catch {
  // SDK errors can contain account or provider details.
  response = { reason: 'sdk-error' };
}
process.stdout.write(`${JSON.stringify(response)}\n`);
