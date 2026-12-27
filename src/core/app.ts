import { useSyncExternalStore } from 'react';
import { b64, fromUtf8, unb64, utf8 } from '../lib/bytes';
import { createIdentity, isId, type Identity } from '../lib/crypto';
import { db, getKv, setKv } from '../lib/db';
import type { Person, Settings } from '../lib/types';
import { Net } from './net';
import { cleanPerson, preview, Store } from './store';

export type Phase = 'loading' | 'elsewhere' | 'welcome' | 'ready';
export interface Toast {
  id: number;
  text: string;
}
interface AppState {
  phase: Phase;
  toasts: Toast[];
  settings: Settings;
  profile?: Person;
}

const DEFAULTS: Settings = {
  relayUrl: '',
  supabaseUrl: import.meta.env.VITE_SUPABASE_URL ?? '',
  supabaseKey: import.meta.env.VITE_SUPABASE_ANON_KEY ?? '',
  notify: false,
};

let state: AppState = { phase: 'loading', toasts: [], settings: DEFAULTS };
const listeners = new Set<() => void>();
const set = (p: Partial<AppState>) => {
  state = { ...state, ...p };
  listeners.forEach((f) => f());
};
const subscribe = (f: () => void) => {
  listeners.add(f);
  return () => void listeners.delete(f);
};
export const useApp = () => useSyncExternalStore(subscribe, () => state);
export const useNet = () => useSyncExternalStore(net.subscribe, net.snapshot);

export let store: Store;
export let net: Net;

export function toast(text: string) {
  const t = { id: Date.now() + Math.random(), text };
  set({ toasts: [...state.toasts.slice(-2), t] });
  setTimeout(() => set({ toasts: state.toasts.filter((x) => x !== t) }), 4500);
}

/** Two tabs writing the same documents would drift apart, so only one is live at a time. */
export async function boot(steal = false) {
  if (!navigator.locks) return run();
  navigator.locks
    .request('m-chat', steal ? { steal: true } : { ifAvailable: true }, async (lock) => {
      if (!lock) return set({ phase: 'elsewhere' });
      await run();
      await new Promise(() => {});
    })
    .catch((e) => {
      if ((e as Error).name !== 'AbortError') throw e;
      net?.stop();
      set({ phase: 'elsewhere' });
    });
}

async function run() {
  const settings = { ...DEFAULTS, ...(await getKv<Partial<Settings>>('settings', {})) };
  const saved = await getKv<{ secret: string; profile: Person } | null>('me', null);
  set({ settings });
  if (saved) begin(createIdentity(unb64(saved.secret)), saved.profile);
  else set({ phase: 'welcome' });
}

function begin(me: Identity, profile: Person) {
  store = new Store(me, profile);
  net = new Net(me, store);
  net.onContact = (p) => toast(`${p.name} is now in your contacts`);
  store.onIncoming = (m) => void notify(m.by, preview(m), m.kind === 'mail' ? m.subj : undefined);
  net.start(state.settings);
  set({ phase: 'ready', profile });
  void acceptInvite();
}

export async function register(name: string, handle: string, team: string) {
  const me = createIdentity();
  const profile = cleanPerson({ id: me.id, name, handle, team });
  await setKv('me', { secret: b64(me.secret), profile });
  // Without this, a browser under storage pressure may delete the outbox.
  void navigator.storage?.persist?.();
  begin(me, profile);
}

export async function updateProfile(name: string, handle: string, team: string) {
  const saved = await getKv<{ secret: string; profile: Person } | null>('me', null);
  const profile = cleanPerson({ id: store.me.id, name, handle, team });
  await setKv('me', { ...saved, profile });
  store.profile = profile;
  net.sendProfile();
  set({ profile });
}

export async function saveSettings(p: Partial<Settings>) {
  const settings = { ...state.settings, ...p };
  await setKv('settings', settings);
  set({ settings });
  if ('relayUrl' in p || 'supabaseUrl' in p || 'supabaseKey' in p) net.configure(settings);
}

/* ---------- invites ---------- */

// The invite sits after '#', which browsers never send to the web server.
export const inviteLink = (p: Person) =>
  `${location.origin}${import.meta.env.BASE_URL}#/add/${b64(utf8(JSON.stringify([p.id, p.name, p.handle, p.team])))}`;

export function readInvite(text: string): Person | undefined {
  const code = text.trim().match(/(?:#\/add\/|^)([\w-]{40,})$/)?.[1];
  if (!code) return;
  try {
    const [id, name, handle, team] = JSON.parse(fromUtf8(unb64(code)));
    return isId(id) ? cleanPerson({ id, name, handle, team }) : undefined;
  } catch {
    return;
  }
}

export async function addPerson(p: Person): Promise<boolean> {
  if (p.id === store.me.id) {
    toast('That is your own invite. Send it to someone else.');
    return false;
  }
  const old = await db.contacts.get(p.id);
  await db.contacts.put({ addedAt: Date.now(), lastSeen: 0, ...(old ?? p), blocked: 0 });
  net.reach(p.id);
  return true;
}

export async function acceptInvite() {
  if (state.phase !== 'ready' || !location.hash.startsWith('#/add/')) return;
  const p = readInvite(location.hash);
  history.replaceState(null, '', '#/chats');
  window.dispatchEvent(new HashChangeEvent('hashchange'));
  if (!p) return toast('That invite link is incomplete. Ask for it again.');
  if (await addPerson(p)) location.hash = `#/chats/${await store.ensureDm(p)}`;
}

/* ---------- notifications ---------- */

async function notify(from: string, text: string, subject?: string) {
  if (!state.settings.notify || !document.hidden || Notification.permission !== 'granted') return;
  const name = (await db.contacts.get(from))?.name ?? 'M Chat';
  const reg = await navigator.serviceWorker?.getRegistration();
  await reg?.showNotification(subject ? `${name}: ${subject}` : name, {
    body: text, icon: `${import.meta.env.BASE_URL}icon-192.png`, tag: from,
  });
}
