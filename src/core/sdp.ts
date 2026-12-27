import { b64, concat, fromUtf8, hex, unb64, unhex, utf8, type Bytes } from '../lib/bytes';

/*
 * A browser's data-channel SDP is mostly boilerplate. Only the ICE credentials,
 * the DTLS fingerprint and the candidate addresses are unique, so those are packed
 * into about 150 bytes, which makes a QR code that phones can read easily.
 */
export interface Pairing {
  type: 'offer' | 'answer';
  tag: string; // links an answer to the offer it belongs to
  id: string;
  sdp: string;
}

const PREFIX = 'MC1.';
const LIMIT = { 1: 5, 2: 2, 3: 2 } as Record<number, number>;

export function encodePairing(p: Pairing): string {
  const pick = (re: RegExp) => {
    const m = p.sdp.match(re);
    if (!m) throw new Error('Unsupported SDP');
    return m[1].trim();
  };
  const ufrag = utf8(pick(/a=ice-ufrag:(.+)/));
  const pwd = utf8(pick(/a=ice-pwd:(.+)/));
  const fp = unhex(pick(/a=fingerprint:sha-256 (.+)/i).replace(/:/g, ''));
  const used: Record<number, number> = { 1: 0, 2: 0, 3: 0 };
  const cands: Bytes[] = [];
  const seen = new Set<string>();
  for (const m of p.sdp.matchAll(/a=candidate:\S+ 1 udp \d+ (\S+) (\d+) typ host/gi)) {
    const c = packAddress(m[1]);
    const key = m[1] + m[2];
    if (!c || seen.has(key) || used[c[0]]++ >= LIMIT[c[0]]) continue;
    seen.add(key);
    const port = +m[2];
    cands.push(concat(c, new Uint8Array([port >> 8, port & 255])));
  }
  if (!cands.length) throw new Error('NO_NETWORK');
  return (
    PREFIX +
    b64(
      concat(
        new Uint8Array([p.type === 'offer' ? 1 : 2]), unhex(p.tag), unb64(p.id), fp,
        new Uint8Array([ufrag.length]), ufrag, new Uint8Array([pwd.length]), pwd, ...cands,
      ),
    )
  );
}

export function decodePairing(code: string): Pairing {
  const text = code.replace(/\s+/g, '');
  if (!text.startsWith(PREFIX)) throw new Error('This is not an M Chat pairing code.');
  const b = unb64(text.slice(PREFIX.length));
  let at = 0;
  const take = (n: number) => {
    if (at + n > b.length) throw new Error('This pairing code is incomplete.');
    return b.subarray(at, (at += n));
  };
  const type = take(1)[0] === 1 ? 'offer' : 'answer';
  const tag = hex(take(4));
  const id = b64(take(32));
  const fp = hex(take(32)).toUpperCase().match(/../g)!.join(':');
  const ufrag = fromUtf8(take(take(1)[0]));
  const pwd = fromUtf8(take(take(1)[0]));
  if (!/^[\w+/-]+$/.test(ufrag) || !/^[\w+/-]+$/.test(pwd)) throw new Error('This pairing code is damaged.');
  const lines: string[] = [];
  while (at < b.length) {
    const addr = unpackAddress(take(1)[0], take);
    const [hi, lo] = take(2);
    const n = lines.length + 1;
    lines.push(`a=candidate:${n} 1 udp ${2113937151 - n} ${addr} ${hi * 256 + lo} typ host`);
  }
  const sdp = [
    'v=0', 'o=- 4611731400430051336 2 IN IP4 127.0.0.1', 's=-', 't=0 0', 'a=group:BUNDLE 0',
    'm=application 9 UDP/DTLS/SCTP webrtc-datachannel', 'c=IN IP4 0.0.0.0',
    ...lines, 'a=end-of-candidates',
    `a=ice-ufrag:${ufrag}`, `a=ice-pwd:${pwd}`, `a=fingerprint:sha-256 ${fp}`,
    `a=setup:${type === 'offer' ? 'actpass' : 'active'}`, 'a=mid:0', 'a=sctp-port:5000', 'a=max-message-size:262144', '',
  ].join('\r\n');
  return { type, tag, id, sdp };
}

function packAddress(a: string): Bytes | undefined {
  if (/^\d+\.\d+\.\d+\.\d+$/.test(a)) return new Uint8Array([1, ...a.split('.').map(Number)]);
  const m = a.match(/^([0-9a-f-]{36})\.local$/i);
  if (m) return concat(new Uint8Array([2]), unhex(m[1].replace(/-/g, '')));
  if (a.includes(':') && !a.includes('%')) {
    const [l, r] = a.split('::');
    const left = l ? l.split(':') : [];
    const right = r ? r.split(':') : [];
    const all = r === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
    if (all.length === 8) return concat(new Uint8Array([3]), unhex(all.map((x) => x.padStart(4, '0')).join('')));
  }
  return;
}

function unpackAddress(kind: number, take: (n: number) => Uint8Array): string {
  if (kind === 1) return [...take(4)].join('.');
  const h = hex(take(16));
  if (kind === 2) return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}.local`;
  if (kind === 3) return h.match(/.{4}/g)!.join(':');
  throw new Error('This pairing code is damaged.');
}
