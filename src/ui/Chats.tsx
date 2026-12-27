import { useEffect, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { ArrowLeft, Ban, Forward, LogOut, MessageCircle, Mic, Paperclip, SendHorizontal, SmilePlus, Trash2, UserPlus, Users, X } from 'lucide-react';
import { db } from '../lib/db';
import { compressImage, formatDuration, MAX_FILE, record, type Recording } from '../lib/media';
import type { Attachment, Conv, MessageRow, Person } from '../lib/types';
import { store, toast, useNet } from '../core/app';
import { preview } from '../core/store';
import { AttachmentView, Avatar, clock, Empty, go, Modal, PeoplePicker, Ticks, useNames, when } from './bits';
import { ForwardDialog, MessageMenu, useHold } from './MessageMenu';

const PAGE = 80;

export async function attach(files: FileList | null): Promise<Attachment[]> {
  const out: Attachment[] = [];
  for (const f of files ?? []) {
    const isImage = f.type.startsWith('image/');
    const blob = isImage ? await compressImage(f) : f;
    if (blob.size > MAX_FILE) {
      toast(`${f.name} is over 25 MB, so it was left out.`);
      continue;
    }
    const name = isImage && blob !== f ? f.name.replace(/\.\w+$/, '') + '.jpg' : f.name;
    out.push(await store.addBlob(blob, name, isImage ? 'image' : 'file'));
  }
  return out;
}

const other = (c: Conv) => c.people.find((p) => p.id !== store.me.id);

export function Chats({ id }: { id?: string }) {
  const [creating, setCreating] = useState(false);
  const convs = useLiveQuery(async () => {
    const rows = await db.convs.where('kind').anyOf('dm', 'grp').toArray();
    const mine = rows.filter((c) => (c.kind === 'dm' ? c.lastAt > 0 : c.memberIds.includes(store.me.id)));
    const unread = await Promise.all(mine.map((c) => db.messages.where('[doc+unread]').equals([c.id, 1]).count()));
    return mine.map((c, i) => ({ ...c, unread: unread[i] })).sort((a, b) => b.lastAt - a.lastAt);
  }, []);
  const names = useNames();
  const { peers } = useNet();

  return (
    <div className="flex h-full">
      <section aria-label="Chat list" className={`${id ? 'hidden md:flex' : 'flex'} w-full flex-col bg-panel md:w-80 md:border-r md:border-line`}>
        <div className="flex items-center justify-between py-2 pr-2 pl-4">
          <h1 className="text-xl font-bold">Chats</h1>
          <button className="icon-btn" aria-label="New group" title="New group" onClick={() => setCreating(true)}><Users size={20} /></button>
        </div>
        <div className="flex-1 overflow-auto">
          {convs?.map((c) => {
            const p = other(c);
            const name = c.kind === 'dm' ? names(p?.id ?? '') : c.title;
            return (
              <button key={c.id} onClick={() => go('chats/' + c.id)} aria-current={id === c.id || undefined} className={`row ${id === c.id ? 'bg-sunk' : ''}`}>
                <Avatar name={name} id={p && c.kind === 'dm' ? p.id : c.id} live={c.kind === 'dm' && !!p && p.id in peers} />
                <span className="min-w-0 flex-1">
                  <span className="flex justify-between gap-2">
                    <b className="truncate">{name}</b>
                    <span className="shrink-0 text-xs text-muted">{c.lastAt ? when(c.lastAt) : ''}</span>
                  </span>
                  <span className="flex justify-between gap-2">
                    <span className="truncate text-sm text-muted">
                      {c.lastText ? `${c.lastBy === store.me.id ? 'You: ' : c.kind === 'grp' ? names(c.lastBy) + ': ' : ''}${c.lastText}` : 'No messages yet'}
                    </span>
                    {c.unread > 0 && <span className="min-w-5 shrink-0 rounded-full bg-read px-1.5 text-center text-xs leading-5 font-semibold text-white dark:text-[#0b1824]">{c.unread}</span>}
                  </span>
                </span>
              </button>
            );
          })}
          {convs?.length === 0 && (
            <Empty icon={MessageCircle} title="No chats yet">
              <p className="mb-4">Invite someone with a link, or pair with a phone next to you.</p>
              <button className="btn-main" onClick={() => go('people')}>Add someone</button>
            </Empty>
          )}
        </div>
      </section>
      <div className={`${id ? 'flex' : 'hidden md:flex'} min-w-0 flex-1 flex-col`}>
        {id ? <ChatView key={id} id={id} /> : <Empty icon={MessageCircle} title="Pick a chat to read it here" />}
      </div>
      {creating && <GroupDialog onClose={() => setCreating(false)} />}
    </div>
  );
}

function GroupDialog({ onClose, conv }: { onClose: () => void; conv?: Conv }) {
  const [title, setTitle] = useState('');
  const [ids, setIds] = useState<string[]>([]);
  const submit = async () => {
    const people = (await db.contacts.bulkGet(ids)).filter(Boolean) as Person[];
    if (conv) await store.addToGroup(conv.id, people);
    else go('chats/' + (await store.createGroup(title.trim(), people)));
    onClose();
  };
  return (
    <Modal title={conv ? 'Add people' : 'New group'} onClose={onClose}>
      <form className="space-y-4 pb-40" onSubmit={(e) => (e.preventDefault(), void submit())}>
        {!conv && (
          <label className="block"><span className="mb-1 block font-semibold">Group name</span>
            <input className="field" required maxLength={80} value={title} onChange={(e) => setTitle(e.target.value)} /></label>
        )}
        <div><span className="mb-1 block font-semibold">People</span>
          <div className="field"><PeoplePicker label="Add people" value={ids} onChange={setIds} exclude={conv?.memberIds} /></div></div>
        <button className="btn-main w-full" disabled={!ids.length || (!conv && !title.trim())}>{conv ? 'Add to group' : 'Create group'}</button>
      </form>
    </Modal>
  );
}

function ChatView({ id }: { id: string }) {
  const conv = useLiveQuery(() => db.convs.get(id), [id]);
  const [limit, setLimit] = useState(PAGE);
  const rows = useLiveQuery(
    () => db.messages.where('[doc+at]').between([id, 0], [id, Infinity]).reverse().limit(limit).toArray().then((r) => r.reverse()),
    [id, limit],
  );
  const messages = useMemo(() => rows?.filter((m) => m.gone !== 'me'), [rows]);
  const [reply, setReply] = useState<MessageRow>();
  const [menu, setMenu] = useState<{ m: MessageRow; at: DOMRect }>();
  const [forwarding, setForwarding] = useState<MessageRow>();
  const [adding, setAdding] = useState(false);
  const names = useNames(conv?.people);
  const { peers, server } = useNet();
  const end = useRef<HTMLDivElement>(null);
  const lastId = messages?.at(-1)?.id;

  useEffect(() => {
    // Recent browsers return a promise here, which React would take for a cleanup function.
    void end.current?.scrollIntoView({ block: 'end' });
  }, [lastId]);
  useEffect(() => {
    const read = () => !document.hidden && void store.markRead(id);
    read();
    document.addEventListener('visibilitychange', read);
    return () => document.removeEventListener('visibilitychange', read);
  }, [id, lastId]);

  const byId = useMemo(() => new Map(messages?.map((m) => [m.id, m])), [messages]);
  if (!conv) return null;
  const p = other(conv);
  const group = conv.kind === 'grp';
  const name = group ? conv.title : names(p?.id ?? '');
  const live = conv.memberIds.filter((x) => x in peers).length;

  return (
    <>
      <div className="flex items-center gap-2 border-b border-line bg-panel px-2 py-1.5">
        <button className="icon-btn md:hidden" aria-label="Back to chats" onClick={() => go('chats')}><ArrowLeft size={22} /></button>
        <Avatar name={name} id={group ? id : p?.id ?? id} size={38} live={!group && live > 0} />
        <div className="min-w-0 flex-1">
          <h1 className="truncate leading-tight font-bold">{name}</h1>
          <p className="truncate text-sm text-muted">
            {group ? `${conv.people.length} people, ${live} connected` : live ? 'Connected now' : server ? 'Not connected, will get it when they open M Chat' : 'Not connected, delivers later'}
          </p>
        </div>
        {group && (
          <>
            <button className="icon-btn" aria-label="Add people" title="Add people" onClick={() => setAdding(true)}><UserPlus size={20} /></button>
            <button className="icon-btn" aria-label="Leave group" title="Leave group" onClick={() => {
              if (confirm(`Leave ${conv.title}?`)) void store.leaveGroup(id).then(() => go('chats'));
            }}><LogOut size={20} /></button>
          </>
        )}
      </div>
      <div className="flex-1 overflow-auto px-3 py-4" data-testid="messages">
        {rows && rows.length >= limit && (
          <button className="btn-soft mx-auto mb-3 flex" onClick={() => setLimit(limit + PAGE)}>Show earlier messages</button>
        )}
        {messages?.map((m, i) => {
          const prev = messages[i - 1];
          const newDay = !prev || new Date(prev.at).toDateString() !== new Date(m.at).toDateString();
          return (
            <div key={m.id}>
              {newDay && <p className="my-3 text-center text-sm font-medium text-muted">{new Date(m.at).toLocaleDateString([], { weekday: 'long', day: 'numeric', month: 'long' })}</p>}
              <Bubble m={m} author={group && !m.mine && prev?.by !== m.by ? names(m.by) : ''} names={names}
                quoted={m.reply ? byId.get(m.reply) : undefined} active={menu?.m.id === m.id} onMenu={(at) => setMenu({ m, at })} />
            </div>
          );
        })}
        <div ref={end} />
      </div>
      <Composer id={id} reply={reply} replyName={reply ? names(reply.by) : ''} clearReply={() => setReply(undefined)} />
      {menu && <MessageMenu key={menu.m.id} m={menu.m} at={menu.at} onReply={() => setReply(menu.m)} onForward={() => setForwarding(menu.m)} onClose={() => setMenu(undefined)} />}
      {forwarding && <ForwardDialog m={forwarding} onClose={() => setForwarding(undefined)} />}
      {adding && <GroupDialog conv={conv} onClose={() => setAdding(false)} />}
    </>
  );
}

function Bubble({ m, author, quoted, names, active, onMenu }: {
  m: MessageRow; author: string; quoted?: MessageRow; names: (id: string) => string; active: boolean; onMenu: (at: DOMRect) => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const open = () => onMenu(box.current!.getBoundingClientRect());
  const hold = useHold(open);
  const counts = Object.entries(m.reactions).reduce<Record<string, string[]>>((o, [who, e]) => ({ ...o, [e]: [...(o[e] ?? []), names(who)] }), {});
  return (
    <div className={`group mb-1.5 flex flex-col ${m.mine ? 'items-end' : 'items-start'}`} data-msg={m.id}>
      <div className={`flex max-w-[88%] items-center gap-1 md:max-w-[70%] ${m.mine ? 'flex-row-reverse' : ''}`}>
        <div ref={box} {...hold} className={`bubble min-w-0 rounded-2xl px-3 py-2 shadow-xs ${m.mine ? 'rounded-br-md bg-mine' : 'rounded-bl-md bg-theirs'} ${active ? 'outline-2 outline-accent' : ''}`}>
          {author && <p className="text-sm font-bold">{author}</p>}
          {m.fwd && !m.gone && <p className="flex items-center gap-1 text-xs text-muted italic"><Forward size={14} aria-hidden /> Forwarded</p>}
          {m.gone && <p className="flex items-center gap-1.5 text-muted italic"><Ban size={16} aria-hidden /> {m.mine ? 'You deleted this message' : 'This message was deleted'}</p>}
          {m.reply && (
            <p className="mb-1 truncate rounded-lg bg-current/8 px-2 py-1 text-sm">
              {quoted ? <><b>{names(quoted.by)}</b> {preview(quoted)}</> : 'Earlier message'}
            </p>
          )}
          {m.att.map((a) => <div key={a.hash} className="mb-1"><AttachmentView a={a} /></div>)}
          {m.text && <p className="break-words whitespace-pre-wrap">{m.text}</p>}
          <p className="mt-0.5 flex items-center justify-end gap-1 text-xs text-muted">{clock(m.at)}{!!m.mine && !m.gone && <Ticks status={m.status} />}</p>
        </div>
        <button className="icon-btn size-9 text-muted md:opacity-0 md:group-hover:opacity-100 md:focus-visible:opacity-100" aria-label="Message options" aria-haspopup="dialog" onClick={open}><SmilePlus size={18} /></button>
      </div>
      {Object.keys(counts).length > 0 && (
        <div className="-mt-1 flex gap-1 px-2">
          {Object.entries(counts).map(([e, who]) => (
            <button key={e} title={who.join(', ')} aria-label={`${e} from ${who.join(', ')}`} onClick={() => void store.react(m.doc, m.id, e)}
              className="rounded-full border border-line bg-panel px-2 text-sm leading-6">{e}{who.length > 1 && ` ${who.length}`}</button>
          ))}
        </div>
      )}
    </div>
  );
}

function Composer({ id, reply, replyName, clearReply }: { id: string; reply?: MessageRow; replyName: string; clearReply: () => void }) {
  const [text, setText] = useState('');
  const [att, setAtt] = useState<Attachment[]>([]);
  const [rec, setRec] = useState<Recording>();
  const [secs, setSecs] = useState(0);
  const box = useRef<HTMLTextAreaElement>(null);
  const live = useRef(rec);
  live.current = rec;

  useEffect(() => () => live.current?.cancel(), []);
  useEffect(() => {
    if (!rec) return setSecs(0);
    const t = setInterval(() => setSecs((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [rec]);
  useEffect(() => {
    if (reply) box.current?.focus();
  }, [reply]);
  useEffect(() => {
    const b = box.current;
    if (!b) return;
    b.style.height = 'auto';
    b.style.height = Math.min(b.scrollHeight, 140) + 'px';
  }, [text, rec]);

  const send = async () => {
    const t = text.trim();
    if (!t && !att.length) return;
    setText('');
    setAtt([]);
    clearReply();
    await store.sendChat(id, t, att, reply?.id);
  };
  const startRecording = async () => {
    try {
      setRec(await record());
    } catch {
      toast('Allow the microphone to record a voice note.');
    }
  };
  const sendVoice = async () => {
    const r = rec!;
    setRec(undefined);
    const { blob, seconds } = await r.stop();
    const ext = blob.type.includes('mp4') ? 'm4a' : blob.type.includes('ogg') ? 'ogg' : 'webm';
    clearReply();
    await store.sendChat(id, '', [await store.addBlob(blob, `voice-note.${ext}`, 'voice', seconds)], reply?.id);
  };

  return (
    <div className="border-t border-line bg-panel px-2 pt-2 pb-[max(0.5rem,env(safe-area-inset-bottom))]">
      {reply && (
        <div className="mb-1 flex items-center gap-2 rounded-xl bg-sunk pl-3 text-sm">
          <span className="min-w-0 flex-1 truncate">Replying to <b>{replyName}</b>: {preview(reply)}</span>
          <button className="icon-btn" aria-label="Cancel reply" onClick={clearReply}><X size={16} /></button>
        </div>
      )}
      {att.length > 0 && (
        <div className="mb-2 flex max-h-40 flex-wrap gap-2 overflow-auto">
          {att.map((a) => <AttachmentView key={a.hash} a={a} onRemove={() => setAtt(att.filter((x) => x !== a))} />)}
        </div>
      )}
      {rec ? (
        <div className="flex items-center gap-2">
          <button className="icon-btn text-danger" aria-label="Discard recording" onClick={() => (rec.cancel(), setRec(undefined))}><Trash2 size={20} /></button>
          <p role="timer" className="flex-1 font-medium tabular-nums">Recording {formatDuration(secs)}</p>
          <button className="icon-btn bg-accent text-[#14304a]" aria-label="Send voice note" onClick={() => void sendVoice()}><SendHorizontal size={20} /></button>
        </div>
      ) : (
        <form className="flex items-end gap-1" onSubmit={(e) => (e.preventDefault(), void send())}>
          <label className="icon-btn" title="Attach a photo or file">
            <Paperclip size={20} aria-hidden /><span className="sr-only">Attach a photo or file</span>
            <input type="file" multiple className="sr-only" onChange={async (e) => {
              const input = e.target;
              const added = await attach(input.files);
              input.value = '';
              setAtt((old) => [...old, ...added.filter((a) => !old.some((o) => o.hash === a.hash))]);
            }} />
          </label>
          <textarea ref={box} rows={1} aria-label="Message" placeholder="Message" value={text} onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && matchMedia('(pointer: fine)').matches) {
                e.preventDefault();
                void send();
              }
            }}
            className="max-h-36 min-h-11 flex-1 resize-none rounded-2xl border border-line bg-sunk px-3.5 py-2.5" />
          {text.trim() || att.length ? (
            <button className="icon-btn bg-accent text-[#14304a]" aria-label="Send"><SendHorizontal size={20} /></button>
          ) : (
            <button type="button" className="icon-btn" aria-label="Record a voice note" onClick={() => void startRecording()}><Mic size={20} /></button>
          )}
        </form>
      )}
    </div>
  );
}
