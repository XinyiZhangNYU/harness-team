import { useEffect, useMemo, useRef, useState } from 'react';
import { DEFAULT_ROOM_PARALLEL_IN_FOLDER, ROOM_EXTRA_DIRS_MAX, type AgentLanguage, type Room, type RoomPatch, type ShareLink, type SidebarOrder } from '../../../shared/protocol.ts';
import { api, ApiError, type ConnectionState } from '../api.ts';
import { usePrefs, useT, type TFunc } from '../i18n.tsx';
import { ContextMenu, type MenuItem } from './ContextMenu.tsx';
import { Dialog, errorText } from './Dialog.tsx';
import { Icon } from './Icon.tsx';
import { CopyButton } from './MessageItem.tsx';
import { formatTime } from '../format.ts';
import { remoteHost } from '../remote-host.ts';
import { WorkspacePicker } from './WorkspacePicker.tsx';
import type { SidebarOrderChange } from '../../../shared/sidebar-order.ts';

export function Sidebar(props: {
  rooms: Room[];
  currentRoomId: string | null;
  connection: ConnectionState;
  /** Pending native approvals and workflow decisions per room (rooms opened in this window). */
  pendingByRoom: Record<string, number>;
  onOpenSettings: () => void;
  onOpenUsage: () => void;
  onOpenRemote: () => void;
  /** Opens a chat in a window of its own (absent in such a window). */
  onOpenWindow?: (roomId: string) => void;
  remoteAvailable?: boolean;
  /** Paired devices connected now. */
  remoteOnline: number;
  onSelect: (id: string) => void;
  /** Rejects with the server's reason. */
  onCreate: (name: string, projectDir: string | null, agentLanguage: AgentLanguage, parallelInFolder: boolean, extraDirs: string[]) => Promise<void>;
  /** Rejects with the server's reason. */
  onUpdate: (roomId: string, patch: RoomPatch) => Promise<void>;
  /** Rejects with the server's reason (e.g. a member is still running in the room). */
  onDelete: (roomId: string) => Promise<void>;
  onError: (err: unknown) => void;
  /** Bumped by the app to open the new-chat dialog (welcome screen button). */
  newChatSignal?: number;
  /** Set when the list is shown as a drawer (small windows). */
  className?: string;
  inert?: boolean;
  onClose?: () => void;
  /** Hides the docked list (wide layouts); the chat header then shows a button to bring it back. */
  onCollapse?: () => void;
  /** The order the list was dragged into, and one drag (absent: not draggable). */
  order?: SidebarOrder;
  onReorder?: (change: SidebarOrderChange) => void;
}) {
  const t = useT();
  const [creating, setCreating] = useState<{ projectDir: string | null } | null>(null);
  const [deleting, setDeleting] = useState<Room | null>(null);
  const [projectFor, setProjectFor] = useState<Room | null>(null);
  const [renaming, setRenaming] = useState<Room | null>(null);
  const [sharing, setSharing] = useState<Room | null>(null);
  const [menu, setMenu] = useState<{ room: Room; x: number; y: number } | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set(loadJson<string[]>(COLLAPSED_KEY, [])));
  const [archivedOpen, setArchivedOpen] = useState<boolean>(() => loadJson<boolean>(ARCHIVED_OPEN_KEY, false));
  const [lastSignal, setLastSignal] = useState(props.newChatSignal ?? 0);
  if ((props.newChatSignal ?? 0) !== lastSignal) {
    setLastSignal(props.newChatSignal ?? 0);
    setCreating({ projectDir: null });
  }

  const current = props.rooms.find((r) => r.id === props.currentRoomId) ?? null;
  const groups = useMemo(() => groupRooms(props.rooms, t, props.order), [props.rooms, t, props.order]);
  const archived = props.rooms.filter((r) => r.archived);
  // A folded project group still shows the open room.
  const visible = (rooms: Room[], open: boolean) => (open ? rooms : rooms.filter((r) => r.id === current?.id));

  function toggleGroup(key: string) {
    setCollapsed((prev) => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      saveJson(COLLAPSED_KEY, [...next]);
      return next;
    });
  }

  // A project group dragged by its head, or a chat within its group (pinned and other chats each among themselves).
  const [drag, setDrag] = useState<{ group: string; room?: string; pinned?: boolean } | null>(null);
  const [dropAt, setDropAt] = useState<{ key: string; after: boolean } | null>(null);
  const endDrag = () => {
    setDrag(null);
    setDropAt(null);
  };
  const below = (e: React.DragEvent) => {
    const rect = e.currentTarget.getBoundingClientRect();
    return e.clientY > rect.top + rect.height / 2;
  };
  const aim = (key: string, after: boolean) => setDropAt((d) => (d?.key === key && d.after === after ? d : { key, after }));
  // A drag sends only what it changed: the groups' order, or the chats of that one group.
  function moveGroup(key: string, target: string, after: boolean) {
    const keys = groups.map((g) => g.key).filter((k) => k !== key);
    keys.splice(keys.indexOf(target) + (after ? 1 : 0), 0, key);
    props.onReorder?.({ groups: keys });
  }
  function moveRoom(group: string, id: string, target: string, after: boolean) {
    const g = groups.find((x) => x.key === group);
    if (!g) return;
    const ids = g.rooms.map((r) => r.id).filter((x) => x !== id);
    ids.splice(ids.indexOf(target) + (after ? 1 : 0), 0, id);
    props.onReorder?.({ rooms: ids });
  }

  function update(r: Room, patch: RoomPatch) {
    props.onUpdate(r.id, patch).catch(props.onError);
  }

  const roomActions = (r: Room): MenuItem[] => [
    ...(props.onOpenWindow ? [{ label: t('chat.openWindow'), onSelect: () => props.onOpenWindow!(r.id) }] : []),
    { label: t('share.title'), onSelect: () => setSharing(r) },
    { label: t('room.rename'), onSelect: () => setRenaming(r) },
    ...(r.archived ? [] : [{ label: r.pinned ? t('room.unpin') : t('room.pin'), onSelect: () => update(r, { pinned: !r.pinned }) }]),
    { label: t(r.managedWorkspace && !r.projectDir ? 'room.switchProject' : 'room.setProject'), onSelect: () => setProjectFor(r) },
    { label: r.archived ? t('room.unarchive') : t('room.archive'), onSelect: () => update(r, { archived: !r.archived }) },
    {
      label: r.agentLanguage === 'en' ? t('room.agentLangToZh') : t('room.agentLangToEn'),
      onSelect: () => update(r, { agentLanguage: r.agentLanguage === 'en' ? 'zh' : 'en' }),
    },
    { label: t('room.parallelInFolder'), checked: r.parallelInFolder, toggle: true, onSelect: () => update(r, { parallelInFolder: !r.parallelInFolder }) },
    { label: t('room.delete'), danger: true, separator: true, onSelect: () => setDeleting(r) },
  ];

  function openMenu(r: Room, e: React.MouseEvent, anchor?: HTMLElement) {
    e.preventDefault();
    // Keyboard (menu key / Shift+F10) and the "⋯" button open the menu under the element instead of the pointer.
    const el = anchor ?? (e.currentTarget as HTMLElement);
    const fromKeyboard = e.clientX === 0 && e.clientY === 0;
    if (anchor || fromKeyboard) {
      const rect = el.getBoundingClientRect();
      setMenu({ room: r, x: anchor ? rect.right - 4 : rect.left + 12, y: rect.bottom + 2 });
    } else {
      setMenu({ room: r, x: e.clientX, y: e.clientY });
    }
  }

  /** `group`: the key of its project group (absent: an archived chat, not dragged). */
  const roomRow = (r: Room, group?: string) => {
    const active = r.id === props.currentRoomId;
    const pending = props.pendingByRoom[r.id];
    const drop = dropAt?.key === r.id ? (dropAt.after ? ' drop-after' : ' drop-before') : '';
    const draggable = group !== undefined && !!props.onReorder;
    return (
      <div
        key={r.id}
        className={`room-row${active ? ' active' : ''}${menu?.room.id === r.id ? ' menu-open' : ''}${drag?.room === r.id ? ' dragging' : ''}${drop}`}
        onContextMenu={(e) => openMenu(r, e)}
        draggable={draggable || undefined}
        onDragStart={draggable ? (e) => {
          e.stopPropagation();
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', r.name);
          setDrag({ group: group!, room: r.id, pinned: r.pinned });
        } : undefined}
        onDragOver={draggable ? (e) => {
          if (!drag?.room || drag.group !== group || drag.pinned !== r.pinned || drag.room === r.id) return;
          e.preventDefault();
          e.stopPropagation();
          aim(r.id, below(e));
        } : undefined}
        onDrop={draggable ? (e) => {
          if (!drag?.room || dropAt?.key !== r.id) return;
          e.preventDefault();
          e.stopPropagation();
          moveRoom(group!, drag.room, r.id, dropAt.after);
          endDrag();
        } : undefined}
        onDragEnd={draggable ? endDrag : undefined}
      >
        <button className="room" title={r.name} aria-current={active ? 'page' : undefined} onClick={() => props.onSelect(r.id)}>
          <Icon name="hash" size={14} className="room-hash" />
          <span className="room-name">{r.name}</span>
          {r.pinned && <Icon name="pin" size={12} className="room-pin" />}
          {pending ? (
            <span className="room-badge" title={t('sidebar.pending', { n: pending })}>
              {pending}
            </span>
          ) : null}
        </button>
        <button
          type="button"
          className="room-more icon-btn"
          aria-label={t('common.more')}
          aria-haspopup="menu"
          aria-expanded={menu?.room.id === r.id}
          data-menu-toggle
          onClick={(e) => (menu?.room.id === r.id ? setMenu(null) : openMenu(r, e, e.currentTarget))}
        >
          <Icon name="more" />
        </button>
      </div>
    );
  };

  // Without any project the list stays flat (no lone "Other" header).
  const flat = groups.length === 1 && groups[0]!.dir === null;

  return (
    <aside className={`sidebar${props.className ? ` ${props.className}` : ''}`} inert={props.inert}>
      <div className="sidebar-head">
        <div className="brand">
          <svg className="brand-mark" viewBox="0 0 64 64" aria-hidden="true">
            <rect width="64" height="64" rx="14" fill="#17172B" />
            <rect x="11" y="19" width="42" height="7" rx="3.5" fill="#FFC94A" />
            <rect x="19" y="11" width="7" height="42" rx="3.5" fill="#FF5C8A" />
            <rect x="38" y="11" width="7" height="42" rx="3.5" fill="#22D3EE" />
            <rect x="11" y="38" width="42" height="7" rx="3.5" fill="#8B7CFF" />
          </svg>
          Harness Team
          <span className={`conn-dot conn-${props.connection}`} role="status" title={t(`conn.${props.connection}`)} aria-label={t(`conn.${props.connection}`)} />
        </div>
        <span className="sidebar-head-actions">
          <button type="button" className="icon-btn" title={t('sidebar.newChat')} aria-label={t('sidebar.newChat')} onClick={() => setCreating({ projectDir: null })}>
            <Icon name="plus" />
          </button>
          {props.onCollapse && (
            <button type="button" className="icon-btn" title={t('layout.hideChats')} aria-label={t('layout.hideChats')} onClick={props.onCollapse}>
              <Icon name="sidebar" />
            </button>
          )}
          {props.onClose && (
            <button type="button" className="icon-btn" title={t('common.close')} aria-label={t('common.close')} onClick={props.onClose}>
              <Icon name="x" />
            </button>
          )}
        </span>
      </div>
      {props.connection !== 'open' && (
        <div className="sidebar-conn" role="status">
          {t(`conn.${props.connection}`)}
        </div>
      )}
      <nav className="room-list" aria-label={t('sidebar.chats')}>
        {flat
          ? groups[0]!.rooms.map((r) => roomRow(r, groups[0]!.key))
          : groups.map((g) => {
              const open = !collapsed.has(g.key);
              const target = `group:${g.key}`;
              const drop = dropAt?.key === target ? (dropAt.after ? ' drop-after' : ' drop-before') : '';
              return (
                <section
                  key={g.key}
                  className={`room-group${drag && !drag.room && drag.group === g.key ? ' dragging' : ''}${drop}`}
                  onDragOver={props.onReorder ? (e) => {
                    if (!drag || drag.room || drag.group === g.key) return;
                    e.preventDefault();
                    aim(target, below(e));
                  } : undefined}
                  onDrop={props.onReorder ? (e) => {
                    if (!drag || drag.room || dropAt?.key !== target) return;
                    e.preventDefault();
                    moveGroup(drag.group, g.key, dropAt.after);
                    endDrag();
                  } : undefined}
                >
                  <div
                    className="group-head"
                    title={g.dir ?? undefined}
                    draggable={!!props.onReorder || undefined}
                    onDragStart={props.onReorder ? (e) => {
                      e.dataTransfer.effectAllowed = 'move';
                      e.dataTransfer.setData('text/plain', g.label);
                      setDrag({ group: g.key });
                    } : undefined}
                    onDragEnd={props.onReorder ? endDrag : undefined}
                  >
                    <button type="button" className="group-toggle" aria-expanded={open} onClick={() => toggleGroup(g.key)}>
                      <Icon name={open ? 'chevronDown' : 'chevronRight'} size={12} />
                      <span className="group-name">{g.label}</span>
                      {!open && <span className="group-count">{g.rooms.length}</span>}
                    </button>
                    {g.dir && (
                      <button
                        type="button"
                        className="group-add icon-btn"
                        title={t('sidebar.newInProject', { name: g.label })}
                        aria-label={t('sidebar.newInProject', { name: g.label })}
                        onClick={() => setCreating({ projectDir: g.dir })}
                      >
                        <Icon name="plus" size={14} />
                      </button>
                    )}
                  </div>
                  {visible(g.rooms, open).map((r) => roomRow(r, g.key))}
                </section>
              );
            })}
        {props.rooms.length === 0 && <div className="sidebar-empty">{t('sidebar.noChats')}</div>}
        {archived.length > 0 && (
          <section className="room-group archived-group">
            <div className="group-head">
              <button
                type="button"
                className="group-toggle"
                aria-expanded={archivedOpen}
                onClick={() => {
                  setArchivedOpen(!archivedOpen);
                  saveJson(ARCHIVED_OPEN_KEY, !archivedOpen);
                }}
              >
                <Icon name={archivedOpen ? 'chevronDown' : 'chevronRight'} size={12} />
                <span className="group-name">{t('sidebar.archived')}</span>
                <span className="group-count">{archived.length}</span>
              </button>
            </div>
            {archivedOpen && archived.map((r) => roomRow(r))}
          </section>
        )}
      </nav>
      <div className="sidebar-foot">
        {remoteHost() ? (
          <button type="button" className="sidebar-settings" onClick={() => remoteHost()?.leave()}>
            <Icon name={remoteHost()?.ownWindow ? 'x' : 'chevronLeft'} />
            {remoteHost()?.ownWindow ? t('common.close') : t('sidebar.computers')}
          </button>
        ) : props.remoteAvailable !== false ? (
          <button type="button" className="sidebar-settings" onClick={props.onOpenRemote}>
            <Icon name="phone" />
            {t('sidebar.remote')}
            {props.remoteOnline > 0 && <span className="remote-online-count">{props.remoteOnline}</span>}
          </button>
        ) : null}
        <button type="button" className="sidebar-settings" onClick={props.onOpenUsage}>
          <Icon name="chart" />
          {t('sidebar.usage')}
        </button>
        <button type="button" className="sidebar-settings" onClick={props.onOpenSettings}>
          <Icon name="gear" />
          {t('sidebar.settings')}
        </button>
      </div>
      {menu && (
        <ContextMenu x={menu.x} y={menu.y} label={t('room.menu', { name: menu.room.name })} items={roomActions(menu.room)} onClose={() => setMenu(null)} />
      )}
      {creating && <NewChatDialog projectDir={creating.projectDir} onCreate={props.onCreate} onClose={() => setCreating(null)} />}
      {deleting && <DeleteRoomDialog room={deleting} onDelete={props.onDelete} onClose={() => setDeleting(null)} />}
      {sharing && <ShareRoomDialog room={sharing} onClose={() => setSharing(null)} />}
      {renaming && (
        <RenameRoomDialog room={renaming} onClose={() => setRenaming(null)} onSave={(name) => props.onUpdate(renaming.id, { name })} />
      )}
      {projectFor && (
        <ProjectDialog
          initial={projectFor.projectDir}
          managedWorkspace={props.rooms.find(r => r.id === projectFor.id)?.managedWorkspace}
          initialExtras={projectFor.extraDirs ?? []}
          onClose={() => setProjectFor(null)}
          onSave={(dir, extraDirs) =>
            props.onUpdate(projectFor.id, {
              ...(dir !== undefined ? { projectDir: dir } : {}),
              // Against the list this dialog showed: another window's change to the others stays (#18858).
              ...(extraDirs ? { extraDirs, ...(dir !== null ? { extraDirsBase: projectFor.extraDirs ?? [] } : {}) } : {}),
            })
          }
        />
      )}
    </aside>
  );
}

const COLLAPSED_KEY = 'ht.sidebar.collapsedProjects';
const ARCHIVED_OPEN_KEY = 'ht.sidebar.archivedOpen';

/** Folded groups are a per-window convenience: storage may be unavailable, then everything starts unfolded. */
function loadJson<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : (JSON.parse(v) as T);
  } catch {
    return fallback;
  }
}

function saveJson(key: string, value: unknown) {
  try {
    localStorage.setItem(key, JSON.stringify(value));
  } catch {
    // Nothing to do: only which groups are folded is lost.
  }
}

function trimSlashes(path: string): string {
  return path.replace(/[\\/]+$/, '');
}

function basenameOf(path: string): string {
  return trimSlashes(path).split(/[\\/]/).pop() || path;
}

interface RoomGroup {
  key: string;
  dir: string | null;
  label: string;
  rooms: Room[];
}

/**
 * Non-archived rooms by project folder (case-insensitive, as Windows paths are), groups by name with the ungrouped
 * ones last; inside a group pinned rooms first, otherwise creation order. Folders with the same name get their parent.
 */
/** `order`: as dragged (#17141); groups and chats not in it come after those in it, in the default order. */
export function groupRooms(rooms: Room[], t: TFunc, order?: SidebarOrder): RoomGroup[] {
  const byKey = new Map<string, RoomGroup>();
  for (const r of rooms) {
    if (r.archived) continue;
    const key = r.projectDir ? trimSlashes(r.projectDir).toLowerCase() : '';
    let g = byKey.get(key);
    if (!g) {
      g = { key, dir: r.projectDir, label: r.projectDir ? basenameOf(r.projectDir) : t('sidebar.ungrouped'), rooms: [] };
      byKey.set(key, g);
    }
    g.rooms.push(r);
  }
  const groups = [...byKey.values()];
  const count = new Map<string, number>();
  for (const g of groups) if (g.dir) count.set(g.label.toLowerCase(), (count.get(g.label.toLowerCase()) ?? 0) + 1);
  for (const g of groups) {
    if (g.dir && (count.get(g.label.toLowerCase()) ?? 0) > 1) {
      const parent = trimSlashes(g.dir).split(/[\\/]/).slice(-2, -1)[0];
      if (parent) g.label = `${parent}/${g.label}`;
    }
  }
  const last = Number.MAX_SAFE_INTEGER;
  const roomAt = new Map((order?.rooms ?? []).map((id, i) => [id, i]));
  for (const g of groups) g.rooms.sort((a, b) => Number(b.pinned) - Number(a.pinned) || (roomAt.get(a.id) ?? last) - (roomAt.get(b.id) ?? last));
  const groupAt = new Map((order?.groups ?? []).map((key, i) => [key, i]));
  groups.sort((a, b) => {
    const ia = groupAt.get(a.key);
    const ib = groupAt.get(b.key);
    if (ia !== undefined || ib !== undefined) return (ia ?? last) - (ib ?? last);
    return a.dir === null ? 1 : b.dir === null ? -1 : a.label.localeCompare(b.label, undefined, { numeric: true, sensitivity: 'base' });
  });
  return groups;
}

function NewChatDialog(props: {
  projectDir: string | null;
  onCreate: (name: string, projectDir: string | null, agentLanguage: AgentLanguage, parallelInFolder: boolean, extraDirs: string[]) => Promise<void>;
  onClose: () => void;
}) {
  const { t, lang } = usePrefs();
  const [name, setName] = useState('');
  // Members reply in the UI language unless the user picks the other one.
  const [agentLang, setAgentLang] = useState<AgentLanguage>(lang === 'en' ? 'en' : 'zh');
  const [dir, setDir] = useState(props.projectDir ?? '');
  const [extras, setExtras] = useState<string[]>([]);
  const [parallel, setParallel] = useState(DEFAULT_ROOM_PARALLEL_IN_FOLDER);
  // Picking a folder names the chat after it, until you type a name of your own.
  const [autoName, setAutoName] = useState(true);
  const pickDir = (value: string) => {
    setDir(value);
    if (autoName && value.trim()) setName(basenameOf(value.trim()).slice(0, 80));
  };
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!name.trim() || busy) return;
    setBusy(true);
    setError(null);
    try {
      await props.onCreate(name.trim(), dir.trim() || null, agentLang, parallel, dir.trim() ? extras.map((d) => d.trim()).filter(Boolean) : []);
      props.onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  }
  return (
    <Dialog
      title={t('newChat.title')}
      busy={busy}
      onClose={props.onClose}
      actions={
        <>
          <button type="button" disabled={busy} onClick={props.onClose}>
            {t('common.cancel')}
          </button>
          <button type="submit" form="new-chat-form" className="primary" disabled={busy || !name.trim()}>
            {t('common.create')}
          </button>
        </>
      }
    >
      <form id="new-chat-form" className="form" onSubmit={(e) => void submit(e)}>
        <div className="field">
          <label className="field-label" htmlFor="new-chat-name">
            {t('newChat.name')}
          </label>
          <input
            id="new-chat-name"
            value={name}
            maxLength={80}
            autoFocus
            onChange={(e) => {
              setName(e.target.value);
              setAutoName(!e.target.value);
            }}
          />
        </div>
        <ProjectFolders mainLabel={`${t('newChat.project')} (${t('common.optional')})`} main={dir} extras={extras} onMain={pickDir} onExtras={setExtras} />
        <div className="field">
          <label className="field-label" htmlFor="new-chat-agent-lang">
            {t('newChat.agentLang')}
          </label>
          <select id="new-chat-agent-lang" value={agentLang} onChange={(e) => setAgentLang(e.target.value === 'en' ? 'en' : 'zh')}>
            <option value="zh">{t('agentLang.zh')}</option>
            <option value="en">{t('agentLang.en')}</option>
          </select>
        </div>
        <label className="check">
          <input type="checkbox" checked={parallel} onChange={(e) => setParallel(e.target.checked)} />
          <span>{t('room.parallelInFolder')}</span>
        </label>
        {error && <div className="error-text">{error}</div>}
      </form>
    </Dialog>
  );
}

function RenameRoomDialog(props: { room: Room; onSave: (name: string) => Promise<void>; onClose: () => void }) {
  const t = useT();
  const [name, setName] = useState(props.room.name);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const value = name.trim();
  async function submit(e: React.FormEvent) {
    e.preventDefault();
    if (!value || busy) return;
    if (value === props.room.name) return props.onClose();
    setBusy(true);
    setError(null);
    try {
      await props.onSave(value);
      props.onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  }
  return (
    <Dialog
      title={t('rename.title')}
      busy={busy}
      onClose={props.onClose}
      actions={
        <>
          <button type="button" disabled={busy} onClick={props.onClose}>
            {t('common.cancel')}
          </button>
          <button type="submit" form="rename-room-form" className="primary" disabled={busy || !value}>
            {t('common.save')}
          </button>
        </>
      }
    >
      <form id="rename-room-form" className="form" onSubmit={(e) => void submit(e)}>
        <div className="field">
          <label className="field-label" htmlFor="rename-room-name">
            {t('newChat.name')}
          </label>
          <input
            id="rename-room-name"
            value={name}
            maxLength={80}
            autoFocus
            onFocus={(e) => e.currentTarget.select()}
            onChange={(e) => setName(e.target.value)}
          />
        </div>
        {error && <div className="error-text">{error}</div>}
      </form>
    </Dialog>
  );
}

/**
 * A chat's project folders: the main one, then one more field each time a folder is added (#18451). The main one is
 * the sidebar group and the members' default folder; the others are given to the members too.
 */
function ProjectFolders(props: { mainLabel: string; main: string; extras: string[]; onMain: (dir: string) => void; onExtras: (dirs: string[]) => void }) {
  const t = useT();
  // Each folder added, and one empty field for the next (after the main one only).
  const filled = props.extras.filter((d, i) => d.trim() || i < props.extras.length - 1);
  const full = filled.filter((d) => d.trim()).length >= ROOM_EXTRA_DIRS_MAX;
  const shown = !props.main.trim() ? [] : (filled.length && !filled[filled.length - 1]!.trim()) || full ? filled : [...filled, ''];
  const set = (i: number, value: string) => props.onExtras(shown.map((d, j) => (j === i ? value : d)));
  return (
    <>
      <WorkspacePicker label={props.mainLabel} value={props.main} onChange={props.onMain} onRemove={shown.length ? null : undefined} />
      {shown.map((dir, i) => (
        <WorkspacePicker
          key={i}
          label={t('project.more', { n: i + 2 })}
          value={dir}
          onChange={(value) => set(i, value)}
          onRemove={dir.trim() ? () => props.onExtras(shown.filter((_, j) => j !== i)) : null}
        />
      ))}
    </>
  );
}

/**
 * `dir` undefined: the main folder was not changed here; `extraDirs` undefined: nor the others (changes made meanwhile in
 * another window stay).
 */
function ProjectDialog(props: { initial: string | null; managedWorkspace?: string; initialExtras: string[]; onSave: (dir: string | null | undefined, extraDirs?: string[]) => Promise<void>; onClose: () => void }) {
  const t = useT();
  const openFolder = remoteHost() ? undefined : window.harnessDesktop?.localFile;
  const [dir, setDir] = useState(props.initial ?? '');
  const [extras, setExtras] = useState<string[]>(props.initialExtras);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  async function save(value: string | null) {
    setBusy(true);
    setError(null);
    try {
      const others = extras.map((d) => d.trim()).filter(Boolean);
      // Each sent only when changed here: another window's change stays (#18626, #18858). No main folder: none.
      const main = value === null ? null : value === (props.initial ?? '') ? undefined : value;
      const changed = JSON.stringify(others) === JSON.stringify(props.initialExtras) ? undefined : others;
      if (main === undefined && changed === undefined) return props.onClose();
      await props.onSave(main, value === null ? [] : changed);
      props.onClose();
    } catch (e) {
      setError(errorText(e));
      setBusy(false);
    }
  }
  return (
    <Dialog
      title={t('project.title')}
      busy={busy}
      onClose={props.onClose}
      actions={
        <>
          {props.initial && (
            <button type="button" className="push-left" disabled={busy} onClick={() => void save(null)}>
              {t('project.none')}
            </button>
          )}
          <button type="button" disabled={busy} onClick={props.onClose}>
            {t('common.cancel')}
          </button>
          <button type="submit" form="project-form" className="primary" disabled={busy || !dir.trim()}>
            {t('common.save')}
          </button>
        </>
      }
    >
      <form
        id="project-form"
        className="form"
        onSubmit={(e) => {
          e.preventDefault();
          if (!busy && dir.trim()) void save(dir.trim());
        }}
      >
        <ProjectFolders mainLabel={t('project.title')} main={dir} extras={extras} onMain={setDir} onExtras={setExtras} />
        {props.managedWorkspace && (
          <div className="field">
            <span className="field-label">{t('project.managedWorkspace')}</span>
            <span className="mono">{props.managedWorkspace}</span>
            {openFolder
              ? <button type="button" onClick={async () => {
                  try {
                    const result = await openFolder('open', props.managedWorkspace!);
                    if (!result.ok) setError(t('project.openFailed'));
                  } catch (e) { setError(errorText(e)); }
                }}>{t('project.openFolder')}</button>
              : <CopyButton text={() => props.managedWorkspace!} className="icon-btn" label="project.copyFolder" />}
          </div>
        )}
        {(props.initial || dir.trim()) && <p className="hint">{t('project.switchSessions')}</p>}
        {error && <div className="error-text">{error}</div>}
      </form>
    </Dialog>
  );
}

function DeleteRoomDialog(props: { room: Room; onDelete: (roomId: string) => Promise<void>; onClose: () => void }) {
  const t = useT();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  async function confirm() {
    setBusy(true);
    setError(null);
    try {
      await props.onDelete(props.room.id);
      props.onClose();
    } catch (e) {
      setError(errorText(e));
      setRunning(e instanceof ApiError && e.status === 409);
      setBusy(false);
    }
  }
  async function interrupt() {
    setBusy(true);
    try {
      await api.interruptRoom(props.room.id);
      setError(null);
      setRunning(false);
    } catch (e) {
      setError(errorText(e));
    }
    setBusy(false);
  }
  return (
    <Dialog
      alert
      title={t('deleteRoom.title', { name: props.room.name })}
      busy={busy}
      onClose={props.onClose}
      actions={
        <>
          <button type="button" disabled={busy} onClick={props.onClose} autoFocus>
            {t('common.cancel')}
          </button>
          {running && (
            <button type="button" disabled={busy} onClick={() => void interrupt()}>
              {t('members.stop')}
            </button>
          )}
          <button type="button" className="danger" disabled={busy} onClick={() => void confirm()}>
            {busy ? t('common.deleting') : t('common.delete')}
          </button>
        </>
      }
    >
      <p>{t('deleteRoom.body')}</p>
      {error && <div className="error-text">{error}</div>}
    </Dialog>
  );
}

const SHARE_DAYS = [1, 3, 7, 14, 30];

/** Share-server refusals in the UI language (the server's own text otherwise). */
function shareError(t: TFunc, err: unknown): string {
  const status = err instanceof ApiError ? err.status : 0;
  if (status === 429) return t('share.errRate');
  if (status === 503 || status === 507) return t('share.errFull');
  if (status === 413) return t('share.errLarge');
  if (status === 502) return t('share.errOffline');
  return errorText(err);
}

/**
 * Share chat: its history as one web page that shows only these messages (share-export.tsx), saved as a file or put on
 * the relay as a link that expires (at most 30 days; the key stays in the link).
 */
function ShareRoomDialog({ room, onClose }: { room: Room; onClose: () => void }) {
  const { t, lang } = usePrefs();
  const locale = lang === 'zh' ? 'zh-CN' : 'en-US';
  const [details, setDetails] = useState(false);
  const [images, setImages] = useState(true);
  const [days, setDays] = useState(7);
  const [busy, setBusy] = useState<'save' | 'link' | 'revoke' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [linksAvailable, setLinksAvailable] = useState(false);
  const [links, setLinks] = useState<ShareLink[]>([]);
  const [made, setMade] = useState<ShareLink | null>(null);
  const [revoking, setRevoking] = useState<ShareLink | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);
  useEffect(() => {
    const ac = new AbortController();
    api.shareLinks(room.id, ac.signal).then((r) => {
      setLinksAvailable(r.available);
      setLinks(r.links);
    }, () => {});
    return () => ac.abort();
  }, [room.id]);
  async function makeLink() {
    setBusy('link');
    setError(null);
    abort.current = new AbortController();
    const signal = abort.current.signal;
    try {
      const { readShareSource, sealSharePage } = await import('../share-export.tsx');
      const sealed = await sealSharePage(await readShareSource(room, signal), { details, images }, lang === 'en' ? 'en' : 'zh', signal);
      const link = await api.createShare({ roomId: room.id, days, key: sealed.key, messages: sealed.count, skipped: sealed.skipped, bytes: sealed.bytes }, signal);
      setMade(link);
      setLinks((l) => [link, ...l.filter((x) => x.id !== link.id)]);
    } catch (err) {
      if (!signal.aborted) setError(shareError(t, err));
    }
    if (!signal.aborted) setBusy(null);
  }
  async function revoke(link: ShareLink) {
    setBusy('revoke');
    setError(null);
    try {
      await api.deleteShare(link.id);
      setLinks((l) => l.filter((x) => x.id !== link.id));
      if (made?.id === link.id) setMade(null);
    } catch (err) {
      setError(shareError(t, err));
    }
    setRevoking(null);
    setBusy(null);
  }
  async function save() {
    setBusy('save');
    setError(null);
    abort.current = new AbortController();
    try {
      const { shareRoomHtml, shareFileName } = await import('../share-export.tsx');
      const { html } = await shareRoomHtml(room, { details, images }, lang === 'en' ? 'en' : 'zh', abort.current.signal);
      const url = URL.createObjectURL(new Blob([html], { type: 'text/html;charset=utf-8' }));
      const a = document.createElement('a');
      a.href = url;
      a.download = shareFileName(room);
      document.body.append(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
      onClose();
    } catch (err) {
      if (!abort.current?.signal.aborted) setError(errorText(err));
      setBusy(null);
    }
  }
  return (
    <Dialog
      title={t('share.title')}
      busy={!!busy}
      onClose={onClose}
      actions={
        <>
          <button type="button" onClick={onClose}>{t('common.cancel')}</button>
          <button type="button" className={linksAvailable ? undefined : 'primary'} disabled={!!busy} onClick={() => void save()}>{t('share.save')}</button>
          {linksAvailable && (
            <button type="button" className="primary" disabled={!!busy} onClick={() => void makeLink()}>
              {busy === 'link' ? t('share.creating') : t('share.create')}
            </button>
          )}
        </>
      }
    >
      <div className="form">
        <label className="check">
          <input type="checkbox" checked={details} disabled={!!busy} onChange={(e) => setDetails(e.target.checked)} />
          {t('share.details')}
        </label>
        <label className="check">
          <input type="checkbox" checked={images} disabled={!!busy} onChange={(e) => setImages(e.target.checked)} />
          {t('share.images')}
        </label>
        {linksAvailable && (
          <label className="field">
            <span className="field-label">{t('share.expiry')}</span>
            <select value={days} disabled={!!busy} onChange={(e) => setDays(Number(e.target.value))}>
              {SHARE_DAYS.map((d) => (
                <option key={d} value={d}>{d === 1 ? t('share.day') : t('share.days', { n: d })}</option>
              ))}
            </select>
          </label>
        )}
        {made && (
          <div className="input-group share-made">
            <input readOnly value={made.link} onFocus={(e) => e.currentTarget.select()} aria-label={t('share.copy')} />
            <CopyButton text={() => made.link} className="icon-btn" label="share.copy" />
          </div>
        )}
        {error && <div className="error-text" role="alert">{error}</div>}
        {linksAvailable && links.length > 0 && (
          <div className="field remote-devices">
            <span className="field-label">{t('share.links')}</span>
            <ul>
              {links.map((l) => (
                <li key={l.id}>
                  <div className="remote-device-text">
                    <div className="remote-device-name">{t('share.expires', { time: formatTime(l.expiresAt, locale) })}</div>
                    <div className="remote-device-state">
                      {formatTime(l.createdAt, locale)} · {l.skipped ? t('share.countSkipped', { n: l.messages, skipped: l.skipped }) : t('share.count', { n: l.messages })}
                    </div>
                  </div>
                  <CopyButton text={() => l.link} className="icon-btn" label="share.copy" />
                  <button type="button" className="remote-row-action" disabled={!!busy} onClick={() => setRevoking(l)}>
                    {t('share.revoke')}
                  </button>
                </li>
              ))}
            </ul>
          </div>
        )}
      </div>
      {revoking && (
        <Dialog
          title={t('share.revokeTitle')}
          alert
          busy={busy === 'revoke'}
          onClose={() => setRevoking(null)}
          actions={
            <>
              <button type="button" disabled={busy === 'revoke'} onClick={() => setRevoking(null)}>{t('common.cancel')}</button>
              <button type="button" className="danger" disabled={busy === 'revoke'} onClick={() => void revoke(revoking)}>{t('share.revoke')}</button>
            </>
          }
        />
      )}
    </Dialog>
  );
}
