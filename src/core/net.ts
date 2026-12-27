import { db } from '../lib/db';
import { isId, type Identity } from '../lib/crypto';
import type { Bytes } from '../lib/bytes';
import type { Person, Settings } from '../lib/types';
import { Session, type Header, type Link, type LinkKind } from './session';
import { cleanPerson, kindOf, type Store } from './store';
import { CloudTransport } from './transports/cloud';
import { QrPairing } from './transports/hotspot';
import { LanTransport } from './transports/lan';
import { OnlineTransport } from './transports/online';

export type Mode = 'online' | 'local' | 'airplane';
export interface NetStatus {
  mode: Mode;
  peers: Record<string, LinkKind>;
  relay: boolean;
}

// A direct local path is always preferred: it is faster and costs no data.
const RANK: LinkKind[] = ['hotspot', 'lan', 'online', 'cloud'];
const TICK = 5000;
const PING_AFTER = 12_000;
const DEAD_AFTER = 45_000;

export class Net {
  status: NetStatus = { mode: 'airplane', peers: {}, relay: false };
  onContact?: (p: Person) => void;
  private sessions = new Map<string, Session[]>();
  private listeners = new Set<() => void>();
  private online: OnlineTransport;
  private lan?: LanTransport;
  private cloud?: CloudTransport;
  private timer?: ReturnType<typeof setInterval>;
  private lastTick = Date.now();
  private nextDial = new Map<string, { at: number; wait: number }>();
  private lastResync = 0;
  private inflight = new Map<string, { peer: string; at: number }>();
  private refused = new Set<string>();
  private asked = new Set<string>();

  constructor(private me: Identity, private store: Store) {
    this.online = new OnlineTransport(me.id, this.add, this.changed);
    store.onUpdate = (doc, u, origin) => void this.broadcast(doc, u, origin);
    store.onWant = () => void this.fetchBlobs();
  }

  start(s: Settings) {
    void this.store.introduceAll();
    this.online.start();
    this.configure(s);
    this.timer = setInterval(() => void this.tick(), TICK);
    document.addEventListener('visibilitychange', this.wake);
    window.addEventListener('online', this.wake);
  }

  stop() {
    clearInterval(this.timer);
    document.removeEventListener('visibilitychange', this.wake);
    window.removeEventListener('online', this.wake);
    this.lan?.stop();
    this.cloud?.stop();
    [...this.sessions.values()].flat().forEach((s) => s.close());
    this.online.stop();
  }

  configure(s: Settings) {
    this.lan?.stop();
    this.cloud?.stop();
    this.lan = this.cloud = undefined;
    if (s.relayUrl) {
      this.lan = new LanTransport(s.relayUrl, this.me.id, this.add, this.changed);
      this.lan.start();
    }
    if (s.supabaseUrl && s.supabaseKey) {
      this.cloud = new CloudTransport(s.supabaseUrl, s.supabaseKey, this.me.id, this.add, this.changed);
      this.cloud.start().catch((e) => console.warn('m-chat: Supabase relay unavailable', e));
    }
    this.changed();
  }

  pairing = () => new QrPairing(this.me.id, this.add);

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };
  snapshot = () => this.status;

  /** Tries someone immediately, for example right after opening their invite. */
  reach(id: string) {
    this.nextDial.delete(id);
    this.online.dial(id);
    this.cloud?.dial(id);
  }

  sendProfile() {
    this.each((s) => void s.send({ t: 'profile', ...this.store.profile }).catch(() => {}));
  }

  disconnect(id: string) {
    this.sessions.get(id)?.slice().forEach((s) => s.close());
  }

  /* ---------- sessions ---------- */

  private wake = () => {
    if (document.hidden) return;
    this.nextDial.clear();
    this.online.kick();
    void this.tick();
  };

  private changed = () => {
    const peers: Record<string, LinkKind> = {};
    for (const id of this.sessions.keys()) {
      const s = this.best(id);
      if (s) peers[id] = s.link.kind;
    }
    const internet = this.online.up || !!this.cloud?.up;
    const mode: Mode = internet ? 'online' : Object.keys(peers).length ? 'local' : 'airplane';
    const wasOnline = this.status.mode === 'online';
    this.status = { mode, peers, relay: !!this.lan?.up };
    this.listeners.forEach((f) => f());
    if (mode === 'online' && !wasOnline) {
      this.nextDial.clear();
      void this.tick();
    }
  };

  private best(id: string): Session | undefined {
    return this.sessions
      .get(id)
      ?.filter((s) => s.ready)
      .sort((a, b) => RANK.indexOf(a.link.kind) - RANK.indexOf(b.link.kind))[0];
  }

  private each(fn: (s: Session, id: string) => void) {
    for (const id of this.sessions.keys()) {
      const s = this.best(id);
      if (s) fn(s, id);
    }
  }

  private add = (link: Link, expectId?: string) => {
    const s = new Session(link, this.me, expectId, () => this.store.profile);
    // Messages from one peer are handled strictly in order.
    let chain: Promise<unknown> = Promise.resolve();
    s.onReady = () => {
      this.sessions.set(s.peerId, [...(this.sessions.get(s.peerId) ?? []), s]);
      for (const r of this.refused) if (r.startsWith(s.peerId)) this.refused.delete(r);
      for (const r of this.asked) if (r.startsWith(s.peerId)) this.asked.delete(r);
      this.nextDial.delete(s.peerId);
    };
    s.onMessage = (h, body) => {
      chain = chain.then(() => this.handle(s, h, body)).catch((e) => console.warn('m-chat: bad message', e));
    };
    s.onClosed = () => {
      const left = (this.sessions.get(s.peerId) ?? []).filter((x) => x !== s);
      if (left.length) this.sessions.set(s.peerId, left);
      else this.sessions.delete(s.peerId);
      if (s.peerId) {
        void db.contacts.update(s.peerId, { lastSeen: Date.now() });
        // Anything in flight on the lost link goes again over the remaining one.
        const other = this.best(s.peerId);
        if (other) void this.syncWith(other);
      }
      this.changed();
    };
  };

  private async handle(s: Session, h: Header, body: Uint8Array) {
    const peer = s.peerId;
    if (h.t === 'profile') {
      const p = cleanPerson({ id: peer, name: h.name, handle: h.handle, team: h.team });
      const old = await db.contacts.get(peer);
      if (old?.blocked) return s.close();
      await db.contacts.put({ addedAt: Date.now(), blocked: 0, ...old, ...p, lastSeen: Date.now() });
      if (!old) this.onContact?.(p);
      this.changed();
      return this.syncWith(s);
    }
    const from = await db.contacts.get(peer);
    if (!from || from.blocked) return;
    const doc = typeof h.d === 'string' && kindOf(h.d) ? h.d : '';
    switch (h.t) {
      case 'ping':
        return void s.send({ t: 'pong' });
      case 'sync': {
        if (!doc) return;
        const shared = await this.store.isShared(doc, peer);
        if (shared === false) return;
        if (shared === undefined) return void s.send({ t: 'sync', d: doc });
        const u = await this.store.diff(doc, body);
        if (u) void s.send({ t: 'update', d: doc }, u).then(() => this.store.markSent(doc)).catch(() => {});
        if (h.ask) void s.send({ t: 'sync', d: doc }, await this.store.stateVector(doc));
        return;
      }
      case 'update':
        // Someone just added to a group gets an update that builds on history they lack.
        if (doc && !(await this.store.applyRemote(doc, body, from)) && !this.asked.has(peer + doc)) {
          this.asked.add(peer + doc);
          void s.send({ t: 'sync', d: doc });
        }
        return;
      case 'want': {
        const hash = String(h.h);
        const row = doc && (await this.store.isShared(doc, peer)) ? await db.blobs.get(hash) : undefined;
        const listed = row && (await db.messages.where('hashes').equals(hash).and((m) => m.doc === doc).count());
        if (!row || !listed) return void s.send({ t: 'none', h: hash });
        const bytes = new Uint8Array(await row.blob.arrayBuffer());
        void s.send({ t: 'blob', h: hash }, bytes, true).catch(() => {});
        return;
      }
      case 'blob': {
        const hash = String(h.h);
        await this.store.receiveBlob(hash, body.slice() as Bytes);
        this.inflight.delete(hash);
        return this.fetchBlobs();
      }
      case 'none':
        this.refused.add(peer + String(h.h));
        this.inflight.delete(String(h.h));
        return this.fetchBlobs();
    }
  }

  /* ---------- sync ---------- */

  private async syncWith(s: Session) {
    const ids = await db.convs.where('memberIds').equals(s.peerId).primaryKeys();
    for (const d of ids) {
      if (s.closed) return;
      await s.send({ t: 'sync', d, ask: 1 }, await this.store.stateVector(d));
    }
    void this.fetchBlobs();
  }

  private async broadcast(doc: string, u: Uint8Array, origin: unknown) {
    // A new group is written before its member list has been projected.
    await this.store.settled(doc);
    const members = (await db.convs.get(doc))?.memberIds ?? [];
    for (const id of members) {
      const s = id !== origin && this.best(id);
      if (!s) continue;
      void s.send({ t: 'update', d: doc }, u).then(() => this.store.markSent(doc)).catch(() => {});
    }
  }

  private async fetchBlobs() {
    const wants = await db.wants.toArray();
    for (const w of wants) {
      const now = this.inflight.get(w.hash);
      if (now) {
        const s = this.best(now.peer);
        if (s && Date.now() - Math.max(now.at, s.bulkAt) < 30_000) continue;
      }
      const conv = await db.convs.get(w.doc);
      const peer = conv?.memberIds.find((id) => this.best(id) && !this.refused.has(id + w.hash));
      if (!peer) continue;
      this.inflight.set(w.hash, { peer, at: Date.now() });
      void this.best(peer)!.send({ t: 'want', h: w.hash, d: w.doc }).catch(() => {});
    }
  }

  private async tick() {
    const now = Date.now();
    const slept = now - this.lastTick > TICK * 4;
    this.lastTick = now;
    for (const list of [...this.sessions.values()]) {
      for (const s of [...list]) {
        // Do not blame the peer for time this device spent suspended.
        if (slept) s.lastRecv = now - PING_AFTER;
        const quiet = now - Math.max(s.lastRecv, s.bulkAt);
        if (quiet > DEAD_AFTER) s.close();
        else if (quiet > PING_AFTER) void s.send({ t: 'ping' }).catch(() => {});
      }
    }
    if (now - this.lastResync > 30_000) {
      this.lastResync = now;
      this.each((s) => {
        if (!s.link.reliable) void this.syncWith(s).catch(() => {});
      });
      this.refused.clear();
    }
    void this.fetchBlobs();
    if (!this.online.up && !this.cloud?.up) return;
    const contacts = await db.contacts.toArray();
    for (const c of contacts) {
      if (c.blocked || !isId(c.id) || this.best(c.id)) continue;
      const d = this.nextDial.get(c.id) ?? { at: 0, wait: 8000 };
      if (now < d.at) continue;
      this.nextDial.set(c.id, { at: now + d.wait, wait: Math.min(d.wait * 1.6, 60_000) });
      this.online.dial(c.id);
      this.cloud?.dial(c.id);
    }
  }
}
