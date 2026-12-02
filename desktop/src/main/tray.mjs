import { Menu, Tray, nativeImage } from 'electron';

export function createTray({ iconPath, onToggle, onOpenPanel, onOpenConsole, onRefreshHosts, onResetPosition, getAutostart, setAutostart, onQuit }) {
  const image = nativeImage.createFromPath(iconPath);
  const tray = new Tray(image);
  tray.setToolTip('Agent Quota Relay');

  const menu = Menu.buildFromTemplate([
    { label: '打开面板', click: onOpenPanel },
    { label: '网页控制台', click: onOpenConsole },
    { label: '刷新宿主列表', click: onRefreshHosts },
    { type: 'separator' },
    { label: '重置面板位置', click: onResetPosition },
    { type: 'separator' },
    { label: '开机自启', type: 'checkbox', checked: getAutostart(), click: (item) => setAutostart(item.checked) },
    { type: 'separator' },
    { label: '退出', click: onQuit },
  ]);
  tray.setContextMenu(menu);

  tray.on('click', onToggle);
  tray.on('double-click', onOpenPanel);
  return tray;
}
