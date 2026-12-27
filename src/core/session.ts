import { b64, concat, fromUtf8, random, unb64, utf8, type Bytes } from '../lib/bytes';
import { newEphemeral, seal, sessionKeys, unseal, type Identity } from '../lib/crypto';

export type LinkKind = 'online' | 'hotspot' | 'lan' | 'cloud';

/** One raw path to one other device. Transports create these; sessions secure them. */
export interface Link {
  kind: LinkKind;
  /** False if frames can be lost, in which case documents are re-synced on a timer. */
  reliable: boolean;
  /** Minimum pause between frames, for rate-limited relays. */
  gapMs?: number;
  send(data: Bytes): void;
  buffered(): number;
  close(): void;
  onData?: (data: Uint8Array) => void;
  onClose?: () => void;
}

export interface Header {
  t: string;
  [k: string]: unknown;
}

const CHUNK = 48 * 1024;
const MAX_CHUNKS = Math.ceil((40 * 1024 * 1024) / CHUNK);
const MAX_PARTIAL = 16;
const HIGH_WATER = 1024 * 1024;

interface Job {
  id: number;
  data: Bytes;
  at: number;
  total: number;
  done: () => void;
}

export class Session {
  peerId = '';
  /** Which of the peer's devices this is. Known once their profile arrives. */
  slot = 0;
  ready = false;
  closed = false;
  lastRecv = Date.now();
  bulkAt = 0;
  onReady?: () => void;
  onMessage?: (h: Header, body: Uint8Array) => void;
  onClosed?: () => void;

  private eph = newEphemeral();
  private hello: Bytes;
  private keys?: { tx: Bytes; rx: Bytes };
  private counter = 0;
  private nextId = 0;
  private urgent: Job[] = [];
  private bulk: Job[] = [];
  private pumping = false;
  private partial = new Map<number, { parts: (Uint8Array | undefined)[]; left: number }>();

  constructor(
    readonly link: Link,
    private me: Identity,
    private expectId: string | undefined,
    private profile: () => object,
  ) {
    this.hello = concat(new Uint8Array([72]), unb64(me.id), this.eph.pub, random(16));
    link.onData = (d) => {
      try {
        this.receive(d);
      } catch (e) {
        console.warn('m-chat: dropped a frame', e);
      }
    };
    link.onClose = () => this.finish();
    link.send(this.hello);
  }

  /** Resolves once the whole message has been handed to the link. */
  send(h: Header, body: Uint8Array = new Uint8Array(0), bulk = false): Promise<void> {
    if (this.closed || !this.keys) return Promise.reject(new Error('not connected'));
    const head = utf8(JSON.stringify(h));
    const size = new Uint8Array(4);
    new DataView(size.buffer).setUint32(0, head.length);
    const data = concat(size, head, body);
    return new Promise((done) => {
      (bulk ? this.bulk : this.urgent).push({
        id: this.nextId++,
        data,
        at: 0,
        total: Math.ceil(data.length / CHUNK),
        done,
      });
      void this.pump();
    });
  }

  close() {
    this.link.close();
    this.finish();
  }

  private finish() {
    if (this.closed) return;
    this.closed = true;
    this.ready = false;
    this.partial.clear();
    this.onClosed?.();
  }

  private async pump() {
    if (this.pumping) return;
    this.pumping = true;
    try {
      while (!this.closed && this.keys) {
        // Text goes first; attachments give way one chunk at a time.
        const queue = this.urgent.length ? this.urgent : this.bulk;
        const job = queue[0];
        if (!job) break;
        if (this.link.buffered() > HIGH_WATER) {
          await sleep(15);
          continue;
        }
        const head = new Uint8Array(12);
        const v = new DataView(head.buffer);
        v.setUint32(0, job.id);
        v.setUint32(4, job.at);
        v.setUint32(8, job.total);
        const n = this.counter++;
        const box = seal(this.keys.tx, n, concat(head, job.data.subarray(job.at * CHUNK, (job.at + 1) * CHUNK)));
        const prefix = new Uint8Array(5);
        prefix[0] = 68;
        new DataView(prefix.buffer).setUint32(1, n);
        this.link.send(concat(prefix, box));
        if (++job.at >= job.total) {
          queue.shift();
          job.done();
        }
        if (this.link.gapMs) await sleep(this.link.gapMs);
        else if (queue === this.bulk && job.at % 4 === 0) await breathe();
      }
    } catch (e) {
      console.warn('m-chat: link failed', e);
      this.close();
    } finally {
      this.pumping = false;
    }
  }

  private receive(d: Uint8Array) {
    if (d[0] === 72 && d.length === 81) return this.onHello(d);
    if (d[0] !== 68 || !this.keys) return;
    const n = new DataView(d.buffer, d.byteOffset).getUint32(1);
    const plain = unseal(this.keys.rx, n, d.subarray(5));
    this.lastRecv = Date.now();
    if (!this.ready) {
      // Decrypting anything at all proves the peer owns the identity it claimed.
      this.ready = true;
      this.onReady?.();
    }
    const v = new DataView(plain.buffer, plain.byteOffset);
    this.assemble(v.getUint32(0), v.getUint32(4), v.getUint32(8), plain.subarray(12));
  }

  private onHello(d: Uint8Array) {
    if (this.keys) return;
    const id = b64(d.subarray(1, 33));
    if (this.expectId && id !== this.expectId) return this.close();
    this.peerId = id;
    this.keys = sessionKeys(this.me, this.eph.secret, id, this.hello, d);
    void this.send({ t: 'profile', ...this.profile() });
  }

  private assemble(id: number, i: number, total: number, part: Uint8Array) {
    if (!total || total > MAX_CHUNKS || i >= total) return;
    if (total > 1) this.bulkAt = Date.now();
    let p = this.partial.get(id);
    if (!p) {
      if (this.partial.size >= MAX_PARTIAL) this.partial.delete(this.partial.keys().next().value!);
      p = { parts: new Array(total), left: total };
      this.partial.set(id, p);
    }
    if (p.parts.length !== total || p.parts[i]) return;
    p.parts[i] = part;
    if (--p.left) return;
    this.partial.delete(id);
    const data = concat(...(p.parts as Uint8Array[]));
    const n = new DataView(data.buffer).getUint32(0);
    this.onMessage?.(JSON.parse(fromUtf8(data.subarray(4, 4 + n))), data.subarray(4 + n));
  }
}

/** Lets the screen and newer messages in. Unlike a timer, it is not slowed in background tabs. */
const breathe = () =>
  new Promise<void>((done) => {
    const { port1, port2 } = new MessageChannel();
    port1.onmessage = () => {
      port1.close();
      done();
    };
    port2.postMessage(0);
  });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
