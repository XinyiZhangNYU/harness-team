import { ATTACHMENT_LIMITS, type AttachmentInfo, type RuntimeCommand, type WorkflowDef, type WorkflowTemplate } from '../../shared/protocol.ts';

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

/** What the local user sent in this room, oldest first, for ↑ / ↓ (repeats in a row kept once). */
export function sentHistory(messages: { kind: string; senderKind: string; body: string }[] | null): string[] {
  const out: string[] = [];
  for (const m of messages ?? []) {
    if (m.kind !== 'chat' || m.senderKind !== 'user' || !m.body.trim()) continue;
    if (out[out.length - 1] !== m.body) out.push(m.body);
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

interface WorkflowDraftContent {
  /** null marks an upload that had not completed when the draft was saved. */
  attachments: (AttachmentInfo | null)[];
  quotes: Quote[];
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

function isAttachmentInfo(value: unknown): value is AttachmentInfo {
  return record(value) && typeof value.id === 'string' && typeof value.name === 'string' &&
    typeof value.size === 'number' && typeof value.mime === 'string' && (value.kind === 'file' || value.kind === 'image');
}

function isQuote(value: unknown): value is Quote {
  return record(value) && typeof value.id === 'string' && typeof value.text === 'string' &&
    typeof value.note === 'string' && Array.isArray(value.from) && value.from.every((id: unknown) => typeof id === 'string');
}

/** Ordinary drafts keep their old text format. A workflow and its text are stored under the same key. */
export function loadComposerDraft(roomId: string): ComposerDraft {
  let raw: string;
  try {
    raw = pageDrafts.get(draftKey(roomId)) ?? draftStorage(roomId).getItem(draftKey(roomId)) ?? '';
  } catch {
    return { text: '' };
  }
  if (!raw.startsWith(WORKFLOW_DRAFT)) return { text: raw };
  try {
    const value: unknown = JSON.parse(raw.slice(WORKFLOW_DRAFT.length));
    if (!record(value)) return { text: '', workflow: null };
    return {
      text: typeof value.text === 'string' ? value.text : '',
      workflow: isWorkflowDraft(value.workflow) ? value.workflow : null,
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
export function clearSentDraft(roomId: string, sent: string, workflowMessageId?: string): void {
  const draft = loadComposerDraft(roomId);
  if (draft.workflow === null || draft.workflow?.clientMessageId !== workflowMessageId) return;
  if (draft.text.trim() === sent) saveDraft(roomId, '');
}

/** What a key does to an open @ / command list (null: not the list's key). */
export function menuKey(
  e: { key: string; shiftKey: boolean; altKey: boolean; ctrlKey: boolean; metaKey: boolean },
  list: { open: boolean; length: number; exact: boolean },
): 'close' | 'next' | 'prev' | 'pick' | null {
  if (!list.open) return null;
  // Esc closes the list even when nothing in it matches.
  if (e.key === 'Escape') return 'close';
  if (!list.length || e.altKey || e.ctrlKey || e.metaKey) return null;
  if (e.key === 'ArrowDown' && !e.shiftKey) return 'next';
  if (e.key === 'ArrowUp' && !e.shiftKey) return 'prev';
  // Tab picks (Shift+Tab moves the focus as usual); Enter picks unless a command is typed out in full (then it sends).
  if (e.key === 'Tab' && !e.shiftKey) return 'pick';
  if (e.key === 'Enter' && !e.shiftKey && !list.exact) return 'pick';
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
  return text.trim() ? text : null;
}

/** Stores the room's draft; returns what was stored (null: none). */
export function saveDraft(roomId: string, text: string, workflow?: WorkflowDraft | null, content?: WorkflowDraftContent): string | null {
  const value = draftValue(text, workflow, content);
  const key = draftKey(roomId);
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
