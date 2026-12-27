import { concat, hex, unhex } from '../../lib/bytes';
import { addressOf } from '../../lib/crypto';
import type { Link } from '../session';

/**
 * Client for server/local-relay.js. Text frames announce who is in the room; binary
 * frames are [20-byte address][encrypted payload], where the address is the
 * recipient on the way out and the sender on the way in.
 */
export class LanTransport {
  up = false;
  private ws?: WebSocket;
  private links = new Map<string, Link>();
  private timer?: ReturnType<typeof setTimeout>;
  private stopped = false;

  constructor(
    private url: string,
    private myId: string,
    private onLink: (l: Link) => void,
    private onState: () => void,
  ) {}

  start() {
    if (this.stopped) return;
    try {
      const ws = new WebSocket(this.url);
      this.ws = ws;
      ws.binaryType = 'arraybuffer';
      ws.onopen = () => {
        ws.send(JSON.stringify({ t: 'join', addr: addressOf(this.myId) }));
        this.up = true;
        this.onState();
      };
      ws.onmessage = (e) => this.receive(e.data);
      ws.onclose = () => {
        this.up = false;
        this.links.forEach((l) => l.onClose?.());
        this.links.clear();
        this.onState();
        if (!this.stopped) this.timer = setTimeout(() => this.start(), 5000);
      };
    } catch (e) {
      console.warn('m-chat: local relay address rejected', e);
    }
  }

  stop() {
    this.stopped = true;
    clearTimeout(this.timer);
    this.ws?.close();
  }

  private receive(data: string | ArrayBuffer) {
    if (typeof data === 'string') {
      const m = JSON.parse(data) as { t: string; addrs?: string[]; addr?: string };
      if (m.t === 'peers') m.addrs?.forEach((a) => this.link(a));
      if (m.t === 'joined' && m.addr) {
        // A fresh join always means a fresh handshake.
        this.drop(m.addr);
        this.link(m.addr);
      }
      if (m.t === 'left' && m.addr) this.drop(m.addr);
      return;
    }
    const b = new Uint8Array(data);
    const addr = hex(b.subarray(0, 20));
    this.link(addr).onData?.(b.subarray(20));
  }

  private drop(addr: string) {
    const l = this.links.get(addr);
    this.links.delete(addr);
    l?.onClose?.();
  }

  private link(addr: string): Link {
    const old = this.links.get(addr);
    if (old) return old;
    const to = unhex(addr);
    const link: Link = {
      kind: 'lan',
      reliable: true,
      send: (d) => this.ws?.readyState === 1 && this.ws.send(concat(to, d)),
      buffered: () => this.ws?.bufferedAmount ?? 0,
      close: () => this.links.get(addr) === link && this.links.delete(addr),
    };
    this.links.set(addr, link);
    this.onLink(link);
    return link;
  }
}
