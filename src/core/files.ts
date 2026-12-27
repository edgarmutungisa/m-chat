import { db } from '../lib/db';
import type { Attachment, MessageRow } from '../lib/types';

/** One photo, voice note or file saved on this device. */
export interface SavedFile {
  hash: string;
  name: string;
  kind: Attachment['kind'];
  size: number;
  at: number;
  /** The conversation it belongs to, if it is in a message. */
  doc?: string;
  /** I sent it, and someone may still need to fetch it from me. */
  needed: boolean;
}

/** Remembers that someone fetched a file from me, so I know who still needs it. */
export async function noteGiven(hash: string, to: string) {
  await db.transaction('rw', db.kv, async () => {
    const k = `given|${hash}`;
    const old = ((await db.kv.get(k))?.v as string[] | undefined) ?? [];
    if (!old.includes(to)) await db.kv.put({ k, v: [...old, to] });
  });
}

/** Files in a message of mine that someone may still have to fetch from me. */
export async function stillNeeded(m: Pick<MessageRow, 'mine' | 'rcpt' | 'att'>): Promise<string[]> {
  if (!m.mine) return [];
  const hashes = m.att.map((a) => a.hash);
  const given = await db.kv.bulkGet(hashes.map((h) => `given|${h}`));
  return hashes.filter((_, i) => m.rcpt.some((id) => !((given[i]?.v as string[] | undefined) ?? []).includes(id)));
}

const inDrafts = async () => new Set((await db.drafts.toArray()).flatMap((d) => d.att.map((a) => a.hash)));

/** Everything that can be deleted. Files in an unsent draft are left out. */
export async function savedFiles(): Promise<{ files: SavedFile[]; total: number }> {
  const drafts = await inDrafts();
  const sizes = new Map<string, number>();
  await db.blobs.each((b) => void sizes.set(b.hash, b.blob.size));
  const files = new Map<string, SavedFile>();
  for (const m of await db.messages.where('hashes').anyOf([...sizes.keys()]).distinct().toArray()) {
    const wanted = await stillNeeded(m);
    for (const a of m.att) {
      const size = sizes.get(a.hash);
      if (size === undefined || drafts.has(a.hash)) continue;
      const needed = wanted.includes(a.hash);
      const old = files.get(a.hash);
      files.set(a.hash, {
        hash: a.hash, name: a.name, kind: a.kind, size,
        at: Math.max(m.at, old?.at ?? 0), doc: m.doc, needed: needed || !!old?.needed,
      });
    }
  }
  for (const [hash, size] of sizes) {
    if (!files.has(hash) && !drafts.has(hash)) files.set(hash, { hash, name: 'Never sent', kind: 'file', size, at: 0, needed: false });
  }
  return { files: [...files.values()], total: [...sizes.values()].reduce((a, b) => a + b, 0) };
}

/** Deletes files from this device only. The messages they belong to stay. */
export async function deleteFiles(hashes: string[]) {
  await db.transaction('rw', db.blobs, db.wants, db.drafts, db.kv, async () => {
    const drafts = await inDrafts();
    const go = hashes.filter((h) => !drafts.has(h));
    await db.blobs.bulkDelete(go);
    await db.wants.bulkDelete(go); // or an open order would fetch them straight back
    await db.kv.bulkDelete(go.map((h) => `given|${h}`));
  });
}

/** Puts a deleted file back on order. Resolves to false if no message mentions it. */
export async function orderAgain(hash: string): Promise<boolean> {
  const m = await db.messages.where('hashes').equals(hash).first();
  const a = m?.att.find((x) => x.hash === hash);
  if (!m || !a) return false;
  await db.wants.put({ hash, doc: m.doc, mime: a.mime });
  return true;
}
