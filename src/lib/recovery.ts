import { concat, type Bytes } from './bytes';
import { sha256 } from '@noble/hashes/sha2.js';

// Crockford base32: no I, L, O or U, so a handwritten code is hard to misread.
const ABC = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function toRecoveryCode(secret: Uint8Array): string {
  let bits = 0;
  let acc = 0;
  let out = '';
  for (const x of concat(secret, sha256(secret).subarray(0, 2))) {
    acc = (acc << 8) | x;
    bits += 8;
    while (bits >= 5) out += ABC[(acc >> (bits -= 5)) & 31];
    acc &= (1 << bits) - 1;
  }
  if (bits) out += ABC[(acc << (5 - bits)) & 31];
  return out.match(/.{1,5}/g)!.join('-');
}

export function fromRecoveryCode(text: string): Bytes | undefined {
  const s = text.toUpperCase().replace(/O/g, '0').replace(/[IL]/g, '1').replace(/[^0-9A-Z]/g, '');
  if (s.length !== 55) return;
  let bits = 0;
  let acc = 0;
  const out: number[] = [];
  for (const c of s) {
    const v = ABC.indexOf(c);
    if (v < 0) return;
    acc = (acc << 5) | v;
    bits += 5;
    if (bits >= 8) out.push((acc >> (bits -= 8)) & 255);
    acc &= (1 << bits) - 1;
  }
  const secret = new Uint8Array(out.slice(0, 32));
  const sum = sha256(secret);
  return out[32] === sum[0] && out[33] === sum[1] ? secret : undefined;
}
