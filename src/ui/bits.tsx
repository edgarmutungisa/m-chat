import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import QRCode from 'qrcode';
import { Check, CheckCheck, Clock, Download, FileText, LoaderCircle, X, type LucideIcon } from 'lucide-react';
import { db } from '../lib/db';
import { formatDuration, formatSize } from '../lib/media';
import type { Attachment, Contact, MessageRow, Person } from '../lib/types';
import { net, store, useNet } from '../core/app';
import { orderAgain } from '../core/files';

/* ---------- routing ---------- */

const hash = () => location.hash;
const onHash = (f: () => void) => {
  window.addEventListener('hashchange', f);
  return () => window.removeEventListener('hashchange', f);
};
export function useRoute(): [tab: string, id: string | undefined] {
  const h = useSyncExternalStore(onHash, hash);
  const [tab, ...rest] = h.replace(/^#\//, '').split('/');
  return [['mail', 'people'].includes(tab) ? tab : 'chats', rest.length ? rest.map(decodeURIComponent).join('/') : undefined];
}
export const go = (path: string) => {
  location.hash = '#/' + path;
};

/* ---------- people ---------- */

export const useContacts = (): Contact[] =>
  useLiveQuery(() => db.contacts.toArray().then((c) => c.sort((a, b) => a.name.localeCompare(b.name))), [], []);

export function useNames(people: Person[] = []): (id: string) => string {
  const contacts = useContacts();
  return (id) =>
    id === store.me.id ? 'You' : (contacts.find((c) => c.id === id) ?? people.find((p) => p.id === id))?.name ?? 'Someone';
}

const TONES = ['#1f6f78', '#8a4b2a', '#3f5fa8', '#7a3f73', '#4d6b2c', '#96562b', '#2c6b57', '#6a4aa0'];
export function Avatar({ name, id, size = 44, live }: { name: string; id: string; size?: number; live?: boolean }) {
  const tone = TONES[[...id].reduce((n, c) => (n * 31 + c.charCodeAt(0)) >>> 0, 7) % TONES.length];
  const initials = name.split(/\s+/).slice(0, 2).map((w) => [...w][0] ?? '').join('').toUpperCase();
  return (
    <span aria-hidden className="relative inline-flex shrink-0 items-center justify-center rounded-2xl font-bold text-white"
      style={{ width: size, height: size, background: tone, fontSize: size * 0.38 }}>
      {initials}
      {live && <span className="absolute -right-0.5 -bottom-0.5 size-3.5 rounded-full border-2 border-panel bg-[#2ea35f]" />}
    </span>
  );
}

export function PeoplePicker({ value, onChange, label, exclude = [] }: {
  value: string[]; onChange: (v: string[]) => void; label: string; exclude?: string[];
}) {
  const contacts = useContacts();
  const [q, setQ] = useState('');
  const [open, setOpen] = useState(false);
  const chosen = value.map((id) => contacts.find((c) => c.id === id)).filter(Boolean) as Contact[];
  const hits = contacts.filter((c) => !c.blocked && !exclude.includes(c.id) && !value.includes(c.id) && `${c.name} ${c.handle} ${c.team}`.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="relative" onBlur={(e) => !e.currentTarget.contains(e.relatedTarget) && setOpen(false)}>
      <div className="flex flex-wrap items-center gap-1.5">
        {chosen.map((c) => (
          <button key={c.id} type="button" onClick={() => onChange(value.filter((x) => x !== c.id))}
            className="inline-flex min-h-8 items-center gap-1 rounded-lg bg-mine px-2 text-sm font-medium" aria-label={`Remove ${c.name}`}>
            {c.name} <X size={14} />
          </button>
        ))}
        <input aria-label={label} value={q} onFocus={() => setOpen(true)} onChange={(e) => (setQ(e.target.value), setOpen(true))}
          placeholder={chosen.length ? '' : 'Name or handle'} className="min-w-28 flex-1 bg-transparent py-1.5 outline-none placeholder:text-muted" />
      </div>
      {open && (
        <ul className="absolute inset-x-0 z-10 mt-1 max-h-60 overflow-auto rounded-xl border border-line bg-panel shadow-lg">
          {hits.map((c) => (
            <li key={c.id}>
              <button type="button" className="row py-2" onClick={() => (onChange([...value, c.id]), setQ(''))}>
                <Avatar name={c.name} id={c.id} size={32} />
                <span className="min-w-0 truncate">{c.name} <span className="text-muted">{c.handle && '@' + c.handle}</span></span>
              </button>
            </li>
          ))}
          {!hits.length && <li className="px-4 py-3 text-sm text-muted">{contacts.length ? 'No one else matches.' : 'Add someone from the People tab first.'}</li>}
        </ul>
      )}
    </div>
  );
}

/* ---------- small pieces ---------- */

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const d = ref.current!;
    if (!d.open) d.showModal();
  }, []);
  return (
    <dialog ref={ref} aria-label={title} onCancel={(e) => (e.preventDefault(), onClose())}
      onClick={(e) => e.target === ref.current && onClose()}
      className="w-[min(30rem,calc(100vw-1.5rem))] rounded-3xl bg-panel text-ink shadow-2xl">
      <div className="flex max-h-[calc(100dvh-3rem)] flex-col">
        <div className="flex items-center justify-between pt-3 pr-3 pl-5">
          <h2 className="text-lg font-bold">{title}</h2>
          <button type="button" className="icon-btn" aria-label="Close" onClick={onClose}><X size={20} /></button>
        </div>
        <div className="overflow-auto px-5 pt-2 pb-6">{children}</div>
      </div>
    </dialog>
  );
}

export function Empty({ icon: Icon, title, children }: { icon: LucideIcon; title: string; children?: ReactNode }) {
  return (
    <div className="mx-auto flex max-w-sm flex-col items-center gap-3 px-6 py-16 text-center">
      <Icon size={36} strokeWidth={1.6} className="text-muted" aria-hidden />
      <h2 className="text-lg font-bold">{title}</h2>
      <div className="text-muted">{children}</div>
    </div>
  );
}

const STATUS = [
  [Clock, 'Queued on this device'],
  [Check, 'Sent'],
  [CheckCheck, 'Delivered'],
  [CheckCheck, 'Read'],
] as const;
export function Ticks({ status }: { status: MessageRow['status'] }) {
  const [Icon, label] = STATUS[status];
  return <Icon size={16} role="img" aria-label={label} data-status={status} className={status === 3 ? 'text-read' : 'text-muted'} />;
}

export function when(ts: number): string {
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) return clock(ts);
  const sameYear = d.getFullYear() === now.getFullYear();
  return d.toLocaleDateString([], { day: 'numeric', month: 'short', ...(sameYear ? {} : { year: 'numeric' }) });
}
export const clock = (ts: number) => new Date(ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

export function Qr({ text, label }: { text: string; label: string }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    void QRCode.toCanvas(ref.current!, text, { errorCorrectionLevel: 'L', margin: 3, width: 640, color: { dark: '#0c1f30', light: '#ffffff' } })
      .then(() => ref.current?.removeAttribute('style'));
  }, [text]);
  return <canvas ref={ref} role="img" aria-label={label} className="mx-auto aspect-square w-full max-w-80 rounded-2xl border border-line" />;
}

/* ---------- attachments ---------- */

export function useBlobUrl(hash: string) {
  const row = useLiveQuery(() => db.blobs.get(hash), [hash]);
  const [url, setUrl] = useState<string>();
  const blob = row?.blob;
  useEffect(() => {
    if (!blob) return setUrl(undefined);
    const u = URL.createObjectURL(blob);
    setUrl(u);
    return () => URL.revokeObjectURL(u);
  }, [blob]);
  return url;
}

export function AttachmentView({ a, onRemove }: { a: Attachment; onRemove?: () => void }) {
  const url = useBlobUrl(a.hash);
  const online = Object.keys(useNet().peers).length > 0;
  const coming = useLiveQuery(async () => !!(await db.wants.get(a.hash)) || !!(await db.blobs.get(a.hash)), [a.hash], true);
  const remove = onRemove && (
    <button type="button" className="icon-btn" aria-label={`Remove ${a.name}`} onClick={onRemove}><X size={16} /></button>
  );
  if (!url && !coming) {
    const again = async () => (await orderAgain(a.hash)) && net.retryBlob(a.hash);
    return (
      <div className="flex items-center gap-2 rounded-xl bg-current/5 px-3 py-2 text-sm">
        <FileText size={18} className="shrink-0" aria-hidden />
        <span className="min-w-0 flex-1">
          <span className="block truncate">{a.name}</span>
          <span className="block text-muted">Not on this device ({formatSize(a.size)})</span>
        </span>
        {remove || <button type="button" className="min-h-9 shrink-0 font-semibold underline" onClick={() => void again()}>Get it again</button>}
      </div>
    );
  }
  if (!url) {
    return (
      <div className="flex items-center gap-2 rounded-xl bg-current/5 px-3 py-2 text-sm">
        <LoaderCircle size={18} className={online ? 'animate-spin' : ''} aria-hidden />
        <span className="min-w-0 truncate">{a.name} ({formatSize(a.size)}). {online ? 'Receiving' : 'Arrives when you reconnect'}</span>
        {remove}
      </div>
    );
  }
  if (a.kind === 'image' && a.mime.startsWith('image/')) {
    return (
      <div className="flex items-start gap-1">
        <a href={url} download={a.name} title={`Save ${a.name}`}>
          <img src={url} alt={a.name} className="max-h-72 max-w-full rounded-xl object-contain" />
        </a>
        {remove}
      </div>
    );
  }
  if (a.kind === 'voice') {
    return (
      <div className="flex items-center gap-2">
        <audio controls preload="metadata" src={url} aria-label="Voice note" className="h-10 w-56 max-w-full" />
        <span className="text-xs text-muted tabular-nums">{formatDuration(a.dur ?? 0)}</span>
        {remove}
      </div>
    );
  }
  return (
    <div className="flex items-center gap-1">
      <a href={url} download={a.name} className="flex min-w-0 items-center gap-2.5 rounded-xl border border-line px-3 py-2">
        <FileText size={22} aria-hidden className="shrink-0" />
        <span className="min-w-0">
          <span className="block truncate font-medium">{a.name}</span>
          <span className="block text-xs text-muted">{formatSize(a.size)}</span>
        </span>
        <Download size={18} aria-hidden className="shrink-0 text-muted" />
      </a>
      {remove}
    </div>
  );
}
