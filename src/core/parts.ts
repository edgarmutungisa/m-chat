import { b64, concat, random, type Bytes } from '../lib/bytes';
import { db } from '../lib/db';

/** One post to the server carries at most this much, so a long history travels in parts. */
export const PART = 180_000;
/** Beyond this, wait for a direct connection rather than using up the free server. */
export const MAX_PARTS = 12;

export interface Part {
  id: string;
  i: number;
  n: number;
}

export function split(u: Uint8Array): { part?: Part; data: Uint8Array }[] {
  if (u.length <= PART) return [{ data: u }];
  const n = Math.ceil(u.length / PART);
  const id = b64(random(6));
  return Array.from({ length: n }, (_, i) => ({ part: { id, i, n }, data: u.subarray(i * PART, (i + 1) * PART) }));
}

/**
 * Keeps one part and returns the whole once every part has arrived. Parts are saved
 * to disk because the server forgets each one as soon as it is confirmed.
 */
export async function collect(from: string, doc: string, part: unknown, data: Uint8Array): Promise<Bytes | undefined> {
  const { id, i, n } = (part ?? {}) as Part;
  if (typeof id !== 'string' || !Number.isInteger(i) || !Number.isInteger(n) || n < 1 || n > MAX_PARTS || i < 0 || i >= n) return;
  const prefix = `part|${from}|${doc}|`;
  await db.kv.put({ k: prefix + i, v: { id, data: data.slice() } });
  const rows = await db.kv.bulkGet(Array.from({ length: n }, (_, x) => prefix + x));
  const got = rows.map((r) => r?.v as { id: string; data: Uint8Array } | undefined);
  if (!got.every((g) => g?.id === id)) return;
  await db.kv.where('k').startsWith(prefix).delete();
  return concat(...got.map((g) => g!.data));
}
