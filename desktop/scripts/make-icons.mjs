#!/usr/bin/env node
// Builds Windows .ico files from PNG renders.
//
// Render the SVGs first (Edge is available on Windows 11):
//   msedge --headless=new --disable-gpu --hide-scrollbars ^
//     --default-background-color=00000000 --window-size=256,256 ^
//     --screenshot=resources\png\icon-256.png resources\icon.svg
// Repeat for 48/32/16 (icon) and 32/16 (tray), then run:
//   node scripts/make-icons.mjs

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const pngDir = path.join(root, 'resources', 'png');

function buildIco(images) {
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);

  const entries = [];
  let offset = 6 + images.length * 16;
  for (const { size, png } of images) {
    const entry = Buffer.alloc(16);
    entry[0] = size >= 256 ? 0 : size;
    entry[1] = size >= 256 ? 0 : size;
    entry[2] = 0;
    entry[3] = 0;
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(png.length, 8);
    entry.writeUInt32LE(offset, 12);
    offset += png.length;
    entries.push(entry);
  }

  return Buffer.concat([header, ...entries, ...images.map(({ png }) => png)]);
}

function read(sizes, prefix) {
  return sizes.map((size) => {
    const file = path.join(pngDir, `${prefix}-${size}.png`);
    if (!fs.existsSync(file)) throw new Error(`Missing ${file}; render the SVG first.`);
    return { size, png: fs.readFileSync(file) };
  });
}

if (!fs.existsSync(pngDir)) throw new Error(`Missing ${pngDir}; render the SVGs first.`);

fs.writeFileSync(path.join(root, 'resources', 'icon.ico'), buildIco(read([16, 32, 48, 256], 'icon')));
fs.writeFileSync(path.join(root, 'resources', 'tray.ico'), buildIco(read([16, 32], 'tray')));
process.stdout.write('Wrote resources/icon.ico and resources/tray.ico\n');
