import { useEffect, useRef, useState } from 'react';
import { KeyRound, Laptop, Plus } from 'lucide-react';
import { b64 } from '../lib/bytes';
import { createIdentity } from '../lib/crypto';
import { fromRecoveryCode, toRecoveryCode } from '../lib/recovery';
import { adopt, net, store, toast, useApp, useNet } from '../core/app';
import { isLinkCode, joinWithKey, waitForLink } from '../core/mailbox';
import { Modal, Qr } from './bits';
import { copy } from './Pair';
import { Scanner } from './Scanner';

/** Shown on a new device: scan this from a signed-in one, or type the recovery code. */
export function JoinAccount({ onBack }: { onBack: () => void }) {
  const [code, setCode] = useState('');
  const [text, setText] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    const wait = waitForLink((j) => {
      setBusy(true);
      void adopt(j).catch(() => (setBusy(false), setError('That didn’t work. Scan the code again.')));
    });
    setCode(wait.code);
    return wait.cancel;
  }, []);

  const recover = async () => {
    const secret = fromRecoveryCode(text);
    if (!secret) return setError('That code isn’t right. Check for a missing or mistyped character.');
    setBusy(true);
    setError('');
    try {
      const me = createIdentity(secret);
      const got = await joinWithKey(me);
      await adopt({ secret: b64(secret), slot: got.slot, profile: { id: me.id, name: got.handle, handle: got.handle, team: '' } }, got.snapshot);
    } catch (e) {
      setBusy(false);
      const why = (e as Error).message;
      setError(why === 'unknown' ? 'No account uses that code.'
        : why === 'full' ? 'This account already has 5 devices. Remove one from another device first.'
        : 'Couldn’t sign in. Check your internet connection and try again.');
    }
  };

  return (
    <div className="w-full max-w-sm space-y-4">
      <h2 className="text-xl font-bold">Use your account here</h2>
      {error && <p role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-danger">{error}</p>}
      {busy ? <p className="py-10 text-center text-muted">Bringing your account over…</p> : (
        <>
          <p className="text-muted">On your other device, open <b>People &gt; Settings &gt; Link a device</b> and scan this. Both devices need internet.</p>
          {code && <Qr text={code} label="Code that links this device to your account" />}
          <button className="btn-soft w-full" data-testid="link-code" data-code={code} onClick={() => void copy(code, 'Code copied')}>Copy code instead</button>
          <form className="space-y-2 border-t border-line pt-4" onSubmit={(e) => (e.preventDefault(), void recover())}>
            <label className="block">
              <span className="mb-1 block font-semibold">Lost your other device?</span>
              <input className="field font-mono" autoCapitalize="characters" autoCorrect="off" spellCheck={false} autoComplete="off"
                placeholder="Recovery code" value={text} onChange={(e) => setText(e.target.value)} />
            </label>
            <button className="btn-soft w-full" disabled={!text.trim()}><KeyRound size={18} aria-hidden /> Recover account</button>
          </form>
        </>
      )}
      <button className="btn w-full text-muted" onClick={onBack}>Back</button>
    </div>
  );
}

export function DevicesSection() {
  const { server, devices } = useNet();
  const [names, setNames] = useState<Record<string, string>>({});
  const [linking, setLinking] = useState(false);
  const [secret, setSecret] = useState(false);
  const done = useRef(false);
  useEffect(() => void store.deviceNames().then(setNames), [devices, linking]);

  const scan = async (text: string) => {
    if (!isLinkCode(text) || done.current) return;
    if (!confirm('Give this device full access to your account? Only continue if you are holding it.')) return;
    done.current = true;
    const v = await net.box.link(text, store.profile);
    done.current = false;
    if (v === 'ok') {
      toast('Device linked. Your chats are on their way to it.');
      setLinking(false);
    } else {
      toast(v === 'full' ? 'You already have 5 devices. Remove one first.' : 'That code has expired. Open it again on the new device.');
    }
  };
  const remove = async (slot: number) => {
    if (!confirm('Remove this device? It will be signed out and its copy of your chats erased.')) return;
    if ((await net.box.removeDevice(slot)) !== 'ok') toast('Couldn’t remove it. Check your connection and try again.');
  };

  return (
    <section className="space-y-2">
      <h3 className="font-semibold">Your devices</h3>
      <ul className="rounded-xl border border-line">
        {net.slots.map((s) => (
          <li key={s} className="flex min-h-12 items-center gap-3 px-3">
            <Laptop size={18} aria-hidden className="text-muted" />
            <span className="flex-1">{names[s] ?? 'Device'}{s === net.slot ? ' (this one)' : devices.includes(s) ? ' (connected)' : ''}</span>
            {s !== net.slot && <button type="button" className="min-h-10 px-2 text-sm font-semibold text-danger" disabled={!server} onClick={() => void remove(s)}>Remove</button>}
          </li>
        ))}
      </ul>
      <div className="grid grid-cols-2 gap-2">
        <button type="button" className="btn-soft px-2" disabled={!server} onClick={() => setLinking(true)}><Plus size={18} aria-hidden /> Link a device</button>
        <button type="button" className="btn-soft px-2" onClick={() => setSecret(true)}><KeyRound size={18} aria-hidden /> Recovery code</button>
      </div>
      {!server && <p className="text-sm text-muted">Connect to the internet to add or remove devices.</p>}
      {linking && (
        <Modal title="Link a device" onClose={() => setLinking(false)}>
          <p className="mb-3">On the new device, open M Chat and choose <b>I already have an account</b>. Then scan the code it shows.</p>
          <Scanner pasteLabel="Paste its code" onCode={(t) => void scan(t)} />
        </Modal>
      )}
      {secret && (
        <Modal title="Recovery code" onClose={() => setSecret(false)}>
          <p className="mb-3">Write this down and keep it somewhere safe. It brings back your account and contacts if you lose every device.</p>
          <p className="rounded-xl bg-sunk p-4 text-center font-mono text-lg leading-relaxed" data-testid="recovery">{toRecoveryCode(store.me.secret)}</p>
          <p className="my-3 font-medium text-danger">Anyone with this code can read your messages and write as you. It can’t be changed.</p>
          <button type="button" className="btn-soft w-full" onClick={() => void copy(toRecoveryCode(store.me.secret), 'Recovery code copied')}>Copy</button>
        </Modal>
      )}
    </section>
  );
}

/** The chosen handle belongs to someone else, or could not be reserved. */
export function HandleNotice({ onChange }: { onChange: () => void }) {
  const { handleState, profile } = useApp();
  if (handleState !== 'taken' && handleState !== 'full' && handleState !== 'bad') return null;
  return (
    <div role="alert" className="flex items-center gap-3 rounded-2xl bg-mine p-4">
      <p className="flex-1">
        {handleState === 'full'
          ? 'The server has no room for new accounts. Everything else works, but messages need both people connected.'
          : handleState === 'taken'
            ? <>Someone already uses <b>@{profile!.handle}</b>. Pick another so people can find you and reach you while you’re offline.</>
            : <><b>@{profile!.handle}</b> can’t be reserved. Use 2 to 30 letters, numbers, dots, dashes or underscores.</>}
      </p>
      {handleState !== 'full' && <button className="btn-soft" onClick={onChange}>Change</button>}
    </div>
  );
}

