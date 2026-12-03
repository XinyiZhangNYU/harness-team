import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type DragEvent } from 'react';
import type { AgentWithStatus, DeliveryInfo, HandoffRequest, Message, Room, RuntimeDescriptor, SteerSkip, WorkflowStartRequest } from '../../../shared/protocol.ts';
import { memberWorkingFolder } from '../../../shared/protocol.ts';
import { api } from '../api.ts';
import type { WorkflowAttention } from '../attention.ts';
import { isOpenCodeFreeModel } from '../model-groups.ts';
import { usePrefs, useT } from '../i18n.tsx';
import { sentHistory } from '../composer-logic.ts';
import { Composer } from './Composer.tsx';
import { canEditQueuedCopy, observeWithdrawals, withdrawQueuedMessage } from '../queued-copies.ts';
import { MessageDeliveryChips } from './DeliveryChips.tsx';
import { HelpTip } from './HelpTip.tsx';
import type { HandoffSelection } from './Handoff.tsx';
import { Icon } from './Icon.tsx';
import { MessageItem } from './MessageItem.tsx';
import { ActivityGroup, foldsIntoGroup } from './RuntimeEvents.tsx';
import { RUNTIME_NAME } from './RuntimeBadge.tsx';
import { ChangedFiles, collectTurnChanges } from './ChangedFiles.tsx';
import { expandedFrom, type SeqRange, windowStart } from '../message-window.ts';

/** Consecutive tool activities by the same member at least this long are folded into one group. */
const FOLD_MIN = 3;

/** Per-token billing notes closed in this run of the app, by room: the members listed when it was closed. */
const closedMetered = new Map<string, string>();

type Row = { kind: 'one'; message: Message } | { kind: 'group'; messages: Message[] };

const rowHead = (r: Row): Message => (r.kind === 'group' ? r.messages[0]! : r.message);
const rowRange = (r: Row): SeqRange => (r.kind === 'group' ? { first: r.messages[0]!.seq, last: r.messages[r.messages.length - 1]!.seq } : { first: r.message.seq, last: r.message.seq });
const isRuntimeRow = (m: Message) => m.kind === 'activity' || m.kind === 'approval';

/** A member's tool rows and approvals get its avatar once, where they follow a message from someone else. */
function leadsRun(prev: Row | undefined, row: Row): boolean {
  const m = rowHead(row);
  if (m.senderKind !== 'agent' || !isRuntimeRow(m)) return false;
  if (!prev) return true;
  const p = prev.kind === 'group' ? prev.messages[prev.messages.length - 1]! : prev.message;
  return p.senderKind !== 'agent' || p.senderId !== m.senderId;
}

type QuoteAt = { text: string; from: string[]; top: number; bottom: number; left: number };

/** Next to selected chat text: a small button that adds the text to the composer as a quote. */
function QuotePop({ at, onAdd, onClose }: { at: QuoteAt; onAdd: () => void; onClose: () => void }) {
  const t = useT();
  const box = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  useLayoutEffect(() => {
    const el = box.current;
    if (!el) return;
    const w = el.offsetWidth;
    const h = el.offsetHeight;
    const below = at.bottom + 6 + h <= window.innerHeight - 8;
    const top = below ? at.bottom + 6 : at.top - 6 - h;
    setPos({ top: Math.max(8, Math.min(top, window.innerHeight - h - 8)), left: Math.max(8, Math.min(at.left, window.innerWidth - w - 8)) });
  }, [at]);
  useEffect(() => {
    const away = (e: Event) => {
      if (!box.current?.contains(e.target as Node)) onClose();
    };
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('mousedown', away, true);
    document.addEventListener('keydown', esc);
    window.addEventListener('resize', onClose);
    return () => {
      document.removeEventListener('mousedown', away, true);
      document.removeEventListener('keydown', esc);
      window.removeEventListener('resize', onClose);
    };
  }, [onClose]);
  return (
    <div ref={box} className="quote-pop" style={pos ? { top: pos.top, left: pos.left } : { visibility: 'hidden' }}>
      <button type="button" onMouseDown={(e) => e.preventDefault()} onClick={onAdd}>
        <Icon name="quote" size={14} />
        {t('quote.add')}
      </button>
    </div>
  );
}

function groupRows(messages: Message[]): Row[] {
  const rows: Row[] = [];
  let run: Message[] = [];
  const flush = () => {
    if (run.length >= FOLD_MIN) rows.push({ kind: 'group', messages: run });
    else for (const m of run) rows.push({ kind: 'one', message: m });
    run = [];
  };
  for (const m of messages) {
    const fold = foldsIntoGroup(m);
    if (fold && (run.length === 0 || run[0]!.senderId === m.senderId)) {
      run.push(m);
      continue;
    }
    flush();
    if (fold) run.push(m);
    else rows.push({ kind: 'one', message: m });
  }
  flush();
  return rows;
}

export function ChatView(props: {
  room: Room;
  messages: Message[] | null;
  queuedBeforePage?: Message[];
  agents: Record<string, AgentWithStatus>;
  members: AgentWithStatus[];
  deliveries: DeliveryInfo[];
  runtimes: RuntimeDescriptor[];
  /** Opens a member's settings (from the slash-command list). */
  onOpenMember?: (agentId: string) => void;
  onSend: (body: string, clientMessageId: string, attachmentIds: string[], steer: boolean, quotedFrom: string[], handoff?: HandoffRequest, workflow?: WorkflowStartRequest, attachmentSources?: Record<string, string[]>) => Promise<{ message: Message; queued?: SteerSkip[] }>;
  workflowTemplatesRevision?: number;
  onError: (err: unknown) => void;
  /** Loads the page before `beforeSeq` into the chat; resolves whether there may be more before it. */
  onLoadOlder?: (beforeSeq: number) => Promise<boolean>;
  /** The live connection to the server is down (it reconnects on its own). */
  offline?: boolean;
  /** Small windows: the chat list and the members are drawers opened from the header. */
  onOpenRooms?: () => void;
  onOpenMembers?: () => void;
  onOpenBrowser?: () => void;
  /** Opens this chat in a window of its own (absent in that window). */
  onOpenWindow?: () => void;
  browserOpen?: boolean;
  onOpenTerminal?: () => void;
  terminalOpen?: boolean;
  /** Approvals waiting in other chats (shown on the chat-list button when the list is hidden). */
  pendingElsewhere?: number;
  /** Scrolls to this approval card when `n` changes (application menu → Next approval). */
  focusApproval?: { seq: number; n: number } | null;
  workflowsWaiting?: WorkflowAttention[];
}) {
  const { t, lang, showWorkflowShortcut } = usePrefs();
  const workflowPicker = useRef<(() => void) | null>(null);
  const workflowPickerButton = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const workingFolders = useMemo(() => Object.fromEntries(props.members.flatMap(member => {
    const dir = memberWorkingFolder(props.room, member);
    return dir ? [[member.id, dir]] : [];
  })), [props.room, props.members]);
  const stickRef = useRef(true);
  const addAttachmentsRef = useRef<((files: File[]) => void) | null>(null);
  // Read only when ↑ is pressed (not on every streamed update of the message list).
  const messagesRef = useRef(props.messages);
  messagesRef.current = props.messages;
  const history = useCallback(() => sentHistory(messagesRef.current), []);
  useEffect(() => {
    observeWithdrawals(props.room.id, props.messages ?? [], props.queuedBeforePage);
  }, [props.room.id, props.messages, props.queuedBeforePage]);
  // Files dragged anywhere over the chat can be dropped to attach them (dragenter/leave fire per child element).
  const [dragDepth, setDragDepth] = useState(0);
  const hasFiles = (e: DragEvent) => Array.from(e.dataTransfer.types).includes('Files');
  const dropProps = {
    onDragEnter: (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      setDragDepth((n) => n + 1);
    },
    onDragOver: (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'copy';
    },
    onDragLeave: (e: DragEvent) => {
      if (hasFiles(e)) setDragDepth((n) => Math.max(0, n - 1));
    },
    onDrop: (e: DragEvent) => {
      if (!hasFiles(e)) return;
      e.preventDefault();
      setDragDepth(0);
      addAttachmentsRef.current?.(Array.from(e.dataTransfer.files));
    },
  };

  // The rendered rows (message-window.ts): null renders the newest rows; a seq renders from the row holding it on.
  const [from, setFrom] = useState<{ roomId: string; seq: number } | null>(null);
  const fromSeq = from?.roomId === props.room.id ? from.seq : null;
  const windowRef = useRef<{ start: number; ranges: SeqRange[] }>({ start: 0, ranges: [] });

  // Scrolled away from the newest message: the jump-to-latest button shows.
  const [atBottom, setAtBottom] = useState(true);
  const toLatest = () => {
    const el = listRef.current;
    if (!el) return;
    stickRef.current = true;
    setAtBottom(true);
    if (fromSeq !== null) setFrom(null);
    el.scrollTop = el.scrollHeight;
  };

  const onScroll = () => {
    const el = listRef.current;
    if (!el) return;
    stickRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 80;
    setAtBottom(stickRef.current);
    // At the newest message: only the newest rows again. Scrolled up: the rendered rows stay while new ones arrive.
    const w = windowRef.current;
    if (stickRef.current) {
      if (fromSeq !== null) setFrom(null);
    } else if (fromSeq === null && w.ranges[w.start]) {
      setFrom({ roomId: props.room.id, seq: w.ranges[w.start]!.first });
    }
  };

  // Another chat starts at its newest message (a layout effect, so it runs before the two below).
  useLayoutEffect(() => {
    stickRef.current = true;
    setAtBottom(true);
  }, [props.room.id]);

  useLayoutEffect(() => {
    const el = listRef.current;
    if (el && stickRef.current) el.scrollTop = el.scrollHeight;
  });

  // Scrolling back: near the top, the page before the oldest loaded message is loaded, and the message that was at the
  // top of the view stays where it was. `doneBefore`: nothing is older than this seq (null: not known yet).
  const older = useRef<{ roomId: string; loading: boolean; doneBefore: number | null }>({ roomId: props.room.id, loading: false, doneBefore: null });
  const anchorRef = useRef<{ seq: string; offset: number } | null>(null);
  if (older.current.roomId !== props.room.id) {
    older.current = { roomId: props.room.id, loading: false, doneBefore: null };
    anchorRef.current = null;
  }
  const keepAnchor = (el: HTMLElement) => {
    const top = el.getBoundingClientRect().top;
    const shown = Array.from(el.querySelectorAll<HTMLElement>('[data-seq]')).find((n) => n.getBoundingClientRect().bottom > top);
    anchorRef.current = shown ? { seq: shown.dataset.seq!, offset: shown.getBoundingClientRect().top - top } : null;
  };
  const loadOlder = () => {
    const el = listRef.current;
    const w = windowRef.current;
    // Loaded rows not rendered yet come first.
    if (el && w.start > 0) {
      keepAnchor(el);
      setFrom({ roomId: props.room.id, seq: expandedFrom(w.ranges, w.start) });
      return;
    }
    const first = props.messages?.[0];
    const st = older.current;
    const load = props.onLoadOlder;
    if (!el || !first || !load || st.loading || (st.doneBefore !== null && first.seq <= st.doneBefore)) return;
    keepAnchor(el);
    // The page that comes is rendered whole.
    if (fromSeq !== 0) setFrom({ roomId: props.room.id, seq: 0 });
    st.loading = true;
    load(first.seq)
      .then((more) => {
        if (!more) st.doneBefore = first.seq;
      }, onErrorNow.current)
      .finally(() => {
        st.loading = false;
      });
  };
  const rows = useMemo(() => groupRows(props.messages ?? []), [props.messages]);
  const lastUserMessageSeq = useMemo(() => props.messages?.findLast((m) => m.kind === 'chat' && m.senderKind === 'user')?.seq ?? 0, [props.messages]);
  const ranges = useMemo(() => rows.map(rowRange), [rows]);
  const start = windowStart(ranges, fromSeq);
  windowRef.current = { start, ranges };
  const firstSeq = ranges[start]?.first;
  useLayoutEffect(() => {
    const a = anchorRef.current;
    const el = listRef.current;
    if (!a || !el) return;
    const n = el.querySelector<HTMLElement>(`[data-seq="${a.seq}"]`);
    if (!n) return;
    anchorRef.current = null;
    el.scrollTop += n.getBoundingClientRect().top - el.getBoundingClientRect().top - a.offset;
  }, [firstSeq]);

  // An approval asked for from the menu: centered once its card is rendered (the chat may still be loading).
  const focusedRef = useRef(0);
  useLayoutEffect(() => {
    const f = props.focusApproval;
    if (!f || f.n === focusedRef.current) return;
    const card = listRef.current?.querySelector<HTMLElement>(`.approval[data-seq="${f.seq}"]`);
    if (!card) {
      // Loaded but above the rendered rows: rendered from there.
      if (firstSeq !== undefined && f.seq < firstSeq && props.messages?.some((m) => m.seq === f.seq)) setFrom({ roomId: props.room.id, seq: f.seq });
      return;
    }
    focusedRef.current = f.n;
    stickRef.current = false;
    card.scrollIntoView({ block: 'center' });
  });
  const workflowFocus = useRef<{ roomId: string; seq: number; keyboard: boolean } | null>(null);
  const [, refreshFocus] = useState(0);
  const focusWorkflow = (seq: number, keyboard: boolean) => {
    workflowFocus.current = { roomId: room.id, seq, keyboard };
    refreshFocus((n) => n + 1);
  };
  useLayoutEffect(() => {
    const request = workflowFocus.current;
    if (!request || request.roomId !== props.room.id) return;
    const card = listRef.current?.querySelector<HTMLElement>(`article[data-seq="${request.seq}"] .workflow-card`);
    if (!card) {
      if (firstSeq !== undefined && request.seq < firstSeq && props.messages?.some((m) => m.seq === request.seq)) {
        setFrom({ roomId: props.room.id, seq: request.seq });
      }
      return;
    }
    workflowFocus.current = null;
    stickRef.current = false;
    if (request.keyboard) card.focus({ preventScroll: true });
    card.scrollIntoView({ block: 'start' });
  });

  const hasMock = props.members.some((m) => m.isMock);
  // The Codex app's update that Harness Team's Codex process keeps from installing (Windows), in chats with Codex members.
  const desktopUpdate = props.members.some((m) => m.runtimeKind === 'codex') ? (props.runtimes.find((r) => r.kind === 'codex')?.desktopUpdate ?? null) : null;
  const [desktopBusy, setDesktopBusy] = useState(false);
  const desktopAction = (action: 'release' | 'resume' | 'dismiss') => {
    setDesktopBusy(true);
    void api
      .codexDesktopUpdate(action)
      .catch(props.onError)
      .finally(() => setDesktopBusy(false));
  };
  const metered = props.members.filter((m) => m.billing === 'metered_api' && !isOpenCodeFreeModel(m.runtimeKind, m.model ?? m.effective?.model));
  const meteredKey = metered.map((m) => m.id).join(',');
  const [, setClosedTick] = useState(0);
  // Shown again after a restart, or once the billed members change.
  const showMetered = metered.length > 0 && closedMetered.get(props.room.id) !== meteredKey;
  const byMessage = useMemo(() => {
    const map = new Map<string, DeliveryInfo[]>();
    for (const d of props.deliveries) {
      const list = map.get(d.messageId);
      if (list) list.push(d);
      else map.set(d.messageId, [d]);
    }
    return map;
  }, [props.deliveries]);
  const queuedMessages = useMemo(() => {
    const queuedIds = new Set(props.deliveries.filter((d) => d.state === 'queued' || d.state === 'held').map((d) => d.messageId));
    if (!queuedIds.size) return [];
    const messages = new Map<string, Message>();
    for (const m of [...(props.queuedBeforePage ?? []), ...(props.messages ?? [])]) {
      if (queuedIds.has(m.id) && m.kind === 'chat' && m.senderKind !== 'system' && m.meta?.type !== 'withdrawn') messages.set(m.id, m);
    }
    return [...messages.values()].sort((a, b) => a.seq - b.seq);
  }, [props.deliveries, props.messages, props.queuedBeforePage]);
  const queueListId = useId();
  const hasMultipleQueued = queuedMessages.length > 1;
  const [expandedQueueRoom, setExpandedQueueRoom] = useState<string | null>(null);
  const queueExpanded = hasMultipleQueued && expandedQueueRoom === props.room.id;
  useEffect(() => {
    setExpandedQueueRoom(null);
  }, [props.room.id, hasMultipleQueued]);
  const pendingApprovals = useMemo(() => new Set((props.messages ?? []).flatMap((message) =>
    message.replyTo && message.meta?.type === 'approval' && message.meta.state === 'pending' ? [message.replyTo] : [],
  )), [props.messages]);
  const reviewReplies = useMemo(() => {
    const replies = new Map<string, string>();
    for (const message of props.messages ?? []) {
      if (message.replyTo && message.kind === 'chat' && message.senderKind === 'agent' && message.status === 'complete' && message.body.trim()) {
        replies.set(`${message.replyTo}:${message.senderId}`, message.body.trim());
      }
    }
    return replies;
  }, [props.messages]);
  // The input box can offer a bare command when the visible conversation identifies one recipient.
  const defaultMemberId = useMemo(() => {
    const ids = new Set(props.members.map((a) => a.id));
    const defaults = props.room.defaultResponders.filter((id) => ids.has(id));
    if (defaults.length) return defaults.length === 1 ? defaults[0]! : null;
    const msgs = props.messages ?? [];
    const commands = new Set(msgs.filter(m => m.meta?.type === 'command').map(m => m.id));
    let pastLastDelivery = false;
    for (let i = msgs.length - 1; i >= 0; i--) {
      const m = msgs[i]!;
      if (m.meta?.type === 'command' || (m.replyTo && commands.has(m.replyTo))) continue;
      if (m.kind === 'chat' && m.senderKind === 'agent' && m.meta?.type !== 'notice' && m.body.trim() && ids.has(m.senderId)) return m.senderId;
      const delivered = m.senderKind === 'user' && !pastLastDelivery ? byMessage.get(m.id) : undefined;
      if (delivered?.length) {
        pastLastDelivery = true;
        const recipients = delivered.map(d => d.agentId).filter(id => ids.has(id));
        if (recipients.length) return recipients.length === 1 ? recipients[0]! : null;
      }
    }
    return null;
  }, [props.room.defaultResponders, props.members, props.messages, byMessage]);
  const turnChanges = useMemo(() => collectTurnChanges(props.messages ?? []), [props.messages]);
  /** `/compact` command messages: a member's reply to one is the compaction running. */
  const compactCommands = useMemo(
    () => new Set((props.messages ?? []).filter((m) => m.meta?.type === 'command' && m.meta.name === 'compact').map((m) => m.id)),
    [props.messages],
  );
  // The "changed files" summary goes right after the row holding the last message of that member's turn.
  const changesAfter = (ids: Message[]) =>
    ids.map((m) => {
      const c = turnChanges.get(m.id);
      return c ? <ChangedFiles key={`d-${m.id}`} changes={c} handle={props.agents[m.senderId]?.handle} /> : null;
    });
  const waiting = props.deliveries.filter((d) => d.state === 'queued' || d.state === 'held').length;
  const room = props.room;
  const setAuto = (patch: { autoPaused?: boolean; autoHopLimit?: number | null; archived?: boolean }) => api.updateRoom(room.id, patch).catch(props.onError);
  const n = props.members.length;
  // Only what members do in this chat: one working in another chat is not busy here.
  const busyMembers = props.members.filter((m) => m.busyIn?.[room.id] === 'working').length;
  const waitingMembers = props.members.filter((m) => m.busyIn?.[room.id] === 'waiting').length;

  // Text selected in the messages can be quoted into the composer.
  const quoteRef = useRef<((text: string, from: string[]) => void) | null>(null);
  const handoffRef = useRef<HandoffSelection | null>(null);
  const selectHandoff = useCallback<HandoffSelection>((...args) => handoffRef.current?.(...args), []);
  // Fully withdrawn user messages return to this room's ordinary composer, even if it is temporarily hidden.
  const onErrorNow = useRef(props.onError);
  onErrorNow.current = props.onError;
  const withdraw = useCallback(async (m: Message, returnToComposer: boolean) => {
    if (returnToComposer && m.senderKind === 'agent' && !canEditQueuedCopy(m.roomId)) {
      onErrorNow.current(new Error(t('queue.ordinaryDraftFirst')));
      return;
    }
    try {
      const h = m.meta?.type === 'handoff' ? m.meta : undefined;
      await withdrawQueuedMessage(m, returnToComposer, h && {
        from: props.agents[h.fromAgentId]?.handle ?? h.fromAgentId,
        to: props.agents[h.toAgentId]?.handle ?? h.toAgentId,
        seq: messagesRef.current?.find(source => source.id === h.sourceMessageId)?.seq,
      });
    } catch (err) {
      onErrorNow.current(err);
    }
  }, [t, props.agents]);
  // A queued message (the user's, or one a member handed on) can be added to the running turn; members it cannot go to are shown by the composer.
  const steerSkipsRef = useRef<((skips: SteerSkip[]) => void) | null>(null);
  const steerQueued = useCallback(async (m: Message) => {
    try {
      steerSkipsRef.current?.((await api.steerQueuedMessage(m.id)).queued);
    } catch (err) {
      onErrorNow.current(err);
    }
  }, []);
  const [quotePop, setQuotePop] = useState<QuoteAt | null>(null);
  const closeQuote = useCallback(() => setQuotePop(null), []);
  useEffect(closeQuote, [room.id]);
  const pickQuote = () => {
    // After the browser has updated the selection for this click.
    setTimeout(() => {
      const sel = window.getSelection();
      const list = listRef.current;
      if (!sel || sel.isCollapsed || !sel.rangeCount || !list) return setQuotePop(null);
      const range = sel.getRangeAt(0);
      if (!list.contains(range.commonAncestorContainer)) return setQuotePop(null);
      const text = sel.toString().trim();
      if (!text) return setQuotePop(null);
      // The members whose messages the selection is in.
      const bySeq = new Map((props.messages ?? []).map((m) => [String(m.seq), m]));
      const from = new Set<string>();
      for (const el of list.querySelectorAll<HTMLElement>('article.msg[data-seq]')) {
        const m = bySeq.get(el.dataset.seq ?? '');
        if (m?.senderKind === 'agent' && range.intersectsNode(el)) from.add(m.senderId);
      }
      const r = range.getBoundingClientRect();
      setQuotePop({ text, from: [...from], top: r.top, bottom: r.bottom, left: r.left });
    }, 0);
  };
  const onListScroll = () => {
    onScroll();
    if (quotePop) setQuotePop(null);
    const el = listRef.current;
    if (el && el.scrollTop < 400) loadOlder();
  };

  return (
    <section className="chat" {...dropProps}>
      {dragDepth > 0 && (
        <div className="drop-zone" aria-hidden="true">
          <Icon name="image" size={28} />
          <span>{t('attach.drop')}</span>
        </div>
      )}
      <header className="chat-head">
        <div className="chat-title">
          {props.onOpenRooms && (
            <button type="button" className="icon-btn chat-nav" aria-label={t('layout.chats')} title={t('layout.chats')} onClick={props.onOpenRooms}>
              <Icon name="menu" />
              {props.pendingElsewhere ? <span className="nav-badge">{props.pendingElsewhere}</span> : null}
            </button>
          )}
          <Icon name="hash" size={18} className="muted chat-hash" />
          <h2 title={room.name}>{room.name}</h2>
          {!props.onOpenMembers && <span className="chat-sub">{n === 1 ? t('chat.member') : t('chat.members', { n })}</span>}
          {room.archived && <span className="badge">{t('chat.archivedBadge')}</span>}
          {room.agentLanguage !== lang && (
            <span className="badge" title={t('chat.agentLang', { lang: t(`agentLang.${room.agentLanguage}`) })}>
              {room.agentLanguage === 'en' ? 'EN' : '中'}
            </span>
          )}
        </div>
        {showWorkflowShortcut && n > 0 && (
          <button ref={workflowPickerButton} type="button" className="icon-btn workflow-shortcut" title={t('flow.shortcutLabel')} aria-label={t('flow.shortcutLabel')}
            onClick={() => workflowPicker.current?.()}><Icon name="list" /></button>
        )}
        {props.onOpenTerminal && (
          <button type="button" className={`icon-btn chat-terminal-btn${props.terminalOpen ? ' is-on' : ''}`}
            aria-pressed={!!props.terminalOpen} aria-label={t('terminal.title')} title={t('terminal.title')} onClick={props.onOpenTerminal}>
            <Icon name="terminal" />
          </button>
        )}
        {props.onOpenBrowser && (
          <button
            type="button"
            className={`icon-btn chat-browser-btn${props.browserOpen ? ' is-on' : ''}`}
            aria-pressed={!!props.browserOpen}
            aria-label={t('settings.browserEmbedded')}
            title={t('settings.browserEmbedded')}
            onClick={props.onOpenBrowser}
          >
            <Icon name="globe" />
          </button>
        )}
        {/* Agent-to-agent relay only matters once two agents share the room. */}
        {(n >= 2 || room.autoPaused) && (
          <div className="relay">
            {waiting > 0 && <span className="chip">{t('chat.queued', { n: waiting })}</span>}
            <label className="relay-limit">
              <span>{t('chat.relay')}</span>
              <HelpTip text={t('chat.relayHelp')} align="end" />
              <select
                value={room.autoHopLimit ?? 'none'}
                onChange={(e) => void setAuto({ autoHopLimit: e.target.value === 'none' ? null : Number(e.target.value) })}
              >
                <option value="none">{t('chat.relayUnlimited')}</option>
                {[...new Set([0, 1, 2, 3, 4, 6, 8, 10, 15, 20, ...(room.autoHopLimit === null ? [] : [room.autoHopLimit])])]
                  .sort((a, b) => a - b)
                  .map((v) => (
                    <option key={v} value={v}>
                      {v === 0 ? t('chat.relayOff') : v === 1 ? t('chat.relayRound') : t('chat.relayRounds', { n: v })}
                    </option>
                  ))}
              </select>
            </label>
            <button
              type="button"
              className={`icon-btn${room.autoPaused ? ' is-on' : ''}`}
              title={room.autoPaused ? t('chat.resume') : t('chat.pause')}
              aria-label={room.autoPaused ? t('chat.resume') : t('chat.pause')}
              onClick={() => void setAuto({ autoPaused: !room.autoPaused })}
            >
              <Icon name={room.autoPaused ? 'play' : 'pause'} />
            </button>
          </div>
        )}
        {props.onOpenWindow && (
          <button type="button" className="icon-btn" aria-label={t('chat.openWindow')} title={t('chat.openWindow')} onClick={props.onOpenWindow}>
            <Icon name="external" />
          </button>
        )}
        {props.onOpenMembers && (
          <button
            type="button"
            className={`chip-btn members-btn${busyMembers ? ' is-busy' : ''}`}
            title={t('layout.members')}
            aria-label={`${t('layout.members')} (${n})`}
            onClick={props.onOpenMembers}
          >
            <Icon name="users" size={14} />
            {n}
            {busyMembers > 0 && <span className="dot dot-working" aria-hidden="true" />}
            {waitingMembers > 0 && <span className="dot dot-waiting" aria-hidden="true" />}
          </button>
        )}
      </header>
      {props.offline && (
        <div className="banner banner-err" role="status">
          {t('conn.lost')}
        </div>
      )}
      {room.archived && (
        <div className="banner banner-row" role="note">
          <span>{t('chat.archived')}</span>
          <button type="button" onClick={() => void setAuto({ archived: false })}>
            {t('room.unarchive')}
          </button>
        </div>
      )}
      {room.autoPaused && (
        <div className="banner banner-warn" role="note">
          {t('chat.paused')}
        </div>
      )}
      {showMetered && (
        <div className="banner banner-closable" role="note">
          <span>
            {t('chat.metered', {
              list: metered
                .map((m) => `@${m.handle} · ${RUNTIME_NAME[m.runtimeKind]}`)
                .join(', '),
            })}
          </span>
          <button
            type="button"
            className="icon-btn"
            title={t('common.close')}
            aria-label={t('common.close')}
            onClick={() => {
              closedMetered.set(room.id, meteredKey);
              setClosedTick((n) => n + 1);
            }}
          >
            <Icon name="x" size={14} />
          </button>
        </div>
      )}
      {hasMock && (
        <div className="banner" role="note">
          {t('chat.mock')}
        </div>
      )}
      {desktopUpdate && (
        <div className={`banner${desktopUpdate.state === 'releasing' ? '' : ' banner-row'}${desktopUpdate.state === 'blocked' || desktopUpdate.state === 'stale' ? ' banner-closable' : ''}`} role="status">
          <span>
            {desktopUpdate.state === 'blocked'
              ? t('codexUpdate.blocked', { from: desktopUpdate.from, to: desktopUpdate.to ?? '' })
              : desktopUpdate.state === 'releasing'
                ? t('codexUpdate.releasing')
                : desktopUpdate.state === 'released'
                  ? desktopUpdate.left
                    ? t('codexUpdate.releasedLeft', { n: desktopUpdate.left })
                    : desktopUpdate.unverified
                      ? t('codexUpdate.releasedUnverified')
                      : t('codexUpdate.released')
                  : t('codexUpdate.stale')}
          </span>
          {desktopUpdate.state === 'blocked' && (
            <button type="button" disabled={desktopBusy} onClick={() => desktopAction('release')}>
              {t('codexUpdate.release')}
            </button>
          )}
          {desktopUpdate.state === 'released' && (
            <button type="button" disabled={desktopBusy} onClick={() => desktopAction('resume')}>
              {t('codexUpdate.resume')}
            </button>
          )}
          {(desktopUpdate.state === 'blocked' || desktopUpdate.state === 'stale') && (
            <button type="button" className="icon-btn" title={t('common.close')} aria-label={t('common.close')} disabled={desktopBusy} onClick={() => desktopAction('dismiss')}>
              <Icon name="x" size={14} />
            </button>
          )}
        </div>
      )}
      <div className="messages" ref={listRef} onScroll={onListScroll} onMouseUp={pickQuote} onKeyUp={pickQuote} onTouchEnd={pickQuote}>
        {props.messages === null && <div className="empty-room">{t('common.loading')}</div>}
        {props.messages?.length === 0 && (
          <div className="empty-room">
            <Icon name={n === 0 ? 'users' : 'hash'} size={28} />
            <p>{n === 0 ? t('chat.noMembers') : t('chat.noMessages')}</p>
          </div>
        )}
        {rows.slice(start).map((row, j) => {
          const i = start + j;
          const showAvatar = leadsRun(rows[i - 1], row);
          if (row.kind === 'group') {
            const first = row.messages[0]!;
            // Keyed by the first item: the group keeps its open/closed state while new activities are appended.
            return [
              <ActivityGroup key={`g-${first.id}`} messages={row.messages} sender={props.agents[first.senderId]} showAvatar={showAvatar} />,
              ...changesAfter(row.messages),
            ];
          }
          const m = row.message;
          return [
            <MessageItem
              key={m.id}
              message={m}
              sender={m.senderKind === 'agent' ? props.agents[m.senderId] : undefined}
              senderWorkspace={m.senderKind === 'agent' ? workingFolders[m.senderId] : undefined}
              compacting={m.senderKind === 'agent' && m.replyTo !== null && compactCommands.has(m.replyTo)}
              deliveries={byMessage.get(m.id)}
              agents={props.agents}
              members={props.members}
              showAvatar={showAvatar}
              onWithdraw={withdraw}
              onSteer={steerQueued}
              onHandoff={n > 1 ? selectHandoff : undefined}
              onActionError={props.onError}
              offline={props.offline}
              templatesRevision={props.workflowTemplatesRevision}
              compactResume={m.meta?.type === 'notice' && !!m.meta.resume && m.seq < lastUserMessageSeq}
              workflowActivity={m.meta?.type === 'workflow' ? { deliveries: byMessage, pendingApprovals, reviewReplies } : undefined}
            />,
            ...changesAfter([m]),
          ];
        })}
        {!atBottom && (
          <div className="jump-latest">
            <button type="button" className="jump-latest-btn" title={t('chat.toLatest')} aria-label={t('chat.toLatest')} onClick={toLatest}>
              {busyMembers > 0 ? (
                <span className="working-dots" aria-hidden="true">
                  <i />
                  <i />
                  <i />
                </span>
              ) : (
                <Icon name="chevronDown" size={16} />
              )}
            </button>
          </div>
        )}
      </div>
      {quotePop && (
        <QuotePop
          at={quotePop}
          onAdd={() => {
            quoteRef.current?.(quotePop.text, quotePop.from);
            window.getSelection()?.removeAllRanges();
            setQuotePop(null);
          }}
          onClose={closeQuote}
        />
      )}
      {!!props.workflowsWaiting?.length && <ul className="workflow-attention" aria-live="polite">
        {props.workflowsWaiting.map(({ seq, name, reason }) => <li key={seq}>
          <span>{t('flow.pendingNotice', { name, reason: t(`flow.hold.${reason}`) })}</span>
          <button type="button" className="chip-btn" onClick={() => focusWorkflow(seq, true)}>{t('flow.openRun')}</button>
        </li>)}
      </ul>}
      {queuedMessages.length > 0 && (
        <section className="composer-queue" aria-label={t('chat.queued', { n: queuedMessages.length })}>
          {hasMultipleQueued && <span className="composer-queue-count" title={t('chat.queued', { n: queuedMessages.length })}>{queuedMessages.length}</span>}
          <ul id={queueListId} className={`composer-queue-list${queueExpanded ? ' is-expanded' : ''}`}>
            {(queueExpanded ? queuedMessages : queuedMessages.slice(-1)).map((message) => {
              const files = message.attachments?.map((a) => a.name).join(', ') ?? '';
              return (
                <li key={message.id}>
                  {files && <span className="composer-queue-files" title={files}><Icon name="paperclip" size={12} />{message.attachments!.length}</span>}
                  <span className="composer-queue-preview" title={message.body || files}>{message.body || files}</span>
                  <MessageDeliveryChips message={message} deliveries={byMessage.get(message.id)} agents={props.agents}
                    onWithdraw={withdraw} onSteer={steerQueued} compact />
                </li>
              );
            })}
          </ul>
          {hasMultipleQueued && (
            <button type="button" className="composer-queue-toggle" aria-controls={queueListId}
              aria-expanded={queueExpanded} aria-label={t(queueExpanded ? 'chat.collapseQueue' : 'chat.expandQueue')}
              title={t(queueExpanded ? 'chat.collapseQueue' : 'chat.expandQueue')}
              onClick={() => setExpandedQueueRoom(queueExpanded ? null : room.id)}>
              <Icon name="chevronDown" size={14} />
            </button>
          )}
        </section>
      )}
      <Composer
        key={room.id}
        quoteRef={quoteRef}
        handoffRef={handoffRef}
        workflowPickerRef={workflowPicker}
        workflowPickerButtonRef={workflowPickerButton}
        steerSkipsRef={steerSkipsRef}
        roomId={room.id}
        lastUserSeq={props.messages?.findLast((message) => message.senderKind === 'user')?.seq}
        history={history}
        roomName={room.name}
        workflowTemplatesRevision={props.workflowTemplatesRevision}
        members={props.members}
        memberWorkspaces={workingFolders}
        addAttachmentsRef={addAttachmentsRef}
        runtimes={props.runtimes}
        defaultMemberId={defaultMemberId}
        onOpenMember={props.onOpenMember}
        onSend={props.onSend}
        onMessageSent={(message) => {
          if (message.meta?.type === 'workflow') focusWorkflow(message.seq, false);
        }}
        onError={props.onError}
        offline={props.offline}
      />
    </section>
  );
}
