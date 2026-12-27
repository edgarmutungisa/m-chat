import { useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { Mail, MessageCircle, Users } from 'lucide-react';
import { db } from '../lib/db';
import { boot, useApp, useNet } from '../core/app';
import { go, useRoute } from './bits';
import { Welcome } from './Welcome';
import { Chats } from './Chats';
import { MailTab } from './Mail';
import { People } from './People';
import { PairDialog } from './Pair';

export function Logo({ size = 28 }: { size?: number }) {
  return <img src={`${import.meta.env.BASE_URL}icon.svg`} width={size} height={size} alt="" className="rounded-lg" />;
}

export function App() {
  const { phase, toasts } = useApp();
  return (
    <>
      {phase === 'welcome' && <Welcome />}
      {phase === 'ready' && <Shell />}
      {phase === 'elsewhere' && (
        <main className="mx-auto flex h-full max-w-sm flex-col items-center justify-center gap-4 p-6 text-center">
          <Logo size={64} />
          <h1 className="text-xl font-bold">M Chat is open in another tab</h1>
          <p className="text-muted">Only one tab can stay connected at a time.</p>
          <button className="btn-main" onClick={() => void boot(true)}>Use it here</button>
        </main>
      )}
      <div role="status" className="pointer-events-none fixed inset-x-0 bottom-24 z-50 flex flex-col items-center gap-2 px-4">
        {toasts.map((t) => (
          <p key={t.id} className="rise rounded-xl bg-brand px-4 py-2.5 text-on-brand shadow-lg">{t.text}</p>
        ))}
      </div>
    </>
  );
}

export function useStatusText(): string {
  const { mode, peers } = useNet();
  const queued = useLiveQuery(() => db.messages.where('[mine+status]').equals([1, 0]).count(), [], 0);
  const n = Object.keys(peers).length;
  if (mode === 'online') return '🟢 Online (Global Sync Active)';
  if (mode === 'local') return `🟡 Offline – Local Hotspot P2P (${n} ${n === 1 ? 'Peer' : 'Peers'} Connected)`;
  return `✈️ Airplane Mode – Saved Locally (${queued} Queued)`;
}

const TABS = [
  ['chats', 'Chats', MessageCircle],
  ['mail', 'Mail', Mail],
  ['people', 'People', Users],
] as const;

function Shell() {
  const [tab, id] = useRoute();
  const [pairing, setPairing] = useState(false);
  const status = useStatusText();
  const unread = useLiveQuery(async () => ({
    chats: await db.messages.where('[kind+unread]').equals(['chat', 1]).count(),
    mail: await db.messages.where('[kind+unread]').equals(['mail', 1]).count(),
    people: 0,
  }), [], { chats: 0, mail: 0, people: 0 });

  return (
    <div className="flex h-dvh flex-col">
      <header className="flex items-center gap-3 bg-brand px-3 pt-[max(0.4rem,env(safe-area-inset-top))] pb-1.5 text-on-brand">
        <Logo />
        <span className="hidden font-bold sm:inline">M Chat</span>
        <button onClick={() => setPairing(true)} data-testid="status" title="Connect to someone nearby"
          className="ml-auto min-h-9 min-w-0 rounded-lg px-1 text-right text-xs leading-tight font-medium text-balance sm:px-2 sm:text-sm hover:bg-white/10">
          <span role="status">{status}</span>
        </button>
      </header>
      <div className="flex min-h-0 flex-1 flex-col-reverse md:flex-row">
        <nav aria-label="Main" className={`${id ? 'hidden md:flex' : 'flex'} shrink-0 border-t border-line bg-panel pb-[env(safe-area-inset-bottom)] md:w-20 md:flex-col md:border-t-0 md:border-r md:pt-3`}>
          {TABS.map(([key, label, Icon]) => (
            <button key={key} onClick={() => go(key)} aria-current={tab === key ? 'page' : undefined}
              className={`flex flex-1 flex-col items-center gap-0.5 py-2 text-xs font-semibold md:flex-none md:py-3 ${tab === key ? 'text-ink' : 'text-muted'}`}>
              <span className={`relative rounded-full px-4 py-1 ${tab === key ? 'bg-accent text-[#14304a]' : ''}`}>
                <Icon size={22} aria-hidden />
                {unread[key] > 0 && (
                  <span className="absolute -top-1 right-0 min-w-5 rounded-full bg-read px-1 text-center text-[11px] leading-5 text-white dark:text-[#0b1824]">
                    {unread[key] > 99 ? '99+' : unread[key]}<span className="sr-only"> unread</span>
                  </span>
                )}
              </span>
              {label}
            </button>
          ))}
        </nav>
        <main className="min-h-0 min-w-0 flex-1">
          {tab === 'chats' && <Chats id={id} />}
          {tab === 'mail' && <MailTab tid={id} />}
          {tab === 'people' && <People onPair={() => setPairing(true)} />}
        </main>
      </div>
      {pairing && <PairDialog onClose={() => setPairing(false)} />}
    </div>
  );
}
