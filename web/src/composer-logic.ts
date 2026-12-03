import { ATTACHMENT_LIMITS, type AttachmentInfo, type HandoffPreviewRequest, type HandoffWhenBusy, type RuntimeCommand, type WorkflowDef, type WorkflowTemplate } from '../../shared/protocol.ts';
import { sha256 } from '@noble/hashes/sha2.js';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils.js';
import { trackDraftFiles } from './draft-file-owners.ts';
import { commandFirstName } from '../../shared/protocol.ts';

/** Finds an "@prefix" ending at the caret, including when it follows text or numbers. */
export function mentionQuery(text: string, caret: number): { start: number; query: string } | null {
  const match = /(?<!@)@([\p{L}\p{M}\p{N}_-]{0,32})$/u.exec(text.slice(0, caret));
  return match ? { start: match.index, query: match[1]!.toLowerCase() } : null;
}

/** Separate a picked mention from a preceding ASCII word so the send parser can recognize it. */
export function completeMention(text: string, start: number, caret: number, handle: string): { text: string; caret: number } {
  const left = text.slice(0, start);
  const space = /[A-Za-z0-9_]$/.test(left) ? ' ' : '';
  const prefix = `${left}${space}@${handle} `;
  return { text: prefix + text.slice(caret), caret: prefix.length };
}

/** Text quoted from the chat into the composer, with the user's note on it. */
export interface Quote {
  id: string;
  text: string;
  note: string;
  /** Members whose messages the text was selected in. */
  from: string[];
  /** A comment made on a page in the built-in browser (its text names the page and what was picked). */
  kind?: 'browser';
  /** That comment's number, as on its pin in the page. */
  number?: number;
}

/**
 * Window events between the built-in browser and the chat's composer: the page edited, deleted or discarded comments,
 * or asked to send (detail: BrowserNote); the composer took a comment out or sent them (detail: BrowserNotesChanged).
 */
export const BROWSER_NOTE_EVENT = 'ht:browser-note';
export type BrowserNote =
  | { roomId: string; action: 'edit'; number: number; comment: string }
  | { roomId: string; action: 'remove'; number: number }
  | { roomId: string; action: 'discard' | 'send' };
export const BROWSER_NOTES_CHANGED_EVENT = 'ht:browser-notes-changed';
export type BrowserNotesChanged = { roomId: string; removed: number } | { roomId: string; sent: true };
/** The screenshot attachment of comment `n` is named with this prefix. */
export const browserNoteFile = (n: number) => `browser-annotation-${n}-`;

/** Window event that puts a quote into the open chat's composer (detail: AddQuote). */
export const ADD_QUOTE_EVENT = 'ht:add-quote';
export interface AddQuote {
  roomId: string;
  text: string;
  note: string;
  kind?: 'browser';
  number?: number;
}

/**
 * The message sent with quotes: each one as a Markdown block quote followed by its note, then the typed text. An "@" in
 * quoted text becomes the full-width "＠", so quoting a message does not mention anyone again.
 */
export function withQuotes(quotes: Quote[], typed: string): string {
  const parts = quotes.map((q) => {
    const text = q.text.trim().replace(/@/g, '＠');
    const quoted = text ? text.split(/\r?\n/).map((l) => `> ${l}`.trimEnd()).join('\n') : '';
    return [quoted, q.note.trim()].filter(Boolean).join('\n\n');
  });
  return [...parts, typed.trim()].filter(Boolean).join('\n\n');
}

/**
 * Commands whose name matches what was typed after "/": names starting with it first (in their own order), then names
 * containing it. Case-insensitive.
 */
export function matchCommands<T extends Pick<RuntimeCommand, 'name'>>(list: T[], query: string): T[] {
  const q = query.toLowerCase();
  if (!q) return list;
  const starts = list.filter((c) => c.name.toLowerCase().startsWith(q));
  const contains = list.filter((c) => !c.name.toLowerCase().startsWith(q) && c.name.toLowerCase().includes(q));
  return [...starts, ...contains];
}

/** Keep the menu sections in place, but prefer an exact name or prefix across all sections. */
export function preferredCommandIndex(commands: Pick<RuntimeCommand, 'name'>[], query: string): number {
  const q = query.toLowerCase();
  const exact = commands.findIndex((c) => c.name.toLowerCase() === q);
  return exact >= 0 ? exact : Math.max(0, commands.findIndex((c) => c.name.toLowerCase().startsWith(q)));
}

/** `end`: where the typed command word ends when the caret is inside it (a pick replaces the whole word). */
export type CommandQuery = { handle?: string; handles?: string[]; start: number; end?: number; query: string; implicit?: boolean; commandFirst?: boolean };

/** The leading mentions select whose commands are offered. */
export function commandQuery(text: string, caret: number): CommandQuery | null {
  const m = /^(\s*(?:@[^\s@]+\s+)+)\/([\w:-]*)$/.exec(text.slice(0, caret));
  if (!m) return null;
  const handles = m[1]!.trim().split(/\s+/).map((handle) => handle.slice(1));
  return { handle: handles.length === 1 ? handles[0] : undefined, handles, start: m[1]!.length, query: m[2]!.toLowerCase() };
}

/**
 * "/partial" with no member before it: the commands of the members mentioned right after the word ("/name @member",
 * #24069), else of the member an unaddressed message goes to. An "@" there that names no member ("/name @",
 * "/name @a @", "/name @a@b") is a command for no one yet: no member's commands, nobody put in front (#24654).
 */
export function implicitCommandQuery(text: string, caret: number, handle?: string): CommandQuery | null {
  const m = /^(\s*)\/([\w:-]*)$/.exec(text.slice(0, caret));
  if (!m) return null;
  const after = text.slice(caret).replace(/^[\w:-]+/, '');
  const mentioned = /^((?:\s+@[^\s@]+)+)(?=\s*$|\s+[^\s@])/.exec(after);
  if (mentioned) {
    const handles = mentioned[1]!.trim().split(/\s+/).map((h) => h.slice(1));
    return { handle: handles.length === 1 ? handles[0] : undefined, handles, start: m[1]!.length, query: m[2]!.toLowerCase(), commandFirst: true };
  }
  if (/^\s+@/.test(after)) return { start: m[1]!.length, query: m[2]!.toLowerCase(), commandFirst: true };
  return { handle, start: m[1]!.length, query: m[2]!.toLowerCase(), implicit: true };
}

/** A "/name" with no member mentioned before it (commands always go to one member). */
export const BARE_COMMAND = /^\s*\/[A-Za-z][\w:-]*(\s|$)/;

/** A "/name" with no member mentioned before or right after it (nor an "@" there that names none). */
export const bareCommand = (text: string) => BARE_COMMAND.test(text) && !commandFirstName(text);

/**
 * A command picked from the list of the members mentioned right after its name ("/name @member"): the caret goes past
 * those mentions and the blank after them (one is added when nothing follows), so what is typed next is an argument:
 * it neither comes between the name and the recipients (#24508) nor runs into the last one's name (#24654).
 * `suffix` is the text after the name; returns it and the caret's offset in it.
 */
export function pastRecipients(suffix: string): { suffix: string; offset: number } {
  const run = /^(?:\s+@[^\s@]+)+/.exec(suffix)?.[0] ?? '';
  const rest = suffix.slice(run.length);
  if (!rest) return { suffix: `${run} `, offset: run.length + 1 };
  return { suffix, offset: run.length + (/^\s/.test(rest) ? 1 : 0) };
}

/** The room command opens the template picker. Addressed commands still belong to the member named first. */
export function workflowCommandTask(text: string): string | null {
  const command = /^\s*\/flow(?:[ \t]+|\r?\n|$)/i.exec(text);
  return command ? text.slice(command[0].length) : null;
}

/**
 * "/flow", or its start ("/", "/fl"), as the last word after the task (#16189, #16676, #16797): the text before it is
 * the task. Like a command at the start, while the caret is in that word (after its "/"). After a blank or a character
 * outside ASCII (Chinese text has no space before it), so not in a path, a URL or "a/b"; only blanks after the word, so
 * a "/flow" inside a sentence stays text. Not after mentions only ("@member /flow" is that member's command) or in a
 * command line. `partial` is the whole word after "/", `start` its "/" and `end` where it ends.
 */
export function trailingFlow(text: string, caret: number): { task: string; partial: string; start: number; end: number } | null {
  const m = /\/([A-Za-z]{0,4})\s*$/.exec(text);
  if (!m || !'flow'.startsWith(m[1]!.toLowerCase())) return null;
  const start = m.index;
  const end = start + 1 + m[1]!.length;
  if (caret <= start || caret > end) return null;
  const before = text[start - 1];
  if (before === undefined || !(/\s/.test(before) || before.charCodeAt(0) > 0x7f)) return null;
  const task = text.slice(0, start).trimEnd();
  if (!task || /^\s*(?:@[^\s@]+\s+)*(?:@[^\s@]+$|\/)/.test(task)) return null;
  return { task, partial: m[1]!, start, end };
}

/** The task when the whole "/flow" is typed after it (the template picker opens). */
export function trailingWorkflowTask(text: string, caret: number): string | null {
  const flow = trailingFlow(text, caret);
  return flow && flow.partial.toLowerCase() === 'flow' ? flow.task : null;
}

/**
 * The text of messages the user withdrew in this page, by message id (#21347). The host keeps only a "withdrawn" mark;
 * the text is held here for ↑ only, in memory: not in the browser's storage, gone with the page (it may have been
 * withdrawn because it should not have been sent).
 */
const withdrawnTexts = new Map<string, { body: string; confirmed: boolean }>();

/** What the host returned on withdrawing the message: its original, which nothing replaces. */
export function rememberWithdrawn(messageId: string, body: string): void {
  if (body.trim()) withdrawnTexts.set(messageId, { body, confirmed: true });
}

/**
 * Before asking to withdraw: the text shown, for an answer that gets lost (#21449). It does not replace what is there
 * already; true when it was kept, so the request can take it back when the host refused (#21499).
 */
export function rememberWithdrawing(messageId: string, body: string): boolean {
  if (!body.trim() || withdrawnTexts.has(messageId)) return false;
  withdrawnTexts.set(messageId, { body, confirmed: false });
  return true;
}

/** The host answered that it did not withdraw it: the text kept before asking is dropped (an earlier original stays). */
export function forgetWithdrawing(messageId: string): void {
  if (withdrawnTexts.get(messageId)?.confirmed === false) withdrawnTexts.delete(messageId);
}

/** What the local user sent in this room, oldest first, for ↑ / ↓ (repeats in a row kept once), withdrawn ones in place. */
export function sentHistory(
  messages: { id?: string; kind: string; senderKind: string; body: string; meta?: { type?: string } | null }[] | null,
  withdrawn: (id: string) => string | undefined = (id) => withdrawnTexts.get(id)?.body,
): string[] {
  const out: string[] = [];
  for (const m of messages ?? []) {
    if (m.kind !== 'chat' || m.senderKind !== 'user') continue;
    const body = m.meta?.type === 'withdrawn' && m.id ? (withdrawn(m.id) ?? '') : m.body;
    if (!body.trim()) continue;
    if (out[out.length - 1] !== body) out.push(body);
  }
  return out.slice(-100);
}

/** The caret is on the first line (↑ there recalls history instead of moving inside the text). */
export const onFirstLine = (text: string, caret: number) => !text.slice(0, caret).includes('\n');
/** The caret is on the last line. */
export const onLastLine = (text: string, caret: number) => !text.slice(caret).includes('\n');

/**
 * One step through the sent history. `index` null = not browsing (the draft is shown). Returns the next index (null =
 * back to the draft) or undefined when there is nowhere to go.
 */
export function historyStep(length: number, index: number | null, dir: 'up' | 'down'): number | null | undefined {
  if (dir === 'up') {
    if (!length) return undefined;
    if (index === null) return length - 1;
    return index > 0 ? index - 1 : undefined;
  }
  if (index === null) return undefined;
  return index + 1 < length ? index + 1 : null;
}

const draftKey = (roomId: string) => `ht.draft.${roomId}`;
/**
 * A draft longer than this (characters) is kept in this page only, not in the browser's storage: a pasted log of
 * megabytes would fill the storage this site has, and then the other chats' drafts and the preferences waiting to be
 * saved could not be kept either (#18371). Such a draft goes with a reload; switching chats keeps it.
 */
export const DRAFT_STORE_MAX = 200_000;
/** Drafts over DRAFT_STORE_MAX, by key. */
const pageDrafts = new Map<string, string>();
export const proposalDraftScope = (roomId: string) => `proposal:${roomId}`;
// The normal chat draft is shared between windows; an edit of a proposal belongs to the window that opened it.
const draftStorage = (scope: string) => scope.startsWith('proposal:') ? sessionStorage : localStorage;
const WORKFLOW_DRAFT = '\u0000ht-workflow:';
const RETURNED_DRAFT = '\u0000ht-returned:';
const WINDOW_DRAFT_PREFIX = 'ht.window-draft.';
const windowDraftKey = (scope: string) => WINDOW_DRAFT_PREFIX + scope;

/** New windows start from the shared draft. An open window keeps its own recovered version through room switches
 * and reloads, even when another window publishes a newer draft for the room. */
function windowDraft(scope: string): string | null {
  const key = windowDraftKey(scope);
  const large = pageDrafts.get(key);
  if (large !== undefined) return large;
  try { return sessionStorage.getItem(key); } catch { return null; }
}

function writeWindowDraft(scope: string, value: string | null) {
  const key = windowDraftKey(scope);
  pageDrafts.delete(key);
  try {
    if (value !== null && value.length <= DRAFT_STORE_MAX) sessionStorage.setItem(key, value);
    else {
      sessionStorage.removeItem(key);
      if (value !== null) pageDrafts.set(key, value);
    }
  } catch { if (value !== null) pageDrafts.set(key, value); }
}

export interface HandoffDraft {
  input: HandoffPreviewRequest;
  sourceSeq?: number;
  fromHandle: string;
  toHandle: string;
  clientMessageId: string;
  whenBusy: HandoffWhenBusy;
  restored?: true;
}

/** A restored card is shared between windows. Identify a submission by its original card and the user's effective
 * request. Refreshing the host preview alone is still a retry of that request. */
export function handoffSubmissionId(handoff: HandoffDraft, text: string, fileIds: (string | null)[], quotes: Quote[]): string {
  if (!handoff.restored) return handoff.clientMessageId;
  const { sourceMessageId, toAgentId, mode, readOnly } = handoff.input;
  const included = quotes.filter(q => q.text.trim() || q.note.trim());
  const payload = [handoff.clientMessageId, sourceMessageId, toAgentId, mode, readOnly, handoff.whenBusy,
    withQuotes(included, text.trim()), fileIds, [...new Set(included.flatMap(q => q.from))]];
  // A name-based UUIDv8 with SHA-256. Each withdrawal starts with a fresh random card ID.
  const bytes = sha256(utf8ToBytes(JSON.stringify(payload))).subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x80;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytesToHex(bytes);
  return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
}

export interface WorkflowDraft {
  template: WorkflowTemplate;
  def: WorkflowDef;
  bindings: Record<string, string>;
  inheritedBindings?: Record<string, string>;
  clientMessageId: string;
  /** A member's proposal being edited here (#15150): starting the draft takes it up. */
  proposalMessageId?: string;
  /** Saving makes a new template (an edited proposal never overwrites the template it came from). */
  saveAsNew?: boolean;
}

/** A draft may keep files already accepted with an earlier ordinary submission. */
export interface DraftFileInfo extends AttachmentInfo {
  copyFrom?: string[];
}

interface WorkflowDraftContent {
  /** null marks an upload that had not completed when the draft was saved. */
  attachments: (DraftFileInfo | null)[];
  quotes: Quote[];
  /** Ordinary drafts persist files released by a withdrawal and its handoff context. */
  returnedFiles?: DraftFileInfo[];
  handoff?: HandoffDraft;
}

export interface ComposerDraft extends Partial<WorkflowDraftContent> {
  text: string;
  /** null preserves a damaged workflow draft as unsendable until the user chooses a template or removes it. */
  workflow?: WorkflowDraft | null;
}

const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

function isWorkflowStep(value: unknown, nested = false): boolean {
  if (!record(value) || typeof value.key !== 'string' || typeof value.name !== 'string' ||
      typeof value.role !== 'string' || typeof value.prompt !== 'string') return false;
  if (value.kind === 'task' || value.kind === 'review' || value.kind === 'wait') return true;
  return !nested && value.kind === 'parallel' && Array.isArray(value.branches) &&
    value.branches.every((branch: unknown) => record(branch) && typeof branch.key === 'string' && typeof branch.name === 'string' &&
      Array.isArray(branch.steps) && branch.steps.every((step: unknown) => isWorkflowStep(step, true)));
}

function isWorkflowDef(value: unknown): value is WorkflowDef {
  return record(value) && (value.version === 1 || value.version === 2) && typeof value.name === 'string' &&
    typeof value.maxRounds === 'number' && typeof value.maxTurns === 'number' &&
    Array.isArray(value.roles) &&
    value.roles.every((role: unknown) => record(role) && typeof role.key === 'string' && typeof role.name === 'string') &&
    Array.isArray(value.steps) && value.steps.length > 0 &&
    value.steps.every((step: unknown) => isWorkflowStep(step));
}

function isWorkflowDraft(value: unknown): value is WorkflowDraft {
  if (!record(value) || !record(value.template) || !record(value.bindings)) return false;
  const { template, bindings, clientMessageId, def, inheritedBindings } = value;
  return typeof clientMessageId === 'string' && clientMessageId.length > 0 &&
    typeof template.id === 'string' && typeof template.builtIn === 'boolean' &&
    typeof template.revision === 'number' && isWorkflowDef(template.def) && isWorkflowDef(def) &&
    Object.values(bindings).every((binding) => typeof binding === 'string') &&
    (inheritedBindings === undefined || (record(inheritedBindings) && Object.values(inheritedBindings).every((binding) => typeof binding === 'string'))) &&
    (value.proposalMessageId === undefined || typeof value.proposalMessageId === 'string') &&
    (value.saveAsNew === undefined || typeof value.saveAsNew === 'boolean');
}

function isAttachmentInfo(value: unknown): value is DraftFileInfo {
  return record(value) && typeof value.id === 'string' && typeof value.name === 'string' &&
    typeof value.size === 'number' && typeof value.mime === 'string' && (value.kind === 'file' || value.kind === 'image') &&
    (value.copyFrom === undefined || (Array.isArray(value.copyFrom) && value.copyFrom.every(id => typeof id === 'string' && id.length <= 100)));
}

function isQuote(value: unknown): value is Quote {
  return record(value) && typeof value.id === 'string' && typeof value.text === 'string' &&
    typeof value.note === 'string' && Array.isArray(value.from) && value.from.every((id: unknown) => typeof id === 'string');
}

function isRestoredHandoff(value: unknown): value is HandoffDraft {
  if (!record(value) || value.restored !== true || !record(value.input)) return false;
  const input = value.input;
  return typeof input.sourceMessageId === 'string' && typeof input.toAgentId === 'string' &&
    (input.mode === 'review' || input.mode === 'takeover') && typeof input.readOnly === 'boolean' &&
    typeof value.fromHandle === 'string' && typeof value.toHandle === 'string' && typeof value.clientMessageId === 'string' &&
    (value.whenBusy === 'wait' || value.whenBusy === 'stop') &&
    (value.sourceSeq === undefined || Number.isSafeInteger(value.sourceSeq));
}

/** Plain text stays compatible. A restored handoff or returned attachments travel with the text under the same key. */
export function loadComposerDraft(roomId: string): ComposerDraft {
  const raw = windowDraft(roomId) ?? storedDraft(roomId) ?? '';
  const returned = raw.startsWith(RETURNED_DRAFT);
  if (!returned && !raw.startsWith(WORKFLOW_DRAFT)) return { text: raw };
  try {
    const value: unknown = JSON.parse(raw.slice(returned ? RETURNED_DRAFT.length : WORKFLOW_DRAFT.length));
    if (!record(value)) return { text: '', workflow: null };
    let handoff: HandoffDraft | undefined;
    if (returned && value.handoff !== undefined) {
      if (!isRestoredHandoff(value.handoff)) return { text: '', workflow: null };
      handoff = value.handoff;
    }
    return {
      text: typeof value.text === 'string' ? value.text : '',
      ...(!returned && { workflow: isWorkflowDraft(value.workflow) ? value.workflow : null }),
      ...(handoff && { handoff }),
      ...(Array.isArray(value.returnedFiles) && { returnedFiles: value.returnedFiles.slice(0, ATTACHMENT_LIMITS.perMessage).filter(isAttachmentInfo) }),
      ...(Array.isArray(value.attachments) && {
        attachments: value.attachments.slice(0, ATTACHMENT_LIMITS.perMessage).map((file: unknown) => isAttachmentInfo(file) ? file : null),
      }),
      ...(Array.isArray(value.quotes) && { quotes: value.quotes.filter(isQuote) }),
    };
  } catch {
    return { text: '', workflow: null };
  }
}

export function loadDraft(roomId: string): string {
  return loadComposerDraft(roomId).text;
}

/** After a send: the room's kept draft goes, unless it was changed since (then it is newer than what was sent). */
export function clearSentDraft(roomId: string, sent: string, workflowMessageId?: string, fileIds: string[] = [], handoffId?: string, keepText = false): void {
  const draft = loadComposerDraft(roomId);
  if (draft.workflow === null || draft.workflow?.clientMessageId !== workflowMessageId) return;
  if (draft.handoff && (keepText || savedHandoffSubmissionId(draft) !== handoffId)) return;
  if (draft.workflow === undefined && (draft.returnedFiles?.length || draft.handoff)) {
    const returnedFiles = draft.returnedFiles?.filter(f => !fileIds.includes(f.id));
    saveDraft(roomId, !keepText && draft.text.trim() === sent ? '' : draft.text, undefined, {attachments:[],quotes:[],returnedFiles});
    return;
  }
  if (!keepText && draft.text.trim() === sent) saveDraft(roomId, '');
}

export function savedHandoffSubmissionId(draft: ComposerDraft): string | undefined {
  return draft.handoff && handoffSubmissionId(draft.handoff, draft.text,
    (draft.attachments ?? draft.returnedFiles ?? []).map(f => f?.id ?? null), draft.quotes ?? []);
}

/** A confirmed removal may finish after the user leaves the room. Update only that file in the latest draft. */
export function forgetDraftAttachment(roomId: string, id: string, expectedCard?: { handoffId?: string }) {
  const shared = storedDraft(roomId);
  const own = windowDraft(roomId);
  const draft = loadComposerDraft(roomId);
  if (expectedCard && draft.handoff && draft.handoff.clientMessageId !== expectedCard.handoffId) return;
  if (!draft.attachments?.some(f => f?.id === id) && !draft.returnedFiles?.some(f => f.id === id)) return;
  const remaining = saveDraft(roomId, draft.text, draft.workflow, {
    attachments: (draft.attachments ?? []).filter(f => f?.id !== id),
    returnedFiles: draft.returnedFiles?.filter(f => f.id !== id),
    quotes: draft.quotes ?? [], handoff: draft.handoff,
  }, own === null || shared === own);
  // This window explicitly emptied its draft. A refresh must not adopt another window's copy with the old file.
  if (remaining === null) writeWindowDraft(roomId, '');
}

/** What a key does to an open @ / command list (null: not the list's key). */
export function menuKey(
  e: { key: string; shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean },
  list: { open: boolean; length: number; commandMenu?: boolean },
): 'close' | 'next' | 'prev' | 'pick' | 'activate' | null {
  if (!list.open) return null;
  // Esc closes the list even when nothing in it matches.
  if (e.key === 'Escape') return 'close';
  if (!list.length || e.altKey || e.ctrlKey || e.metaKey) return null;
  if (e.key === 'ArrowDown' && !e.shiftKey) return 'next';
  if (e.key === 'ArrowUp' && !e.shiftKey) return 'prev';
  // Tab completes a name. Enter activates the selected slash command or picks an item in other lists.
  if (e.key === 'Tab' && !e.shiftKey) return 'pick';
  if (e.key === 'Enter' && !e.shiftKey) return list.commandMenu ? 'activate' : 'pick';
  return null;
}

/** The room's kept draft as stored (null: none). */
export function storedDraft(roomId: string): string | null {
  const inPage = pageDrafts.get(draftKey(roomId));
  if (inPage !== undefined) return inPage;
  try {
    return draftStorage(roomId).getItem(draftKey(roomId));
  } catch {
    return null;
  }
}

/** What saveDraft stores for this (null: it removes the draft). */
export function draftValue(text: string, workflow?: WorkflowDraft | null, content?: WorkflowDraftContent): string | null {
  if (workflow !== undefined) return WORKFLOW_DRAFT + JSON.stringify({ text, workflow, ...content });
  if (content?.handoff?.restored) return RETURNED_DRAFT + JSON.stringify({ text, ...content });
  if (content?.returnedFiles?.length) return RETURNED_DRAFT + JSON.stringify({ text, returnedFiles: content.returnedFiles });
  return text.trim() ? text : null;
}

/** Stores the room's draft; returns what was stored (null: none). */
export function saveDraft(roomId: string, text: string, workflow?: WorkflowDraft | null, content?: WorkflowDraftContent, publish = true): string | null {
  const value = draftValue(text, workflow, content);
  const key = draftKey(roomId);
  const previous = windowDraft(roomId);
  const recovered = !!(content?.handoff?.restored || content?.returnedFiles?.length);
  if (recovered || previous !== null) {
    // Rechecking or remounting an unchanged private draft must not overwrite another window's shared version.
    if ((value === previous || value === null) && storedDraft(roomId) !== previous) publish = false;
    // Preserve an explicitly empty window on a composer re-render. An explicit clear without content drops it.
    writeWindowDraft(roomId, value ?? (previous === '' && content ? '' : null));
  }
  trackDraftFiles(roomId, retainedFileIds(content));
  if (!publish) return value;
  if (value !== null && value.length > DRAFT_STORE_MAX) {
    // In this page only; a shorter copy stored before goes, so a reload does not bring back an older text.
    pageDrafts.set(key, value);
    try {
      draftStorage(roomId).removeItem(key);
    } catch {
      // nothing stored
    }
    return value;
  }
  pageDrafts.delete(key);
  try {
    const storage = draftStorage(roomId);
    if (value !== null) storage.setItem(key, value);
    else storage.removeItem(key);
  } catch {
    // no storage: drafts just are not kept
  }
  return value;
}

function retainedFileIds(content?: Partial<WorkflowDraftContent>) {
  const files = content?.handoff?.restored ? content.attachments ?? content.returnedFiles : content?.returnedFiles;
  return files?.flatMap(file => file ? [file.id] : []) ?? [];
}

// Restore ownership on reload even when a different room is shown first. The saved draft itself is the index.
if (typeof window !== 'undefined') {
  try {
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i);
      if (!key?.startsWith(WINDOW_DRAFT_PREFIX)) continue;
      const scope = key.slice(WINDOW_DRAFT_PREFIX.length);
      trackDraftFiles(scope, retainedFileIds(loadComposerDraft(scope)));
    }
  } catch { /* Session storage may be unavailable. */ }
}
