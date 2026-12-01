// Renders resources/icon.svg and tray.svg into PNGs with exact sizes and a
// transparent background, using Chromium's screenshot protocol. Run with:
//   node_modules/.bin/electron scripts/render-icons.mjs
// Then build the .ico files with: node scripts/make-icons.mjs

import { app, BrowserWindow } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pngDir = path.join(root, 'resources', 'png');
const out = path.join(root, 'resources');

const jobs = [
  { html: 'render-icon.html', prefix: 'icon', sizes: [16, 32, 48, 256] },
  { html: 'render-tray.html', prefix: 'tray', sizes: [16, 20, 24, 32] },
];

async function shoot(browser, html, size, target) {
  const win = new BrowserWindow({
    width: size,
    height: size,
    show: false,
    frame: false,
    transparent: true,
    useContentSize: true,
    webPreferences: { offscreen: true, backgroundThrottling: false },
  });
  await win.loadFile(path.join(out, html));
  await new Promise((resolve) => setTimeout(resolve, 250));
  win.webContents.debugger.attach('1.3');
  const result = await win.webContents.debugger.sendCommand('Page.captureScreenshot', {
    format: 'png',
    fromSurface: true,
    omitBackground: true,
    clip: { x: 0, y: 0, width: size, height: size, scale: 1 },
  });
  win.webContents.debugger.detach();
  fs.writeFileSync(target, Buffer.from(result.data, 'base64'));
  win.destroy();
}

app.disableHardwareAcceleration();
app.on('window-all-closed', () => {});
app.whenReady().then(async () => {
  fs.mkdirSync(pngDir, { recursive: true });
  for (const job of jobs) {
    for (const size of job.sizes) {
      await shoot(null, job.html, size, path.join(pngDir, `${job.prefix}-${size}.png`));
      process.stdout.write(`${job.prefix}-${size}.png\n`);
    }
  }
  app.quit();
});
