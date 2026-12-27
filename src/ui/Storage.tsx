import { useEffect, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { FileText, HardDrive, Mic, Trash2 } from 'lucide-react';
import { deleteFiles, savedFiles, type SavedFile } from '../core/files';
import { store, toast } from '../core/app';
import { db } from '../lib/db';
import { formatSize } from '../lib/media';
import { Modal, useBlobUrl, useNames, when } from './bits';

const PAGE = 30;
const DAY = 864e5;
const AGES = [
  [0, 'Any age'],
  [30, 'Older than a month'],
  [90, 'Older than 3 months'],
  [365, 'Older than a year'],
] as const;

export function StorageSection() {
  const [open, setOpen] = useState(false);
  return (
    <section className="space-y-2">
      <h3 className="font-semibold">Storage</h3>
      <button type="button" className="btn-soft w-full" onClick={() => setOpen(true)}><HardDrive size={18} aria-hidden /> Space used and old files</button>
      {open && <StorageDialog onClose={() => setOpen(false)} />}
    </section>
  );
}

function StorageDialog({ onClose }: { onClose: () => void }) {
  const data = useLiveQuery(savedFiles, []);
  const convs = useLiveQuery(() => db.convs.toArray(), []);
  const names = useNames();
  const [space, setSpace] = useState<{ used: number; safe: boolean }>();
  const [age, setAge] = useState(0);
  const [order, setOrder] = useState<'size' | 'at'>('size');
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const [limit, setLimit] = useState(PAGE);

  useEffect(() => {
    void (async () => {
      const used = (await navigator.storage?.estimate?.())?.usage ?? 0;
      setSpace({ used, safe: (await navigator.storage?.persisted?.()) ?? false });
    })();
  }, [data]);

  if (!data) return null;
  const shown = data.files
    .filter((f) => !age || f.at < Date.now() - age * DAY)
    .sort((a, b) => (order === 'size' ? b.size - a.size : a.at - b.at));
  const chosen = shown.filter((f) => picked.has(f.hash));
  const size = chosen.reduce((n, f) => n + f.size, 0);
  // Files someone may still need are only ever chosen one by one.
  const easy = shown.filter((f) => !f.needed);
  const all = easy.length > 0 && easy.every((f) => picked.has(f.hash));

  const place = (f: SavedFile) => {
    const c = convs?.find((x) => x.id === f.doc);
    if (!c) return '';
    if (c.kind === 'mail') return 'Mail';
    return c.kind === 'grp' ? c.title : names(c.memberIds.find((id) => id !== store.me.id) ?? '');
  };
  const toggle = (hash: string) => {
    const next = new Set(picked);
    if (!next.delete(hash)) next.add(hash);
    setPicked(next);
  };
  const remove = async () => {
    const risky = chosen.filter((f) => f.needed).length;
    const text = `Delete ${count(chosen.length)} (${formatSize(size)}) from this device? Your messages stay.`
      + (risky ? `\n\n${risky === 1 ? 'One was' : `${risky} were`} sent by you, and someone may not have received ${risky === 1 ? 'it' : 'them'} yet. If this is the only copy, it will be gone for good.` : '');
    if (!confirm(text)) return;
    await deleteFiles(chosen.map((f) => f.hash));
    setPicked(new Set());
    toast(`Deleted ${count(chosen.length)}.`);
  };

  return (
    <Modal title="Storage" onClose={onClose}>
      <dl className="grid grid-cols-2 gap-2">
        <div className="rounded-xl bg-sunk p-3">
          <dt className="text-sm text-muted">Photos and files</dt>
          <dd className="text-xl font-bold" data-testid="files-total">{formatSize(data.total)}</dd>
        </div>
        <div className="rounded-xl bg-sunk p-3">
          <dt className="text-sm text-muted">All of M Chat</dt>
          <dd className="text-xl font-bold">{space ? `About ${formatSize(Math.max(space.used, data.total))}` : '…'}</dd>
        </div>
      </dl>
      {space && !space.safe && (
        <p className="mt-3 text-sm text-muted">Your browser may erase M Chat’s data if this device runs very low on space. Installing the app and keeping some space free makes that less likely.</p>
      )}

      {data.files.length === 0 ? <p className="py-8 text-center text-muted">No photos or files to delete.</p> : (
        <>
          <div className="mt-4 grid grid-cols-2 gap-2">
            <select className="field" aria-label="Age" value={age} onChange={(e) => (setAge(Number(e.target.value)), setPicked(new Set()), setLimit(PAGE))}>
              {AGES.map(([d, label]) => <option key={d} value={d}>{label}</option>)}
            </select>
            <select className="field" aria-label="Order" value={order} onChange={(e) => setOrder(e.target.value as 'size' | 'at')}>
              <option value="size">Largest first</option>
              <option value="at">Oldest first</option>
            </select>
          </div>
          {shown.length === 0 ? <p className="py-8 text-center text-muted">Nothing that old.</p> : (
            <>
              <label className="mt-2 flex min-h-11 items-center gap-3 px-1">
                <input type="checkbox" className="size-5" checked={all} disabled={!easy.length}
                  onChange={() => setPicked(new Set(all ? [] : easy.map((f) => f.hash)))} />
                <span className="font-semibold">Select {easy.length === shown.length ? 'all' : 'all that are safe to delete'} ({easy.length})</span>
              </label>
              <ul className="divide-y divide-line rounded-xl border border-line">
                {shown.slice(0, limit).map((f) => (
                  <li key={f.hash}>
                    <label className="flex min-h-14 items-center gap-3 px-3 py-2">
                      <input type="checkbox" className="size-5 shrink-0" checked={picked.has(f.hash)} onChange={() => toggle(f.hash)} />
                      <Thumb f={f} />
                      <span className="min-w-0 flex-1">
                        <span className="block truncate">{f.name}</span>
                        <span className="block truncate text-sm text-muted">{[place(f), f.at ? when(f.at) : ''].filter(Boolean).join(', ')}</span>
                        {f.needed && <span className="block text-sm font-medium text-danger">Someone may not have it yet</span>}
                      </span>
                      <span className="shrink-0 text-sm text-muted tabular-nums">{formatSize(f.size)}</span>
                    </label>
                  </li>
                ))}
              </ul>
              {shown.length > limit && <button type="button" className="btn-soft mt-2 w-full" onClick={() => setLimit(limit + PAGE)}>Show more</button>}
            </>
          )}
          <div className="sticky bottom-0 -mx-5 mt-3 bg-panel px-5 pt-3">
            <button type="button" className="btn-main w-full" disabled={!chosen.length} onClick={() => void remove()}>
              <Trash2 size={18} aria-hidden /> {chosen.length ? `Delete ${count(chosen.length)} (${formatSize(size)})` : 'Choose what to delete'}
            </button>
            <p className="mt-2 text-sm text-muted">Only this device is affected. Your other devices and the people you chat with keep their copies.</p>
          </div>
        </>
      )}
    </Modal>
  );
}

const count = (n: number) => (n === 1 ? '1 file' : `${n} files`);

function Thumb({ f }: { f: SavedFile }) {
  if (f.kind === 'image') return <Picture hash={f.hash} />;
  const Icon = f.kind === 'voice' ? Mic : FileText;
  return <span className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-sunk text-muted"><Icon size={18} aria-hidden /></span>;
}
function Picture({ hash }: { hash: string }) {
  const url = useBlobUrl(hash);
  return url ? <img src={url} alt="" loading="lazy" decoding="async" className="size-10 shrink-0 rounded-lg object-cover" /> : <span className="size-10 shrink-0 rounded-lg bg-sunk" />;
}
