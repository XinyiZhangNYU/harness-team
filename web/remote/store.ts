import { isRelayUrl, type PairedComputer } from '../../shared/remote-client.ts';

const KEY = 'ht.remote.computers';
type ComputerChange = { computer: PairedComputer } | { desktopId: string; deviceId?: string };
let savedComputers: PairedComputer[] = [];
const pendingChanges: ComputerChange[] = [];
/** The computer this window shows (`#import=` / `#open=`); kept in sessionStorage, for this window only. */
const IMPORTED = 'ht.remote.imported';

/**
 * How a computer's page was opened: in a frame of the list of computers (`frame`), as a page of its own when that frame
 * could not run it (`page`, `#open=`), or in a window the desktop app opened for it (`window`, `#import=`).
 */
export type ComputerMode = 'frame' | 'page' | 'window';

export function validComputer(c: unknown): c is PairedComputer {
  const x = c as Partial<PairedComputer> | null;
  return (
    !!x &&
    typeof x === 'object' &&
    typeof x.desktopId === 'string' &&
    typeof x.deviceId === 'string' &&
    typeof x.deviceSecret === 'string' &&
    isRelayUrl(x.relayUrl) &&
    typeof x.desktopPub === 'string' &&
    typeof x.desktopName === 'string'
  );
}

/** A computer for a fragment (`#open=<this>`). */
export function encodeComputer(c: PairedComputer): string {
  const bytes = new TextEncoder().encode(JSON.stringify(c));
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

/**
 * Takes a computer out of `#import=<base64url JSON>` or `#open=…` (the fragment never reaches a server) and keeps it
 * for this window where it can; the caller uses what it returns either way.
 */
export function importComputer(hash: string, desktopId: string): { computer: PairedComputer; mode: ComputerMode } | null {
  const m = /^#(import|open)=([A-Za-z0-9_-]+)$/.exec(hash);
  if (!m) return null;
  let c: unknown;
  try {
    const b64 = m[2]!.replace(/-/g, '+').replace(/_/g, '/');
    const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4));
    c = JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (ch) => ch.charCodeAt(0))));
  } catch {
    return null;
  }
  if (!validComputer(c) || c.desktopId !== desktopId) return null;
  const mode: ComputerMode = m[1] === 'import' ? 'window' : 'page';
  try {
    sessionStorage.setItem(IMPORTED, JSON.stringify({ ...c, mode }));
  } catch {
    // storage blocked: it lasts as long as this page
  }
  return { computer: c, mode };
}

/**
 * Kept for this tab before the list opens the computer as a page (`page`): a frame and the page that replaces the list
 * on the same site share this origin's sessionStorage, so the keys need not go in the address. False when it is blocked.
 */
export function keepComputer(c: PairedComputer): boolean {
  try {
    sessionStorage.setItem(IMPORTED, JSON.stringify({ ...c, mode: 'page' }));
    return true;
  } catch {
    return false;
  }
}

/** The computer this window was opened for, if any. */
export function importedComputer(desktopId: string): { computer: PairedComputer; mode: ComputerMode } | null {
  try {
    const { mode, ...c } = JSON.parse(sessionStorage.getItem(IMPORTED) ?? 'null') as { mode?: unknown };
    return validComputer(c) && c.desktopId === desktopId ? { computer: c, mode: mode === 'page' ? 'page' : 'window' } : null;
  } catch {
    return null;
  }
}

/** Refresh the saved list even while this page has unsaved changes, so changes in another page are preserved. */
function readSavedComputers(): boolean {
  try {
    const raw = JSON.parse(localStorage.getItem(KEY) ?? '[]') as unknown;
    savedComputers = Array.isArray(raw) ? raw.filter(
      (c): c is PairedComputer =>
        !!c && typeof c === 'object' && typeof c.desktopId === 'string' && typeof c.deviceId === 'string' && typeof c.deviceSecret === 'string' && typeof c.relayUrl === 'string',
    ) : [];
    return true;
  } catch {
    // Storage can become unavailable after the list has already been opened.
    return false;
  }
}

function applyComputerChanges(): PairedComputer[] {
  const computers = new Map(savedComputers.map((computer) => [computer.desktopId, computer]));
  for (const change of pendingChanges) {
    if ('computer' in change) {
      computers.delete(change.computer.desktopId);
      computers.set(change.computer.desktopId, change.computer);
    } else if (change.deviceId === undefined || computers.get(change.desktopId)?.deviceId === change.deviceId) {
      computers.delete(change.desktopId);
    }
  }
  return [...computers.values()];
}

export function loadComputers(): PairedComputer[] {
  readSavedComputers();
  return applyComputerChanges();
}

export function computerStorageUnavailable(): boolean {
  return pendingChanges.length > 0;
}

function save(change: ComputerChange): PairedComputer[] {
  pendingChanges.push(change);
  const canRead = readSavedComputers();
  const list = applyComputerChanges();
  // Never overwrite storage using an out-of-date snapshot if reads are still blocked.
  if (!canRead) return list;
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
    savedComputers = list;
    pendingChanges.length = 0;
  } catch {
    // Keep only this page's changes pending so the next write can merge with other pages.
  }
  return list;
}

/** Adds or replaces (pairing the same computer again gives a new device id). */
export function addComputer(c: PairedComputer): PairedComputer[] {
  return save({ computer: c });
}

/** Forgets a computer; with `deviceId`, only that pairing of it (not one made again since). */
export function forgetComputer(desktopId: string, deviceId?: string): PairedComputer[] {
  return save({ desktopId, deviceId });
}

export type Platform = 'ios' | 'android' | 'windows' | 'mac' | 'linux' | 'other';

export function platform(): Platform {
  const ua = navigator.userAgent;
  if (/iPhone|iPad|iPod/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'ios';
  if (/Android/.test(ua)) return 'android';
  if (/Windows/.test(ua)) return 'windows';
  if (/Macintosh/.test(ua)) return 'mac';
  if (/Linux/.test(ua)) return 'linux';
  return 'other';
}

export function standalone(): boolean {
  return matchMedia('(display-mode: standalone)').matches || (navigator as { standalone?: boolean }).standalone === true;
}

/** "iPhone · Safari", "Android · Chrome", … shown on the computer. */
export function deviceName(): string {
  const ua = navigator.userAgent;
  const p = platform();
  const device =
    p === 'ios'
      ? /iPad/.test(ua) || /Macintosh/.test(ua)
        ? 'iPad'
        : 'iPhone'
      : p === 'android'
        ? /Mobile/.test(ua)
          ? 'Android'
          : 'Android tablet'
        : p === 'windows'
          ? 'Windows'
          : p === 'mac'
            ? 'Mac'
            : p === 'linux'
              ? 'Linux'
              : 'Browser';
  const browser = standalone()
    ? 'App'
    : /EdgA?\//.test(ua)
      ? 'Edge'
      : /SamsungBrowser/.test(ua)
        ? 'Samsung Internet'
        : /CriOS|Chrome\//.test(ua)
          ? 'Chrome'
          : /FxiOS|Firefox\//.test(ua)
            ? 'Firefox'
            : /Safari\//.test(ua)
              ? 'Safari'
              : '';
  return browser ? `${device} · ${browser}` : device;
}

/** The relay a code is entered for: set at build time, else this page's own server. */
export function defaultRelay(): string {
  return relayOf(location.origin);
}

/** The relay of a remote site: the server that serves the site's pages (or the one the build names). */
export function relayOf(site: string): string {
  const env = import.meta.env.VITE_HT_RELAY as string | undefined;
  if (env) return env.replace(/\/+$/, '');
  return site.replace(/^http/, 'ws').replace(/\/+$/, '');
}

/** Whether a computer's record goes through this site's relay (the scheme and host, as a browser would compare them). */
export function onRelayOf(relayUrl: string, site: string): boolean {
  const norm = (u: string) => {
    try {
      const x = new URL(u);
      return `${x.protocol}//${x.host}`;
    } catch {
      return null;
    }
  };
  const a = norm(relayUrl);
  return a !== null && a === norm(relayOf(site));
}

const REOPEN = 'ht.remote.reopen';

/**
 * Set by the list just before it opens a computer as a page in this tab: only then does `?open=` hand that computer's
 * keys over again (a link to `?open=` alone does not), once and within a minute.
 */
export function markReopen(desktopId: string): void {
  try {
    sessionStorage.setItem(REOPEN, JSON.stringify({ id: desktopId, at: Date.now() }));
  } catch {
    // storage blocked: the page cannot fall back to the list either
  }
}

export function takeReopen(desktopId: string): boolean {
  try {
    const m = JSON.parse(sessionStorage.getItem(REOPEN) ?? 'null') as { id?: unknown; at?: unknown } | null;
    sessionStorage.removeItem(REOPEN);
    return !!m && m.id === desktopId && typeof m.at === 'number' && Date.now() - m.at < 60_000;
  } catch {
    return false;
  }
}
