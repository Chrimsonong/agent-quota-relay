import { BrowserWindow, net, protocol, screen } from 'electron';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { computePopoverBounds, positionFits } from './placement.mjs';

export const PANEL_SIZE = { width: 400, height: 662 };

export function registerAppProtocol(rendererDir) {
  protocol.registerSchemesAsPrivileged([
    { scheme: 'app', privileges: { standard: true, secure: true, supportFetchAPI: false, corsEnabled: false } },
  ]);
  return () => {
    protocol.handle('app', (request) => {
      const url = new URL(request.url);
      const relative = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname).replace(/^\/+/, '');
      const file = path.normalize(path.join(rendererDir, relative));
      if (!file.startsWith(rendererDir)) return new Response('Not found', { status: 404 });
      return net.fetch(pathToFileURL(file).href);
    });
  };
}

export function createPanelWindow({ preloadPath, opaque = false }) {
  const win = new BrowserWindow({
    ...PANEL_SIZE,
    show: false,
    frame: false,
    transparent: !opaque,
    backgroundColor: opaque ? '#E9E9EE' : undefined,
    resizable: false,
    movable: true,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
      devTools: !process.env.AGENT_BRIDGE_NO_DEVTOOLS,
    },
  });
  win.setAlwaysOnTop(true, 'pop-up-menu');
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: false });
  win.loadURL('app://ui/index.html');
  return win;
}

export function placementFor(win, tray) {
  const point = screen.getCursorScreenPoint();
  const display = screen.getDisplayNearestPoint(point);
  const size = win.getBounds();
  return computePopoverBounds({ tray: tray?.getBounds(), point, display, size });
}

export function showPanel(win, tray, savedPosition = null) {
  const size = win.getBounds();
  let bounds = null;
  if (
    savedPosition &&
    positionFits({ x: savedPosition.x, y: savedPosition.y, size, displays: screen.getAllDisplays() })
  ) {
    bounds = {
      x: Math.round(savedPosition.x),
      y: Math.round(savedPosition.y),
      width: size.width,
      height: size.height,
    };
  }
  if (!bounds) bounds = placementFor(win, tray);
  win.setBounds(bounds);
  win.show();
  win.focus();
}

export function hidePanel(win) {
  if (win.isVisible()) win.hide();
}
