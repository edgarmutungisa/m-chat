/*
 * Browser tests with real peers.   npm run build, then:
 *   CHROME="/path/to/chrome" node tests/e2e.mjs [hotspot|online|relay|pwa|server]
 * The server test needs its own build and the server's packages (cd server/cloud && npm install):
 *   VITE_SERVER_URL=http://localhost:8791 npx vite build --outDir dist-server
 * Set SERVER to test a deployed copy instead. Use a throwaway one: the handles it claims are permanent.
 * SHOTS=<folder> saves screenshots. URL=<address> tests a deployed copy.
 */
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import puppeteer from 'puppeteer-core';
import { preview } from 'vite';

const which = process.argv[2] ?? 'hotspot';
const port = { hotspot: 4181, online: 4182, relay: 4183, pwa: 4184, server: 4185 }[which];
const shots = process.env.SHOTS;
if (shots) mkdirSync(shots, { recursive: true });
let server = process.env.URL ? undefined : await preview({ build: { outDir: process.env.DIST ?? (which === 'server' ? 'dist-server' : 'dist') }, preview: { port, strictPort: true }, logLevel: 'error' });
const URL_ = process.env.URL ?? `http://localhost:${port}/m-chat/`;
const offlineWorld = which !== 'online' && !process.env.URL;

const browser = await puppeteer.launch({
  executablePath: process.env.CHROME,
  acceptInsecureCerts: true,
  args: [
    '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', '--autoplay-policy=no-user-gesture-required',
    // Every hostname except this machine fails, so nothing can quietly lean on the internet.
    ...(offlineWorld ? ['--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1' + (process.env.SERVER ? `, EXCLUDE ${new URL(process.env.SERVER).hostname}` : '')] : []),
  ],
});
let n = 0;
const ok = (name, pass, extra = '') => {
  console.log(`${pass ? 'PASS' : 'FAIL'}  ${name}${extra ? '  ' + extra : ''}`);
  if (!pass) process.exitCode = 1;
};
const until = async (name, page, fn, ...args) => {
  const t = Date.now();
  try {
    await page.waitForFunction(fn, { timeout: 25_000, polling: 100 }, ...args);
    ok(name, true, `${((Date.now() - t) / 1000).toFixed(1)}s`);
  } catch {
    ok(name, false, JSON.stringify(await page.evaluate(() => document.body.innerText.slice(0, 400))));
    await page.bringToFront();
    if (shots) await page.screenshot({ path: `${shots}/fail-${which}-${++n}.png` });
    throw new Error('stopped at: ' + name);
  }
};
const shot = async (page, name) => shots && (await page.bringToFront(), await page.screenshot({ path: `${shots}/${name}.png` }));
const press = (page, text) =>
  page.evaluate((t) => {
    const all = [...document.querySelectorAll('button, a')].filter((b) => b.offsetParent || b.closest('dialog'));
    const b = all.find((x) => (x.getAttribute('aria-label') ?? '') === t) ?? all.find((x) => x.innerText.trim().startsWith(t));
    if (!b) throw new Error('no button: ' + t);
    b.click();
  }, text);
const has = (t) => document.body.innerText.includes(t);
const statusHas = (t) => document.querySelector('[data-testid=status]')?.innerText.includes(t);

async function fakeCamera(page) {
  // The camera shows whatever QR code the test holds in front of it.
  await page.evaluateOnNewDocument(() => {
    const real = navigator.mediaDevices.getUserMedia.bind(navigator.mediaDevices);
    navigator.mediaDevices.getUserMedia = async (c) => {
      const s = await real(c);
      if (!c.video) return s;
      const cv = Object.assign(document.createElement('canvas'), { width: 720, height: 1280 });
      const g = cv.getContext('2d');
      const timer = setInterval(() => {
        g.fillStyle = '#777';
        g.fillRect(0, 0, 720, 1280);
        if (window.__qr) g.drawImage(window.__qr, 110, 390, 500, 500);
      }, 60);
      const out = cv.captureStream(15);
      const track = out.getVideoTracks()[0];
      const stop = track.stop.bind(track);
      track.stop = () => (clearInterval(timer), s.getTracks().forEach((t) => t.stop()), stop());
      return out;
    };
  });
}
async function blank({ url = URL_, width = 390, height = 844, name = 'new device' } = {}) {
  const ctx = await browser.createBrowserContext();
  const page = await ctx.newPage();
  page.on('pageerror', (e) => ok(`${name}: no page error`, false, e.message));
  await page.setViewport({ width, height, deviceScaleFactor: 1, isMobile: width < 700, hasTouch: width < 700 });
  await fakeCamera(page);
  await page.goto(url);
  await page.waitForSelector('form input');
  return page;
}
async function person(name, opts = {}) {
  const page = await blank({ ...opts, name });
  if (name === 'Amina') await shot(page, '1-welcome');
  const [a, b, c] = await page.$$('form input');
  await a.type(name);
  await b.type(name.toLowerCase());
  await c.type('Field team');
  await press(page, 'Start messaging');
  await page.waitForSelector('[data-testid=status]');
  return page;
}
const showQr = async (from, to) => {
  const data = await from.evaluate(() => document.querySelector('dialog canvas').toDataURL());
  await to.evaluate(async (d) => {
    const i = new Image();
    i.src = d;
    await i.decode();
    window.__qr = i;
  }, data);
};
const say = async (page, text) => {
  await page.type('textarea', text);
  await press(page, 'Send');
};
const go = (page, h) => page.evaluate((x) => (location.hash = x), h);
const lastStatus = (page) => page.evaluate(() => [...document.querySelectorAll('[data-status]')].at(-1)?.dataset.status);

/** Opens the menu of the message with this text, then presses each named item. */
async function menu(page, text, ...items) {
  await page.waitForFunction((t) => [...document.querySelectorAll('[data-msg]')].some((x) => x.innerText.includes(t)), {}, text);
  await page.evaluate((t) => [...document.querySelectorAll('[data-msg]')].findLast((x) => x.innerText.includes(t)).querySelector('[aria-label="Message options"]').click(), text);
  await choose(page, ...items);
}
async function choose(page, ...items) {
  for (const i of items) {
    const find = (t) => [...document.querySelectorAll('dialog.menu[open] button')].find((x) => x.innerText.trim() === t);
    await page.waitForFunction(find, {}, i);
    await page.evaluate((t) => [...document.querySelectorAll('dialog.menu[open] button')].find((x) => x.innerText.trim() === t).click(), i);
  }
}
const hasNot = (t) => !document.body.innerText.includes(t);

async function pair(a, b, delay = 0) {
  await a.click('[data-testid=status]');
  await press(a, 'Show my code');
  await a.waitForSelector('[data-testid=pair-code]');
  await b.click('[data-testid=status]');
  await press(b, 'Scan their code');
  await showQr(a, b);
  await b.waitForSelector('[data-testid=pair-code]', { timeout: 15_000 });
  await shot(b, '3-reply-code');
  const len = await a.evaluate(() => document.querySelector('[data-testid=pair-code]').dataset.code.length);
  ok('B read A’s QR code through the camera', true, `${len} characters`);
  await new Promise((r) => setTimeout(r, delay));
  await showQr(b, a);
  await press(a, 'Scan their reply');
  await until('A read B’s reply and both connected', a, () => !!document.querySelector('[data-testid=paired]'));
  await until('B sees the connection too', b, () => !!document.querySelector('[data-testid=paired]'));
}

async function hotspot() {
  const [a, b] = await Promise.all([person('Amina'), person('Brian')]);
  await until('starts in Airplane Mode', a, statusHas, '✈️ Airplane Mode – Saved Locally (0 Queued)');
  await pair(a, b, 25_000); // people are slow with a second scan, so the reply waits
  await until('status shows the hotspot peer', a, statusHas, '🟡 Offline – Local Hotspot P2P (1 Peer Connected)');
  await press(a, 'Open chat');
  await a.waitForSelector('textarea');
  await say(a, 'No data, no problem');
  await until('delivered (double check)', a, () => +[...document.querySelectorAll('[data-status]')].at(-1)?.dataset.status >= 2);
  await press(b, 'Open chat');
  await until('B sees the message', b, has, 'No data, no problem');
  await until('read (blue check)', a, () => [...document.querySelectorAll('[data-status]')].at(-1)?.dataset.status === '3');

  await b.evaluate(() => document.querySelector('[aria-label="Message options"]').click());
  await b.waitForSelector('[aria-label="React 👍"]');
  await press(b, 'React 👍');
  await until('reaction reaches A', a, () => !!document.querySelector('[aria-label^="👍 from"]'));

  await b.evaluate(() => document.querySelector('[aria-label="Message options"]').click());
  await b.waitForSelector('dialog.menu[open]');
  await press(b, 'Reply');
  await say(b, 'Replying over the hotspot');
  await until('reply arrives with its quote', a, () => document.body.innerText.includes('Replying over the hotspot') && document.body.innerText.split('No data, no problem').length > 2);

  await press(a, 'Record a voice note');
  await a.waitForSelector('[aria-label="Send voice note"]');
  await new Promise((r) => setTimeout(r, 1500));
  await press(a, 'Send voice note');
  await until('voice note arrives and is playable', b, () => document.querySelector('audio')?.readyState >= 1);

  await a.evaluate(async () => {
    const c = Object.assign(document.createElement('canvas'), { width: 2400, height: 1600 });
    const g = c.getContext('2d');
    // Grain like a real photo's. Flat artwork is smaller as PNG and is rightly left alone.
    const px = g.createImageData(2400, 1600);
    for (let i = 0; i < px.data.length; i++) px.data[i] = i % 4 === 3 ? 255 : 90 + ((i / 9600) % 100) + Math.random() * 30;
    g.putImageData(px, 0, 0);
    const blob = await new Promise((r) => c.toBlob(r, 'image/png'));
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'site.png', { type: 'image/png' }));
    dt.items.add(new File([new Uint8Array(3e6).map((_, i) => i * 31)], 'report.pdf', { type: 'application/pdf' }));
    const input = document.querySelector('input[type=file]');
    input.files = dt.files;
    input.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await a.waitForSelector('[aria-label="Send"]');
  await press(a, 'Send');
  await until('photo arrives at all', b, () => !!document.querySelector('img[alt^="site."]'));
  await until('photo arrives compressed to 1600px', b, () => document.querySelector('img[alt="site.jpg"]')?.naturalWidth === 1600);
  await until('3 MB file arrives', b, () => !!document.querySelector('a[download="report.pdf"]'));
  await shot(b, '4-chat');

  // Free some space on B, then change our mind
  const back = await b.evaluate(() => location.hash);
  const storage = async (p) => {
    await go(p, '#/people');
    await p.waitForSelector('[aria-label="Settings"]');
    await press(p, 'Settings');
    await press(p, 'Space used');
    await p.waitForSelector('[data-testid=files-total]');
  };
  await storage(a);
  await until('A sees that B has everything A sent', a, () => {
    const d = [...document.querySelectorAll('dialog')].at(-1);
    return d.querySelectorAll('li').length === 3 && !d.innerText.includes('may not have it');
  });
  await storage(b);
  await until('storage lists the photo, file and voice note', b, () => [...document.querySelectorAll('dialog')].at(-1).querySelectorAll('li').length === 3);
  await shot(b, '11-storage');
  b.once('dialog', (d) => d.accept());
  await b.evaluate(() => [...document.querySelectorAll('dialog')].at(-1).querySelector('label input[type=checkbox]').click());
  await press(b, 'Delete 3 files');
  await until('they are deleted', b, has, 'No photos or files to delete');
  ok('space is freed', (await b.$eval('[data-testid=files-total]', (e) => e.innerText)).startsWith('0'));
  await press(b, 'Close');
  await go(b, back);
  await until('the messages stay, with the files marked as gone', b, () => document.body.innerText.split('Not on this device').length === 4);
  await new Promise((r) => setTimeout(r, 6000));
  ok('they do not come back by themselves', await b.evaluate(() => document.body.innerText.split('Not on this device').length === 4));
  await shot(b, '12-gone');
  await b.evaluate(() => [...document.querySelectorAll('button')].filter((x) => x.innerText === 'Get it again').forEach((x) => x.click()));
  await until('and can be fetched again', b, () => !document.body.innerText.includes('Not on this device') && !!document.querySelector('img[alt="site.jpg"]') && !!document.querySelector('a[download="report.pdf"]'));

  await go(a, '#/mail');
  await press(a, 'Write');
  await a.waitForSelector('[aria-label="To"]');
  await a.type('[aria-label="To"]', 'Bri');
  await a.waitForFunction(() => document.querySelector('dialog ul button'));
  await a.evaluate(() => document.querySelector('dialog ul button').click());
  await a.type('[aria-label="Subject"]', 'Site visit on Friday');
  await a.type('[aria-label="Message body"]', 'Please bring the forms.');
  await a.evaluate(() => document.querySelector('dialog form').requestSubmit());
  await go(b, '#/mail');
  await until('mail reaches B’s inbox', b, has, 'Site visit on Friday');
  await b.evaluate(() => [...document.querySelectorAll('button')].find((x) => x.innerText.includes('Site visit')).click());
  await until('mail opens', b, has, 'Please bring the forms.');
  await b.evaluate(() => [...document.querySelectorAll('details label')].find((x) => x.textContent.includes('Urgent')).click());
  await shot(b, '5-mail');
  await press(a, 'Sent');
  await until('A’s copy is in Sent and marked read', a, () => document.querySelector('[data-status]')?.dataset.status === '3');

  // Drop the link, write on both sides, pair again.
  await b.reload();
  await until('A notices the lost link', a, statusHas, '✈️ Airplane Mode');
  await go(a, '#/chats');
  await a.evaluate(() => document.querySelector('section .row').click());
  await a.waitForSelector('textarea');
  await say(a, 'Written with the radios off');
  await until('the message is queued', a, statusHas, '(1 Queued)');
  ok('it shows a clock', (await lastStatus(a)) === '0');
  await a.reload();
  await until('the queue survives closing the app', a, statusHas, '(1 Queued)');
  await shot(a, '6-queued');
  await pair(a, b);
  await until('the outbox empties by itself', a, statusHas, '(1 Peer Connected)');
  await press(b, 'Open chat');
  await until('B gets the queued message', b, has, 'Written with the radios off');
  ok('exactly once', (await b.evaluate(() => document.querySelector('[data-testid=messages]').innerText.split('Written with the radios off').length - 1)) === 1);

  // The message menu, opened the way a thumb does it
  await press(a, 'Open chat');
  await a.waitForSelector('textarea');
  await say(a, 'Typed this by mistake');
  await until('B has the message', b, has, 'Typed this by mistake');
  const spot = await a.evaluate(() => {
    const r = [...document.querySelectorAll('[data-msg]')].at(-1).querySelector('.bubble').getBoundingClientRect();
    return [r.x + r.width / 2, r.y + r.height / 2];
  });
  await a.touchscreen.touchStart(...spot);
  await new Promise((r) => setTimeout(r, 150));
  await a.touchscreen.touchEnd();
  await new Promise((r) => setTimeout(r, 600));
  ok('a quick tap does not open the menu', !(await a.$('dialog.menu[open]')));
  await a.touchscreen.touchStart(...spot);
  await new Promise((r) => setTimeout(r, 700));
  await a.touchscreen.touchEnd();
  await new Promise((r) => setTimeout(r, 200));
  ok('pressing and holding opens it', !!(await a.$('dialog.menu[open]')));
  ok('it fits on the screen', await a.evaluate(() => {
    const r = document.querySelector('dialog.menu').getBoundingClientRect();
    return r.left >= 0 && r.top >= 0 && r.right <= innerWidth && r.bottom <= innerHeight;
  }));
  await shot(a, '13-menu');
  await choose(a, 'Delete');
  await shot(a, '14-delete');
  await choose(a, 'Delete for everyone');
  await until('text deleted for everyone disappears from B', b, () => !document.body.innerText.includes('Typed this by mistake') && document.body.innerText.includes('This message was deleted'));
  await until('and from A', a, () => !document.body.innerText.includes('Typed this by mistake') && document.body.innerText.includes('You deleted this message'));
  await menu(b, 'Written with the radios off', 'Delete', 'Delete for me');
  await until('text deleted for me disappears from B', b, hasNot, 'Written with the radios off');
  await new Promise((r) => setTimeout(r, 1000));
  ok('but A still has it', await a.evaluate(has, 'Written with the radios off'));
  await b.evaluate(() => [...document.querySelectorAll('[data-msg]')].find((x) => x.querySelector('a[download="report.pdf"]')).querySelector('[aria-label="Message options"]').click());
  await choose(b, 'Forward');
  await b.waitForSelector('dialog[open] li input[type=checkbox]');
  await b.evaluate(() => document.querySelector('dialog[open] li input[type=checkbox]').click());
  await shot(b, '15-forward');
  await b.evaluate(() => [...document.querySelectorAll('dialog[open] button')].find((x) => x.innerText.trim() === 'Forward').click());
  await until('a forwarded photo and file arrive, marked as forwarded', a, () => {
    const m = [...document.querySelectorAll('[data-msg]')].at(-1);
    return m.innerText.includes('Forwarded') && !!m.querySelector('a[download="report.pdf"]') && !!m.querySelector('img');
  });
  await menu(a, 'Replying over the hotspot', 'Reply');
  await say(a, 'Reply from the menu');
  await until('reply from the menu works', b, has, 'Reply from the menu');
}

async function online() {
  const a = await person('Amina', { width: 1200, height: 800 });
  await until('goes online', a, statusHas, '🟢 Online (Global Sync Active)');
  await go(a, '#/people');
  await a.waitForSelector('[data-testid=invite]');
  const link = await a.$eval('[data-testid=invite]', (e) => e.dataset.link);
  const b = await person('Brian', { url: link });
  const c = await person('Chen', { url: link });
  await until('opening the invite leads straight to the chat', b, () => !!document.querySelector('textarea'));
  await until('A gains both contacts', a, () => document.body.innerText.includes('Brian') && document.body.innerText.includes('Chen'));
  await say(b, 'Hello from the invite');
  await until('B’s message is delivered over the internet', b, () => +document.querySelector('[data-status]')?.dataset.status >= 2);

  await go(a, '#/chats');
  await until('A sees it in the list', a, has, 'Hello from the invite');
  await press(a, 'New group');
  await a.waitForSelector('dialog input');
  await a.type('dialog input', 'Survey crew');
  for (const who of ['Brian', 'Chen']) {
    await a.type('[aria-label="Add people"]:not(button)', who);
    await a.waitForFunction((w) => [...document.querySelectorAll('dialog ul button')].some((x) => x.innerText.includes(w)), {}, who);
    await a.evaluate((w) => [...document.querySelectorAll('dialog ul button')].find((x) => x.innerText.includes(w)).click(), who);
  }
  await press(a, 'Create group');
  await a.waitForSelector('textarea');
  await say(a, 'Welcome to the crew');
  for (const [p, name] of [[b, 'Brian'], [c, 'Chen']]) {
    await go(p, '#/chats');
    await until(`${name} is in the group`, p, has, 'Survey crew');
    await p.evaluate(() => [...document.querySelectorAll('section .row')].find((x) => x.innerText.includes('Survey crew')).click());
    await until(`${name} reads the group message`, p, has, 'Welcome to the crew');
  }
  await until('group message shows read by everyone', a, () => [...document.querySelectorAll('[data-status]')].at(-1)?.dataset.status === '3');
  await say(c, 'Glad to be here');
  await until('B gets Chen’s message, though they never exchanged invites', b, has, 'Glad to be here');
  await shot(a, '7-desktop');

  // A mails both, then disappears. B and C must manage without the person who introduced them.
  await go(a, '#/mail');
  await press(a, 'Write');
  await a.waitForSelector('[aria-label="To"]');
  for (const who of ['Brian', 'Chen']) {
    await a.type('[aria-label="To"]', who);
    await a.waitForFunction((w) => [...document.querySelectorAll('dialog ul button')].some((x) => x.innerText.includes(w)), {}, who);
    await a.evaluate((w) => [...document.querySelectorAll('dialog ul button')].find((x) => x.innerText.includes(w)).click(), who);
  }
  await a.type('[aria-label="Subject"]', 'Rota');
  await a.type('[aria-label="Message body"]', 'Who can do Monday?');
  await a.evaluate(() => document.querySelector('dialog form').requestSubmit());
  await go(b, '#/people');
  await until('B connects directly to Chen', b, () =>
    [...document.querySelectorAll('button.row')].some((x) => x.innerText.includes('Chen') && x.innerText.includes('Connected online')));
  for (const p of [b, c]) {
    await go(p, '#/mail');
    await until('group mail arrives', p, has, 'Rota');
  }
  await a.close();
  await b.evaluate(() => [...document.querySelectorAll('button.row')].find((x) => x.innerText.includes('Rota')).click());
  await until('B opens the mail', b, has, 'Who can do Monday?');
  await press(b, 'Reply all');
  await b.waitForSelector('dialog [aria-label="Message body"]');
  ok('Reply all keeps both people', await b.evaluate(() => ['Amina', 'Chen'].every((n) => document.querySelector('dialog [aria-label="Remove ' + n + '"]'))));
  await b.type('[aria-label="Message body"]', 'Monday is mine');
  await b.evaluate(() => document.querySelector('dialog form').requestSubmit());
  await until('Chen gets the reply while A is gone', c, has, 'Monday is mine');
  await go(c, '#/chats');
  await c.waitForFunction(() => [...document.querySelectorAll('section .row')].some((x) => x.innerText.includes('Survey crew')));
  await c.evaluate(() => [...document.querySelectorAll('section .row')].find((x) => x.innerText.includes('Survey crew')).click());
  await c.waitForSelector('textarea');
  await say(c, 'Amina is offline now');
  await go(b, '#/chats');
  await until('B gets a group message while A is gone', b, has, 'Amina is offline now');
}

async function relay() {
  const p = spawn(process.execPath, ['server/local-relay.js'], { env: { ...process.env, PORT: '8455' }, stdio: ['ignore', 'pipe', 'inherit'] });
  try {
    await new Promise((r) => p.stdout.once('data', r));
    const [a, b] = await Promise.all([person('Amina'), person('Brian')]);
    for (const x of [a, b]) {
      await go(x, '#/people');
      await x.waitForSelector('[aria-label="Settings"]');
      await press(x, 'Settings');
      await x.waitForSelector('dialog input[inputmode=url]');
      await x.type('dialog input[inputmode=url]', 'wss://localhost:8455');
      await x.evaluate(() => document.querySelector('dialog form').requestSubmit());
    }
    await until('both find each other through the relay', a, () => document.body.innerText.includes('Connected through the office relay'));
    await until('status counts the relay peer', a, statusHas, '🟡 Offline – Local Hotspot P2P (1 Peer Connected)');
    await a.evaluate(() => [...document.querySelectorAll('button.row')].find((x) => x.innerText.includes('Brian')).click());
    await a.waitForSelector('textarea');
    await say(a, 'Over the office Wi-Fi');
    await go(b, '#/chats');
    await until('message arrives', b, has, 'Over the office Wi-Fi');
    await until('and is delivered', a, () => +document.querySelector('[data-status]')?.dataset.status >= 2);
  } finally {
    p.kill();
  }
}

async function mailServer() {
  const store = mkdtempSync(join(tmpdir(), 'mchat-'));
  const p = process.env.SERVER ? undefined : spawn(process.execPath, ['node_modules/wrangler/bin/wrangler.js', 'dev', '--port', '8791', '--persist-to', store,
    '--var', `ORIGINS:http://localhost:${port}`, '--show-interactive-dev-session=false'], { cwd: 'server/cloud', stdio: ['ignore', 'pipe', 'pipe'] });
  let log = p ? '' : 'Ready on ' + process.env.SERVER;
  p?.stdout.on('data', (d) => (log += d));
  p?.stderr.on('data', (d) => (log += d));
  const reopen = async (page) => {
    const next = await page.browserContext().newPage();
    next.on('pageerror', (e) => ok('no page error', false, e.message));
    await next.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await fakeCamera(next);
    await page.close();
    await next.goto(URL_);
    await next.waitForSelector('[data-testid=status]');
    return next;
  };
  try {
    for (let i = 0; i < 60 && !/Ready on/.test(log); i++) await new Promise((r) => setTimeout(r, 500));
    ok('server starts', /Ready on/.test(log), /Ready on/.test(log) ? '' : log.slice(-600));
    let a = await person('Amina');
    await until('reaches the server', a, statusHas, '🟢 Online');

    // Handles
    let b = await blank({ name: 'Brian' });
    const [n1, n2] = await b.$$('form input');
    await n1.type('Brian');
    await n2.type('AMINA');
    await press(b, 'Start messaging');
    await until('a taken handle is refused, whatever its capitals', b, has, 'already uses @AMINA');
    await n2.evaluate((e) => (e.focus(), e.select()));
    await n2.type('brian');
    await press(b, 'Start messaging');
    await until('Brian joins', b, statusHas, '🟢 Online');
    await new Promise((r) => setTimeout(r, 1500));

    // Delivery while the other person is away
    const bHome = await b.browserContext().newPage(); // keeps his browser profile alive
    await b.close();
    await go(a, '#/people');
    await a.waitForSelector('[aria-label="Add someone by handle"]');
    await a.type('[aria-label="Add someone by handle"]', '@brian');
    await press(a, 'Add');
    await a.waitForSelector('textarea');
    await say(a, 'Sent while you were away');
    await until('shows one check once the server has it', a, () => [...document.querySelectorAll('[data-status]')].at(-1)?.dataset.status === '1');
    let aHome = await a.browserContext().newPage();
    await a.close();
    b = await reopen(bHome);
    await until('Brian gets it with Amina gone', b, has, 'Sent while you were away');
    await b.evaluate(() => document.querySelector('section .row').click());
    await b.waitForSelector('textarea');
    await say(b, 'And I replied while you were');
    await until('his reply is accepted', b, () => [...document.querySelectorAll('[data-status]')].at(-1)?.dataset.status === '1');
    a = await reopen(aHome);
    await until('Amina gets the reply', a, has, 'And I replied while you were');
    await a.evaluate(() => document.querySelector('section .row').click());
    await until('and sees hers was read', a, () => document.querySelector('[data-status]')?.dataset.status === '3');
    await go(a, '#/people');
    await until('Brian’s handle is confirmed as his', a, () => !!document.querySelector('[aria-label="This handle is theirs"]'));

    // A second device
    const pc = await blank({ width: 1200, height: 800, name: 'Amina PC' });
    await press(pc, 'I already have an account');
    await pc.waitForSelector('[data-testid=link-code]');
    await new Promise((r) => setTimeout(r, 500));
    await shot(pc, '8-join');
    a.on('dialog', (d) => d.accept());
    await press(a, 'Settings');
    await a.waitForFunction(() => [...document.querySelectorAll('dialog button')].some((x) => x.innerText.includes('Link a device') && !x.disabled));
    await press(a, 'Link a device');
    await a.waitForSelector('[aria-label="Paste its code"]');
    await a.type('[aria-label="Paste its code"]', 'nonsense');
    await a.keyboard.press('Enter');
    await new Promise((r) => setTimeout(r, 400));
    ok('a wrong pasted code leaves the screen open', (await a.$$('dialog[open]')).length === 2);
    const link = await pc.evaluate(() => document.querySelector('canvas').toDataURL());
    await a.evaluate(async (d) => {
      const i = new Image();
      i.src = d;
      await i.decode();
      window.__qr = i;
    }, link);
    await until('PC signs in from the phone’s scan', pc, statusHas, '🟢 Online');
    await until('old chats appear on the PC', pc, has, 'And I replied while you were');
    await pc.evaluate(() => document.querySelector('section .row').click());
    await until('with the full history', pc, has, 'Sent while you were away');
    await say(pc, 'Typed on the PC');
    await until('Brian gets the PC message', b, has, 'Typed on the PC');
    await go(a, '#/chats');
    await a.reload();
    await until('the phone shows it too', a, has, 'You: Typed on the PC');
    await say(b, 'Reaches both');
    await until('PC receives', pc, has, 'Reaches both');
    await until('phone receives', a, has, 'Reaches both');
    await until('reading on the PC clears the phone’s unread count', a, () => !document.querySelector('section .row .bg-read'));
    await shot(pc, '9-pc');

    // Deleting on one device
    await say(b, 'Only hidden for Amina');
    await until('PC has it', pc, has, 'Only hidden for Amina');
    await until('phone has it', a, has, 'Only hidden for Amina');
    await menu(pc, 'Only hidden for Amina', 'Delete', 'Delete for me');
    await until('deleting for me on the PC clears it there', pc, () => ![...document.querySelectorAll('[data-msg]')].some((x) => x.innerText.includes('Only hidden')));
    await until('and on the phone', a, hasNot, 'Only hidden for Amina');
    ok('but not for Brian', await b.evaluate(has, 'Only hidden for Amina'));
    await menu(pc, 'Typed on the PC', 'Delete', 'Delete for everyone');
    await until('deleting for everyone reaches Brian through the server', b, () => !document.body.innerText.includes('Typed on the PC') && document.body.innerText.includes('This message was deleted'));

    // Lost phone
    await go(a, '#/people');
    await a.waitForSelector('[aria-label="Settings"]');
    await press(a, 'Settings');
    await a.waitForFunction(() => [...document.querySelectorAll('dialog li')].length === 2);
    await shot(a, '10-devices');
    await press(a, 'Recovery code');
    await a.waitForSelector('[data-testid=recovery]');
    const code = await a.$eval('[data-testid=recovery]', (e) => e.innerText);
    const fresh = await blank({ name: 'New phone' });
    await press(fresh, 'I already have an account');
    await fresh.waitForSelector('input.font-mono');
    await fresh.type('input.font-mono', code.toLowerCase());
    await press(fresh, 'Recover account');
    await until('the recovery code signs a new phone in', fresh, statusHas, '🟢 Online');
    await go(fresh, '#/people');
    await until('with contacts', fresh, () => document.body.innerText.includes('Brian') && document.body.innerText.includes('Amina'));
    await go(fresh, '#/chats');
    await until('and chats', fresh, has, 'Reaches both');

    // Removing a device
    await a.reload();
    await a.waitForSelector('[aria-label="Settings"]');
    await press(a, 'Settings');
    await a.waitForFunction(() => [...document.querySelectorAll('dialog li button')].some((x) => !x.disabled));
    await a.evaluate(() => document.querySelector('dialog li button').click());
    await until('a removed PC is signed out', pc, has, 'Start messaging');
    ok('and its data erased', await pc.evaluate(async () => !(await indexedDB.databases()).length || !document.body.innerText.includes('Reaches both')));

    // Every device lost, with a message on the way that none of them ever received
    const long = 'x'.repeat(250_000);
    await b.evaluate((t) => {
      const box = document.querySelector('textarea');
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set.call(box, t);
      box.dispatchEvent(new Event('input', { bubbles: true }));
    }, long);
    await press(b, 'Send');
    await until('a very long message is delivered in parts', a, async (n) => {
      const r = await new Promise((done) => (indexedDB.open('m-chat').onsuccess = (e) => done(e.target.result)));
      const all = await new Promise((done) => (r.transaction('messages').objectStore('messages').getAll().onsuccess = (e) => done(e.target.result)));
      r.close();
      return all.some((m) => m.text.length === n);
    }, long.length);
    for (const p of [a, fresh, pc]) await p.browserContext().close();
    await new Promise((r) => setTimeout(r, 500));
    await say(b, 'Did you find your phone?');
    await until('Brian’s message waits on the server', b, () => [...document.querySelectorAll('[data-status]')].at(-1)?.dataset.status === '1');
    const last = await blank({ name: 'Replacement phone' });
    await press(last, 'I already have an account');
    await last.waitForSelector('input.font-mono');
    await last.type('input.font-mono', code);
    await press(last, 'Recover account');
    await until('a replacement phone gets the message its lost one never did', last, has, 'Did you find your phone?');
    await last.evaluate(() => document.querySelector('section .row').click());
    await until('and the older history comes back from Brian', last, has, 'Sent while you were away');
    await say(last, 'I did, thanks');
    await until('and the chat carries on', b, has, 'I did, thanks');
    if (/Error|exception/i.test(log)) console.log(log.split('\n').filter((l) => /error|exception/i.test(l)).slice(0, 5).join('\n'));
  } catch (e) {
    console.log(log.slice(log.indexOf('Ready on')).slice(-2500));
    throw e;
  } finally {
    p?.kill();
    await new Promise((r) => setTimeout(r, 800));
    try {
      rmSync(store, { recursive: true, force: true });
    } catch {
      /* the server may still be letting go of its files */
    }
  }
}

async function pwa() {
  const a = await person('Amina');
  const m = await a.evaluate(async () => {
    const href = document.querySelector('link[rel=manifest]').href;
    const j = await (await fetch(href)).json();
    const icons = await Promise.all(j.icons.map(async (i) => (await fetch(new URL(i.src, href))).ok));
    return { file: href.split('/').pop(), start: j.start_url, icons, purposes: j.icons.map((i) => i.sizes + ' ' + i.purpose) };
  });
  ok('manifest.json and every icon load', m.file === 'manifest.json' && m.icons.every(Boolean), JSON.stringify(m.purposes));
  await until('service worker takes control', a, () => !!navigator.serviceWorker.controller);
  await a.evaluate(() => navigator.serviceWorker.ready);
  const off = [];
  a.on('request', (r) => {
    const h = new URL(r.url()).hostname;
    if (!['localhost', '0.peerjs.com', new URL(URL_).hostname, ''].includes(h)) off.push(r.url());
  });
  await a.reload();
  await a.waitForSelector('[data-testid=status]');
  ok('loads nothing from third-party sites', !off.length, off.join(' '));
  if (server) {
    await server.close();
    server = undefined;
  }
  await a.setOfflineMode(true);
  await a.reload();
  await until('opens with the network off', a, statusHas, '✈️ Airplane Mode');
  const font = await a.evaluate(async () => {
    const got = await document.fonts.load('16px "Figtree Variable"', 'Chats').catch((e) => String(e));
    return Array.isArray(got) ? got.map((f) => f.status).join() : got;
  });
  ok('bundled font loads offline', font === 'loaded', font);
  ok('identity is still there', await a.evaluate(() => !document.querySelector('input[autocomplete=name]')));
}

try {
  await { hotspot, online, relay, pwa, server: mailServer }[which]();
} catch (e) {
  console.log('STOP ', e.message);
  for (const c of browser.browserContexts())
    for (const p of await c.pages())
      console.log('  page:', await p.evaluate(() => location.hash + ' ' + document.body.innerText.replace(/\s+/g, ' ').slice(0, 400)).catch(() => 'unreadable'));
  process.exitCode = 1;
} finally {
  await browser.close();
  await server?.close();
}
process.exit();
