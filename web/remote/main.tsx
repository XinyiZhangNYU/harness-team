import { StrictMode, useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { computerOrigin, parsePairLink, siteOrigin, type PairedComputer } from '../../shared/remote-client.ts';
import { forgetToken, fromB64u } from '../../shared/remote-crypto.ts';
import { App, BackButton, Cross } from './App.tsx';
import { leave, openComputer, type ComputerStatus } from './computer.ts';
import { lang, t } from './i18n.ts';
import { encodeComputer, forgetComputer, importComputer, importedComputer, loadComputers, takeReopen, validComputer, type ComputerMode } from './store.ts';
import './shell.css';

document.documentElement.lang = lang;
const params = new URLSearchParams(location.search);
const desktopId = params.get('c');
const shell = createRoot(document.getElementById('shell')!);
/** On a computer's own origin (`<label>.<site host>`): the label and the site's host. */
const labelled = /^([a-z2-7]{36})\.(.+)$/.exec(location.host);
const framed = window.parent !== window;
/** Opened by Harness Team in a browser, which hands over the keys in a message instead of in the address. */
const opened = !framed && !!window.opener;
// A pairing link opened in a page already open here changes only the fragment: start over with it.
addEventListener('hashchange', () => {
  if (!parsePairLink(location.hash)) return;
  if (location.search) location.replace(`/${location.hash}`);
  else location.reload();
});

/** The site this computer page belongs to, or null when this origin is not that computer's (nor an IP site). */
const site = desktopId ? siteOrigin(location.origin, desktopId) : null;
const ipSite = !labelled && site === location.origin;

if (desktopId && site && (labelled || ipSite) && (framed || opened || /^#(import|open)=/.test(location.hash) || importedComputer(desktopId))) {
  if (framed) {
    // In the list of computers' frame: it hands over this computer's keys (and nothing else) once this page is up.
    const start = (computer: PairedComputer) => shell.render(<ComputerOverlay name={computer.desktopName} start={(on) => openComputer(computer, on, 'frame', site)} />);
    const onMessage = (ev: MessageEvent) => {
      const m = ev.data as { t?: string; computer?: unknown } | null;
      if (ev.source !== parent || ev.origin !== site || m?.t !== 'ht-computer' || !validComputer(m.computer) || m.computer.desktopId !== desktopId) return;
      removeEventListener('message', onMessage);
      start(m.computer);
    };
    addEventListener('message', onMessage);
    parent.postMessage({ t: 'ht-ready' }, site);
  } else {
    // Opened as a page or window of its own: the keys came in the fragment and stay with this window.
    let given: ReturnType<typeof importComputer> = null;
    /** `retry`: the keys were to be here already; the list hands them over again, in the fragment. */
    const show = (retry = false) => {
      const imported = given ?? importedComputer(desktopId);
      if (!imported) location.replace(retry ? `${site}/?open=${encodeURIComponent(desktopId)}` : `${site}/`);
      else {
        const how: ComputerMode = imported.mode;
        shell.render(<ComputerOverlay name={imported.computer.desktopName} start={(on) => openComputer(imported.computer, on, how, site)} />);
      }
    };
    const hashed = !!location.hash;
    if (hashed) {
      given = importComputer(location.hash, desktopId);
      history.replaceState(null, '', `${location.pathname}${location.search}`);
    }
    if (opened && !given && !importedComputer(desktopId)) {
      const from = window.opener as Window;
      const onMessage = (ev: MessageEvent) => {
        const m = ev.data as { t?: string; hash?: unknown } | null;
        if (ev.source !== from || m?.t !== 'ht-import' || typeof m.hash !== 'string' || !m.hash.startsWith('#import=')) return;
        removeEventListener('message', onMessage);
        clearTimeout(timer);
        given = importComputer(m.hash, desktopId);
        show();
      };
      const timer = setTimeout(() => {
        removeEventListener('message', onMessage);
        show();
      }, 15_000);
      addEventListener('message', onMessage);
      // Nothing secret in it, and the opener's origin is not known here.
      from.postMessage({ t: 'ht-ready' }, '*');
    } else {
      // Has its keys already: the window that opened it need not hand them over.
      if (opened) (window.opener as Window).postMessage({ t: 'ht-ready' }, '*');
      show(!hashed && !opened);
    }
    // The computer's UI runs in this window next: it gets no handle on the window that opened it.
    window.opener = null;
  }
} else if (labelled) {
  // A computer's origin keeps no list and pairs nothing: that is the site's. Sent here for a computer whose keys this
  // page cannot read (the list kept them in storage this page does not share), the list hands them over again.
  location.replace(`${location.protocol}//${labelled[2]}/${desktopId && site ? `?open=${encodeURIComponent(desktopId)}` : ''}`);
} else {
  document.documentElement.classList.add('rs-page');
  const pair = parsePairLink(location.hash);
  // A computer's page that showed this device was removed (in the encrypted session), or that could not read its keys.
  const forget = /^#forget=([\w-]+)\.([\w-]+)\.([\w-]+)$/.exec(location.hash);
  const reopen = params.get('open');
  if (forget) {
    const [, id, device, proof] = forget as unknown as [string, string, string, string];
    const c = loadComputers().find((x) => x.desktopId === id && x.deviceId === device);
    if (c && forgetToken(fromB64u(c.deviceSecret), id, device) === proof) forgetComputer(id, device);
  }
  // The secret in the link is used once; it does not stay in the address or history.
  if (location.hash || reopen) history.replaceState(null, '', location.pathname);
  const again = reopen && takeReopen(reopen) ? loadComputers().find((c) => c.desktopId === reopen) : undefined;
  if (again) location.replace(`${computerOrigin(location.origin, again.desktopId)}/?c=${encodeURIComponent(again.desktopId)}#open=${encodeComputer(again)}`);
  if ('serviceWorker' in navigator) void navigator.serviceWorker.register('/sw.js', { scope: '/' }).catch(() => {});
  shell.render(
    <StrictMode>
      <App initialPair={pair} />
    </StrictMode>,
  );
}

/** Shown until the computer's UI is up, and again if the computer removes this device. */
function ComputerOverlay({ name, start }: { name: string; start: (on: (s: ComputerStatus) => void) => Promise<void> }) {
  const [status, setStatus] = useState<ComputerStatus>('connecting');
  useEffect(() => {
    void start(setStatus);
  }, [start]);
  useEffect(() => {
    document.documentElement.classList.toggle('rs-page', status !== 'ready');
  }, [status]);
  if (status === 'ready') return null;
  const failed = status === 'failed' || status === 'removed';
  const message =
    status === 'removed' ? t.removed : status === 'failed' ? ('serviceWorker' in navigator ? t.loadFailed : t.notSupported) : status === 'offline' ? t.computerOffline : t.connecting;
  return (
    <div className="rs-screen rs-overlay">
      <header className="rs-bar">
        <BackButton onClick={leave} />
        <h1>{name}</h1>
      </header>
      <main className="rs-main rs-center">
        <div className={`rs-state ${failed ? 'rs-err' : status === 'offline' ? 'rs-idle' : 'rs-busy'}`}>{failed ? <Cross /> : status === 'offline' ? <Offline /> : <span className="rs-spinner" />}</div>
        <p className="rs-message">{message}</p>
        {status === 'failed' && (
          <button className="rs-secondary" onClick={() => location.reload()}>
            {t.retry}
          </button>
        )}
      </main>
    </div>
  );
}

function Offline() {
  return (
    <svg viewBox="0 0 24 24" width="28" height="28">
      <rect x="3" y="4" width="18" height="12" rx="2" fill="none" stroke="currentColor" strokeWidth="1.8" />
      <path d="M8 20h8M12 16v4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
    </svg>
  );
}
