import { useEffect, useRef, useState } from 'react';
import { CircleCheck, Copy, QrCode, ScanLine } from 'lucide-react';
import { db } from '../lib/db';
import { go, Modal, Qr, useNames } from './bits';
import { net, store, toast, useNet } from '../core/app';
import type { QrPairing } from '../core/transports/hotspot';
import { Scanner } from './Scanner';

type Step = 'start' | 'busy' | 'offer' | 'readAnswer' | 'readOffer' | 'answer' | 'linking' | 'done';

export async function copy(text: string, done: string) {
  try {
    await navigator.clipboard.writeText(text);
    toast(done);
  } catch {
    window.prompt('Copy this code', text);
  }
}

/*
 * Browsers hide a device's local address from web pages until the camera or
 * microphone is allowed, and the disguised address often fails on a phone hotspot.
 * The camera is therefore opened first, and held until the code has been made.
 */
async function withCamera<T>(fn: () => Promise<T>): Promise<T> {
  const cam = await navigator.mediaDevices?.getUserMedia({ video: { facingMode: 'environment' } }).catch(() => undefined);
  try {
    return await fn();
  } finally {
    cam?.getTracks().forEach((t) => t.stop());
  }
}

const explain = (e: unknown) =>
  (e as Error).message === 'NO_NETWORK'
    ? 'This phone isn’t on a Wi-Fi network. Turn on Wi-Fi, join the hotspot (or start one), then try again.'
    : (e as Error).message;

export function PairDialog({ onClose }: { onClose: () => void }) {
  const [step, setStep] = useState<Step>('start');
  const [code, setCode] = useState('');
  const [error, setError] = useState('');
  const [peer, setPeer] = useState('');
  const pair = useRef<QrPairing>(undefined);
  const { peers, mode } = useNet();
  const names = useNames();
  const before = useRef(new Set(Object.entries(peers).filter(([, k]) => k === 'hotspot').map(([id]) => id)));

  useEffect(() => () => pair.current?.cancel(), []);
  useEffect(() => {
    if (step === 'start' || step === 'done') return;
    const fresh = Object.entries(peers).find(([id, kind]) => kind === 'hotspot' && !before.current.has(id));
    if (fresh) {
      setPeer(fresh[0]);
      setStep('done');
    }
  }, [peers, step]);
  useEffect(() => {
    if (step !== 'linking') return;
    const t = setTimeout(() => {
      setError('The phones couldn’t reach each other. Check that both are on the same hotspot, then start again.');
      setStep('start');
    }, 40_000);
    return () => clearTimeout(t);
  }, [step]);

  const fail = (e: unknown, back: Step) => {
    setError(explain(e));
    setStep(back);
  };
  const begin = () => {
    pair.current?.cancel();
    pair.current = net.pairing();
    setError('');
  };
  const showOffer = async () => {
    begin();
    setStep('busy');
    try {
      setCode(await withCamera(() => pair.current!.offer()));
      setStep('offer');
    } catch (e) {
      fail(e, 'start');
    }
  };
  const readOffer = async (text: string) => {
    begin();
    setStep('busy');
    try {
      setCode(await withCamera(() => pair.current!.acceptOffer(text)));
      setStep('answer');
    } catch (e) {
      fail(e, 'readOffer');
    }
  };
  const readAnswer = async (text: string) => {
    setError('');
    try {
      await pair.current!.acceptAnswer(text);
      setStep('linking');
    } catch (e) {
      setError(explain(e));
    }
  };

  const codeView = (label: string) => (
    <>
      <Qr text={code} label={label} />
      <button className="btn-soft mt-3 w-full" data-code={code} data-testid="pair-code" onClick={() => void copy(code, 'Code copied')}>
        <Copy size={18} aria-hidden /> Copy code instead
      </button>
    </>
  );

  return (
    <Modal title="Connect offline peer" onClose={onClose}>
      {error && <p role="alert" className="mb-3 rounded-xl bg-danger/10 px-3 py-2 text-danger">{error}</p>}
      {step === 'start' && (
        <div className="space-y-4">
          <p className="text-muted">
            Put both phones on the same hotspot. Mobile data can be off, and so can everything except Wi-Fi.
            {mode === 'online' && ' You’re online now, so invited contacts already connect by themselves.'}
          </p>
          <button className="btn-main w-full" onClick={() => void showOffer()}><QrCode size={20} aria-hidden /> Show my code</button>
          <button className="btn-soft w-full" onClick={() => (setError(''), setStep('readOffer'))}><ScanLine size={20} aria-hidden /> Scan their code</button>
          <p className="text-sm text-muted">One phone shows a code and the other scans it. Your browser will ask for the camera; allow it on both phones, because that also lets them find each other.</p>
        </div>
      )}
      {step === 'busy' && <p className="py-10 text-center text-muted">Preparing a code…</p>}
      {step === 'offer' && (
        <>
          <p className="mb-3"><b>Step 1 of 2.</b> Let the other phone scan this. It will show a reply code.</p>
          {codeView('Pairing code for the other phone to scan')}
          <button className="btn-main mt-2 w-full" onClick={() => setStep('readAnswer')}><ScanLine size={20} aria-hidden /> Scan their reply</button>
        </>
      )}
      {step === 'readAnswer' && (
        <>
          <p className="mb-3"><b>Step 2 of 2.</b> Point the camera at the reply code on the other phone.</p>
          <Scanner onCode={(t) => void readAnswer(t)} pasteLabel="Paste their reply code" />
        </>
      )}
      {step === 'readOffer' && (
        <>
          <p className="mb-3"><b>Step 1 of 2.</b> Point the camera at the code on the other phone.</p>
          <Scanner onCode={(t) => void readOffer(t)} pasteLabel="Paste their pairing code" />
        </>
      )}
      {step === 'answer' && (
        <>
          <p className="mb-3"><b>Step 2 of 2.</b> Let the other phone scan this reply. You’ll connect as soon as it does.</p>
          {codeView('Reply code for the first phone to scan')}
        </>
      )}
      {step === 'linking' && <p className="py-10 text-center text-muted">Connecting the two phones…</p>}
      {step === 'done' && (
        <div className="space-y-4 py-4 text-center">
          <CircleCheck size={48} className="mx-auto text-[#2ea35f]" aria-hidden />
          <p className="text-lg font-bold" data-testid="paired">Connected to {names(peer)}</p>
          <p className="text-muted">Messages now travel straight between your phones. Keep M Chat open on both.</p>
          <button className="btn-main w-full" onClick={async () => {
            const c = await db.contacts.get(peer);
            if (c) go('chats/' + (await store.ensureDm(c)));
            onClose();
          }}>Open chat</button>
          <button className="btn-soft w-full" onClick={() => setStep('start')}>Connect another phone</button>
        </div>
      )}
    </Modal>
  );
}
