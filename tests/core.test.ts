import 'fake-indexeddb/auto';
import { beforeEach, describe, expect, it } from 'vitest';
import * as Y from 'yjs';
import { deleteFiles, noteGiven, orderAgain, savedFiles } from '../src/core/files';
import { collect, PART, split } from '../src/core/parts';
import { decodePairing, encodePairing } from '../src/core/sdp';
import { Session, type Link } from '../src/core/session';
import { statusOf, Store } from '../src/core/store';
import { random } from '../src/lib/bytes';
import { createIdentity, dmId, mailDocId, openSealed, sealTo, sign, xPublic, xSecret, type Identity } from '../src/lib/crypto';
import { db } from '../src/lib/db';
import { fromRecoveryCode, toRecoveryCode } from '../src/lib/recovery';
import type { Body, Person } from '../src/lib/types';

const person = (id: string, name = 'P'): Person => ({ id, name, handle: name.toLowerCase(), team: '' });

describe('pairing codes', () => {
  const sdp = [
    'a=ice-ufrag:aB3+', 'a=ice-pwd:abcdefghijklmnopqrstuv/+',
    'a=fingerprint:sha-256 ' + Array.from({ length: 32 }, (_, i) => i.toString(16).padStart(2, '0').toUpperCase()).join(':'),
    'a=candidate:1 1 udp 2113937151 192.168.43.1 54321 typ host generation 0',
    'a=candidate:2 1 udp 2113937151 0b1c2d3e-1111-4222-8333-444455556666.local 5000 typ host',
    'a=candidate:3 1 udp 2113937151 2001:db8::7 6000 typ host',
    'a=candidate:4 1 tcp 1518280447 192.168.43.1 9 typ host tcptype active', '',
  ].join('\r\n');
  const id = createIdentity().id;

  it('keep every address and stay small enough for an easy QR code', () => {
    const code = encodePairing({ type: 'offer', tag: 'deadbeef', id, sdp });
    expect(code.length).toBeLessThan(260);
    const back = decodePairing(code);
    expect(back).toMatchObject({ type: 'offer', tag: 'deadbeef', id });
    expect(back.sdp).toContain('192.168.43.1 54321');
    expect(back.sdp).toContain('0b1c2d3e-1111-4222-8333-444455556666.local 5000');
    expect(back.sdp).toContain('2001:0db8:0000:0000:0000:0000:0000:0007 6000');
    expect(back.sdp).toContain('a=ice-ufrag:aB3+');
    expect(back.sdp).not.toContain('tcptype');
  });
  it('explain a missing network and reject damaged codes', () => {
    expect(() => encodePairing({ type: 'offer', tag: 'deadbeef', id, sdp: sdp.replace(/a=candidate.*\r\n/g, '') })).toThrow('NO_NETWORK');
    expect(() => decodePairing('hello')).toThrow();
    expect(() => decodePairing(encodePairing({ type: 'offer', tag: 'deadbeef', id, sdp }).slice(0, 60))).toThrow();
  });
});

function wire(): [Link, Link, Uint8Array[]] {
  const seen: Uint8Array[] = [];
  const make = (): Link => ({ kind: 'lan', reliable: true, send: () => {}, buffered: () => 0, close: () => {} });
  const a = make();
  const b = make();
  a.send = (d) => (seen.push(d), queueMicrotask(() => b.onData?.(d)));
  b.send = (d) => (seen.push(d), queueMicrotask(() => a.onData?.(d)));
  return [a, b, seen];
}
const wait = (ms = 30) => new Promise((r) => setTimeout(r, ms));

describe('encrypted sessions', () => {
  it('authenticate both sides, carry large messages intact and let text overtake files', async () => {
    const [la, lb, seen] = wire();
    const [ia, ib] = [createIdentity(), createIdentity()];
    const a = new Session(la, ia, ib.id, () => ({ name: 'Secret Name' }));
    const b = new Session(lb, ib, undefined, () => ({ name: 'B' }));
    const got: [string, Uint8Array][] = [];
    b.onMessage = (h, body) => void got.push([h.t, body.slice()]);
    a.onMessage = () => {};
    await wait();
    expect([a.ready, b.ready, a.peerId, b.peerId]).toEqual([true, true, ib.id, ia.id]);
    const file = new Uint8Array(400_000).map((_, i) => i * 7);
    void a.send({ t: 'blob' }, file, true);
    await a.send({ t: 'text' });
    await wait(200);
    expect(got.map((g) => g[0])).toEqual(['profile', 'text', 'blob']);
    expect(got[2][1]).toEqual(file);
    expect(seen.some((f) => new TextDecoder().decode(f).includes('Secret Name'))).toBe(false);
  });

  it('refuse someone who only knows another person’s public id', async () => {
    const [la, lb] = wire();
    const victim = createIdentity();
    const me = createIdentity();
    const impostor: Identity = { id: victim.id, secret: random(32) };
    const a = new Session(la, me, victim.id, () => ({}));
    new Session(lb, impostor, undefined, () => ({}));
    await wait();
    expect(a.ready).toBe(false);
  });
});

describe('sealed post and recovery', () => {
  it('opens only for the recipient, and names the true sender', () => {
    const [a, b, c] = [createIdentity(), createIdentity(), createIdentity()];
    const box = sealTo(a, xPublic(b.id), new Uint8Array([1, 2, 3]));
    expect(openSealed(xSecret(b), box)).toEqual({ from: a.id, data: new Uint8Array([1, 2, 3]) });
    expect(() => openSealed(xSecret(c), box)).toThrow();
    const forged = box.slice();
    forged.set(sealTo(c, xPublic(b.id), new Uint8Array()).subarray(0, 32));
    expect(() => openSealed(xSecret(b), forged)).toThrow();
  });
  it('survives handwriting, and catches typing mistakes', () => {
    const secret = random(32);
    const code = toRecoveryCode(secret);
    expect(fromRecoveryCode(code.toLowerCase().replace(/-/g, ' ').replace(/0/g, 'o').replace(/1/g, 'l'))).toEqual(secret);
    expect(fromRecoveryCode((code[0] === '2' ? '3' : '2') + code.slice(1))).toBeUndefined();
  });
  it('connects two devices of the same person', async () => {
    const [la, lb] = wire();
    const me = createIdentity();
    const a = new Session(la, me, me.id, () => ({}));
    const b = new Session(lb, me, me.id, () => ({}));
    await wait();
    expect([a.ready, b.ready]).toEqual([true, true]);
  });
});

describe('store', () => {
  const me = createIdentity();
  const peer = createIdentity();
  let store: Store;
  beforeEach(async () => {
    await Promise.all(db.tables.map((t) => t.clear()));
    store = new Store(me, person(me.id, 'Me'));
  });
  const incoming = (doc: string, by: Identity, text: string, signer = by) => {
    const body: Body = { id: crypto.randomUUID(), doc, by: by.id, ts: Date.now(), kind: 'chat', text, att: [] };
    const json = JSON.stringify(body);
    return [body.id, [json, sign(signer, json)]] as const;
  };

  it('queues offline messages, and never duplicates one that arrives twice', async () => {
    const id = await store.ensureDm(person(peer.id));
    await store.sendChat(id, 'hello');
    expect(await db.outbox.count()).toBe(1);
    expect((await db.messages.toArray())[0].status).toBe(0);

    const other = new Y.Doc();
    const full = (await store.diff(id, new Uint8Array()))!;
    Y.applyUpdate(other, full);
    Y.applyUpdate(other, full);
    expect(other.getMap('m').size).toBe(1);

    const msg = (await db.messages.toArray())[0].id;
    other.getMap('r').set(`${msg}|${peer.id}`, 1);
    const back = Y.encodeStateAsUpdate(other);
    await store.applyRemote(id, back, person(peer.id));
    await store.applyRemote(id, back, person(peer.id));
    expect(await db.messages.count()).toBe(1);
    expect((await db.messages.toArray())[0].status).toBe(2);
    expect(await db.outbox.count()).toBe(0);
  });

  it.each([1, 4_000_000_000])('keeps a message read when my other device marks it delivered at the same time (%i)', async (clientID) => {
    const id = await store.ensureDm(person(peer.id));
    const theirs = new Y.Doc();
    const [msg, value] = incoming(id, peer, 'hi');
    theirs.getMap('m').set(msg, value);
    const sent = Y.encodeStateAsUpdate(theirs);

    const phone = new Y.Doc();
    phone.clientID = clientID; // the highest number wins a tie, so try both ends
    Y.applyUpdate(phone, sent);
    phone.getMap('r').set(`${msg}|${me.id}`, 1);

    await store.applyRemote(id, sent, person(peer.id));
    await store.markRead(id);
    await store.settled(id);
    await store.applyRemote(id, Y.encodeStateAsUpdate(phone), person(me.id));
    await store.settled(id);
    expect((await db.messages.get(msg))!.unread).toBe(0);
  });

  it('puts a long history back together from parts, even if one is sent twice', async () => {
    const whole = new Uint8Array(PART * 2 + 5).map((_, i) => i % 251);
    const parts = split(whole);
    expect(parts).toHaveLength(3);
    const stale = split(whole)[2];
    await collect(peer.id, 'x', stale.part, stale.data);
    expect(await collect(peer.id, 'x', parts[0].part, parts[0].data)).toBeUndefined();
    expect(await collect(peer.id, 'x', parts[0].part, parts[0].data)).toBeUndefined();
    expect(await collect(peer.id, 'x', parts[1].part, parts[1].data)).toBeUndefined();
    const back = await collect(peer.id, 'x', parts[2].part, parts[2].data);
    expect(back && Buffer.compare(back, whole)).toBe(0);
    expect(await db.kv.count()).toBe(0);
    expect(await collect(peer.id, 'x', { id: 'a', i: 0, n: 1e9 }, whole)).toBeUndefined();
  });

  it('notices missing history and is healed by a repost', async () => {
    const id = await store.ensureDm(person(peer.id));
    const theirs = new Y.Doc();
    const add = (t: string) => theirs.getMap('m').set(...(incoming(id, peer, t) as [string, unknown]));
    add('first');
    const before = Y.encodeStateVector(theirs);
    add('second');
    await store.applyRemote(id, Y.encodeStateAsUpdate(theirs, before), person(peer.id));
    expect(await store.hasGap(id)).toBe(true);
    await store.applyRemote(id, Y.encodeStateAsUpdate(theirs, await store.stateVector(id)), person(peer.id));
    expect(await store.hasGap(id)).toBe(false);
    expect((await db.messages.toArray()).map((m) => m.text).sort()).toEqual(['first', 'second']);
  });

  it('deletes files but keeps messages, protects drafts, and flags files others may still need', async () => {
    // fake-indexeddb cannot store real Blobs, and only the size matters here.
    const put = (hash: string, size: number) => db.blobs.put({ hash, blob: { size } as Blob });
    const att = (n: string) => ({ hash: n.repeat(64), name: n + '.jpg', mime: 'image/jpeg', size: 10, kind: 'image' as const });
    const id = await store.ensureDm(person(peer.id));
    const [sent, draft, orphan] = [att('a'), att('b'), att('c')];
    await store.sendChat(id, 'look', [sent]);
    await store.putDraft({ id: 'd', to: [], cc: [], subj: '', html: '', att: [draft], updatedAt: 1 });
    await Promise.all([put(sent.hash, 100), put(draft.hash, 20), put(orphan.hash, 3)]);

    let s = await savedFiles();
    expect(s.total).toBe(123);
    expect(s.files.map((f) => f.hash).sort()).toEqual([sent.hash, orphan.hash]);
    expect(s.files.find((f) => f.hash === sent.hash)!.needed).toBe(true);
    await noteGiven(sent.hash, peer.id);
    s = await savedFiles();
    expect(s.files.find((f) => f.hash === sent.hash)!.needed).toBe(false);

    await deleteFiles([sent.hash, draft.hash, orphan.hash]);
    expect(await db.blobs.toCollection().primaryKeys()).toEqual([draft.hash]);
    expect(await db.messages.where('doc').equals(id).count()).toBe(1);
    expect(await db.wants.count()).toBe(0);
    expect(await orderAgain(sent.hash)).toBe(true);
    expect(await db.wants.get(sent.hash)).toBeTruthy();
    expect(await orderAgain(orphan.hash)).toBe(false);
  });

  const note = (doc: string, id: string, by: Identity, signer = by) => {
    const json = JSON.stringify({ id, doc, by: by.id, ts: 1, kind: 'chat', text: '', att: [], del: true });
    return [json, sign(signer, json)];
  };
  const row = async (id: string) => (await db.messages.get(id))!;

  it('deletes my message for everyone, and erases its text from this device', async () => {
    const id = await store.ensureDm(person(peer.id));
    await store.sendChat(id, 'stays');
    const msg = await store.sendChat(id, 'topsecret');
    await store.deleteForAll(await row(msg));
    expect(await row(msg)).toMatchObject({ gone: 'all', text: '', unread: 0 });
    const saved = (await db.updates.where('doc').equals(id).toArray()).map((u) => Buffer.from(u.u).toString('latin1')).join();
    expect(saved).toContain('stays');
    expect(saved).not.toContain('topsecret');
    expect((await db.convs.get(id))!.lastText).toBe('This message was deleted');

    // A device that never saw the message learns only that something was deleted.
    const all = (await store.diff(id, new Uint8Array()))!;
    await Promise.all([db.messages.clear(), db.updates.clear(), db.convs.clear(), db.outbox.clear()]);
    const other = new Store(me, person(me.id));
    await other.ensureDm(person(peer.id));
    await other.applyRemote(id, all, person(peer.id));
    expect((await row(msg)).gone).toBe('all');
    expect(await db.messages.count()).toBe(2);
  });

  it('lets only the author delete for everyone', async () => {
    const id = await store.ensureDm(person(peer.id));
    const mine = await store.sendChat(id, 'mine');
    const [theirs, value] = incoming(id, peer, 'theirs');
    const d = new Y.Doc();
    Y.applyUpdate(d, (await store.diff(id, new Uint8Array()))!);
    d.getMap('m').set(theirs, value);
    // Three attempts on my message: a note in their name, one forged in mine, and plain removal.
    for (const n of [note(id, mine, peer), note(id, mine, me, peer)]) {
      d.getMap('x').set(mine, n);
      await store.applyRemote(id, Y.encodeStateAsUpdate(d), person(peer.id));
      expect([(await row(mine)).text, (await row(mine)).gone]).toEqual(['mine', undefined]);
    }
    d.getMap('m').delete(mine);
    await store.applyRemote(id, Y.encodeStateAsUpdate(d), person(peer.id));
    expect((await row(mine)).text).toBe('mine');

    d.getMap('x').set(theirs, note(id, theirs, peer));
    d.getMap('m').delete(theirs);
    await store.applyRemote(id, Y.encodeStateAsUpdate(d), person(peer.id));
    expect(await row(theirs)).toMatchObject({ gone: 'all', text: '' });
  });

  it('hides a message only for me, even one that arrives after my other device hid it', async () => {
    const id = await store.ensureDm(person(peer.id));
    const kept = await store.sendChat(id, 'kept');
    const [late, value] = incoming(id, peer, 'late');
    await store.hide(late);
    const d = new Y.Doc();
    d.getMap('m').set(late, value);
    await store.applyRemote(id, Y.encodeStateAsUpdate(d), person(peer.id));
    expect(await row(late)).toMatchObject({ gone: 'me', text: '', unread: 0 });
    expect((await db.convs.get(id))!.lastText).toBe('kept');

    await store.hide(kept);
    expect((await row(kept)).gone).toBe('me');
    const shared = new Y.Doc();
    Y.applyUpdate(shared, (await store.diff(id, new Uint8Array()))!);
    expect(shared.getMap('m').size).toBe(2);
    expect(shared.getMap('x').size).toBe(0);
  });

  it('keeps a hidden file until the person it was sent to has it', async () => {
    const id = await store.ensureDm(person(peer.id));
    const a = { hash: 'e'.repeat(64), name: 'e.jpg', mime: 'image/jpeg', size: 1, kind: 'image' as const };
    await db.blobs.put({ hash: a.hash, blob: { size: 1 } as Blob });
    const first = await store.sendChat(id, '', [a]);
    await store.hide(first);
    expect(await db.blobs.count()).toBe(1);
    await store.deleteForAll(await row(first));
    expect(await db.blobs.count()).toBe(0);
  });

  it('survives a restart with the outbox intact', async () => {
    const id = await store.ensureDm(person(peer.id));
    await store.sendChat(id, 'saved');
    const again = new Store(me, person(me.id));
    const d = new Y.Doc();
    Y.applyUpdate(d, (await again.diff(id, new Uint8Array()))!);
    expect(d.getMap('m').size).toBe(1);
    expect(await db.outbox.count()).toBe(1);
  });

  it('drops forged messages and conversations it does not belong to', async () => {
    const id = dmId(me.id, peer.id);
    const d = new Y.Doc();
    const [good, goodV] = incoming(id, peer, 'real');
    const [bad, badV] = incoming(id, me, 'forged', peer);
    d.getMap('m').set(good, goodV);
    d.getMap('m').set(bad, badV);
    await store.applyRemote(id, Y.encodeStateAsUpdate(d), person(peer.id));
    expect((await db.messages.toArray()).map((m) => m.text)).toEqual(['real']);

    const stranger = createIdentity();
    const g = new Y.Doc();
    g.getMap('u').set(peer.id, ['P', 'p', '']);
    g.getMap('u').set(stranger.id, ['S', 's', '']);
    expect(await store.applyRemote('grp:not-my-group', Y.encodeStateAsUpdate(g), person(peer.id))).toBe(false);
    expect(await db.convs.get('grp:not-my-group')).toBeUndefined();
  });

  it('keeps a narrower mail reply away from people left off it', async () => {
    const third = createIdentity();
    const [p, t] = [person(peer.id, 'P'), person(third.id, 'T')];
    const tid = await store.sendMail({ to: [p, t], cc: [], subj: 'Plan', html: 'x', text: 'x', att: [] });
    await store.sendMail({ to: [p], cc: [], subj: 'Re: Plan', html: 'y', text: 'y', att: [], tid });
    expect(await db.messages.where('tid').equals(tid).count()).toBe(2);
    expect(await store.isShared(mailDocId(tid, [me.id, peer.id]), third.id)).toBe(false);
    expect(await store.isShared(mailDocId(tid, [me.id, peer.id, third.id]), third.id)).toBe(true);
  });

  it('introduces members of a shared group to each other, without undoing a block', async () => {
    const third = createIdentity();
    await db.contacts.add({ ...person(third.id, 'T'), addedAt: 1, lastSeen: 0, blocked: 1 });
    const g = new Y.Doc();
    for (const p of [me, peer, third]) g.getMap('u').set(p.id, ['N', 'n', '']);
    await store.applyRemote('grp:shared-group', Y.encodeStateAsUpdate(g), person(peer.id));
    expect((await db.contacts.toArray()).map((c) => [c.id, c.blocked]).sort()).toEqual([[peer.id, 0], [third.id, 1]].sort());
  });

  it('only reports read when everyone has read', () => {
    expect(statusOf(1, ['a', 'b'], { a: 2 })).toBe(1);
    expect(statusOf(1, ['a', 'b'], { a: 2, b: 1 })).toBe(2);
    expect(statusOf(1, ['a', 'b'], { a: 2, b: 2 })).toBe(3);
  });
});
