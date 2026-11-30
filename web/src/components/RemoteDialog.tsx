import { useEffect, useMemo, useRef, useState } from 'react';
import { renderSVG } from 'uqr';
import type { RemoteComputer, RemoteDevice, RemotePairing, RemoteState } from '../../../shared/protocol.ts';
import { computerDisplayNames } from '../../../shared/remote-client.ts';
import { api } from '../api.ts';
import { formatTime } from '../format.ts';
import { usePrefs } from '../i18n.tsx';
import { remoteHost } from '../remote-host.ts';
import { Dialog, errorText } from './Dialog.tsx';
import { Icon } from './Icon.tsx';

function formatCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function useNow(on: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!on) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [on]);
  return now;
}

/**
 * Sidebar → Remote: pair phones and other devices, see which are connected, rename or remove them; and the other
 * computers this one connects to, each opened in a window of its own.
 */
/**
 * In a browser, the computer's keys (`#import=…`) would stay in its history: the page opens without them and gets them
 * from this window once it says it is up. `w`: the window opened on the click (blank until now).
 */
function openWithKeys(url: string, w: Window): Promise<void> {
  const u = new URL(url);
  const hash = u.hash;
  u.hash = '';
  w.location.href = u.href;
  return new Promise((resolve, reject) => {
    const end = (ok: boolean) => {
      removeEventListener('message', on);
      clearTimeout(timer);
      clearInterval(watch);
      if (ok) resolve();
      else reject(new Error('not opened'));
    };
    const on = (ev: MessageEvent) => {
      if (ev.source !== w || ev.origin !== u.origin || (ev.data as { t?: string } | null)?.t !== 'ht-ready') return;
      w.postMessage({ t: 'ht-import', hash }, u.origin);
      end(true);
    };
    addEventListener('message', on);
    // The page waits 15 s for the keys; a window closed (or cut off from this one) before then gets none.
    const timer = setTimeout(() => end(false), 15_000);
    const watch = setInterval(() => w.closed && end(false), 500);
  });
}

export function RemoteDialog(props: { remote: RemoteState | null; onState: (r: RemoteState) => void; onClose: () => void }) {
  const { t, lang } = usePrefs();
  const locale = lang === 'zh' ? 'zh-CN' : 'en-US';
  const remote = props.remote;
  const [pairing, setPairing] = useState<RemotePairing | null>(null);
  const [tab, setTab] = useState<'phone' | 'code'>('phone');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [renaming, setRenaming] = useState<RemoteDevice | null>(null);
  const [removing, setRemoving] = useState<RemoteDevice | null>(null);
  const [view, setView] = useState<'devices' | 'computers'>('devices');
  // Another computer's own UI is not offered there again.
  const canJoin = !remoteHost();
  const onState = useRef(props.onState);
  onState.current = props.onState;

  useEffect(() => {
    api.remote().then((r) => onState.current(r), (e) => setError(errorText(e)));
    // A pairing outlives the dialog (until it expires): opened again, it shows the same code.
    api.currentPairing().then(
      (r) => r.pairing && setPairing((p) => p ?? r.pairing),
      () => undefined,
    );
  }, []);

  const open = pairing !== null && remote?.pairing != null;
  const request = open ? remote!.pairing!.request : null;
  const now = useNow(open);
  const left = pairing ? Math.max(0, Date.parse(pairing.expiresAt) - now) : 0;
  const expired = pairing !== null && (!open || left === 0) && !request;

  // Pairing ended on the computer's side (allowed, denied, timed out): back to the list.
  const lastDevices = useRef(remote?.devices.length ?? 0);
  useEffect(() => {
    const n = remote?.devices.length ?? 0;
    if (pairing && remote && !remote.pairing && n > lastDevices.current) setPairing(null);
    lastDevices.current = n;
  }, [remote, pairing]);

  const qr = useMemo(() => (pairing ? renderSVG(pairing.url, { ecc: 'M', border: 2, pixelSize: 6 }) : ''), [pairing]);

  const run = async (fn: () => Promise<RemoteState | void>) => {
    setBusy(true);
    setError(null);
    try {
      const r = await fn();
      if (r) props.onState(r);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const startPairing = () =>
    run(async () => {
      const p = await api.startPairing();
      setPairing(p);
      return api.remote();
    });

  const stopPairing = () =>
    run(async () => {
      const r = await api.cancelPairing();
      setPairing(null);
      return r;
    });

  const decide = (allow: boolean, requestId: string) =>
    run(async () => {
      const r = await api.decidePairing(allow, requestId);
      setPairing(null);
      return r;
    });

  const mmss = `${Math.floor(left / 60000)}:${String(Math.floor((left % 60000) / 1000)).padStart(2, '0')}`;

  return (
    <Dialog title={t('remote.title')} className="remote-dialog" onClose={props.onClose}>
      {remote && !remote.available ? (
        <div className="remote-status">{t('remote.unavailable')}</div>
      ) : (
        <>
          {canJoin && (
            <div className="segmented tabs remote-views" role="tablist">
              <button type="button" role="tab" aria-selected={view === 'devices'} className={view === 'devices' ? 'on' : ''} onClick={() => setView('devices')}>
                {t('remote.viewDevices')}
              </button>
              <button type="button" role="tab" aria-selected={view === 'computers'} className={view === 'computers' ? 'on' : ''} onClick={() => setView('computers')}>
                {t('remote.viewComputers')}
              </button>
            </div>
          )}
          {remote?.relay === 'offline' && <div className="remote-status warn">{t('remote.relayOffline')}</div>}
          {view === 'computers' && remote ? (
            <Computers remote={remote} onState={props.onState} />
          ) : (
            <>
          {error && <div className="remote-status err">{error}</div>}
          <section className="remote-devices">
          <div className="remote-section-head">
            <h3>{t('remote.devices')}</h3>
            {!pairing && !request && (
              <button type="button" className="primary remote-add" disabled={busy || !remote} onClick={() => void startPairing()}>
                <Icon name="plus" size={14} />
                {t('remote.add')}
              </button>
            )}
          </div>
          {request ? (
            <div className="remote-request">
              <Icon name={request.platform === 'ios' || request.platform === 'android' ? 'phone' : 'monitor'} size={28} />
              <div className="remote-request-name">{t('remote.request', { name: request.name })}</div>
              <div className="remote-request-actions">
                <button type="button" disabled={busy} onClick={() => void decide(false, request.id)}>
                  {t('remote.deny')}
                </button>
                <button type="button" className="primary" disabled={busy} onClick={() => void decide(true, request.id)}>
                  {t('remote.allow')}
                </button>
              </div>
            </div>
          ) : pairing ? (
            <div className="remote-pairing">
              <div className="segmented tabs" role="tablist">
                <button type="button" role="tab" aria-selected={tab === 'phone'} className={tab === 'phone' ? 'on' : ''} onClick={() => setTab('phone')}>
                  <Icon name="phone" size={14} />
                  {t('remote.tabPhone')}
                </button>
                <button type="button" role="tab" aria-selected={tab === 'code'} className={tab === 'code' ? 'on' : ''} onClick={() => setTab('code')}>
                  <Icon name="monitor" size={14} />
                  {t('remote.tabCode')}
                </button>
              </div>
              <div className={`remote-secret${expired ? ' is-expired' : ''}`}>
                {tab === 'phone' ? (
                  <div className="remote-qr" role="img" aria-label="QR" dangerouslySetInnerHTML={{ __html: qr }} />
                ) : (
                  <div className="remote-code">{formatCode(pairing.code)}</div>
                )}
              </div>
              {expired ? (
                <div className="remote-expiry">
                  {t('remote.expired')}
                  <button type="button" className="link" disabled={busy} onClick={() => void startPairing()}>
                    {t('remote.newCode')}
                  </button>
                </div>
              ) : (
                <div className="remote-expiry">
                  {t('remote.expires', { time: mmss })}
                  <button type="button" className="icon-btn" disabled={busy} aria-label={t('remote.newCode')} title={t('remote.newCode')} onClick={() => void startPairing()}>
                    <Icon name="refresh" size={14} />
                  </button>
                  <button type="button" className="icon-btn" disabled={busy} aria-label={t('remote.stopPairing')} title={t('remote.stopPairing')} onClick={() => void stopPairing()}>
                    <Icon name="x" size={14} />
                  </button>
                </div>
              )}
            </div>
          ) : null}
          {remote && remote.devices.length > 0 && (
              <ul>
                {remote.devices.map((d) => (
                  <li key={d.id}>
                    <Icon name={d.platform === 'ios' || d.platform === 'android' ? 'phone' : 'monitor'} />
                    <div className="remote-device-text">
                      <div className="remote-device-name">{d.name}</div>
                      <div className={`remote-device-state${d.online ? ' online' : ''}`}>
                        <i />
                        {d.online ? t('remote.online') : d.lastSeenAt ? t('remote.lastSeen', { time: formatTime(d.lastSeenAt, locale) }) : t('remote.neverSeen')}
                      </div>
                    </div>
                    <button type="button" className="icon-btn" aria-label={t('remote.rename')} title={t('remote.rename')} onClick={() => setRenaming(d)}>
                      <Icon name="edit" />
                    </button>
                    <button type="button" className="remote-row-action" onClick={() => setRemoving(d)}>
                      {t('remote.revoke')}
                    </button>
                  </li>
                ))}
              </ul>
          )}
          </section>
            </>
          )}
        </>
      )}
      {renaming && (
        <RenameDevice
          device={renaming}
          onClose={() => setRenaming(null)}
          onSave={async (name) => {
            props.onState(await api.renameDevice(renaming.id, name));
            setRenaming(null);
          }}
        />
      )}
      {removing && (
        <Dialog
          title={t('remote.revokeTitle', { name: removing.name })}
          alert
          busy={busy}
          onClose={() => setRemoving(null)}
          actions={
            <>
              <button type="button" disabled={busy} onClick={() => setRemoving(null)}>
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="danger"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const r = await api.removeDevice(removing.id);
                    setRemoving(null);
                    return r;
                  })
                }
              >
                {t('remote.revoke')}
              </button>
            </>
          }
        />
      )}
    </Dialog>
  );
}

function computerState(c: RemoteComputer): 'online' | 'connecting' | 'offline' {
  return c.state === 'online' ? 'online' : c.state === 'offline' || c.state === 'removed' ? 'offline' : 'connecting';
}

/** The other computers this one connects to: add one by its code, open one in a new window, remove one. */
function Computers(props: { remote: RemoteState; onState: (r: RemoteState) => void }) {
  const { t, lang } = usePrefs();
  const { remote } = props;
  const names = computerDisplayNames(remote.computers);
  const [adding, setAdding] = useState(false);
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [started, setStarted] = useState(false);
  const [removing, setRemoving] = useState<RemoteComputer | null>(null);
  const onState = useRef(props.onState);
  onState.current = props.onState;

  // Their online state is known only while this list asks for it.
  useEffect(() => {
    const watch = () => void api.watchComputers().then((r) => onState.current(r), () => undefined);
    watch();
    const timer = setInterval(watch, 30_000);
    return () => clearInterval(timer);
  }, []);

  // Joined: back to the list.
  const count = useRef(remote.computers.length);
  useEffect(() => {
    if (remote.computers.length > count.current && !remote.joining) {
      setAdding(false);
      setCode('');
      setStarted(false);
    }
    count.current = remote.computers.length;
  }, [remote.computers.length, remote.joining]);

  const run = async (fn: () => Promise<RemoteState | void>) => {
    setBusy(true);
    setError(null);
    try {
      const r = await fn();
      if (r) props.onState(r);
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(false);
    }
  };

  const join = () => {
    if (!code.trim()) return;
    setStarted(true);
    void run(() => api.joinComputer(code.trim()));
  };

  const open = (c: RemoteComputer) => {
    // A browser opens a window only on the click itself, not after waiting for the server: it opens now, blank.
    const w = window.harnessDesktop ? null : window.open('about:blank', '_blank');
    if (!window.harnessDesktop && !w) {
      setError(t('remote.openFailed'));
      return;
    }
    return run(async () => {
      try {
        const url = await api.openComputer(c.desktopId);
        // The desktop app opens it in a window of its own, which keeps no history.
        if (window.harnessDesktop) window.open(url, '_blank', 'noopener');
        else if (w)
          openWithKeys(url, w).catch(() => {
            w.close();
            setError(t('remote.openFailed'));
          });
      } catch (e) {
        w?.close();
        throw e;
      }
    });
  };

  const joinError = started && !remote.joining && remote.joinError ? remote.joinError[lang] : null;

  return (
    <>
      {(error || joinError) && <div className="remote-status err">{error ?? joinError}</div>}
      <section className="remote-devices">
      <div className="remote-section-head">
        <h3>{t('remote.computers')}</h3>
        {!remote.joining && !adding && (
          <button type="button" className="primary remote-add" disabled={busy} onClick={() => setAdding(true)}>
            <Icon name="plus" size={14} />
            {t('remote.add')}
          </button>
        )}
      </div>
      <p className="remote-note">{t('remote.computersNote')}</p>
      {remote.joining ? (
        <div className="remote-joining">
          <span className="spinner" />
          <span>{remote.joining === 'confirming' ? t('remote.joinConfirming') : t('remote.joinConnecting')}</span>
          <button type="button" disabled={busy} onClick={() => void run(() => api.cancelJoin())}>
            {t('common.cancel')}
          </button>
        </div>
      ) : adding ? (
        <div className="remote-join">
          <input
            autoFocus
            aria-label={t('remote.tabCode')}
            value={code}
            maxLength={32}
            autoComplete="off"
            spellCheck={false}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
            onKeyDown={(e) => {
              if (e.key === 'Enter') join();
              if (e.key === 'Escape') {
                e.stopPropagation();
                setAdding(false);
              }
            }}
          />
          <button type="button" disabled={busy} onClick={() => setAdding(false)}>
            {t('common.cancel')}
          </button>
          <button type="button" className="primary" disabled={busy || !code.trim()} onClick={join}>
            {t('remote.connect')}
          </button>
        </div>
      ) : null}
      {remote.computers.length > 0 && (
          <ul>
            {remote.computers.map((c) => {
              const s = computerState(c);
              return (
                <li key={c.desktopId}>
                  <button type="button" className="remote-computer-open" disabled={busy} title={t('remote.open')} onClick={() => void open(c)}>
                    <Icon name="monitor" />
                    <div className="remote-device-text">
                      <div className="remote-device-name">{names.get(c.desktopId)}</div>
                      <div className={`remote-device-state${s === 'online' ? ' online' : ''}`}>
                        <i />
                        {s === 'online' ? t('remote.online') : s === 'offline' ? t('remote.neverSeen') : t('remote.connecting')}
                      </div>
                    </div>
                  </button>
                  <button type="button" className="remote-row-action" onClick={() => setRemoving(c)}>
                    {t('remote.remove')}
                  </button>
                </li>
              );
            })}
          </ul>
      )}
      </section>
      {removing && (
        <Dialog
          title={t('remote.removeTitle', { name: names.get(removing.desktopId) ?? removing.name })}
          alert
          busy={busy}
          onClose={() => setRemoving(null)}
          actions={
            <>
              <button type="button" disabled={busy} onClick={() => setRemoving(null)}>
                {t('common.cancel')}
              </button>
              <button
                type="button"
                className="danger"
                disabled={busy}
                onClick={() =>
                  void run(async () => {
                    const r = await api.forgetComputer(removing.desktopId);
                    setRemoving(null);
                    return r;
                  })
                }
              >
                {t('remote.remove')}
              </button>
            </>
          }
        />
      )}
    </>
  );
}

function RenameDevice(props: { device: RemoteDevice; onClose: () => void; onSave: (name: string) => Promise<void> }) {
  const { t } = usePrefs();
  const [name, setName] = useState(props.device.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const trimmed = name.trim();
  const save = async () => {
    if (!trimmed) return;
    setBusy(true);
    setError(null);
    try {
      await props.onSave(trimmed);
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  };
  return (
    <Dialog
      title={t('remote.rename')}
      busy={busy}
      onClose={props.onClose}
      actions={
        <>
          <button type="button" disabled={busy} onClick={props.onClose}>
            {t('common.cancel')}
          </button>
          <button type="button" className="primary" disabled={busy || !trimmed} onClick={() => void save()}>
            {t('remote.save')}
          </button>
        </>
      }
    >
      <label className="field">
        <span className="field-label">{t('remote.name')}</span>
        <input
          value={name}
          maxLength={64}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void save();
          }}
        />
      </label>
      {error && <div className="remote-status err">{error}</div>}
    </Dialog>
  );
}
