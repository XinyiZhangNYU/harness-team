import type { AttachmentInfo, Message } from '../../shared/protocol.ts';
import { api, ApiError } from './api.ts';

type Copy = { body: string; attachments: AttachmentInfo[] };
type SavedCopy = Copy & { id: string; verifySeq?: number };
const storageKey = (roomId: string) => `ht.queued-copies.${roomId}`;
const editors = new Map<string, (copy: Copy) => void>();
const inFlight = new Set<string>();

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
}

function deliver(roomId: string, copy: SavedCopy) {
  const edit = editors.get(roomId);
  if (!edit) return;
  edit(copy);
  replace(roomId, copy.id);
}

export const canEditQueuedCopy = (roomId: string) => editors.has(roomId);

/** The user's original disappears on withdrawal. Save a recovery copy before making that request. */
export async function withdrawForEdit(message: Message) {
  const { id, roomId } = message;
  if (inFlight.has(id)) return;
  const copy = { id, body: message.body, attachments: message.attachments ?? [] };
  if (message.senderKind === 'user') replace(roomId, id, { ...copy, verifySeq: message.seq });
  inFlight.add(id);
  try {
    const result = await api.withdrawMessage(id);
    if (!result.removed && message.senderKind !== 'agent') {
      replace(roomId, id);
      return;
    }
    const ready = result.removed ? { id, body: result.body, attachments: result.attachments } : { ...copy, attachments: [] };
    replace(roomId, id, ready);
    deliver(roomId, ready);
  } catch (err) {
    if (err instanceof ApiError && err.status >= 400 && err.status < 500) replace(roomId, id);
    throw err;
  } finally {
    inFlight.delete(id);
  }
}

export function registerQueuedCopyEditor(roomId: string, edit: (copy: Copy) => void, onError: (err: unknown) => void) {
  editors.set(roomId, edit);
  // Only a page that lost the original response needs to ask the host whether the withdrawal happened.
  const restore = async () => {
    for (const copy of read(roomId)) {
      if (inFlight.has(copy.id)) continue;
      if (copy.verifySeq !== undefined) {
        const [message] = await api.messagesAfter(roomId, copy.verifySeq - 1, 1);
        if (editors.get(roomId) !== edit || inFlight.has(copy.id)) return;
        if (!read(roomId).some((saved) => saved.id === copy.id && saved.verifySeq === copy.verifySeq)) continue;
        if (message?.id !== copy.id || message.meta?.type !== 'withdrawn') {
          replace(roomId, copy.id);
          continue;
        }
      }
      if (editors.get(roomId) !== edit) return;
      deliver(roomId, copy);
    }
  };
  void restore().catch(onError);
  return () => { editors.delete(roomId); };
}
