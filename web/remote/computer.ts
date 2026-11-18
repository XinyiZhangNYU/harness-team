/**
 * Computer mode (`<label>.<site>/?c=<desktopId>`): the computer's own UI runs in this page, on an origin of its own
 * that holds only this computer's keys. Its scripts and API requests reach the computer through the service worker
 * (sw.js) and the encrypted session; its live events through `__htRemote`.
 */
import { RemoteSession, type PairedComputer, type SessionState } from '../../shared/remote-client.ts';
import { forgetToken, fromB64u } from '../../shared/remote-crypto.ts';
import { keepComputer, onRelayOf, type ComputerMode } from './store.ts';

/** Matches web/src/remote-host.ts. */
interface RemoteHost {
  subscribe(onEvent: (e: unknown) => void, onOnline: (online: boolean) => void): () => void;
  desktopName: string;
  leave(): void;
  ownWindow?: boolean;
}

let mode: ComputerMode = 'page';
let site = '';
/** `<desktopId>.<deviceId>.<proof>` once the computer itself said it removed this device: the list forgets it on the way back. */
let removed: string | null = null;

/** Tells the list of computers this page is framed by (only the site, the frame's CSP says). */
export function toSite(msg: { t: string; [k: string]: unknown }): void {
  if (mode === 'frame') parent.postMessage(msg, site);
}

/** Back to the list of computers; a window the desktop app opened for one computer closes instead. */
export function leave(): void {
  if (mode === 'window') window.close();
  else if (mode === 'frame') toSite({ t: 'ht-leave' });
  // The list's own entry is the one before this page (the page replaced the list's `?c=` entry).
  else location.replace(removed ? `${site}/#forget=${removed}` : `${site}/`);
}

async function controlled(): Promise<void> {
  await navigator.serviceWorker.register('/sw.js', { scope: '/' });
  if (navigator.serviceWorker.controller) return;
  await new Promise<void>((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('service worker')), 10_000);
    navigator.serviceWorker.addEventListener(
      'controllerchange',
      () => {
        clearTimeout(t);
        resolve();
      },
      { once: true },
    );
  });
}

interface SwRequest {
  t: 'ht-req';
  method: string;
  path: string;
  ct: string | null;
  fname: string | null;
  body: ArrayBuffer | null;
}

const ASSET = /^\/assets\/[A-Za-z0-9._-]+$/;

/** The script and style tags of the computer's index.html. */
function assetTags(html: string): { scripts: string[]; styles: string[]; preloads: string[] } {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  const pick = (sel: string, attr: string) =>
    [...doc.querySelectorAll(sel)].map((el) => el.getAttribute(attr) ?? '').filter((p) => ASSET.test(p));
  return {
    scripts: pick('script[type="module"][src]', 'src'),
    styles: pick('link[rel="stylesheet"][href]', 'href'),
    preloads: pick('link[rel="modulepreload"][href]', 'href'),
  };
}

export type ComputerStatus = SessionState | 'loading' | 'ready' | 'failed';

/**
 * Connects and, once the computer answers, loads its UI into the page. `onStatus` follows the connection until the UI
 * is up (it then shows its own connection state), and afterwards only for 'removed'.
 */
export async function openComputer(c: PairedComputer, onStatus: (s: ComputerStatus) => void, opened: ComputerMode, siteOrigin: string): Promise<void> {
  mode = opened;
  site = siteOrigin;
  // A computer reached through another relay could be anyone's: only this site's relay checks a computer's id (its
  // Ed25519 key) before it passes the session on, so a record claiming this computer's id cannot load another's UI here.
  if (!onRelayOf(c.relayUrl, site)) {
    onStatus('failed');
    return;
  }
  let worker = 'serviceWorker' in navigator;
  if (worker) {
    try {
      await controlled();
    } catch {
      worker = false;
    }
  }
  if (!worker) {
    // Some browsers do not run a service worker in a frame: the list opens this computer as a page instead.
    if (mode === 'frame') toSite({ t: 'ht-standalone', kept: keepComputer(c) });
    else onStatus('failed');
    return;
  }
  const session = new RemoteSession(c);
  let loaded = false;
  session.onState((s) => {
    if (s === 'removed') {
      // Only the computer itself (in the encrypted session) makes the list forget it.
      if (session.removedVerified) {
        toSite({ t: 'ht-removed', deviceId: c.deviceId });
        removed = `${c.desktopId}.${c.deviceId}.${forgetToken(fromB64u(c.deviceSecret), c.desktopId, c.deviceId)}`;
      }
      onStatus('removed');
    } else if (!loaded) onStatus(s === 'online' ? 'loading' : s);
  });

  navigator.serviceWorker.addEventListener('message', (ev: MessageEvent) => {
    const m = ev.data as SwRequest | null;
    const port = ev.ports[0];
    if (!m || m.t !== 'ht-req' || !port) return;
    session
      .request(m.method, m.path, { ct: m.ct, fname: m.fname, body: m.body ? new Uint8Array(m.body) : null })
      .then(
        (r) => {
          const body = r.body.slice().buffer;
          port.postMessage({ status: r.status, ct: r.ct, cd: r.cd, body }, [body]);
        },
        () => port.postMessage({ status: 503, ct: null, cd: null, body: null }),
      );
  });
  navigator.serviceWorker.startMessages();

  const wake = () => {
    if (document.visibilityState === 'visible') session.reconnectNow();
  };
  document.addEventListener('visibilitychange', wake);
  addEventListener('online', wake);
  addEventListener('pagehide', () => session.close());

  const host: RemoteHost = {
    desktopName: c.desktopName,
    subscribe(onEvent, onOnline) {
      const offEvent = session.onEvent(onEvent);
      const offState = session.onState((s) => onOnline(s === 'online'));
      return () => {
        offEvent();
        offState();
      };
    },
    leave,
    ownWindow: mode === 'window',
  };
  (globalThis as { __htRemote?: RemoteHost }).__htRemote = host;

  session.connect();
  onStatus('connecting');

  // The UI comes from the computer (its version matches its server).
  let html: string;
  for (;;) {
    try {
      const r = await session.request('GET', '/index.html', {}, 2_000_000_000);
      if (r.status !== 200) throw new Error(String(r.status));
      html = new TextDecoder().decode(r.body);
      break;
    } catch (e) {
      if (session.state === 'removed') return;
      if ((e as Error).message !== 'disconnected') {
        onStatus('failed');
        return;
      }
    }
  }
  const tags = assetTags(html);
  if (!tags.scripts.length) {
    onStatus('failed');
    return;
  }
  for (const href of tags.styles) {
    const l = document.createElement('link');
    l.rel = 'stylesheet';
    l.href = href;
    document.head.append(l);
  }
  for (const href of tags.preloads) {
    const l = document.createElement('link');
    l.rel = 'modulepreload';
    l.href = href;
    document.head.append(l);
  }
  const root = document.createElement('div');
  root.id = 'root';
  document.body.append(root);
  document.title = c.desktopName;
  for (const src of tags.scripts) {
    const s = document.createElement('script');
    s.type = 'module';
    s.src = src;
    document.head.append(s);
  }
  loaded = true;
  onStatus('ready');
}
