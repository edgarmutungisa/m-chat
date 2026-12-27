import { useSyncExternalStore } from 'react';
import { b64, fromUtf8, unb64, utf8 } from '../lib/bytes';
import { createIdentity, isId, type Identity } from '../lib/crypto';
import { db, getKv, setKv } from '../lib/db';
import type { Person, Settings } from '../lib/types';
import { lookupHandle, SERVER, type Joined } from './mailbox';
import { Net, type HandleState } from './net';
import * as Y from 'yjs';
import { selfId } from '../lib/crypto';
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
  handleState: HandleState;
}
interface Saved {
  secret: string;
  profile: Person;
  slot?: number;
}

const DEFAULTS: Settings = {
  relayUrl: '',
  supabaseUrl: import.meta.env.VITE_SUPABASE_URL ?? '',
  supabaseKey: import.meta.env.VITE_SUPABASE_ANON_KEY ?? '',
  notify: false,
};

let state: AppState = { phase: 'loading', toasts: [], settings: DEFAULTS, handleState: '' };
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
  const saved = await getKv<Saved | null>('me', null);
  set({ settings });
  if (saved) begin(createIdentity(unb64(saved.secret)), saved.profile, saved.slot ?? 0, await getKv<number[]>('slots', []));
  else set({ phase: 'welcome' });
}

function begin(me: Identity, profile: Person, slot: number, slots: number[]) {
  store = new Store(me, profile);
  net = new Net(me, store, slot, slots);
  net.onHandle = (handleState) => set({ handleState });
  net.onGone = () => void removeThisDevice();
  // Another of my devices may have changed my name.
  store.onProfile = (p) => {
    if (JSON.stringify(p) === JSON.stringify(state.profile)) return;
    set({ profile: p });
    void saveProfile(p).then(() => net.sendProfile());
  };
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
  begin(me, profile, 0, []);
  void store.nameDevice(0, deviceLabel());
}

/** Null means free, a string means taken, undefined means there is no way to tell right now. */
export const handleOwner = (handle: string) => lookupHandle(handle.replace(/^@/, ''));
export const hasServer = !!SERVER;

/** Turns this new device into one more device of an existing account. */
export async function adopt(j: Joined, snapshot?: Uint8Array) {
  const me = createIdentity(unb64(j.secret));
  let profile = cleanPerson({ ...j.profile, id: me.id });
  if (snapshot) {
    // The snapshot is the same document my devices share, so it merges like any update.
    const doc = new Y.Doc();
    Y.applyUpdate(doc, snapshot);
    const p = doc.getMap('p').get('me');
    if (Array.isArray(p)) profile = cleanPerson({ id: me.id, name: p[0], handle: p[1], team: p[2] });
    await db.updates.add({ doc: selfId(me.id), u: snapshot });
  }
  await setKv('me', { secret: j.secret, profile, slot: j.slot } satisfies Saved);
  void navigator.storage?.persist?.();
  begin(me, profile, j.slot, [j.slot]);
  await store.openSelf();
  void store.nameDevice(j.slot, deviceLabel());
}

/** This device was removed from the account, so nothing of it may stay here. */
export async function removeThisDevice() {
  net.stop();
  await db.delete();
  location.hash = '';
  location.reload();
}

async function saveProfile(profile: Person) {
  const saved = await getKv<Saved | null>('me', null);
  if (saved) await setKv('me', { ...saved, profile });
}

export async function updateProfile(name: string, handle: string, team: string) {
  const profile = cleanPerson({ id: store.me.id, name, handle, team });
  const moved = profile.handle.toLowerCase() !== store.profile.handle.toLowerCase() || state.handleState === 'taken';
  store.profile = profile;
  set({ profile });
  await saveProfile(profile);
  await store.putProfile(profile);
  net.sendProfile();
  if (moved) await net.claimHandle();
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
  await store.putContact({ ...(old ?? p), blocked: 0 });
  net.reach(p.id);
  return true;
}

export async function addByHandle(text: string): Promise<Person | undefined> {
  const handle = text.trim().replace(/^@/, '');
  const id = await handleOwner(handle);
  if (id === undefined) return void toast('Couldn’t look that up. Check your internet connection.');
  if (!isId(id)) return void toast(`Nobody uses @${handle}.`);
  // Their real name arrives with their first reply or connection.
  const p = (await db.contacts.get(id)) ?? cleanPerson({ id, name: handle, handle });
  return (await addPerson(p)) ? p : undefined;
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

function deviceLabel(): string {
  const ua = navigator.userAgent;
  const os = [['iPhone', 'iPhone'], ['iPad', 'iPad'], ['Android', 'Android'], ['Windows', 'Windows'], ['Mac', 'Mac'], ['CrOS', 'Chromebook']].find(([k]) => ua.includes(k));
  const app = [['Edg/', 'Edge'], ['Firefox/', 'Firefox'], ['Chrome/', 'Chrome']].find(([k]) => ua.includes(k));
  return `${os?.[1] ?? 'Linux'}, ${app?.[1] ?? 'Safari'}`;
}
