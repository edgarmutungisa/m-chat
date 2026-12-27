import { db } from '../lib/db';
import { isId, slotAddress, type Identity } from '../lib/crypto';
import { concat, fromUtf8, utf8, type Bytes } from '../lib/bytes';
import type { Person, Settings } from '../lib/types';
import { noteGiven } from './files';
import { Mailbox, type Claim } from './mailbox';
import { collect, MAX_PARTS, PART, split } from './parts';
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
  /** Reached the server, so people who are offline can still be sent messages. */
  server: boolean;
  /** My own other devices that are connected right now. */
  devices: number[];
}

export type HandleState = '' | Claim;

// A direct local path is always preferred: it is faster and costs no data.
const RANK: LinkKind[] = ['hotspot', 'lan', 'online', 'cloud'];
const TICK = 5000;
const PING_AFTER = 12_000;
const DEAD_AFTER = 45_000;
const RETRY_POST = 10 * 60_000;
const SNAPSHOT_EVERY = 60_000;

export class Net {
  status: NetStatus = { mode: 'airplane', peers: {}, relay: false, server: false, devices: [] };
  onContact?: (p: Person) => void;
  onHandle?: (s: HandleState) => void;
  onGone?: () => void;
  /** Device numbers of this account, as the server last reported them. */
  slots: number[];
  readonly box: Mailbox;
  private sessions = new Map<string, Session[]>();
  private listeners = new Set<() => void>();
  private address: string;
  private online: OnlineTransport;
  private flushing = false;
  private flushTimer?: ReturnType<typeof setTimeout>;
  private notBefore = new Map<string, number>();
  private needed = new Map<string, number>();
  private snapDirty = true;
  private lastSnap = 0;
  private lan?: LanTransport;
  private cloud?: CloudTransport;
  private timer?: ReturnType<typeof setInterval>;
  private lastTick = Date.now();
  private nextDial = new Map<string, { at: number; wait: number }>();
  private lastResync = 0;
  private inflight = new Map<string, { peer: string; at: number }>();
  private refused = new Set<string>();
  private asked = new Set<string>();

  constructor(private me: Identity, private store: Store, readonly slot: number, slots: number[]) {
    this.slots = slots.includes(slot) ? slots : [...slots, slot];
    this.address = slotAddress(me.id, slot);
    this.online = new OnlineTransport(this.address, this.add, this.changed);
    this.box = new Mailbox(me, slot, {
      onState: this.changed,
      onReady: (i) => {
        this.setSlots(i.slots);
        this.notBefore.clear();
        if (i.handle === this.store.profile.handle.toLowerCase()) this.onHandle?.('ok');
        else void this.claimHandle();
        this.flushSoon();
      },
      onNew: () => void this.claimHandle(),
      onItem: this.receivePost,
      onDevices: this.setSlots,
      onGone: () => this.onGone?.(),
    });
    store.onDirty = () => this.flushSoon();
    store.onSelf = () => (this.snapDirty = true);
    store.onUpdate = (doc, u, origin) => void this.broadcast(doc, u, origin);
    store.onWant = () => void this.fetchBlobs();
  }

  start(s: Settings) {
    void this.store
      .openSelf()
      .then(() => this.store.introduceAll())
      .then(() => this.store.preparePosts())
      .then(() => this.box.start());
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
    this.box.stop();
    clearTimeout(this.flushTimer);
  }

  configure(s: Settings) {
    this.lan?.stop();
    this.cloud?.stop();
    this.lan = this.cloud = undefined;
    if (s.relayUrl) {
      this.lan = new LanTransport(s.relayUrl, this.address, this.add, this.changed);
      this.lan.start();
    }
    if (s.supabaseUrl && s.supabaseKey) {
      this.cloud = new CloudTransport(s.supabaseUrl, s.supabaseKey, this.address, this.add, this.changed);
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
    this.dial(id, 0);
    this.nextDial.clear();
    this.notBefore.clear();
    this.flushSoon();
  }

  private dial(id: string, slot: number) {
    const to = slotAddress(id, slot);
    this.online.dial(to, id);
    this.cloud?.dial(to, id);
  }

  sendProfile() {
    this.each((s) => void s.send(this.profileHeader()).catch(() => {}));
  }

  disconnect(id: string) {
    this.devicesOf(id).forEach((key) => this.sessions.get(key)?.slice().forEach((s) => s.close()));
  }

  private profileHeader = () => ({ t: 'profile', ...this.store.profile, s: this.slot, devs: this.slots });

  /* ---------- sessions ---------- */

  private wake = () => {
    if (document.hidden) return;
    this.nextDial.clear();
    this.online.kick();
    this.box.kick();
    void this.tick();
  };

  private changed = () => {
    const peers: Record<string, LinkKind> = {};
    const devices: number[] = [];
    this.each((s) => {
      if (s.peerId === this.me.id) devices.push(s.slot);
      else if (!peers[s.peerId] || RANK.indexOf(s.link.kind) < RANK.indexOf(peers[s.peerId])) peers[s.peerId] = s.link.kind;
    });
    const internet = this.online.up || this.box.up || !!this.cloud?.up;
    const mode: Mode = internet ? 'online' : Object.keys(peers).length ? 'local' : 'airplane';
    const wasOnline = this.status.mode === 'online';
    this.status = { mode, peers, relay: !!this.lan?.up, server: this.box.up, devices };
    this.listeners.forEach((f) => f());
    if (mode === 'online' && !wasOnline) {
      this.nextDial.clear();
      void this.tick();
    }
  };

  /** Connected devices of one person, as session keys. */
  private devicesOf(id: string): string[] {
    return [...this.sessions.keys()].filter((k) => k.startsWith(id + '#'));
  }
  private allBest(id: string): Session[] {
    return this.devicesOf(id).map((k) => this.best(k)).filter((s) => !!s);
  }

  private best(key: string): Session | undefined {
    return this.sessions
      .get(key)
      ?.filter((s) => s.ready)
      .sort((a, b) => RANK.indexOf(a.link.kind) - RANK.indexOf(b.link.kind))[0];
  }

  private each(fn: (s: Session) => void) {
    for (const key of [...this.sessions.keys()]) {
      const s = this.best(key);
      if (s) fn(s);
    }
  }

  private add = (link: Link, expectId?: string) => {
    const s = new Session(link, this.me, expectId, this.profileHeader);
    let key = '';
    // Messages from one peer are handled strictly in order.
    let chain: Promise<unknown> = Promise.resolve();
    const register = (h: Header) => {
      s.slot = slotOf(h.s);
      if (s.peerId === this.me.id && s.slot === this.slot) return s.close();
      key = `${s.peerId}#${s.slot}`;
      this.sessions.set(key, [...(this.sessions.get(key) ?? []), s]);
      for (const r of this.refused) if (r.startsWith(s.peerId)) this.refused.delete(r);
      for (const r of this.asked) if (r.startsWith(s.peerId)) this.asked.delete(r);
      this.nextDial.delete(key);
    };
    s.onMessage = (h, body) => {
      // The first message is always the profile, which says which device this is.
      if (!key) {
        if (h.t !== 'profile') return s.close();
        register(h);
        if (s.closed) return;
      }
      chain = chain.then(() => this.handle(s, h, body)).catch((e) => console.warn('m-chat: bad message', e));
    };
    s.onClosed = () => {
      const left = (this.sessions.get(key) ?? []).filter((x) => x !== s);
      if (left.length) this.sessions.set(key, left);
      else this.sessions.delete(key);
      if (key) {
        void db.contacts.update(s.peerId, { lastSeen: Date.now() });
        // Anything in flight on the lost link goes again over the remaining one.
        const other = this.best(key);
        if (other) void this.syncWith(other);
        else this.flushSoon();
      }
      this.changed();
    };
  };

  private async handle(s: Session, h: Header, body: Uint8Array) {
    const peer = s.peerId;
    if (h.t === 'profile') {
      if (!(await this.meet(peer, h))) return s.close();
      this.changed();
      return this.syncWith(s);
    }
    const from = peer === this.me.id ? this.store.profile : await db.contacts.get(peer);
    if (!from || ('blocked' in from && from.blocked)) return;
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
        if (u) void s.send({ t: 'update', d: doc }, u).then(() => (peer === this.me.id ? undefined : this.store.markSent(doc))).catch(() => {});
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
        void s.send({ t: 'blob', h: hash }, bytes, true).then(() => noteGiven(hash, peer)).catch(() => {});
        return;
      }
      case 'blob': {
        const hash = String(h.h);
        await this.store.receiveBlob(hash, body.slice() as Bytes);
        this.inflight.delete(hash);
        return this.fetchBlobs();
      }
      case 'none':
        this.refused.add(`${peer}#${s.slot}${String(h.h)}`);
        this.inflight.delete(String(h.h));
        return this.fetchBlobs();
    }
  }

  /** Learns or refreshes who someone is. Returns false if they are blocked. */
  private async meet(id: string, h: Record<string, unknown>): Promise<boolean> {
    if (id === this.me.id) return true;
    const p = cleanPerson({ id, name: h.name, handle: h.handle, team: h.team });
    const old = await db.contacts.get(id);
    if (old?.blocked) return false;
    await this.store.putContact(p);
    const devs = Array.isArray(h.devs) ? [...new Set(h.devs.map(slotOf))].slice(0, 5) : [0];
    await db.contacts.update(id, { lastSeen: Date.now(), slots: devs.length ? devs : [0] });
    if (!old) this.onContact?.(p);
    return true;
  }

  /* ---------- the server: post for people who are not connected ---------- */

  private setSlots = (slots: number[]) => {
    const added = slots.some((s) => !this.slots.includes(s));
    const same = !added && slots.length === this.slots.length;
    this.slots = slots;
    void db.kv.put({ k: 'slots', v: slots });
    if (same) return;
    this.sendProfile();
    this.changed();
    if (added) void this.store.repostToSelf();
  };

  async claimHandle(): Promise<HandleState> {
    const v = await this.box.claim(this.store.profile.handle);
    this.onHandle?.(v);
    return v;
  }

  /** Returns false if the server should keep this item and deliver it again. */
  private receivePost = async (from: string, data: Bytes): Promise<boolean> => {
    const n = new DataView(data.buffer, data.byteOffset).getUint32(0);
    const h = JSON.parse(fromUtf8(data.subarray(4, 4 + n))) as Header;
    if (!(await this.meet(from, h)) || typeof h.d !== 'string' || !kindOf(h.d)) return true;
    let body: Uint8Array | undefined = data.subarray(4 + n);
    if (h.t === 'need') {
      if (await this.store.isShared(h.d, from)) await this.store.repostFrom(h.d, from, body);
      return true;
    }
    if (h.part) body = await collect(from, h.d, h.part, body);
    if (!body) return true;
    const person = from === this.me.id ? this.store.profile : (await db.contacts.get(from))!;
    const accepted = await this.store.applyRemote(h.d, body, person);
    this.changed();
    return (accepted && !(await this.store.hasGap(h.d))) || this.askForMissing(from, h.d);
  };

  /**
   * People only post what is new since last time. A recovered phone lacks what came
   * before, so it tells the sender how much it has and gets the rest.
   */
  private async askForMissing(from: string, doc: string): Promise<boolean> {
    const key = from + doc;
    if (Date.now() - (this.needed.get(key) ?? 0) < 60_000) return true;
    this.needed.set(key, Date.now());
    const have = await this.store.isShared(doc, from) ? await this.store.stateVector(doc) : new Uint8Array();
    const reply = await this.postTo(from, { t: 'need', d: doc }, have, from === this.me.id ? [this.slot] : []);
    if (reply === 'ok') return true;
    this.needed.delete(key);
    return false;
  }

  private postTo(to: string, h: Header, body: Uint8Array, skip: number[]) {
    const head = utf8(JSON.stringify({ ...this.profileHeader(), ...h }));
    const size = new Uint8Array(4);
    new DataView(size.buffer).setUint32(0, head.length);
    return this.box.post(to, concat(size, head, body), skip);
  }

  private flushSoon() {
    clearTimeout(this.flushTimer);
    this.flushTimer = setTimeout(() => void this.flush(), 1200);
  }

  private async flush() {
    if (!this.box.up || this.flushing) return;
    this.flushing = true;
    try {
      for (const row of await db.posts.where('dirty').equals(1).toArray()) {
        if (!this.box.up) return;
        if (Date.now() < (this.notBefore.get(row.key) ?? 0)) continue;
        const mine = row.to === this.me.id;
        const contact = mine ? undefined : await db.contacts.get(row.to);
        const theirs = mine ? this.slots.filter((s) => s !== this.slot) : contact?.slots ?? [0];
        const connected = this.allBest(row.to).map((s) => s.slot);
        const clear = (sv?: Uint8Array) =>
          db.posts.where('key').equals(row.key).and((p) => p.rev === row.rev).modify((p) => {
            p.dirty = 0;
            if (sv) p.sv = sv;
          });
        if (contact?.blocked || !theirs.length) {
          await clear();
          continue;
        }
        const sv = await this.store.stateVector(row.doc);
        if (theirs.every((s) => connected.includes(s))) {
          // A direct connection is carrying this. Keep the note until it is confirmed.
          const waiting = mine ? 0 : await db.outbox.where('doc').equals(row.doc).and((o) => o.to === row.to).count();
          if (!waiting) await clear(sv);
          continue;
        }
        const u = await this.store.diff(row.doc, row.sv ?? new Uint8Array());
        if (!u) {
          await clear(sv);
          continue;
        }
        if (u.length > PART * MAX_PARTS) {
          this.notBefore.set(row.key, Date.now() + RETRY_POST);
          continue;
        }
        const skip = mine ? [this.slot, ...connected] : connected;
        let reply: unknown = 'ok';
        for (const { part, data } of split(u)) {
          reply = await this.postTo(row.to, { t: 'post', d: row.doc, ...(part ? { part } : {}) }, data, skip);
          if (reply !== 'ok') break;
        }
        if (reply === 'ok') {
          await clear(sv);
          if (!mine) await this.store.markSent(row.doc);
        } else if (reply === 'offline') return;
        else this.notBefore.set(row.key, Date.now() + (reply === 'busy' ? 60_000 : RETRY_POST));
      }
      await this.saveSnapshot();
    } catch (e) {
      console.warn('m-chat: could not post', e);
    } finally {
      this.flushing = false;
    }
  }

  /** An encrypted copy of contacts, labels and drafts, for a lost phone or a new device. */
  private async saveSnapshot() {
    if (!this.snapDirty || Date.now() - this.lastSnap < SNAPSHOT_EVERY) return;
    const u = await this.store.diff(this.store.selfDoc, new Uint8Array());
    if (!u || u.length > 450_000) return;
    this.lastSnap = Date.now();
    this.snapDirty = false;
    if ((await this.box.saveSnapshot(u)) !== 'ok') this.snapDirty = true;
  }

  /** Checks with the server that a contact really owns the handle they show. */
  private async checkHandles() {
    if (!this.box.up) return;
    const due = (await db.contacts.toArray()).filter((c) => c.handle && !c.blocked && c.checked !== c.handle).slice(0, 3);
    for (const c of due) {
      const owner = await this.box.who(c.handle);
      if (owner === undefined) return;
      await db.contacts.update(c.id, { checked: c.handle, genuine: owner === null ? undefined : owner === c.id });
    }
  }

  /* ---------- sync ---------- */

  private async syncWith(s: Session) {
    const own = s.peerId === this.me.id;
    const ids = await (own ? db.convs.toCollection() : db.convs.where('memberIds').equals(s.peerId)).primaryKeys();
    // Contacts first, so the other device knows who each chat is with.
    if (own) ids.sort((a, b) => Number(b === this.store.selfDoc) - Number(a === this.store.selfDoc));
    for (const d of ids) {
      if (s.closed) return;
      await s.send({ t: 'sync', d, ask: 1 }, await this.store.stateVector(d));
    }
    void this.fetchBlobs();
  }

  /** Looks for a file again, even with people who said earlier that they did not have it. */
  retryBlob(hash: string) {
    for (const r of this.refused) if (r.endsWith(hash)) this.refused.delete(r);
    void this.fetchBlobs();
  }

  private async broadcast(doc: string, u: Uint8Array, origin: unknown) {
    // A new group is written before its member list has been projected.
    await this.store.settled(doc);
    const members = (await db.convs.get(doc))?.memberIds ?? [];
    for (const id of new Set([...members, this.me.id])) {
      if (id === origin) continue;
      for (const s of this.allBest(id)) {
        const sent = s.send({ t: 'update', d: doc }, u);
        void (id === this.me.id ? sent : sent.then(() => this.store.markSent(doc))).catch(() => {});
      }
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
      const s = [this.me.id, ...(conv?.memberIds ?? [])]
        .flatMap((id) => this.allBest(id))
        .find((x) => !this.refused.has(`${x.peerId}#${x.slot}${w.hash}`));
      if (!s) continue;
      this.inflight.set(w.hash, { peer: `${s.peerId}#${s.slot}`, at: Date.now() });
      void s.send({ t: 'want', h: w.hash, d: w.doc }).catch(() => {});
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
    void this.flush();
    void this.checkHandles();
    if (!this.online.up && !this.cloud?.up) return;
    const contacts = (await db.contacts.toArray()).filter((c) => !c.blocked && isId(c.id));
    const targets = [
      ...this.slots.filter((s) => s !== this.slot).map((s) => [this.me.id, s] as const),
      ...contacts.flatMap((c) => (c.slots ?? [0]).map((s) => [c.id, s] as const)),
    ];
    for (const [id, slot] of targets) {
      const key = `${id}#${slot}`;
      if (this.best(key)) continue;
      const d = this.nextDial.get(key) ?? { at: 0, wait: 8000 };
      if (now < d.at) continue;
      this.nextDial.set(key, { at: now + d.wait, wait: Math.min(d.wait * 1.6, 60_000) });
      this.dial(id, slot);
    }
  }
}

const slotOf = (v: unknown): number => (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v < 1e6 ? v : 0);
