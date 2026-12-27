// Regenerates the PNG icons from public/icon.svg with an installed Chrome.
//   CHROME="/path/to/chrome" node scripts/icons.mjs
import { readFileSync } from 'node:fs';
import puppeteer from 'puppeteer-core';

const svg = readFileSync('public/icon.svg', 'utf8');
const art = svg.replace(/<rect[^>]*>/, '');
const jobs = [
  ['icon-192.png', 192, 1, true],
  ['icon-512.png', 512, 1, true],
  // Launchers crop maskable icons to a shape, so the mark stays well inside.
  ['icon-maskable-192.png', 192, 0.82, false],
  ['icon-maskable-512.png', 512, 0.82, false],
  ['apple-touch-icon.png', 180, 0.95, false],
];
const browser = await puppeteer.launch({ executablePath: process.env.CHROME });
const page = await browser.newPage();
for (const [file, size, scale, round] of jobs) {
  await page.setViewport({ width: size, height: size });
  await page.setContent(`<body style="margin:0"><div style="width:${size}px;height:${size}px;background:#14304a;display:grid;place-items:center;border-radius:${round ? '22%' : 0}">
    <div style="width:${scale * 100}%">${art.replace('<svg', '<svg style="display:block"')}</div></div>`);
  await page.screenshot({ path: `public/${file}`, omitBackground: true });
}
await browser.close();
