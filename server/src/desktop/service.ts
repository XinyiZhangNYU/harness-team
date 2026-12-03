import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { localized } from '../../../shared/notices.ts';
import type { AgentLanguage, ApprovalDecision, DesktopSettingsResponse } from '../../../shared/protocol.ts';
import { denyText } from '../adapters/types.ts';
import { CuaDriverClient, type CuaDriverDetection, type CuaToolResult, cuaDriverEnv, detectCuaDriver } from './driver.ts';
import type { DesktopSettingsFile } from './settings.ts';

/**
 * Harness Team's desktop control (#25063, #25124, #25789): members operate Windows apps on this computer through Cua
 * Driver. Harness Team stands between the member and the driver; Cua itself has no per-window allow list, so every rule
 * here is enforced before a call reaches it:
 *
 * - The driver's own capabilities under Harness Team's names, except running scripts, changing the driver's settings,
 *   its browser tools and installing or updating software (#25789).
 * - Never Harness Team's own windows (a member could approve its own cards) and never web browsers (Harness Team's
 *   browser is for the web; a browser could also show Harness Team).
 * - Each app asks once in the chat: for this turn, this session, or always (kept in the settings). Terminals, system
 *   settings, password managers and the like ask in every turn and are never remembered.
 * - What reaches beyond one approved window asks once like an app, and is remembered the same way (#25819): the whole
 *   screen, reading or writing the clipboard, recording, opening URLs (each on its own), ending an app's process (per
 *   app), starting a program by path or with arguments (per exact command line).
 * - Steps run in the background (no raised window, no real mouse or keyboard). A foreground step (raising a window, the
 *   real pointer, opening an app) asks each time unless DesktopSettings.allowForeground.
 * - One member per window at a time; element tokens only from a read of that window by that member.
 */

export type DesktopToolName = (typeof DESKTOP_TOOLS)[number]['name'];

export interface DesktopCard {
  name: string;
  title: string;
  detail: string;
  reason: string;
  options: ApprovalDecision[];
}

export interface DesktopCallContext {
  /** `${agentId}:${roomId}` */
  member: string;
  lang: AgentLanguage;
  /** The member's turn the call belongs to. */
  turn: AbortSignal;
  /** This call (the client gave up, the turn was stopped). */
  signal: AbortSignal;
  /** Asks in the member's turn; `signal` ends the question (the call ended, the user stopped desktop control). */
  ask(card: DesktopCard, signal?: AbortSignal): Promise<ApprovalDecision | 'cancelled' | 'noTurn'>;
}

export interface DesktopResult {
  content: object[];
  isError: boolean;
}

export interface DesktopServiceOptions {
  settings: DesktopSettingsFile;
  /** The driver's own files (its config and logs): under Harness Team's data folder. */
  home: string;
  /** Where recordings go (one folder per member and recording). */
  recordingsDir: string;
  env: () => NodeJS.ProcessEnv;
  /** Processes whose windows are Harness Team's own (this Core and the desktop app around it). */
  ownPids: () => Set<number>;
  /** Whether `turn` is still the member's running turn. */
  turnRunning: (member: string, turn: AbortSignal) => boolean;
  /** Tests: finds the driver instead of looking on this computer. */
  detect?: () => Promise<CuaDriverDetection>;
  killTree?: (pid: number) => void;
  idleMs?: number;
  callTimeoutMs?: number;
  /** Tests: how long a driver detection is kept (60 s). */
  detectTtlMs?: number;
  /** Whether any member's desktop step is under way (the app shows Stop, the desktop shell listens for its key). */
  onBusy?: (busy: boolean) => void;
}

interface WindowInfo {
  pid: number;
  window_id: number;
  app_name: string;
  title: string;
  minimized?: boolean;
  is_on_screen?: boolean;
}

interface App {
  key: string;
  label: string;
  sensitive: boolean;
}

const t = (lang: AgentLanguage, zh: string, en: string) => (lang === 'en' ? en : zh);

/** Web browsers: Harness Team's browser is for the web, and a browser tab could be Harness Team itself. */
const BROWSERS = new Set([
  'chrome.exe', 'msedge.exe', 'firefox.exe', 'brave.exe', 'opera.exe', 'opera_gx.exe', 'vivaldi.exe', 'arc.exe', 'iexplore.exe',
  'chromium.exe', 'librewolf.exe', 'waterfox.exe', 'floorp.exe', 'thorium.exe', 'whale.exe', 'yandex.exe', 'zen.exe',
  '360se.exe', '360chrome.exe', 'qqbrowser.exe', 'sogouexplorer.exe', '2345explorer.exe', 'liebao.exe', 'maxthon.exe', 'ucbrowser.exe',
]);
const BROWSER_NAMES = /^(google\s*)?chrome$|^(microsoft\s*)?edge$|^msedge$|^firefox$|^brave$|^opera( gx)?$|^vivaldi$|^arc$|^internet explorer$|^chromium$/i;

/** Apps that ask in every turn and are never remembered: what they can do reaches far beyond one window. */
const SENSITIVE = new Set([
  'cmd.exe', 'powershell.exe', 'pwsh.exe', 'windowsterminal.exe', 'wt.exe', 'openconsole.exe', 'conhost.exe', 'bash.exe', 'wsl.exe', 'mintty.exe',
  'regedit.exe', 'mmc.exe', 'taskmgr.exe', 'control.exe', 'systemsettings.exe', 'msiexec.exe', 'gpedit.exe', 'services.exe',
  'keepass.exe', 'keepassxc.exe', '1password.exe', 'bitwarden.exe', 'lastpass.exe', 'dashlane.exe', 'enpass.exe', 'roboform.exe',
  'credentialuibroker.exe', 'consent.exe',
  // File Explorer: its address bar and Run box start any program (#26515).
  'explorer.exe',
]);
const SENSITIVE_UWP = /^(settings|设置|設定|windows security|windows 安全中心|windows セキュリティ)$/i;
/** Processes that host many windows or the desktop itself: ending one closes far more than the window shown. */
const SHARED_HOSTS = new Set(['explorer.exe', 'applicationframehost.exe', 'dwm.exe', 'csrss.exe', 'winlogon.exe', 'svchost.exe', 'sihost.exe', 'textinputhost.exe', 'shellexperiencehost.exe', 'startmenuexperiencehost.exe', 'searchhost.exe']);

/** Harness Team's own windows (the desktop app; a dev build runs in Electron with the same title). */
const OWN_TITLE = /^harness team$/i;
const OWN_APP = /^harness team(\.exe)?$/i;
/** The driver's own windows (its cursor overlay). */
const DRIVER_APP = /^cua-(driver|cursor-theme)[\w-]*\.exe$/i;

const TOKEN = /^(s[0-9a-f]{8}):[0-9]+$/;

/** What an app is, for approvals: the program, or for packaged (UWP) apps, which all run in one frame host, the window. */
export function desktopApp(w: Pick<WindowInfo, 'app_name' | 'title'>): App {
  const exe = w.app_name.toLowerCase();
  if (exe === 'applicationframehost.exe') {
    const title = w.title.trim();
    return { key: `uwp:${title.toLowerCase()}`, label: title || w.app_name, sensitive: SENSITIVE_UWP.test(title) };
  }
  return { key: exe, label: w.app_name.replace(/\.exe$/i, ''), sensitive: SENSITIVE.has(exe) };
}

/** Why a window may not be operated at all (null: it may, with approval). */
export function desktopRefusal(w: Pick<WindowInfo, 'pid' | 'app_name' | 'title'>, ownPids: Set<number>, lang: AgentLanguage): string | null {
  if (ownPids.has(w.pid) || OWN_APP.test(w.app_name) || OWN_TITLE.test(w.title.trim()) || DRIVER_APP.test(w.app_name)) {
    return t(lang, '不能操作 Harness Team 自己的窗口', 'Harness Team’s own windows cannot be operated');
  }
  if (BROWSERS.has(w.app_name.toLowerCase())) {
    return t(lang, '不能操作浏览器窗口：网页请用 Harness Team 的浏览器', 'Browser windows cannot be operated: use Harness Team’s browser for the web');
  }
  return null;
}

const windowId = { type: 'integer', description: 'window_id from desktop_list_windows' };
const element = { type: 'string', description: 'Element token from desktop_window_state, like "s0000002a:11" (row [11] of snapshot s0000002a)' };
const foreground = {
  type: 'boolean',
  description:
    'Only when a background step failed with background_unavailable: raise the window and use the real mouse and keyboard for this step. It may wait for the user’s approval.',
};
const num = { type: 'number' };
const modifiers = { type: 'array', items: { type: 'string', enum: ['ctrl', 'shift', 'alt', 'win'] } };
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false });

/** The tools members get. `steps` runs several of the others in one call. */
export const DESKTOP_TOOLS = [
  {
    name: 'desktop_list_windows',
    description: 'List the windows open on this computer (app, title, window_id). Browser and Harness Team windows are marked as not available.',
    inputSchema: obj({ app: { type: 'string', description: 'Only windows of apps whose name contains this text' } }),
  },
  {
    name: 'desktop_list_apps',
    description: 'List the apps on this computer, running or installed, with their names for desktop_open_app.',
    inputSchema: obj({}),
  },
  {
    name: 'desktop_open_app',
    description:
      'Open an app by its name (as in the Start menu, e.g. "Calculator"), or a program by its full path with arguments, or URLs in the default browser. Windows may bring a starting app to the front, so this is a foreground step and may wait for the user’s approval; prefer a window that is already open. A path or arguments are approved per exact command line.',
    inputSchema: obj({
      name: { type: 'string', description: 'App name' },
      path: { type: 'string', description: 'Full path to an executable' },
      arguments: { type: 'array', items: { type: 'string' }, description: 'Command-line arguments for path or name' },
      urls: { type: 'array', items: { type: 'string' }, description: 'URLs to open in the default browser' },
    }),
  },
  {
    name: 'desktop_window_state',
    description:
      'Read one window: its controls as rows with element tokens, and a screenshot of that window only. Read again after acting; tokens of older reads go stale. The window must not be minimized.',
    inputSchema: obj(
      {
        window_id: windowId,
        query: { type: 'string', description: 'Only rows whose text contains this (a|b matches either), plus their parents' },
        screenshot: { type: 'boolean', description: 'Include the screenshot (default true)' },
        max_elements: { type: 'integer', minimum: 20, maximum: 1000, description: 'How many controls to read at most (default 250)' },
      },
      ['window_id'],
    ),
  },
  {
    name: 'desktop_zoom',
    description: 'A region of the window’s last screenshot (read it with desktop_window_state first, screenshot on) at full resolution, to read small text or icons. Corners in the screenshot’s pixels.',
    inputSchema: obj({ window_id: windowId, x1: num, y1: num, x2: num, y2: num }, ['window_id', 'x1', 'y1', 'x2', 'y2']),
  },
  {
    name: 'desktop_verify',
    description: 'Check the window against up to eight predicates (the driver’s verify_state; see desktop_guide), optionally waiting until they hold.',
    inputSchema: obj(
      {
        window_id: windowId,
        expect: { type: 'array', minItems: 1, maxItems: 8, items: { type: 'object' } },
        timeout_ms: { type: 'integer', minimum: 0, maximum: 30000 },
        stable_samples: { type: 'integer', minimum: 1, maximum: 20 },
      },
      ['window_id', 'expect'],
    ),
  },
  {
    name: 'desktop_window_info',
    description: 'Diagnostics of the window’s process: its windows, their classes and the focused control.',
    inputSchema: obj({ window_id: windowId }, ['window_id']),
  },
  {
    name: 'desktop_click',
    description:
      'Click an element (element token) or a point in the window’s screenshot (x, y in its pixels). For a button that opens a modal dialog, use desktop_press_key space on its element: a click returns only when the dialog closes.',
    inputSchema: obj(
      {
        window_id: windowId,
        element,
        x: num,
        y: num,
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        count: { type: 'integer', minimum: 1, maximum: 3, description: '2 = double click, 3 = triple click' },
        modifiers,
        foreground,
      },
      ['window_id'],
    ),
  },
  {
    name: 'desktop_drag',
    description:
      'Press, drag and release from one point to another of the window’s screenshot (its pixels). A drag can bring the window to the front, so it is a foreground step. For a slider, prefer desktop_press_key on its element (left/right, home/end, pageup/pagedown).',
    inputSchema: obj(
      {
        window_id: windowId,
        from_x: num,
        from_y: num,
        to_x: num,
        to_y: num,
        button: { type: 'string', enum: ['left', 'right', 'middle'] },
        modifiers,
        duration_ms: { type: 'integer', minimum: 50, maximum: 10000 },
        foreground,
      },
      ['window_id', 'from_x', 'from_y', 'to_x', 'to_y'],
    ),
  },
  {
    name: 'desktop_type',
    description: 'Type text into the window’s focused field, or into an element (element token).',
    inputSchema: obj({ window_id: windowId, text: { type: 'string' }, element, foreground }, ['window_id', 'text']),
  },
  {
    name: 'desktop_set_value',
    description: 'Set an element’s value directly without typing (text fields; some sliders ignore it: use desktop_press_key on them).',
    inputSchema: obj({ window_id: windowId, element, value: { type: 'string' } }, ['window_id', 'element', 'value']),
  },
  {
    name: 'desktop_press_key',
    description: 'Press a key in the window, optionally with modifiers, e.g. key "s" with modifiers ["ctrl"].',
    inputSchema: obj(
      {
        window_id: windowId,
        key: { type: 'string', description: 'return, tab, escape, up, down, left, right, space, delete, home, end, pageup, pagedown, f1-f12, a letter or a digit' },
        modifiers,
        element,
        foreground,
      },
      ['window_id', 'key'],
    ),
  },
  {
    name: 'desktop_scroll',
    description: 'Scroll the window, or an element.',
    inputSchema: obj(
      {
        window_id: windowId,
        direction: { type: 'string', enum: ['up', 'down', 'left', 'right'] },
        amount: { type: 'integer', minimum: 1, maximum: 50 },
        by: { type: 'string', enum: ['line', 'page'] },
        element,
        foreground,
      },
      ['window_id', 'direction'],
    ),
  },
  {
    name: 'desktop_menu',
    description: 'Choose an item of the window’s menu bar by its labels, e.g. ["File", "Save As..."].',
    inputSchema: obj({ window_id: windowId, path: { type: 'array', minItems: 1, maxItems: 16, items: { type: 'string' } }, foreground }, ['window_id', 'path']),
  },
  {
    name: 'desktop_move_window',
    description: 'Move and resize the window (desktop coordinates as in desktop_list_windows bounds).',
    inputSchema: obj({ window_id: windowId, x: num, y: num, width: num, height: num }, ['window_id', 'x', 'y', 'width', 'height']),
  },
  {
    name: 'desktop_bring_to_front',
    description: 'Bring the window to the front. A foreground step: it may wait for the user’s approval.',
    inputSchema: obj({ window_id: windowId }, ['window_id']),
  },
  {
    name: 'desktop_move_cursor',
    description:
      'Move the member’s own cursor overlay in a window (x, y in its screenshot pixels; the real pointer stays). With real: true, move the user’s real mouse pointer to screen coordinates instead (a foreground step).',
    inputSchema: obj({ window_id: windowId, x: num, y: num, real: { type: 'boolean' } }, ['x', 'y']),
  },
  {
    name: 'desktop_close_app',
    description: 'End the process that owns the window, when closing it normally does not work. Only for an app opened with desktop_open_app. Asked once per app.',
    inputSchema: obj({ window_id: windowId }, ['window_id']),
  },
  {
    name: 'desktop_screenshot',
    description: 'A screenshot of the whole screen (everything on it, not only approved apps). Asked once, like an app.',
    inputSchema: obj({ max_image_dimension: { type: 'integer', minimum: 200, maximum: 4096 } }),
  },
  {
    name: 'desktop_clipboard_read',
    description: 'Read the clipboard’s text. Asked once, like an app.',
    inputSchema: obj({}),
  },
  {
    name: 'desktop_clipboard_write',
    description: 'Put text, an image file or a file on the clipboard. Asked once, like an app.',
    inputSchema: obj({ text: { type: 'string' }, image_path: { type: 'string' }, file_path: { type: 'string' } }),
  },
  {
    name: 'desktop_recording',
    description: 'Record this member’s steps (screenshots and actions) into Harness Team’s data folder: start (asked once, like an app), stop, or state.',
    inputSchema: obj({ action: { type: 'string', enum: ['start', 'stop', 'state'] }, video: { type: 'boolean', description: 'Also record the main display as a video' } }, ['action']),
  },
  {
    name: 'desktop_screen_info',
    description: 'The main display’s size and scale, and where the real mouse pointer is.',
    inputSchema: obj({}),
  },
  {
    name: 'desktop_guide',
    description: 'The driver’s guide: overview, drag, permissions, batching, menus (omit the topic to list them).',
    inputSchema: obj({ topic: { type: 'string' } }),
  },
  {
    name: 'desktop_diagnostics',
    description: 'The driver’s health report (permissions, capture, input).',
    inputSchema: obj({}),
  },
  {
    name: 'desktop_steps',
    description: 'Run up to 20 of these tools in order in one call, stopping at the first that fails: [{tool, args}, ...]. Each step is checked and approved as on its own.',
    inputSchema: obj({ steps: { type: 'array', minItems: 1, maxItems: 20, items: obj({ tool: { type: 'string' }, args: { type: 'object' } }, ['tool']) } }, ['steps']),
  },
] as const satisfies readonly { name: `desktop_${string}`; description: string; inputSchema: object }[];

const TOOL_NAMES = new Set<string>(DESKTOP_TOOLS.map((x) => x.name));
export const isDesktopTool = (name: string): name is DesktopToolName => TOOL_NAMES.has(name);

/** The driver's own tool names in its texts, as members know them here. */
const RENAMES: [RegExp, string][] = [
  [/\bget_window_state\b/g, 'desktop_window_state'],
  [/\blist_windows\b/g, 'desktop_list_windows'],
  [/\blist_apps\b/g, 'desktop_list_apps'],
  [/\blaunch_app\b/g, 'desktop_open_app'],
  [/\btype_text\b/g, 'desktop_type'],
  [/\bset_value\b/g, 'desktop_set_value'],
  [/\bpress_key\b/g, 'desktop_press_key'],
  [/\bhotkey\b/g, 'desktop_press_key'],
  [/\binvoke_menu\b/g, 'desktop_menu'],
  [/\bset_window_frame\b/g, 'desktop_move_window'],
  [/\bbring_to_front\b/g, 'desktop_bring_to_front'],
  [/\bverify_state\b/g, 'desktop_verify'],
  [/\bkill_app\b/g, 'desktop_close_app'],
  [/\bget_desktop_state\b/g, 'desktop_screenshot'],
  [/\bmove_cursor\b/g, 'desktop_move_cursor'],
  [/delivery_mode\s*[:=]\s*["']?foreground["']?/g, 'foreground: true'],
];
const renamed = (s: string) => RENAMES.reduce((acc, [re, to]) => acc.replace(re, to), s);

export class DesktopService {
  private readonly opts: DesktopServiceOptions;
  private detection: { at: number; value: Promise<CuaDriverDetection> } | null = null;
  private client: CuaDriverClient | null = null;
  /** The driver being started, and how many Stops there had been when it began (a start before a Stop is not shared). */
  private starting: { promise: Promise<CuaDriverClient>; stops: number } | null = null;
  /** The process being started (not answering yet): a Stop ends it too. */
  private startingClient: CuaDriverClient | null = null;
  /** The driver's one recording: whose, in which turn (stopped when that turn ends); `starting` while the driver starts it. */
  private recording: { member: string; turn: AbortSignal; starting?: boolean } | null = null;
  /** Members whose recording ended without them (the driver was ended for another member's stop): told on their next call. */
  private readonly recordingLost = new Set<string>();
  /** Recordings being stopped after their turn: desktop control stays under way until the driver confirms (#26558). */
  private stoppingRecordings = 0;
  /** Counts the user's Stops: a driver whose start began before one is not started (#26598). */
  private stops = 0;
  private queue: Promise<unknown> = Promise.resolve();
  private idleTimer: NodeJS.Timeout | null = null;
  private closed = false;
  /** Per member: apps allowed for the session, and for the turn that is running. */
  private readonly grants = new Map<string, { session: Set<string>; turn: AbortSignal | null; turnApps: Set<string> }>();
  /** window_id -> the member operating it and in which turn. */
  private readonly locks = new Map<number, { member: string; turn: AbortSignal }>();
  /** snapshot id -> the window and member it was read for (element tokens are checked against it). */
  private readonly snapshots = new Map<string, { window: number; member: string }>();
  /** `${member}:${window}` -> size of the last screenshot of that window the member read (coordinates are checked against it). */
  private readonly shots = new Map<string, { width: number; height: number }>();
  /** Processes started through desktop_open_app: the driver ends only processes it started itself. */
  private readonly launched = new Set<number>();
  /** Calls under way (stopping ends them), and the turns the user stopped desktop control in. */
  private readonly active = new Set<{ abort: AbortController; member: string; turn: AbortSignal }>();
  private readonly stoppedTurns = new WeakSet<AbortSignal>();
  /**
   * Turns that used desktop control and still run (#26122): desktop control counts as under way for the whole turn, also
   * while the member thinks between steps, so the stop overlay and Esc stay up until the turn ends or is stopped.
   */
  private readonly engaged = new Map<AbortSignal, string>();
  private engagedTimer: ReturnType<typeof setInterval> | null = null;
  private busy = false;

  constructor(opts: DesktopServiceOptions) {
    this.opts = opts;
  }

  /** What the settings show: the driver found and why members cannot use it (detected again after a minute). */
  async status(refresh = false): Promise<Pick<DesktopSettingsResponse, 'driver' | 'unavailable'>> {
    const d = await this.detect(refresh);
    return d.launch ? { driver: { path: d.launch.path, version: d.launch.version }, unavailable: null } : { driver: null, unavailable: d.problem };
  }

  private detect(refresh = false): Promise<CuaDriverDetection> {
    if (!refresh && this.detection && Date.now() - this.detection.at < (this.opts.detectTtlMs ?? 60_000)) return this.detection.value;
    const value = this.opts.detect ? this.opts.detect() : detectCuaDriver(this.opts.env(), this.opts.home);
    this.detection = { at: Date.now(), value };
    return value;
  }

  /** Forgets what the member was allowed and lets go of its windows (it left the chat, the setting was turned off). */
  release(agentId: string | null, roomId: string | null): void {
    const match = (member: string) => {
      const [a, r] = member.split(':');
      return (agentId === null || a === agentId) && (roomId === null || r === roomId);
    };
    for (const k of [...this.grants.keys()]) if (match(k)) this.grants.delete(k);
    for (const [w, l] of [...this.locks]) if (match(l.member)) this.locks.delete(w);
    for (const [s, v] of [...this.snapshots]) if (match(v.member)) this.snapshots.delete(s);
    for (const k of [...this.shots.keys()]) if (match(k.slice(0, k.lastIndexOf(':')))) this.shots.delete(k);
    if (this.recording && match(this.recording.member)) this.stopRecording();
  }

  /** Whether members operate this computer now (for a page that connects meanwhile). */
  get isBusy(): boolean {
    return this.busy;
  }

  /** Ends the driver at once (an action in progress ends with it, and a recording); the next call starts a new one. */
  private endDriver() {
    const c = this.client;
    const recorded = !!this.recording;
    this.client = null;
    this.snapshots.clear();
    this.dropRecording();
    c?.kill(this.opts.killTree);
    this.startingClient?.kill(this.opts.killTree);
    // Its recording goes on until the process has exited (not instant on Windows): still under way till then (#26643).
    if (c && recorded) this.underWayUntilGone(c);
  }

  /** Desktop control counts as under way until this ended driver's process has exited (see untilGone). */
  private underWayUntilGone(c: CuaDriverClient): Promise<void> {
    this.stoppingRecordings += 1;
    return this.untilGone(c).finally(() => {
      this.stoppingRecordings -= 1;
      this.setBusy();
    });
  }

  /**
   * Waits until an ended driver's process has exited, ending it again every 10 s while it has not: whatever it
   * recorded is not shown as over before it is (the user's decision on #26713).
   */
  private async untilGone(c: CuaDriverClient): Promise<void> {
    for (;;) {
      const exited = await Promise.race([c.gone.then(() => true), new Promise<boolean>((done) => setTimeout(() => done(false), 10_000).unref?.())]);
      if (exited || this.closed) return;
      c.kill(this.opts.killTree);
    }
  }

  /** The driver is gone with the recording: a member whose turn still runs is told on its next call. */
  private dropRecording() {
    const r = this.recording;
    this.recording = null;
    if (r && this.opts.turnRunning(r.member, r.turn) && !this.stoppedTurns.has(r.turn)) this.recordingLost.add(r.member);
  }

  /**
   * The recording's turn ended or the member left: the driver stops it. If the driver does not confirm, it is ended, so
   * nothing goes on recording once Harness Team shows desktop control as over (#26502).
   */
  private stopRecording() {
    const r = this.recording;
    this.recording = null;
    const c = this.client;
    if (!r || !c?.alive) return;
    this.stoppingRecordings += 1;
    void this.serialize(async () => {
      // Only to the driver that records: one ended meanwhile (a Stop) took the recording with it, and no new one is
      // started for this (#26598); under way until that process has exited (#26643).
      if (this.client !== c || !c.alive) return void (await this.untilGone(c));
      let confirmed = false;
      try {
        confirmed = !(await c.callTool('stop_recording', { session: this.session(r.member) }, this.opts.callTimeoutMs ?? 60_000)).isError;
      } catch {
        // not confirmed
      }
      if (confirmed) return;
      // Not confirmed: the driver is ended, and desktop control counts as under way until its process has exited (#26598,
      // #26713).
      if (this.client === c) this.endDriver();
      await this.untilGone(c);
    })
      .catch(() => {})
      .finally(() => {
        this.stoppingRecordings -= 1;
        this.setBusy();
        this.touch();
      });
  }

  async close(): Promise<void> {
    this.closed = true;
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.engaged.clear();
    this.setBusy();
    const c = this.client;
    this.client = null;
    await c?.close(this.opts.killTree);
  }

  async call(outer: DesktopCallContext, name: string, raw: unknown): Promise<DesktopResult> {
    const fail = (message: string): DesktopResult => ({ content: [{ type: 'text', text: message }], isError: true });
    if (!isDesktopTool(name)) return fail(`unknown tool: ${name}`);
    if (raw !== undefined && (raw === null || typeof raw !== 'object' || Array.isArray(raw))) return fail('invalid arguments: not a JSON object');
    const args = (raw ?? {}) as Record<string, unknown>;
    if (this.stoppedTurns.has(outer.turn)) return fail(stoppedText(outer.lang));
    // Its own signal: the call's, or the user stopping desktop control. Under way (and stoppable) from here on, also
    // while the driver is looked for (#26502).
    const abort = new AbortController();
    const onAbort = () => abort.abort();
    if (outer.signal.aborted) abort.abort();
    else outer.signal.addEventListener('abort', onAbort, { once: true });
    const entry = { abort, member: outer.member, turn: outer.turn };
    this.active.add(entry);
    this.engaged.set(outer.turn, outer.member);
    this.setBusy();
    const ctx: DesktopCallContext = { ...outer, signal: abort.signal };
    try {
      // A Stop while the driver is looked for ends the wait at once (the overlay and Esc go with it, #26558).
      const d = await Promise.race([this.detect(), whenAborted(abort.signal)]);
      if (this.stoppedTurns.has(outer.turn)) return fail(stoppedText(outer.lang));
      if (abort.signal.aborted) return fail(denyText('interrupted', outer.lang));
      if (!d.launch) return fail(localized(d.problem, outer.lang));
      const r = name === 'desktop_steps' ? await this.steps(ctx, args) : await this.run(ctx, name, args);
      if (this.recordingLost.delete(outer.member)) {
        r.content.push({
          type: 'text',
          text: t(outer.lang, '注意：电脑操作的驱动因另一个成员被停止而重启，你开始的录制已经结束', 'Note: the desktop driver was restarted when another member was stopped, which ended the recording you started'),
        });
      }
      return r;
    } catch (e) {
      if (this.stoppedTurns.has(outer.turn)) return fail(stoppedText(outer.lang));
      if (ctx.signal.aborted) return fail(denyText('interrupted', ctx.lang));
      return fail(`failed: ${e instanceof Error ? e.message : String(e)}`);
    } finally {
      outer.signal.removeEventListener('abort', onAbort);
      this.active.delete(entry);
      this.setBusy();
    }
  }

  /**
   * The user's Stop (#25930): every step under way ends now (the driver is ended, so an action in progress stops; a card
   * waiting is cancelled), and the members doing them cannot use desktop control again in this turn. Returns how many
   * turns were stopped.
   */
  stopAll(): number {
    const turns = new Set<AbortSignal>();
    for (const a of this.active) {
      turns.add(a.turn);
      a.abort.abort();
    }
    // Members that hold a window or used desktop control in the turn they run, also between calls.
    for (const l of this.locks.values()) if (this.opts.turnRunning(l.member, l.turn)) turns.add(l.turn);
    for (const [turn, member] of this.engaged) if (this.opts.turnRunning(member, turn)) turns.add(turn);
    for (const turn of turns) this.stoppedTurns.add(turn);
    this.stops += 1;
    this.endDriver();
    this.setBusy();
    return turns.size;
  }

  private setBusy() {
    for (const [turn, member] of [...this.engaged]) {
      if (this.stoppedTurns.has(turn) || !this.opts.turnRunning(member, turn)) this.engaged.delete(turn);
    }
    // A recording lasts as long as the turn that started it (#26405).
    if (this.recording && !this.engaged.has(this.recording.turn) && !this.opts.turnRunning(this.recording.member, this.recording.turn)) this.stopRecording();
    // While turns are engaged, checked again every second: a turn ends without a desktop call to say so.
    if (this.engaged.size && !this.engagedTimer && !this.closed) {
      this.engagedTimer = setInterval(() => this.setBusy(), 1000);
      this.engagedTimer.unref?.();
    } else if (!this.engaged.size && this.engagedTimer) {
      clearInterval(this.engagedTimer);
      this.engagedTimer = null;
    }
    const busy = this.active.size > 0 || this.engaged.size > 0 || this.stoppingRecordings > 0;
    if (busy === this.busy) return;
    this.busy = busy;
    this.opts.onBusy?.(busy);
  }

  /** Several tools in order, each checked and approved as on its own; stops at the first that fails. */
  private async steps(ctx: DesktopCallContext, args: Record<string, unknown>): Promise<DesktopResult> {
    const list = Array.isArray(args.steps) ? args.steps : [];
    if (!list.length || list.length > 20) return { content: [{ type: 'text', text: 'steps: 1 to 20 steps are needed' }], isError: true };
    const content: object[] = [];
    for (const [i, step] of list.entries()) {
      const tool = typeof step?.tool === 'string' ? step.tool : '';
      const stepArgs = step?.args && typeof step.args === 'object' && !Array.isArray(step.args) ? (step.args as Record<string, unknown>) : {};
      if (!isDesktopTool(tool) || tool === 'desktop_steps') {
        content.push({ type: 'text', text: `step ${i + 1}: unknown tool ${tool}` });
        return { content, isError: true };
      }
      const r = await this.run(ctx, tool, stepArgs);
      content.push({ type: 'text', text: `step ${i + 1} ${tool}${r.isError ? ' failed' : ''}:` }, ...r.content);
      if (r.isError) return { content, isError: true };
    }
    return { content, isError: false };
  }

  /** One driver call at a time (a member waiting for the user's answer holds nothing). */
  private serialize<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.queue.then(fn, fn);
    this.queue = next.catch(() => {});
    return next;
  }

  private async driver(): Promise<CuaDriverClient> {
    if (this.closed) throw new Error('Harness Team is closing');
    if (this.client?.alive) return this.client;
    // A start begun before the user's Stop is being ended: calls after the Stop get a start of their own (#26643).
    if (this.starting && this.starting.stops === this.stops) return this.starting.promise;
    const stops = this.stops;
    const promise = (async () => {
      const d = await this.detect();
      // The user stopped desktop control while the driver was looked for: nothing is started for it (#26598).
      if (stops !== this.stops) throw new Error('aborted');
      if (!d.launch) throw new Error(localized(d.problem, 'en'));
      const c = new CuaDriverClient(d.launch, cuaDriverEnv(this.opts.env(), this.opts.home), () => {
        // Only the driver in use: an ended one exiting later (after a Stop) leaves the new one's snapshots and recording
        // alone (#26713). A new process numbers its snapshots afresh; the recording ended with this one.
        if (this.client !== c) return;
        this.client = null;
        this.snapshots.clear();
        this.dropRecording();
      });
      this.startingClient = c;
      try {
        await c.ready;
      } catch (e) {
        void c.close(this.opts.killTree);
        throw e;
      } finally {
        if (this.startingClient === c) this.startingClient = null;
      }
      if (stops !== this.stops) {
        c.kill(this.opts.killTree);
        throw new Error('aborted');
      }
      this.client = c;
      return c;
    })();
    const entry = { promise, stops };
    this.starting = entry;
    void promise
      .finally(() => {
        if (this.starting === entry) this.starting = null;
      })
      .catch(() => {});
    return promise;
  }

  /** Stops the driver once nobody used it for a while (it starts again on the next call). */
  private touch() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null;
      // A recording goes on while its turn runs: not idle (it is stopped with the turn).
      if (this.recording) return this.touch();
      const c = this.client;
      this.client = null;
      this.snapshots.clear();
      void c?.close(this.opts.killTree);
    }, this.opts.idleMs ?? 5 * 60_000);
    this.idleTimer.unref?.();
  }

  private async cua(name: string, args: object, signal: AbortSignal): Promise<CuaToolResult> {
    return this.serialize(async () => {
      // Stopped while it waited for its turn at the driver: not sent at all.
      if (signal.aborted) throw new Error('aborted');
      try {
        // A Stop while the driver is looked for or starts ends the wait at once (#26598).
        const c = await Promise.race([this.driver(), whenAborted(signal)]);
        if (signal.aborted) throw new Error('aborted');
        try {
          return await c.callTool(name, args, this.opts.callTimeoutMs ?? 60_000, signal);
        } catch (e) {
          // The turn was stopped while the driver acted, or the driver did not answer in time: ending the driver keeps
          // the action from finishing afterwards (#26405, #26502). Calls are one at a time, so no other member's step is
          // under way; reads may simply finish.
          if ((signal.aborted || (e instanceof Error && /did not answer/.test(e.message))) && !READS.has(name) && this.client === c) this.endDriver();
          throw e;
        }
      } finally {
        this.touch();
      }
    });
  }

  private async windows(signal: AbortSignal, app?: string): Promise<WindowInfo[]> {
    const r = await this.cua('list_windows', app ? { app } : {}, signal);
    const list = r.structuredContent?.windows;
    if (!Array.isArray(list)) throw new Error(firstText(r) || 'the window list could not be read');
    return list
      .filter((w: any) => typeof w?.pid === 'number' && typeof w?.window_id === 'number')
      .map((w: any) => ({ pid: w.pid, window_id: w.window_id, app_name: String(w.app_name ?? ''), title: String(w.title ?? ''), minimized: !!w.minimized, is_on_screen: w.is_on_screen !== false }));
  }

  private grantsOf(member: string) {
    let g = this.grants.get(member);
    if (!g) this.grants.set(member, (g = { session: new Set(), turn: null, turnApps: new Set() }));
    return g;
  }

  private allowed(ctx: DesktopCallContext, app: App): boolean {
    const g = this.grantsOf(ctx.member);
    if (g.turn === ctx.turn && g.turnApps.has(app.key)) return true;
    if (app.sensitive) return false;
    return g.session.has(app.key) || this.opts.settings.allowsApp(app.key);
  }

  private grant(ctx: DesktopCallContext, app: App, decision: ApprovalDecision) {
    const g = this.grantsOf(ctx.member);
    if (g.turn !== ctx.turn) {
      g.turn = ctx.turn;
      g.turnApps = new Set();
    }
    g.turnApps.add(app.key);
    if (app.sensitive) return;
    if (decision === 'allow_session') g.session.add(app.key);
    if (decision === 'allow_always') this.opts.settings.allowApp(app.key, app.label);
  }

  /** The user's answer on the app's card; null when allowed, else why not. */
  private async askApp(ctx: DesktopCallContext, name: DesktopToolName, app: App, what: string): Promise<string | null> {
    const lang = ctx.lang;
    const decision = await ctx.ask({
      name,
      title: t(lang, `操作「${app.label}」`, `Operate ${app.label}`),
      detail: what,
      reason: app.sensitive
        ? t(lang, '这个应用每个回合都要重新允许', 'This app is allowed for one turn at a time')
        : t(lang, '允许后，这个成员可以读取和操作这个应用的窗口', 'Once allowed, this member can read and operate this app’s windows'),
      options: app.sensitive ? ['allow', 'deny'] : ['allow', 'allow_session', 'allow_always', 'deny'],
    }, ctx.signal);
    if (decision === 'allow' || decision === 'allow_session' || decision === 'allow_always') {
      this.grant(ctx, app, decision);
      return null;
    }
    return this.denied(ctx, decision);
  }

  /**
   * A step that takes the front (raises a window, the real pointer): asked each time unless
   * DesktopSettings.allowForeground. null when it may go ahead, else why not.
   */
  /** Why no foreground step now: another app fills the screen in front (null: none does, or the protection is off). */
  private async fullscreenGuard(ctx: DesktopCallContext, targetPid?: number): Promise<string | null> {
    const app = await this.fullscreenInFront(ctx.signal, targetPid);
    if (app === UNKNOWN) {
      return t(ctx.lang, '无法确认前台是否有全屏程序，没有做前台操作（可在设置 → 电脑操作中关掉这项保护）', 'Whether an app fills the screen in front could not be checked; no foreground step was taken (this protection can be turned off in Settings → Desktop control)');
    }
    return app
      ? t(ctx.lang, `前台是全屏程序「${app}」，没有做前台操作（可在设置 → 电脑操作中关掉这项保护）`, `${app} fills the screen in front; no foreground step was taken (this protection can be turned off in Settings → Desktop control)`)
      : null;
  }

  private async askForeground(ctx: DesktopCallContext, label: string, what: string, targetPid?: number): Promise<string | null> {
    const lang = ctx.lang;
    const guard = () => this.fullscreenGuard(ctx, targetPid);
    const before = await guard();
    if (before) return before;
    if (!this.opts.settings.get().allowForeground) {
      // Its own name: the card allows this one step, unlike an app's card.
      const decision = await ctx.ask(
        {
          name: 'desktop_foreground',
          title: t(lang, `前台操作「${label}」`, `Foreground step in ${label}`),
          detail: what,
          reason: t(lang, '可能把窗口切到前台，并短暂使用真实的鼠标和键盘', 'May bring a window to the front and use the real mouse and keyboard for a moment'),
          options: ['allow', 'deny'],
        },
        ctx.signal,
      );
      if (decision !== 'allow') return this.denied(ctx, decision);
      // A game may have come to the front while the user decided.
      return guard();
    }
    return null;
  }

  /**
   * The app in front when it fills the main display and is not the target (a game): its name, else null. Off with
   * DesktopSettings.guardFullscreen; a second display's full-screen app is not seen.
   */
  private async fullscreenInFront(signal: AbortSignal, targetPid?: number): Promise<string | typeof UNKNOWN | null> {
    if (!this.opts.settings.get().guardFullscreen) return null;
    // What cannot be read is not taken for "no full-screen app" (#26405).
    const appsRead = await this.cua('list_apps', {}, signal);
    const apps = appsRead.structuredContent?.apps;
    if (appsRead.isError || !Array.isArray(apps)) return UNKNOWN;
    const front = apps.find((a: any) => a?.active === true && typeof a.pid === 'number' && a.pid > 0);
    // Harness Team in front is not a game: its overlay covers every display while members work (#26405).
    if (!front || front.pid === targetPid || this.opts.ownPids().has(front.pid)) return null;
    const sizeRead = await this.cua('get_screen_size', {}, signal);
    const size = sizeRead.structuredContent ?? {};
    const W = Number(size.width), H = Number(size.height);
    if (sizeRead.isError || !(W > 0 && H > 0)) return UNKNOWN;
    const windowsRead = await this.cua('list_windows', { pid: front.pid, on_screen_only: true }, signal);
    const windows = windowsRead.structuredContent?.windows;
    if (windowsRead.isError || !Array.isArray(windows)) return UNKNOWN;
    const full = windows.some((w: any) => {
      const b = w?.bounds;
      return !w?.minimized && b && b.x <= 8 && b.y <= 8 && b.x + b.width >= W - 8 && b.y + b.height >= H - 8;
    });
    return full ? String(front.name ?? 'app').replace(/\.exe$/i, '') : null;
  }

  /**
   * What reaches beyond one approved window (the whole screen, the clipboard, …): asked once like an app and remembered
   * the same way, for this turn, this session or always (`ht/desktop_cap_*`, #25819). null when allowed, else why not.
   */
  private async askCapability(ctx: DesktopCallContext, name: DesktopToolName, cap: { key: string; label: string }, title: string, what: string): Promise<string | null> {
    const app: App = { key: cap.key, label: cap.label, sensitive: false };
    if (this.allowed(ctx, app)) return null;
    const lang = ctx.lang;
    const decision = await ctx.ask(
      {
        name: `desktop_cap_${name.replace(/^desktop_/, '')}`,
        title,
        detail: what,
        reason: t(lang, `允许后，这个成员可以「${cap.label}」`, `Once allowed, this member can: ${cap.label}`),
        options: ['allow', 'allow_session', 'allow_always', 'deny'],
      },
      ctx.signal,
    );
    if (decision !== 'allow' && decision !== 'allow_session' && decision !== 'allow_always') return this.denied(ctx, decision);
    this.grant(ctx, app, decision);
    if (!this.opts.turnRunning(ctx.member, ctx.turn) || ctx.signal.aborted) return this.denied(ctx, 'cancelled');
    return null;
  }

  private denied(ctx: DesktopCallContext, decision: ApprovalDecision | 'cancelled' | 'noTurn'): string {
    if (this.stoppedTurns.has(ctx.turn)) return stoppedText(ctx.lang);
    if (decision === 'noTurn') return t(ctx.lang, '电脑操作只能在群聊的回合中使用', 'desktop control works only during a turn in the chat');
    if (decision === 'cancelled') return denyText(ctx.signal.aborted ? 'interrupted' : 'turnEnded', ctx.lang);
    return denyText('denied', ctx.lang);
  }

  /** The member's label for the driver: its own cursor overlay and recordings (not shared with other members). */
  private session(member: string): string {
    return `ht-${createHash('sha256').update(member).digest('hex').slice(0, 12)}`;
  }

  private async run(ctx: DesktopCallContext, name: DesktopToolName, args: Record<string, unknown>): Promise<DesktopResult> {
    const lang = ctx.lang;
    const fail = (message: string): DesktopResult => ({ content: [{ type: 'text', text: message }], isError: true });
    if (ctx.signal.aborted || !this.opts.turnRunning(ctx.member, ctx.turn)) return fail(this.denied(ctx, 'cancelled'));
    const own = this.opts.ownPids();
    const session = { session: this.session(ctx.member) };
    const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

    // ---- What does not act on one window ----
    switch (name) {
      case 'desktop_list_windows': {
        const app = str(args.app) || undefined;
        const list = await this.windows(ctx.signal, app);
        const lines = list
          .filter((w) => !DRIVER_APP.test(w.app_name))
          .map((w) => {
            const refusal = desktopRefusal(w, own, lang);
            const flags = [w.minimized ? t(lang, '已最小化', 'minimized') : '', refusal ? t(lang, '不可操作', 'not available') : ''].filter(Boolean).join(', ');
            return `- ${w.app_name} "${w.title}" window_id=${w.window_id}${flags ? ` (${flags})` : ''}`;
          });
        return { content: [{ type: 'text', text: lines.length ? lines.join('\n') : t(lang, '没有打开的窗口', 'No windows are open') }], isError: false };
      }
      case 'desktop_list_apps':
        return result(await this.cua('list_apps', session, ctx.signal));
      case 'desktop_screen_info': {
        const size = await this.cua('get_screen_size', session, ctx.signal);
        const cursor = await this.cua('get_cursor_position', session, ctx.signal);
        return { content: [...result(size).content, ...result(cursor).content], isError: !!size.isError || !!cursor.isError };
      }
      case 'desktop_guide':
        return result(await this.cua('get_guide', { ...session, ...(str(args.topic) ? { topic: str(args.topic) } : {}) }, ctx.signal));
      case 'desktop_diagnostics':
        return result(await this.cua('health_report', session, ctx.signal));
      case 'desktop_screenshot': {
        const why = await this.askCapability(
          ctx,
          name,
          { key: 'cap:screenshot', label: t(lang, '截取整个屏幕', 'take screenshots of the whole screen') },
          t(lang, '截取整个屏幕', 'Screenshot of the whole screen'),
          t(lang, '整个屏幕，包括没有允许过的应用和 Harness Team 自己的窗口', 'Everything on the screen, including apps not allowed and Harness Team itself'),
        );
        if (why) return fail(why);
        const max = typeof args.max_image_dimension === 'number' ? Math.min(4096, Math.max(200, Math.floor(args.max_image_dimension))) : 1600;
        return result(await this.cua('get_desktop_state', { ...session, max_image_dimension: max }, ctx.signal));
      }
      case 'desktop_clipboard_read': {
        const why = await this.askCapability(
          ctx,
          name,
          { key: 'cap:clipboard_read', label: t(lang, '读取剪贴板', 'read the clipboard') },
          t(lang, '读取剪贴板', 'Read the clipboard'),
          t(lang, '剪贴板里的文字（可能有密码）', 'The clipboard’s text (it may hold a password)'),
        );
        if (why) return fail(why);
        // The driver gives the text only in its structured answer (#25978 test): passed on as text.
        const r = await this.cua('clipboard_read', { ...session, include_text: true }, ctx.signal);
        const out = result(r);
        const text = r.structuredContent?.text;
        const types = Array.isArray(r.structuredContent?.types) ? r.structuredContent.types.join(', ') : '';
        out.content.push({ type: 'text', text: typeof text === 'string' ? text : t(lang, `剪贴板里没有文字（类型：${types || '无'}）`, `The clipboard holds no text (types: ${types || 'none'})`) });
        return out;
      }
      case 'desktop_clipboard_write': {
        const value = typeof args.text === 'string' ? { text: args.text } : str(args.image_path) ? { image_path: str(args.image_path) } : str(args.file_path) ? { file_path: str(args.file_path) } : null;
        if (!value) return fail('text, image_path or file_path is required');
        const shown = 'text' in value ? short(value.text) : (value.image_path ?? value.file_path)!;
        const why = await this.askCapability(ctx, name, { key: 'cap:clipboard_write', label: t(lang, '写入剪贴板', 'write the clipboard') }, t(lang, '写入剪贴板', 'Write the clipboard'), shown);
        if (why) return fail(why);
        return result(await this.cua('clipboard_write', { ...session, ...value }, ctx.signal));
      }
      case 'desktop_recording': {
        const action = str(args.action);
        // The driver records one thing at a time: a member's recording is its own until its turn ends (#26405).
        const other = this.recording && this.recording.member !== ctx.member && this.opts.turnRunning(this.recording.member, this.recording.turn);
        if (action === 'stop') {
          if (other) return fail(t(lang, '正在进行的是另一个成员的录制', 'The recording under way is another member’s'));
          // Only the recording this stop was for: a start sent meanwhile keeps its own (#26558).
          const was = this.recording;
          const r = await this.cua('stop_recording', session, ctx.signal);
          if (!r.isError && this.recording === was) this.recording = null;
          return result(r);
        }
        if (action === 'state') return result(await this.cua('get_recording_state', session, ctx.signal));
        if (action !== 'start') return fail('action must be start, stop or state');
        if (other) return fail(t(lang, '另一个成员正在录制，请稍后再试', 'Another member is recording; try again later'));
        const [agentId, roomId] = ctx.member.split(':');
        const dir = join(this.opts.recordingsDir, `${agentId}-${roomId}`, new Date().toISOString().replace(/[:.]/g, '-'));
        const video = args.video === true;
        const why = await this.askCapability(
          ctx,
          name,
          video
            ? { key: 'cap:recording_video', label: t(lang, '录制操作和主屏幕视频', 'record steps and a video of the main display') }
            : { key: 'cap:recording', label: t(lang, '录制操作', 'record steps') },
          t(lang, '录制电脑操作', 'Record desktop steps'),
          video ? t(lang, `截图、操作记录和整个主屏幕的视频，保存到 ${dir}`, `Screenshots, steps and a video of the main display, saved in ${dir}`) : t(lang, `截图和操作记录，保存到 ${dir}`, `Screenshots and steps, saved in ${dir}`),
        );
        if (why) return fail(why);
        // Another member's start may have been approved while this card waited (#26502): checked again, and taken now.
        if (this.recording && this.recording.member !== ctx.member && this.opts.turnRunning(this.recording.member, this.recording.turn)) {
          return fail(t(lang, '另一个成员正在录制，请稍后再试', 'Another member is recording; try again later'));
        }
        const mine = { member: ctx.member, turn: ctx.turn, starting: true };
        this.recording = mine;
        let started: CuaToolResult;
        try {
          started = await this.cua('start_recording', { ...session, output_dir: dir, record_video: args.video === true }, ctx.signal);
        } catch (e) {
          if (this.recording === mine) this.recording = null;
          throw e;
        }
        // The same record stays (a stop sent while it started refers to it, #26598).
        if (this.recording === mine) {
          if (started.isError) this.recording = null;
          else mine.starting = false;
        }
        return result(started);
      }
      case 'desktop_open_app':
        return this.openApp(ctx, args, session);
      case 'desktop_move_cursor':
        if (args.real === true) {
          if (typeof args.x !== 'number' || typeof args.y !== 'number') return fail('x and y are required');
          const what = t(lang, `把鼠标指针移到屏幕 (${args.x}, ${args.y})`, `Move the mouse pointer to (${args.x}, ${args.y}) on the screen`);
          const front = await this.askForeground(ctx, t(lang, '鼠标指针', 'the mouse pointer'), what);
          if (front) return fail(front);
          return result(await this.cua('move_cursor', { ...session, x: args.x, y: args.y, scope: 'desktop' }, ctx.signal));
        }
        break;
      default:
        break;
    }

    // ---- Everything else acts on one window ----
    const id = typeof args.window_id === 'number' ? args.window_id : Number(args.window_id);
    if (!Number.isInteger(id)) return fail('window_id is required (from desktop_list_windows)');
    const w = (await this.windows(ctx.signal)).find((x) => x.window_id === id);
    if (!w) return fail(t(lang, `找不到窗口 ${id}：请先用 desktop_list_windows 列出窗口`, `No window ${id}: list them with desktop_list_windows first`));
    const refusal = desktopRefusal(w, own, lang);
    if (refusal) return fail(refusal);
    const app = desktopApp(w);
    const lock = this.locks.get(id);
    if (lock && lock.member !== ctx.member && this.opts.turnRunning(lock.member, lock.turn)) {
      return fail(t(lang, '另一个成员正在操作这个窗口，请稍后再试', 'Another member is operating this window; try again later'));
    }
    const token = str(args.element);
    if (token) {
      const snap = TOKEN.exec(token)?.[1];
      const known = snap ? this.snapshots.get(snap) : undefined;
      if (!known || known.window !== id || known.member !== ctx.member) {
        return fail(t(lang, '这个元素标记不属于这个窗口：请先用 desktop_window_state 读取这个窗口', 'This element token is not from this window: read it with desktop_window_state first'));
      }
    }
    // Coordinates are pixels of this member's last screenshot of this window: without one, or outside it, nothing is
    // asked or done (in the foreground the real pointer would click whatever is there, #26405).
    const points: [unknown, unknown][] =
      name === 'desktop_click' && !token ? [[args.x, args.y]] : name === 'desktop_drag' ? [[args.from_x, args.from_y], [args.to_x, args.to_y]] : [];
    if (points.length && points.every(([x, y]) => typeof x === 'number' && typeof y === 'number')) {
      const shot = this.shots.get(`${ctx.member}:${id}`);
      if (!shot) {
        return fail(t(lang, '按坐标操作前，请先用 desktop_window_state 读取这个窗口（带截图）：坐标是截图里的像素', 'Before acting at coordinates, read this window with desktop_window_state (with its screenshot): coordinates are pixels of that screenshot'));
      }
      const out = points.find(([x, y]) => (x as number) < 0 || (y as number) < 0 || (x as number) >= shot.width || (y as number) >= shot.height);
      if (out) {
        return fail(t(lang, `坐标 (${out[0]}, ${out[1]}) 不在这个窗口的截图里（${shot.width}×${shot.height}）`, `(${out[0]}, ${out[1]}) is outside this window’s screenshot (${shot.width}×${shot.height})`));
      }
    }
    if (name === 'desktop_close_app' && SHARED_HOSTS.has(w.app_name.toLowerCase())) {
      return fail(t(lang, '这个窗口属于系统共用的进程，结束它会关掉其他窗口；请用窗口自己的关闭按钮', 'This window belongs to a process the system shares; ending it closes other windows too. Use the window’s own close button'));
    }
    if (name === 'desktop_close_app' && !this.launched.has(w.pid)) {
      return fail(t(lang, '只能结束用 desktop_open_app 打开的应用（驱动只结束它自己启动的进程）；请用窗口自己的关闭按钮', 'Only an app opened with desktop_open_app can be ended (the driver ends only processes it started); use the window’s own close button'));
    }
    const what = describe(name, args, w, lang);
    const foregroundMode =
      name === 'desktop_bring_to_front' ||
      (args.foreground === true && !['desktop_window_state', 'desktop_set_value', 'desktop_zoom', 'desktop_verify', 'desktop_window_info', 'desktop_move_window', 'desktop_close_app', 'desktop_move_cursor'].includes(name));
    // A drag brought its window to the front even when posted in the background (#25978: twice, once taking the
    // user's focus for seconds), so every drag asks and is guarded like a foreground step; it is still sent as asked.
    const wantsForeground = foregroundMode || name === 'desktop_drag';
    // Esc pressed for real is the user's key for stopping desktop control (#26123): a member sends Esc in the background.
    const keyMods = Array.isArray(args.modifiers) ? args.modifiers.length : 0;
    if (name === 'desktop_press_key' && foregroundMode && !keyMods && /^(esc|escape)$/i.test(String(args.key ?? '').trim())) {
      return fail(
        t(lang, 'Esc 在前台留给用户停止电脑操作：请去掉 foreground，在后台按 Esc', 'Esc in the foreground is the user’s key for stopping desktop control: press Esc without foreground, in the background'),
      );
    }
    // No card the user would answer for nothing: a full-screen app in front refuses the foreground step first.
    if (wantsForeground) {
      const guarded = await this.fullscreenGuard(ctx, w.pid);
      if (guarded) return fail(guarded);
    }
    if (!this.allowed(ctx, app)) {
      const why = await this.askApp(ctx, name, app, what);
      if (why) return fail(why);
    }
    if (wantsForeground) {
      const front = await this.askForeground(ctx, app.label, what, w.pid);
      if (front) return fail(front);
    }
    if (name === 'desktop_close_app') {
      const why = await this.askCapability(
        ctx,
        name,
        { key: `close:${app.key}`, label: t(lang, `结束「${app.label}」的进程`, `end ${app.label}’s process`) },
        t(lang, `结束「${app.label}」`, `End ${app.label}`),
        t(lang, `${what}（pid ${w.pid}，未保存的内容会丢失）`, `${what} (pid ${w.pid}; unsaved work is lost)`),
      );
      if (why) return fail(why);
    }
    // Answered: still this turn, and the window is still the one shown on the card.
    if (!this.opts.turnRunning(ctx.member, ctx.turn) || ctx.signal.aborted) return fail(this.denied(ctx, 'cancelled'));
    const again = (await this.windows(ctx.signal)).find((x) => x.window_id === id);
    if (!again || again.pid !== w.pid || desktopApp(again).key !== app.key) return fail(t(lang, '窗口在等待批准时变了，没有执行', 'The window changed while the user decided; nothing was done'));
    // Another member may have taken the window while this one waited for the user.
    const holder = this.locks.get(id);
    if (holder && holder.member !== ctx.member && this.opts.turnRunning(holder.member, holder.turn)) {
      return fail(t(lang, '另一个成员正在操作这个窗口，请稍后再试', 'Another member is operating this window; try again later'));
    }
    this.locks.set(id, { member: ctx.member, turn: ctx.turn });

    const target = { pid: w.pid, window_id: id, ...session };
    const mode = { delivery_mode: foregroundMode ? 'foreground' : 'background' };
    const el = token ? { element_token: token } : {};
    const mods = Array.isArray(args.modifiers) ? args.modifiers.filter((m): m is string => typeof m === 'string') : [];
    switch (name) {
      case 'desktop_window_state': {
        const r = await this.cua(
          'get_window_state',
          {
            ...target,
            include_screenshot: args.screenshot !== false,
            max_image_dimension: 1280,
            ...(str(args.query) ? { query: str(args.query) } : {}),
            ...(typeof args.max_elements === 'number' ? { max_elements: Math.min(1000, Math.max(20, Math.floor(args.max_elements))) } : {}),
          },
          ctx.signal,
        );
        const snap = r.structuredContent?.snapshot_id;
        if (typeof snap === 'string' && /^s[0-9a-f]{8}$/.test(snap)) {
          this.snapshots.set(snap, { window: id, member: ctx.member });
          if (this.snapshots.size > 500) this.snapshots.delete(this.snapshots.keys().next().value!);
        }
        const size = pngSize(r);
        if (size) {
          const key = `${ctx.member}:${id}`;
          this.shots.delete(key);
          this.shots.set(key, size);
          if (this.shots.size > 500) this.shots.delete(this.shots.keys().next().value!);
        }
        return result(r);
      }
      case 'desktop_zoom':
        if (![args.x1, args.y1, args.x2, args.y2].every((v) => typeof v === 'number')) return fail('x1, y1, x2 and y2 are required');
        return result(await this.cua('zoom', { ...target, x1: args.x1, y1: args.y1, x2: args.x2, y2: args.y2 }, ctx.signal));
      case 'desktop_verify':
        if (!Array.isArray(args.expect) || !args.expect.length) return fail('expect is required');
        return result(
          await this.cua(
            'verify_state',
            {
              ...target,
              expect: args.expect.slice(0, 8),
              ...(typeof args.timeout_ms === 'number' ? { timeout_ms: Math.min(30_000, Math.max(0, Math.floor(args.timeout_ms))) } : {}),
              ...(typeof args.stable_samples === 'number' ? { stable_samples: Math.min(20, Math.max(1, Math.floor(args.stable_samples))) } : {}),
            },
            ctx.signal,
          ),
        );
      case 'desktop_window_info':
        return result(await this.cua('debug_window_info', { pid: w.pid, ...session }, ctx.signal));
      case 'desktop_click': {
        const point = typeof args.x === 'number' && typeof args.y === 'number' ? { x: args.x, y: args.y } : null;
        if (!token && !point) return fail('element or x and y is required');
        return result(
          await this.cua(
            'click',
            {
              ...(token ? { ...el, ...session } : { ...target, ...point }),
              ...(typeof args.button === 'string' ? { button: args.button } : {}),
              ...(typeof args.count === 'number' ? { count: args.count } : {}),
              ...(mods.length ? { modifier: mods } : {}),
              ...mode,
            },
            ctx.signal,
          ),
        );
      }
      case 'desktop_drag':
        if (![args.from_x, args.from_y, args.to_x, args.to_y].every((v) => typeof v === 'number')) return fail('from_x, from_y, to_x and to_y are required');
        return result(
          await this.cua(
            'drag',
            {
              ...target,
              from_x: args.from_x,
              from_y: args.from_y,
              to_x: args.to_x,
              to_y: args.to_y,
              ...(typeof args.button === 'string' ? { button: args.button } : {}),
              ...(mods.length ? { modifier: mods } : {}),
              ...(typeof args.duration_ms === 'number' ? { duration_ms: Math.min(10_000, Math.max(50, Math.floor(args.duration_ms))) } : {}),
              ...mode,
            },
            ctx.signal,
          ),
        );
      case 'desktop_type':
        if (typeof args.text !== 'string') return fail('text is required');
        return result(await this.cua('type_text', { ...target, ...el, text: args.text, ...mode }, ctx.signal));
      case 'desktop_set_value':
        if (!token) return fail('element is required');
        if (typeof args.value !== 'string') return fail('value is required');
        return result(await this.cua('set_value', { ...el, ...session, value: args.value }, ctx.signal));
      case 'desktop_press_key':
        if (typeof args.key !== 'string' || !args.key) return fail('key is required');
        return result(
          mods.length
            ? await this.cua('hotkey', { ...target, ...el, keys: [...mods, args.key], ...mode }, ctx.signal)
            : await this.cua('press_key', { ...target, ...el, key: args.key, ...mode }, ctx.signal),
        );
      case 'desktop_scroll':
        if (typeof args.direction !== 'string') return fail('direction is required');
        return result(
          await this.cua(
            'scroll',
            {
              ...target,
              ...el,
              direction: args.direction,
              ...(typeof args.amount === 'number' ? { amount: args.amount } : {}),
              ...(args.by === 'page' || args.by === 'line' ? { by: args.by } : {}),
              ...mode,
            },
            ctx.signal,
          ),
        );
      case 'desktop_menu': {
        const path = Array.isArray(args.path) ? args.path.filter((p): p is string => typeof p === 'string').slice(0, 16) : [];
        if (!path.length) return fail('path is required');
        return result(await this.cua('invoke_menu', { ...target, path, ...mode }, ctx.signal));
      }
      case 'desktop_move_window':
        if (![args.x, args.y, args.width, args.height].every((v) => typeof v === 'number')) return fail('x, y, width and height are required');
        return result(await this.cua('set_window_frame', { ...target, x: args.x, y: args.y, width: args.width, height: args.height }, ctx.signal));
      case 'desktop_bring_to_front':
        return result(await this.cua('bring_to_front', target, ctx.signal));
      case 'desktop_move_cursor':
        if (typeof args.x !== 'number' || typeof args.y !== 'number') return fail('x and y are required');
        // The driver takes a target or a scope, not both (#25789 test).
        return result(await this.cua('move_cursor', { x: args.x, y: args.y, target: { kind: 'window', pid: w.pid, window_id: id }, ...session }, ctx.signal));
      case 'desktop_close_app':
        return result(await this.cua('kill_app', { pid: w.pid, ...session }, ctx.signal));
    }
    return fail(`unknown tool: ${name}`);
  }

  /** Opening an app: by name it asks for the app (then the windows it opens are covered); by path or with arguments or URLs, every time. */
  private async openApp(ctx: DesktopCallContext, args: Record<string, unknown>, session: { session: string }): Promise<DesktopResult> {
    const lang = ctx.lang;
    const fail = (message: string): DesktopResult => ({ content: [{ type: 'text', text: message }], isError: true });
    const own = this.opts.ownPids();
    const appName = typeof args.name === 'string' ? args.name.trim() : '';
    const path = typeof args.path === 'string' ? args.path.trim() : '';
    const argv = Array.isArray(args.arguments) ? args.arguments.filter((a): a is string => typeof a === 'string') : [];
    const urls = Array.isArray(args.urls) ? args.urls.filter((u): u is string => typeof u === 'string' && /^https?:\/\//i.test(u)) : [];
    if (!appName && !path && !urls.length) return fail('name, path or urls is required');
    const named = appName || path.split(/[\\/]/).pop() || '';
    if (named && OWN_APP.test(named.replace(/\.exe$/i, ''))) return fail(t(lang, '不能操作 Harness Team 自己的窗口', 'Harness Team’s own windows cannot be operated'));
    if (named && (BROWSER_NAMES.test(named.replace(/\.exe$/i, '')) || BROWSERS.has(named.toLowerCase()))) {
      return fail(t(lang, '不能操作浏览器窗口：网页请用 Harness Team 的浏览器', 'Browser windows cannot be operated: use Harness Team’s browser for the web'));
    }
    const guarded = await this.fullscreenGuard(ctx);
    if (guarded) return fail(guarded);
    const exact = !!path || argv.length > 0 || urls.length > 0;
    const command = [path || appName, ...argv.map((a) => (/\s/.test(a) ? `"${a}"` : a)), ...urls].filter(Boolean).join(' ');
    const app = desktopApp({ app_name: /\.exe$/i.test(named) ? named : `${named || 'browser'}.exe`, title: '' });
    const card = { ...app, label: appName || named || command };
    if (exact) {
      // What runs is exactly what the card shows (remembered per exact command line; URLs as one kind).
      const onlyUrls = !!urls.length && !path && !appName;
      const why = await this.askCapability(
        ctx,
        'desktop_open_app',
        onlyUrls
          ? { key: 'cap:open_urls', label: t(lang, '在默认浏览器中打开网址', 'open URLs in the default browser') }
          : { key: commandKey(path || appName, argv, urls), label: t(lang, `运行 ${command}`, `run ${command}`) },
        onlyUrls ? t(lang, '在默认浏览器中打开网址', 'Open URLs in the default browser') : t(lang, `启动「${card.label}」`, `Start ${card.label}`),
        command,
      );
      if (why) return fail(why);
      // Windows may bring what starts to the front.
      const front = await this.askForeground(ctx, card.label, command);
      if (front) return fail(front);
    } else {
      const opening = t(lang, `打开「${appName}」`, `Open ${appName}`);
      if (!this.allowed(ctx, card)) {
        const why = await this.askApp(ctx, 'desktop_open_app', card, opening);
        if (why) return fail(why);
        if (!this.opts.turnRunning(ctx.member, ctx.turn)) return fail(this.denied(ctx, 'cancelled'));
      }
      // Windows lets a starting app bring its window to the front whatever the driver asks (seen with Calculator,
      // #25631): opening one is a foreground step.
      const front = await this.askForeground(ctx, appName, opening);
      if (front) return fail(front);
      if (!this.opts.turnRunning(ctx.member, ctx.turn)) return fail(this.denied(ctx, 'cancelled'));
    }
    const before = new Set((await this.windows(ctx.signal)).map((w) => w.window_id));
    const r = await this.cua(
      'launch_app',
      { ...session, ...(path ? { path } : appName ? { name: appName } : {}), ...(argv.length ? { additional_arguments: argv } : {}), ...(urls.length ? { urls } : {}) },
      ctx.signal,
    );
    if (!r.isError && typeof r.structuredContent?.pid === 'number') this.launched.add(r.structuredContent.pid);
    if (r.isError || exact) return result(r);
    // The windows that appeared are this app's (packaged apps show theirs in a frame host, another process): the same
    // answer covers them, refused ones stay refused. An app may take a moment to show its window.
    const pid = r.structuredContent?.pid;
    const reported = new Set<number>(
      (Array.isArray(r.structuredContent?.windows) ? r.structuredContent.windows : []).map((x: any) => x?.window_id).filter((x: unknown): x is number => typeof x === 'number'),
    );
    // A packaged app's new frame-host window counts only when its title is the app's name: another one that appeared
    // meanwhile ("Paint 3D" for "Paint") is not covered by this answer and asks on its own (#26405, #26502).
    const wanted = appName.toLowerCase().replace(/\.exe$/i, '').trim();
    const namesApp = (title: string) => !!wanted && title.trim().toLowerCase() === wanted;
    let opened: WindowInfo[] = [];
    for (let i = 0; i < 10 && !ctx.signal.aborted; i++) {
      opened = (await this.windows(ctx.signal).catch(() => [] as WindowInfo[])).filter(
        (x) =>
          x.pid === pid ||
          (!before.has(x.window_id) && (reported.has(x.window_id) || (x.app_name.toLowerCase() === 'applicationframehost.exe' && namesApp(x.title)))),
      );
      if (opened.length) break;
      await new Promise((done) => setTimeout(done, 300));
    }
    const g = this.grantsOf(ctx.member);
    for (const w of opened) {
      if (desktopRefusal(w, own, lang)) continue;
      const real = desktopApp(w);
      if (g.turn === ctx.turn && g.turnApps.has(card.key)) g.turnApps.add(real.key);
      if (!real.sensitive && g.session.has(card.key)) g.session.add(real.key);
      if (!real.sensitive && this.opts.settings.allowsApp(card.key)) this.opts.settings.allowApp(real.key, real.label);
    }
    return result(r);
  }
}

const stoppedText = (lang: AgentLanguage) =>
  t(lang, '用户停止了电脑操作：本回合不能再用，请向用户说明进展', 'The user stopped desktop control: it cannot be used again in this turn; tell the user where things stand');

function firstText(r: CuaToolResult): string {
  return (r.content ?? []).find((c) => c.type === 'text')?.text ?? '';
}

const short = (s: unknown) => {
  const v = String(s ?? '');
  return v.length > 200 ? `${v.slice(0, 200)}…` : v;
};

/** The driver's answer as the member gets it: its texts with Harness Team's tool names, and screenshots. */
function result(r: CuaToolResult): DesktopResult {
  const content: object[] = [];
  for (const c of r.content ?? []) {
    if (c.type === 'text' && typeof c.text === 'string') content.push({ type: 'text', text: renamed(c.text) });
    else if (c.type === 'image' && typeof c.data === 'string') content.push({ type: 'image', data: c.data, mimeType: c.mimeType ?? 'image/png' });
  }
  if (!content.length) content.push({ type: 'text', text: r.isError ? 'failed' : '(done)' });
  return { content, isError: !!r.isError };
}

/** What the step does, for the approval card. */
function describe(name: DesktopToolName, args: Record<string, unknown>, w: WindowInfo, lang: AgentLanguage): string {
  const win = `${w.app_name} "${w.title}"`;
  const el = typeof args.element === 'string' ? ` ${args.element}` : '';
  switch (name) {
    case 'desktop_window_state':
    case 'desktop_zoom':
    case 'desktop_verify':
    case 'desktop_window_info':
      return t(lang, `读取窗口 ${win}`, `Read the window ${win}`);
    case 'desktop_click':
      return t(lang, `点击${el || ` (${args.x}, ${args.y})`} · ${win}`, `Click${el || ` (${args.x}, ${args.y})`} · ${win}`);
    case 'desktop_drag':
      return t(lang, `拖动 (${args.from_x}, ${args.from_y}) → (${args.to_x}, ${args.to_y}) · ${win}`, `Drag (${args.from_x}, ${args.from_y}) → (${args.to_x}, ${args.to_y}) · ${win}`);
    case 'desktop_type':
      return t(lang, `输入「${short(args.text)}」 · ${win}`, `Type "${short(args.text)}" · ${win}`);
    case 'desktop_set_value':
      return t(lang, `把${el} 设为「${short(args.value)}」 · ${win}`, `Set${el} to "${short(args.value)}" · ${win}`);
    case 'desktop_press_key': {
      const mods = Array.isArray(args.modifiers) ? args.modifiers.join('+') : '';
      return t(lang, `按键 ${mods ? `${mods}+` : ''}${args.key} · ${win}`, `Press ${mods ? `${mods}+` : ''}${args.key} · ${win}`);
    }
    case 'desktop_scroll':
      return t(lang, `滚动 ${args.direction} · ${win}`, `Scroll ${args.direction} · ${win}`);
    case 'desktop_menu':
      return t(lang, `菜单 ${Array.isArray(args.path) ? args.path.join(' → ') : ''} · ${win}`, `Menu ${Array.isArray(args.path) ? args.path.join(' → ') : ''} · ${win}`);
    case 'desktop_move_window':
      return t(lang, `移动窗口到 (${args.x}, ${args.y})，大小 ${args.width}×${args.height} · ${win}`, `Move the window to (${args.x}, ${args.y}), ${args.width}×${args.height} · ${win}`);
    case 'desktop_bring_to_front':
      return t(lang, `切到前台 · ${win}`, `Bring to the front · ${win}`);
    case 'desktop_move_cursor':
      return t(lang, `移动成员的光标到 (${args.x}, ${args.y}) · ${win}`, `Move the member’s cursor to (${args.x}, ${args.y}) · ${win}`);
    case 'desktop_close_app':
      return t(lang, `结束进程 · ${win}`, `End the process · ${win}`);
    default:
      return win;
  }
}

/** The driver's calls that only read: one under way when its turn is stopped may finish. */
const READS = new Set(['list_windows', 'list_apps', 'get_window_state', 'get_screen_size', 'get_cursor_position', 'get_guide', 'health_report', 'zoom', 'verify_state', 'debug_window_info', 'get_desktop_state', 'clipboard_read', 'get_recording_state']);

/** The full-screen check could not read what is in front. */
const UNKNOWN = Symbol('unknown');

/** Width and height of the PNG screenshot in a window read (its header), or null. */
function pngSize(r: CuaToolResult): { width: number; height: number } | null {
  const img = (r.content ?? []).find((c: any) => c?.type === 'image' && typeof c.data === 'string') as { data: string } | undefined;
  if (!img) return null;
  const head = Buffer.from(img.data.slice(0, 32), 'base64');
  if (head.length < 24 || head.toString('latin1', 12, 16) !== 'IHDR') return null;
  const width = head.readUInt32BE(16), height = head.readUInt32BE(20);
  return width > 0 && height > 0 ? { width, height } : null;
}

/**
 * The "always" key of an exact command line: the program (paths compare without case on Windows) and its arguments and
 * URLs exactly as given, hashed so any length can be removed again in the settings (#26405).
 */
function commandKey(program: string, argv: string[], urls: string[]): string {
  return `run:${createHash('sha256').update(JSON.stringify([program.toLowerCase(), argv, urls])).digest('hex').slice(0, 32)}`;
}

/** Rejects once the signal aborts (a wait that should end with its call). */
function whenAborted(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    if (signal.aborted) reject(new Error('aborted'));
    else signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  });
}
