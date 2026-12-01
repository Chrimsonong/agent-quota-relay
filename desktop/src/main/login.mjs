import { app } from 'electron';

const ARGS = ['--hidden'];

export function autostartEnabled() {
  if (!app.isPackaged) return false;
  return app.getLoginItemSettings({ args: ARGS }).openAtLogin;
}

export function setAutostart(enabled) {
  if (!app.isPackaged) return false;
  app.setLoginItemSettings({ openAtLogin: enabled, path: process.execPath, args: ARGS });
  return app.getLoginItemSettings({ args: ARGS }).openAtLogin;
}
