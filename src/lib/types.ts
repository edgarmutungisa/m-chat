export interface Person {
  id: string; // base64url Ed25519 public key
  name: string;
  handle: string;
  team: string;
}

export interface Contact extends Person {
  addedAt: number;
  lastSeen: number;
  blocked: 0 | 1;
  /** Device numbers of this person. 0 is the first device. */
  slots?: number[];
  /** Which handle was checked with the server, and whether it really is theirs. */
  checked?: string;
  genuine?: boolean;
}

export interface Attachment {
  hash: string;
  name: string;
  mime: string;
  size: number;
  kind: 'image' | 'voice' | 'file';
  dur?: number;
}

/** 'self' is the private document that keeps one person's own devices alike. */
export type ConvKind = 'dm' | 'grp' | 'mail' | 'self';

/** The signed, immutable part of a chat message or a mail. */
export interface Body {
  id: string;
  doc: string;
  by: string;
  ts: number;
  kind: 'chat' | 'mail';
  text: string;
  att: Attachment[];
  reply?: string;
  html?: string;
  subj?: string;
  to?: string[];
  cc?: string[];
  tid?: string;
  /** Passed on from another chat. */
  fwd?: true;
  /** The author withdrew this message; only this note is left. */
  del?: true;
}

/** 0 queued on this device, 1 sent, 2 delivered to everyone, 3 read by everyone. */
export type Status = 0 | 1 | 2 | 3;

export interface MessageRow extends Body {
  at: number;
  mine: 0 | 1;
  unread: 0 | 1;
  status: Status;
  rcpt: string[];
  seen: Record<string, number>;
  reactions: Record<string, string>;
  hashes: string[];
  /** Deleted for everyone by its author, or only hidden on my own devices. */
  gone?: 'all' | 'me';
}

export interface Conv {
  id: string;
  kind: ConvKind;
  title: string;
  people: Person[];
  memberIds: string[];
  lastAt: number;
  lastText: string;
  lastBy: string;
}

export interface OutboxRow {
  key: string; // `${msg}|${to}`
  msg: string;
  to: string;
  doc: string;
  ts: number;
}

/** Changes in one document that one person may not have received yet. */
export interface PostRow {
  key: string; // `${doc}|${to}`
  doc: string;
  to: string;
  dirty: 0 | 1;
  rev: number;
  sv?: Uint8Array;
}

export interface Draft {
  id: string;
  to: string[];
  cc: string[];
  subj: string;
  html: string;
  att: Attachment[];
  tid?: string;
  reply?: string;
  updatedAt: number;
}

export interface MailState {
  tid: string;
  archived: 0 | 1;
  labels: string[];
}

export interface Settings {
  relayUrl: string;
  supabaseUrl: string;
  supabaseKey: string;
  notify: boolean;
}
