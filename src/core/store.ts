import * as Y from 'yjs';
import { db } from '../lib/db';
import { digest, dmId, isId, mailDocId, sign, verify, type Identity } from '../lib/crypto';
import type { Attachment, Body, Conv, ConvKind, MessageRow, Person, Status } from '../lib/types';

/*
 * Each conversation is one Yjs document with these shared maps:
 *   m  message id            -> [signed JSON, signature]
 *   r  `${message}|${user}`  -> 1 delivered, 2 read
 *   e  `${message}|${user}`  -> emoji ('' once removed)
 *   u  user id               -> [name, handle, team, left?]   (groups and mail)
 *   i  'title'               -> string                        (groups)
 * Merging is idempotent, so a message that arrives over several routes, or is
 * re-sent from the outbox, still exists exactly once.
 */

const COMPACT_AFTER = 60;
export const kindOf = (doc: string): ConvKind | undefined =>
  /^dm:[0-9a-f]{32}$/.test(doc) ? 'dm'
  : /^grp:[\w-]{8,64}$/.test(doc) ? 'grp'
  : /^mail:[\w-]{8,64}:[0-9a-f]{24}$/.test(doc) ? 'mail'
  : undefined;

type UpdateListener = (doc: string, update: Uint8Array, origin: unknown) => void;

export class Store {
  onUpdate?: UpdateListener;
  onWant?: () => void;
  onIncoming?: (m: MessageRow) => void;
  private docs = new Map<string, Promise<Y.Doc>>();
  private chains = new Map<string, Promise<unknown>>();
  private sinceCompact = new Map<string, number>();

  constructor(readonly me: Identity, public profile: Person) {}

  /* ---------- documents ---------- */

  open(id: string): Promise<Y.Doc> {
    let p = this.docs.get(id);
    if (!p) {
      p = this.load(id);
      this.docs.set(id, p);
    }
    return p;
  }

  private async load(id: string): Promise<Y.Doc> {
    const doc = new Y.Doc();
    const rows = await db.updates.where('doc').equals(id).toArray();
    Y.transact(doc, () => rows.forEach((r) => Y.applyUpdate(doc, r.u)), 'load');
    this.sinceCompact.set(id, rows.length);

    doc.on('update', (u: Uint8Array, origin: unknown) => {
      void this.queue(id, () => this.persist(id, doc, u));
      this.onUpdate?.(id, u, origin);
    });
    const touched = (e: Y.YMapEvent<unknown>) => {
      const ids = new Set([...e.keysChanged].map((k) => String(k).split('|')[0]));
      void this.queue(id, () => this.project(id, doc, ids));
    };
    doc.getMap('m').observe(touched);
    doc.getMap('r').observe(touched);
    doc.getMap('e').observe(touched);
    const info = () => void this.queue(id, () => this.projectConv(id, doc));
    doc.getMap('u').observe(info);
    doc.getMap('i').observe(info);

    // If the app was killed between saving an update and projecting it, catch up now.
    const have = await db.messages.where('doc').equals(id).count();
    if (have !== doc.getMap('m').size) {
      void this.queue(id, () => this.project(id, doc, new Set(doc.getMap('m').keys())));
    }
    return doc;
  }

  /** Runs database work for one document strictly in order. */
  private queue<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const next = (this.chains.get(id) ?? Promise.resolve()).then(fn);
    this.chains.set(id, next.catch((e) => console.error('m-chat: storage error', e)));
    return next;
  }
  /** Resolves when everything written to the document so far is on disk. */
  settled = async (id: string) => {
    let c;
    while ((c = this.chains.get(id)) && (await c, this.chains.get(id) !== c));
  };

  private async persist(id: string, doc: Y.Doc, u: Uint8Array) {
    await db.updates.add({ doc: id, u });
    const n = (this.sinceCompact.get(id) ?? 0) + 1;
    this.sinceCompact.set(id, n);
    if (n < COMPACT_AFTER) return;
    await db.transaction('rw', db.updates, async () => {
      await db.updates.where('doc').equals(id).delete();
      await db.updates.add({ doc: id, u: Y.encodeStateAsUpdate(doc) });
    });
    this.sinceCompact.set(id, 1);
  }

  /* ---------- projection into queryable tables ---------- */

  private people(id: string, doc: Y.Doc, conv?: Conv): Person[] {
    if (kindOf(id) === 'dm') return conv?.people ?? [];
    const out: Person[] = [];
    doc.getMap('u').forEach((v, k) => {
      if (isId(k) && Array.isArray(v) && !v[3]) out.push(cleanPerson({ id: k, name: v[0], handle: v[1], team: v[2] }));
    });
    return out;
  }

  private async projectConv(id: string, doc: Y.Doc) {
    const old = await db.convs.get(id);
    let people = this.people(id, doc, old);
    // The recipients of a mail are fixed: they are part of the document id.
    if (kindOf(id) === 'mail' && old && id !== mailDocId(id.split(':')[1], people.map((p) => p.id))) people = old.people;
    const title = String(doc.getMap('i').get('title') ?? old?.title ?? '').slice(0, 120);
    await db.convs.put({
      id,
      kind: kindOf(id)!,
      lastAt: 0,
      lastText: '',
      lastBy: '',
      ...old,
      title,
      people,
      memberIds: people.map((p) => p.id),
    });
    await this.introduce(people);
  }

  /**
   * People who share a group or a mail thread with me become contacts, so we can
   * connect directly instead of depending on whoever brought us together.
   */
  private async introduce(people: Person[]) {
    if (!people.some((p) => p.id === this.me.id)) return;
    for (const p of people) {
      if (p.id === this.me.id || (await db.contacts.get(p.id))) continue;
      await db.contacts.add({ ...p, addedAt: Date.now(), lastSeen: 0, blocked: 0 }).catch(() => {});
    }
  }

  /** Catches up conversations that were saved before introductions existed. */
  async introduceAll() {
    for (const c of await db.convs.where('kind').anyOf('grp', 'mail').toArray()) await this.introduce(c.people);
  }

  private async project(id: string, doc: Y.Doc, ids: Set<string>) {
    if (!(await db.convs.get(id))) await this.projectConv(id, doc);
    const conv = (await db.convs.get(id))!;
    const M = doc.getMap('m');
    const R = doc.getMap('r');
    const E = doc.getMap('e');
    const fresh: MessageRow[] = [];
    for (const msgId of ids) {
      const old = await db.messages.get(msgId);
      if (old && old.doc !== id) continue;
      const body: Body | undefined = old ?? this.readBody(id, doc, msgId, M.get(msgId));
      if (!body) continue;
      const mine = body.by === this.me.id;
      const seen: Record<string, number> = {};
      const reactions: Record<string, string> = {};
      for (const uid of new Set([...conv.memberIds, ...(old?.rcpt ?? [])])) {
        const r = R.get(`${msgId}|${uid}`);
        if (r === 1 || r === 2) seen[uid] = r;
        const e = E.get(`${msgId}|${uid}`);
        if (typeof e === 'string' && e && e.length <= 16) reactions[uid] = e;
      }
      const rcpt = old?.rcpt ?? conv.memberIds.filter((x) => x !== body.by);
      const row: MessageRow = {
        ...body,
        at: old?.at ?? Math.min(body.ts, Date.now()),
        mine: mine ? 1 : 0,
        unread: mine || seen[this.me.id] === 2 ? 0 : 1,
        status: mine ? statusOf(old?.status ?? 0, rcpt.filter((x) => conv.memberIds.includes(x)), seen) : 0,
        rcpt,
        seen,
        reactions,
        hashes: body.att.map((a) => a.hash),
      };
      await db.transaction('rw', db.messages, db.outbox, async () => {
        // The status may have advanced to "sent" while this ran.
        const now = mine ? await db.messages.get(msgId) : undefined;
        if (now && now.status === 1 && row.status === 0) row.status = 1;
        await db.messages.put(row);
        if (mine) {
          const waiting = rcpt.filter((x) => !seen[x] && conv.memberIds.includes(x));
          await db.outbox.where('msg').equals(msgId).delete();
          await db.outbox.bulkPut(waiting.map((to) => ({ key: `${msgId}|${to}`, msg: msgId, to, doc: id, ts: row.at })));
        }
      });
      if (!old) fresh.push(row);
    }
    if (!fresh.length) return;

    const last = fresh.reduce((a, b) => (b.at >= a.at ? b : a));
    if (last.at >= conv.lastAt) {
      await db.convs.update(id, { lastAt: last.at, lastText: preview(last), lastBy: last.by });
    }
    let want = false;
    for (const m of fresh) {
      for (const a of m.att) {
        if (await db.blobs.get(a.hash)) continue;
        await db.wants.put({ hash: a.hash, doc: id, mime: a.mime });
        want = true;
      }
    }
    if (want) this.onWant?.();
    const incoming = fresh.filter((m) => !m.mine);
    const unacked = incoming.filter((m) => !R.get(`${m.id}|${this.me.id}`));
    if (unacked.length) doc.transact(() => unacked.forEach((m) => R.set(`${m.id}|${this.me.id}`, 1)));
    unacked.forEach((m) => this.onIncoming?.(m));
  }

  /** Accepts a message only if it is well formed and signed by a member of this conversation. */
  private readBody(id: string, doc: Y.Doc, msgId: string, v: unknown): Body | undefined {
    if (!Array.isArray(v) || typeof v[0] !== 'string' || typeof v[1] !== 'string') return;
    try {
      const b = JSON.parse(v[0]) as Body;
      const kind = kindOf(id);
      const member = kind === 'dm' ? dmMember(id, b.by, this.me.id) : doc.getMap('u').has(b.by);
      const ok =
        b.id === msgId && b.doc === id && isId(b.by) && member &&
        typeof b.ts === 'number' && typeof b.text === 'string' &&
        b.kind === (kind === 'mail' ? 'mail' : 'chat') &&
        Array.isArray(b.att) && b.att.every(validAttachment) &&
        (b.kind === 'chat' ||
          (typeof b.subj === 'string' && typeof b.html === 'string' && id.startsWith(`mail:${b.tid}:`) &&
            Array.isArray(b.to) && b.to.every(isId) && Array.isArray(b.cc) && b.cc.every(isId))) &&
        verify(b.by, v[0], v[1]);
      return ok ? b : undefined;
    } catch {
      return;
    }
  }

  /* ---------- actions ---------- */

  async ensureDm(peer: Person): Promise<string> {
    const id = dmId(this.me.id, peer.id);
    if (!(await db.convs.get(id))) {
      await db.convs.put({
        id, kind: 'dm', title: '', people: [this.profile, peer], memberIds: [this.me.id, peer.id],
        lastAt: 0, lastText: '', lastBy: '',
      });
    }
    return id;
  }

  async createGroup(title: string, people: Person[]): Promise<string> {
    const id = 'grp:' + crypto.randomUUID();
    const doc = await this.open(id);
    doc.transact(() => {
      doc.getMap('i').set('title', title);
      [this.profile, ...people].forEach((p) => doc.getMap('u').set(p.id, packPerson(p)));
    });
    await this.settled(id);
    return id;
  }

  async addToGroup(id: string, people: Person[]) {
    const doc = await this.open(id);
    doc.transact(() => people.forEach((p) => doc.getMap('u').set(p.id, packPerson(p))));
    await this.settled(id);
  }

  async leaveGroup(id: string) {
    const doc = await this.open(id);
    doc.getMap('u').set(this.me.id, [...packPerson(this.profile), 1]);
    await this.settled(id);
  }

  sendChat(doc: string, text: string, att: Attachment[] = [], reply?: string) {
    return this.append(doc, { kind: 'chat', text, att, ...(reply ? { reply } : {}) });
  }

  async sendMail(m: {
    to: Person[]; cc: Person[]; subj: string; html: string; text: string; att: Attachment[]; tid?: string; reply?: string;
  }) {
    const people = [...new Map([this.profile, ...m.to, ...m.cc].map((p) => [p.id, p])).values()];
    const tid = m.tid ?? crypto.randomUUID();
    // Each distinct set of recipients has its own document, so a narrower reply
    // in a thread is never synced to people who were left off it.
    const id = mailDocId(tid, people.map((p) => p.id));
    const doc = await this.open(id);
    const missing = people.filter((p) => !doc.getMap('u').has(p.id));
    if (missing.length) {
      doc.transact(() => missing.forEach((p) => doc.getMap('u').set(p.id, packPerson(p))));
      await this.settled(id);
    }
    await this.append(id, {
      kind: 'mail', text: m.text, html: m.html, subj: m.subj, att: m.att, tid,
      to: m.to.map((p) => p.id), cc: m.cc.map((p) => p.id), ...(m.reply ? { reply: m.reply } : {}),
    });
    return tid;
  }

  private async append(id: string, part: Omit<Body, 'id' | 'doc' | 'by' | 'ts'>) {
    const doc = await this.open(id);
    const body: Body = { id: crypto.randomUUID(), doc: id, by: this.me.id, ts: Date.now(), ...part };
    const json = JSON.stringify(body);
    doc.getMap('m').set(body.id, [json, sign(this.me, json)]);
    await this.settled(id);
    return body.id;
  }

  async react(id: string, msg: string, emoji: string) {
    const E = (await this.open(id)).getMap('e');
    const key = `${msg}|${this.me.id}`;
    E.set(key, E.get(key) === emoji ? '' : emoji);
  }

  async markRead(id: string) {
    const rows = await db.messages.where('[doc+unread]').equals([id, 1]).toArray();
    if (!rows.length) return;
    const doc = await this.open(id);
    doc.transact(() => rows.forEach((m) => doc.getMap('r').set(`${m.id}|${this.me.id}`, 2)));
  }

  async markSent(id: string) {
    await db.messages.where('[mine+status]').equals([1, 0]).and((m) => m.doc === id).modify({ status: 1 as Status });
  }

  async addBlob(blob: Blob, name: string, kind: Attachment['kind'], dur?: number): Promise<Attachment> {
    const hash = digest(new Uint8Array(await blob.arrayBuffer()));
    await db.blobs.put({ hash, blob });
    return { hash, name, mime: blob.type || 'application/octet-stream', size: blob.size, kind, ...(dur ? { dur } : {}) };
  }

  async receiveBlob(hash: string, bytes: Uint8Array<ArrayBuffer>) {
    const want = await db.wants.get(hash);
    if (!want || digest(bytes) !== hash) return;
    await db.blobs.put({ hash, blob: new Blob([bytes], { type: want.mime }) });
    await db.wants.delete(hash);
  }

  /* ---------- sync with one authenticated peer ---------- */

  async stateVector(id: string) {
    return Y.encodeStateVector(await this.open(id));
  }
  async diff(id: string, sv: Uint8Array) {
    const u = Y.encodeStateAsUpdate(await this.open(id), sv.length ? sv : undefined);
    return u.length > 2 ? u : undefined;
  }

  async isShared(id: string, peer: string): Promise<boolean | undefined> {
    const c = await db.convs.get(id);
    return c ? c.memberIds.includes(peer) : undefined;
  }

  /** Returns false if the update needs the full document before it can be accepted. */
  async applyRemote(id: string, u: Uint8Array, from: Person): Promise<boolean> {
    const kind = kindOf(id);
    const shared = await this.isShared(id, from.id);
    if (!kind || shared === false) return true;
    if (shared === undefined) {
      if (kind === 'dm') {
        if (id !== dmId(this.me.id, from.id)) return true;
        await this.ensureDm(from);
      } else {
        // Look before accepting a new conversation: both of us must be in it.
        const probe = new Y.Doc();
        Y.applyUpdate(probe, u);
        const U = probe.getMap('u');
        const ok = U.has(this.me.id) && U.has(from.id) && (kind === 'grp' || id === mailDocId(id.split(':')[1], [...U.keys()]));
        probe.destroy();
        if (!ok) return false;
      }
    }
    Y.applyUpdate(await this.open(id), u, from.id);
    await this.settled(id);
    return true;
  }
}

function dmMember(doc: string, by: string, me: string) {
  // For my own messages the id is checked against the stored peer by the signature's doc field.
  return by === me || dmId(me, by) === doc;
}

const packPerson = (p: Person) => [p.name, p.handle, p.team];
export const cleanPerson = (p: { id: string; name?: unknown; handle?: unknown; team?: unknown }): Person => ({
  id: p.id,
  name: String(p.name ?? '').trim().slice(0, 60) || 'Unnamed',
  handle: String(p.handle ?? '').replace(/[^\w.-]/g, '').slice(0, 30),
  team: String(p.team ?? '').trim().slice(0, 60),
});

const validAttachment = (a: Attachment) =>
  !!a && /^[0-9a-f]{64}$/.test(a.hash) && typeof a.name === 'string' && typeof a.mime === 'string' &&
  typeof a.size === 'number' && ['image', 'voice', 'file'].includes(a.kind);

export function statusOf(old: Status, rcpt: string[], seen: Record<string, number>): Status {
  if (!rcpt.length) return old;
  const s = rcpt.map((r) => seen[r] ?? 0);
  if (s.every((x) => x >= 2)) return 3;
  if (s.every((x) => x >= 1)) return 2;
  return old >= 1 || s.some((x) => x > 0) ? 1 : 0;
}

export function preview(m: Pick<Body, 'text' | 'att' | 'subj'>): string {
  const a = m.att[0];
  const label = a ? (a.kind === 'voice' ? 'Voice note' : a.kind === 'image' ? 'Photo' : a.name) : '';
  return (m.text || label || m.subj || '').replace(/\s+/g, ' ').slice(0, 140);
}
