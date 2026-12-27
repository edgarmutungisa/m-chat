import Dexie, { type Table } from 'dexie';
import type { Contact, Conv, Draft, MailState, MessageRow, OutboxRow, PostRow } from './types';

export class MChatDB extends Dexie {
  kv!: Table<{ k: string; v: unknown }, string>;
  contacts!: Table<Contact, string>;
  convs!: Table<Conv, string>;
  /** Yjs updates, append-only and compacted. This is the source of truth. */
  updates!: Table<{ n?: number; doc: string; u: Uint8Array }, number>;
  /** Everything below is a queryable projection of the Yjs documents. */
  messages!: Table<MessageRow, string>;
  outbox!: Table<OutboxRow, string>;
  posts!: Table<PostRow, string>;
  blobs!: Table<{ hash: string; blob: Blob }, string>;
  wants!: Table<{ hash: string; doc: string; mime: string }, string>;
  drafts!: Table<Draft, string>;
  mail!: Table<MailState, string>;

  constructor(name = 'm-chat') {
    super(name);
    this.version(1).stores({
      kv: 'k',
      contacts: 'id',
      convs: 'id, kind, lastAt, *memberIds',
      updates: '++n, doc',
      messages: 'id, doc, tid, kind, [doc+at], [doc+unread], [kind+unread], [mine+status], *hashes',
      outbox: 'key, msg, to, doc',
      blobs: 'hash',
      wants: 'hash, doc',
      drafts: 'id, updatedAt',
      mail: 'tid',
    });
    this.version(2).stores({ posts: 'key, dirty, doc, to' });
  }
}

export const db = new MChatDB();

export async function getKv<T>(k: string, fallback: T): Promise<T> {
  return ((await db.kv.get(k))?.v as T) ?? fallback;
}
export const setKv = (k: string, v: unknown) => db.kv.put({ k, v });
