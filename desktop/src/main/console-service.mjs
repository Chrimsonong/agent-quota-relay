import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { app } from 'electron';

const here = path.dirname(fileURLToPath(import.meta.url));

export function pluginRoot() {
  if (app.isPackaged) return path.join(process.resourcesPath, 'agent-quota-relay');
  return path.resolve(here, '..', '..', '..', 'plugins', 'agent-quota-relay');
}

let handle = null;
let starting = null;

export async function ensureConsole() {
  if (handle) return handle;
  if (starting) return starting;
  starting = (async () => {
    const moduleUrl = pathToFileURL(path.join(pluginRoot(), 'server', 'local-console.mjs')).href;
    const { startLocalConsole } = await import(moduleUrl);
    const started = await startLocalConsole({ port: 0 });
    handle = { ...started, token: new URL(started.url).hash.replace(/^#token=/, '') };
    return handle;
  })();
  try {
    return await starting;
  } finally {
    starting = null;
  }
}

export async function restartConsole() {
  const previous = handle;
  handle = null;
  if (previous) {
    try {
      await previous.close();
    } catch {
      // The old listener is already gone; continue with a fresh instance.
    }
  }
  return ensureConsole();
}

export async function stopConsole() {
  const current = handle;
  handle = null;
  if (current) await current.close();
}
