import { useEffect, useMemo, useRef, useState } from 'react';
import { useLiveQuery } from 'dexie-react-hooks';
import { Archive, ArchiveRestore, ArrowLeft, Bold, FileEdit, Inbox, Italic, List, ListOrdered, Mail, Paperclip, PenLine, Reply, ReplyAll, Send, Tag, Timer, Trash2, Underline } from 'lucide-react';
import { db } from '../lib/db';
import { cleanHtml, htmlToText } from '../lib/html';
import type { Draft, MailState, MessageRow, Person } from '../lib/types';
import { store, toast } from '../core/app';
import { preview } from '../core/store';
import { attach } from './Chats';
import { AttachmentView, Avatar, Empty, go, Modal, PeoplePicker, Ticks, useNames, when } from './bits';

const FOLDERS = [
  ['inbox', 'Inbox', Inbox],
  ['sent', 'Sent', Send],
  ['drafts', 'Drafts', FileEdit],
  ['outbox', 'Outbox', Timer],
  ['archive', 'Archive', Archive],
] as const;
type Folder = (typeof FOLDERS)[number][0];

const LABELS: Record<string, string> = { Work: '#2f6fb5', Urgent: '#c0392b', Personal: '#2c7a55' };
const Label = ({ name }: { name: string }) => (
  <span className="rounded-md px-1.5 text-xs leading-5 font-semibold text-white" style={{ background: LABELS[name] }}>{name}</span>
);

interface Thread {
  tid: string;
  list: MessageRow[];
  last: MessageRow;
  subj: string;
  state?: MailState;
}

const newDraft = (): Draft => ({ id: crypto.randomUUID(), to: [], cc: [], subj: '', html: '', att: [], updatedAt: 0 });
const setState = async (tid: string, p: Partial<MailState>) =>
  db.mail.put({ tid, archived: 0, labels: [], ...(await db.mail.get(tid)), ...p });

export function MailTab({ tid }: { tid?: string }) {
  const [folder, setFolder] = useState<Folder>('inbox');
  const [label, setLabel] = useState('');
  const [draft, setDraft] = useState<Draft>();
  const names = useNames();
  const threads = useLiveQuery(async () => {
    const [rows, states] = await Promise.all([db.messages.where('kind').equals('mail').toArray(), db.mail.toArray()]);
    const by = new Map<string, MessageRow[]>();
    rows.forEach((m) => by.set(m.tid!, [...(by.get(m.tid!) ?? []), m]));
    return [...by].map(([t, list]): Thread => {
      list.sort((a, b) => a.at - b.at);
      return { tid: t, list, last: list.at(-1)!, subj: list[0].subj || '(no subject)', state: states.find((s) => s.tid === t) };
    }).sort((a, b) => b.last.at - a.last.at);
  }, [], []);
  const drafts = useLiveQuery(() => db.drafts.orderBy('updatedAt').reverse().toArray(), [], []);

  const inFolder = (t: Thread, f: Folder) => {
    const archived = !!t.state?.archived;
    if (f === 'archive') return archived;
    if (f === 'inbox') return !archived && t.list.some((m) => !m.mine);
    if (f === 'sent') return !archived && t.list.some((m) => m.mine && m.status > 0);
    return f === 'outbox' && t.list.some((m) => m.mine && m.status === 0);
  };
  const shown = threads.filter((t) => inFolder(t, folder) && (!label || t.state?.labels.includes(label)));
  const count: Partial<Record<Folder, number>> = {
    inbox: threads.filter((t) => inFolder(t, 'inbox') && t.list.some((m) => m.unread)).length,
    outbox: threads.filter((t) => inFolder(t, 'outbox')).length,
    drafts: drafts.length,
  };
  const open = threads.find((t) => t.tid === tid);

  return (
    <div className="flex h-full">
      <section aria-label="Mail list" className={`${tid ? 'hidden md:flex' : 'flex'} w-full min-w-0 flex-col bg-panel md:w-96 md:shrink-0 md:border-r md:border-line`}>
        <div className="flex items-center justify-between py-2 pr-3 pl-4">
          <h1 className="text-xl font-bold">Mail</h1>
          <button className="btn-main" onClick={() => setDraft(newDraft())}><PenLine size={18} aria-hidden /> Write</button>
        </div>
        <div className="flex shrink-0 gap-1 overflow-x-auto px-3 pb-2" role="group" aria-label="Folders">
          {FOLDERS.map(([key, name, Icon]) => (
            <button key={key} aria-pressed={folder === key} onClick={() => setFolder(key)}
              className={`flex min-h-10 shrink-0 items-center gap-1.5 rounded-full px-3 text-sm font-semibold ${folder === key ? 'bg-brand text-on-brand dark:bg-accent dark:text-[#14304a]' : 'text-muted hover:bg-sunk'}`}>
              <Icon size={16} aria-hidden /> {name}{count[key] ? ` ${count[key]}` : ''}
            </button>
          ))}
        </div>
        <div className="flex shrink-0 items-center gap-2 border-b border-line px-4 pb-2" role="group" aria-label="Filter by label">
          {Object.keys(LABELS).map((l) => (
            <button key={l} aria-pressed={label === l} onClick={() => setLabel(label === l ? '' : l)}
              className={`flex min-h-8 items-center gap-1.5 rounded-lg px-2 text-sm ${label === l ? 'bg-sunk font-semibold ring-1 ring-line' : 'text-muted'}`}>
              <span className="size-2.5 rounded-full" style={{ background: LABELS[l] }} /> {l}
            </button>
          ))}
        </div>
        <div className="flex-1 overflow-auto">
          {folder === 'drafts'
            ? drafts.map((d) => (
                <div key={d.id} className="flex items-center">
                  <button className="row min-w-0" onClick={() => setDraft(d)}>
                    <span className="min-w-0 flex-1"><b className="block truncate">{d.subj || '(no subject)'}</b>
                      <span className="block truncate text-sm text-muted">{htmlToText(d.html) || 'Empty draft'}</span></span>
                    <span className="text-xs text-muted">{when(d.updatedAt)}</span>
                  </button>
                  <button className="icon-btn text-muted" aria-label="Delete draft" onClick={() => void db.drafts.delete(d.id)}><Trash2 size={18} /></button>
                </div>
              ))
            : shown.map((t) => {
                const unread = t.list.some((m) => m.unread);
                const who = [...new Set(t.list.map((m) => m.by))].map(names).join(', ');
                return (
                  <button key={t.tid} onClick={() => go('mail/' + t.tid)} aria-current={tid === t.tid || undefined} className={`row items-start ${tid === t.tid ? 'bg-sunk' : ''}`}>
                    <Avatar name={names(t.last.by)} id={t.last.by} size={38} />
                    <span className="min-w-0 flex-1">
                      <span className="flex justify-between gap-2">
                        <span className={`truncate ${unread ? 'font-bold' : ''}`}>{who}{t.list.length > 1 && <span className="text-muted"> {t.list.length}</span>}</span>
                        <span className="flex shrink-0 items-center gap-1 text-xs text-muted">{!!t.last.mine && <Ticks status={t.last.status} />}{when(t.last.at)}</span>
                      </span>
                      <span className={`block truncate ${unread ? 'font-bold' : ''}`}>{t.subj}</span>
                      <span className="block truncate text-sm text-muted">{preview(t.last)}</span>
                      {!!t.state?.labels.length && <span className="mt-1 flex gap-1">{t.state.labels.map((l) => <Label key={l} name={l} />)}</span>}
                    </span>
                  </button>
                );
              })}
          {(folder === 'drafts' ? drafts : shown).length === 0 && (
            <Empty icon={Mail} title={folder === 'outbox' ? 'Nothing is waiting to go' : `${FOLDERS.find((f) => f[0] === folder)![1]} is empty`}>
              {folder === 'inbox' && 'Mail from other M Chat users arrives here.'}
              {folder === 'outbox' && 'Mail you write without a connection waits here and sends itself later.'}
            </Empty>
          )}
        </div>
      </section>
      <div className={`${tid ? 'flex' : 'hidden md:flex'} min-w-0 flex-1 flex-col`}>
        {open ? <ThreadView key={open.tid} t={open} onReply={setDraft} /> : <Empty icon={Mail} title={tid ? 'This mail isn’t on this device' : 'Pick a mail to read it here'} />}
      </div>
      {draft && <Compose key={draft.id} initial={draft} onClose={() => setDraft(undefined)} />}
    </div>
  );
}

function ThreadView({ t, onReply }: { t: Thread; onReply: (d: Draft) => void }) {
  const names = useNames();
  const labels = t.state?.labels ?? [];
  const unreadDocs = [...new Set(t.list.filter((m) => m.unread).map((m) => m.doc))].join(' ');
  useEffect(() => {
    const read = () => !document.hidden && unreadDocs.split(' ').filter(Boolean).forEach((d) => void store.markRead(d));
    read();
    document.addEventListener('visibilitychange', read);
    return () => document.removeEventListener('visibilitychange', read);
  }, [unreadDocs]);

  const reply = (m: MessageRow, all: boolean) => {
    const me = store.me.id;
    const to = m.mine ? m.to! : [m.by, ...(all ? m.to! : [])];
    onReply({
      ...newDraft(), tid: t.tid, reply: m.id,
      to: [...new Set(to)].filter((x) => x !== me),
      cc: all ? m.cc!.filter((x) => x !== me && !to.includes(x)) : [],
      subj: /^re:/i.test(m.subj!) ? m.subj! : `Re: ${m.subj}`,
    });
  };

  return (
    <>
      <div className="flex items-center gap-1 border-b border-line bg-panel px-2 py-1.5">
        <button className="icon-btn md:hidden" aria-label="Back to mail" onClick={() => go('mail')}><ArrowLeft size={22} /></button>
        <h1 className="min-w-0 flex-1 truncate px-1 text-lg font-bold">{t.subj}</h1>
        <details className="relative">
          <summary className="icon-btn list-none" aria-label="Labels" title="Labels"><Tag size={20} /></summary>
          <div className="absolute right-0 z-10 w-44 rounded-xl border border-line bg-panel p-1 shadow-lg">
            {Object.keys(LABELS).map((l) => (
              <label key={l} className="flex min-h-10 items-center gap-2 rounded-lg px-2 hover:bg-sunk">
                <input type="checkbox" checked={labels.includes(l)} onChange={() => void setState(t.tid, { labels: labels.includes(l) ? labels.filter((x) => x !== l) : [...labels, l] })} />
                <Label name={l} />
              </label>
            ))}
          </div>
        </details>
        <button className="icon-btn" aria-label={t.state?.archived ? 'Move to inbox' : 'Archive'} title={t.state?.archived ? 'Move to inbox' : 'Archive'}
          onClick={() => void setState(t.tid, { archived: t.state?.archived ? 0 : 1 }).then(() => (toast(t.state?.archived ? 'Moved to inbox' : 'Archived'), go('mail')))}>
          {t.state?.archived ? <ArchiveRestore size={20} /> : <Archive size={20} />}
        </button>
      </div>
      <div className="flex-1 space-y-3 overflow-auto p-3 md:p-5">
        {t.list.map((m) => (
          <article key={m.id} className="mx-auto max-w-3xl rounded-2xl border border-line bg-panel p-4">
            <div className="flex items-start gap-3">
              <Avatar name={names(m.by)} id={m.by} size={38} />
              <div className="min-w-0 flex-1 text-sm">
                <p className="text-base font-bold">{names(m.by)}</p>
                <p className="text-muted">To {m.to!.map(names).join(', ')}{m.cc!.length > 0 && `. CC ${m.cc!.map(names).join(', ')}`}</p>
              </div>
              <span className="flex items-center gap-1 text-sm text-muted">{!!m.mine && <Ticks status={m.status} />}{new Date(m.at).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}</span>
            </div>
            <div className="mail-body mt-3 leading-relaxed break-words" dangerouslySetInnerHTML={{ __html: cleanHtml(m.html!) }}
              onClick={(e) => {
                // Links open outside the app instead of replacing it.
                const a = (e.target as HTMLElement).closest('a');
                if (!a) return;
                e.preventDefault();
                window.open(a.href, '_blank', 'noopener,noreferrer');
              }} />
            {m.att.length > 0 && <div className="mt-3 flex flex-wrap gap-2">{m.att.map((a) => <AttachmentView key={a.hash} a={a} />)}</div>}
            <div className="mt-3 flex gap-2">
              <button className="btn-soft" onClick={() => reply(m, false)}><Reply size={18} aria-hidden /> Reply</button>
              {m.to!.length + m.cc!.length > 1 && <button className="btn-soft" onClick={() => reply(m, true)}><ReplyAll size={18} aria-hidden /> Reply all</button>}
            </div>
          </article>
        ))}
      </div>
    </>
  );
}

const TOOLS = [
  ['bold', 'Bold', Bold],
  ['italic', 'Italic', Italic],
  ['underline', 'Underline', Underline],
  ['insertUnorderedList', 'Bulleted list', List],
  ['insertOrderedList', 'Numbered list', ListOrdered],
] as const;

function Compose({ initial, onClose }: { initial: Draft; onClose: () => void }) {
  const [d, setD] = useState(initial);
  const [cc, setCc] = useState(initial.cc.length > 0);
  const [busy, setBusy] = useState(false);
  const body = useRef<HTMLDivElement>(null);
  const start = useMemo(() => ({ __html: cleanHtml(initial.html) }), [initial.html]);
  const gone = useRef(false);

  // Drafts save themselves, so closing the app mid-sentence loses nothing.
  useEffect(() => {
    if (d === initial) return;
    const t = setTimeout(() => !gone.current && void db.drafts.put({ ...d, updatedAt: Date.now() }), 400);
    return () => clearTimeout(t);
  }, [d, initial]);

  const close = async () => {
    gone.current = true;
    if (d !== initial) {
      const empty = !d.to.length && !d.subj && !htmlToText(d.html) && !d.att.length;
      if (empty) await db.drafts.delete(d.id);
      else {
        await db.drafts.put({ ...d, updatedAt: Date.now() });
        toast('Saved in Drafts');
      }
    }
    onClose();
  };
  const people = async (ids: string[]) => {
    const found = (await db.contacts.bulkGet(ids)).filter(Boolean) as Person[];
    // Never send to fewer people than the writer chose.
    if (found.length !== ids.length) throw new Error('missing recipient');
    return found;
  };
  const send = async () => {
    setBusy(true);
    try {
      const html = cleanHtml(d.html);
      await store.sendMail({ to: await people(d.to), cc: await people(d.cc.filter((x) => !d.to.includes(x))), subj: d.subj.trim(), html, text: htmlToText(html), att: d.att, tid: d.tid, reply: d.reply });
      gone.current = true;
      await db.drafts.delete(d.id);
      toast('Mail is on its way. If you’re offline, it waits in the Outbox.');
      onClose();
    } catch (e) {
      console.error('m-chat: mail not sent', e);
      toast('This mail wasn’t sent. It’s still open, so check the recipients and try again.');
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={d.tid ? 'Reply' : 'New mail'} onClose={() => void close()}>
      <form onSubmit={(e) => (e.preventDefault(), void send())}>
        <div className="flex items-baseline gap-2 border-b border-line py-1">
          <span className="w-8 text-muted">To</span>
          <div className="flex-1"><PeoplePicker label="To" value={d.to} onChange={(to) => setD({ ...d, to })} /></div>
          {!cc && <button type="button" className="min-h-9 px-2 text-sm font-semibold text-muted" onClick={() => setCc(true)}>CC</button>}
        </div>
        {cc && (
          <div className="flex items-baseline gap-2 border-b border-line py-1">
            <span className="w-8 text-muted">CC</span>
            <div className="flex-1"><PeoplePicker label="CC" value={d.cc} onChange={(v) => setD({ ...d, cc: v })} /></div>
          </div>
        )}
        <input aria-label="Subject" placeholder="Subject" maxLength={200} value={d.subj} onChange={(e) => setD({ ...d, subj: e.target.value })}
          className="w-full border-b border-line bg-transparent py-2.5 font-semibold outline-none placeholder:font-normal placeholder:text-muted" />
        <div className="flex py-1" role="toolbar" aria-label="Formatting">
          {TOOLS.map(([cmd, name, Icon]) => (
            <button key={cmd} type="button" className="icon-btn size-10" aria-label={name} title={name}
              onMouseDown={(e) => (e.preventDefault(), document.execCommand(cmd))}><Icon size={18} /></button>
          ))}
          <label className="icon-btn ml-auto size-10" title="Attach files">
            <Paperclip size={18} aria-hidden /><span className="sr-only">Attach files</span>
            <input type="file" multiple className="sr-only" onChange={async (e) => {
              const input = e.target;
              const added = await attach(input.files);
              input.value = '';
              setD((x) => ({ ...x, att: [...x.att, ...added.filter((a) => !x.att.some((o) => o.hash === a.hash))] }));
            }} />
          </label>
        </div>
        <div ref={body} contentEditable suppressContentEditableWarning role="textbox" aria-multiline aria-label="Message body" dangerouslySetInnerHTML={start}
          onInput={() => {
            const html = body.current!.innerHTML;
            setD((x) => ({ ...x, html }));
          }}
          onPaste={(e) => {
            e.preventDefault();
            document.execCommand('insertText', false, e.clipboardData.getData('text/plain'));
          }}
          className="mail-body min-h-40 rounded-xl bg-sunk p-3 leading-relaxed" />
        {d.att.length > 0 && <div className="mt-2 flex flex-wrap gap-2">{d.att.map((a) => <AttachmentView key={a.hash} a={a} onRemove={() => setD({ ...d, att: d.att.filter((x) => x !== a) })} />)}</div>}
        <button className="btn-main mt-4 w-full" disabled={busy || !d.to.length}><Send size={18} aria-hidden /> Send</button>
      </form>
    </Modal>
  );
}
