import { useEffect, useState } from 'react';
import { AtSign, BadgeCheck, Ban, Copy, Link2, MessageCircle, QrCode, ScanLine, Settings2, Share2, Smartphone, UserCheck } from 'lucide-react';
import { addByHandle, addPerson, hasServer, inviteLink, net, readInvite, saveSettings, store, toast, updateProfile, useApp, useNet } from '../core/app';
import type { Contact } from '../lib/types';
import { Avatar, go, Modal, Qr, useContacts, when } from './bits';
import { DevicesSection, HandleNotice } from './Devices';
import { copy } from './Pair';
import { Scanner } from './Scanner';
import { StorageSection } from './Storage';
import { ProfileFields } from './Welcome';

const ROUTE = { hotspot: 'Connected on the hotspot', lan: 'Connected through the office relay', online: 'Connected online', cloud: 'Connected through the cloud relay' };

export function People({ onPair }: { onPair: () => void }) {
  const contacts = useContacts();
  const { peers } = useNet();
  const { profile } = useApp();
  const [sheet, setSheet] = useState<'invite' | 'add' | 'settings'>();
  const [handle, setHandle] = useState('');
  const link = inviteLink(profile!);
  const find = async () => {
    const p = await addByHandle(handle);
    if (!p) return;
    setHandle('');
    go('chats/' + (await store.ensureDm(p)));
  };

  const openChat = async (c: Contact) => go('chats/' + (await store.ensureDm(c)));
  const block = async (c: Contact) => {
    if (!c.blocked && !confirm(`Block ${c.name}? They won’t be able to connect to you.`)) return;
    await store.putContact({ ...c, blocked: c.blocked ? 0 : 1 });
    if (c.blocked) net.reach(c.id);
    else net.disconnect(c.id);
  };
  const share = async () => {
    if (!navigator.share) return copy(link, 'Invite link copied');
    await navigator.share({ title: 'M Chat', text: `${profile!.name} invited you to M Chat`, url: link }).catch(() => {});
  };

  return (
    <div className="h-full overflow-auto">
      <div className="mx-auto max-w-2xl space-y-5 p-4">
        <div className="flex items-center gap-3">
          <Avatar name={profile!.name} id={profile!.id} size={52} />
          <div className="min-w-0 flex-1">
            <h1 className="truncate text-xl font-bold">{profile!.name}</h1>
            <p className="truncate text-muted">@{profile!.handle}{profile!.team && `, ${profile!.team}`}</p>
          </div>
          <button className="icon-btn" aria-label="Settings" title="Settings" onClick={() => setSheet('settings')}><Settings2 size={22} /></button>
        </div>

        <HandleNotice onChange={() => setSheet('settings')} />
        {hasServer && (
          <form className="flex gap-2" onSubmit={(e) => (e.preventDefault(), void find())}>
            <span className="field flex items-center gap-2 py-0 focus-within:outline-2 focus-within:outline-accent">
              <AtSign size={18} aria-hidden className="text-muted" />
              <input aria-label="Add someone by handle" placeholder="Add someone by handle" required autoCapitalize="none" autoCorrect="off" spellCheck={false}
                className="min-h-11 w-full bg-transparent outline-none placeholder:text-muted" value={handle} onChange={(e) => setHandle(e.target.value)} />
            </span>
            <button className="btn-main">Add</button>
          </form>
        )}

        <div className="grid gap-3 sm:grid-cols-2">
          <section className="space-y-3 rounded-2xl bg-panel p-4">
            <h2 className="flex items-center gap-2 font-bold"><Link2 size={18} aria-hidden /> Someone far away</h2>
            <p className="text-muted">Send your invite link. It opens the app and starts a chat with you.</p>
            <button className="btn-main w-full" data-testid="invite" data-link={link} onClick={() => void share()}><Share2 size={18} aria-hidden /> Share invite link</button>
            <div className="grid grid-cols-2 gap-2">
              <button className="btn-soft px-2" onClick={() => setSheet('invite')}><QrCode size={18} aria-hidden /> Show QR</button>
              <button className="btn-soft px-2" onClick={() => setSheet('add')}><ScanLine size={18} aria-hidden /> Add invite</button>
            </div>
          </section>
          <section className="flex flex-col gap-3 rounded-2xl bg-panel p-4">
            <h2 className="flex items-center gap-2 font-bold"><Smartphone size={18} aria-hidden /> Someone next to you</h2>
            <p className="flex-1 text-muted">Pair over a phone hotspot with two QR codes. It uses no internet and no data.</p>
            <button className="btn-main w-full" onClick={onPair}><QrCode size={18} aria-hidden /> Connect offline peer</button>
          </section>
        </div>

        <section className="overflow-hidden rounded-2xl bg-panel">
          <h2 className="px-4 pt-3 pb-1 font-bold">Contacts</h2>
          {contacts.map((c) => (
            <div key={c.id} className="flex items-center pr-2">
              <button className="row min-w-0" onClick={() => void openChat(c)}>
                <Avatar name={c.name} id={c.id} live={c.id in peers} />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-semibold">{c.name} {c.handle && <span className="font-normal text-muted">@{c.handle}</span>}
                    {c.genuine && c.checked === c.handle && <BadgeCheck size={16} role="img" aria-label="This handle is theirs" className="ml-1 inline text-read" />}
                    {c.genuine === false && c.checked === c.handle && <span className="ml-1 text-sm font-semibold text-danger">Not their handle</span>}</span>
                  <span className="block truncate text-sm text-muted">
                    {c.blocked ? 'Blocked' : peers[c.id] ? ROUTE[peers[c.id]] : c.lastSeen ? `Last connected ${when(c.lastSeen)}` : 'Waiting for the first connection'}{c.team && `, ${c.team}`}
                  </span>
                </span>
                <MessageCircle size={20} className="shrink-0 text-muted" aria-hidden />
              </button>
              <button className="icon-btn text-muted" aria-label={c.blocked ? `Unblock ${c.name}` : `Block ${c.name}`} title={c.blocked ? 'Unblock' : 'Block'} onClick={() => void block(c)}>
                {c.blocked ? <UserCheck size={18} /> : <Ban size={18} />}
              </button>
            </div>
          ))}
          {!contacts.length && <p className="px-4 pt-1 pb-5 text-muted">People you invite or pair with appear here.</p>}
        </section>
      </div>

      {sheet === 'invite' && (
        <Modal title="Your invite" onClose={() => setSheet(undefined)}>
          <Qr text={link} label="Your invite link as a QR code" />
          <p className="my-3 text-center text-muted">Any phone camera can open this. Both of you need internet to connect this way.</p>
          <button className="btn-soft w-full" onClick={() => void copy(link, 'Invite link copied')}><Copy size={18} aria-hidden /> Copy link</button>
        </Modal>
      )}
      {sheet === 'add' && (
        <Modal title="Add from an invite" onClose={() => setSheet(undefined)}>
          <Scanner pasteLabel="Paste an invite link" onCode={async (text) => {
            const p = readInvite(text);
            if (!p) return toast(text.startsWith('MC1.') ? 'That is an offline pairing code. Use Connect offline peer.' : 'That isn’t an M Chat invite.');
            if (await addPerson(p)) {
              setSheet(undefined);
              go('chats/' + (await store.ensureDm(p)));
            }
          }} />
        </Modal>
      )}
      {sheet === 'settings' && <SettingsDialog onClose={() => setSheet(undefined)} />}
    </div>
  );
}

interface InstallEvent extends Event {
  prompt(): Promise<void>;
}
let installEvent: InstallEvent | undefined;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  installEvent = e as InstallEvent;
});

function SettingsDialog({ onClose }: { onClose: () => void }) {
  const { settings, profile } = useApp();
  const { relay } = useNet();
  const [v, setV] = useState({ name: profile!.name, handle: profile!.handle, team: profile!.team });
  const [s, setS] = useState(settings);
  const [installed, setInstalled] = useState(true);
  useEffect(() => setInstalled(matchMedia('(display-mode: standalone)').matches), []);

  const save = async () => {
    const relayUrl = s.relayUrl.trim();
    if (relayUrl && !/^wss?:\/\/[^\s/]+/.test(relayUrl)) return toast('The office relay address should look like wss://192.168.1.20:8443');
    let notify = s.notify;
    if (notify && 'Notification' in window && Notification.permission !== 'granted') {
      notify = (await Notification.requestPermission()) === 'granted';
      if (!notify) toast('Notifications are blocked in your browser settings.');
    }
    await updateProfile(v.name, v.handle, v.team);
    const next = { notify, relayUrl, supabaseUrl: s.supabaseUrl.trim(), supabaseKey: s.supabaseKey.trim() };
    const same = next.relayUrl === settings.relayUrl && next.supabaseUrl === settings.supabaseUrl && next.supabaseKey === settings.supabaseKey;
    await saveSettings(same ? { notify } : next);
    onClose();
  };

  return (
    <Modal title="Settings" onClose={onClose}>
      {/* Outside the form: these open dialogs whose own forms would otherwise save the settings. */}
      <div className="mb-5 space-y-5 border-b border-line pb-5">
        {hasServer && <DevicesSection />}
        <StorageSection />
      </div>
      <form className="space-y-4" onSubmit={(e) => (e.preventDefault(), void save())}>
        {!installed && (
          <div className="rounded-xl bg-mine p-3">
            <p className="mb-2">Install M Chat so it opens like any other app, even in Airplane Mode.</p>
            {installEvent
              ? <button type="button" className="btn-soft" onClick={() => void installEvent!.prompt()}>Install app</button>
              : <p className="text-sm">In your browser’s menu, choose <b>Install app</b> or <b>Add to Home Screen</b>.</p>}
          </div>
        )}
        <ProfileFields v={v} set={setV} />
        <label className="flex min-h-11 items-center gap-3">
          <input type="checkbox" className="size-5" checked={s.notify} onChange={(e) => setS({ ...s, notify: e.target.checked })} />
          <span>Notify me about new messages while M Chat is in the background</span>
        </label>
        <label className="block">
          <span className="mb-1 block font-semibold">Office relay <span className="font-normal text-muted">{relay ? '(connected)' : '(optional)'}</span></span>
          <input className="field" inputMode="url" autoCapitalize="none" placeholder="wss://192.168.1.20:8443" value={s.relayUrl} onChange={(e) => setS({ ...s, relayUrl: e.target.value })} />
          <span className="mt-1 block text-sm text-muted">For a shared Wi-Fi with a laptop running the relay. Everyone on it can see and message each other.</span>
        </label>
        <details>
          <summary className="min-h-9 font-semibold">Supabase relay (advanced)</summary>
          <p className="my-2 text-sm text-muted">Helps on networks that block direct connections. Both people need the same project.</p>
          <input className="field mb-2" aria-label="Supabase project URL" placeholder="https://project.supabase.co" value={s.supabaseUrl} onChange={(e) => setS({ ...s, supabaseUrl: e.target.value })} />
          <input className="field" aria-label="Supabase publishable key" placeholder="Publishable (anon) key" value={s.supabaseKey} onChange={(e) => setS({ ...s, supabaseKey: e.target.value })} />
        </details>
        <button className="btn-main w-full">Save</button>
      </form>
    </Modal>
  );
}
