#!/usr/bin/env node
/*
 * M Chat local relay, for an office Wi-Fi where one laptop can stay on.
 * It needs no internet. It only passes encrypted frames between people on the same
 * network and keeps nothing: no messages, no names, no log of who spoke to whom.
 *
 *   npm run relay            (build the app first if you also want it served from here)
 *
 * PORT (default 8443) serves https:// and wss://. Browsers refuse a plain ws://
 * connection from an https:// page, so the relay makes its own certificate.
 */
import { createServer } from 'node:https';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import { dirname, extname, join, normalize, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import selfsigned from 'selfsigned';
import { WebSocketServer } from 'ws';

const here = dirname(fileURLToPath(import.meta.url));
const dist = join(here, '..', 'dist');
const certDir = join(here, '.cert');
const port = Number(process.env.PORT ?? 8443);
const MAX_FRAME = 64 * 1024;
const MAX_CLIENTS = 200;

const ips = Object.values(networkInterfaces()).flat()
  .filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);

async function certificate() {
  const file = join(certDir, 'relay.json');
  if (existsSync(file)) {
    const saved = JSON.parse(readFileSync(file, 'utf8'));
    if (saved.expires > Date.now() && ips.every((ip) => saved.ips.includes(ip))) return saved;
  }
  const days = 365;
  const pems = await selfsigned.generate([{ name: 'commonName', value: 'M Chat local relay' }], {
    keySize: 2048,
    algorithm: 'sha256',
    notAfterDate: new Date(Date.now() + days * 864e5),
    extensions: [
      { name: 'basicConstraints', cA: false },
      {
        name: 'subjectAltName',
        altNames: [{ type: 2, value: 'localhost' }, ...['127.0.0.1', ...ips].map((ip) => ({ type: 7, ip }))],
      },
    ],
  });
  const out = { key: pems.private, cert: pems.cert, ips, expires: Date.now() + (days - 1) * 864e5 };
  mkdirSync(certDir, { recursive: true });
  writeFileSync(file, JSON.stringify(out), { mode: 0o600 });
  return out;
}

const TYPES = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.woff2': 'font/woff2',
};

function serve(req, res) {
  const send = (code, type, body) => {
    res.writeHead(code, { 'content-type': type, 'x-content-type-options': 'nosniff' });
    res.end(body);
  };
  if (req.method !== 'GET' && req.method !== 'HEAD') return send(405, 'text/plain', 'Method not allowed');
  let path;
  try {
    path = decodeURIComponent(new URL(req.url, 'https://relay').pathname).replace(/^\/m-chat\//, '/');
  } catch {
    return send(400, 'text/plain', 'Bad request');
  }
  const file = normalize(join(dist, path === '/' ? 'index.html' : path));
  if (file.startsWith(dist + sep) && existsSync(file) && statSync(file).isFile()) {
    return send(200, TYPES[extname(file)] ?? 'application/octet-stream', readFileSync(file));
  }
  send(200, TYPES['.html'], '<!doctype html><meta name=viewport content="width=device-width"><title>M Chat relay</title>' +
    '<body style="font:18px system-ui;padding:2rem"><h1>Relay is running</h1><p>This device now trusts the relay. ' +
    'Go back to M Chat, open Settings and enter this address as the office relay.</p>');
}

const { key, cert } = await certificate();
const server = createServer({ key, cert }, serve);
const wss = new WebSocketServer({ server, maxPayload: MAX_FRAME });
/** @type {Map<string, import('ws').WebSocket>} */
const clients = new Map();
const tell = (ws, m) => ws.readyState === 1 && ws.send(JSON.stringify(m));

wss.on('connection', (ws) => {
  let addr = '';
  ws.isAlive = true;
  ws.on('pong', () => (ws.isAlive = true));
  ws.on('error', () => ws.terminate());
  ws.on('message', (data, binary) => {
    if (!binary) {
      let m;
      try {
        m = JSON.parse(data.toString());
      } catch {
        return ws.close();
      }
      if (addr || m.t !== 'join' || !/^[0-9a-f]{40}$/.test(m.addr) || clients.size >= MAX_CLIENTS) return;
      const old = clients.get(m.addr);
      addr = m.addr;
      tell(ws, { t: 'peers', addrs: [...clients.keys()].filter((a) => a !== addr) });
      clients.set(addr, ws);
      old?.terminate();
      for (const [a, c] of clients) if (a !== addr) tell(c, { t: 'joined', addr });
      return;
    }
    if (!addr || data.length < 21) return;
    const to = clients.get(data.subarray(0, 20).toString('hex'));
    if (to?.readyState !== 1) return;
    // Replace the recipient with the true sender, so an address cannot be faked.
    Buffer.from(addr, 'hex').copy(data, 0);
    to.send(data);
  });
  ws.on('close', () => {
    if (!addr || clients.get(addr) !== ws) return;
    clients.delete(addr);
    for (const c of clients.values()) tell(c, { t: 'left', addr });
  });
});

setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) {
      ws.terminate();
      continue;
    }
    ws.isAlive = false;
    ws.ping();
  }
}, 20_000).unref();

server.listen(port, () => {
  console.log('\nM Chat local relay is running. On each phone or computer:\n');
  for (const ip of ips.length ? ips : ['localhost']) {
    console.log(`  1. Open  https://${ip}:${port}  once and accept the certificate warning`);
    console.log(`  2. In M Chat, Settings > Office relay, enter  wss://${ip}:${port}\n`);
  }
});
