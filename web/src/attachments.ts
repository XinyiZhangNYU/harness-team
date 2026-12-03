import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ATTACHMENT_LIMITS, IMAGE_MIME_TYPES, type AttachmentInfo, type HandoffPreviewRequest } from '../../shared/protocol.ts';
import { api, ApiError } from './api.ts';
import { authHeaders, viewQuery } from './auth.ts';
import { forgetDraftAttachment, loadComposerDraft, type DraftFileInfo } from './composer-logic.ts';
import { releaseDraftFile, trackDraftFiles } from './draft-file-owners.ts';
import type { TFunc } from './i18n.tsx';

/** An attachment in the composer before the message is sent. */
export interface DraftAttachment {
  /** Returned from a withdrawn message; the saved draft owns this server attachment across mounts. */
  withdrawn?: true;
  key: string;
  name: string;
  size: number;
  /** Shown as a thumbnail (the server has the final say once uploaded). */
  image: boolean;
  /** Local object URL for the thumbnail (revoked when the draft goes away). */
  preview: string | null;
  state: 'uploading' | 'checking' | 'removing' | 'ready' | 'failed';
  info?: DraftFileInfo;
  error?: string;
}

export interface AttachmentDrafts {
  drafts: DraftAttachment[];
  /** Includes files adopted earlier in the same event, before React renders again. */
  currentDrafts: () => DraftAttachment[];
  keepSubmittedFiles: (sources: Map<string, Set<string>>) => void;
  add: (files: File[]) => void;
  remove: (key: string) => Promise<void>;
  /** After a successful send: the server now owns the files, only local previews are released. */
  clearSent: (files: DraftAttachment[]) => void;
  /** Files already on the server (a withdrawn message's) become drafts again, as they were sent. */
  adopt: (infos: AttachmentInfo[], deferIfFull?: boolean) => boolean;
  checkWorkflow: (files: DraftAttachment[], clientMessageId: string) => Promise<boolean>;
  /**
   * These uploaded files are not deleted when this composer goes away or drops them (a send still to go out takes
   * them); returns the function that ends this.
   */
  retain: (ids: string[]) => (accepted?: boolean | 'unknown') => void;
  ready: boolean;
}

const IMAGE_TYPES = new Set<string>(IMAGE_MIME_TYPES);
let seq = 0;

// Sends and explicit removals can outlive a room's composer in this window.
const activeFileUses = new Map<string, Set<Promise<boolean>>>();
interface RemovalIntent {
  roomId: string;
  id: string;
  /** Two withdrawals may return the same upload. Each explicit removal has its own receipt and journal entry. */
  operationId?: string;
  /** A string identifies one unbound lifetime. Null protects a file that was sent or still had a send in flight. */
  unboundSince?: string | null;
}
const removalPrefix = 'ht.attachment-removal.';
const removals = new Map<string, { roomId: string; fileId: string; done: Promise<void> }>();
const interruptedRemovals = new Map<string, RemovalIntent>();

// Older journal entries were keyed directly by file ID.
const removalKey = (intent: RemovalIntent) => intent.operationId ?? intent.id;

function saveRemoval(intent: RemovalIntent) {
  try { sessionStorage.setItem(removalPrefix + removalKey(intent), JSON.stringify(intent)); }
  catch { /* With storage disabled, the current page can still complete the removal. */ }
}

function finishRemoval(id: string) {
  interruptedRemovals.delete(id);
  try { sessionStorage.removeItem(removalPrefix + id); } catch { /* Storage is unavailable. */ }
}

function runRemoval(intent: RemovalIntent, activeSends: Promise<boolean>[], recovering: boolean): Promise<void> {
  const {roomId, id} = intent;
  const key = removalKey(intent);
  const underway = removals.get(key);
  if (underway) return underway.done;
  const earlier = [...removals.values()].filter(r => r.fileId === id).map(r => r.done);
  const done = Promise.all(activeSends).then(async outcomes => {
    await Promise.allSettled(earlier);
    // Observe the binding before checking other windows' claims. A withdrawal after this observation makes
    // the DELETE stale; an earlier withdrawal already owns a queue or draft reference.
    const state = outcomes.includes(true) || (recovering && intent.unboundSince === null) ? null :
      await api.attachmentDraftState(roomId, id).catch((error: unknown) => ({ error }));
    await releaseDraftFile(removalPrefix + key, id, async () => {
      if (!state) return;
      try {
        if ('error' in state) throw state.error;
        if (recovering && (state.unboundSince === null || (intent.unboundSince !== undefined && intent.unboundSince !== state.unboundSince))) return;
        intent.unboundSince = state.unboundSince;
        saveRemoval(intent);
        await api.deleteAttachment(id, state.unboundSince);
      } catch (err) {
        if (!(err instanceof ApiError && (err.status === 404 || err.status === 409))) throw err;
      }
    });
  }).then(() => finishRemoval(key)).catch((error: unknown) => {
    // The old document may be going away. Retain the original condition for the next attempt.
    interruptedRemovals.set(key, intent);
    throw error;
  }).finally(() => removals.delete(key));
  removals.set(key, { roomId, fileId:id, done });
  return done;
}

/** Commit this window's edit before any network wait. Only cleanup of the host upload depends on the response. */
export function removeSavedAttachment(roomId: string, id: string, activeSends: Promise<boolean>[]): Promise<void> {
  const handoffId = loadComposerDraft(roomId).handoff?.clientMessageId;
  // If a page disappears during a live send, protect the file it may still bind. Once the send settles in this
  // document, runRemoval can record the observed unbound lifetime before dispatching an actual DELETE.
  const intent: RemovalIntent = {roomId, id, operationId:crypto.randomUUID(), ...(activeSends.length > 0 && {unboundSince:null})};
  saveRemoval(intent);
  trackDraftFiles(removalPrefix + removalKey(intent), [id]);
  forgetDraftAttachment(roomId, id, {handoffId});
  return runRemoval(intent, activeSends, false);
}

// Session storage belongs to the initiating tab. Finish an interrupted cleanup with its original precondition;
// the editor can already send the text-only draft. Nothing on this path edits a newer draft.
if (typeof window !== 'undefined') {
  try {
    for (let i = 0; i < sessionStorage.length; i++) {
      const key = sessionStorage.key(i);
      if (!key?.startsWith(removalPrefix)) continue;
      try {
        const intent = JSON.parse(sessionStorage.getItem(key)!) as RemovalIntent;
        if (typeof intent.roomId === 'string' && typeof intent.id === 'string' && (intent.operationId === undefined || typeof intent.operationId === 'string') &&
            key === removalPrefix + removalKey(intent) && (intent.unboundSince == null || typeof intent.unboundSince === 'string')) {
          interruptedRemovals.set(removalKey(intent), intent);
        }
      } catch { /* Ignore an unreadable record; other removals can still finish. */ }
    }
  } catch { /* Storage may be unavailable. */ }
}

export async function resumeAttachmentRemovals(roomId?: string): Promise<void> {
  await Promise.all([...interruptedRemovals.values()].filter(intent => !roomId || intent.roomId === roomId)
    .map(intent => runRemoval(intent, [], true)));
}

/** Window event a cited file's "Attach to Message" sends (detail: File[]); the open chat's composer takes them. */
export const ATTACH_FILES_EVENT = 'ht:attach-files';

const IMAGE_EXT: Record<string, string> = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp' };

/**
 * "Add to Chat" on an image (the desktop window's right-click menu): its bytes go to the composer as an attachment,
 * named after the image's alt text (an attachment's file name) when it has one.
 */
export async function attachImage(src: string): Promise<void> {
  try {
    const res = await fetch(src);
    if (!res.ok) return;
    const blob = await res.blob();
    const el = Array.from(document.images).find((i) => i.src === src);
    const ext = /^image\/([a-z0-9]+)/i.exec(blob.type)?.[1]?.toLowerCase().replace('jpeg', 'jpg') ?? 'png';
    const name = el?.alt.trim() || `image.${ext}`;
    window.dispatchEvent(new CustomEvent<File[]>(ATTACH_FILES_EVENT, { detail: [new File([blob], name, blob.type ? { type: blob.type } : {})] }));
  } catch {
    // the image is gone or could not be read: nothing to add
  }
}

/** A local file's bytes as a File for the composer; images get their type so they are sent as images. */
export function localFile(name: string, data: Uint8Array): File {
  const ext = /\.([a-z0-9]+)$/i.exec(name)?.[1]?.toLowerCase() ?? '';
  const type = IMAGE_EXT[ext] ?? '';
  return new File([data as BlobPart], name, type && IMAGE_TYPES.has(type) ? { type } : {});
}

export function isImageFile(f: File): boolean {
  return IMAGE_TYPES.has(f.type);
}

/** The room's composer owns its uploads. Saved files can also be referenced by another window. */
export function useAttachmentDrafts(roomId: string, t: TFunc, onError: (err: unknown) => void, keep: 'workflow' | 'handoff' | undefined, saved?: (AttachmentInfo | null)[], savedMessageId?: string, returned?: AttachmentInfo[], handoff?: HandoffPreviewRequest): AttachmentDrafts {
  const [drafts, setDrafts] = useState<DraftAttachment[]>(() => (saved ?? []).map((info) => info ? {
    key: `a${++seq}`, name: info.name, size: info.size, image: info.kind === 'image',
    preview: info.kind === 'image' ? attachmentUrl(info.id) : null, state: 'checking', info,
    ...(returned?.some(f => f.id === info.id) && {withdrawn:true as const}),
  } : {
    key: `a${++seq}`, name: t('attach.interruptedName'), size: 0, image: false,
    preview: null, state: 'failed', error: t('attach.reattach'),
  }));
  const live = useRef(drafts);
  const currentDrafts = useCallback(() => live.current, []);
  const updateDrafts = useCallback((update: (list: DraftAttachment[]) => DraftAttachment[]) => {
    live.current = update(live.current);
    setDrafts(live.current);
  }, []);
  const room = useRef<string | null>(roomId);
  const retained = useRef(new Set<string>());
  const unconfirmed = useRef(new Set<string>());
  useLayoutEffect(() => {
    if (keep) for (const d of drafts) if (d.info) retained.current.add(d.info.id);
  }, [drafts, keep]);

  const patch = useCallback((key: string, p: Partial<DraftAttachment>) => {
    updateDrafts((list) => list.map((d) => (d.key === key ? { ...d, ...p } : d)));
  }, [updateDrafts]);

  const checkFile = useCallback(async (file: DraftAttachment, clientMessageId?: string, signal?: AbortSignal) => {
    if (!file.info) return false;
    const id = file.info.id;
    const pending = [...removals.values()].filter(r => r.fileId === id);
    if (pending.length) {
      await Promise.allSettled(pending.map(r => r.done));
      if (signal?.aborted) return false;
    }
    const params = new URLSearchParams();
    if (clientMessageId) params.set('clientMessageId', clientMessageId);
    if (!handoff && keep !== 'workflow') for (const source of file.info.copyFrom ?? []) params.append('copyFrom', source);
    if (handoff) {
      params.set('handoffSource', handoff.sourceMessageId);
      params.set('handoffTarget', handoff.toAgentId);
    }
    const query = params.size ? `?${params}` : '';
    const response = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/attachments/${encodeURIComponent(file.info.id)}/draft${query}`, {
      method: 'HEAD', headers: authHeaders(), signal, cache: 'no-store',
    });
    if (signal?.aborted || live.current.find(d => d.key === file.key)?.state === 'removing') return false;
    if (response.ok) {
      if (file.state !== 'ready') patch(file.key, { state: 'ready', error: undefined });
      return true;
    }
    if (response.status !== 404 && response.status !== 409) throw new Error(t('attach.checkFailed'));
    patch(file.key, { state: 'failed', preview: null, error: t(response.status === 409 ? 'attach.claimed' : 'attach.reattach') });
    return false;
  }, [handoff, keep, patch, roomId, t]);

  const checkWorkflow = async (files: DraftAttachment[], clientMessageId: string) =>
    (await Promise.all(files.map((file) => checkFile(file, clientMessageId)))).every(Boolean);

  useEffect(() => {
    const retryCleanup = () => { void resumeAttachmentRemovals().catch(onError); };
    retryCleanup();
    window.addEventListener('online', retryCleanup);
    return () => window.removeEventListener('online', retryCleanup);
  }, [roomId, onError]);

  useEffect(() => {
    room.current = roomId;
    return () => {
      room.current = null;
      for (const d of live.current) {
        if (d.preview?.startsWith('blob:')) URL.revokeObjectURL(d.preview);
        if (d.info && !d.withdrawn && !retained.current.has(d.info.id) && !activeFileUses.has(d.info.id) && !unconfirmed.current.has(d.info.id)) void api.deleteAttachment(d.info.id).catch(() => {});
      }
    };
  }, [roomId]);

  useEffect(() => {
    const controller = new AbortController();
    for (const file of live.current) {
      if (file.state !== 'checking') continue;
      void checkFile(file, savedMessageId, controller.signal).catch(() => {
        // A temporary connection failure is retried when sending; keep the saved file in the draft.
        if (!controller.signal.aborted && live.current.find(d => d.key === file.key)?.state === 'checking') patch(file.key, { state: 'ready' });
      });
    }
    return () => controller.abort();
  }, [checkFile, patch, savedMessageId]);

  const add = useCallback(
    (files: File[]) => {
      const room0 = room.current;
      if (room0 === null) return;
      const free = ATTACHMENT_LIMITS.perMessage - live.current.length;
      if (files.length > free) onError(new Error(t('attach.tooMany', { n: ATTACHMENT_LIMITS.perMessage })));
      const next: DraftAttachment[] = files.slice(0, Math.max(free, 0)).map((f) => {
        const key = `a${++seq}`;
        const image = isImageFile(f);
        const base = { key, name: f.name || (image ? 'image' : 'file'), size: f.size, image };
        const max = image ? ATTACHMENT_LIMITS.imageBytes : ATTACHMENT_LIMITS.fileBytes;
        if (!f.size) return { ...base, preview: null, state: 'failed', error: t('attach.empty') };
        if (f.size > max) return { ...base, preview: null, state: 'failed', error: t('attach.tooLarge', { mb: max / 1024 / 1024 }) };
        const preview = image ? URL.createObjectURL(f) : null;
        const draft: DraftAttachment = { ...base, preview, state: 'uploading' };
        const pending = [...removals.values()].filter(r => r.roomId === room0).map(r => r.done);
        if (interruptedRemovals.size) pending.push(resumeAttachmentRemovals(room0));
        const upload = pending.length ? Promise.all(pending).then(() => api.uploadAttachment(room0, f)) : api.uploadAttachment(room0, f);
        upload.then(
          (info) => {
            if (room.current !== room0 || !live.current.some(d => d.key === key)) return void api.deleteAttachment(info.id).catch(() => {});
            // The bytes decide: a file named .png that is not really an image becomes a file card.
            if (info.kind !== 'image' && preview) URL.revokeObjectURL(preview);
            patch(key, { state: 'ready', info, name: info.name, image: info.kind === 'image', ...(info.kind === 'image' ? {} : { preview: null }) });
          },
          (e: unknown) => patch(key, { state: 'failed', error: e instanceof Error ? e.message : String(e) }),
        );
        return draft;
      });
      if (next.length) updateDrafts((list) => [...list, ...next]);
    },
    [onError, patch, t, updateDrafts],
  );

  const remove = useCallback(async (key: string) => {
    const d = live.current.find((x) => x.key === key);
    if (!d || d.state === 'removing') return;
    if ((d.withdrawn || keep === 'handoff') && d.info) {
      patch(key, { state: 'removing' });
      try { await removeSavedAttachment(roomId, d.info.id, [...(activeFileUses.get(d.info.id) ?? [])]); }
      catch (err) {
        if (err instanceof ApiError && room.current === roomId && live.current.some(file => file.key === key)) {
          // The user can retry here. Keep the journal until the restored draft really owns the file again,
          // so a reload between this rejection and React's next commit cannot lose the cleanup.
          patch(key, { state: d.state });
        } else {
          // A connection torn down by a reload has no definitive rejection. Keep the durable edit and cleanup.
          if (d.preview?.startsWith('blob:')) URL.revokeObjectURL(d.preview);
          updateDrafts(list => list.filter(file => file.key !== key));
        }
        onError(err);
        return;
      }
    } else if (d.info && !retained.current.has(d.info.id) && !activeFileUses.has(d.info.id)) {
      void api.deleteAttachment(d.info.id).catch(() => {});
    }
    if (d.preview?.startsWith('blob:')) URL.revokeObjectURL(d.preview);
    updateDrafts((list) => list.filter((x) => x.key !== key));
  }, [roomId, keep, onError, patch, updateDrafts]);

  const adopt = useCallback((infos: AttachmentInfo[], deferIfFull = false) => {
    const have = new Set(live.current.flatMap(d => d.info ? [d.info.id] : []));
    const missing = infos.filter(info => !have.has(info.id));
    const free = Math.max(ATTACHMENT_LIMITS.perMessage - live.current.length, 0);
    if (deferIfFull && missing.length > free) return false;
    for (const info of missing.slice(free)) void api.deleteAttachment(info.id).catch(() => {});
    const asDraft = (info: AttachmentInfo): DraftAttachment => ({
      key: `a${++seq}`,
      name: info.name,
      size: info.size,
      image: info.kind === 'image',
      preview: info.kind === 'image' ? attachmentUrl(info.id) : null,
      state: 'ready',
      info,
      ...(deferIfFull && {withdrawn:true as const}),
    });
    const restored = new Map(deferIfFull ? infos.map(info => [info.id, info] as const) : []);
    if (missing.length || restored.size) {
      // Preserve attachment order, but give a newly withdrawn item its own key. Late callbacks can finish only
      // against the previous item, even when both lifetimes use the same server file.
      updateDrafts(list => [...list.map(d => {
        const info = d.info && restored.get(d.info.id);
        if (!info) return d;
        if (d.preview?.startsWith('blob:')) URL.revokeObjectURL(d.preview);
        return asDraft(info);
      }), ...missing.slice(0, free).map(asDraft)]);
    }
    return true;
  }, [updateDrafts]);

  const clearSent = useCallback((files: DraftAttachment[]) => {
    if (!files.length) return;
    const keys = new Set(files.map((file) => file.key));
    for (const d of live.current) if (keys.has(d.key) && d.preview?.startsWith('blob:')) URL.revokeObjectURL(d.preview);
    updateDrafts((list) => list.filter((file) => !keys.has(file.key)));
  }, [updateDrafts]);

  const retain = useCallback((ids: string[]) => {
    // An explicit removal waits for active sends. An uncertain result still protects passive unmount cleanup.
    const owned = new Set(ids);
    let settle!: (accepted: boolean) => void;
    const done = new Promise<boolean>(resolve => { settle = resolve; });
    for (const id of owned) {
      const active = activeFileUses.get(id) ?? new Set<Promise<boolean>>();
      active.add(done);
      activeFileUses.set(id, active);
    }
    return (accepted: boolean | 'unknown' = false) => {
      for (const id of owned) {
        if (accepted === 'unknown') unconfirmed.current.add(id);
        const active = activeFileUses.get(id)!;
        active.delete(done);
        if (!active.size) activeFileUses.delete(id);
      }
      owned.clear();
      settle(accepted === true);
    };
  }, []);

  const keepSubmittedFiles = useCallback((sources: Map<string, Set<string>>) => {
    if (!sources.size) return;
    updateDrafts(list => list.map(file => {
      const info = file.info;
      const receipts = info && sources.get(info.id);
      if (!info || !receipts || file.state === 'removing') return file;
      return { ...file, withdrawn:true, info:{ ...info, copyFrom:[...new Set([...(info.copyFrom ?? []), ...receipts])].sort() } };
    }));
  }, [updateDrafts]);

  return { drafts, currentDrafts, keepSubmittedFiles, add, remove, clearSent, adopt, checkWorkflow, retain, ready: drafts.every((d) => d.state === 'ready') };
}

/** Same-origin URL of a stored attachment (the session cookie authenticates it). */
export function attachmentUrl(id: string): string {
  return `/api/attachments/${encodeURIComponent(id)}/raw${viewQuery()}`;
}

export function formatBytes(n: number): string {
  if (n >= 1024 * 1024) return `${(n / 1024 / 1024).toFixed(1)} MB`;
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(n < 10 * 1024 ? 1 : 0)} KB`;
}
