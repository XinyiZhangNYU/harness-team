import { useEffect, useRef, useState } from 'react';
import { computerDisplayNames, computerOrigin, PairError, pairDevice, parsePairLink, RemoteSession, type PairedComputer, type PairTarget, type SessionState } from '../../shared/remote-client.ts';
import { CODE_ALPHABET, normalizeCode } from '../../shared/remote-crypto.ts';
import { t } from './i18n.ts';
import { canScan, scan } from './scan.ts';
import { addComputer, computerStorageUnavailable, defaultRelay, deviceName, encodeComputer, forgetComputer, loadComputers, markReopen, platform, standalone } from './store.ts';

type Screen = { k: 'list' } | { k: 'add' } | { k: 'scan' } | { k: 'pair'; target: PairTarget };

interface InstallPrompt extends Event {
  prompt(): Promise<void>;
}

export function App({ initialPair }: { initialPair: PairTarget | null }) {
  const [computers, setComputers] = useState<PairedComputer[]>(loadComputers);
  const [screen, setScreen] = useState<Screen>(initialPair ? { k: 'pair', target: initialPair } : { k: 'list' });
  // The computer open in a frame over the list (`?c=` in the address), if any.
  const [open, setOpen] = useState<string | null>(() => (initialPair ? null : new URLSearchParams(location.search).get('c')));
  const pushed = useRef(false);
  useEffect(() => {
    const on = () => {
      pushed.current = false;
      setOpen(new URLSearchParams(location.search).get('c'));
      // A computer that removed this device while open is forgotten once its page is left.
      setComputers(loadComputers());
    };
    // Back from a computer opened as a page can restore this page as it was left (with that computer's frame).
    const shown = (e: PageTransitionEvent) => {
      if (e.persisted) on();
    };
    addEventListener('popstate', on);
    addEventListener('pageshow', shown);
    return () => {
      removeEventListener('popstate', on);
      removeEventListener('pageshow', shown);
    };
  }, []);

  /** Kept as soon as the computer has accepted it, even if this screen is left before it shows. */
  const paired = (c: PairedComputer) => {
    setComputers(addComputer(c));
    // Asks the browser not to clear the pairing under storage pressure (granted for installed apps).
    void navigator.storage?.persist?.().catch(() => false);
  };

  const toPair = (target: PairTarget) => setScreen({ k: 'pair', target });
  const openComputer = (id: string) => {
    history.pushState(null, '', `/?c=${encodeURIComponent(id)}`);
    pushed.current = true;
    setOpen(id);
  };
  const closeComputer = () => {
    if (pushed.current) history.back();
    else {
      history.replaceState(null, '', '/');
      setOpen(null);
      setComputers(loadComputers());
    }
  };
  const opened = open ? computers.find((c) => c.desktopId === open) : undefined;
  // `?c=` of a computer this list no longer has.
  useEffect(() => {
    if (open && !opened) {
      history.replaceState(null, '', '/');
      pushed.current = false;
      setOpen(null);
    }
  }, [open, opened]);
  if (opened && screen.k === 'list')
    return (
      <ComputerFrame
        key={opened.desktopId}
        computer={opened}
        onClose={closeComputer}
        // The frame keeps showing that it was removed until it is left.
        onRemoved={() => forgetComputer(opened.desktopId, opened.deviceId)}
      />
    );
  if (screen.k === 'add') return <AddScreen onBack={() => setScreen({ k: 'list' })} onScan={() => setScreen({ k: 'scan' })} onTarget={toPair} />;
  if (screen.k === 'scan') return <ScanScreen onBack={() => setScreen({ k: 'add' })} onTarget={toPair} />;
  // On an iPhone a pairing made in the browser stays there (a Home Screen app has storage of its own): a QR code opened
  // in the browser waits until the user chooses to pair in it.
  if (screen.k === 'pair')
    return (
      <PairScreen
        target={screen.target}
        hold={initialPair === screen.target && platform() === 'ios' && !standalone()}
        onPaired={paired}         onDone={() => setScreen({ k: 'list' })}
        onBack={() => setScreen(initialPair === screen.target ? { k: 'list' } : { k: 'add' })}
      />
    );
  return <ListScreen computers={computers} onOpen={openComputer} onAdd={() => setScreen({ k: 'add' })} onForget={(id) => setComputers(forgetComputer(id))} />;
}

/**
 * A computer's UI, on that computer's own origin: its scripts see only its own keys, handed over once
 * the frame says it is up. Where a frame cannot run the computer, it opens as a page of its own.
 */
function ComputerFrame({ computer, onClose, onRemoved }: { computer: PairedComputer; onClose: () => void; onRemoved: () => void }) {
  const frame = useRef<HTMLIFrameElement>(null);
  const origin = computerOrigin(location.origin, computer.desktopId);
  const src = `${origin}/?c=${encodeURIComponent(computer.desktopId)}`;
  useEffect(() => {
    const on = (ev: MessageEvent) => {
      const child = frame.current?.contentWindow;
      if (!child || ev.source !== child || ev.origin !== origin) return;
      const m = ev.data as { t?: string; deviceId?: unknown; kept?: unknown } | null;
      if (m?.t === 'ht-ready') child.postMessage({ t: 'ht-computer', computer }, origin);
      else if (m?.t === 'ht-leave') onClose();
      else if (m?.t === 'ht-removed' && m.deviceId === computer.deviceId) onRemoved();
      // The page takes this entry's place (back returns to the list, not to a frame that would open it again). The frame
      // kept the keys for this tab where it could; otherwise they go in the fragment, which the page removes.
      else if (m?.t === 'ht-standalone') {
        markReopen(computer.desktopId);
        location.replace(m.kept === true ? src : `${src}#open=${encodeComputer(computer)}`);
      }
    };
    addEventListener('message', on);
    return () => removeEventListener('message', on);
  }, [computer, origin, src, onClose, onRemoved]);
  // microphone: the computer's voice input records here (the browser still asks the user the first time).
  return <iframe ref={frame} className="rs-frame" src={src} title={computer.desktopName} allow="clipboard-read; clipboard-write; fullscreen; microphone" />;
}

function useInstallPrompt(): InstallPrompt | null {
  const [ev, setEv] = useState<InstallPrompt | null>(null);
  useEffect(() => {
    const on = (e: Event) => {
      e.preventDefault();
      setEv(e as InstallPrompt);
    };
    const installed = () => setEv(null);
    addEventListener('beforeinstallprompt', on);
    addEventListener('appinstalled', installed);
    return () => {
      removeEventListener('beforeinstallprompt', on);
      removeEventListener('appinstalled', installed);
    };
  }, []);
  return ev;
}

/** Live state of each paired computer. */
function useStates(computers: PairedComputer[]): Record<string, SessionState> {
  const [states, setStates] = useState<Record<string, SessionState>>({});
  useEffect(() => {
    const sessions = computers.map((c) => {
      const s = new RemoteSession(c);
      s.onState((st) => {
        // The computer removed this device (said inside the encrypted channel): drop it from storage, the row stays until the list is left.
        if (st === 'removed' && s.removedVerified) forgetComputer(c.desktopId, c.deviceId);
        setStates((prev) => ({ ...prev, [c.desktopId]: st }));
      });
      s.connect();
      return s;
    });
    const wake = () => {
      if (document.visibilityState === 'visible') sessions.forEach((s) => s.reconnectNow());
    };
    document.addEventListener('visibilitychange', wake);
    addEventListener('online', wake);
    return () => {
      document.removeEventListener('visibilitychange', wake);
      removeEventListener('online', wake);
      sessions.forEach((s) => s.close());
    };
  }, [computers]);
  return states;
}

function ListScreen({ computers, onOpen, onAdd, onForget }: { computers: PairedComputer[]; onOpen: (id: string) => void; onAdd: () => void; onForget: (id: string) => void }) {
  const states = useStates(computers);
  const names = computerDisplayNames(computers.map(({ desktopId, desktopName }) => ({ desktopId, name: desktopName })));
  const install = useInstallPrompt();
  const [menu, setMenu] = useState<PairedComputer | null>(null);
  const showIosLine = platform() === 'ios' && !standalone();

  return (
    <div className="rs-screen">
      <header className="rs-bar">
        <img className="rs-logo" src="/favicon.svg" alt="" />
        <h1>Harness Team</h1>
        {install && (
          <button
            className="rs-pill"
            onClick={() => {
              void install.prompt();
            }}
          >
            {t.install}
          </button>
        )}
      </header>
      <main className="rs-main">
        {computers.length > 0 && <h2 className="rs-section">{t.computers}</h2>}
        <ul className="rs-list">
          {computers.map((c) => {
            const st = states[c.desktopId] ?? 'connecting';
            return (
              <li key={c.desktopId} className="rs-row">
                <a className="rs-row-main" href={`/?c=${encodeURIComponent(c.desktopId)}`} aria-disabled={st === 'removed'} onClick={(e) => {
                    e.preventDefault();
                    if (st !== 'removed') onOpen(c.desktopId);
                  }}
                >
                  <span className="rs-pc" aria-hidden="true">
                    <svg viewBox="0 0 24 24" width="22" height="22">
                      <rect x="3" y="4" width="18" height="12" rx="2" fill="none" stroke="currentColor" strokeWidth="1.8" />
                      <path d="M8 20h8M12 16v4" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" />
                    </svg>
                  </span>
                  <span className="rs-row-text">
                    <span className="rs-name">{names.get(c.desktopId)}</span>
                    <span className={`rs-status rs-${st}`}>
                      <i />
                      {st === 'online' ? t.online : st === 'offline' ? t.offline : st === 'removed' ? t.removed : t.connecting}
                    </span>
                  </span>
                </a>
                <button className="rs-more" aria-label="…" onClick={() => setMenu(c)}>
                  <svg viewBox="0 0 24 24" width="20" height="20">
                    <circle cx="5" cy="12" r="1.8" fill="currentColor" />
                    <circle cx="12" cy="12" r="1.8" fill="currentColor" />
                    <circle cx="19" cy="12" r="1.8" fill="currentColor" />
                  </svg>
                </button>
              </li>
            );
          })}
        </ul>
        <button className="rs-primary rs-add" onClick={onAdd}>
          {t.addComputer}
        </button>
        {computerStorageUnavailable() && <p className="rs-ios" role="status">{t.computerStorageUnavailable}</p>}
        {showIosLine && <p className="rs-ios">{t.iosAdd}</p>}
      </main>
      {menu && (
        <div className="rs-sheet-back" onClick={() => setMenu(null)}>
          <div className="rs-sheet" onClick={(e) => e.stopPropagation()}>
            <div className="rs-sheet-title">{t.forgetTitle}</div>
            <div className="rs-sheet-sub">{names.get(menu.desktopId)}</div>
            <button
              className="rs-danger"
              onClick={() => {
                onForget(menu.desktopId);
                setMenu(null);
              }}
            >
              {t.forget}
            </button>
            <button className="rs-secondary" onClick={() => setMenu(null)}>
              {t.cancel}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

const ALLOWED = new Set(CODE_ALPHABET);

/** Keeps only code symbols and shows them as XXXX-XXXX. */
function formatInput(v: string): string {
  const s = [...v.toUpperCase()].filter((ch) => ALLOWED.has(ch)).join('').slice(0, 8);
  return s.length > 4 ? `${s.slice(0, 4)}-${s.slice(4)}` : s;
}

function AddScreen({ onBack, onScan, onTarget }: { onBack: () => void; onScan: () => void; onTarget: (t: PairTarget) => void }) {
  const [code, setCode] = useState('');
  const input = useRef<HTMLInputElement>(null);
  const valid = normalizeCode(code) !== null;
  const scannable = canScan();
  // Without a camera the code is the only way: straight to typing.
  useEffect(() => {
    if (!scannable) input.current?.focus();
  }, [scannable]);
  const submit = () => {
    const c = normalizeCode(code);
    if (c) onTarget({ via: 'code', relayUrl: defaultRelay(), code: c });
  };
  return (
    <div className="rs-screen">
      <header className="rs-bar">
        <BackButton onClick={onBack} />
        <h1>{t.addComputer}</h1>
      </header>
      <main className="rs-main">
        {scannable && (
          <button className="rs-primary rs-scan-btn" onClick={onScan}>
            <svg viewBox="0 0 24 24" width="20" height="20" aria-hidden="true">
              <path d="M4 8V5a1 1 0 0 1 1-1h3M16 4h3a1 1 0 0 1 1 1v3M20 16v3a1 1 0 0 1-1 1h-3M8 20H5a1 1 0 0 1-1-1v-3M7 12h10" fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" />
            </svg>
            {t.scan}
          </button>
        )}
        <form
          className="rs-code-form"
          onSubmit={(e) => {
            e.preventDefault();
            submit();
          }}
        >
          <label className="rs-label" htmlFor="rs-code">
            {t.code}
          </label>
          <input
            id="rs-code"
            ref={input}
            className="rs-code"
            value={code}
            onChange={(e) => setCode(formatInput(e.target.value))}
            inputMode="text"
            autoCapitalize="characters"
            autoComplete="off"
            autoCorrect="off"
            spellCheck={false}
            enterKeyHint="go"
            placeholder="XXXX-XXXX"
            maxLength={9}
          />
          <button className="rs-primary" type="submit" disabled={!valid}>
            {t.connect}
          </button>
        </form>
      </main>
    </div>
  );
}

/** Pairs from a QR code read with the camera: the same link the computer shows. */
function ScanScreen({ onBack, onTarget }: { onBack: () => void; onTarget: (t: PairTarget) => void }) {
  const video = useRef<HTMLVideoElement>(null);
  const [failed, setFailed] = useState(false);
  const done = useRef(onTarget);
  done.current = onTarget;
  useEffect(() => {
    const ac = new AbortController();
    scan(
      video.current!,
      (text) => {
        let target: PairTarget | null = null;
        try {
          target = parsePairLink(new URL(text).hash);
        } catch {
          // not a link
        }
        if (!target) return false;
        const found = target;
        // After the camera has stopped, so the next screen does not hold it.
        setTimeout(() => done.current(found));
        return true;
      },
      ac.signal,
    ).catch(() => !ac.signal.aborted && setFailed(true));
    return () => ac.abort();
  }, []);
  return (
    <div className="rs-screen rs-scan">
      <header className="rs-bar">
        <BackButton onClick={onBack} />
        <h1>{t.scan}</h1>
      </header>
      {failed ? (
        <main className="rs-main rs-center">
          <div className="rs-state rs-err">
            <Cross />
          </div>
          <p className="rs-message">{t.cameraFailed}</p>
        </main>
      ) : (
        <main className="rs-scan-view">
          <video ref={video} playsInline muted />
          <div className="rs-scan-frame" aria-hidden="true" />
        </main>
      )}
    </div>
  );
}

function PairScreen({
  target,
  hold,
  onPaired,
  onDone,
  onBack,
}: {
  target: PairTarget;
  hold: boolean;
  onPaired: (c: PairedComputer) => void;
  onDone: () => void;
  onBack: () => void;
}) {
  const [phase, setPhase] = useState<'pairing' | 'confirming' | 'done' | PairError['reason']>('pairing');
  const [attempt, setAttempt] = useState(0);
  const [held, setHeld] = useState(hold);
  useEffect(() => {
    if (held) return;
    let live = true;
    // Leaving this screen gives the pairing up (the computer stops asking).
    const ac = new AbortController();
    setPhase('pairing');
    pairDevice(target, { name: deviceName(), platform: platform() }, () => live && setPhase('confirming'), ac.signal, loadComputers()).then(
      (c) => {
        onPaired(c);
        if (!live) return;
        setPhase('done');
        setTimeout(() => live && onDone(), 700);
      },
      (e: unknown) => live && setPhase(e instanceof PairError ? e.reason : 'failed'),
    );
    return () => {
      live = false;
      ac.abort();
    };
  }, [target, attempt, held]);

  if (held)
    return (
      <div className="rs-screen">
        <header className="rs-bar">
          <BackButton onClick={onBack} />
          <h1>{t.addComputer}</h1>
        </header>
        <main className="rs-main rs-center">
          <p className="rs-message">{t.iosAdd}</p>
          <button className="rs-secondary" onClick={() => setHeld(false)}>
            {t.pairHere}
          </button>
        </main>
      </div>
    );

  const busy = phase === 'pairing' || phase === 'confirming';
  const message =
    phase === 'pairing'
      ? t.pairing
      : phase === 'confirming'
        ? t.waitingApproval
        : phase === 'done'
          ? t.paired
          : phase === 'wrong-code'
            ? t.wrongCode
            : phase === 'denied'
              ? t.denied
              : phase === 'unreachable'
                ? t.unreachable
                : t.failed;
  return (
    <div className="rs-screen">
      <header className="rs-bar">
        <BackButton onClick={onBack} />
        <h1>{t.addComputer}</h1>
      </header>
      <main className="rs-main rs-center">
        <div className={`rs-state ${busy ? 'rs-busy' : phase === 'done' ? 'rs-ok' : 'rs-err'}`}>
          {busy ? <span className="rs-spinner" /> : phase === 'done' ? <Check /> : <Cross />}
        </div>
        <p className="rs-message">{message}</p>
        {!busy && phase !== 'done' && phase !== 'wrong-code' && (
          <button className="rs-secondary" onClick={() => setAttempt((n) => n + 1)}>
            {t.retry}
          </button>
        )}
      </main>
    </div>
  );
}

export function BackButton({ onClick }: { onClick: () => void }) {
  return (
    <button className="rs-back" onClick={onClick} aria-label={t.back}>
      <svg viewBox="0 0 24 24" width="22" height="22">
        <path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </button>
  );
}

export function Check() {
  return (
    <svg viewBox="0 0 24 24" width="30" height="30">
      <path d="M5 12.5l4.5 4.5L19 7.5" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" />
    </svg>
  );
}

export function Cross() {
  return (
    <svg viewBox="0 0 24 24" width="28" height="28">
      <path d="M7 7l10 10M17 7L7 17" fill="none" stroke="currentColor" strokeWidth="2.2" strokeLinecap="round" />
    </svg>
  );
}
