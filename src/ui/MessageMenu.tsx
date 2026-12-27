import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { Copy, FileX2, Forward, Reply, Search, Trash2, type LucideIcon } from 'lucide-react';
import { store, toast } from '../core/app';
import { deleteFiles, stillNeeded } from '../core/files';
import { db } from '../lib/db';
import type { MessageRow } from '../lib/types';
import { Avatar, Modal, useContacts } from './bits';
import { copy } from './Pair';

const EMOJI = ['👍', '❤️', '😂', '😮', '😢', '🙏'];
const HOLD = 450;

/** Press and hold, or right-click, opens the menu. A scroll or a drag does not. */
export function useHold(open: () => void) {
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const start = useRef({ x: 0, y: 0 });
  const held = useRef(false);
  const cancel = () => clearTimeout(timer.current);
  useEffect(() => cancel, []);
  const fire = () => {
    cancel();
    if (held.current) return;
    held.current = true;
    navigator.vibrate?.(15);
    open();
  };
  return {
    onPointerDown: (e: React.PointerEvent) => {
      held.current = false;
      if (e.pointerType === 'mouse') return;
      start.current = { x: e.clientX, y: e.clientY };
      cancel();
      timer.current = setTimeout(fire, HOLD);
    },
    onPointerMove: (e: React.PointerEvent) => {
      if (Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) > 10) cancel();
    },
    onPointerUp: cancel,
    onPointerCancel: cancel,
    onContextMenu: (e: React.MouseEvent) => {
      // With text selected, the browser's own menu is the useful one.
      if (getSelection()?.toString()) return;
      e.preventDefault();
      fire();
    },
    // Letting go after a hold must not also open the photo underneath.
    onClickCapture: (e: React.MouseEvent) => {
      if (!held.current) return;
      held.current = false;
      e.preventDefault();
      e.stopPropagation();
    },
  };
}

function Item({ icon: Icon, danger, onClick, children }: { icon: LucideIcon; danger?: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button type="button" className={`flex min-h-12 w-full items-center gap-3 px-4 text-left hover:bg-sunk focus-visible:bg-sunk ${danger ? 'text-danger' : ''}`} onClick={onClick}>
      <Icon size={20} aria-hidden /> {children}
    </button>
  );
}

export function MessageMenu({ m, at, onReply, onForward, onClose }: {
  m: MessageRow; at: DOMRect; onReply: () => void; onForward: () => void; onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const opened = useRef(Date.now());
  const [asking, setAsking] = useState(!!m.gone);
  const saved = useLiveQuery(async () => (await db.blobs.bulkGet(m.hashes)).filter(Boolean).length, [m.id], 0);

  useLayoutEffect(() => {
    const d = ref.current!;
    if (!d.open) d.showModal();
    const { width, height } = d.getBoundingClientRect();
    const fit = (v: number, max: number) => Math.max(8, Math.min(v, max - 8));
    const below = at.bottom + 6;
    const top = below + height < innerHeight - 8 ? below : at.top - height - 6;
    d.style.left = fit(m.mine ? at.right - width : at.left, innerWidth - width) + 'px';
    d.style.top = fit(top, innerHeight - height) + 'px';
  }, [asking, saved]);

  const done = (f: () => unknown) => () => {
    onClose();
    void f();
  };
  const forward = () => {
    if (saved < m.hashes.length) return toast('That file isn’t on this device. Tap “Get it again” first.');
    onForward();
  };
  const dropFile = async () => {
    if ((await stillNeeded(m)).length && !confirm('Someone may not have received this file from you yet. If this is the only copy, it will be gone for good. Delete it?')) return;
    await deleteFiles(m.hashes);
    toast('File deleted from this device.');
  };

  return (
    <dialog ref={ref} aria-label="Message options" onCancel={(e) => (e.preventDefault(), onClose())}
      onClick={(e) => e.target === ref.current && Date.now() - opened.current > 350 && onClose()}
      style={{ margin: 0 }} className="menu rise w-72 max-w-[calc(100vw-1rem)] overflow-hidden rounded-2xl bg-panel text-ink shadow-2xl">
      {asking ? (
        <div className="py-1">
          <p className="px-4 pt-3 pb-2 font-bold">Delete {m.gone ? 'this note' : 'message'}?</p>
          {!!m.mine && !m.gone && <Item icon={Trash2} danger onClick={done(() => store.deleteForAll(m))}>Delete for everyone</Item>}
          <Item icon={Trash2} danger onClick={done(() => store.hide(m.id))}>Delete for me</Item>
          <button type="button" className="min-h-12 w-full px-4 text-left hover:bg-sunk" onClick={onClose}>Cancel</button>
          {!!m.mine && !m.gone && <p className="border-t border-line px-4 py-2 text-sm text-muted">People who are offline see it until they next connect.</p>}
        </div>
      ) : (
        <>
          <div className="flex justify-between border-b border-line px-1.5 py-1">
            {EMOJI.map((e) => (
              <button key={e} type="button" className="icon-btn size-11 text-xl" aria-label={`React ${e}`} onClick={done(() => store.react(m.doc, m.id, e))}>{e}</button>
            ))}
          </div>
          <div className="py-1">
            <Item icon={Reply} onClick={done(onReply)}>Reply</Item>
            <Item icon={Forward} onClick={done(forward)}>Forward</Item>
            {m.text && <Item icon={Copy} onClick={done(() => copy(m.text, 'Copied'))}>Copy</Item>}
            {saved > 0 && <Item icon={FileX2} onClick={done(dropFile)}>Delete file from this device</Item>}
            <Item icon={Trash2} danger onClick={() => setAsking(true)}>Delete</Item>
          </div>
        </>
      )}
    </dialog>
  );
}

export function ForwardDialog({ m, onClose }: { m: MessageRow; onClose: () => void }) {
  const contacts = useContacts();
  const groups = useLiveQuery(() => db.convs.where('kind').equals('grp').and((c) => c.memberIds.includes(store.me.id)).toArray(), [], []);
  const [q, setQ] = useState('');
  const [to, setTo] = useState<string[]>([]);
  const all = [...groups.map((g) => ({ id: g.id, name: g.title, note: 'Group' })),
    ...contacts.filter((c) => !c.blocked).map((c) => ({ id: c.id, name: c.name, note: c.handle && '@' + c.handle }))];
  const shown = all.filter((x) => `${x.name} ${x.note}`.toLowerCase().includes(q.trim().toLowerCase()));

  const send = async () => {
    const chosen = to;
    onClose();
    for (const id of chosen) {
      const c = contacts.find((x) => x.id === id);
      await store.forward(m, c ? await store.ensureDm(c) : id);
    }
    toast(chosen.length === 1 ? `Forwarded to ${all.find((x) => x.id === chosen[0])?.name}.` : `Forwarded to ${chosen.length} chats.`);
  };

  return (
    <Modal title="Forward to" onClose={onClose}>
      <label className="field flex items-center gap-2 py-0">
        <Search size={18} aria-hidden className="text-muted" />
        <input className="min-h-11 w-full bg-transparent outline-none" aria-label="Search people and groups" placeholder="Search" value={q} onChange={(e) => setQ(e.target.value)} />
      </label>
      <ul className="my-3 divide-y divide-line">
        {shown.map((x) => (
          <li key={x.id}>
            <label className="flex min-h-14 items-center gap-3 px-1">
              <input type="checkbox" className="size-5" checked={to.includes(x.id)} onChange={() => setTo(to.includes(x.id) ? to.filter((i) => i !== x.id) : [...to, x.id])} />
              <Avatar name={x.name} id={x.id} size={36} />
              <span className="min-w-0 flex-1 truncate">{x.name} <span className="text-muted">{x.note}</span></span>
            </label>
          </li>
        ))}
        {!shown.length && <li className="py-6 text-center text-muted">No one matches.</li>}
      </ul>
      <button type="button" className="btn-main sticky bottom-0 w-full" disabled={!to.length} onClick={() => void send()}>
        <Forward size={18} aria-hidden /> Forward{to.length > 1 ? ` to ${to.length}` : ''}
      </button>
    </Modal>
  );
}
