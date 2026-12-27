import { ed25519, x25519 } from '@noble/curves/ed25519.js';
import { chacha20poly1305 } from '@noble/ciphers/chacha.js';
import { sha256 } from '@noble/hashes/sha2.js';
import { hkdf } from '@noble/hashes/hkdf.js';
import { b64, compare, concat, hex, random, unb64, utf8, type Bytes } from './bytes';

export interface Identity {
  id: string;
  secret: Bytes;
}

export function createIdentity(secret: Bytes = random(32)): Identity {
  return { id: b64(ed25519.getPublicKey(secret)), secret };
}

export const isId = (s: unknown): s is string => typeof s === 'string' && /^[\w-]{43}$/.test(s);
export const digest = (b: Uint8Array): string => hex(sha256(b));

/** Network address. It is derived from the public key, so a relay never sees names or handles. */
export const addressOf = (id: string): string => digest(utf8('mchat-addr|' + id)).slice(0, 40);

/** Each extra device of one person has its own address, worked out from the same id. */
export const slotAddress = (id: string, slot: number): string => addressOf(slot ? `${id}#${slot}` : id);

export const selfId = (id: string): string => 'self:' + digest(utf8('mchat-self|' + id)).slice(0, 32);

export const dmId = (a: string, b: string): string =>
  'dm:' + digest(utf8([a, b].sort().join('|'))).slice(0, 32);

export const mailDocId = (tid: string, people: string[]): string =>
  `mail:${tid}:${digest(utf8([...new Set(people)].sort().join('|'))).slice(0, 24)}`;

export const sign = (me: Identity, text: string): string => b64(ed25519.sign(utf8(text), me.secret));

export function verify(id: string, text: string, sig: string): boolean {
  try {
    return ed25519.verify(unb64(sig), utf8(text), unb64(id));
  } catch {
    return false;
  }
}

/**
 * Mutually authenticated session keys. The ephemeral secret gives forward secrecy;
 * the static one means only the owner of an identity can complete the handshake,
 * so a hostile signalling server or relay cannot sit in the middle.
 */
export function sessionKeys(
  me: Identity,
  ephSecret: Uint8Array,
  peerId: string,
  myHello: Uint8Array,
  peerHello: Uint8Array,
): { tx: Bytes; rx: Bytes } {
  const peerPub = unb64(peerId);
  const ee = x25519.getSharedSecret(ephSecret, peerHello.subarray(33, 65));
  const ss = x25519.getSharedSecret(ed25519.utils.toMontgomerySecret(me.secret), ed25519.utils.toMontgomery(peerPub));
  // Two devices of one person share an id, so their random hellos decide who is who.
  const iAmLow = (compare(unb64(me.id), peerPub) || compare(myHello, peerHello)) < 0;
  const salt = sha256(iAmLow ? concat(myHello, peerHello) : concat(peerHello, myHello));
  const okm = hkdf(sha256, concat(ee, ss), salt, utf8('m-chat session v1'), 64) as Bytes;
  const low = okm.slice(0, 32);
  const high = okm.slice(32);
  return iAmLow ? { tx: low, rx: high } : { tx: high, rx: low };
}

/* ---------- sealed post ---------- */

export const xSecret = (me: Identity): Bytes => ed25519.utils.toMontgomerySecret(me.secret) as Bytes;
export const xPublic = (id: string): Bytes => ed25519.utils.toMontgomery(unb64(id)) as Bytes;

export function x25519Pair() {
  const secret = random(32);
  return { secret, pub: x25519.getPublicKey(secret) as Bytes };
}

const postKey = (e: Uint8Array, s: Uint8Array, eph: Uint8Array, to: Uint8Array) =>
  hkdf(sha256, concat(e, s), concat(eph, to), utf8('m-chat post v1'), 32);

/** Seals data so only the holder of `to` can read it, and can tell who sent it. */
export function sealTo(me: Identity, to: Uint8Array, data: Uint8Array): Bytes {
  const eph = x25519Pair();
  const key = postKey(x25519.getSharedSecret(eph.secret, to), x25519.getSharedSecret(xSecret(me), to), eph.pub, to);
  // The key is used once, so a fixed nonce is safe.
  return concat(unb64(me.id), eph.pub, seal(key, 0, data));
}

export function openSealed(secret: Uint8Array, box: Uint8Array): { from: string; data: Bytes } {
  const from = b64(box.subarray(0, 32));
  const eph = box.subarray(32, 64);
  const key = postKey(x25519.getSharedSecret(secret, eph), x25519.getSharedSecret(secret, xPublic(from)), eph, x25519.getPublicKey(secret));
  return { from, data: unseal(key, 0, box.subarray(64)) as Bytes };
}

function nonce(counter: number): Bytes {
  const n = new Uint8Array(12);
  new DataView(n.buffer).setUint32(0, counter);
  return n;
}
export const seal = (key: Uint8Array, counter: number, data: Uint8Array): Uint8Array =>
  chacha20poly1305(key, nonce(counter)).encrypt(data);
export const unseal = (key: Uint8Array, counter: number, data: Uint8Array): Uint8Array =>
  chacha20poly1305(key, nonce(counter)).decrypt(data);
export const newEphemeral = () => {
  const secret = random(32);
  return { secret, pub: x25519.getPublicKey(secret) };
};
