import type { AttachmentInfo, Message } from '../../shared/protocol.ts';
import { api, ApiError, newClientMessageId } from './api.ts';
import { forgetWithdrawing, rememberWithdrawing, rememberWithdrawn, type HandoffDraft } from './composer-logic.ts';
import { trackDraftFiles } from './draft-file-owners.ts';

type Copy = { body: string; attachments: AttachmentInfo[]; handoff?: HandoffDraft };
type SavedCopy = Copy & { id: string; verifySeq?: number };
const QUEUE_PREFIX = 'ht.queued-copies.';
const storageKey = (roomId: string) => QUEUE_PREFIX + roomId;
type Editor = (copy: Copy) => boolean | void;
const editors = new Map<string, Editor>();
type Withdrawal = { marked: boolean; verification?: AbortController };
const inFlight = new Map<string, Withdrawal>();
const checkingRooms = new Set<string>();
type SubmittedDraft = { text: string; fileIds: string[]; handoffId?: string; payload?: string };
interface SendWatcher {
  roomId: string;
  clientId: string;
  accept: (message: Message) => void;
  submitted?: SubmittedDraft;
  fileRemoved?: () => void;
}
const sending = new Map<string, SendWatcher>();
const submissionKey = (roomId: string) => 'ht.pending-queue-send.' + roomId;

function savedSubmission(roomId: string): ({ id: string } & SubmittedDraft) | undefined {
  try {
    const r = JSON.parse(sessionStorage.getItem(submissionKey(roomId)) ?? 'null');
    if (r && typeof r.id === 'string' && typeof r.text === 'string' && Array.isArray(r.fileIds) &&
        r.fileIds.every((id: unknown) => typeof id === 'string')) return r;
  } catch { /* Page-local receipts still work without session storage. */ }
}

export function forgetSubmittedDraft(roomId: string) {
  try { sessionStorage.removeItem(submissionKey(roomId)); } catch { /* Storage unavailable. */ }
}

export function pendingSubmissionId(roomId: string, payload: string): string | undefined {
  const saved = savedSubmission(roomId);
  return saved?.payload === payload ? saved.id : undefined;
}

/** Tell the matching sends about the edit and identify the submissions that may own the remaining ordinary files. */
export function noteSubmittedFileRemoval(roomId: string, id: string) {
  const sources = new Map<string, Set<string>>();
  const remember = (clientId: string, draft: SubmittedDraft) => {
    if (draft.handoffId) return;
    for (const fileId of draft.fileIds) {
      if (fileId === id) continue;
      const ids = sources.get(fileId) ?? new Set<string>();
      ids.add(clientId);
      sources.set(fileId, ids);
    }
  };
  const saved = savedSubmission(roomId);
  if (saved?.fileIds.includes(id)) {
    remember(saved.id, saved);
    forgetSubmittedDraft(roomId);
  }
  for (const watcher of sending.values()) {
    if (watcher.roomId !== roomId || !watcher.submitted?.fileIds.includes(id)) continue;
    remember(watcher.clientId, watcher.submitted);
    watcher.fileRemoved?.();
  }
  return sources;
}

/** A queued row from the host is already a send receipt, even when its POST is still pending in a previous mount. */
export function watchQueuedSend(roomId: string, clientId: string, accept: (message: Message) => void, submitted?: SubmittedDraft, fileRemoved?: () => void) {
  const key = roomId + '\0' + clientId;
  if (submitted) {
    try { sessionStorage.setItem(submissionKey(roomId), JSON.stringify({ id:clientId, ...submitted })); }
    catch { /* Keep the in-page watcher. */ }
  }
  const watcher = {roomId, clientId, accept, submitted, fileRemoved};
  sending.set(key, watcher);
  return () => {
    if (sending.get(key) !== watcher) return;
    sending.delete(key);
    if (submitted && savedSubmission(roomId)?.id === clientId) forgetSubmittedDraft(roomId);
  };
}

/** Only the originating window carries this unresolved send across a full reload. */
export function watchReloadedSend(roomId: string, clear: (draft: SubmittedDraft) => void) {
  const saved = savedSubmission(roomId);
  if (!saved || sending.has(roomId + '\0' + saved.id)) return;
  const unwatch = watchQueuedSend(roomId,saved.id,() => {
    unwatch();
    if (savedSubmission(roomId)?.id !== saved.id) return;
    forgetSubmittedDraft(roomId);
    clear(saved);
  });
  return unwatch;
}

function acceptQueuedSend(message: Message) {
  if (message.clientMessageId) sending.get(message.roomId + '\0' + message.clientMessageId)?.accept(message);
}

function read(roomId: string): SavedCopy[] {
  let raw: string | null;
  try { raw = sessionStorage.getItem(storageKey(roomId)); }
  catch { return []; } // Storage can be unavailable; an attempted withdrawal must still succeed at writing its backup first.
  return JSON.parse(raw ?? '[]') as SavedCopy[];
}

function replace(roomId: string, id: string, item?: SavedCopy) {
  const copies = read(roomId).filter((copy) => copy.id !== id);
  if (item) copies.push(item);
  if (copies.length) sessionStorage.setItem(storageKey(roomId), JSON.stringify(copies));
  else sessionStorage.removeItem(storageKey(roomId));
  trackCopies(roomId, copies);
}

function trackCopies(roomId: string, copies: SavedCopy[]) {
  // The withdrawal queue and the visible draft can independently own the same host file.
  trackDraftFiles(storageKey(roomId), copies.flatMap(copy => copy.attachments.map(file => file.id)));
  if (copies.some(copy => copy.verifySeq !== undefined)) checkingRooms.add(roomId);
  else checkingRooms.delete(roomId);
}

// A reload can open a different room first. Protect this window's existing backups before any editor opens.
if (typeof window !== 'undefined') {
  try {
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i);
      if (key?.startsWith(QUEUE_PREFIX)) {
        const roomId = key.slice(QUEUE_PREFIX.length);
        trackCopies(roomId, read(roomId));
      }
    }
  } catch { /* Session storage may be unavailable. */ }
}

function deliver(roomId: string, copy: SavedCopy) {
  const edit = editors.get(roomId);
  if (!edit) return;
  if (edit(copy) !== false) replace(roomId, copy.id);
}

async function withdrawnOnHost(roomId: string, id: string, seq: number, signal?: AbortSignal) {
  const [message] = signal ? await api.messagesAfter(roomId, seq - 1, 1, signal) : await api.messagesAfter(roomId, seq - 1, 1);
  return message?.id === id && message.meta?.type === 'withdrawn';
}

export const canEditQueuedCopy = (roomId: string) => editors.has(roomId);

function confirmSaved(roomId: string, {verifySeq: _seq, ...copy}: SavedCopy) {
  replace(roomId, copy.id, copy);
  deliver(roomId, copy);
}

/** Only confirm withdrawals initiated in this window. Prefer the POST's original over its redacted preview. */
export function observeWithdrawals(roomId: string, messages: readonly Message[], older: readonly Message[] = []) {
  if (!checkingRooms.has(roomId)) return;
  const pending = read(roomId).filter(copy => copy.verifySeq !== undefined);
  for (const copy of pending) {
    const matches = (m: Message) => m.id === copy.id && m.roomId === roomId && m.seq === copy.verifySeq && m.meta?.type === 'withdrawn';
    const mark = messages.find(matches) ?? older.find(matches);
    if (!mark) continue;
    acceptQueuedSend(mark);
    const request = inFlight.get(copy.id);
    if (request) {
      request.marked = true;
      request.verification?.abort();
    } else confirmSaved(roomId, copy);
  }
}

/** The user's original disappears on withdrawal. Save a recovery copy before making that request. */
export async function withdrawQueuedMessage(message: Message, returnToComposer: boolean, labels?: {from: string; to: string; seq?: number}) {
  const { id, roomId } = message;
  if (inFlight.has(id)) return;
  acceptQueuedSend(message);
  const meta = message.meta;
  const handoff: HandoffDraft | undefined = meta?.type === 'handoff' ? {
    input: {sourceMessageId:meta.sourceMessageId, toAgentId:meta.toAgentId, mode:meta.mode, readOnly:meta.readOnly},
    fromHandle:labels?.from ?? meta.fromAgentId, toHandle:labels?.to ?? meta.toAgentId, sourceSeq:labels?.seq,
    whenBusy:meta.whenBusy, clientMessageId:newClientMessageId(), restored:true,
  } : undefined;
  const copy = { id, body: message.body, attachments: message.attachments ?? [], ...(handoff && {handoff}) };
  const backup = returnToComposer && message.senderKind === 'user';
  const previous = backup ? read(roomId).find(item => item.id === id) : undefined;
  if (previous && previous.verifySeq === undefined) {
    deliver(roomId, previous);
    return;
  }
  if (backup) replace(roomId, id, { ...copy, verifySeq: message.seq });
  // Kept for ↑ before asking, also for an answer that gets lost (used only once the message is a "withdrawn" mark); taken
  // back when the host answers that it did not withdraw it (#21499).
  const kept = backup && rememberWithdrawing(id, message.body);
  const request: Withdrawal = { marked: false };
  inFlight.set(id, request);
  let answered = false;
  try {
    const result = await api.withdrawMessage(id);
    answered = true;
    if (!result.removed && kept) forgetWithdrawing(id);
    if (!result.removed && !(returnToComposer && message.senderKind === 'agent')) {
      if (backup) replace(roomId, id);
      return;
    }
    // Keep the returned original at its existing position in this page's ↑ history.
    if (result.removed && message.senderKind === 'user') rememberWithdrawn(id, result.body);
    const ready = result.removed ? { ...copy, body: result.body, attachments: result.attachments } : { ...copy, attachments: [] };
    replace(roomId, id, ready);
    deliver(roomId, ready);
  } catch (err) {
    const refused = err instanceof ApiError && err.status >= 400 && err.status < 500;
    if (!answered && backup && (!refused || previous)) {
      request.verification = new AbortController();
      const verified = !request.marked && (previous || editors.has(roomId)) &&
        await withdrawnOnHost(roomId, id, message.seq, request.verification.signal).catch(() => false);
      if (verified || request.marked) {
        confirmSaved(roomId, copy);
        return;
      }
    }
    // A dropped connection is not a refusal. Keep the backup for this room to reconcile on reconnect or remount.
    if (!answered && refused && backup && !previous) {
      if (kept) forgetWithdrawing(id);
      replace(roomId, id);
    }
    throw err;
  } finally {
    inFlight.delete(id);
  }
}

export function registerQueuedCopyEditor(roomId: string, edit: Editor, onError: (err: unknown) => void) {
  editors.set(roomId, edit);
  // Only a page that lost the original response needs to ask the host whether the withdrawal happened.
  const restore = async () => {
    const copies = read(roomId);
    trackCopies(roomId, copies);
    for (const copy of copies) {
      if (inFlight.has(copy.id)) continue;
      if (copy.verifySeq !== undefined) {
        const withdrawn = await withdrawnOnHost(roomId, copy.id, copy.verifySeq);
        if (editors.get(roomId) !== edit || inFlight.has(copy.id)) return;
        if (!read(roomId).some((saved) => saved.id === copy.id && saved.verifySeq === copy.verifySeq)) continue;
        if (!withdrawn) {
          replace(roomId, copy.id);
          continue;
        }
        confirmSaved(roomId, copy);
        continue;
      }
      if (editors.get(roomId) !== edit) return;
      if (!read(roomId).some(saved => saved.id === copy.id)) continue;
      deliver(roomId, copy);
    }
  };
  void restore().catch(onError);
  return () => { if (editors.get(roomId) === edit) editors.delete(roomId); };
}
