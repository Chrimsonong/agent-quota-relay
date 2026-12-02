import { app } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createApiClient } from './api-client.mjs';
import { ensureConsole, stopConsole } from './console-service.mjs';
import { registerBridgeIpc } from './ipc.mjs';
import { autostartEnabled, setAutostart } from './login.mjs';
import { createTray } from './tray.mjs';
import { createPanelWindow, hidePanel, PANEL_SIZE, registerAppProtocol, showPanel } from './window.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const rendererDir = path.join(root, 'src', 'renderer');
const preloadPath = path.join(root, 'src', 'preload', 'preload.cjs');
const trayIconPath = path.join(root, 'resources', 'tray.png');

const smoke = process.argv.includes('--smoke');
const startHidden = process.argv.includes('--hidden');
const captureAt = process.argv.find((arg) => arg.startsWith('--capture='));

app.setAppUserModelId('com.agentbridge.quota-relay');
const installProtocol = registerAppProtocol(rendererDir);

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  let win = null;
  let tray = null;
  let isQuitting = false;
  let stopped = false;
  let hideTimer = null;
  let savePositionTimer = null;
  let refreshHosts = async () => ({});

  async function refreshHostsForPanel() {
    try {
      await refreshHosts();
      if (win && !win.isDestroyed()) win.webContents.send('bridge:hosts-refresh');
    } catch {
      // Keep the last known host list when discovery is unavailable.
    }
  }

  function scheduleHide() {
    clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      if (win && !win.isDestroyed() && !win.isFocused()) win.hide();
    }, 150);
  }

  function positionFile() {
    return path.join(app.getPath('userData'), 'panel-position.json');
  }

  function loadSavedPosition() {
    try {
      const data = JSON.parse(fs.readFileSync(positionFile(), 'utf8'));
      if (Number.isFinite(data?.x) && Number.isFinite(data?.y)) return { x: data.x, y: data.y };
    } catch {
      // Missing or unreadable file: fall back to the tray anchor.
    }
    return null;
  }

  function rememberPosition() {
    if (!win || win.isDestroyed()) return;
    try {
      const [x, y] = win.getPosition();
      fs.mkdirSync(path.dirname(positionFile()), { recursive: true });
      fs.writeFileSync(positionFile(), JSON.stringify({ x, y }));
    } catch {
      // Remembering the position is best-effort only.
    }
  }

  function resetPanelPosition() {
    try {
      fs.rmSync(positionFile(), { force: true });
    } catch {
      // Still fall back to the tray anchor.
    }
    openPanel();
  }

  function togglePanel() {
    clearTimeout(hideTimer);
    if (win.isVisible()) {
      win.hide();
      return;
    }
    showPanel(win, tray, loadSavedPosition());
    void refreshHostsForPanel();
  }

  function openPanel() {
    clearTimeout(hideTimer);
    showPanel(win, tray, loadSavedPosition());
    void refreshHostsForPanel();
  }

  function openWebConsole() {
    ensureConsole()
      .then(({ url }) => import('electron').then(({ shell }) => shell.openExternal(url)))
      .catch(() => {});
  }

  function quit() {
    isQuitting = true;
    app.quit();
  }

  async function runSmoke() {
    try {
      const session = await ensureConsole();
      const request = createApiClient({ getSession: async () => session });
      const data = await request('GET', '/api/hosts');
      const hosts = data.hosts || [];
      let adapters = 0;
      if (hosts[0]) {
        const dashboard = await request('GET', `/api/hosts/${hosts[0].id}`);
        adapters = (dashboard.adapters || []).length;
      }
      process.stdout.write(`${JSON.stringify({ ok: true, hosts: hosts.length, adapters })}\n`);
    } catch (error) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: error?.code || 'ERROR' })}\n`);
      process.exitCode = 1;
    } finally {
      await stopConsole();
      app.quit();
    }
  }

  app.whenReady().then(async () => {
    installProtocol();
    if (smoke) return runSmoke();

    win = createPanelWindow({ preloadPath, opaque: Boolean(captureAt) });
    win.on('blur', scheduleHide);
    win.on('moved', () => {
      clearTimeout(savePositionTimer);
      savePositionTimer = setTimeout(rememberPosition, 300);
    });
    win.on('close', (event) => {
      if (!isQuitting) {
        event.preventDefault();
        win.hide();
      }
    });

    tray = createTray({
      iconPath: trayIconPath,
      onToggle: togglePanel,
      onOpenPanel: openPanel,
      onOpenConsole: openWebConsole,
      onRefreshHosts: openPanel,
      onResetPosition: resetPanelPosition,
      getAutostart: autostartEnabled,
      setAutostart,
      onQuit: quit,
    });

    refreshHosts = registerBridgeIpc({ hidePanel: () => hidePanel(win), quitApp: quit, openConsole: openWebConsole }).refreshHosts;

    try {
      await ensureConsole();
    } catch {
      // The renderer shows an offline state; retry happens on the next request.
    }

    if (captureAt) {
      const target = path.resolve(captureAt.slice('--capture='.length));
      win.setBounds({ ...PANEL_SIZE });
      win.webContents.setBackgroundThrottling(false);
      win.show();
      if (win.webContents.isLoading()) {
        await new Promise((resolve) => win.webContents.once('did-finish-load', resolve));
      }
      await new Promise((resolve) => setTimeout(resolve, 1800));
      const url = win.webContents.getURL();
      const preview = await win.webContents.executeJavaScript('document.body ? document.body.innerText.slice(0, 120) : ""').catch(() => '');
      const image = await win.webContents.capturePage();
      fs.writeFileSync(target, image.toPNG());
      process.stdout.write(`${JSON.stringify({ ok: true, captured: target, url, preview })}\n`);
      await stopConsole();
      app.quit();
      return;
    }

    if (!startHidden) openPanel();
  });

  app.on('second-instance', () => {
    if (win && !win.isDestroyed()) openPanel();
  });

  app.on('window-all-closed', () => {});

  app.on('before-quit', () => {
    isQuitting = true;
  });

  app.on('will-quit', async (event) => {
    if (stopped) return;
    event.preventDefault();
    stopped = true;
    try {
      await stopConsole();
    } finally {
      app.quit();
    }
  });
}
