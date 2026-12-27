import * as Y from 'yjs';
import { db } from '../lib/db';
import { deleteFiles, stillNeeded } from './files';
import { digest, dmId, isId, mailDocId, selfId, sign, verify, type Identity } from '../lib/crypto';
import type { Attachment, Body, Contact, Conv, ConvKind, Draft, MailState, MessageRow, Person, Status } from '../lib/types';

/*
 * Each conversation is one Yjs document with these shared maps:
 *   m  message id            -> [signed JSON, signature]
 *   r  `${message}|${user}`  -> 1 delivered, 2 read
 *   e  `${message}|${user}`  -> emoji ('' once removed)
 *   x  message id            -> [signed JSON, signature]      (deleted for everyone)
 *   u  user id               -> [name, handle, team, left?]   (groups and mail)
 *   i  'title'               -> string                        (groups)
 * My own devices also share one private document with:
 *   c  contacts   l  mail labels and archive   d  drafts   p  profile   v  device names
 *   h  messages deleted only for me
 * Merging is idempotent, so a message that arrives over several routes, or is
 * re-sent from the outbox, still exists exactly once.
 */

const COMPACT_AFTER = 60;
export const kindOf = (doc: string): ConvKind | undefined =>
  /^dm:[0-9a-f]{32}$/.test(doc) ? 'dm'
  : /^grp:[\w-]{8,64}$/.test(doc) ? 'grp'
  : /^mail:[\w-]{8,64}:[0-9a-f]{24}$/.test(doc) ? 'mail'
  : /^self:[0-9a-f]{32}$/.test(doc) ? 'self'
  : undefined;

type UpdateListener = (doc: string, update: Uint8Array, origin: unknown) => void;

export class Store {
  onUpdate?: UpdateListener;
  onWant?: () => void;
  onIncoming?: (m: MessageRow) => void;
  /** Something changed that people who are not connected should be sent. */
  onDirty?: () => void;
  onProfile?: (p: Person) => void;
  onSelf?: () => void;
  readonly selfDoc: string;
  private docs = new Map<string, Promise<Y.Doc>>();
  private chains = new Map<string, Promise<unknown>>();
  private sinceCompact = new Map<string, number>();

  constructor(readonly me: Identity, public profile: Person) {
    this.selfDoc = selfId(me.id);
  }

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
      void this.queue(id, () => this.project(id, doc, ids, !e.transaction.local));
      if (!e.transaction.local) return;
      const receipts = e.target === doc.getMap('r');
      void this.queue(id, () => this.markDirty(id, receipts ? ids : undefined));
    };
    doc.getMap('m').observe(touched);
    doc.getMap('r').observe(touched);
    doc.getMap('e').observe(touched);
    doc.getMap('x').observe(touched);
    const info = (e: Y.YMapEvent<unknown>) => {
      void this.queue(id, () => this.projectConv(id, doc));
      if (e.transaction.local) void this.queue(id, () => this.markDirty(id));
    };
    if (id === this.selfDoc) {
      for (const k of ['c', 'l', 'd', 'p', 'v', 'h']) {
        doc.getMap(k).observe((e) => {
          const keys = [...e.keysChanged].map(String);
          void this.queue(id, () => this.projectSelf(doc, k, keys));
          if (e.transaction.local) void this.queue(id, () => this.markDirty(id));
          this.onSelf?.();
        });
      }
    }
    doc.getMap('u').observe(info);
    doc.getMap('i').observe(info);

    // If the app was killed between saving an update and projecting it, catch up now.
    const have = await db.messages.where('doc').equals(id).count();
    const all = new Set([...doc.getMap('m').keys(), ...doc.getMap('x').keys()]);
    if (have !== all.size) {
      void this.queue(id, () => this.project(id, doc, all));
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
    if (n >= COMPACT_AFTER) await this.compact(id, doc);
  }

  /** Replaces the saved history with its result, which also erases deleted text from disk. */
  private async compact(id: string, doc: Y.Doc) {
    await db.transaction('rw', db.updates, async () => {
      await db.updates.where('doc').equals(id).delete();
      await db.updates.add({ doc: id, u: Y.encodeStateAsUpdate(doc) });
    });
    this.sinceCompact.set(id, 1);
  }

  /* ---------- projection into queryable tables ---------- */

  private people(id: string, doc: Y.Doc, conv?: Conv): Person[] {
    if (kindOf(id) === 'dm') return conv?.people ?? [];
    if (kindOf(id) === 'self') return [this.profile];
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
      await this.putContact(p);
    }
  }

  /** Catches up conversations that were saved before introductions existed. */
  async introduceAll() {
    for (const c of await db.convs.where('kind').anyOf('grp', 'mail').toArray()) await this.introduce(c.people);
  }

  private async project(id: string, doc: Y.Doc, ids: Set<string>, remote = false) {
    if (!(await db.convs.get(id))) await this.projectConv(id, doc);
    const conv = (await db.convs.get(id))!;
    const M = doc.getMap('m');
    const R = doc.getMap('r');
    const E = doc.getMap('e');
    const X = doc.getMap('x');
    const hidden = (await this.open(this.selfDoc)).getMap('h');
    const fresh: MessageRow[] = [];
    const dropped: string[] = [];
    let erasedAny = false;
    for (const msgId of ids) {
      const old = await db.messages.get(msgId);
      if (old && old.doc !== id) continue;
      const note = this.readBody(id, doc, msgId, X.get(msgId));
      const body: Body | undefined = old ?? this.readBody(id, doc, msgId, M.get(msgId)) ?? (note?.del ? note : undefined);
      if (!body) continue;
      // Only the author's own signed note counts, whoever delivered it.
      const erased = old?.gone === 'all' || !!body.del || (!!note?.del && note.by === body.by);
      const gone = hidden.has(msgId) ? 'me' : erased ? 'all' : undefined;
      const mine = body.by === this.me.id;
      const seen: Record<string, number> = {};
      const reactions: Record<string, string> = {};
      for (const uid of new Set([...conv.memberIds, ...(old?.rcpt ?? [])])) {
        const r = R.get(`${msgId}|${uid}|read`) ? 2 : R.get(`${msgId}|${uid}`);
        if (r === 1 || r === 2) seen[uid] = r;
        const e = gone ? '' : E.get(`${msgId}|${uid}`);
        if (typeof e === 'string' && e && e.length <= 16) reactions[uid] = e;
      }
      const rcpt = old?.rcpt ?? conv.memberIds.filter((x) => x !== body.by);
      // A file I hid may still have to reach the others, so it stays until they have it.
      const keep = !gone || (!erased && (await stillNeeded({ mine: mine ? 1 : 0, rcpt, att: body.att })).length > 0);
      const att = keep ? body.att : [];
      if (!keep) dropped.push(...(old?.hashes ?? []));
      if (gone && (!old?.gone || (!keep && old.hashes.length))) erasedAny = true;
      const row: MessageRow = {
        ...body,
        ...(gone ? { gone, text: '', html: undefined, subj: undefined, reply: undefined } : {}),
        att,
        at: old?.at ?? Math.min(body.ts, Date.now()),
        mine: mine ? 1 : 0,
        unread: mine || gone || seen[this.me.id] === 2 ? 0 : 1,
        status: mine ? statusOf(old?.status ?? (remote ? 1 : 0), // written on my other device, which sent it
           rcpt.filter((x) => conv.memberIds.includes(x)), seen) : 0,
        rcpt,
        seen,
        reactions,
        hashes: att.map((a) => a.hash),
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
    if (erasedAny) {
      await this.compact(id, doc);
      await this.dropUnused(dropped);
      await this.refreshLast(id);
    }
    if (!fresh.length) return;

    const last = fresh.filter((m) => !m.gone).reduce<MessageRow | undefined>((a, b) => (a && a.at > b.at ? a : b), undefined);
    if (last && last.at >= conv.lastAt) {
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
    unacked.forEach((m) => m.gone || this.onIncoming?.(m));
  }

  /** Deletes files that no message uses any more. */
  private async dropUnused(hashes: string[]) {
    const unused = [];
    for (const h of new Set(hashes)) if (!(await db.messages.where('hashes').equals(h).count())) unused.push(h);
    if (unused.length) await deleteFiles(unused);
  }

  /** The chat list shows the latest message that is still there. */
  private async refreshLast(id: string) {
    const last = await db.messages.where('[doc+at]').between([id, 0], [id, Infinity]).reverse().filter((m) => m.gone !== 'me').first();
    await db.convs.update(id, last ? { lastAt: last.at, lastText: preview(last), lastBy: last.by } : { lastText: '', lastBy: '' });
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

  /* ---------- what my own devices share ---------- */

  /** Creates the private document, bringing in anything saved before it existed. */
  async openSelf() {
    const doc = await this.open(this.selfDoc);
    if (!(await db.convs.get(this.selfDoc))) await this.projectConv(this.selfDoc, doc);
    const [contacts, mail, drafts] = await Promise.all([db.contacts.toArray(), db.mail.toArray(), db.drafts.toArray()]);
    doc.transact(() => {
      const [C, L, D, P] = ['c', 'l', 'd', 'p'].map((k) => doc.getMap(k));
      contacts.forEach((c) => C.has(c.id) || C.set(c.id, packContact(c)));
      mail.forEach((m) => L.has(m.tid) || L.set(m.tid, JSON.stringify(m)));
      drafts.forEach((d) => D.has(d.id) || D.set(d.id, JSON.stringify(d)));
      if (!P.has('me')) P.set('me', packPerson(this.profile));
    });
    await this.settled(this.selfDoc);
    for (const k of ['c', 'l', 'd', 'p', 'h']) await this.projectSelf(doc, k, [...doc.getMap(k).keys()]);
  }

  private async setSelf(map: string, key: string, value: unknown) {
    const doc = await this.open(this.selfDoc);
    const m = doc.getMap(map);
    if (JSON.stringify(m.get(key)) !== JSON.stringify(value)) m.set(key, value);
    await this.settled(this.selfDoc);
  }

  private async projectSelf(doc: Y.Doc, map: string, keys: string[]) {
    for (const k of keys) {
      const v = doc.getMap(map).get(k);
      if (map === 'c' && isId(k) && Array.isArray(v)) {
        const p = cleanPerson({ id: k, name: v[0], handle: v[1], team: v[2] });
        const old = await db.contacts.get(k);
        await db.contacts.put({ lastSeen: 0, ...old, ...p, addedAt: Number(v[3]) || Date.now(), blocked: v[4] ? 1 : 0 });
      } else if (map === 'l' && typeof v === 'string') {
        const m = JSON.parse(v) as MailState;
        await db.mail.put({ tid: k, archived: m.archived ? 1 : 0, labels: Array.isArray(m.labels) ? m.labels.map(String) : [] });
      } else if (map === 'd') {
        if (typeof v === 'string' && v) await db.drafts.put({ ...(JSON.parse(v) as Draft), id: k });
        else await db.drafts.delete(k);
      } else if (map === 'h') {
        const m = await db.messages.get(k);
        if (!m || m.gone === 'me') continue;
        const chat = await this.open(m.doc);
        void this.queue(m.doc, () => this.project(m.doc, chat, new Set([k]), true));
      } else if (map === 'p' && Array.isArray(v)) {
        this.profile = cleanPerson({ id: this.me.id, name: v[0], handle: v[1], team: v[2] });
        this.onProfile?.(this.profile);
      }
    }
  }

  async putContact(p: Person & Partial<Contact>) {
    const old = await db.contacts.get(p.id);
    const c = { addedAt: Date.now(), blocked: 0 as const, ...old, ...p };
    await this.setSelf('c', p.id, packContact(c));
  }
  putProfile = (p: Person) => this.setSelf('p', 'me', packPerson(p));
  putDraft = (d: Draft) => this.setSelf('d', d.id, JSON.stringify(d));
  dropDraft = (id: string) => this.setSelf('d', id, '');
  async putMail(tid: string, p: Partial<MailState>) {
    const old = await db.mail.get(tid);
    await this.setSelf('l', tid, JSON.stringify({ tid, archived: 0, labels: [], ...old, ...p }));
  }
  nameDevice = (slot: number, name: string) => this.setSelf('v', String(slot), name);
  async deviceNames(): Promise<Record<string, string>> {
    return (await this.open(this.selfDoc)).getMap('v').toJSON() as Record<string, string>;
  }

  /* ---------- post for people who are not connected ---------- */

  /**
   * Remembers who still needs this document. Read and delivery marks only matter
   * to whoever wrote the message, which keeps busy groups from flooding the server.
   */
  private async markDirty(id: string, receiptsFor?: Set<string>) {
    const conv = await db.convs.get(id);
    if (!conv) return;
    const to = receiptsFor
      ? (await db.messages.bulkGet([...receiptsFor])).map((m) => m?.by)
      : conv.memberIds;
    for (const who of new Set([...to, this.me.id])) if (who) await this.touchPost(id, who);
    this.onDirty?.();
  }

  private async touchPost(doc: string, to: string, fromStart = false) {
    const key = `${doc}|${to}`;
    const old = await db.posts.get(key);
    await db.posts.put({ ...old, key, doc, to, dirty: 1, rev: (old?.rev ?? 0) + 1, ...(fromStart ? { sv: undefined } : {}) });
  }

  /** A new device of mine starts empty, so send it everything. */
  async repostToSelf() {
    const ids = await db.convs.toCollection().primaryKeys();
    ids.sort((a, b) => Number(b === this.selfDoc) - Number(a === this.selfDoc));
    for (const id of ids) await this.touchPost(id, this.me.id, true);
    this.onDirty?.();
  }

  /** Someone is missing part of a conversation and said how much of it they have. */
  async repostFrom(doc: string, to: string, have: Uint8Array) {
    await this.touchPost(doc, to);
    await db.posts.update(`${doc}|${to}`, { sv: have.length ? have.slice() : undefined });
    this.onDirty?.();
  }

  /** True if updates arrived that build on others this device has never seen. */
  async hasGap(id: string) {
    return !!(await db.convs.get(id)) && !!(await this.open(id)).store.pendingStructs;
  }

  /** On first use, assume old conversations are settled unless something is still waiting. */
  async preparePosts() {
    if (await db.kv.get('posts')) return;
    for (const c of await db.convs.toArray()) {
      const sv = await this.stateVector(c.id);
      for (const to of c.memberIds) {
        const waiting = await db.outbox.where('doc').equals(c.id).and((o) => o.to === to).count();
        const met = to === this.me.id || !!(await db.contacts.get(to))?.lastSeen;
        const key = `${c.id}|${to}`;
        if (!(await db.posts.get(key))) await db.posts.put({ key, doc: c.id, to, rev: 1, ...(waiting || !met ? { dirty: 1 } : { dirty: 0, sv }) });
      }
    }
    await db.kv.put({ k: 'posts', v: 1 });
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

  forward(m: MessageRow, to: string) {
    return this.append(to, { kind: 'chat', text: m.text, att: m.att, fwd: true });
  }

  /** Withdraws one of my messages. A signed note takes its place, so nobody else can do this in my name. */
  async deleteForAll(m: MessageRow) {
    if (!m.mine) return;
    const doc = await this.open(m.doc);
    const body: Body = { id: m.id, doc: m.doc, by: this.me.id, ts: m.ts, kind: m.kind, text: '', att: [], del: true };
    const json = JSON.stringify(body);
    doc.transact(() => {
      doc.getMap('x').set(m.id, [json, sign(this.me, json)]);
      doc.getMap('m').delete(m.id);
    });
    await this.settled(m.doc);
  }

  /** Hides a message on my own devices. Everyone else still has it. */
  async hide(id: string) {
    await this.setSelf('h', id, 1);
    const m = await db.messages.get(id);
    if (m) await this.settled(m.doc);
  }

  async markRead(id: string) {
    const rows = await db.messages.where('[doc+unread]').equals([id, 1]).toArray();
    if (!rows.length) return;
    const doc = await this.open(id);
    const R = doc.getMap('r');
    // "Read" also gets a key of its own. Another of my devices may be writing "delivered"
    // at the same moment, and whichever of the two won would otherwise replace the other.
    doc.transact(() => rows.forEach((m) => {
      R.set(`${m.id}|${this.me.id}`, 2);
      R.set(`${m.id}|${this.me.id}|read`, 1);
    }));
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
    // My other devices share everything, including groups I have left.
    return c ? peer === this.me.id || c.memberIds.includes(peer) : undefined;
  }

  /** Works out who a chat from my other device is with. */
  private async findPeer(id: string, u: Uint8Array): Promise<Person | undefined> {
    const known = (await db.contacts.toArray()).find((c) => dmId(this.me.id, c.id) === id);
    if (known) return known;
    const probe = new Y.Doc();
    Y.applyUpdate(probe, u);
    for (const v of probe.getMap('m').values()) {
      const by = Array.isArray(v) && typeof v[0] === 'string' ? (JSON.parse(v[0]) as Body).by : '';
      if (isId(by) && dmId(this.me.id, by) === id) return cleanPerson({ id: by });
    }
    return;
  }

  /** Returns false if the update needs the full document before it can be accepted. */
  async applyRemote(id: string, u: Uint8Array, from: Person): Promise<boolean> {
    const kind = kindOf(id);
    const shared = await this.isShared(id, from.id);
    if (!kind || shared === false) return true;
    if (kind === 'self' && (from.id !== this.me.id || id !== this.selfDoc)) return true;
    if (shared === undefined) {
      if (kind === 'dm') {
        const peer = from.id === this.me.id ? await this.findPeer(id, u) : from;
        if (!peer) return false;
        if (id !== dmId(this.me.id, peer.id)) return true;
        await this.ensureDm(peer);
      } else if (kind !== 'self') {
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

const packContact = (c: Person & { addedAt?: number; blocked?: 0 | 1 }) => [c.name, c.handle, c.team, c.addedAt ?? 0, c.blocked ?? 0];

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

export function preview(m: Pick<MessageRow, 'text' | 'att' | 'subj' | 'gone'>): string {
  if (m.gone) return 'This message was deleted';
  const a = m.att[0];
  const label = a ? (a.kind === 'voice' ? 'Voice note' : a.kind === 'image' ? 'Photo' : a.name) : '';
  return (m.text || label || m.subj || '').replace(/\s+/g, ' ').slice(0, 140);
}
