import type { RealtimeChannel, RealtimeClient } from '@supabase/realtime-js';
import { b64, unb64 } from '../../lib/bytes';
import { addressOf, digest } from '../../lib/crypto';
import { utf8 } from '../../lib/bytes';
import type { Link } from '../session';

/**
 * Optional Supabase Realtime relay, for networks that block direct WebRTC.
 * Each pair of people shares one channel, named by a hash of both addresses.
 * Presence shows when the other side is there; Broadcast carries encrypted frames.
 */
export class CloudTransport {
  up = false;
  private client?: RealtimeClient;
  private pairs = new Map<string, { ch: RealtimeChannel; link?: Link; greeted?: boolean }>();
  private stopped = false;
  private me: string;

  constructor(
    private url: string,
    private key: string,
    myId: string,
    private onLink: (l: Link, peerId?: string) => void,
    private onState: () => void,
  ) {
    this.me = addressOf(myId);
  }

  async start() {
    const { RealtimeClient } = await import('@supabase/realtime-js');
    if (this.stopped) return;
    const base = this.url.replace(/\/+$/, '').replace(/^http/, 'ws');
    this.client = new RealtimeClient(`${base}/realtime/v1`, { params: { apikey: this.key } });
    // My inbox: someone who opened my invite but whom I do not know yet knocks here.
    this.client
      .channel(`mc:in:${this.me}`)
      .on('broadcast', { event: 'knock' }, ({ payload }) => {
        if (/^[0-9a-f]{40}$/.test(payload?.addr)) this.join(payload.addr);
      })
      .subscribe((s) => {
        this.up = s === 'SUBSCRIBED';
        this.onState();
      });
  }

  stop() {
    this.stopped = true;
    this.up = false;
    this.pairs.forEach((p) => p.link?.onClose?.());
    this.pairs.clear();
    void this.client?.disconnect();
  }

  dial(peerId: string) {
    const addr = addressOf(peerId);
    if (!this.up || this.pairs.has(addr)) return;
    this.join(addr, peerId);
    const inbox = this.client!.channel(`mc:in:${addr}`);
    inbox.subscribe((s) => {
      if (s !== 'SUBSCRIBED') return;
      void inbox
        .send({ type: 'broadcast', event: 'knock', payload: { addr: this.me } })
        .finally(() => void this.client?.removeChannel(inbox));
    });
  }

  private join(addr: string, peerId?: string) {
    if (!this.client || addr === this.me || this.pairs.has(addr)) return;
    const name = `mc:p:${digest(utf8([this.me, addr].sort().join('|'))).slice(0, 40)}`;
    const ch = this.client.channel(name, { config: { presence: { key: this.me }, broadcast: { self: false } } });
    const pair: { ch: RealtimeChannel; link?: Link; greeted?: boolean } = { ch };
    this.pairs.set(addr, pair);

    const connect = () => {
      if (pair.link) return pair.link;
      const link: Link = {
        kind: 'cloud',
        reliable: false,
        gapMs: 60,
        send: (d) => void ch.send({ type: 'broadcast', event: 'f', payload: { from: this.me, d: b64(d) } }),
        buffered: () => 0,
        close: () => {
          if (pair.link === link) pair.link = undefined;
        },
      };
      pair.link = link;
      this.onLink(link, peerId);
      return link;
    };
    ch.on('broadcast', { event: 'f' }, ({ payload }) => {
      if (payload?.from !== addr || typeof payload.d !== 'string') return;
      const data = unb64(payload.d);
      if (data[0] === 72) {
        // A second hello means the other side restarted, so start over with it.
        if (pair.greeted) {
          const stale = pair.link;
          pair.link = undefined;
          stale?.onClose?.();
        }
        connect();
        pair.greeted = true;
      }
      connect().onData?.(data);
    })
      .on('presence', { event: 'join' }, ({ key }) => {
        if (key === addr) connect();
      })
      .on('presence', { event: 'leave' }, ({ key }) => {
        if (key !== addr) return;
        const l = pair.link;
        pair.link = undefined;
        pair.greeted = false;
        l?.onClose?.();
      })
      .subscribe((s) => {
        if (s === 'SUBSCRIBED') void ch.track({ on: 1 });
      });
  }
}
