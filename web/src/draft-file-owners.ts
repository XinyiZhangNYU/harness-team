// Rich drafts in two windows may refer to the same unbound host upload. A shared Web Lock lasts as long as
// this window's saved draft needs the file, including time spent in another room.
const prefix = 'ht.draft-file.';
const references = new Map<string, Set<string>>();
const claims = new Map<string, () => Promise<void>>();
let documentId: string | undefined;

function locks() {
  return typeof navigator !== 'undefined' ? navigator.locks : undefined;
}

// Some webviews lack Web Locks. Record the live document's claim separately for each file in shared storage.
function hasStoredOwner(id: string): boolean {
  const filePrefix = prefix + id + '.';
  try {
    for (let i = 0; i < localStorage.length; i++) if (localStorage.key(i)?.startsWith(filePrefix)) return true;
    return false;
  } catch {
    // With neither coordination mechanism available, leave the bytes to normal host expiry.
    return true;
  }
}

function claim(id: string): () => Promise<void> {
  const manager = locks();
  if (!manager) {
    documentId ??= crypto.randomUUID();
    const key = prefix + id + '.' + documentId;
    try { localStorage.setItem(key, '1'); } catch { /* Storage is unavailable. */ }
    return async () => { try { localStorage.removeItem(key); } catch { /* Storage is unavailable. */ } };
  }
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const done = manager.request(prefix + id, { mode:'shared' }, () => held);
  return () => { release(); return done; };
}

function synchronize(id: string) {
  const wanted = [...references.values()].some(files => files.has(id));
  const held = claims.get(id);
  if (wanted && !held) claims.set(id, claim(id));
  if (!wanted && held) {
    claims.delete(id);
    return held();
  }
}

export function trackDraftFiles(room: string, ids: string[]) {
  const previous = references.get(room);
  const next = new Set(ids);
  if (next.size === (previous?.size ?? 0) && ids.every(id => previous?.has(id))) return;
  if (next.size) references.set(room, next);
  else references.delete(room);
  for (const id of new Set([...(previous ?? []), ...next])) void synchronize(id);
}

/** Release this use of the file; delete the upload only when all other drafts and withdrawals have let it go. */
export async function releaseDraftFile(scope: string, id: string, remove: () => Promise<void>) {
  const files = references.get(scope);
  if (files?.delete(id) && !files.size) references.delete(scope);
  await synchronize(id);
  const manager = locks();
  if (manager) {
    await manager.request(prefix + id, { ifAvailable:true }, async lock => { if (lock) await remove(); });
  } else if (!hasStoredOwner(id)) {
    await remove();
  }
}

if (typeof window !== 'undefined') {
  const restore = () => { for (const files of references.values()) for (const id of files) void synchronize(id); };
  window.addEventListener('pageshow', restore);
  window.addEventListener('pagehide', () => {
    for (const release of claims.values()) void release();
    claims.clear();
  });
}
