import { useState } from 'react';
import { ArrowRight } from 'lucide-react';
import { handleOwner, hasServer, readInvite, register } from '../core/app';
import { JoinAccount } from './Devices';
import { Logo } from './App';

export function ProfileFields({ v, set }: { v: { name: string; handle: string; team: string }; set: (v: { name: string; handle: string; team: string }) => void }) {
  return (
    <>
      <label className="block">
        <span className="mb-1 block font-semibold">Your name</span>
        <input className="field" required maxLength={60} autoComplete="name" value={v.name} onChange={(e) => set({ ...v, name: e.target.value })} />
      </label>
      <label className="block">
        <span className="mb-1 block font-semibold">Handle</span>
        <span className="flex items-center rounded-xl border border-line bg-panel pl-3.5 focus-within:outline-2 focus-within:outline-accent">
          <span className="text-muted">@</span>
          <input className="w-full bg-transparent py-2.5 pr-3 pl-0.5 outline-none" required maxLength={30} pattern="@?[A-Za-z0-9][\w.\-]{1,29}"
            title="At least 2 letters or numbers. Dots, dashes and underscores are fine too." autoCapitalize="none" autoCorrect="off" spellCheck={false}
            value={v.handle} onChange={(e) => set({ ...v, handle: e.target.value })} />
        </span>
      </label>
      <label className="block">
        <span className="mb-1 block font-semibold">Team or department <span className="font-normal text-muted">(optional)</span></span>
        <input className="field" maxLength={60} value={v.team} onChange={(e) => set({ ...v, team: e.target.value })} />
      </label>
    </>
  );
}

export function Welcome() {
  const [v, set] = useState({ name: '', handle: '', team: '' });
  const [busy, setBusy] = useState(false);
  const [taken, setTaken] = useState('');
  const [joining, setJoining] = useState(false);
  const submit = async () => {
    setBusy(true);
    setTaken('');
    // Offline, the handle is reserved later, the first time there is internet.
    if (await handleOwner(v.handle)) {
      setTaken(v.handle.replace(/^@/, ''));
      return setBusy(false);
    }
    await register(v.name, v.handle, v.team).catch(() => setBusy(false));
  };
  const inviter = readInvite(location.href);
  return (
    <main className="flex min-h-dvh flex-col bg-brand text-on-brand md:grid md:grid-cols-2">
      <div className="mx-auto flex max-w-md flex-col justify-center gap-4 px-6 pt-12 pb-8 md:py-10">
        <Logo size={64} />
        <h1 className="text-3xl leading-tight font-extrabold text-balance md:text-4xl">Messages that don’t wait for a signal</h1>
        <p className="text-lg text-on-brand/80">
          {inviter
            ? `${inviter.name} invited you to M Chat. Add your name and you can write to them straight away.`
            : 'Chat and mail over the internet, or phone to phone on a hotspot with no data at all.'}
        </p>
      </div>
      <div className="flex flex-1 items-start justify-center rounded-t-3xl bg-bg px-5 py-8 text-ink md:items-center md:rounded-none">
        {joining ? <JoinAccount onBack={() => setJoining(false)} /> : <form className="w-full max-w-sm space-y-4" onSubmit={(e) => (e.preventDefault(), void submit())}>
          <ProfileFields v={v} set={set} />
          {taken && <p role="alert" className="rounded-xl bg-danger/10 px-3 py-2 text-danger">Someone already uses @{taken}. Try another handle.</p>}
          <button className="btn-main w-full" disabled={busy}>Start messaging <ArrowRight size={18} aria-hidden /></button>
          {hasServer && <button type="button" className="btn-soft w-full" onClick={() => setJoining(true)}>I already have an account</button>}
          <p className="text-sm text-muted">No phone number, email or password. Your identity is created on this device and stays here.</p>
        </form>}
      </div>
    </main>
  );
}
