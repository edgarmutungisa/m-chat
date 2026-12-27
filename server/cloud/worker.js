/*
 * M Chat server for Cloudflare's free plan.
 *
 *   Registry  one object:       handle -> account, so every handle is unique
 *   Box       one per account:  sealed post waiting for each of its devices
 *   Link      one per linking:  passes a sealed account key to a new device
 *
 * Message contents are encrypted before they arrive. The server can see account
 * ids, handles, sizes and times, but never names, text or subjects.
 */
import { DurableObject } from 'cloudflare:workers';

const HANDLE = /^[a-z0-9][a-z0-9_.-]{1,29}$/;
const ADDR = /^[0-9a-f]{40}$/;
const MAX_SLOTS = 5;
const MAX_POST = 260_000; // characters of base64
const MAX_SNAP = 700_000;
const MAX_QUEUE = 1000; // items waiting for one device
const MAX_FROM = 300; // of which from one sender
const POSTS_PER_MINUTE = 240;
const KEEP = 30 * 864e5;
const BATCH = 50;

const unb64 = (s) => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
const say = (ws, m) => {
  try {
    ws.send(JSON.stringify(m));
  } catch {
    /* already closed; stored items are sent again next time */
  }
};
const registry = (env) => env.REGISTRY.get(env.REGISTRY.idFromName('registry'));

async function addressOf(id) {
  const d = await crypto.subtle.digest('SHA-256', new TextEncoder().encode('mchat-addr|' + id));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, '0')).join('').slice(0, 40);
}

export default {
  async fetch(req, env) {
    const url = new URL(req.url);
    const origin = req.headers.get('Origin') ?? '';
    if (!env.ORIGINS.split(',').map((s) => s.trim()).includes(origin)) return new Response('M Chat server', { status: 403 });
    const [, kind, key = ''] = url.pathname.split('/');
    const upgrade = req.headers.get('Upgrade') === 'websocket';
    if (kind === 'handle' && req.method === 'GET') {
      const h = decodeURIComponent(key).toLowerCase();
      const id = HANDLE.test(h) ? await registry(env).lookup(h) : null;
      return Response.json({ id }, { headers: { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } });
    }
    if (kind === 'box' && upgrade && ADDR.test(key)) return env.BOX.get(env.BOX.idFromName(key)).fetch(req);
    if (kind === 'link' && upgrade && ADDR.test(key)) return env.LINK.get(env.LINK.idFromName(key)).fetch(req);
    return new Response('Not found', { status: 404 });
  },
};

export class Registry extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec('CREATE TABLE IF NOT EXISTS handles (handle TEXT PRIMARY KEY, id TEXT NOT NULL UNIQUE) WITHOUT ROWID');
  }
  lookup(handle) {
    return this.sql.exec('SELECT id FROM handles WHERE handle = ?', handle).toArray()[0]?.id ?? null;
  }
  claim(handle, id) {
    if (!HANDLE.test(handle)) return 'bad';
    const owner = this.lookup(handle);
    if (owner) return owner === id ? 'ok' : 'taken';
    const known = this.sql.exec('SELECT 1 FROM handles WHERE id = ?', id).toArray().length;
    if (!known && this.sql.exec('SELECT COUNT(*) AS n FROM handles').one().n >= Number(this.env.MAX_ACCOUNTS)) return 'full';
    if (known) this.sql.exec('UPDATE handles SET handle = ? WHERE id = ?', handle, id);
    else this.sql.exec('INSERT INTO handles VALUES (?, ?)', handle, id);
    return 'ok';
  }
}

export class Box extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.last = 0;
    this.rate = { at: 0, n: 0 };
    // Answered without waking this object, so idle connections cost nothing.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair('ping', 'pong'));
    this.open = this.sql.exec("SELECT 1 FROM sqlite_master WHERE name = 'q'").toArray().length > 0;
  }

  create() {
    if (this.open) return;
    this.sql.exec('CREATE TABLE meta (k TEXT PRIMARY KEY, v TEXT) WITHOUT ROWID');
    this.sql.exec('CREATE TABLE dev (slot INTEGER PRIMARY KEY)');
    this.sql.exec('CREATE TABLE q (n INTEGER PRIMARY KEY, slot INTEGER, src TEXT, d TEXT)');
    this.open = true;
  }
  slots() {
    return this.sql.exec('SELECT slot FROM dev ORDER BY slot').toArray().map((r) => r.slot);
  }
  meta(k) {
    return this.sql.exec('SELECT v FROM meta WHERE k = ?', k).toArray()[0]?.v ?? null;
  }
  addSlot() {
    const used = this.slots();
    // Numbers are not reused, so post for a removed device can never reach a new one.
    const next = Number(this.meta('next') ?? 1);
    if (used.length >= MAX_SLOTS) return -1;
    this.sql.exec('INSERT INTO dev VALUES (?)', next);
    this.sql.exec('INSERT OR REPLACE INTO meta VALUES (?, ?)', 'next', String(next + 1));
    return next;
  }
  tellDevices() {
    const slots = this.slots();
    for (const ws of this.ctx.getWebSockets()) {
      if (ws.deserializeAttachment()?.ready) say(ws, { t: 'devices', slots });
    }
  }

  async fetch(req) {
    const [client, server] = Object.values(new WebSocketPair());
    const addr = new URL(req.url).pathname.split('/')[2];
    const nonce = crypto.randomUUID();
    this.ctx.acceptWebSocket(server);
    server.serializeAttachment({ addr, nonce });
    say(server, { t: 'nonce', nonce });
    return new Response(null, { status: 101, webSocket: client });
  }

  async webSocketMessage(ws, raw) {
    if (typeof raw !== 'string' || raw.length > MAX_SNAP + 1000) return ws.close(1009, 'too large');
    let m;
    try {
      m = JSON.parse(raw);
    } catch {
      return ws.close(1003, 'bad message');
    }
    const s = ws.deserializeAttachment();
    try {
      if (!s.id) return m.t === 'auth' ? await this.auth(ws, s, m) : ws.close(1008, 'sign in first');
      const answer = await this.handle(ws, s, m);
      if (answer !== undefined) say(ws, { t: 're', r: m.r, v: answer });
    } catch (e) {
      // This includes the free plan's daily limit. The app keeps everything and retries.
      console.warn('m-chat server', e);
      say(ws, { t: 're', r: m.r, v: 'busy' });
    }
  }
  webSocketClose(ws, code) {
    ws.close(code === 1005 || code === 1006 ? 1000 : code);
  }

  async auth(ws, s, m) {
    const text = new TextEncoder().encode(`m-chat box|${s.addr}|${s.nonce}`);
    let good = false;
    if (typeof m.id === 'string' && (await addressOf(m.id)) === s.addr) {
      const key = await crypto.subtle.importKey('raw', unb64(m.id), { name: 'Ed25519' }, false, ['verify']);
      good = await crypto.subtle.verify('Ed25519', key, unb64(m.sig), text);
    }
    if (!good) return ws.close(1008, 'not your box');
    s.id = m.id;
    s.slot = Number(m.slot);
    ws.serializeAttachment(s);
    if (!this.open) return say(ws, { t: 'new' });
    let added = false;
    if (s.slot === -1) {
      // The recovery code proves ownership, so a new device may join by itself.
      s.slot = this.addSlot();
      if (s.slot < 0) return say(ws, { t: 'toomany' });
      added = true;
      // Whatever the lost device had not received yet belongs to its replacement too.
      this.last = Math.max(this.last + 1, Date.now() * 1000);
      this.sql.exec(
        'INSERT INTO q SELECT ? + ROW_NUMBER() OVER (ORDER BY MIN(n)), ?, src, d FROM q GROUP BY src, d ORDER BY MIN(n) LIMIT ?',
        this.last, s.slot, MAX_QUEUE,
      );
      this.last += MAX_QUEUE;
    } else if (!this.slots().includes(s.slot)) {
      return say(ws, { t: 'gone' });
    }
    this.welcome(ws, s);
    if (added) this.tellDevices();
  }

  welcome(ws, s) {
    for (const other of this.ctx.getWebSockets()) {
      const o = other.deserializeAttachment();
      if (other !== ws && o?.ready && o.slot === s.slot) other.close(1000, 'replaced');
    }
    s.ready = true;
    s.after = 0;
    ws.serializeAttachment(s);
    this.sql.exec('DELETE FROM q WHERE n < ?', (Date.now() - KEEP) * 1000);
    say(ws, { t: 'ok', slot: s.slot, slots: this.slots(), handle: this.meta('handle') });
    this.drain(ws, s);
  }

  drain(ws, s) {
    const rows = this.sql.exec('SELECT n, d FROM q WHERE slot = ? AND n > ? ORDER BY n LIMIT ?', s.slot, s.after, BATCH).toArray();
    s.after = rows.at(-1)?.n ?? s.after;
    s.live = rows.length < BATCH;
    ws.serializeAttachment(s);
    if (rows.length) say(ws, { t: 'post', items: rows.map((r) => [r.n, r.d]) });
  }

  async handle(ws, s, m) {
    if (m.t === 'claim') {
      const handle = String(m.handle).toLowerCase();
      const v = await registry(this.env).claim(handle, s.id);
      if (v !== 'ok') return v;
      if (!this.open) {
        this.create();
        this.sql.exec('INSERT INTO dev VALUES (0)');
        s.slot = 0;
      }
      this.sql.exec('INSERT OR REPLACE INTO meta VALUES (?, ?)', 'handle', handle);
      if (!s.ready) this.welcome(ws, s);
      return 'ok';
    }
    if (!s.ready) return 'closed';
    switch (m.t) {
      case 'ack':
        for (const n of (m.n ?? []).slice(0, BATCH)) this.sql.exec('DELETE FROM q WHERE n = ? AND slot = ?', n, s.slot);
        if (!s.live) this.drain(ws, s);
        return;
      case 'post': {
        const now = Date.now();
        if (now - this.rate.at > 60_000) this.rate = { at: now, n: 0 };
        if (++this.rate.n > POSTS_PER_MINUTE) return 'busy';
        if (!ADDR.test(m.to) || typeof m.d !== 'string' || m.d.length > MAX_POST) return 'bad';
        const skip = Array.isArray(m.skip) ? m.skip.map(Number) : [];
        if (m.to === s.addr) return this.deposit(s.addr, m.d, skip);
        return this.env.BOX.get(this.env.BOX.idFromName(m.to)).deposit(s.addr, m.d, skip);
      }
      case 'who':
        return { id: HANDLE.test(m.handle) ? await registry(this.env).lookup(m.handle) : null };
      case 'snap':
        if (typeof m.d !== 'string' || m.d.length > MAX_SNAP) return 'bad';
        this.sql.exec('INSERT OR REPLACE INTO meta VALUES (?, ?)', 'snap', m.d);
        return 'ok';
      case 'getsnap':
        return { d: this.meta('snap') };
      case 'newslot': {
        const slot = this.addSlot();
        if (slot > 0) this.tellDevices();
        return { slot };
      }
      case 'link':
        if (!ADDR.test(m.to) || typeof m.d !== 'string' || m.d.length > 20_000) return 'bad';
        return this.env.LINK.get(this.env.LINK.idFromName(m.to)).deliver(m.d);
      case 'remove': {
        const slot = Number(m.slot);
        if (slot === s.slot) return 'bad';
        this.sql.exec('DELETE FROM dev WHERE slot = ?', slot);
        this.sql.exec('DELETE FROM q WHERE slot = ?', slot);
        for (const other of this.ctx.getWebSockets()) {
          const o = other.deserializeAttachment();
          if (!o?.ready || o.slot !== slot) continue;
          say(other, { t: 'gone' });
          other.close(1000, 'removed');
        }
        this.tellDevices();
        return 'ok';
      }
    }
    return 'bad';
  }

  /** Called by the sender's box. Everything is stored until each device confirms it. */
  deposit(from, d, skip) {
    if (!this.open) return 'none';
    const live = new Map();
    for (const ws of this.ctx.getWebSockets()) {
      const o = ws.deserializeAttachment();
      if (o?.ready && o.live) live.set(o.slot, ws);
    }
    for (const slot of this.slots()) {
      if (skip.includes(slot)) continue;
      const { n, f } = this.sql.exec('SELECT COUNT(*) AS n, COALESCE(SUM(src = ?), 0) AS f FROM q WHERE slot = ?', from, slot).one();
      if (n >= MAX_QUEUE || f >= MAX_FROM) return 'full';
      this.last = Math.max(this.last + 1, Date.now() * 1000);
      this.sql.exec('INSERT INTO q VALUES (?, ?, ?, ?)', this.last, slot, from, d);
      const ws = live.get(slot);
      if (ws) say(ws, { t: 'post', items: [[this.last, d]] });
    }
    return 'ok';
  }
}

export class Link extends DurableObject {
  async fetch() {
    const [client, server] = Object.values(new WebSocketPair());
    this.ctx.acceptWebSocket(server);
    return new Response(null, { status: 101, webSocket: client });
  }
  deliver(d) {
    const all = this.ctx.getWebSockets();
    for (const ws of all) {
      say(ws, { t: 'linked', d });
      ws.close(1000, 'done');
    }
    return all.length ? 'ok' : 'none';
  }
  webSocketMessage(ws) {
    ws.close(1003, 'listen only');
  }
}
