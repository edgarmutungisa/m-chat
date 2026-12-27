import { hex, random, type Bytes } from '../../lib/bytes';
import { decodePairing, encodePairing } from '../sdp';
import type { Link } from '../session';

export function channelLink(pc: RTCPeerConnection, dc: RTCDataChannel): Link {
  dc.binaryType = 'arraybuffer';
  const link: Link = {
    kind: 'hotspot',
    reliable: true,
    send: (d: Bytes) => dc.send(d),
    buffered: () => dc.bufferedAmount,
    close: () => pc.close(),
  };
  dc.onmessage = (e) => link.onData?.(new Uint8Array(e.data as ArrayBuffer));
  dc.onclose = () => link.onClose?.();
  pc.addEventListener('connectionstatechange', () => {
    if (pc.connectionState === 'failed' || pc.connectionState === 'closed') link.onClose?.();
  });
  return link;
}

/**
 * Serverless pairing. Two QR codes carry what a signalling server normally would.
 * No STUN or TURN server is configured, so nothing here ever touches the internet.
 */
export class QrPairing {
  private pc = new RTCPeerConnection({ iceServers: [] });
  private tag = '';
  private linked = false;

  constructor(private myId: string, private onLink: (l: Link, peerId: string) => void) {}

  async offer(): Promise<string> {
    const dc = this.pc.createDataChannel('m-chat', { ordered: true });
    this.tag = hex(random(4));
    await this.pc.setLocalDescription(await this.pc.createOffer());
    await this.gathered();
    dc.onopen = () => this.open(dc);
    return encodePairing({ type: 'offer', tag: this.tag, id: this.myId, sdp: this.pc.localDescription!.sdp });
  }

  private peer = '';
  async acceptOffer(code: string): Promise<string> {
    const o = decodePairing(code);
    if (o.type !== 'offer') throw new Error('That is a reply code. Scan the first phone’s pairing code instead.');
    if (o.id === this.myId) throw new Error('That is your own code. Scan it with the other phone.');
    this.peer = o.id;
    this.pc.ondatachannel = (e) => {
      if (e.channel.readyState === 'open') this.open(e.channel);
      else e.channel.onopen = () => this.open(e.channel);
    };
    await this.pc.setRemoteDescription({ type: 'offer', sdp: o.sdp });
    await this.pc.setLocalDescription(await this.pc.createAnswer());
    await this.gathered();
    return encodePairing({ type: 'answer', tag: o.tag, id: this.myId, sdp: this.pc.localDescription!.sdp });
  }

  async acceptAnswer(code: string) {
    const a = decodePairing(code);
    if (a.type !== 'answer') throw new Error('That is a first code, not a reply. Ask the other phone to scan yours, then scan its reply.');
    if (a.tag !== this.tag) throw new Error('That reply belongs to an older code. Start pairing again on both phones.');
    this.peer = a.id;
    await this.pc.setRemoteDescription({ type: 'answer', sdp: a.sdp });
  }

  private open(dc: RTCDataChannel) {
    if (this.linked) return;
    this.linked = true;
    this.onLink(channelLink(this.pc, dc), this.peer);
  }

  private gathered(): Promise<void> {
    if (this.pc.iceGatheringState === 'complete') return Promise.resolve();
    return new Promise((done) => {
      const timer = setTimeout(done, 3000);
      this.pc.addEventListener('icegatheringstatechange', () => {
        if (this.pc.iceGatheringState !== 'complete') return;
        clearTimeout(timer);
        done();
      });
    });
  }

  /** Abandons the attempt. A link that is already open is left alone. */
  cancel() {
    if (!this.linked) this.pc.close();
  }
}
