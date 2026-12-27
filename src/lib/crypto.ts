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
  const iAmLow = compare(unb64(me.id), peerPub) < 0;
  const salt = sha256(iAmLow ? concat(myHello, peerHello) : concat(peerHello, myHello));
  const okm = hkdf(sha256, concat(ee, ss), salt, utf8('m-chat session v1'), 64) as Bytes;
  const low = okm.slice(0, 32);
  const high = okm.slice(32);
  return iAmLow ? { tx: low, rx: high } : { tx: high, rx: low };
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
