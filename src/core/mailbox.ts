import { b64, fromUtf8, random, unb64, utf8, type Bytes } from '../lib/bytes';
import { addressOf, digest, openSealed, sealTo, sign, x25519Pair, xPublic, xSecret, type Identity } from '../lib/crypto';
import type { Person } from '../lib/types';

export const SERVER = (import.meta.env.VITE_SERVER_URL ?? '').replace(/\/+$/, '');
const WS = SERVER.replace(/^http/, 'ws');

export type Claim = 'ok' | 'taken' | 'full' | 'bad' | 'busy' | 'offline';
type Reply = 'ok' | 'none' | 'full' | 'bad' | 'busy' | 'closed' | 'offline' | { [k: string]: unknown };

export interface MailboxEvents {
  onState(): void;
  onReady(info: { slot: number; slots: number[]; handle: string | null }): void;
  /** The account has no box yet, so it needs to claim a handle first. */
  onNew(): void;
  /** Resolves to false if the item could not be dealt with yet. */
  onItem(from: string, data: Bytes): Promise<boolean>;
  onDevices(slots: number[]): void;
  onGone(): void;
  /** The account already has as many devices as it can. */
  onFull?(): void;
}

/** Connection to this account's box on the server. It carries sealed post only. */
export class Mailbox {
  up = false;
  private ws?: WebSocket;
  private timer?: ReturnType<typeof setTimeout>;
  private ping?: ReturnType<typeof setInterval>;
  private pongAt = 0;
  private wait = 3000;
  private stopped = false;
  private waiting = new Map<string, (v: Reply) => void>();
  private chain: Promise<unknown> = Promise.resolve();

  constructor(private me: Identity, private slot: number, private on: MailboxEvents) {}

  start() {
    if (this.stopped || !SERVER || (this.ws && this.ws.readyState < 2)) return;
    clearTimeout(this.timer);
    const addr = addressOf(this.me.id);
    const ws = new WebSocket(`${WS}/box/${addr}`);
    this.ws = ws;
    ws.onmessage = (e) => {
      if (e.data === 'pong') return void (this.pongAt = Date.now());
      const m = JSON.parse(e.data as string);
      switch (m.t) {
        case 'nonce':
          return ws.send(JSON.stringify({
            t: 'auth', id: this.me.id, slot: this.slot, sig: sign(this.me, `m-chat box|${addr}|${m.nonce}`),
          }));
        case 'new':
          return this.on.onNew();
        case 'ok':
          this.slot = m.slot;
          this.wait = 3000;
          this.set(true);
          return this.on.onReady(m);
        case 'post':
          return this.receive(m.items);
        case 'devices':
          return this.on.onDevices(m.slots);
        case 'toomany':
          this.stop();
          return this.on.onFull?.();
        case 'gone':
          this.stop();
          return this.on.onGone();
        case 're':
          this.waiting.get(m.r)?.(m.v);
          this.waiting.delete(m.r);
      }
    };
    ws.onclose = () => {
      if (this.ws !== ws) return;
      clearInterval(this.ping);
      this.set(false);
      this.waiting.forEach((f) => f('offline'));
      this.waiting.clear();
      if (this.stopped) return;
      this.timer = setTimeout(() => this.start(), this.wait);
      this.wait = Math.min(this.wait * 2, 300_000);
    };
    this.pongAt = Date.now();
    clearInterval(this.ping);
    this.ping = setInterval(() => {
      if (Date.now() - this.pongAt > 70_000) return ws.close();
      if (ws.readyState === 1) ws.send('ping');
    }, 25_000);
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    clearInterval(this.ping);
    this.ws?.close();
    this.set(false);
  }

  /** Connects again now, for example when the app returns to the screen. */
  kick() {
    if (this.up) return;
    this.wait = 3000;
    this.start();
  }

  private set(up: boolean) {
    if (this.up === up) return;
    this.up = up;
    this.on.onState();
  }

  private receive(items: [number, string][]) {
    this.chain = this.chain.then(async () => {
      const done: number[] = [];
      for (const [n, d] of items) {
        try {
          const { from, data } = openSealed(xSecret(this.me), unb64(d));
          if (!(await this.on.onItem(from, data))) continue;
        } catch (e) {
          console.warn('m-chat: dropped an unreadable item', e);
        }
        done.push(n);
      }
      // Only now is it safe for the server to forget them.
      if (this.ws?.readyState === 1) this.ws.send(JSON.stringify({ t: 'ack', n: done }));
    });
  }

  ask(m: Record<string, unknown>): Promise<Reply> {
    if (this.ws?.readyState !== 1) return Promise.resolve('offline');
    const r = b64(random(6));
    return new Promise((done) => {
      const timer = setTimeout(() => {
        this.waiting.delete(r);
        done('offline');
      }, 15_000);
      this.waiting.set(r, (v) => {
        clearTimeout(timer);
        done(v);
      });
      this.ws!.send(JSON.stringify({ ...m, r }));
    });
  }

  post = (to: string, data: Uint8Array, skip: number[]) =>
    this.ask({ t: 'post', to: addressOf(to), d: b64(sealTo(this.me, xPublic(to), data)), skip });
  claim = (handle: string) => this.ask({ t: 'claim', handle }) as Promise<Claim>;
  who = async (handle: string): Promise<string | null | undefined> => {
    const v = await this.ask({ t: 'who', handle: handle.toLowerCase() });
    return typeof v === 'object' ? (v.id as string | null) : undefined;
  };
  saveSnapshot = (data: Uint8Array) => this.ask({ t: 'snap', d: b64(sealTo(this.me, xPublic(this.me.id), data)) });
  async snapshot(): Promise<Bytes | undefined> {
    const v = await this.ask({ t: 'getsnap' });
    if (typeof v !== 'object' || typeof v.d !== 'string') return;
    const s = openSealed(xSecret(this.me), unb64(v.d));
    return s.from === this.me.id ? s.data : undefined;
  }
  removeDevice = (slot: number) => this.ask({ t: 'remove', slot });

  /** Hands this account to a new device whose code was just scanned. */
  async link(code: string, profile: Person): Promise<Reply> {
    const pub = readLinkCode(code);
    if (!pub) return 'bad';
    const v = await this.ask({ t: 'newslot' });
    if (typeof v !== 'object') return v;
    const slot = Number(v.slot);
    if (slot < 0) return 'full';
    const data = utf8(JSON.stringify({ secret: b64(this.me.secret), slot, profile }));
    const sent = await this.ask({ t: 'link', to: digest(pub).slice(0, 40), d: b64(sealTo(this.me, pub, data)) });
    if (sent !== 'ok') await this.removeDevice(slot);
    return sent;
  }
}

/** Looks a handle up without an account. undefined means the server could not be reached. */
export async function lookupHandle(handle: string): Promise<string | null | undefined> {
  if (!SERVER) return;
  try {
    const r = await fetch(`${SERVER}/handle/${encodeURIComponent(handle.toLowerCase())}`, { signal: AbortSignal.timeout(8000) });
    return r.ok ? ((await r.json()) as { id: string | null }).id : undefined;
  } catch {
    return;
  }
}

/* ---------- joining from a new device ---------- */

const LINK = 'MCL1.';
export const isLinkCode = (s: string) => s.trim().startsWith(LINK);
function readLinkCode(s: string): Bytes | undefined {
  try {
    const b = unb64(s.trim().slice(LINK.length));
    return isLinkCode(s) && b.length === 32 ? b : undefined;
  } catch {
    return;
  }
}

export interface Joined {
  secret: string;
  slot: number;
  profile: Person;
}

/** Shows a code and waits for a signed-in device to scan it. */
export function waitForLink(onJoined: (j: Joined) => void): { code: string; cancel: () => void } {
  const pair = x25519Pair();
  let ws: WebSocket;
  let over = false;
  let timer: ReturnType<typeof setTimeout>;
  // Idle connections get dropped, and the code on screen has to keep working.
  const listen = () => {
    ws = new WebSocket(`${WS}/link/${digest(pair.pub).slice(0, 40)}`);
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data as string);
      if (m.t !== 'linked') return;
      over = true;
      onJoined(JSON.parse(fromUtf8(openSealed(pair.secret, unb64(m.d)).data)) as Joined);
    };
    ws.onclose = () => {
      if (!over) timer = setTimeout(listen, 3000);
    };
  };
  listen();
  return {
    code: LINK + b64(pair.pub),
    cancel: () => {
      over = true;
      clearTimeout(timer);
      ws.close();
    },
  };
}

/** Signs in with the account key alone and returns what a new device needs. */
export function joinWithKey(me: Identity): Promise<{ slot: number; handle: string; snapshot?: Bytes }> {
  return new Promise((done, fail) => {
    const timer = setTimeout(() => (box.stop(), fail(new Error('offline'))), 15_000);
    const end = () => clearTimeout(timer);
    const box: Mailbox = new Mailbox(me, -1, {
      onState: () => {},
      onItem: async () => false,
      onDevices: () => {},
      onGone: () => {},
      onFull: () => (end(), fail(new Error('full'))),
      onNew: () => (end(), box.stop(), fail(new Error('unknown'))),
      onReady: async (i) => {
        const snapshot = await box.snapshot().catch(() => undefined);
        end();
        box.stop();
        done({ slot: i.slot, handle: i.handle ?? '', snapshot });
      },
    });
    box.start();
  });
}
