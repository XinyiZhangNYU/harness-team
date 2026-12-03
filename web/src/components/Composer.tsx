import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ALL_HANDLE, commandFirstName, commonRuntimeCommands, independentReviewRoles, type AgentCommands, type AgentWithStatus, handleKey, parseAddressedSlashCommand, type HandoffRequest, type Message, type PostMessageResponse, type RuntimeCommand, type RuntimeDescriptor, type SteerSkip, type WorkflowStartRequest, type WorkflowTemplate, type WorkflowTemplateList } from '../../../shared/protocol.ts';
import { api, ApiError, newClientMessageId } from '../api.ts';
import { forgetSubmittedDraft, noteSubmittedFileRemoval, pendingSubmissionId, registerQueuedCopyEditor, watchQueuedSend, watchReloadedSend } from '../queued-copies.ts';
import { beginProposalStart, proposalDraftForEdit, proposalStarts, settleProposalStart, subscribeStarts, type StartOutcome } from '../proposal-starts.ts';
import { ADD_QUOTE_EVENT, type AddQuote, BARE_COMMAND, bareCommand, BROWSER_NOTE_EVENT, BROWSER_NOTES_CHANGED_EVENT, type BrowserNote, type BrowserNotesChanged, browserNoteFile, clearSentDraft, commandQuery, completeMention, draftValue, handoffSubmissionId, savedHandoffSubmissionId, historyStep, implicitCommandQuery, loadComposerDraft, matchCommands, preferredCommandIndex, mentionQuery, menuKey, onFirstLine, onLastLine, pastRecipients, proposalDraftScope, type Quote, saveDraft, storedDraft, trailingFlow, withQuotes, workflowCommandTask, type WorkflowDraft } from '../composer-logic.ts';
import { ATTACH_FILES_EVENT, useAttachmentDrafts, type DraftAttachment } from '../attachments.ts';
import { DraftStrip } from './Attachments.tsx';
import { VoiceButton } from './VoiceButton.tsx';
import { composerShown, composerShowsOf, registerTranscriptSink, returnFiles, stillWanted, stopDictation, takeReturnedFiles, transcriptSink as shownSink, withdrawFile, workflowKey, type SentParts, type TranscriptSink } from '../voice-input.ts';
import { HandoffDraftBlock, type HandoffDraft, type HandoffSelection, useHandoffPreview } from './Handoff.tsx';
import { Dialog, errorText } from './Dialog.tsx';
import { DeleteWorkflowTemplateDialog } from './DeleteWorkflowTemplateDialog.tsx';
import { useLocalized, useT } from '../i18n.tsx';
import { Icon } from './Icon.tsx';
import { configSummary } from './MembersPanel.tsx';
import { EDIT_WORKFLOW_PROPOSAL_EVENT, type EditWorkflowProposal, WorkflowDraftBlock } from './Workflow.tsx';
import { workflowInheritedBindings } from '../workflow-template.ts';
import { workflowSteps } from '../workflow-template.ts';

/**
 * Chrome on Android offers a sound recorder, and asks for the microphone first, whenever a file input accepts audio
 * (no accept list counts as accepting everything). There it lists every other kind instead: videos still come from
 * the gallery or the files app. Elsewhere any file.
 */
const ANDROID_ATTACH_ACCEPT =
  typeof navigator !== 'undefined' && /Android/i.test(navigator.userAgent) ? 'image/*,video/*,text/*,application/*,font/*,model/*,message/*' : undefined;

type Suggestion = Pick<AgentWithStatus, 'id' | 'handle' | 'displayName'> & { isMock?: boolean };
type ComposerCommand = Omit<RuntimeCommand, 'action'> & { action: RuntimeCommand['action'] | 'workflow' };

/**
 * Commands and skills are specific to the member's effective folder in this room. Refresh after five minutes or a failure.
 */
const commandCache = new Map<string, { at: number; data: AgentCommands | null; loading: boolean; error: unknown }>();
const COMMANDS_TTL_MS = 5 * 60_000;
/** Every mounted composer re-renders when a listing it may show starts or finishes. */
const commandListeners = new Set<() => void>();
const commandsChanged = () => commandListeners.forEach((f) => f());

function loadCommands(agentId: string, roomId: string, key: string, refresh = false) {
  const hit = commandCache.get(key);
  if (hit?.loading) return;
  commandCache.set(key, { at: Date.now(), data: hit?.data ?? null, loading: true, error: null });
  commandsChanged();
  api
    .agentCommands(agentId, refresh, roomId)
    .then((data) => commandCache.set(key, { at: Date.now(), data, loading: false, error: null }))
    .catch((error) => commandCache.set(key, { at: Date.now(), data: hit?.data ?? null, loading: false, error }))
    .finally(commandsChanged);
}

/** Quotes not yet sent, per room (kept while this window is open, also across room switches). */
/** Steering is Cmd+Enter on macOS, Ctrl+Enter elsewhere (the keydown handler takes either). */
const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform);

const roomQuotes = new Map<string, Quote[]>();
const roomHandoffs = new Map<string, HandoffDraft>();
// A matching text value can also be a draft that the user edited after sending, including in a later mount.
const draftEdits = new Map<string, number>();

const handoffAddress = (draft: HandoffDraft) => `@${draft.toHandle} `;
function withoutHandoffAddress(text: string, draft: HandoffDraft | undefined): string {
  if (!draft) return text;
  const address = handoffAddress(draft);
  if (text === address.trimEnd()) return '';
  return text.startsWith(address) ? text.slice(address.length) : text;
}

function draftContent(files: DraftAttachment[], quotes: Quote[], handoff?: HandoffDraft) {
  const kept = files.filter(file => file.state !== 'removing');
  return {
    attachments: kept.map(file => file.info ?? null),
    returnedFiles: kept.flatMap(file => file.withdrawn && file.info ? [file.info] : []),
    quotes,
    handoff: handoff?.restored ? handoff : undefined,
  };
}

interface ComposerProps {
  roomName: string;
  members: AgentWithStatus[];
  memberWorkspaces?: Record<string, string>;
  workflowPickerRef?: { current: (() => void) | null };
  workflowPickerButtonRef?: { current: HTMLButtonElement | null };
  addAttachmentsRef?: { current: ((files: File[]) => void) | null };
  /** The members' runtimes, for the slash commands each offers. */
  runtimes: RuntimeDescriptor[];
  /** The one member a message without an @mention goes to (a "/command" typed alone goes there too). */
  defaultMemberId?: string | null;
  /** Opens a member's settings (where /model and /effort are changed). */
  onOpenMember?: (agentId: string) => void;
  onSend: (body: string, clientMessageId: string, attachmentIds: string[], steer: boolean, quotedFrom: string[], handoff?: HandoffRequest, workflow?: WorkflowStartRequest, attachmentSources?: Record<string, string[]>) => Promise<PostMessageResponse>;
  onMessageSent?: (message: Message) => void;
  lastUserSeq?: number;
  workflowTemplatesRevision?: number;
  onError: (err: unknown) => void;
  /** No live connection to the server: typing is fine, sending waits until it is back. */
  offline?: boolean;
  /** The room (its unsent draft is kept per room in this browser). */
  roomId: string;
  /** What the local user sent in this room, oldest first (↑ / ↓ recall); read when browsing starts. */
  history: () => string[];
  /** Set by the composer: adds text selected in the chat as a quote. */
  quoteRef?: { current: ((text: string, from: string[]) => void) | null };
  handoffRef?: { current: HandoffSelection | null };
  /** Members a queued message added to the running turn (from its delivery chips) still waits for. */
  steerSkipsRef?: { current: ((skips: SteerSkip[]) => void) | null };
}

/** Editing a proposal gets its own saved composer. Keep the normal composer mounted, including pending uploads. */
export function Composer(props: ComposerProps) {
  const t = useT();
  const proposalDraftId = proposalDraftScope(props.roomId);
  const [editing, setEditing] = useState<ReturnType<typeof loadComposerDraft> | null>(() => {
    const saved = loadComposerDraft(proposalDraftId);
    return saved.workflow?.proposalMessageId ? saved : null;
  });
  const { roomId } = props;
  const starts = useSyncExternalStore(subscribeStarts, () => proposalStarts(roomId), () => proposalStarts(roomId));
  const proposalId = editing?.workflow?.proposalMessageId;
  const current = starts.find((entry) => entry.proposalId === proposalId);
  const submittedText = current && current.state !== 'rejected' ? current.draft.text : undefined;
  const [checkVersion, retryCheck] = useState(0);
  const leaveEditor = useCallback(() => {
    saveDraft(proposalDraftId, '');
    roomQuotes.delete(proposalDraftId);
    setEditing(null);
  }, [proposalDraftId]);
  const closeProposal = () => {
    if (current?.state === 'rejected') settleProposalStart(roomId, current.proposalId, current.requestId, 'discarded');
    leaveEditor();
  };
  const visibleProposal = useRef(proposalId);
  visibleProposal.current = proposalId;
  useEffect(() => {
    if (props.offline) return;
    let active = true;
    for (const entry of starts) {
      if (entry.state !== 'unknown') continue;
      void api.messageReceipt(roomId, entry.requestId).then(({ message }) => {
        if (!active || !proposalStarts(roomId).includes(entry)) return;
        if (message && visibleProposal.current === entry.proposalId) leaveEditor();
        settleProposalStart(roomId, entry.proposalId, entry.requestId, message ? 'accepted' : 'rejected');
      }, () => { /* Keep the editor locked until reconnect, reopen or a manual receipt check. */ });
    }
    return () => { active = false; };
  }, [starts, roomId, props.offline, proposalId, checkVersion, leaveEditor]);
  return <>
    <RoomComposer {...props} draftId={props.roomId} active={!editing} onEditProposal={setEditing} />
    {editing && <RoomComposer {...props} draftId={proposalDraftId} initial={editing} active={submittedText === undefined} onCloseProposal={closeProposal} />}
    {submittedText !== undefined && <div className="composer has-quotes">
      <div className="workflow-draft"><div className="quote-strip">
        <span role="status">{t(current?.state === 'unknown' ? 'flow.startUnconfirmed' : 'flow.awaitingStart')}</span>
        {current?.state === 'unknown' && <button type="button" className="link-btn" disabled={props.offline} onClick={() => retryCheck((n) => n + 1)}>{t('flow.checkStart')}</button>}
        <button type="button" className="link-btn" onClick={leaveEditor}>{t('flow.backToMessage')}</button>
      </div></div>
      <textarea aria-label={t('flow.task')} placeholder={t('flow.task')} value={submittedText} readOnly />
    </div>}
  </>;
}

function RoomComposer(props: ComposerProps & {
  draftId: string;
  active: boolean;
  initial?: ReturnType<typeof loadComposerDraft>;
  onEditProposal?: (draft: ReturnType<typeof loadComposerDraft>) => void;
  onCloseProposal?: () => void;
}) {
  const t = useT();
  const lz = useLocalized();
  const fileRef = useRef<HTMLInputElement>(null);
  const [initialDraft] = useState(() => props.initial ?? loadComposerDraft(props.draftId));
  const [handoff, setHandoff] = useState(() => initialDraft.workflow === undefined ? initialDraft.handoff ?? roomHandoffs.get(props.draftId) : undefined);
  const [workflow, setWorkflow] = useState(initialDraft.workflow);
  const [initialMessageId] = useState(() => initialDraft.workflow?.clientMessageId ?? savedHandoffSubmissionId(initialDraft));
  const savedFileOwner = workflow !== undefined ? 'workflow' : handoff?.restored ? 'handoff' : undefined;
  const atts = useAttachmentDrafts(props.roomId, t, props.onError, savedFileOwner, initialDraft.attachments ?? initialDraft.returnedFiles,
    initialMessageId, initialDraft.returnedFiles, handoff?.restored ? handoff.input : undefined);
  const addAttachments = atts.add;
  useEffect(() => {
    if (!props.active) return;
    const sink = props.addAttachmentsRef;
    if (sink) sink.current = addAttachments;
    const onAttach = (event: Event) => {
      const files = (event as CustomEvent<File[]>).detail;
      if (Array.isArray(files) && files.length) addAttachments(files);
    };
    window.addEventListener(ATTACH_FILES_EVENT, onAttach);
    return () => {
      if (sink) sink.current = null;
      window.removeEventListener(ATTACH_FILES_EVENT, onAttach);
    };
  }, [addAttachments, props.addAttachmentsRef, props.active]);
  const workflowNow = useRef(workflow);
  workflowNow.current = workflow;
  const [recoverPicker, setRecoverPicker] = useState(false);
  const [shortcutPicker, setShortcutPicker] = useState(false);
  const [deletingTemplate, setDeletingTemplate] = useState<WorkflowTemplate | null>(null);
  const flowPickerRef = useRef<HTMLDivElement>(null);
  const [flowCatalog, setFlowCatalog] = useState<WorkflowTemplateList | null>(null);
  const [flowCatalogError, setFlowCatalogError] = useState<unknown>(null);
  const [flowReload, setFlowReload] = useState(0);
  const [text, setText] = useState(() => (handoff ? handoffAddress(handoff) : '') + initialDraft.text);
  const { preview, error: previewError, refresh: refreshPreview } = useHandoffPreview(handoff?.input, !!props.offline);
  const [handoffConflict, setHandoffConflict] = useState<ApiError | null>(null);
  const [withdrawnHandoffId, setWithdrawnHandoffId] = useState<string>();
  const [caret, setCaret] = useState(0);
  const [sending, setSending] = useState(false);
  const [highlight, setHighlight] = useState<number | null>(null);
  // Esc hides the pop-up list for the text and caret it was pressed at.
  const [dismissed, setDismissed] = useState<string | null>(null);
  // ↑ / ↓ through what was sent: the entry shown (null = the draft), and the draft kept while browsing.
  const [browse, setBrowse] = useState<number | null>(null);
  const browseNow = useRef<number | null>(null);
  browseNow.current = browse;
  /** Voice input is putting words into the text box (read-only until it ends; see the transcript sink below). */
  const [dictating, setDictating] = useState(false);
  const draft = useRef('');
  const sent = useRef<string[]>([]);
  const [, setTick] = useState(0);
  const ref = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const listId = `${useId()}-list`;
  const sendTipId = `${useId()}-send-tip`;
  const optionId = (i: number) => `${listId}-${i}`;
  // The text as last rendered, and whether this composer is still shown (a send can finish after a room switch).
  const textNow = useRef(text);
  textNow.current = text;
  const [quotes, setQuotes] = useState<Quote[]>(() => initialDraft.quotes ?? roomQuotes.get(props.draftId) ?? []);
  const [openQuote, setOpenQuote] = useState<string | null>(null);
  /** "@all /compact" waiting for the user to accept the billed requests of these chat members. */
  const [billed, setBilled] = useState<AgentWithStatus[] | null>(null);
  /** Members a Ctrl+Enter message was queued for instead (shown for a few seconds). */
  const [steerSkips, setSteerSkips] = useState<SteerSkip[]>([]);
  useEffect(() => {
    if (!steerSkips.length) return;
    const timer = setTimeout(() => setSteerSkips([]), 5000);
    return () => clearTimeout(timer);
  }, [steerSkips]);
  const quotesNow = useRef(quotes);
  quotesNow.current = quotes;
  useEffect(() => {
    if (quotes.length) roomQuotes.set(props.draftId, quotes);
    else roomQuotes.delete(props.draftId);
  }, [props.draftId, quotes]);
  const patchQuote = (id: string, patch: Partial<Quote>) => setQuotes((qs) => qs.map((q) => (q.id === id ? { ...q, ...patch } : q)));
  const removeQuote = (id: string) => {
    const q = quotes.find((x) => x.id === id);
    setQuotes((qs) => qs.filter((x) => x.id !== id));
    setOpenQuote((o) => (o === id ? null : o));
    ref.current?.focus();
    // A comment from the built-in browser: its screenshot goes with it, and its pin in the page.
    if (q?.kind === 'browser' && q.number) {
      dropNoteFiles(q.number);
      window.dispatchEvent(new CustomEvent<BrowserNotesChanged>(BROWSER_NOTES_CHANGED_EVENT, { detail: { roomId: props.roomId, removed: q.number } }));
    }
  };
  const dropNoteFiles = (n?: number) => {
    const prefix = n === undefined ? 'browser-annotation-' : browserNoteFile(n);
    for (const d of atts.drafts) if (d.name.startsWith(prefix)) atts.remove(d.key);
  };
  // Comments made in the built-in browser come in as quotes of this chat; edits, deletions, discarding and sending
  // made in the page follow.
  const browserNote = useRef<(note: BrowserNote) => void>(() => {});
  browserNote.current = (note) => {
    if (note.action === 'edit') {
      setQuotes((qs) => qs.map((q) => (q.kind === 'browser' && q.number === note.number ? { ...q, note: note.comment } : q)));
    } else if (note.action === 'remove' || note.action === 'discard') {
      const only = note.action === 'remove' ? note.number : null;
      const gone = (q: Quote) => q.kind === 'browser' && (only === null || q.number === only);
      setOpenQuote((o) => (quotes.some((q) => q.id === o && gone(q)) ? null : o));
      setQuotes((qs) => qs.filter((q) => !gone(q)));
      dropNoteFiles(only ?? undefined);
    } else if (note.action === 'send') {
      void latestSend.current();
    }
  };
  useEffect(() => {
    if (!props.active) return;
    let current = true;
    const onQuote = (event: Event) => {
      const q = (event as CustomEvent<AddQuote>).detail;
      if (!q || q.roomId !== props.roomId) return;
      setQuotes((qs) => [...qs, { id: newClientMessageId(), text: q.text, note: q.note, from: [], ...(q.kind && { kind: q.kind }), ...(q.number && { number: q.number }) }]);
    };
    const onNote = (event: Event) => {
      const note = (event as CustomEvent<BrowserNote>).detail;
      if (note?.roomId === props.roomId) browserNote.current(note);
    };
    // A member's proposal to edit (its card's "Edit template"): its template, members and task, in the workflow block.
    const onProposal = (event: Event) => {
      const p = (event as CustomEvent<EditWorkflowProposal>).detail;
      if (!p || p.roomId !== props.roomId) return;
      if (sending || dictating || !props.onEditProposal) return props.onError(new Error(t('flow.finishDraftFirst')));
      const submitted = proposalStarts(props.roomId).find((entry) => entry.proposalId === p.messageId);
      if (submitted && (submitted.state !== 'rejected' || submitted.draft.workflow?.template.id === p.proposal.templateId)) return props.onEditProposal(proposalDraftForEdit(submitted, p.bindingChanges));
      void api.workflowTemplates(props.roomId).then((list) => {
        if (!current) return;
        const template = list.templates.find((x) => x.id === p.proposal.templateId);
        if (!template) throw new Error(t('flow.proposalTemplateMissing'));
        props.onEditProposal?.({ text: p.proposal.task, quotes: [], attachments: [], workflow: {
          template: { ...template, def: p.proposal.def }, def: p.proposal.def, bindings: p.bindings,
          clientMessageId: newClientMessageId(), proposalMessageId: p.messageId, saveAsNew: true } });
      }).catch((error: unknown) => props.onError(error));
    };
    window.addEventListener(ADD_QUOTE_EVENT, onQuote);
    window.addEventListener(BROWSER_NOTE_EVENT, onNote);
    window.addEventListener(EDIT_WORKFLOW_PROPOSAL_EVENT, onProposal);
    return () => {
      current = false;
      window.removeEventListener(ADD_QUOTE_EVENT, onQuote);
      window.removeEventListener(BROWSER_NOTE_EVENT, onNote);
      window.removeEventListener(EDIT_WORKFLOW_PROPOSAL_EVENT, onProposal);
    };
  }, [props.roomId, props.active, props.onEditProposal, sending, dictating, t, props.onError]);
  useEffect(() => {
    if (!props.active || !props.quoteRef) return;
    const sink = props.quoteRef;
    sink.current = (text, from) => {
      setQuotes((qs) => [...qs, { id: newClientMessageId(), text, note: '', from }]);
      setOpenQuote(null);
      ref.current?.focus();
    };
    return () => {
      sink.current = null;
    };
  }, [props.active, props.quoteRef]);
  useEffect(() => {
    if (!props.active || !props.steerSkipsRef) return;
    const sink = props.steerSkipsRef;
    sink.current = (skips) => setSteerSkips(skips);
    return () => {
      sink.current = null;
    };
  }, [props.active, props.steerSkipsRef]);
  const adoptAttachments = atts.adopt;
  const currentFiles = atts.currentDrafts;
  /** Track what this window last wrote so an empty composer cannot clear another window's newer draft. */
  const ownDraft = useRef<string | null | undefined>(undefined);
  const persistDraft = useCallback((typed: string, flow: WorkflowDraft | null | undefined, content: ReturnType<typeof draftContent>) => {
    if (ownDraft.current === undefined) ownDraft.current = storedDraft(props.draftId);
    const publish = draftValue(typed, flow, content) !== null || storedDraft(props.draftId) === ownDraft.current;
    ownDraft.current = saveDraft(props.draftId, typed, flow, content, publish);
  }, [props.draftId]);
  const [withdrawalNeedsSpace, setWithdrawalNeedsSpace] = useState(false);
  const [waitingHandoff, setWaitingHandoff] = useState(false);
  const [dictatedTick, setDictatedTick] = useState(0);
  useLayoutEffect(() => {
    setWithdrawalNeedsSpace(false);
    setWaitingHandoff(false);
    if (!props.active || props.onCloseProposal || workflow !== undefined || handoff || sending || dictating || sendWhenDictated.current) return;
    return registerQueuedCopyEditor(props.roomId, ({ body, attachments, handoff: restored }) => {
      if (handoffNow.current || workflowNow.current !== undefined) return false;
      const cur = browseNow.current !== null ? draft.current : textNow.current;
      if (restored && (cur || quotesNow.current.length || currentFiles().some(d => !attachments.some(f => f.id === d.info?.id)))) {
        setWaitingHandoff(true);
        return false;
      }
      if (!adoptAttachments(attachments, true)) {
        setWithdrawalNeedsSpace(true);
        return false;
      }
      // While ↑ shows a sent (or withdrawn) message, the draft is the one kept before browsing, not the entry shown: an
      // entry only looked at is never saved as a draft (#21449).
      const next = restored ? handoffAddress(restored) + (body === `@${restored.toHandle}` ? '' : body) :
        body && cur ? `${body}\n${cur}` : body || cur;
      if (restored) {
        roomHandoffs.set(props.roomId,restored);
        setHandoff(restored);
        handoffNow.current = restored;
        setHandoffConflict(null);
      }
      // Persist the new owner before the withdrawal queue gives up its backup and its attachment references.
      persistDraft(withoutHandoffAddress(next, restored), undefined, draftContent(currentFiles(), quotesNow.current, restored));
      textNow.current = next;
      // Browsing ends now, not at the next render: a second copy arriving before it merges with this one (#21499).
      browseNow.current = null;
      setBrowse(null);
      setText(next);
      requestAnimationFrame(() => {
        const el = ref.current;
        if (!el) return;
        el.focus();
        const pos = restored || !body ? next.length : body.length;
        el.setSelectionRange(pos, pos);
        setCaret(pos);
      });
    }, props.onError);
  }, [props.active, props.onCloseProposal, workflow, handoff, sending, dictating, dictatedTick, props.offline, props.roomId, adoptAttachments, currentFiles, persistDraft, atts.drafts, !text, quotes.length, props.onError]);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    const f = () => setTick((n) => n + 1);
    commandListeners.add(f);
    return () => {
      mounted.current = false;
      commandListeners.delete(f);
    };
  }, []);

  const workflowVersion = useRef<{ sourceId: string; clientMessageId: string; payload: string } | null>(null);
  const sentWorkflowReset = useRef(false);
  const savedWorkflowDraft = useRef<string | null>(null);
  // A restored copy keeps its key. Editing anything sent with it gives this window a new key.
  useLayoutEffect(() => {
    // A queue delivery during this commit has already saved a newer snapshot.
    if (browse !== null || text !== textNow.current || handoff !== handoffNow.current || atts.drafts !== currentFiles()) return;
    if (sentWorkflowReset.current) {
      sentWorkflowReset.current = false;
      return;
    }
    const typed = withoutHandoffAddress(text, handoff);
    const content = draftContent(atts.drafts, quotes, handoff);
    const attachments = content.attachments;
    let savedWorkflow = workflow;
    if (workflow) {
      const sourceId = workflow.clientMessageId;
      const payload = JSON.stringify([withQuotes(quotes, typed.trim()), workflow.template.id, workflow.def, workflow.bindings, attachments.map((file) => file?.id ?? null)]);
      const previous = workflowVersion.current;
      const clientMessageId = previous?.sourceId !== sourceId ? sourceId :
        previous.payload === payload ? previous.clientMessageId : newClientMessageId();
      workflowVersion.current = { sourceId, clientMessageId, payload };
      savedWorkflow = { ...workflow, clientMessageId };
    } else workflowVersion.current = null;
    const saved = savedWorkflow === undefined ? null : JSON.stringify([typed, savedWorkflow, attachments, quotes]);
    // Checking a file changes its displayed status but does not edit the shared draft.
    if (saved !== null && saved === savedWorkflowDraft.current) return;
    savedWorkflowDraft.current = saved;
    persistDraft(typed, savedWorkflow, content);
  }, [text, browse, handoff, workflow, atts.drafts, currentFiles, quotes, persistDraft]);
  const sendInProgress = useRef<object | null>(null);
  const pendingSend = useRef<{ id: string; baseId?: string; payload: string; reconcile: () => Promise<boolean>; unwatch: (accepted?: boolean) => void } | null>(null);
  useEffect(() => {
    const pending = pendingSend.current;
    if (props.offline || !pending) return;
    // A chat update or reconnect can arrive before the POST response. Give the normal response time to finish first.
    const timer = setTimeout(() => {
      if (pendingSend.current === pending) void pending.reconcile();
    }, 300);
    return () => clearTimeout(timer);
  }, [props.lastUserSeq, props.offline]);

  // Grows with the text up to about six lines, then scrolls. Measured again when its width changes: a page laid out
  // while hidden (a background tab) measures at no width, and a resized window or sidebar rewraps the text.
  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const fit = () => {
      el.style.height = 'auto';
      const lh = parseFloat(getComputedStyle(el).lineHeight) || 20;
      const max = Math.round(lh * 6 + 12);
      el.style.height = `${Math.min(el.scrollHeight, max)}px`;
      el.style.overflowY = el.scrollHeight > max ? 'auto' : 'hidden';
    };
    fit();
    let width = el.clientWidth;
    const ro = new ResizeObserver(() => {
      if (el.clientWidth === width) return;
      width = el.clientWidth;
      fit();
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [text, props.active]);

  // No pop-up list while a sent message is only being looked at (↓ keeps walking through them).
  const listOff = dictating || !!handoff || !!workflow || browse !== null || dismissed === `${caret}:${text}`;
  const workflowNeedsRecovery = workflow === null;
  const hasWorkflowMembers = props.members.some((member) => !member.deletedAt);
  const flowTask = handoff || workflow !== undefined ? null : workflowCommandTask(text);
  // "task /flow": unlike "/flow" first, closing the picker (Esc) leaves a message that can be sent as it is. While only
  // its start is typed ("task /", "任务/fl") the command list offers /flow.
  const flowStart = handoff || workflow !== undefined || flowTask !== null ? null : trailingFlow(text, caret);
  const flowTail = flowStart && flowStart.partial.toLowerCase() === 'flow' ? flowStart.task : null;
  // Closed (Esc, a click elsewhere): "task /flow" opens again once the caret moves, as the command list does; "/flow"
  // first stays closed while the text is the same (its task follows, where the caret goes to edit it).
  const flowKey = flowTask === null && flowTail !== null && !shortcutPicker ? `tail:${caret}:${text}` : `flow:${text}`;
  const flowMenu = props.active && !listOff && dismissed !== flowKey && (hasWorkflowMembers && (flowTask !== null || flowTail !== null || shortcutPicker) || workflowNeedsRecovery && recoverPicker);
  const closeFlowPicker = useCallback(() => {
    setShortcutPicker(false);
    setRecoverPicker(false);
    setDismissed(flowKey);
  }, [flowKey]);
  useEffect(() => {
    if (!flowMenu || deletingTemplate) return;
    const onPointerDown = (event: PointerEvent) => {
      if (!(event.target instanceof Node) || flowPickerRef.current?.contains(event.target) ||
          props.workflowPickerButtonRef?.current?.contains(event.target)) return;
      closeFlowPicker();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && !event.defaultPrevented && !event.isComposing) closeFlowPicker();
    };
    document.addEventListener('pointerdown', onPointerDown, true);
    document.addEventListener('keydown', onKeyDown);
    return () => {
      document.removeEventListener('pointerdown', onPointerDown, true);
      document.removeEventListener('keydown', onKeyDown);
    };
  }, [flowMenu, deletingTemplate, closeFlowPicker, props.workflowPickerButtonRef]);
  const loadFlow = flowMenu || !!workflow;
  useEffect(() => {
    if (!loadFlow || props.offline) return;
    let active = true;
    api.workflowTemplates(props.roomId).then(
      (catalog) => {
        if (!active) return;
        setFlowCatalog(catalog);
        setFlowCatalogError(null);
      },
      (error: unknown) => {
        if (active) setFlowCatalogError(error);
      },
    );
    return () => { active = false; };
  }, [loadFlow, props.offline, props.roomId, props.workflowTemplatesRevision, flowReload]);
  const flowTemplates = useMemo(() => {
    const templates = flowCatalog?.templates ?? [];
    const last = flowCatalog?.last?.templateId;
    return last ? [...templates].sort((a, b) => Number(b.id === last) - Number(a.id === last)) : templates;
  }, [flowCatalog]);
  const readOnlyMembers = useMemo(() => new Set(flowCatalog?.readOnlyAgentIds ?? []), [flowCatalog]);
  const blindMembers = useMemo(() => new Set(flowCatalog?.blindAgentIds ?? []), [flowCatalog]);
  const mention = listOff || flowMenu || flowTask !== null || workflowNeedsRecovery ? null : mentionQuery(text, caret);
  const suggestions = useMemo((): Suggestion[] => {
    if (!mention) return [];
    const list: Suggestion[] = props.members.filter(
      (a) => a.handle.toLowerCase().startsWith(mention.query) || a.displayName.toLowerCase().includes(mention.query),
    );
    if (props.members.length > 1 && ALL_HANDLE.startsWith(mention.query)) list.push({ id: '@all', handle: ALL_HANDLE, displayName: t('composer.everyone') });
    return list;
  }, [mention?.query, mention?.start, props.members, t]);

  const memberByHandle = (handle: string) => props.members.find((a) => handleKey(a.handle) === handleKey(handle));
  const commandsOf = (a: AgentWithStatus | undefined): RuntimeCommand[] =>
    (a && props.runtimes.find((r) => r.kind === a.runtimeKind)?.capabilities.commands) || [];
  const batchTargets = (handles: string[]): AgentWithStatus[] => {
    const keys = new Set(handles.map(handleKey));
    const all = keys.delete(ALL_HANDLE);
    const found = [...keys].map(memberByHandle).filter((a): a is AgentWithStatus => !!a);
    if (found.length !== keys.size) return [];
    return all ? props.members : found;
  };
  const fallback = props.members.find((a) => a.id === props.defaultMemberId);
  const cmd = mention || listOff || flowTask !== null || flowMenu || workflowNeedsRecovery ? null :
    (commandQuery(text, caret) ?? implicitCommandQuery(text, caret, fallback?.handle) ??
      (flowStart && flowTail === null && hasWorkflowMembers ? { start: flowStart.start, end: flowStart.end, query: text.slice(flowStart.start + 1, caret).toLowerCase(), implicit: true } : null));
  const cmdAgent = cmd?.handle ? memberByHandle(cmd.handle) : undefined;
  const groupCmd = !!cmd?.handles && (cmd.handles.length > 1 || handleKey(cmd.handles[0]!) === ALL_HANDLE);

  // The member's skills are listed by its own runtime (on demand, when "@member /" is typed). A runtime without skills
  // (API members, …) is not asked: its commands are those of the runtime description, and no Skills section shows.
  const skillsListed = !!cmdAgent && !!props.runtimes.find((r) => r.kind === cmdAgent.runtimeKind)?.capabilities.skills;
  const commandKey = cmdAgent ? JSON.stringify([props.roomId, cmdAgent.id, props.memberWorkspaces?.[cmdAgent.id]]) : '';
  useEffect(() => {
    if (!cmdAgent || !skillsListed) return;
    const hit = commandCache.get(commandKey);
    // A failed listing is not kept for 5 minutes: it is asked again each time the list opens.
    if (!hit || (!hit.loading && (!!hit.error || Date.now() - hit.at > COMMANDS_TTL_MS))) loadCommands(cmdAgent.id, props.roomId, commandKey);
  }, [commandKey, skillsListed]);
  const listed = cmdAgent && skillsListed ? commandCache.get(commandKey) : undefined;
  /** Why the listing failed: the status the computer answered with, or that it was not reached. */
  const listFailure = (e: unknown): string => {
    if (e instanceof ApiError) {
      const why = errorText(e);
      return why ? `HTTP ${e.status} · ${why}` : `HTTP ${e.status}`;
    }
    return e instanceof TypeError ? t('composer.skillsUnreachable') : errorText(e);
  };
  // Use the runtime description until the member's own list arrives. HT runs settings, session and diff locally.
  const builtins = cmd && cmdAgent ? matchCommands(listed?.data?.commands ?? commandsOf(cmdAgent), cmd.query) : [];
  const skills = cmd && cmdAgent ? matchCommands(listed?.data?.skills ?? [], cmd.query) : [];
  const sharedCommands = groupCmd ? matchCommands(commonRuntimeCommands(batchTargets(cmd!.handles!).map(commandsOf)), cmd!.query) : [];
  // Also with members mentioned after the word: "/flo @a task" may be the start of "/flow" and its task (#24508).
  const roomCommands: ComposerCommand[] = (cmd?.implicit || cmd?.commandFirst) && hasWorkflowMembers
    ? matchCommands<ComposerCommand>([{ name: 'flow', action: 'workflow', description: t('flow.command') }], cmd.query)
    : [];
  const htCommands = [...roomCommands, ...builtins.filter(({ action }) => action === 'settings' || action === 'session' || action === 'diff')];
  const harnessCommands = groupCmd ? sharedCommands : builtins.filter(({ action }) => action === 'native');
  const commands = [...htCommands, ...harnessCommands, ...skills];
  const commandMenu = !!cmd && (htCommands.length > 0 || !!cmdAgent || groupCmd);
  // Only the composer's own text decides: a bare "/name" gets a hint instead of being sent as chat.
  const bare = !listOff && workflow === undefined && flowTask === null && !fallback && !mention && !commandMenu && BARE_COMMAND.test(text.slice(0, caret)) && !commandFirstName(text) && !text.slice(0, caret).includes('\n');
  const listLength = flowMenu ? flowTemplates.length : suggestions.length || commands.length;
  // A list is shown (the command list also when nothing matches); Esc closes it.
  const menuOpen = flowMenu || suggestions.length > 0 || commandMenu;
  const defaultHighlight = cmd ? preferredCommandIndex(commands, cmd.query) : 0;
  const active = listLength > 0 ? Math.min(highlight ?? defaultHighlight, listLength - 1) : -1;

  // Keep the highlighted row in view in a long (scrolling) list.
  useEffect(() => {
    (flowMenu ? flowPickerRef.current : listRef.current)?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' });
  }, [active, listLength, flowMenu]);

  // Caret to place once the new text is rendered. Set in a layout effect (before the next key event), not a later
  // animation frame, which could land after a key typed right away and move the caret back in front of it.
  const pendingCaret = useRef<number | null>(null);
  const selectionRef = props.handoffRef;
  const handoffNow = useRef(handoff);
  handoffNow.current = handoff;
  const currentHandoffId = () => {
    const card = handoffNow.current;
    return card && handoffSubmissionId(card, withoutHandoffAddress(textNow.current, card),
      currentFiles().filter(f => f.state !== 'removing').map(f => f.info?.id ?? null), quotesNow.current);
  };
  useEffect(() => {
    const open = props.workflowPickerRef;
    if (!props.active || !open) return;
    open.current = () => {
      if (sending) return;
      if (flowMenu) {
        closeFlowPicker();
        ref.current?.focus();
        return;
      }
      if (workflow === undefined && !handoff) setShortcutPicker(true);
      else if (workflow === null) setRecoverPicker(true);
      if (browse !== null) setText(draft.current);
      setBrowse(null);
      setDismissed(null);
      setHighlight(null);
      ref.current?.focus();
    };
    return () => { open.current = null; };
  }, [props.active, props.workflowPickerRef, sending, workflow, handoff, browse, flowMenu, closeFlowPicker]);
  useEffect(() => {
    if (!props.active || !selectionRef) return;
    selectionRef.current = (source, target, mode, fromHandle) => {
      if (sending) return;
      if (props.onCloseProposal) return props.onError(new Error(t('flow.finishDraftFirst')));
      const next: HandoffDraft = {
        input: { sourceMessageId: source.id, toAgentId: target.id, mode },
        sourceSeq: source.seq,
        fromHandle,
        toHandle: target.handle,
        clientMessageId: newClientMessageId(),
        whenBusy: 'wait',
      };
      const body = handoffAddress(next) + withoutHandoffAddress(textNow.current, handoffNow.current);
      setWorkflow(undefined);
      setRecoverPicker(false);
      setShortcutPicker(false);
      roomHandoffs.set(props.roomId, next);
      setHandoff(next);
      setHandoffConflict(null);
      setBrowse(null);
      setOpenQuote(null);
      setText(body);
      setCaret(body.length);
      pendingCaret.current = body.length;
    };
    return () => { selectionRef.current = null; };
  }, [props.active, props.roomId, selectionRef, sending, props.onCloseProposal, props.onError, t]);
  useLayoutEffect(() => {
    const pos = pendingCaret.current;
    const el = ref.current;
    if (pos === null || !el) return;
    pendingCaret.current = null;
    if (document.activeElement !== el) el.focus();
    el.setSelectionRange(pos, pos);
  });
  const moveCaret = (next: string, pos: number) => {
    textNow.current = next;
    setText(next);
    setCaret(pos);
    setHighlight(null);
    pendingCaret.current = pos;
  };
  // Voice input: dictated words go into the draft at the text box's selection (kept while the microphone had the
  // focus) as they are recognized; the text box is read-only meanwhile. Enter / Ctrl+Enter / Send stop dictating and
  // send once the last words are in; the microphone or Esc only stop (VoiceButton). Registered per chat, so the last
  // words of a dictation left by a switch to another chat still reach this chat (deliverDictation).
  /** The text box had the focus in this composer (its selection is where the user left the caret). */
  const placedCaret = useRef(false);
  /**
   * Asked to send while dictating: sent when the dictation has put its last words in (`steer`: Ctrl+Enter), if what
   * goes with the text (`what`, a `sendSignature`) is still the same.
   */
  const sendWhenDictated = useRef<{ steer: boolean; what: string } | null>(null);
  /** Lets the files of a send waiting for its last words outlive this composer (released when it is settled here). */
  const keepForSend = useRef<(() => void) | null>(null);
  const sendSignature = useRef('');
  const latestSend = useRef<(confirmed?: boolean, steer?: boolean, submittedText?: string, onAccepted?: (sent: SentParts) => void) => Promise<void>>(async () => {});
  const transcriptSink = useRef<TranscriptSink | null>(null);
  transcriptSink.current = {
    begin: () => {
      const el = ref.current;
      const cur = textNow.current;
      // A composer shown again after a chat switch has no caret of the user's yet: the words go at the end.
      const placed = placedCaret.current && !!el;
      const start = placed ? Math.min(el.selectionStart, cur.length) : cur.length;
      const end = placed ? Math.max(start, Math.min(el.selectionEnd, cur.length)) : start;
      setBrowse(null);
      setDictating(true);
      return { before: cur.slice(0, start), selected: cur.slice(start, end), after: cur.slice(end) };
    },
    show: (was, next, atEnd) => {
      // Only over what the dictation put there: text changed by anything else (or by the user, in a composer shown
      // again after a chat switch) stays.
      if (textNow.current !== was) return false;
      const el = ref.current;
      textNow.current = next.text;
      setText(next.text);
      setCaret(next.caret);
      // The caret follows the words, without taking the focus from where the user is.
      if (el && document.activeElement === el) pendingCaret.current = next.caret;
      if (el && atEnd) requestAnimationFrame(() => void (el.scrollTop = el.scrollHeight));
      return true;
    },
    submit: (steer) => void send(false, steer),
    release: (completed) => {
      // Stopped by an error, or its words could not be put in: nothing is sent behind the user's back.
      if (!completed) sendWhenDictated.current = null;
      keepForSend.current?.();
      keepForSend.current = null;
      setDictating(false);
    },
    clearSent: (sent) => {
      if (sent.proposal) {
        if (workflowNow.current?.proposalMessageId === sent.proposal.messageId &&
            workflowVersion.current?.clientMessageId === sent.proposal.clientMessageId &&
            textNow.current === sent.text) props.onCloseProposal?.();
        return;
      }
      if (currentHandoffId() !== sent.handoffId || (handoffNow.current?.restored && sent.keepText)) return;
      if (sent.handoffId && handoffNow.current) {
        if (roomHandoffs.get(props.draftId)?.clientMessageId === handoffNow.current.clientMessageId) roomHandoffs.delete(props.draftId);
        handoffNow.current = undefined;
        setHandoff(undefined);
      }
      if (!sent.keepText && textNow.current === sent.text) moveCaret('', 0);
      // Quotes as they were sent (one whose text or note was edited since stays), and the workflow if it is still the
      // one sent (template, steps, roles; other text typed meanwhile does not matter).
      const same = (q: Quote) => sent.quotes.some((s) => s.id === q.id && s.text === q.text && s.note === q.note);
      if (sent.quotes.length) setQuotes((current) => current.filter((quote) => !same(quote)));
      if (sent.workflow && workflowNow.current && workflowKey(workflowNow.current) === sent.workflow) setWorkflow(undefined);
      const gone = atts.drafts.filter((d) => !!d.info && sent.fileIds.includes(d.info.id));
      if (gone.length) atts.clearSent(gone);
    },
    adopt: (files) => {
      // Not twice (a workflow draft brings its files back by itself).
      const have = new Set(atts.drafts.flatMap((d) => (d.info ? [d.info.id] : [])));
      const missing = files.filter((f) => !have.has(f.id));
      if (missing.length) atts.adopt(missing);
    },
    sendDictated: (asked, files) => {
      // Files a plain draft does not keep come back with the send (not those the user took out meanwhile: the caller
      // leaves them out).
      transcriptSink.current!.adopt(files);
      sendWhenDictated.current = asked;
      // The send goes in the next render, which shows the last words (the effect below compares the whole draft).
      setDictatedTick((n) => n + 1);
    },
  };
  /**
   * Which showing of this chat's composer this is: a send this composer was asked for, still waiting for the last words
   * when it went away, is not made from its own copy of the draft once the chat has been shown again (counted when
   * mounted, so React's double mount in development counts the instance that stays).
   */
  const showing = useRef(0);
  useLayoutEffect(() => {
    if (props.onCloseProposal) return;
    return watchReloadedSend(props.roomId, submitted => {
      transcriptSink.current?.clearSent({...submitted, quotes:[], workflow:null});
    });
  }, [props.roomId, props.onCloseProposal]);
  useEffect(() => {
    if (!props.active) return;
    showing.current = composerShown(props.draftId);
  }, [props.active, props.draftId]);
  // Files of a send made after this chat was left that could not go: back into the draft.
  useEffect(() => {
    if (!props.active) return;
    const back = takeReturnedFiles(props.draftId);
    if (back.length) atts.adopt(back);
  }, [props.active, props.draftId]);
  // A locked proposal still receives its receipt after leaving the room and coming back.
  const receivesTranscript = props.active || !!props.onCloseProposal;
  useLayoutEffect(
    () => receivesTranscript ?
      registerTranscriptSink(props.draftId, {
        begin: () => transcriptSink.current!.begin(),
        show: (was, next, atEnd) => transcriptSink.current!.show(was, next, atEnd),
        submit: (steer) => transcriptSink.current!.submit(steer),
        release: (completed) => transcriptSink.current!.release(completed),
        clearSent: (sent) => transcriptSink.current!.clearSent(sent),
        adopt: (files) => transcriptSink.current!.adopt(files),
        sendDictated: (asked, files) => transcriptSink.current!.sendDictated(asked, files),
      }) : undefined,
    [receivesTranscript, props.draftId],
  );
  const pickWorkflow = (template: WorkflowTemplate) => {
    if (sending) return;
    const bindings = workflowNeedsRecovery ? {} : workflowInheritedBindings(template, flowCatalog?.last, props.members, readOnlyMembers, blindMembers);
    setWorkflow({
      template,
      def: template.def,
      bindings,
      inheritedBindings: bindings,
      clientMessageId: newClientMessageId(),
    });
    const task = workflowNeedsRecovery ? text : flowTask ?? flowTail ?? (shortcutPicker ? text : '');
    setRecoverPicker(false);
    setShortcutPicker(false);
    setBrowse(null);
    setDismissed(null);
    moveCaret(task, task.length);
  };
  const saveWorkflow = async (draft: WorkflowDraft) => {
    try {
      const { template } = await api.saveWorkflowTemplate(props.roomId, {
        def: draft.def,
        ...(!draft.template.builtIn && !draft.saveAsNew && { id: draft.template.id, revision: draft.template.revision }),
      });
      // Saved as a new template: later saves update that one.
      if (mounted.current && workflowNow.current === draft) setWorkflow({ ...draft, template, def: template.def, saveAsNew: false });
      if (mounted.current) setFlowReload((n) => n + 1);
    } catch (error) {
      props.onError(error);
      throw error;
    }
  };
  const pickCommand = (c: ComposerCommand, submit = false) => {
    if (!cmd) return;
    if (c.action === 'workflow') {
      const insert = `/${c.name}`;
      moveCaret(text.slice(0, cmd.start) + insert + text.slice(cmd.end ?? caret), cmd.start + insert.length);
      return;
    }
    if (!cmdAgent && !groupCmd) return;
    // A pick from the middle of a command replaces the rest of its name, preserving any arguments.
    const suffix = text.slice(caret).replace(/^[\w:-]+/, '');
    if (c.action === 'settings' && cmdAgent) {
      // Changed in the member settings: the "/…" goes away, the mention stays. The focus goes to the settings dialog.
      setText(text.slice(0, cmd.start) + (cmd.commandFirst ? suffix.trimStart() : suffix));
      setCaret(cmd.start);
      setHighlight(null);
      props.onOpenMember?.(cmdAgent.id);
      return;
    }
    const space = !submit && !/^\s/.test(suffix) && (c.args || c.action === 'skill') ? ' ' : '';
    const insert = `${cmd.implicit && cmdAgent ? `@${cmdAgent.handle} ` : ''}/${c.name}${space}`;
    const tail = cmd.commandFirst && !submit ? pastRecipients(suffix) : { suffix, offset: 0 };
    const next = text.slice(0, cmd.start) + insert + tail.suffix;
    const pos = cmd.start + insert.length + tail.offset;
    moveCaret(next, pos);
    setDismissed(`${pos}:${next}`);
    if (submit) void send(false, false, next);
  };

  const insertMention = (a: Suggestion) => {
    if (!mention) return;
    const next = completeMention(text, mention.start, caret, a.handle);
    moveCaret(next.text, next.caret);
  };

  const hasAttachments = atts.drafts.length > 0;
  const handoffWasWithdrawn = !!withdrawnHandoffId && currentHandoffId() === withdrawnHandoffId;
  const quoted = quotes.filter((q) => q.text.trim() || q.note.trim());
  const targetMissing = !!handoff && !props.members.some((agent) => agent.id === handoff.input.toAgentId && !agent.deletedAt && agent.status !== 'offline');
  const handoffBusy = !!preview?.sourceBusy || props.members.find((agent) => agent.id === preview?.fromAgentId)?.busyIn?.[props.roomId] === 'working';
  const workflowReady = !workflow || (
    workflow.def.name.trim() &&
    Number.isSafeInteger(workflow.def.maxRounds) && workflow.def.maxRounds >= 1 &&
    Number.isSafeInteger(workflow.def.maxTurns) &&
    workflow.def.maxTurns >= 1 &&
    workflowSteps(workflow.def).every((step) => step.kind === 'parallel' || step.kind === 'wait' || step.prompt.trim()) &&
    workflow.def.roles.every((role) => {
      const member = workflow.bindings[role.key];
      return props.members.some((a) => a.id === member && !a.deletedAt && a.status !== 'offline');
    }) &&
    independentReviewRoles(workflow.def).every((roles) => new Set(roles.map((role) => workflow.bindings[role])).size === roles.length) &&
    workflowSteps(workflow.def).every((step) => {
      const member = workflow.bindings[step.role] ?? '';
      return (step.readOnly !== 'required' || readOnlyMembers.has(member)) && (!step.blind || blindMembers.has(member));
    })
  );
  const canSendText = (draftText: string) => !sending && !props.offline && atts.ready && !flowMenu && flowTask === null && !workflowNeedsRecovery && workflowReady &&
    (handoff ? !!preview && !targetMissing && !handoffConflict && !handoffWasWithdrawn : !!workflow || !!draftText.trim() || quoted.length > 0 || hasAttachments);
  const canSend = canSendText(text);
  /**
   * `submittedText`: the completed command or final dictation, which may not have rendered in the text box yet.
   * `onAccepted`: called once the computer has the message.
   */
  const send = async (confirmed = false, steer = false, submittedText?: string, onAccepted?: (sent: SentParts) => void) => {
    // While dictating, Send / Enter / Ctrl+Enter stop it; the message goes once the last words are in the draft, with
    // the attachments, quotes and recipients it has now (changed meanwhile in any way, it is not sent).
    if (dictating && submittedText === undefined) {
      if (sendWhenDictated.current) return;
      const asked = { steer, what: sendSignature.current };
      sendWhenDictated.current = asked;
      const draftId = props.draftId;
      // The files stay on the computer even if this composer goes away before the last words come.
      const files = atts.drafts.flatMap((f) => (f.info ? [f.info] : []));
      keepForSend.current?.();
      keepForSend.current = atts.retain(files.map((f) => f.id));
      // Files the user takes out of this chat's draft while the send waits (in this composer or one shown later) are
      // neither sent with it nor put back (`returnFiles` leaves them out too).
      const kept = () => stillWanted(draftId, files);
      const giveBack = () => returnFiles(draftId, files);
      // Bound to the dictation being stopped: used only if this composer is gone when its last words come.
      stopDictation(draftId, {
        send: (finalText, shown) => {
          if (mounted.current) return;
          // The chat's composer is shown again (the last words are in it): it sends, with what it holds now, if that is
          // still all that went with the text when Enter / Send was pressed; then it clears what was sent itself.
          const sink = shown ? shownSink(draftId) : null;
          if (sink) {
            sink.sendDictated(asked, kept());
            return;
          }
          // Shown again and left again meanwhile: the draft may have changed there in ways this composer cannot see.
          if (composerShowsOf(draftId) !== showing.current) {
            props.onError(new Error(t('voice.notSentLeft')));
            giveBack();
            return;
          }
          if (sendSignature.current !== asked.what) {
            props.onError(new Error(t('voice.sendChanged')));
            giveBack();
            return;
          }
          let sent = false;
          // Sent: a composer of this chat shown again before the receipt came is cleared by the send itself.
          void latestSend.current(false, asked.steer, finalText, () => (sent = true)).finally(() => {
            if (!sent) returnFiles(draftId, files);
          });
        },
        drop: (why) => {
          if (mounted.current) return;
          if (why === 'edited') props.onError(new Error(t('voice.notSentEdited')));
          giveBack();
        },
      });
      return;
    }
    const draftText = submittedText ?? text;
    const sentRevision = draftEdits.get(props.draftId);
    const typed = withoutHandoffAddress(draftText, handoff).trim();
    // (`workflow === null` is in canSendText too; repeated here so the types know it.)
    if (!canSendText(draftText) || workflow === null || sendInProgress.current) return;
    const sentHandoff = handoff;
    const sentWorkflow = workflow;
    const sentQuotes = quotes;
    // A "/command" typed alone (no "@member" before or right after it) goes to the member an unaddressed message goes to.
    const body = withQuotes(quoted, !handoff && !workflow && !quoted.length && fallback && bareCommand(typed) ? `@${fallback.handle} ${typed}` : typed);
    // Commands are only what the composer holds alone; with quotes it is a message.
    if (!handoff && !workflow && !quoted.length && bareCommand(body)) {
      props.onError(new Error(t('composer.commandHint')));
      return;
    }
    const slash = handoff || workflow || quoted.length ? null : parseAddressedSlashCommand(body);
    const target = slash?.handles.length === 1 ? memberByHandle(slash.handles[0]!) : undefined;
    if (slash && target && commandsOf(target).find((c) => c.name === slash.name)?.action === 'settings') {
      // "/model" and "/effort" are member settings: open them instead of sending anything.
      setText('');
      setCaret(0);
      props.onOpenMember?.(target.id);
      return;
    }
    if (!confirmed && slash && !target && !hasAttachments && slash.name === 'compact') {
      // Chat members summarize through their provider's API: each one is a billed request.
      const selected = batchTargets(slash.handles);
      const legacyAll = slash.handles.length === 1 && handleKey(slash.handles[0]!) === ALL_HANDLE;
      const supported = legacyAll ? !slash.args : commonRuntimeCommands(selected.map(commandsOf)).some((c) => c.name === 'compact' && (!slash.args || !!c.args));
      const paid = supported ? selected.filter((a) => a.runtimeKind === 'chat' && commandsOf(a).some((c) => c.name === 'compact' && c.action === 'native')) : [];
      if (paid.length) {
        setBilled(paid);
        return;
      }
    }
    const roomId = props.roomId;
    const files = atts.drafts;
    const workflowId = sentWorkflow && (workflowVersion.current?.clientMessageId ?? sentWorkflow.clientMessageId);
    const proposalId = sentWorkflow?.proposalMessageId;
    if (proposalId && workflowId && sentWorkflow && !beginProposalStart(roomId, proposalId, workflowId, {
      text: draftText, workflow: { ...sentWorkflow, clientMessageId: workflowId },
      attachments: files.map((file) => file.info ?? null), quotes: sentQuotes,
    })) return;
    let outcome: StartOutcome = 'rejected';
    const token = {};
    sendInProgress.current = token;
    const release = () => {
      if (sendInProgress.current !== token) return;
      sendInProgress.current = null;
      if (proposalId && workflowId) settleProposalStart(roomId, proposalId, workflowId, outcome);
      if (mounted.current) setSending(false);
    };
    setSending(true);
    let attempt: NonNullable<typeof pendingSend.current> | undefined;
    let releaseSubmittedFiles: ReturnType<typeof atts.retain> | undefined;
    let receiptHandled = false;
    let submittedFileRemoved = false;
    try {
      if (workflowId && files.length && !await atts.checkWorkflow(files, workflowId)) return;
      const quotedFrom = [...new Set(quoted.flatMap((q) => q.from))];
      const request: HandoffRequest | undefined = sentHandoff && preview ? {
        ...sentHandoff.input,
        ...(sentHandoff.restored && { copyBoundAttachments: true }),
        whenBusy: sentHandoff.whenBusy,
        readOnly: sentHandoff.input.readOnly ?? (sentHandoff.input.mode === 'review' && preview.readOnlyAvailable),
        snapshot: preview.snapshot,
      } : undefined;
      const startWorkflow: WorkflowStartRequest | undefined = sentWorkflow ? {
        templateId: sentWorkflow.template.id,
        def: sentWorkflow.def,
        bindings: sentWorkflow.bindings,
        ...(sentWorkflow.proposalMessageId && { proposalMessageId: sentWorkflow.proposalMessageId }),
      } : undefined;
      const attachmentIds = files.map((file) => file.info!.id);
      const steerNow = steer && !slash && !request && !startWorkflow;
      // Only Core knows whether a slash word is a supported command or ordinary text such as "@alpha /tmp".
      const messageWithFiles = !request && !startWorkflow && attachmentIds.length > 0;
      const sources: Record<string, string[]> = {};
      if (messageWithFiles) {
        for (const {info} of files) if (info?.copyFrom?.length) sources[info.id] = info.copyFrom;
      }
      const attachmentSources = Object.keys(sources).length ? sources : undefined;
      // Copy receipts prove file ownership. They do not change what the user asked to send.
      const payload = JSON.stringify([body, attachmentIds, steerNow, quotedFrom, request, startWorkflow]);
      const handoffId = sentHandoff && handoffSubmissionId(sentHandoff, typed, attachmentIds, sentQuotes);
      const baseId = handoffId ?? workflowId;
      const previous = pendingSend.current;
      // A changed draft is a new send. A workflow already assigns a new key when its payload changes.
      const versionedId = workflowId ?? (sentHandoff?.restored ? handoffId : undefined) ??
        (messageWithFiles ? pendingSubmissionId(roomId, payload) : undefined);
      const id = versionedId ?? (previous && previous.baseId === baseId && previous.payload === payload
        ? previous.id : baseId && baseId !== previous?.baseId ? baseId : newClientMessageId());
      if (messageWithFiles) {
        // Preserve the source receipt before POST: a remount may inspect the file after it has already been bound.
        const submitted = new Map(files.filter(f => f.withdrawn).map(f => [f.info!.id, new Set([id])]));
        if (submitted.size) {
          atts.keepSubmittedFiles(submitted);
          persistDraft(draftText, undefined, draftContent(currentFiles(), sentQuotes));
        }
      }
      // A room switch must not queue a DELETE for a file that the host may already have attached. That DELETE
      // could arrive after withdrawal, when the same id belongs to the restored draft.
      releaseSubmittedFiles = atts.retain(attachmentIds);
      const complete = ({ message, queued }: PostMessageResponse, fromWithdrawal = false) => {
        if (pendingSend.current !== attempt) return;
        attempt?.unwatch(true);
        if (message.meta?.type === 'withdrawn' && !fromWithdrawal) {
          pendingSend.current = null;
          if (sentHandoff?.restored) {
            receiptHandled = true;
            if (mounted.current) setWithdrawnHandoffId(handoffId);
          }
          release();
          return;
        }
        receiptHandled = true;
        outcome = 'accepted';
        const sentParts: SentParts = {
          text: draftText,
          handoffId,
          keepText: submittedFileRemoved || draftEdits.get(props.draftId) !== sentRevision,
          quotes: sentQuotes.map(({ id, text, note }) => ({ id, text, note })),
          workflow: sentWorkflow ? workflowKey(sentWorkflow) : null,
          ...(sentWorkflow?.proposalMessageId && { proposal: { messageId: sentWorkflow.proposalMessageId, clientMessageId: id } }),
          fileIds: attachmentIds,
        };
        onAccepted?.(sentParts);
        pendingSend.current = null;
        release();
        if (mounted.current) {
          setSteerSkips(queued ?? []);
          props.onMessageSent?.(message);
        }
        // The earlier ordinary submission has settled. Its edited version owns the whole remaining draft.
        if (!sentHandoff && !sentWorkflow && submittedFileRemoved) return;
        const sameWorkflow = sentWorkflow ? workflowVersion.current?.clientMessageId === id : workflowNow.current === undefined;
        const sameHandoff = handoffNow.current === sentHandoff;
        const sameText = !sentParts.keepText && textNow.current === draftText;
        const sameRevision = !sentHandoff?.restored || (!sentParts.keepText && handoffId === (mounted.current
          ? currentHandoffId() : savedHandoffSubmissionId(loadComposerDraft(props.draftId))));
        if (sentHandoff && sameRevision && roomHandoffs.get(roomId)?.clientMessageId === sentHandoff.clientMessageId &&
            roomHandoffs.get(roomId)?.whenBusy === sentHandoff.whenBusy) roomHandoffs.delete(roomId);
        if (!mounted.current) {
          if (sameRevision) {
            clearSentDraft(props.draftId, typed, workflowId, attachmentIds, sentParts.handoffId, sentParts.keepText);
            if (roomQuotes.get(props.draftId) === sentQuotes) roomQuotes.delete(props.draftId);
          }
          // The chat was left before the receipt came, and may be shown again by now: what was sent leaves that draft.
          shownSink(props.draftId)?.clearSent(sentParts);
          return;
        }
        if (!sameRevision || (sentParts.proposal && (!sameWorkflow || !sameText))) return;
        atts.clearSent(files);
        if (!sameWorkflow || !sameHandoff) return;
        if (sentWorkflow) {
          clearSentDraft(props.draftId, typed, workflowId);
          // A different window may have saved a newer workflow draft.
          sentWorkflowReset.current = true;
          setWorkflow(undefined);
        }
        if (sentQuotes.length) {
          setQuotes((current) => current.filter((quote) => !sentQuotes.includes(quote)));
          if (quotesNow.current === sentQuotes) setOpenQuote(null);
        }
        // Comments from the built-in browser went: their pins go and numbering starts again.
        if (sentQuotes.some((q) => q.kind === 'browser')) {
          window.dispatchEvent(new CustomEvent<BrowserNotesChanged>(BROWSER_NOTES_CHANGED_EVENT, { detail: { roomId, sent: true } }));
        }
        if (sentHandoff) {
          setHandoff(undefined);
          if (!sameText) setText((current) => withoutHandoffAddress(current, sentHandoff));
        }
        if (!sameText) return;
        setBrowse(null);
        textNow.current = '';
        setText((current) => current === draftText ? '' : current);
        setCaret(0);
        if (sentWorkflow && props.onCloseProposal) props.onCloseProposal();
      };
      let checking: Promise<boolean> | undefined;
      const reconcile = () => {
        if (pendingSend.current !== attempt) return Promise.resolve(receiptHandled);
        checking ??= api.messageReceipt(roomId, id).then(({ message }) => {
          if (message) complete({ message });
          return receiptHandled;
        }, () => false).finally(() => { checking = undefined; });
        return checking;
      };
      previous?.unwatch();
      const unwatch = watchQueuedSend(roomId, id, message => complete({message}, true),
        sentWorkflow ? undefined : {text:draftText,fileIds:attachmentIds,handoffId, ...(messageWithFiles && {payload})},
        () => { submittedFileRemoved = true; });
      attempt = { id, baseId, payload, reconcile, unwatch: (received) => {
        unwatch();
        releaseSubmittedFiles?.(received);
      } };
      pendingSend.current = attempt;
      const response = await props.onSend(body, id, attachmentIds, steerNow, quotedFrom, request, startWorkflow, attachmentSources);
      if (!response.message) throw new Error('Missing message receipt');
      complete(response);
    } catch (err) {
      if (receiptHandled) return;
      if (attempt && err instanceof ApiError && err.status < 500 && err.status !== 408) {
        attempt.unwatch();
      }
      if (attempt && (!(err instanceof ApiError) || err.status >= 500 || err.status === 408)) {
        if (proposalId) {
          outcome = 'unknown';
          attempt.unwatch();
          pendingSend.current = null;
          return;
        }
        if (await attempt.reconcile()) return;
        releaseSubmittedFiles?.('unknown');
      }
      if (mounted.current && err instanceof ApiError && err.status === 409) {
        if (sentHandoff) {
          setHandoffConflict(err);
          return;
        }
        // Another window may have claimed a file after our check but before the send transaction.
        if (workflowId && files.length && workflowVersion.current?.clientMessageId === workflowId &&
            !await atts.checkWorkflow(files, workflowId).catch(() => true)) return;
      }
      props.onError(err);
    } finally {
      release();
    }
  };

  latestSend.current = send;
  // What goes with the text when it is sent, in full: the chat, attachments, quotes (text and note), a handoff, a
  // workflow (template, steps and who does each).
  sendSignature.current = (() => {
    try {
      // Files by their id on the computer (a composer shown again has the same files under other keys), in any order.
      const files = atts.drafts.map((f) => f.info?.id ?? `uploading:${f.key}`).sort();
      // A workflow by what is sent of it: its saved draft takes a new message key whenever the text changes (as it does
      // while the last words come in), so a composer shown again holds the same workflow under another key.
      const flow = workflow ? workflowKey(workflow) : (workflow ?? null);
      return JSON.stringify([props.roomId, files, quotes, handoff ?? null, flow]);
    } catch {
      // Not expected (drafts are plain data); a fresh value never matches, so nothing is sent unchecked.
      return String(Math.random());
    }
  })();

  /** Shows a sent message (or the draft again) in the composer; ↑ puts the caret at the start, ↓ at the end. */
  const showEntry = (value: string, pos: number) => {
    moveCaret(value, pos);
  };
  const recall = (dir: 'up' | 'down'): boolean => {
    if (browse === null) sent.current = props.history();
    const list = sent.current;
    const next = historyStep(list.length, browse, dir);
    if (next === undefined) return false;
    if (browse === null) draft.current = text;
    setBrowse(next);
    if (next === null) showEntry(draft.current, draft.current.length);
    else showEntry(list[next]!, dir === 'up' ? 0 : list[next]!.length);
    return true;
  };

  const commandRow = (c: ComposerCommand, i: number) => (
    <li
      key={`${c.action}:${c.name}`}
      id={optionId(i)}
      role="option"
      aria-selected={i === active}
      className={i === active ? 'active' : ''}
      onMouseDown={(e) => {
        e.preventDefault();
        pickCommand(c);
      }}
    >
      <strong>/{c.name}</strong>
      {c.args && <span className="muted">{lz(c.args)}</span>}
      <span className="command-desc" title={lz(c.description)}>
        {lz(c.description)}
      </span>
      {c.action === 'settings' && <span className="badge">{t('composer.inSettings')}</span>}
      {c.action === 'skill' && c.source && <span className="badge">{lz(c.source)}</span>}
    </li>
  );

  // Enter / Ctrl+Enter / Send while dictating: sent now that the last words are in (this render shows them).
  useEffect(() => {
    const asked = sendWhenDictated.current;
    if (dictating || !asked) return;
    sendWhenDictated.current = null;
    // An attachment, quote or recipient changed while the last words were coming: the user checks before sending.
    // Once the voice send has settled, the ordinary draft can take a pending withdrawal again.
    if (sendSignature.current !== asked.what) {
      props.onError(new Error(t('voice.sendChanged')));
      setDictatedTick(n => n + 1);
    } else void send(false, asked.steer).finally(() => { if (mounted.current) setDictatedTick(n => n + 1); });
  }, [dictating, dictatedTick]);

  const editing = quotes.find((q) => q.id === openQuote);
  if (!props.active) return null;
  return (
    <div className={`composer${hasAttachments ? ' has-attachments' : ''}${quotes.length || handoff || workflow !== undefined ? ' has-quotes' : ''}`}>
      {steerSkips.length > 0 && (
        <div className="steer-notice" role="status">
          <div>{t('composer.steerUnsupported', { handles: steerSkips.map((s) => `@${s.handle}`).join(t('common.listSep')) })}</div>
        </div>
      )}
      <DraftStrip
        drafts={atts.drafts}
        onRemove={(key) => {
          const id = atts.drafts.find((d) => d.key === key)?.info?.id;
          if (id) {
            const sources = noteSubmittedFileRemoval(props.draftId, id);
            if (!handoff && workflow === undefined && sources.size) {
              atts.keepSubmittedFiles(sources);
              persistDraft(textNow.current, undefined, draftContent(currentFiles(), quotesNow.current));
            }
            withdrawFile(props.draftId, id);
          }
          atts.remove(key);
        }}
      />
      {withdrawalNeedsSpace && <div className="hint" role="status">{t('queue.withdrawalNeedsSpace')}</div>}
      {waitingHandoff && <div className="hint" role="status">{t('queue.withdrawnHandoffWaiting')}</div>}
      {handoffWasWithdrawn && <div className="hint" role="status">{t('handoff.alreadyWithdrawn')}</div>}
      {workflowNeedsRecovery && (
        <div className="workflow-draft">
          <p role="status">{t('flow.draftRecovery')}</p>
          <div className="quote-strip">
            <button type="button" onClick={() => { setDismissed(null); setRecoverPicker(true); ref.current?.focus(); }}>{t('flow.rebind')}</button>
            <button type="button" onClick={() => { setRecoverPicker(false); setWorkflow(undefined); ref.current?.focus(); }}>{t('flow.remove')}</button>
          </div>
        </div>
      )}
      {workflow && (
        <WorkflowDraftBlock
          key={workflow.clientMessageId}
          draft={workflow}
          members={props.members}
          memberWorkspaces={props.memberWorkspaces}
          task={text}
          readOnlyMembers={readOnlyMembers}
          blindMembers={blindMembers}
          disabled={sending}
          offline={!!props.offline}
          onChange={setWorkflow}
          onSave={saveWorkflow}
          onRemove={() => {
            if (props.onCloseProposal) { props.onCloseProposal(); return; }
            setWorkflow(undefined);
            ref.current?.focus();
          }}
        />
      )}
      {handoff && (
        <HandoffDraftBlock
          key={handoff.clientMessageId}
          draft={handoff}
          preview={preview}
          error={targetMissing ? new Error(t('handoff.targetMissing')) : handoffConflict ?? previewError}
          disabled={sending}
          offline={!!props.offline}
          busy={handoffBusy}
          onRefresh={() => {
            setHandoffConflict(null);
            refreshPreview();
          }}
          onWhenBusy={(whenBusy) => {
            const next = { ...handoff, whenBusy };
            roomHandoffs.set(props.roomId, next);
            setHandoff(next);
          }}
          onRemove={() => {
            const body = withoutHandoffAddress(text, handoff);
            roomHandoffs.delete(props.roomId);
            setHandoff(undefined);
            setHandoffConflict(null);
            moveCaret(body, body.length);
          }}
        />
      )}
      {quotes.length > 0 && (
        <ul className="quote-strip" aria-label={t('quote.list')}>
          {quotes.map((q, i) => (
            <li key={q.id} className={`quote-chip${q.id === openQuote ? ' open' : ''}`}>
              <button
                type="button"
                className="quote-chip-btn"
                aria-expanded={q.id === openQuote}
                title={q.note ? `${q.text}\n\n${q.note}` : q.text}
                onClick={() => setOpenQuote((o) => (o === q.id ? null : q.id))}
              >
                <Icon name={q.kind === 'browser' ? 'globe' : 'quote'} size={13} />
                {t(q.kind === 'browser' ? 'quote.browserN' : 'quote.n', { n: q.kind === 'browser' ? q.number ?? i + 1 : i + 1 })}
              </button>
              <button type="button" className="quote-remove" title={t('quote.remove', { n: i + 1 })} aria-label={t('quote.remove', { n: i + 1 })} onClick={() => removeQuote(q.id)}>
                <Icon name="x" size={11} />
              </button>
            </li>
          ))}
        </ul>
      )}
      {editing && (
        <div
          className="quote-edit"
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              setOpenQuote(null);
              ref.current?.focus();
            }
          }}
        >
          <textarea className="quote-edit-text" rows={3} aria-label={t('quote.text')} value={editing.text} onChange={(e) => patchQuote(editing.id, { text: e.target.value })} />
          <textarea
            className="quote-edit-note"
            rows={1}
            aria-label={t('quote.note')}
            placeholder={t('quote.note')}
            value={editing.note}
            onChange={(e) => patchQuote(editing.id, { note: e.target.value })}
          />
        </div>
      )}
      {flowMenu && (
        <div className="mention-list workflow-picker" ref={flowPickerRef}>
          <ul id={listId} role="listbox" aria-label={t('flow.templates')}>
            {flowTemplates.map((template, i) => (
              <li key={template.id} role="presentation" className={i === active ? 'active' : ''}>
                <div id={optionId(i)} role="option" aria-selected={i === active} onMouseDown={(e) => {
                  e.preventDefault();
                  pickWorkflow(template);
                }}>
                  <Icon name="list" size={14} />
                  <strong>{template.def.name}</strong>
                </div>
                {!template.builtIn && (
                  <button type="button" className="link-btn" disabled={props.offline || sending}
                    aria-label={t('flow.deleteAction', { name: template.def.name })} onClick={() => setDeletingTemplate(template)}>{t('common.delete')}</button>
                )}
              </li>
            ))}
            {flowCatalogError ? (
              <li role="presentation">
                {t('flow.templatesFailed')}
                <button type="button" className="link-btn" onClick={() => { setFlowCatalogError(null); setFlowReload((n) => n + 1); }}>{t('common.retry')}</button>
              </li>
            ) : !flowCatalog ? <li role="presentation">{t(props.offline ? 'conn.sendLater' : 'common.loading')}</li> : null}
          </ul>
        </div>
      )}
      {deletingTemplate && (
        <DeleteWorkflowTemplateDialog template={deletingTemplate} onClose={() => setDeletingTemplate(null)} onDeleted={() => {
          setFlowCatalog((current) => current && { ...current, templates: current.templates.filter(({ id }) => id !== deletingTemplate.id) });
          setDeletingTemplate(null);
          ref.current?.focus();
        }} />
      )}
      {suggestions.length > 0 && (
        <ul id={listId} className="mention-list" role="listbox" aria-label={t('composer.mentions')}>
          {suggestions.map((a, i) => (
            <li
              key={a.id}
              id={optionId(i)}
              role="option"
              aria-selected={i === active}
              className={i === active ? 'active' : ''}
              onMouseDown={(e) => {
                e.preventDefault();
                insertMention(a);
              }}
            >
              <strong>@{a.handle}</strong> <span className="muted">{a.displayName}</span>
              {a.isMock && <span className="badge">Mock</span>}
            </li>
          ))}
        </ul>
      )}
      {cmd && commandMenu && (
        <div ref={listRef} className="mention-list command-list">
          <ul id={listId} role="listbox" aria-label={t('composer.slashCommands')}>
            {htCommands.length > 0 && (
              <li className="list-head" role="presentation" aria-hidden="true">{t('composer.htCommands')}</li>
            )}
            {htCommands.map((c, i) => commandRow(c, i))}
            {groupCmd && harnessCommands.length > 0 && (
              <li className="list-head" role="presentation" aria-hidden="true" title={batchTargets(cmd.handles!).map((a) => `@${a.handle}`).join(t('common.listSep'))}>{t('composer.sharedCommands')}</li>
            )}
            {!groupCmd && harnessCommands.length > 0 && cmd.handle && (
              <li className="list-head skills-head" role="presentation" aria-hidden="true"
                title={cmd.implicit && cmdAgent ? t('composer.commandsDefault', { handle: cmdAgent.handle, model: configSummary(cmdAgent, t) }) : undefined}>
                {t('composer.commands', { handle: cmd.handle })}
              </li>
            )}
            {harnessCommands.map((c, i) => commandRow(c, htCommands.length + i))}
            {cmdAgent && skillsListed && (!cmd.query || skills.length > 0 || !commands.length) &&
                (!listed || listed.loading || !!listed.data?.skills.length || !!listed.data?.skillsError || !!listed.error) && (
              <li className="list-head skills-head" role="presentation">
                <span aria-hidden="true">{t('composer.skills')}</span>
                <button
                  type="button"
                  className={listed?.loading ? 'link-btn muted' : 'link-btn'}
                  title={t('composer.skillsRefresh')}
                  aria-busy={!!listed?.loading}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => loadCommands(cmdAgent.id, props.roomId, commandKey, true)}
                >
                  {listed?.loading ? t('composer.skillsLoading') : t('composer.skillsRefresh')}
                </button>
              </li>
            )}
            {skills.map((c, i) => commandRow(c, htCommands.length + harnessCommands.length + i))}
          </ul>
          <div aria-live="polite">
            {!cmd.query && !listed?.loading && listed?.data?.skillsError && <div className="list-status muted">{lz(listed.data.skillsError)}</div>}
            {!listed?.loading && listed?.data?.skillsWarning && <div className="list-status muted">{lz(listed.data.skillsWarning)}</div>}
            {!listed?.loading && !!listed?.error && <div className="list-status muted">{t('composer.skillsFailed', { reason: listFailure(listed.error) })}</div>}
            {cmdAgent && !commands.length && !listed?.loading && (
              <div className="list-status muted">{t('composer.noCommand', { handle: cmdAgent.handle, name: cmd.query })}</div>
            )}
            {groupCmd && !commands.length && (
              <div className="list-status muted">{t('composer.noSharedCommands')}</div>
            )}
          </div>
        </div>
      )}
      {billed && (
        <Dialog
          alert
          title={t('composer.compactAllTitle')}
          onClose={() => setBilled(null)}
          actions={
            <>
              <button type="button" onClick={() => setBilled(null)} autoFocus>
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="primary"
                onClick={() => {
                  setBilled(null);
                  void send(true);
                }}
              >
                {t('composer.compactAllConfirm')}
              </button>
            </>
          }
        >
          <p>{t('composer.compactAllBilled', { n: billed.length, who: billed.map((a) => '@' + a.handle).join(t('common.listSep')) })}</p>
        </Dialog>
      )}
      {bare && (
        <ul className="mention-list command-list" aria-live="polite">
          <li className="muted" aria-disabled="true">
            {t('composer.commandHint')}
          </li>
        </ul>
      )}
      <button type="button" className="icon-btn attach-btn" title={t('attach.add')} aria-label={t('attach.add')} onClick={() => fileRef.current?.click()}>
        <Icon name="paperclip" />
      </button>
      <input
        ref={fileRef}
        type="file"
        multiple
        accept={ANDROID_ATTACH_ACCEPT}
        hidden
        onChange={(e) => {
          atts.add(Array.from(e.target.files ?? []));
          e.target.value = '';
        }}
      />
      <textarea
        ref={ref}
        value={text}
        rows={1}
        readOnly={dictating}
        className={dictating ? 'dictating' : undefined}
        placeholder={workflow ? t('flow.task') : t('composer.placeholder', { room: props.roomName })}
        onChange={(e) => {
          // Editing a recalled message makes it the draft; any edit brings back a list closed with Esc.
          const next = e.target.value;
          draftEdits.set(props.draftId, (draftEdits.get(props.draftId) ?? 0) + 1);
          forgetSubmittedDraft(props.draftId);
          setBrowse(null);
          setDismissed(shortcutPicker && workflowCommandTask(next) !== null ? `flow:${next}` : null);
          setShortcutPicker(false);
          setRecoverPicker(false);
          setText(next);
          setCaret(e.target.selectionStart);
          setHighlight(null);
        }}
        onSelect={(e) => {
          // A list closed with Esc or a click elsewhere (not "/flow" first) opens again once the caret moves.
          const pos = e.currentTarget.selectionStart;
          const selectionKey = `${pos}:${e.currentTarget.value}`;
          if (pos !== caret) setDismissed((d) => (d !== null && !d.startsWith('flow:') && d !== selectionKey ? null : d));
          setCaret(pos);
        }}
        onFocus={() => {
          placedCaret.current = true;
          // Back in the box after a click elsewhere closed it: as when the caret moves.
          setDismissed((d) => (d !== null && !d.startsWith('flow:') ? null : d));
        }}
        aria-autocomplete="list"
        aria-controls={menuOpen ? listId : undefined}
        aria-activedescendant={menuOpen && active >= 0 ? optionId(active) : undefined}
        onPaste={(e) => {
          // A pasted screenshot becomes an attachment; pasted text (even with an image alongside) stays text.
          const files = Array.from(e.clipboardData.files);
          if (!files.length || e.clipboardData.getData('text/plain')) return;
          e.preventDefault();
          atts.add(files);
        }}
        onKeyDown={(e) => {
          // Keys typed into an input method (composing text) belong to it: no list, history or send keys.
          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
          // Voice input holds the text box (while listening VoiceButton takes Enter and Esc first); no history or lists
          // meanwhile. Enter while the last words are coming sends once they are in.
          if (dictating) {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault();
              void send(false, e.ctrlKey || e.metaKey);
            }
            return;
          }
          const key = menuKey(e, { open: menuOpen, length: listLength, commandMenu });
          if (key) {
            e.preventDefault();
            if (key === 'close') {
              if (flowMenu) closeFlowPicker();
              else setDismissed(`${caret}:${text}`);
            } else if (key === 'next' || key === 'prev') {
              const step = key === 'next' ? 1 : -1;
              setHighlight((current) => {
                const h = current ?? defaultHighlight;
                if (!commandMenu) return (h + step + listLength) % listLength;
                const last = listLength - 1;
                return Math.max(0, Math.min(last, Math.min(h, last) + step));
              });
            } else if (flowMenu) pickWorkflow(flowTemplates[active]!);
            else if (suggestions.length) insertMention(suggestions[active]!);
            // With only "/" and no navigation, complete the first suggestion before running anything.
            else pickCommand(commands[active]!, key === 'activate' && (highlight !== null || !!cmd?.query));
            return;
          }
          // ↑ on the first line / ↓ on the last line walk through what was sent here; Esc returns to the (empty) draft.
          const el = e.currentTarget;
          const plain = !e.shiftKey && !e.altKey && !e.ctrlKey && !e.metaKey && el.selectionStart === el.selectionEnd;
          // Only from an empty composer (or while already browsing), so a typed draft is never replaced.
          if (!handoff && workflow === undefined && plain && e.key === 'ArrowUp' && (browse !== null || !text.trim()) && onFirstLine(text, el.selectionStart) && recall('up')) {
            e.preventDefault();
            return;
          }
          if (plain && e.key === 'ArrowDown' && browse !== null && onLastLine(text, el.selectionEnd) && recall('down')) {
            e.preventDefault();
            return;
          }
          if (e.key === 'Escape' && browse !== null) {
            e.preventDefault();
            setBrowse(null);
            showEntry(draft.current, draft.current.length);
            return;
          }
          // Enter queues for a busy member; Ctrl/Cmd+Enter adds the message to its running turn when it can take it.
          if (e.key === 'Enter' && !e.shiftKey) {
            e.preventDefault();
            void send(false, e.ctrlKey || e.metaKey);
          }
        }}
      />
      <VoiceButton roomId={props.draftId} />
      <span className="send-wrap">
        <button
          type="button"
          className="send primary icon-btn"
          title={props.offline ? t('conn.sendLater') : hasAttachments && !atts.ready ? t('attach.notReady') : undefined}
          aria-label={t(workflow ? 'flow.start' : 'composer.send')}
          aria-describedby={sendTipId}
          onClick={() => void send()}
          disabled={!canSend && !dictating}
        >
          <Icon name="send" />
        </button>
        <span id={sendTipId} role="tooltip" className="send-tip">
          <span className="send-tip-row">
            {t(workflow ? 'flow.start' : 'composer.send')}
            <span className="send-tip-keys">
              <kbd>
                <Icon name="enter" size={12} />
              </kbd>
            </span>
          </span>
          {!handoff && !workflow && (
            <span className="send-tip-row">
              {t('composer.steer')}
              <span className="send-tip-keys">
                <kbd>{IS_MAC ? '⌘' : 'Ctrl'}</kbd>
                <kbd>
                  <Icon name="enter" size={12} />
                </kbd>
              </span>
            </span>
          )}
        </span>
      </span>
    </div>
  );
}
