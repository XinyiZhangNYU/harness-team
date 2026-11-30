import { useEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import type { TerminalTab } from '../../../shared/protocol.ts';
import { api } from '../api.ts';
import { usePrefs, useT } from '../i18n.tsx';
import { subscribeTerminalEvents } from '../terminal-events.ts';
import { errorText } from './Dialog.tsx';
import { Icon } from './Icon.tsx';

export type TerminalPlacement = 'bottom' | 'right';
/** ANSI colours readable on a light background (as VS Code's light terminal). */
const LIGHT_ANSI = {
  black: '#000000', red: '#cd3131', green: '#107c10', yellow: '#949800', blue: '#0451a5', magenta: '#bc05bc', cyan: '#0598bc', white: '#555555',
  brightBlack: '#666666', brightRed: '#cd3131', brightGreen: '#14a114', brightYellow: '#9a9100', brightBlue: '#0451a5', brightMagenta: '#bc05bc', brightCyan: '#0598bc', brightWhite: '#6f6f6f',
};
const lastSelectedTab = new Map<string, string>();

function upsert(tabs: TerminalTab[], tab: TerminalTab): TerminalTab[] {
  return tabs.some((item) => item.id === tab.id) ? tabs.map((item) => item.id === tab.id ? tab : item) : [...tabs, tab];
}

export function TerminalPanel({ roomId, online, mirror, placement, onPlace, onHide, agentName }: {
  roomId: string;
  online: boolean;
  /** A paired device: the tabs keep the size this computer gives them. */
  mirror: boolean;
  placement: TerminalPlacement;
  onPlace: (next: TerminalPlacement) => void;
  onHide: () => void;
  agentName: (id: string) => string | undefined;
}) {
  const t = useT();
  const [tabs, setTabs] = useState<TerminalTab[] | null>(null);
  const [activeId, setActiveId] = useState<string | null>(() => lastSelectedTab.get(roomId) ?? null);
  const [listVersion, setListVersion] = useState(0);
  const [listError, setListError] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [closing, setClosing] = useState<string | null>(null);
  // Opening the panel on a chat without tabs opens one (the chat's folder, else the user's home): decided on the first
  // list only, so tabs closed later (here, by a member, or on a paired device) never bring new ones.
  const autoOpened = useRef(false);
  const active = tabs?.find((tab) => tab.id === activeId) ?? tabs?.[0];
  const select = (id: string) => { lastSelectedTab.set(roomId, id); setActiveId(id); };

  useEffect(() => {
    if (!online) return;
    const abort = new AbortController();
    let duringLoad: Map<string, TerminalTab | null> | null = new Map();
    setListError(null);
    const unsubscribe = subscribeTerminalEvents((event) => {
      if (event.type !== 'terminal.tab' && event.type !== 'terminal.closed') return;
      if (event.roomId !== roomId) return;
      if (event.type === 'terminal.tab') {
        duringLoad?.set(event.tab.id, event.tab);
        setTabs((prior) => prior && upsert(prior, event.tab));
      } else {
        duringLoad?.set(event.tabId, null);
        setTabs((prior) => prior && prior.filter((item) => item.id !== event.tabId));
      }
    });
    void api.terminals(roomId, abort.signal).then(({ tabs }) => {
      if (abort.signal.aborted) return;
      const byId = new Map(tabs.map((tab) => [tab.id, tab]));
      for (const [id, update] of duringLoad ?? []) {
        if (update) byId.set(id, update);
        else byId.delete(id);
      }
      duringLoad = null;
      setTabs([...byId.values()]);
    }, (err) => {
      if (!abort.signal.aborted) setListError(errorText(err));
    });
    return () => { abort.abort(); unsubscribe(); };
  }, [online, roomId, listVersion]);

  async function open(cwd: string | undefined) {
    setOpening(true);
    setError(null);
    try {
      const { tab } = await api.openTerminal(roomId, cwd);
      setTabs((prior) => upsert(prior ?? [], tab));
      select(tab.id);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setOpening(false);
    }
  }

  async function close(id: string) {
    setClosing(id);
    setError(null);
    try {
      await api.closeTerminal(roomId, id);
      // Closing the last tab closes the panel; opening it again starts a new one.
      if (tabs?.length === 1 && tabs[0]!.id === id) onHide();
      setTabs((prior) => prior?.filter((item) => item.id !== id) ?? null);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setClosing(null);
    }
  }

  const newTab = () => void open(undefined);
  useEffect(() => {
    if (autoOpened.current || !online || !tabs) return;
    autoOpened.current = true;
    if (tabs.length === 0) void open(undefined);
  }, [tabs, online]);
  const nextPlacement = placement === 'bottom' ? 'right' : 'bottom';
  const placeLabel = t(nextPlacement === 'right' ? 'terminal.dockRight' : 'terminal.dockBottom');
  const owner = (tab: TerminalTab) => tab.owner.kind === 'user' ? t('terminal.userTab') : agentName(tab.owner.agentId) ?? t('terminal.agentTab');
  const errorLine = error && <div className="error-text terminal-message" role="alert">{error}</div>;

  return (
    <aside className={`terminal-panel terminal-${placement}`} aria-label={t('terminal.title')}>
      <div className="terminal-toolbar">
        <div className="terminal-tabs" role="group" aria-label={t('terminal.tabs')}>
          {tabs?.map((tab) => <div className="terminal-tab" key={tab.id}>
            <button type="button" aria-pressed={active?.id === tab.id} title={`${tab.title} · ${owner(tab)}\n${tab.cwd}`}
              onClick={() => { select(tab.id); setError(null); }}>
              {tab.running && <span className="dot dot-working" aria-hidden="true" />}
              <span>{tab.title}</span>
            </button>
            <button type="button" className="icon-btn" title={t('terminal.closeTab', { name: tab.title })}
              aria-label={t('terminal.closeTab', { name: tab.title })} disabled={!online || closing !== null}
              onClick={() => void close(tab.id)}><Icon name="x" size={13} /></button>
          </div>)}
        </div>
        <button type="button" className="icon-btn" title={t('terminal.new')} aria-label={t('terminal.new')}
          disabled={!online || !tabs || opening} onClick={newTab}><Icon name="plus" /></button>
        <button type="button" className="icon-btn" title={placeLabel} aria-label={placeLabel} onClick={() => onPlace(nextPlacement)}>
          <Icon name="sidebarRight" className={nextPlacement === 'bottom' ? 'terminal-icon-bottom' : undefined} />
        </button>
        <button type="button" className="icon-btn" title={t('terminal.hide')} aria-label={t('terminal.hide')} onClick={onHide}><Icon name="x" /></button>
      </div>
      {errorLine}
      {listError && <div className="terminal-message error-text" role="alert">
        {listError} <button type="button" onClick={() => setListVersion((v) => v + 1)}>{t('common.retry')}</button>
      </div>}
      {active ? <>
        <div className="terminal-meta" title={active.cwd}>
          <span>{owner(active)}</span><span>{active.cwd}</span>
          {active.exitCode !== undefined && <span>{t('terminal.exited', { n: active.exitCode })}</span>}
        </div>
        <TerminalScreen key={active.id} roomId={roomId} tabId={active.id} online={online} readOnly={active.exitCode !== undefined}
          mirror={mirror} cols={active.cols} rows={active.rows} />
      </> : online && !listError && <div className="terminal-empty">
        {!tabs || opening ? t('common.loading') : (
          <button type="button" onClick={newTab}>{t('terminal.new')}</button>
        )}
      </div>}
      {!online && <div className="terminal-message hint" role="status">{t('conn.lost')}</div>}
    </aside>
  );
}

function TerminalScreen({ roomId, tabId, online, readOnly, mirror, cols, rows }: {
  roomId: string;
  tabId: string;
  online: boolean;
  readOnly: boolean;
  mirror: boolean;
  /** The tab's size, set by this computer's panel. */
  cols: number;
  rows: number;
}) {
  const { t, dark, palette } = usePrefs();
  const host = useRef<HTMLDivElement>(null);
  const terminal = useRef<Terminal | null>(null);
  const flags = useRef({ online, readOnly, mirror, cols, rows });
  flags.current = { online, readOnly, mirror, cols, rows };
  const layout = useRef<() => void>(() => {});
  const [error, setError] = useState<string | null>(null);
  const [retry, setRetry] = useState(0);
  const theme = () => {
    const css = getComputedStyle(host.current!);
    const color = (name: string) => css.getPropertyValue(name).trim();
    const base = { background: color('--code-bg'), foreground: color('--text'), cursor: color('--text'), selectionBackground: color('--accent-soft') };
    // xterm's own colours are for a dark background; on a light one white and grey text would not show.
    return dark ? base : { ...base, ...LIGHT_ANSI };
  };

  useEffect(() => {
    const element = host.current;
    if (!element) return;
    setError(null);
    const abort = new AbortController();
    const { signal } = abort;
    const screen = new Terminal({ theme: theme(), fontFamily: getComputedStyle(element).getPropertyValue('--mono').trim(),
      fontSize: 13, scrollback: 2500, screenReaderMode: true, disableStdin: true });
    terminal.current = screen;
    const fit = new FitAddon();
    screen.loadAddon(fit);
    screen.open(element);

    let loading = false;
    let seq: number | null = null;
    let buffered: { seq: number; data: string }[] = [];
    let lastSize = '';
    let inputFailed = false;
    let input = Promise.resolve();
    const showError = (err: unknown) => { if (!signal.aborted) setError(errorText(err)); };
    const FONT = 13;
    /**
     * A paired device lays the screen out at the tab's own size (what the shell writes for), with the font made
     * smaller (down to 7px) to fit its width; past that it scrolls sideways.
     */
    const mirrorLayout = () => {
      const { cols: c, rows: r } = flags.current;
      if (!c || !r) return;
      if (screen.options.fontSize !== FONT) screen.options.fontSize = FONT;
      const room = fit.proposeDimensions();
      const scaled = room && room.cols < c ? Math.max(7, Math.floor((FONT * room.cols) / c * 2) / 2) : FONT;
      if (screen.options.fontSize !== scaled) screen.options.fontSize = scaled;
      if (screen.cols !== c || screen.rows !== r) screen.resize(c, r);
    };
    const resize = () => {
      if (!element.clientWidth || !element.clientHeight) return;
      if (flags.current.mirror) { mirrorLayout(); return; }
      fit.fit();
      const { cols, rows } = screen;
      const size = `${cols}:${rows}`;
      if (!flags.current.online || flags.current.readOnly || seq === null || size === lastSize) return;
      lastSize = size;
      void api.resizeTerminal(roomId, tabId, cols, rows, signal).catch(showError);
    };
    const apply = ({ seq: next, data }: { seq: number; data: string }) => {
      if (seq === null || next > seq + 1) return false;
      if (next > seq) { seq = next; screen.write(data); }
      return true;
    };
    async function sync() {
      if (loading || !flags.current.online) return;
      loading = true;
      screen.options.disableStdin = true;
      try {
        const snapshot = await api.terminalSnapshot(roomId, tabId, signal);
        if (signal.aborted) return;
        screen.reset();
        screen.write(snapshot.data);
        seq = snapshot.seq;
        while (buffered.length && apply(buffered[0]!)) buffered.shift();
        if (buffered.length) throw new Error(t('terminal.syncLost'));
        screen.options.disableStdin = flags.current.readOnly || inputFailed;
        resize();
      } catch (err) {
        seq = null;
        showError(err);
      } finally {
        loading = false;
      }
    }
    const unsubscribe = subscribeTerminalEvents((event) => {
      if (event.type !== 'terminal.data' || event.roomId !== roomId || event.tabId !== tabId) return;
      if (!loading && apply(event)) return;
      buffered.push(event);
      if (buffered.length > 1024) buffered = buffered.slice(-512);
      if (!loading && seq !== null) void sync();
    });
    screen.onData((data) => {
      if (inputFailed || flags.current.readOnly || !flags.current.online || loading || seq === null) return;
      // Preserve key and paste order over HTTP, even when a previous input request is still on the wire.
      input = input.then(async () => {
        if (!signal.aborted && !inputFailed && !flags.current.readOnly && flags.current.online && seq !== null) await api.terminalInput(roomId, tabId, data, signal);
      }).catch((err) => {
        if (signal.aborted) return;
        inputFailed = true;
        screen.options.disableStdin = true;
        showError(err);
      });
    });
    const observer = new ResizeObserver(resize);
    observer.observe(element);
    layout.current = resize;
    void sync();
    return () => {
      abort.abort();
      unsubscribe();
      observer.disconnect();
      screen.dispose();
      terminal.current = null;
    };
  }, [roomId, tabId, online, retry]);

  useEffect(() => {
    if (terminal.current) terminal.current.options.theme = theme();
  }, [dark, palette]);
  useEffect(() => {
    if (readOnly && terminal.current) terminal.current.options.disableStdin = true;
  }, [readOnly]);
  // This computer resized the tab (moved its panel): a paired device follows.
  useEffect(() => {
    if (mirror) layout.current();
  }, [mirror, cols, rows]);

  return <>
    {error && <div className="terminal-message error-text" role="alert">{error} <button type="button" onClick={() => setRetry((n) => n + 1)}>{t('common.retry')}</button></div>}
    <div className={`terminal-screen${mirror ? ' is-mirror' : ''}`} ref={host} aria-label={t('terminal.title')} />
  </>;
}
