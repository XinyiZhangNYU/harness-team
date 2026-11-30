import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ATTACHMENT_LIMITS, IMAGE_MIME_TYPES, type AttachmentInfo } from '../../shared/protocol.ts';
import { api } from './api.ts';
import { authHeaders, viewQuery } from './auth.ts';
import type { TFunc } from './i18n.tsx';

/** An attachment in the composer before the message is sent. */
export interface DraftAttachment {
  key: string;
  name: string;
  size: number;
  /** Shown as a thumbnail (the server has the final say once uploaded). */
  image: boolean;
  /** Local object URL for the thumbnail (revoked when the draft goes away). */
  preview: string | null;
  state: 'uploading' | 'checking' | 'ready' | 'failed';
  info?: AttachmentInfo;
  error?: string;
}

export interface AttachmentDrafts {
  drafts: DraftAttachment[];
  add: (files: File[]) => void;
  remove: (key: string) => void;
  /** After a successful send: the server now owns the files, only local previews are released. */
  clearSent: (files: DraftAttachment[]) => void;
  /** Files already on the server (a withdrawn message's) become drafts again, as they were sent. */
  adopt: (infos: AttachmentInfo[]) => void;
  checkWorkflow: (files: DraftAttachment[], clientMessageId: string) => Promise<boolean>;
  /**
   * These uploaded files are not deleted when this composer goes away or drops them (a send still to go out takes
   * them); returns the function that ends this.
   */
  retain: (ids: string[]) => () => void;
  ready: boolean;
}

const IMAGE_TYPES = new Set<string>(IMAGE_MIME_TYPES);
let seq = 0;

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
export function useAttachmentDrafts(roomId: string, t: TFunc, onError: (err: unknown) => void, keep: boolean, saved?: (AttachmentInfo | null)[], savedMessageId?: string): AttachmentDrafts {
  const [drafts, setDrafts] = useState<DraftAttachment[]>(() => (saved ?? []).map((info) => info ? {
    key: `a${++seq}`, name: info.name, size: info.size, image: info.kind === 'image',
    preview: info.kind === 'image' ? attachmentUrl(info.id) : null, state: 'checking', info,
  } : {
    key: `a${++seq}`, name: t('attach.interruptedName'), size: 0, image: false,
    preview: null, state: 'failed', error: t('attach.reattach'),
  }));
  const live = useRef<DraftAttachment[]>([]);
  live.current = drafts;
  const room = useRef<string | null>(roomId);
  const retained = useRef(new Set<string>());
  useLayoutEffect(() => {
    if (keep) for (const d of drafts) if (d.info) retained.current.add(d.info.id);
  }, [drafts, keep]);

  const patch = useCallback((key: string, p: Partial<DraftAttachment>) => {
    setDrafts((list) => list.map((d) => (d.key === key ? { ...d, ...p } : d)));
  }, []);

  const checkFile = useCallback(async (file: DraftAttachment, clientMessageId?: string, signal?: AbortSignal) => {
    if (!file.info) return false;
    const query = clientMessageId ? `?${new URLSearchParams({ clientMessageId })}` : '';
    const response = await fetch(`/api/rooms/${encodeURIComponent(roomId)}/attachments/${encodeURIComponent(file.info.id)}/draft${query}`, {
      method: 'HEAD', headers: authHeaders(), signal, cache: 'no-store',
    });
    if (signal?.aborted) return false;
    if (response.ok) {
      if (file.state !== 'ready') patch(file.key, { state: 'ready', error: undefined });
      return true;
    }
    if (response.status !== 404 && response.status !== 409) throw new Error(t('attach.checkFailed'));
    patch(file.key, { state: 'failed', preview: null, error: t(response.status === 409 ? 'attach.claimed' : 'attach.reattach') });
    return false;
  }, [patch, roomId, t]);

  const checkWorkflow = async (files: DraftAttachment[], clientMessageId: string) =>
    (await Promise.all(files.map((file) => checkFile(file, clientMessageId)))).every(Boolean);

  useEffect(() => {
    room.current = roomId;
    return () => {
      room.current = null;
      for (const d of live.current) {
        if (d.preview?.startsWith('blob:')) URL.revokeObjectURL(d.preview);
        if (d.info && !retained.current.has(d.info.id)) void api.deleteAttachment(d.info.id).catch(() => {});
      }
    };
  }, [roomId]);

  useEffect(() => {
    const controller = new AbortController();
    for (const file of live.current) {
      if (file.state !== 'checking') continue;
      void checkFile(file, savedMessageId, controller.signal).catch(() => {
        // A temporary connection failure is retried when sending; keep the saved file in the draft.
        if (!controller.signal.aborted) patch(file.key, { state: 'ready' });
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
        api.uploadAttachment(room0, f).then(
          (info) => {
            if (room.current !== room0) return void api.deleteAttachment(info.id).catch(() => {});
            // The bytes decide: a file named .png that is not really an image becomes a file card.
            if (info.kind !== 'image' && preview) URL.revokeObjectURL(preview);
            patch(key, { state: 'ready', info, name: info.name, image: info.kind === 'image', ...(info.kind === 'image' ? {} : { preview: null }) });
          },
          (e: unknown) => patch(key, { state: 'failed', error: e instanceof Error ? e.message : String(e) }),
        );
        return draft;
      });
      if (next.length) setDrafts((list) => [...list, ...next]);
    },
    [onError, patch, t],
  );

  const remove = useCallback((key: string) => {
    const d = live.current.find((x) => x.key === key);
    if (!d) return;
    if (d.preview?.startsWith('blob:')) URL.revokeObjectURL(d.preview);
    if (d.info && !retained.current.has(d.info.id)) void api.deleteAttachment(d.info.id).catch(() => {});
    setDrafts((list) => list.filter((x) => x.key !== key));
  }, []);

  const adopt = useCallback((infos: AttachmentInfo[]) => {
    const free = Math.max(ATTACHMENT_LIMITS.perMessage - live.current.length, 0);
    for (const info of infos.slice(free)) void api.deleteAttachment(info.id).catch(() => {});
    const next: DraftAttachment[] = infos.slice(0, free).map((info) => ({
      key: `a${++seq}`,
      name: info.name,
      size: info.size,
      image: info.kind === 'image',
      preview: info.kind === 'image' ? attachmentUrl(info.id) : null,
      state: 'ready',
      info,
    }));
    if (next.length) setDrafts((list) => [...list, ...next]);
  }, []);

  const clearSent = useCallback((files: DraftAttachment[]) => {
    if (!files.length) return;
    const keys = new Set(files.map((file) => file.key));
    for (const d of live.current) if (keys.has(d.key) && d.preview?.startsWith('blob:')) URL.revokeObjectURL(d.preview);
    setDrafts((list) => list.filter((file) => !keys.has(file.key)));
  }, []);

  const retain = useCallback((ids: string[]) => {
    // Only those not kept already (a workflow draft keeps its files anyway).
    const added = ids.filter((id) => !retained.current.has(id));
    for (const id of added) retained.current.add(id);
    return () => {
      for (const id of added) retained.current.delete(id);
    };
  }, []);

  return { drafts, add, remove, clearSent, adopt, checkWorkflow, retain, ready: drafts.every((d) => d.state === 'ready') };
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
