import { Peer, type DataConnection } from 'peerjs';
import { addressOf } from '../../lib/crypto';
import type { Link } from '../session';

const PROBE = 'https://0.peerjs.com/peerjs/id';

/** Global reach. PeerJS introduces two devices; data then flows directly between them. */
export class OnlineTransport {
  up = false;
  private peer?: Peer;
  private dialing = new Map<string, DataConnection>();
  private timer?: ReturnType<typeof setTimeout>;
  private probe?: ReturnType<typeof setInterval>;
  private misses = 0;
  private stopped = false;

  constructor(
    private myId: string,
    private onLink: (l: Link, peerId?: string) => void,
    private onState: () => void,
  ) {}

  start() {
    window.addEventListener('online', this.kick);
    window.addEventListener('offline', this.lost);
    this.probe = setInterval(() => void this.check(), 20_000);
    this.connect();
  }

  stop() {
    this.stopped = true;
    window.removeEventListener('online', this.kick);
    window.removeEventListener('offline', this.lost);
    clearInterval(this.probe);
    clearTimeout(this.timer);
    this.peer?.destroy();
    this.set(false);
  }

  /** Retries now instead of waiting for the next attempt. */
  kick = () => {
    if (!this.up) this.connect();
  };

  private lost = () => this.set(false);

  private set(up: boolean) {
    if (this.up === up) return;
    this.up = up;
    this.onState();
  }

  /** navigator.onLine is true on a hotspot without data, so ask the relay itself. */
  private async check() {
    if (document.hidden) return;
    try {
      await fetch(PROBE, { cache: 'no-store', signal: AbortSignal.timeout(8000), referrerPolicy: 'no-referrer' });
      this.misses = 0;
      if (!this.up) this.connect();
    } catch {
      if (++this.misses >= 2) this.set(false);
    }
  }

  private connect() {
    if (this.stopped) return;
    clearTimeout(this.timer);
    const old = this.peer;
    if (old && !old.destroyed) {
      if (old.open && !old.disconnected) return this.set(true);
      // Reconnecting keeps existing peer links alive, which matters on a hotspot.
      if (old.disconnected && old.id) {
        try {
          old.reconnect();
          return this.retry();
        } catch {
          /* fall through to a new peer */
        }
      } else return this.retry();
    }
    const p = new Peer('mc-' + addressOf(this.myId), { debug: 0 });
    this.peer = p;
    p.on('open', () => this.set(true));
    p.on('connection', (c) => this.wire(c));
    p.on('disconnected', () => {
      this.set(false);
      this.retry();
    });
    p.on('close', () => this.set(false));
    p.on('error', (e) => {
      if (e.type === 'peer-unavailable') {
        const addr = e.message.match(/mc-[0-9a-f]{40}/)?.[0];
        if (addr) this.drop(addr);
        return;
      }
      if (e.type === 'unavailable-id' || e.type === 'invalid-id') p.destroy();
      this.retry();
    });
  }

  private retry() {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.connect(), 6000 + Math.random() * 3000);
  }

  private drop(addr: string) {
    const c = this.dialing.get(addr);
    this.dialing.delete(addr);
    c?.close();
  }

  dial(peerId: string) {
    const addr = 'mc-' + addressOf(peerId);
    if (!this.up || !this.peer || this.dialing.has(addr)) return;
    const c = this.peer.connect(addr, { reliable: true, serialization: 'raw' });
    if (!c) return;
    this.dialing.set(addr, c);
    const timer = setTimeout(() => this.drop(addr), 20_000);
    c.on('open', () => {
      clearTimeout(timer);
      this.dialing.delete(addr);
    });
    this.wire(c, peerId);
  }

  private wire(c: DataConnection, peerId?: string) {
    c.on('open', () => {
      const link: Link = {
        kind: 'online',
        reliable: true,
        send: (d) => void c.send(d),
        buffered: () => (c.dataChannel?.bufferedAmount ?? 0),
        close: () => c.close(),
      };
      c.on('data', (d) => link.onData?.(new Uint8Array(d as ArrayBuffer)));
      c.on('close', () => link.onClose?.());
      c.on('error', () => link.onClose?.());
      c.on('iceStateChanged', (s) => {
        if (s === 'failed' || s === 'closed') link.onClose?.();
      });
      this.onLink(link, peerId);
    });
  }
}
