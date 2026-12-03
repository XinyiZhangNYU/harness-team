import { type CSSProperties, lazy, Suspense, useCallback, useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { pendingApprovals, pendingWorkflows, useAttention, useDesktopNotifications } from './attention.ts';
import { api, ApiError, connectEvents, ROOM_PAGE } from './api.ts';
import { initialState, reducer } from './state.ts';
import type { DeliveryInfo, ScheduledTask } from '../../shared/protocol.ts';
import { groupRooms, Sidebar } from './components/Sidebar.tsx';
import { mergeSidebarOrder } from '../../shared/sidebar-order.ts';
import { ChatView } from './components/ChatView.tsx';
import { EmbeddedBrowserPanel, useEmbeddedBrowser } from './components/EmbeddedBrowserPanel.tsx';
import type { TerminalPlacement } from './components/TerminalPanel.tsx';
import { MembersPanel } from './components/MembersPanel.tsx';
import { SchedulesPanel } from './components/SchedulesPanel.tsx';
import { SettingsDialog } from './components/SettingsDialog.tsx';
import { UsageDialog } from './components/UsageDialog.tsx';
import { RemoteDialog } from './components/RemoteDialog.tsx';
import { remoteHost } from './remote-host.ts';
import { chatWindowRoom, openChatWindow } from './chat-window.ts';
import { usePrefs } from './i18n.tsx';
import { saveDraft } from './composer-logic.ts';
import { attachImage } from './attachments.ts';
import { Icon } from './components/Icon.tsx';
import { AvatarDefaultsContext } from './components/RuntimeBadge.tsx';
import { PlanUsageContext } from './components/PlanUsage.tsx';
import { VoiceContext } from './voice-input.ts';
import { forwardTerminalEvent } from './terminal-events.ts';

type AuthState = 'checking' | 'ok' | 'denied';

/**
 * How much of the app fits the window. Measured against Windows snap sizes: a full or 2/3-width window keeps the
 * three columns; a half-width one (~950–1280px) starts with the members hidden, and keeps them shown once the user opens
 * them there; anything narrower than 900px, or shorter than 620px (a window snapped to the top or bottom half), shows
 * only the chat, with the chat list and the members in drawers, as the Claude Code and Codex desktop apps do.
 */
type LayoutMode = 'full' | 'medium' | 'compact';
const COMPACT_QUERY = '(max-width: 899px), (max-height: 619px)';
const MEDIUM_QUERY = '(max-width: 1279px)';

function currentMode(): LayoutMode {
  if (typeof window === 'undefined' || !window.matchMedia) return 'full';
  if (window.matchMedia(COMPACT_QUERY).matches) return 'compact';
  return window.matchMedia(MEDIUM_QUERY).matches ? 'medium' : 'full';
}

function useLayoutMode(): LayoutMode {
  const [mode, setMode] = useState<LayoutMode>(currentMode);
  useEffect(() => {
    if (!window.matchMedia) return;
    const queries = [window.matchMedia(COMPACT_QUERY), window.matchMedia(MEDIUM_QUERY)];
    const on = () => setMode(currentMode());
    for (const q of queries) q.addEventListener('change', on);
    return () => {
      for (const q of queries) q.removeEventListener('change', on);
    };
  }, []);
  return mode;
}

type Drawer = 'rooms' | 'members' | null;

/**
 * Side panels the user hid in the wide layouts (per window, localStorage). The members panel is remembered separately
 * for the full and the medium layout; the medium one starts hidden. Drawers in the compact layout are unaffected.
 */
type Collapsed = { rooms: boolean; members: boolean; membersMedium: boolean };
const PANELS_KEY = 'ht.panels';

function useCollapsedPanels(): [Collapsed, (which: keyof Collapsed, collapsed: boolean) => void] {
  const [c, setC] = useState<Collapsed>(() => {
    try {
      const v = JSON.parse(localStorage.getItem(PANELS_KEY) ?? 'null') as Partial<Collapsed> | null;
      return { rooms: v?.rooms === true, members: v?.members === true, membersMedium: v?.membersMedium !== false };
    } catch {
      return { rooms: false, members: false, membersMedium: true };
    }
  });
  const set = useCallback((which: keyof Collapsed, collapsed: boolean) => {
    setC((cur) => {
      const next = { ...cur, [which]: collapsed };
      try {
        localStorage.setItem(PANELS_KEY, JSON.stringify(next));
      } catch {
        // storage unavailable: the choice lasts until the window closes
      }
      return next;
    });
  }, []);
  return [c, set];
}

const NO_DELIVERIES: DeliveryInfo[] = [];
const NO_SCHEDULES: ScheduledTask[] = [];
const TerminalPanel = lazy(() => import('./components/TerminalPanel.tsx').then(({ TerminalPanel }) => ({ default: TerminalPanel })));
const TERMINAL_PLACEMENT = 'ht.terminalPlacement';

function loadTerminalPlacement(): TerminalPlacement {
  try { return localStorage.getItem(TERMINAL_PLACEMENT) === 'right' ? 'right' : 'bottom'; }
  catch { return 'bottom'; }
}

/** While members operate this computer, in the browser: Stop ends it now (the desktop app shows its own overlay, and Esc). */
function DesktopStopBar() {
  const { t } = usePrefs();
  const [busy, setBusy] = useState(false);
  return (
    <div className="desktop-stop-bar" role="status">
      <span>{t('desktop.busy')}</span>
      <button
        type="button"
        className="danger"
        disabled={busy}
        onClick={() => {
          setBusy(true);
          api.stopDesktop().catch(() => {}).finally(() => setBusy(false));
        }}
      >
        {t('desktop.stop')}
      </button>
    </div>
  );
}

export function App() {
  const [state, dispatch] = useReducer(reducer, initialState);
  const [auth, setAuth] = useState<AuthState>('checking');
  const [error, setError] = useState<string | null>(null);
  const [showSettings, setShowSettings] = useState(false);
  const [showUsage, setShowUsage] = useState(false);
  const [showRemote, setShowRemote] = useState(false);
  // A device asking to pair (the pairing outlives the Remote window): the window opens for the answer.
  const pairingRequest = state.remote?.pairing?.request?.id ?? null;
  useEffect(() => {
    if (pairingRequest && !remoteHost()) setShowRemote(true);
  }, [pairingRequest]);
  const [newChatSignal, setNewChatSignal] = useState(0);
  const mode = useLayoutMode();
  const [drawer, setDrawer] = useState<Drawer>(null);
  const [collapsed, setCollapsed] = useCollapsedPanels();
  // A member whose settings were asked for from the chat (e.g. "/model"); `n` makes asking again reopen them.
  const [openMember, setOpenMember] = useState<{ agentId: string; n: number } | null>(null);
  const { t, lang, syncWith, adoptShared, newConnection } = usePrefs();
  const sharedPrefsRevision = useRef(0);
  // Counts the sidebar orders shown (a drag here, one from another window): a read started before one is not shown.
  const sidebarOrderRevision = useRef(0);
  // For the reconnect callback, which must not change (and reconnect) with the language.
  const tRef = useRef(t);
  tRef.current = t;
  // Application menu (desktop app): "Add member" and "Next approval".
  const [addMember, setAddMember] = useState(0);
  const [focusApproval, setFocusApproval] = useState<{ roomId: string; seq: number; n: number } | null>(null);
  const lastApprovalRef = useRef<string | null>(null);
  const currentRoomRef = useRef<string | null>(null);
  currentRoomRef.current = state.currentRoomId;
  const sidebarOrderRef = useRef(state.sidebarOrder);
  sidebarOrderRef.current = state.sidebarOrder;

  const report = useCallback((err: unknown) => {
    if (err instanceof ApiError && err.status === 401) setAuth('denied');
    setError(err instanceof Error ? err.message : String(err));
  }, []);
  // A chat's own window shows that chat alone; the built-in browser stays the main window's.
  const soloRoom = chatWindowRoom();
  const browser = useEmbeddedBrowser(soloRoom ? null : state.currentRoomId, report);
  const [terminalAvailable, setTerminalAvailable] = useState(false);
  const [terminalRoom, setTerminalRoom] = useState<string | null>(null);
  const [terminalPlacement, setTerminalPlacement] = useState<TerminalPlacement>(loadTerminalPlacement);
  // On a paired device the tabs keep this computer's size: shown at it, scaled to fit.
  const terminalMirror = !!remoteHost();
  useEffect(() => {
    if (auth !== 'ok' || state.connection !== 'open') return;
    const abort = new AbortController();
    const update = (supported: boolean) => { if (!abort.signal.aborted) setTerminalAvailable(supported); };
    void api.terminalShells(abort.signal).then((shells) => update(shells.supported), () => update(false));
    return () => abort.abort();
  }, [auth, state.connection]);

  const resync = useCallback(async () => {
    const revision = ++sharedPrefsRevision.current;
    // Only a window on the computer itself gives it its first preferences. Paired windows just follow.
    void api.uiPrefs().then((snapshot) => {
      if (revision === sharedPrefsRevision.current) adoptShared(snapshot, !remoteHost());
    }, () => {});
    try {
      // A computer from before the dragged order answers 404: the default order then. A failed read keeps what is shown.
      const orderRevision = sidebarOrderRevision.current;
      const [rooms, { agents, eventSeq }, runtimes, read] = await Promise.all([
        api.rooms(), api.agentList(), api.runtimes(),
        api.sidebarOrder().catch((err: unknown) => (err instanceof ApiError && err.status === 404 ? { groups: [], rooms: [] } : null)),
      ]);
      // The order taken is also the one the first chat is chosen by (a newer one that came meanwhile, #17935).
      const fresh = !!read && orderRevision === sidebarOrderRevision.current;
      if (fresh) {
        sidebarOrderRef.current = read;
        dispatch({ type: 'sidebarOrder', order: read });
      }
      const order = fresh ? read : sidebarOrderRef.current;
      // With nothing open yet: the top chat of the sidebar (archived ones only when there is nothing else).
      const firstRoomId = soloRoom && rooms.some((r) => r.id === soloRoom)
        ? soloRoom
        : (groupRooms(rooms, tRef.current, order).flatMap((g) => g.rooms)[0]?.id ?? rooms[0]?.id ?? null);
      dispatch({ type: 'bootstrap', rooms, agents, eventSeq, runtimes, firstRoomId });
      dispatch({ type: 'avatarDefaults', defaults: await api.avatarDefaults() });
      dispatch({ type: 'planUsage', usage: await api.planUsage() });
      if (!remoteHost()) dispatch({ type: 'remote', remote: await api.remote() });
      // A computer from before voice input answers 404: no microphone then.
      void api.voice().then((voice) => dispatch({ type: 'voice', voice }), () => dispatch({ type: 'voice', voice: null }));
      const roomId = currentRoomRef.current ?? firstRoomId;
      if (roomId && rooms.some((r) => r.id === roomId)) {
        dispatch({ type: 'snapshot', snapshot: await api.room(roomId) });
      }
    } catch (err) {
      report(err);
    }
  }, [report, adoptShared]);

  useEffect(() => {
    api
      .session()
      .then(() => setAuth('ok'))
      .catch((err) => (err instanceof ApiError && err.status === 401 ? setAuth('denied') : report(err)));
  }, [report]);

  useEffect(() => {
    if (auth !== 'ok') return;
    syncWith(api.patchUiPrefs);
    const stop = connectEvents({
      onEvent: (event) => {
        if (forwardTerminalEvent(event)) return;
        if (event.type === 'hello') newConnection();
        if (event.type === 'ui-prefs.updated') {
          sharedPrefsRevision.current++;
          adoptShared(event, false);
        }
        if (event.type === 'sidebar-order.updated') {
          sidebarOrderRevision.current++;
          sidebarOrderRef.current = event.order;
        }
        dispatch({ type: 'event', event });
      },
      onState: (s) => dispatch({ type: 'connection', state: s }),
      onOpen: () => void resync(),
    });
    return () => {
      stop();
      syncWith(null);
    };
  }, [auth, resync, syncWith, adoptShared, newConnection]);

  // Load the snapshot whenever the selected room changes.
  useEffect(() => {
    const id = state.currentRoomId;
    if (auth !== 'ok' || !id) return;
    api
      .room(id)
      .then((snapshot) => dispatch({ type: 'snapshot', snapshot }))
      .catch(report);
  }, [auth, state.currentRoomId, report]);

  const pending = useMemo(() => pendingApprovals(state.messages), [state.messages]);
  const workflowsWaiting = useMemo(() => pendingWorkflows(state.messages), [state.messages]);
  const pendingByRoom = useMemo(() => {
    const m: Record<string, number> = {};
    for (const p of pending) m[p.roomId] = (m[p.roomId] ?? 0) + 1;
    for (const p of workflowsWaiting) m[p.roomId] = (m[p.roomId] ?? 0) + 1;
    return m;
  }, [pending, workflowsWaiting]);
  const notify = useDesktopNotifications();
  // A chat's own window is titled after it and leaves notifications to the main window.
  const soloName = soloRoom ? state.rooms.find((r) => r.id === soloRoom)?.name : undefined;
  useAttention(pending, workflowsWaiting.length, state.rooms, soloRoom ? 'off' : notify.state, t, soloName ? `#${soloName}` : 'Harness Team');
  // Its chat was deleted: the window closes.
  useEffect(() => {
    if (soloRoom && state.roomsLoaded && !state.rooms.some((r) => r.id === soloRoom)) window.close();
  }, [soloRoom, state.roomsLoaded, state.rooms]);

  // A drawer only exists in the smaller layouts; it closes when the chat changes or the window grows.
  const roomsDrawer = !soloRoom && mode === 'compact';
  const membersDrawer = mode === 'compact';
  const membersKey = mode === 'medium' ? 'membersMedium' : 'members';
  // A docked panel the user hid stays mounted (its dialogs and state survive) but takes no space.
  const roomsHidden = !!soloRoom || (!roomsDrawer && collapsed.rooms);
  const membersHidden = !membersDrawer && collapsed[membersKey];
  useEffect(() => {
    if ((drawer === 'rooms' && !roomsDrawer) || (drawer === 'members' && !membersDrawer)) setDrawer(null);
  }, [drawer, roomsDrawer, membersDrawer]);
  useEffect(() => setDrawer((d) => (d === 'rooms' ? null : d)), [state.currentRoomId]);
  useEffect(() => {
    if (!drawer) return;
    const onKey = (e: KeyboardEvent) => {
      // A dialog or menu above the drawer handles its own Escape first.
      if (e.key !== 'Escape' || e.defaultPrevented || document.querySelector('.dialog-backdrop, .context-menu')) return;
      setDrawer(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [drawer]);

  // ---- Application menu (desktop app): what it lists, and its commands ----
  const ordered = useMemo(() => groupRooms(state.rooms, t, state.sidebarOrder).flatMap((g) => g.rooms), [state.rooms, t, state.sidebarOrder]);
  const menuRoom = state.rooms.find((r) => r.id === state.currentRoomId);
  const currentFolder = menuRoom?.projectDir ?? menuRoom?.managedWorkspace ?? null;
  useEffect(() => {
    // The application menu lists the main window's chats.
    if (auth !== 'ok' || soloRoom) return;
    window.harnessDesktop?.setMenuState?.({
      rooms: ordered.map((r) => ({ id: r.id, name: r.name })),
      currentRoomId: state.currentRoomId,
      folder: currentFolder,
      lang,
    });
  }, [auth, ordered, state.currentRoomId, currentFolder, lang]);
  const commandRef = useRef<(id: string, arg: string | null) => void>(() => {});
  commandRef.current = (id, arg) => {
    if (auth !== 'ok') return;
    const hasRoom = state.rooms.some((r) => r.id === state.currentRoomId);
    const select = (roomId: string) => {
      // The row clicked earlier keeps focus, and the menu's keys make its ring show: drop it so only the new chat looks selected.
      const el = document.activeElement;
      if (el instanceof HTMLElement && el.closest('.sidebar .room-row')) el.blur();
      dispatch({ type: 'select', roomId });
    };
    if (id === 'attach-image') {
      if (hasRoom && arg) void attachImage(arg);
    } else if (id === 'new-chat') setNewChatSignal((n) => n + 1);
    else if (id === 'add-member') {
      if (hasRoom) setAddMember((n) => n + 1);
    } else if (id === 'settings') setShowSettings(true);
    else if (id === 'usage') setShowUsage(true);
    else if (id === 'toggle-rooms') {
      if (roomsDrawer) setDrawer((d) => (d === 'rooms' ? null : 'rooms'));
      else setCollapsed('rooms', !collapsed.rooms);
    } else if (id === 'toggle-members') {
      if (!hasRoom) return;
      if (membersDrawer) setDrawer((d) => (d === 'members' ? null : 'members'));
      else setCollapsed(membersKey, !collapsed[membersKey]);
    } else if (id === 'prev-room' || id === 'next-room') {
      if (!ordered.length) return;
      const i = ordered.findIndex((r) => r.id === state.currentRoomId);
      const step = id === 'next-room' ? 1 : -1;
      select(i < 0 ? ordered[0]!.id : ordered[(i + step + ordered.length) % ordered.length]!.id);
    } else if (id === 'room') {
      if (arg && state.rooms.some((r) => r.id === arg)) select(arg);
    } else if (id === 'next-approval') {
      // Waiting approvals in sidebar order, then oldest first; each press moves to the next one.
      const rank = (roomId: string) => {
        const i = ordered.findIndex((r) => r.id === roomId);
        return i < 0 ? ordered.length : i;
      };
      const list = [...pending].sort((a, b) => rank(a.roomId) - rank(b.roomId) || a.seq - b.seq);
      if (!list.length) return;
      const at = list.findIndex((m) => m.id === lastApprovalRef.current);
      const m = list[(at + 1) % list.length]!;
      lastApprovalRef.current = m.id;
      if (m.roomId !== state.currentRoomId) select(m.roomId);
      setFocusApproval((f) => ({ roomId: m.roomId, seq: m.seq, n: (f?.n ?? 0) + 1 }));
    }
  };
  useEffect(() => window.harnessDesktop?.onCommand?.((id, arg) => commandRef.current(id, arg)), []);

  if (auth === 'denied') {
    return (
      <div className="gate">
        <h1>{t('gate.title')}</h1>
        <p>{t('gate.body')}</p>
      </div>
    );
  }
  if (auth === 'checking') return <div className="gate">{t('gate.connecting')}</div>;

  const room = state.rooms.find((r) => r.id === state.currentRoomId) ?? null;
  const memberIds = room ? (state.members[room.id] ?? []) : [];
  const members = memberIds.map((id) => state.agents[id]).filter((a) => !!a);
  const offline = state.connection !== 'open';
  const terminalShown = terminalAvailable && !!room && room.id === terminalRoom && !(browser.shown && terminalPlacement === 'right');
  const rightTerminal = terminalShown && terminalPlacement === 'right';
  const sidePane = browser.shown || rightTerminal;
  // The enlarged browser covers the chat and the members column, not the chat list (compact: it already fills the window).
  const browserMax = browser.shown && browser.maximized && mode !== 'compact';
  const pendingElsewhere = [...pending, ...workflowsWaiting].filter((p) => p.roomId !== room?.id).length;
  const drawerProps = (which: Exclude<Drawer, null>, enabled: boolean) =>
    enabled ? { className: `drawer drawer-${which}${drawer === which ? ' open' : ''}`, inert: drawer !== which } : {};
  const openRooms = soloRoom ? undefined : roomsDrawer ? () => setDrawer('rooms') : roomsHidden ? () => setCollapsed('rooms', false) : undefined;
  const openMembers = sidePane || membersDrawer || membersHidden ? () => {
    browser.hide();
    if (rightTerminal) setTerminalRoom(null);
    if (membersDrawer) setDrawer('members');
    else if (membersHidden) setCollapsed(membersKey, false);
  } : undefined;
  const columns = [
    roomsDrawer || roomsHidden ? null : mode === 'full' ? '248px' : '232px',
    'minmax(0, 1fr)',
    sidePane && mode !== 'compact' ? 'clamp(330px, 43vw, 870px)' : membersDrawer || membersHidden || !room || sidePane ? null : '300px',
  ]
    .filter(Boolean)
    .join(' ');
  const terminalPanel = terminalShown && room && <Suspense fallback={null}>
    <TerminalPanel key={room.id} roomId={room.id} online={!offline} mirror={terminalMirror}
      placement={terminalPlacement} agentName={(id) => state.agents[id]?.displayName}
      onPlace={(next) => {
        if (next === 'right') browser.hide();
        setTerminalPlacement(next);
        try { localStorage.setItem(TERMINAL_PLACEMENT, next); } catch { /* remains selected in this window */ }
      }} onHide={() => setTerminalRoom(null)} />
  </Suspense>;

  return (
    <AvatarDefaultsContext.Provider value={state.avatarDefaults}>
    <PlanUsageContext.Provider value={state.planUsage}>
    <VoiceContext.Provider value={state.voice}>
    <div className={`layout mode-${mode}${offline ? ' is-offline' : ''}${room ? '' : ' no-room'}${browserMax ? ' browser-max' : ''}`}
      style={{ gridTemplateColumns: columns, ...(browserMax ? { '--main-col': roomsDrawer || roomsHidden ? 1 : 2 } as CSSProperties : {}) }}>
      {drawer && <div className="drawer-backdrop" onMouseDown={() => setDrawer(null)} aria-hidden="true" />}
      <Sidebar
        {...(roomsHidden ? { className: 'is-collapsed', inert: true } : drawerProps('rooms', roomsDrawer))}
        onClose={roomsDrawer ? () => setDrawer(null) : undefined}
        onCollapse={roomsDrawer ? undefined : () => setCollapsed('rooms', true)}
        rooms={state.rooms}
        currentRoomId={state.currentRoomId}
        connection={state.connection}
        pendingByRoom={pendingByRoom}
        newChatSignal={newChatSignal}
        onOpenSettings={() => setShowSettings(true)}
        onOpenUsage={() => setShowUsage(true)}
        onOpenRemote={() => setShowRemote(true)}
        onOpenWindow={soloRoom || remoteHost() ? undefined : openChatWindow}
        remoteAvailable={state.remote?.available}
        remoteOnline={state.remote?.devices.filter((d) => d.online).length ?? 0}
        onSelect={(roomId) => dispatch({ type: 'select', roomId })}
        onCreate={async (name, projectDir, agentLanguage, parallelInFolder, extraDirs) => {
          const r = await api.createRoom(name, projectDir, agentLanguage, parallelInFolder, extraDirs);
          dispatch({ type: 'event', event: { type: 'room.created', eventSeq: 0, room: r } });
          dispatch({ type: 'select', roomId: r.id });
        }}
        onUpdate={async (roomId, patch) => {
          const r = await api.updateRoom(roomId, patch);
          dispatch({ type: 'event', event: { type: 'room.updated', eventSeq: 0, room: r } });
        }}
        order={state.sidebarOrder}
        onReorder={(change) => {
          // Shown at once; the computer merges it over what it has (and tells every window). Not saved: read again.
          sidebarOrderRevision.current++;
          sidebarOrderRef.current = mergeSidebarOrder(state.sidebarOrder, change);
          dispatch({ type: 'sidebarOrder', order: sidebarOrderRef.current });
          api.changeSidebarOrder(change).catch((err: unknown) => {
            report(err);
            const revision = ++sidebarOrderRevision.current;
            void api.sidebarOrder().then((saved) => {
              if (revision === sidebarOrderRevision.current) dispatch({ type: 'sidebarOrder', order: saved });
            }, () => {});
          });
        }}
        onError={report}
        onDelete={async (roomId) => {
          await api.deleteRoom(roomId);
          saveDraft(roomId, ''); // its unsent text goes with it
          dispatch({ type: 'event', event: { type: 'room.deleted', eventSeq: 0, roomId } });
        }}
      />
      <main className="main" inert={browserMax}>
        {error && (
          <div className="error-bar" role="alert">
            <span>{error}</span>
            <button className="icon-btn" aria-label={t('common.close')} onClick={() => setError(null)}>
              ×
            </button>
          </div>
        )}
        {!room && openRooms && (
          <div className="compact-bar">
            <button type="button" className="icon-btn" aria-label={t('layout.chats')} title={t('layout.chats')} onClick={openRooms}>
              <Icon name="menu" />
            </button>
            <span className="compact-bar-title">Harness Team</span>
          </div>
        )}
        {room ? (
          <ChatView
            room={room}
            offline={offline}
            onOpenRooms={openRooms}
            pendingElsewhere={pendingElsewhere}
            focusApproval={focusApproval?.roomId === room.id ? focusApproval : null}
            workflowsWaiting={workflowsWaiting.filter((item) => item.roomId === room.id)}
            onOpenMembers={openMembers}
            terminalOpen={terminalShown}
            onOpenTerminal={terminalAvailable ? () => {
              setDrawer(null);
              if (terminalShown) setTerminalRoom(null);
              else {
                if (terminalPlacement === 'right') browser.hide();
                setTerminalRoom(room.id);
              }
            } : undefined}
            browserOpen={browser.shown}
            onOpenWindow={soloRoom || remoteHost() ? undefined : () => openChatWindow(room.id)}
            onOpenBrowser={browser.available && !soloRoom ? () => {
              setDrawer(null);
              if (browser.shown) browser.hide();
              else browser.open();
            } : undefined}
            messages={state.messages[room.id] ?? null}
            queuedBeforePage={state.queuedBeforePage[room.id]}
            workflowTemplatesRevision={state.workflowTemplatesRevision}
            agents={state.agents}
            members={members}
            deliveries={state.deliveries[room.id] ?? NO_DELIVERIES}
            runtimes={state.runtimes}
            onOpenMember={(agentId) => {
              browser.hide();
              if (rightTerminal) setTerminalRoom(null);
              setOpenMember((o) => ({ agentId, n: (o?.n ?? 0) + 1 }));
              if (membersDrawer) setDrawer('members');
              else if (membersHidden) setCollapsed(membersKey, false);
            }}
            onSend={(...args) => api.postMessage(room.id, ...args)}
            onError={report}
            onLoadOlder={async (beforeSeq) => {
              const page = await api.olderMessages(room.id, beforeSeq);
              dispatch({ type: 'older', roomId: room.id, ...page });
              return page.messages.length >= ROOM_PAGE;
            }}
          />
        ) : !state.roomsLoaded || state.rooms.length ? null : (
          <div className="welcome">
            <h1>{t('welcome.title')}</h1>
            <p className="welcome-sub">{t('welcome.body')}</p>
            <ol className="welcome-steps">
              <li>{t('welcome.step1')}</li>
              <li>{t('welcome.step2')}</li>
              <li>{t('welcome.step3')}</li>
            </ol>
            <button type="button" className="primary" onClick={() => setNewChatSignal((n) => n + 1)}>
              {t('welcome.newChat')}
            </button>
          </div>
        )}
        {!rightTerminal && terminalPanel}
      </main>
      {room && (
        <div
          className={`side${sidePane ? ' is-collapsed' : membersDrawer ? ` drawer drawer-members${drawer === 'members' ? ' open' : ''}` : membersHidden ? ' is-collapsed' : ''}`}
          inert={sidePane || (membersDrawer && drawer !== 'members') || membersHidden}
        >
          <MembersPanel
            onClose={membersDrawer ? () => setDrawer(null) : undefined}
            onCollapse={membersDrawer ? undefined : () => setCollapsed(membersKey, true)}
            room={room}
            members={members}
            allAgents={Object.values(state.agents)}
            runtimes={state.runtimes}
            openMember={openMember}
            terminalAvailable={terminalAvailable}
            addMember={addMember}
            context={state.context[room.id]}
            rooms={state.rooms}
            onError={report}
          />
          <SchedulesPanel
            roomId={room.id}
            schedules={state.schedules[room.id] ?? NO_SCHEDULES}
            members={members}
            agents={state.agents}
            onError={report}
          />
        </div>
      )}
      {browser.shown && <EmbeddedBrowserPanel key={room?.id} browser={browser} canMaximize={mode !== 'compact'} />}
      {rightTerminal && terminalPanel}
      {showSettings && (
        <SettingsDialog
          notify={notify.state}
          onToggleNotify={notify.toggle}
          workflowTemplatesRevision={state.workflowTemplatesRevision}
          onClose={() => setShowSettings(false)}
        />
      )}
      {showUsage && <UsageDialog runtimes={state.runtimes} onClose={() => setShowUsage(false)} />}
      {showRemote && <RemoteDialog remote={state.remote} onState={(remote) => dispatch({ type: 'remote', remote })} onClose={() => setShowRemote(false)} />}
      {state.desktopBusy && !window.harnessDesktop?.desktopOverlay && <DesktopStopBar />}
    </div>
    </VoiceContext.Provider>
    </PlanUsageContext.Provider>
    </AvatarDefaultsContext.Provider>
  );
}
