import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { randomUUID } from 'node:crypto';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { realPath, relativeInside } from '../../path-key.ts';
import { type AgentLanguage, type AlwaysAllowedApp, type ApprovalDecision, DEFAULT_BROWSER_SETTINGS, type BrowserChoice, type BrowserMode, type BrowserSettings, type BrowserSettingsUpdate } from '../../../../shared/protocol.ts';
import { checkUrl, FetchError, privateHost } from './web-fetch.ts';
import { JsonRpcProcess, RpcError } from '../codex/rpc.ts';
import type { MediaCaps } from './project-tools.ts';
import { KeyFiles, type SecretBox } from './secrets.ts';
import type { ToolDef, ToolMedia } from './wire.ts';
import type { EmbeddedBrowserBridge, EmbeddedBrowserTarget } from './embedded-browser.ts';

/**
 * Browser tools of chat members: Playwright MCP (@playwright/mcp, Apache-2.0) over stdio, driving the system's own
 * Chrome or Edge (Playwright downloads no browser). One process per
 * member session, with its own browser profile (one per browser) under the app's data folder, so a site the user signs in to in that window stays signed in for that member in that
 * chat. Harness Team decides which calls run without asking (browserCallKind) and exposes only the tools below. File
 * upload and page JavaScript are offered when the user turns them on (BrowserSettings); Playwright's own
 * run_code_unsafe (code in this computer's Node process, not in the page) is never offered.
 *
 * browser_connect switches a member's browser to the user's own Chrome or Edge, in a profile the member picks from
 * browser_profiles: Playwright MCP's extension mode, through Playwright's extension in that profile (the user picks
 * the tab to share and allows it in the browser). The same approvals and page checks apply.
 */

const require = createRequire(import.meta.url);

export const BROWSER_TOOL_NAMES = [
  'browser_navigate',
  'browser_navigate_back',
  'browser_snapshot',
  'browser_find',
  'browser_click',
  'browser_type',
  'browser_fill_form',
  'browser_select_option',
  'browser_press_key',
  'browser_hover',
  'browser_wait_for',
  'browser_take_screenshot',
  'browser_tabs',
  'browser_handle_dialog',
  'browser_close',
  'browser_file_upload',
  'browser_evaluate',
  'browser_profiles',
  'browser_connect',
] as const;
export type BrowserToolName = (typeof BROWSER_TOOL_NAMES)[number];
export const isBrowserTool = (name: string): name is BrowserToolName => (BROWSER_TOOL_NAMES as readonly string[]).includes(name);

/** The Playwright MCP entry point, or null when the package is missing. */
export function browserCli(): string | null {
  try {
    const cli = join(dirname(require.resolve('@playwright/mcp/package.json')), 'cli.js');
    return existsSync(cli) ? cli : null;
  } catch {
    return null;
  }
}

export interface FoundBrowser {
  /** Playwright channel. */
  channel: Exclude<BrowserChoice, 'auto'>;
  /** The executable, passed to Playwright as is (so a browser installed for this user only is found too). */
  path: string;
}

export const BROWSER_CHANNELS = ['chrome', 'msedge'] as const satisfies readonly FoundBrowser['channel'][];

/** Where each browser is installed, for all users or for this user only. */
function candidates(channel: FoundBrowser['channel']): string[] {
  if (process.platform === 'win32') {
    const roots = [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter((x): x is string => !!x);
    const rel = {
      chrome: join('Google', 'Chrome', 'Application', 'chrome.exe'),
      msedge: join('Microsoft', 'Edge', 'Application', 'msedge.exe'),
    }[channel];
    return roots.map((r) => join(r, rel));
  }
  if (process.platform === 'darwin') {
    const app = {
      chrome: 'Google Chrome.app/Contents/MacOS/Google Chrome',
      msedge: 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    }[channel];
    return [join('/Applications', app), join(homedir(), 'Applications', app)];
  }
  return {
    chrome: ['/opt/google/chrome/chrome', '/usr/bin/google-chrome-stable', '/usr/bin/google-chrome'],
    msedge: ['/opt/microsoft/msedge/msedge', '/usr/bin/microsoft-edge-stable', '/usr/bin/microsoft-edge'],
  }[channel];
}

/** Installed browsers: each channel's executable, or null. */
export function installedBrowsers(): Record<FoundBrowser['channel'], string | null> {
  const find = (c: FoundBrowser['channel']) => candidates(c).find((p) => existsSync(p)) ?? null;
  return { chrome: find('chrome'), msedge: find('msedge') };
}

/** The browser to start: the chosen one; for auto, or when the chosen one is missing, Chrome, then Edge. */
export function findBrowser(choice: BrowserChoice = 'auto'): FoundBrowser | null {
  const have = installedBrowsers();
  const order: FoundBrowser['channel'][] = choice === 'auto' ? [...BROWSER_CHANNELS] : [choice, ...BROWSER_CHANNELS.filter((c) => c !== choice)];
  for (const channel of order) {
    const path = have[channel];
    if (path) return { channel, path };
  }
  return null;
}

/** Why chat members cannot use the browser on this computer (null = they can). */
export function browserUnavailable(embedded = false): 'package' | 'no_browser' | null {
  if (embedded) return null;
  if (!browserCli()) return 'package';
  if (!findBrowser()) return 'no_browser';
  return null;
}

/** Playwright's extension (Chrome Web Store), which lets Playwright MCP drive the user's running Chrome or Edge. */
export const PLAYWRIGHT_EXTENSION_ID = 'mmlmfjhmonkocbjadbfplnigmagldckm';
export const PLAYWRIGHT_EXTENSION_URL = `https://chromewebstore.google.com/detail/${PLAYWRIGHT_EXTENSION_ID}`;
const BROWSER_LABEL: Record<FoundBrowser['channel'], string> = { chrome: 'Google Chrome', msedge: 'Microsoft Edge' };

/** A profile of the user's own Chrome or Edge. */
export interface BrowserProfile {
  browser: FoundBrowser['channel'];
  /** Profile folder, e.g. "Default" or "Profile 1" (what Playwright's --profile-dir-name takes). */
  dir: string;
  /** The name the browser shows for it. */
  name: string;
  /** Playwright's extension is installed in it. */
  extension: boolean;
}

export function externalBrowserProfile(settings: BrowserSettings, profiles: BrowserProfile[] = browserProfiles()): BrowserProfile | undefined {
  const eligible = profiles.filter((p) => p.extension && !!installedBrowsers()[p.browser]);
  return eligible.find((p) => p.browser === settings.browser) ?? eligible[0];
}

/** The user's own browser data folder for each browser. */
function userDataDir(channel: FoundBrowser['channel'], env: NodeJS.ProcessEnv, home: string): string | null {
  if (process.platform === 'win32') {
    if (!env.LOCALAPPDATA) return null;
    return join(env.LOCALAPPDATA, ...(channel === 'chrome' ? ['Google', 'Chrome'] : ['Microsoft', 'Edge']), 'User Data');
  }
  if (process.platform === 'darwin') return join(home, 'Library', 'Application Support', channel === 'chrome' ? join('Google', 'Chrome') : 'Microsoft Edge');
  return join(home, '.config', channel === 'chrome' ? 'google-chrome' : 'microsoft-edge');
}

/**
 * The profiles of the user's Chrome and Edge, from each browser's profile list ("Local State"; only the folders and
 * names are read), and whether Playwright's extension is installed in each.
 */
export function browserProfiles(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): BrowserProfile[] {
  const out: BrowserProfile[] = [];
  for (const browser of BROWSER_CHANNELS) {
    const root = userDataDir(browser, env, home);
    if (!root) continue;
    let cache: Record<string, unknown> = {};
    try {
      const state = JSON.parse(readFileSync(join(root, 'Local State'), 'utf8'));
      const c = state?.profile?.info_cache;
      if (c && typeof c === 'object') cache = c;
    } catch {
      continue;
    }
    for (const [dir, info] of Object.entries(cache)) {
      if (!dir || dir.includes('/') || dir.includes('\\') || dir === '.' || dir === '..') continue;
      const name = info && typeof info === 'object' && typeof (info as { name?: unknown }).name === 'string' ? (info as { name: string }).name : dir;
      out.push({ browser, dir, name, extension: existsSync(join(root, dir, 'Extensions', PLAYWRIGHT_EXTENSION_ID)) });
    }
  }
  return out;
}

/** Starts a browser: the executable and its arguments. */
export type LaunchBrowser = (exe: string, args: string[]) => void;

const launchDetached: LaunchBrowser = (exe, args) => {
  const child = spawn(exe, args, { stdio: 'ignore', detached: true });
  child.on('error', () => {});
  child.unref();
};

/**
 * Opens the Web Store page of Playwright's extension in that profile of the user's Chrome or Edge (a running browser
 * opens it in a new tab), where the user adds it.
 */
export function openExtensionStore(browser: FoundBrowser['channel'], dir: string, launch: LaunchBrowser = launchDetached, profiles: () => BrowserProfile[] = () => browserProfiles()): void {
  const exe = installedBrowsers()[browser];
  if (!exe) throw new Error(`${BROWSER_LABEL[browser]} is not installed on this computer`);
  if (!profiles().some((p) => p.browser === browser && p.dir === dir)) throw new Error(`no ${BROWSER_LABEL[browser]} profile "${dir}"`);
  launch(exe, [`--profile-directory=${dir}`, PLAYWRIGHT_EXTENSION_URL]);
}

/**
 * The token of Playwright's extension in one profile, as the user pastes it from the extension's connect page: the
 * token alone or the whole PLAYWRIGHT_MCP_EXTENSION_TOKEN=... line. Throws when it does not look like one.
 */
export function parseExtensionToken(raw: string): string {
  const token = raw
    .trim()
    .replace(/^(?:export\s+|set\s+|\$env:)?PLAYWRIGHT_MCP_EXTENSION_TOKEN\s*=\s*/i, '')
    .replace(/^(["'])(.*)\1$/s, '$2')
    .replace(/\s+/g, '');
  if (!/^[A-Za-z0-9_-]{16,256}$/.test(token)) throw new Error('not a Playwright extension token');
  return token;
}

/**
 * Tokens of Playwright's extension, one per profile of the user's Chrome / Edge, encrypted with the system key store
 * like chat provider keys. Given to Playwright MCP (PLAYWRIGHT_MCP_EXTENSION_TOKEN) when it connects to that profile,
 * the extension connects without asking in the browser. Only whether a profile has one is shown, never the token.
 */
export class ExtensionTokens {
  private readonly files: KeyFiles;

  constructor(dataDir: string, box: SecretBox | null) {
    this.files = new KeyFiles(dataDir, box, 'browser-extension');
  }

  private id(browser: FoundBrowser['channel'], dir: string): string {
    return `${browser}-${Buffer.from(dir, 'utf8').toString('hex')}`;
  }

  get available(): boolean {
    return !!this.files.box;
  }

  has(browser: FoundBrowser['channel'], dir: string): boolean {
    return this.files.has(this.id(browser, dir));
  }

  save(browser: FoundBrowser['channel'], dir: string, raw: string): Promise<void> {
    return this.files.save(this.id(browser, dir), parseExtensionToken(raw));
  }

  load(browser: FoundBrowser['channel'], dir: string): Promise<string | null> {
    return this.files.load(this.id(browser, dir));
  }

  remove(browser: FoundBrowser['channel'], dir: string): void {
    this.files.remove(this.id(browser, dir));
  }
}

/** Which browser a member's browser tools drive: Harness Team's own, or a profile of the user's Chrome or Edge. */
export type BrowserConnection = { kind: 'own' } | { kind: 'user'; browser: FoundBrowser['channel']; dir: string; name: string };

export function connectionText(c: BrowserConnection): string {
  return c.kind === 'own' ? 'Harness Team’s own browser' : `${BROWSER_LABEL[c.browser]}, profile “${c.name}” (${c.dir})`;
}

/** The browser_profiles answer. */
export function profilesText(
  profiles: BrowserProfile[],
  current: BrowserConnection,
  installed: Record<FoundBrowser['channel'], string | null>,
  tokenSaved: (p: BrowserProfile) => boolean = () => false,
): string {
  const lines = [`Now: ${connectionText(current)}`, '', '- own: Harness Team’s own browser (its own profile; the user signs in there when needed)'];
  for (const p of profiles) {
    const state = !installed[p.browser]
      ? `${BROWSER_LABEL[p.browser]} is not installed`
      : p.extension
        ? tokenSaved(p)
          ? 'ready; connects without asking (token saved), in a new blank tab'
          : 'ready'
        : `needs Playwright’s extension, which the user installs in this profile: ${PLAYWRIGHT_EXTENSION_URL}`;
    lines.push(`- ${p.browser} "${p.dir}": “${p.name}” — ${state}`);
  }
  if (!profiles.length) lines.push('(no Chrome or Edge profile of the user found)');
  return lines.join('\n');
}

type BrowserPolicy = Omit<BrowserSettings, 'browser' | 'mode' | 'alwaysApps'>;
type StoredBrowserSettings = Pick<BrowserSettings, 'browser' | 'mode' | 'alwaysApps'> & Record<BrowserMode, BrowserPolicy>;

function browserPolicy(value: unknown): BrowserPolicy {
  const raw = value as Partial<Record<keyof BrowserPolicy, unknown>> | null;
  const d = DEFAULT_BROWSER_SETTINGS;
  return {
    fileUpload: typeof raw?.fileUpload === 'boolean' ? raw.fileUpload : d.fileUpload,
    evaluate: typeof raw?.evaluate === 'boolean' ? raw.evaluate : d.evaluate,
    autoModes: typeof raw?.autoModes === 'boolean' ? raw.autoModes : d.autoModes,
    blockPrivate: typeof raw?.blockPrivate === 'boolean' ? raw.blockPrivate : d.blockPrivate,
  };
}

/** Browser choice plus a separate policy per backend, persisted together in the data folder. */
export class BrowserSettingsFile {
  private readonly file: string;
  private readonly embedded: boolean;
  private cached: StoredBrowserSettings | null = null;

  constructor(dataDir: string, embedded = false) {
    this.file = join(dataDir, 'browser', 'settings.json');
    this.embedded = embedded;
  }

  private state(): StoredBrowserSettings {
    if (this.cached) return this.cached;
    let raw: Partial<Record<keyof (StoredBrowserSettings & BrowserPolicy), unknown>> = {};
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
      if (parsed && typeof parsed === 'object') raw = parsed;
    } catch {
      // missing or unreadable: the defaults
    }
    const d = DEFAULT_BROWSER_SETTINGS;
    this.cached = {
      browser: raw.browser === 'auto' || (BROWSER_CHANNELS as readonly unknown[]).includes(raw.browser) ? (raw.browser as BrowserChoice) : d.browser,
      ...(raw.mode === 'external' || raw.mode === 'embedded' ? { mode: raw.mode } : {}),
      // Old files used the same switches on both sides. Carry them into both profiles once.
      embedded: browserPolicy(raw.embedded ?? raw),
      external: browserPolicy(raw.external ?? raw),
      alwaysApps: Array.isArray(raw.alwaysApps)
        ? raw.alwaysApps
            .filter((a): a is AlwaysAllowedApp => !!a && typeof a === 'object' && typeof a.key === 'string' && !!a.key && typeof a.label === 'string')
            .map((a) => ({ key: a.key, label: a.label }))
        : [],
    };
    return this.cached;
  }

  private selected(s: StoredBrowserSettings): BrowserMode {
    return this.embedded ? s.mode ?? 'embedded' : 'external';
  }

  get(scope?: BrowserMode): BrowserSettings {
    const s = this.state();
    const mode = scope ?? this.selected(s);
    return { browser: s.browser, ...(s.mode ? { mode: s.mode } : {}), ...s[mode], alwaysApps: mode === 'external' ? s.alwaysApps : [] };
  }

  /** A Codex app approval answered with "always allow" earlier (and not removed in the settings since). */
  allowsApp(key: string): boolean {
    return this.state().alwaysApps.some((a) => a.key === key);
  }

  allowApp(key: string, label: string): void {
    const s = this.state();
    if (!s.alwaysApps.some((a) => a.key === key)) this.save({ ...s, alwaysApps: [...s.alwaysApps, { key, label }] });
  }

  set(next: BrowserSettingsUpdate): BrowserSettings {
    const s = this.state();
    // One switch changed in a window: the others stay as saved (also when another window changed them since).
    if ('change' in next) {
      const scope = next.scope ?? this.selected(s);
      const { browser, removeAlwaysApp, ...policy } = next.change;
      this.save({
        ...s,
        ...(scope === 'external' && browser ? { browser } : {}),
        ...(scope === 'external' && removeAlwaysApp ? { alwaysApps: s.alwaysApps.filter((a) => a.key !== removeAlwaysApp) } : {}),
        [scope]: browserPolicy({ ...s[scope], ...policy }),
      });
      return this.get();
    }
    // Older clients send the previous profile's full settings when switching modes.
    if (!('browser' in next) || (!next.scope && next.mode && next.mode !== this.selected(s))) {
      this.save({ ...s, mode: next.mode });
    } else {
      const scope = next.scope ?? this.selected(s);
      this.save({
        ...s,
        ...(scope === 'external' ? { browser: next.browser, alwaysApps: next.alwaysApps.map((app) => ({ ...app })) } : {}),
        [scope]: browserPolicy(next),
      });
    }
    return this.get();
  }

  private save(next: StoredBrowserSettings): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ ...next[this.selected(next)], ...next }, null, 2));
    renameSync(tmp, this.file);
    this.cached = next;
  }
}

const target = { type: 'string', description: 'Exact element reference (ref) from the page snapshot' };
const element = { type: 'string', description: 'What the element is, in a few words (shown to the user when the action asks for approval)' };
const obj = (properties: Record<string, unknown>, required: string[] = []) => ({ type: 'object', properties, ...(required.length ? { required } : {}), additionalProperties: false });

export function browserToolDefs(caps: MediaCaps, settings: Pick<BrowserSettings, 'fileUpload' | 'evaluate'>): ToolDef[] {
  const extra: ToolDef[] = [];
  if (settings.fileUpload)
    extra.push({
      name: 'browser_file_upload',
      description:
        'Choose the files for the file chooser the page has open (click the page\u2019s upload button first). Paths are absolute, or relative to your working folder. The user approves every upload.',
      parameters: obj({ paths: { type: 'array', items: { type: 'string' }, description: 'Files to upload' } }, ['paths']),
    });
  if (settings.evaluate)
    extra.push({
      name: 'browser_evaluate',
      description: 'Run JavaScript in the page and get its result: a function () => { ... }, or (element) => { ... } with an element.',
      parameters: obj({ function: { type: 'string', description: 'The function, as source code' }, element, target }, ['function']),
    });
  return [
    { name: 'browser_navigate', description: 'Open a URL in the browser (http or https).', parameters: obj({ url: { type: 'string', description: 'The URL to open' } }, ['url']) },
    { name: 'browser_navigate_back', description: 'Go back to the previous page.', parameters: obj({}) },
    {
      name: 'browser_snapshot',
      description: 'Read the current page as an accessibility tree with element refs. Use it after an action to see the page, and to find refs for clicking and typing.',
      parameters: obj({ target, depth: { type: 'number', description: 'Limit the depth of the tree' } }),
    },
    {
      name: 'browser_find',
      description: 'Search the current page snapshot for text (or a /regex/), returning the matching elements with their refs; cheaper than a whole snapshot.',
      parameters: obj({ text: { type: 'string', description: 'Case-insensitive text to find' }, regex: { type: 'string', description: 'Regular expression instead of text' }, maxResults: { type: 'number' } }),
    },
    {
      name: 'browser_click',
      description: 'Click an element of the page.',
      parameters: obj(
        {
          element,
          target,
          doubleClick: { type: 'boolean' },
          button: { type: 'string', enum: ['left', 'right', 'middle'] },
          modifiers: { type: 'array', items: { type: 'string', enum: ['Alt', 'Control', 'ControlOrMeta', 'Meta', 'Shift'] } },
        },
        ['element', 'target'],
      ),
    },
    {
      name: 'browser_type',
      description: 'Type text into an editable element.',
      parameters: obj(
        { element, target, text: { type: 'string' }, submit: { type: 'boolean', description: 'Press Enter after typing' }, slowly: { type: 'boolean', description: 'One character at a time' } },
        ['element', 'target', 'text'],
      ),
    },
    {
      name: 'browser_fill_form',
      description: 'Fill several form fields at once.',
      parameters: obj(
        {
          fields: {
            type: 'array',
            items: obj(
              {
                target,
                name: { type: 'string', description: 'Field name' },
                type: { type: 'string', enum: ['textbox', 'checkbox', 'radio', 'combobox', 'slider'] },
                value: { type: 'string', description: 'Text; true/false for a checkbox; the option text for a combobox' },
              },
              ['target', 'name', 'type', 'value'],
            ),
          },
        },
        ['fields'],
      ),
    },
    {
      name: 'browser_select_option',
      description: 'Select options in a dropdown.',
      parameters: obj({ element, target, values: { type: 'array', items: { type: 'string' } } }, ['element', 'target', 'values']),
    },
    { name: 'browser_press_key', description: 'Press a key, such as Enter, ArrowLeft or a.', parameters: obj({ key: { type: 'string' } }, ['key']) },
    { name: 'browser_hover', description: 'Move the mouse over an element.', parameters: obj({ element, target }, ['element', 'target']) },
    {
      name: 'browser_wait_for',
      description: 'Wait for text to appear or disappear, or for some seconds (at most 30).',
      parameters: obj({ time: { type: 'number' }, text: { type: 'string' }, textGone: { type: 'string' } }),
    },
    {
      name: 'browser_take_screenshot',
      description: caps.image
        ? 'Take a screenshot of the page (or of one element) and look at it. Use browser_snapshot to find elements to act on.'
        : 'Not useful for this model, which cannot look at images: use browser_snapshot.',
      parameters: obj({ element, target, fullPage: { type: 'boolean' } }),
    },
    {
      name: 'browser_tabs',
      description: 'List, open, close or select browser tabs.',
      parameters: obj({ action: { type: 'string', enum: ['list', 'new', 'close', 'select'] }, index: { type: 'number' }, url: { type: 'string', description: 'For new: URL to open' } }, ['action']),
    },
    { name: 'browser_handle_dialog', description: 'Accept or dismiss a dialog of the page.', parameters: obj({ accept: { type: 'boolean' }, promptText: { type: 'string' } }, ['accept']) },
    { name: 'browser_close', description: 'Close the page.', parameters: obj({}) },
    {
      name: 'browser_profiles',
      description:
        'List the browsers the browser tools can drive: Harness Team’s own browser (the default) and the profiles of the user’s own Google Chrome and Microsoft Edge, where the user is signed in to their sites.',
      parameters: obj({}),
    },
    {
      name: 'browser_connect',
      description:
        'Choose the browser the browser tools drive: "own" for Harness Team’s own browser, or "chrome" / "msedge" with a profile folder from browser_profiles to use the user’s open browser, signed in as the user. On the next browser call that browser shows a Playwright page where the user picks the tab to share and allows it: tell the user. A profile whose token is saved (browser_profiles) connects without asking, in a new blank tab.',
      parameters: obj(
        { browser: { type: 'string', enum: ['own', 'chrome', 'msedge'] }, profile: { type: 'string', description: 'Profile folder from browser_profiles, e.g. "Default" or "Profile 1"' } },
        ['browser'],
      ),
    },
    ...extra,
  ];
}

/** Arguments sent on: only what browserToolDefs offers (no file names, no other browser contexts). */
const ALLOWED_ARGS: Record<BrowserToolName, readonly string[]> = {
  browser_navigate: ['url'],
  browser_navigate_back: [],
  browser_snapshot: ['target', 'depth'],
  browser_find: ['text', 'regex', 'maxResults'],
  browser_click: ['element', 'target', 'doubleClick', 'button', 'modifiers'],
  browser_type: ['element', 'target', 'text', 'submit', 'slowly'],
  browser_fill_form: ['fields'],
  browser_select_option: ['element', 'target', 'values'],
  browser_press_key: ['key'],
  browser_hover: ['element', 'target'],
  browser_wait_for: ['time', 'text', 'textGone'],
  browser_take_screenshot: ['element', 'target', 'fullPage'],
  browser_tabs: ['action', 'index', 'url'],
  browser_handle_dialog: ['accept', 'promptText'],
  browser_close: [],
  browser_file_upload: ['paths'],
  browser_evaluate: ['function', 'element', 'target'],
  browser_profiles: [],
  browser_connect: ['browser', 'profile'],
};

export function browserArgs(name: BrowserToolName, args: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const k of ALLOWED_ARGS[name]) if (args[k] !== undefined) out[k] = args[k];
  if (name === 'browser_fill_form' && Array.isArray(out.fields)) {
    out.fields = out.fields.map((f) => {
      const o = (f && typeof f === 'object' ? f : {}) as Record<string, unknown>;
      return { target: o.target, name: o.name, type: o.type, value: o.value };
    });
  }
  if (name === 'browser_take_screenshot') out.scale = 'css';
  return out;
}

/**
 * What a call does to a site:
 * - observe: reads the page that is open, or only changes tabs (runs without asking);
 * - navigate: opens a URL (asks for that site);
 * - act: clicks, types, fills, runs JavaScript or answers a dialog on the page that is open (asks for that page's site);
 * - upload: sends files of this computer to the page that is open (asks every time, whatever was allowed before);
 * - connect: switches to the user's own Chrome or Edge (asks; switching back to Harness Team's browser does not).
 */
export type BrowserCallKind = { kind: 'observe' } | { kind: 'navigate'; url: string } | { kind: 'act' } | { kind: 'upload' } | { kind: 'connect' };

export function browserCallKind(name: BrowserToolName, args: Record<string, unknown>): BrowserCallKind {
  switch (name) {
    case 'browser_navigate':
      return { kind: 'navigate', url: typeof args.url === 'string' ? args.url : '' };
    case 'browser_tabs':
      return args.action === 'new' && typeof args.url === 'string' && args.url.trim() ? { kind: 'navigate', url: args.url } : { kind: 'observe' };
    case 'browser_click':
    case 'browser_type':
    case 'browser_fill_form':
    case 'browser_select_option':
    case 'browser_press_key':
    case 'browser_hover':
    case 'browser_handle_dialog':
    case 'browser_evaluate':
      return { kind: 'act' };
    case 'browser_file_upload':
      return { kind: 'upload' };
    case 'browser_connect':
      return args.browser === 'own' ? { kind: 'observe' } : { kind: 'connect' };
    default:
      return { kind: 'observe' };
  }
}

/**
 * A call that only reads what is already there and changes nothing: no page loaded, no tab opened, closed or selected,
 * no other browser connected. All a read-only review may use (#21957).
 */
export function browserCallOnlyReads(name: BrowserToolName, args: Record<string, unknown>): boolean {
  switch (name) {
    case 'browser_snapshot':
    case 'browser_find':
    case 'browser_take_screenshot':
    case 'browser_wait_for':
    case 'browser_profiles':
      return true;
    case 'browser_tabs':
      return args.action === 'list';
    default:
      return false;
  }
}

/** A call on the page that is open (act, upload): which page that is gets read again first, as it may have moved by itself. */
export function actsOnPage(name: BrowserToolName, raw: Record<string, unknown>): boolean {
  const k = browserCallKind(name, browserArgs(name, raw)).kind;
  return k === 'act' || k === 'upload';
}

/** One line for the approval card: what the action does. */
export function describeBrowserCall(name: BrowserToolName, args: Record<string, unknown>): string {
  const s = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v ?? ''));
  const el = typeof args.element === 'string' && args.element ? `“${args.element}”` : s(args.target);
  switch (name) {
    case 'browser_click':
      return `click ${el}`;
    case 'browser_type':
      return `type into ${el}: ${s(args.text)}${args.submit ? ' + Enter' : ''}`;
    case 'browser_fill_form':
      return `fill ${Array.isArray(args.fields) ? args.fields.map((f) => `${s((f as Record<string, unknown>)?.name)} = ${s((f as Record<string, unknown>)?.value)}`).join('; ') : ''}`;
    case 'browser_select_option':
      return `select ${s(args.values)} in ${el}`;
    case 'browser_press_key':
      return `press ${s(args.key)}`;
    case 'browser_hover':
      return `hover over ${el}`;
    case 'browser_handle_dialog':
      return `${args.accept ? 'accept' : 'dismiss'} the dialog${typeof args.promptText === 'string' ? `: ${args.promptText}` : ''}`;
    case 'browser_evaluate':
      return `run JavaScript${args.target !== undefined ? ` on ${el}` : ''}:\n${s(args.function)}`;
    case 'browser_file_upload':
      return `upload ${Array.isArray(args.paths) ? args.paths.map(s).join(', ') : ''}`;
    default:
      return name;
  }
}

const UPLOAD_MAX_FILES = 20;
const UPLOAD_MAX_BYTES = 100 * 1024 * 1024;

export interface UploadFile {
  /** Absolute path of the file the user approves. */
  path: string;
  size: number;
}

/**
 * Checks the files of browser_file_upload: absolute, or relative to the member's working folder; existing files (not
 * folders) of at most 100 MB, 20 at most; nothing of the app's data folder except chat attachments. Throws a message
 * for the model.
 */
export function prepareUploads(paths: unknown, workDir: string | null, dataDir: string): UploadFile[] {
  if (!Array.isArray(paths) || !paths.length || paths.some((p) => typeof p !== 'string' || !p.trim())) throw new Error('paths must be a non-empty list of file paths');
  if (paths.length > UPLOAD_MAX_FILES) throw new Error(`at most ${UPLOAD_MAX_FILES} files at a time`);
  const data = realPath(dataDir);
  const attachments = join(data, 'attachments');
  return (paths as string[]).map((raw) => {
    const p = raw.trim().replace(/^"(.*)"$/, '$1');
    if (!isAbsolute(p) && !workDir) throw new Error(`${p}: use an absolute path (this member has no working folder)`);
    const abs = isAbsolute(p) ? resolve(p) : resolve(workDir!, p);
    let st;
    try {
      st = statSync(abs);
    } catch {
      throw new Error(`${abs}: no such file`);
    }
    if (!st.isFile()) throw new Error(`${abs}: not a file`);
    if (st.size > UPLOAD_MAX_BYTES) throw new Error(`${abs}: larger than 100 MB`);
    const real = realPath(abs);
    if ((real === data || relativeInside(data, real) !== null) && relativeInside(attachments, real) === null) throw new Error(`${abs}: this file is not available`);
    return { path: abs, size: st.size };
  });
}

export function sizeText(n: number): string {
  return n < 1024 ? `${n} B` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / 1024 / 1024).toFixed(1)} MB`;
}

/** host[:port] of the page the browser shows (lower case), or null when there is none or it is not a web page. */
export function pageHost(url: string | null): string | null {
  if (!url) return null;
  try {
    const u = new URL(url);
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.host.toLowerCase() : null;
  } catch {
    return null;
  }
}

/** One browser call, checked and described for its approval card (chat members and runtime members share it). */
export interface BrowserPlan {
  /** The arguments Playwright gets (the URL normalized, upload paths absolute). */
  args: Record<string, unknown>;
  kind: BrowserCallKind;
  /** Site the call is about (the URL's, or the open page's), or null. */
  host: string | null;
  title: string;
  detail: string;
  /** The card's detail: for an action, the open page's URL under it. */
  shown: string;
  reason: string;
  options: ApprovalDecision[];
}

/** The profile browser_connect asks for, checked: installed browser, known profile, extension present. */
function connectTarget(args: Record<string, unknown>, profiles: () => BrowserProfile[]): BrowserProfile {
  const browser = args.browser;
  if (browser !== 'chrome' && browser !== 'msedge') throw new Error('browser must be "own", "chrome" or "msedge"');
  if (!installedBrowsers()[browser]) throw new Error(`${BROWSER_LABEL[browser]} is not installed on this computer`);
  const want = typeof args.profile === 'string' ? args.profile.trim() : '';
  const mine = profiles().filter((p) => p.browser === browser);
  const found = want ? (mine.find((p) => p.dir === want) ?? mine.find((p) => p.name.toLowerCase() === want.toLowerCase())) : mine.length === 1 ? mine[0] : undefined;
  if (!found) throw new Error(want ? `no ${BROWSER_LABEL[browser]} profile "${want}"; call browser_profiles to see them` : 'name the profile: call browser_profiles to see them');
  if (!found.extension) throw new Error(`Playwright’s extension is not installed in that profile; ask the user to install it there (${PLAYWRIGHT_EXTENSION_URL}) and try again`);
  return found;
}

/**
 * Checks one browser call against the browser settings (upload, page JavaScript), the URL rules and the upload rules,
 * and words its approval card in `lang`. Throws a message for the model.
 */
export function planBrowserCall(
  name: BrowserToolName,
  raw: Record<string, unknown>,
  ctx: {
    pageUrl: string | null;
    pageHost: string | null;
    workDir: string | null;
    dataDir: string;
    allowPrivate: boolean;
    lang: AgentLanguage;
    prefs: BrowserSettings;
    /** The user's Chrome / Edge profiles (browserProfiles()), for browser_connect. */
    profiles?: () => BrowserProfile[];
  },
): BrowserPlan {
  const zh = ctx.lang === 'zh';
  if (name === 'browser_file_upload' && !ctx.prefs.fileUpload) throw new Error('file upload is turned off in the browser settings');
  if (name === 'browser_evaluate' && !ctx.prefs.evaluate) throw new Error('page JavaScript is turned off in the browser settings');
  const args = browserArgs(name, raw);
  const kind = browserCallKind(name, args);
  if (name === 'browser_connect') {
    if (args.browser === 'own') return { args: { browser: 'own' }, kind, host: null, title: name, detail: '', shown: '', reason: '', options: ['allow', 'deny'] };
    const p = connectTarget(args, ctx.profiles ?? (() => browserProfiles()));
    args.browser = p.browser;
    args.profile = p.dir;
    args.name = p.name;
    const label = `${BROWSER_LABEL[p.browser]} · ${p.name}`;
    const reason = zh
      ? `连接你已打开的 ${BROWSER_LABEL[p.browser]}（个人资料「${p.name}」）：成员会以你在这个浏览器里的登录身份打开网站和操作。连接时浏览器里会让你选择要共享的标签页并允许`
      : `Connect to your open ${BROWSER_LABEL[p.browser]} (profile “${p.name}”): the member opens sites and acts on them signed in as you. The browser asks you to pick the tab to share and allow it`;
    return { args, kind, host: null, title: `${name} ${label}`, detail: label, shown: label, reason, options: ['allow', 'deny'] };
  }
  let uploads: UploadFile[] = [];
  if (kind.kind === 'upload') {
    uploads = prepareUploads(args.paths, ctx.workDir, ctx.dataDir);
    args.paths = uploads.map((f) => f.path);
  }
  let host: string | null;
  let title: string;
  let detail: string;
  if (kind.kind === 'navigate') {
    let url: URL;
    try {
      url = checkUrl(kind.url, ctx.allowPrivate);
    } catch (e) {
      throw new Error(e instanceof FetchError ? e.message : `failed: ${e instanceof Error ? e.message : String(e)}`);
    }
    args.url = url.href;
    host = url.host.toLowerCase();
    title = `${name} ${url.href.slice(0, 200)}`;
    detail = url.href;
  } else {
    host = ctx.pageHost;
    detail =
      kind.kind === 'upload'
        ? uploads.map((f) => `${f.path} (${sizeText(f.size)})`).join('\n')
        : kind.kind === 'act'
          ? describeBrowserCall(name, args)
          : JSON.stringify(args) === '{}'
            ? ''
            : JSON.stringify(args).slice(0, 500);
    title = kind.kind === 'upload' ? `${name} ${uploads.map((f) => basename(f.path)).join(', ').slice(0, 160)}` : kind.kind === 'act' ? `${name} ${detail.split('\n')[0]!.slice(0, 160)}` : name;
  }
  const where = host ?? (zh ? '当前页面' : 'the current page');
  const reason =
    kind.kind === 'navigate'
      ? zh
        ? `用浏览器打开 ${where} 的网页（网站会收到这个网址，页面内容会发给模型）`
        : `Open a page of ${where} in the browser (the site receives this URL, the model receives the page)`
      : kind.kind === 'upload'
        ? zh
          ? `把 ${uploads.length} 个文件交给 ${where} 的网页上传（网站会收到这些文件）`
          : `Give ${uploads.length} file(s) to the upload of a page of ${where} (the site receives these files)`
        : name === 'browser_evaluate'
          ? zh
            ? `在 ${where} 的网页里运行 JavaScript（能读写这个网页，并以你的登录身份访问这个网站）`
            : `Run JavaScript in a page of ${where} (it can read and change the page and reach the site as you)`
          : zh
            ? `在 ${where} 的网页上操作（网站会收到这次操作）`
            : `Act on a page of ${where} (the site receives this action)`;
  const options: ApprovalDecision[] = host && kind.kind !== 'upload' ? ['allow', 'allow_session', 'deny'] : ['allow', 'deny'];
  const shown = kind.kind !== 'navigate' && ctx.pageUrl ? `${detail}\n${ctx.pageUrl}` : detail;
  return { args, kind, host, title, detail, shown, reason, options };
}

export interface BrowserResult {
  text: string;
  media: ToolMedia[];
  isError: boolean;
  /** Playwright's text as it came (browser_tabs: the tab list). */
  raw: string;
}

/**
 * The URL of the current tab in a browser_tabs result (Playwright writes the tab list first, from its own state, not
 * from page content). A tab line is `- i: (current) [title](url)`; titles are not escaped, so with a `](` in the title
 * or the URL every reading is returned, and each must pass. null: no tab is open. Throws on anything else.
 */
export function currentTabUrls(raw: string): string[] | null {
  const lines = raw.split('\n');
  if (lines[0] !== '### Result') throw new Error('no tab list');
  const body: string[] = [];
  for (const l of lines.slice(1)) {
    if (l.startsWith('### ')) break;
    body.push(l);
  }
  if (body[0]?.startsWith('No open tabs')) return null;
  const current = body.filter((l) => /^- \d+: \(current\) \[/.test(l));
  if (current.length !== 1) throw new Error('no current tab in the tab list');
  let rest = current[0]!.replace(/^- \d+: \(current\) \[/, '').replace(/ \[crashed\]$/, '');
  if (!rest.endsWith(')')) throw new Error('unreadable tab line');
  rest = rest.slice(0, -1);
  const urls: string[] = [];
  for (let i = rest.indexOf(']('); i !== -1; i = rest.indexOf('](', i + 1)) urls.push(rest.slice(i + 2));
  if (!urls.length) throw new Error('unreadable tab line');
  return urls;
}

/** Which pages of a call may reach the model. */
export interface PageGate {
  /** No approvals in this mode (BrowserSettings.autoModes): any page may go to the model, within allowPrivate. */
  fullAccess: boolean;
  /** This computer and the local network may be reached (BrowserSettings.blockPrivate off). */
  allowPrivate: boolean;
  /** The site the user allowed for this call (opened, or acted on), if any. */
  approvedHost: string | null;
  /** Sites allowed for the session. */
  covers: (host: string) => boolean;
}

/**
 * Why the page the tab shows may not go to the model, or null. The tab may have left the site that was allowed: a
 * redirect, a script, a link. Its page then goes to the model only when it is the site allowed for this call, the
 * page already shown, or a site allowed for the session; this computer and the local network only when allowPrivate.
 */
export async function pageRefusal(urls: string[], gate: PageGate, shownHost: string | null): Promise<string | null> {
  for (const raw of urls) {
    let u: URL | null = null;
    try {
      u = new URL(raw);
    } catch {
      u = null;
    }
    if (!u || (u.protocol !== 'http:' && u.protocol !== 'https:')) {
      if (u && (u.protocol === 'about:' || u.protocol === 'chrome-error:')) continue;
      if (gate.fullAccess) continue;
      return `the page is at ${raw.slice(0, 200)}, which is not a web page; its content is withheld`;
    }
    if (!gate.allowPrivate && (await privateHost(u.hostname))) return `the page went to ${u.host}, which is this computer or the local network; its content is withheld`;
    if (gate.fullAccess) continue;
    const host = u.host.toLowerCase();
    if (host === gate.approvedHost || host === shownHost || gate.covers(host)) continue;
    return `the page went to ${u.href.slice(0, 300)}, a site the user has not allowed; its content is withheld. To read it, open that URL with browser_navigate (the user is asked).`;
  }
  return null;
}

export interface BrowserProcessOptions {
  /** Browser profiles (kept between sessions): one folder per browser in here. */
  profileRoot: string;
  /** Working folder of the process: Playwright MCP's own files (snapshots, screenshots) go here. */
  outDir: string;
  env: NodeJS.ProcessEnv;
  /** Which browser to start (read when the process starts). */
  choice: () => BrowserChoice;
  headless?: boolean;
  protocolLog?: string;
  /** The token of Playwright's extension in a profile of the user's browser (ExtensionTokens), when one is saved. */
  extensionToken?: (browser: FoundBrowser['channel'], dir: string) => Promise<string | null>;
  /** Whether such a token is saved (for browser_profiles), without reading it. */
  extensionTokenSaved?: (browser: FoundBrowser['channel'], dir: string) => boolean;
  embedded?: { bridge: EmbeddedBrowserBridge; roomId: string; agentId: string; settings: () => BrowserSettings };
}

const CALL_TIMEOUT_MS = 120_000;

/**
 * Playwright MCP's command line: Harness Team's own browser with its profile folder, or (userProfile) the user's own
 * Chrome / Edge in that profile, through Playwright's extension (no profile folder of ours, never headless).
 */
export function playwrightArgs(cli: string, found: FoundBrowser, userProfile: string | null, profileDir: string | null, outDir: string, headless: boolean): string[] {
  const common = ['--output-dir', outDir, '--no-webmcp', '--ignore-roots'];
  if (userProfile !== null) return [cli, '--extension', '--browser', found.channel, '--executable-path', found.path, '--profile-dir-name', userProfile, ...common];
  return [cli, '--browser', found.channel, '--executable-path', found.path, '--user-data-dir', profileDir!, ...common, ...(headless ? ['--headless'] : [])];
}

/** One Playwright MCP process. Started on the first call; the browser itself starts on the first page. */
/** A read-only turn's read that would open a page ('empty') or first read another site's page ('shared'). */
export class ReadOnlyRefusal extends Error {
  readonly reason: 'empty' | 'shared';
  constructor(reason: 'empty' | 'shared') {
    super(`read-only: ${reason}`);
    this.reason = reason;
  }
}

/** Reads of a shared tab's page: the first one by a member asks (BrowserProcess.sharedRead). */
const SHARED_READS: readonly BrowserToolName[] = ['browser_snapshot', 'browser_find', 'browser_wait_for', 'browser_take_screenshot'];

export class BrowserProcess {
  private rpc: JsonRpcProcess | null = null;
  private starting: Promise<JsonRpcProcess> | null = null;
  /**
   * URL of the current tab, from Playwright's tab list (never from page content): one reading, or more when the
   * tab line is ambiguous. null: no page.
   */
  pageUrls: string[] | null = null;
  /** Host of the page whose content last went to the model. */
  private shownHost: string | null = null;
  /** The browser the tools drive (browser_connect). */
  connection: BrowserConnection = { kind: 'own' };
  /** The user's own browser was just connected: the tab the user picks to share may go to the model. */
  private userPicksTab = false;
  private readonly opts: BrowserProcessOptions;
  private explicitConnection = false;
  private embeddedTarget: EmbeddedBrowserTarget | null = null;
  private embeddedRevision: string | null = null;
  private calls: Promise<unknown> = Promise.resolve();

  constructor(opts: BrowserProcessOptions) {
    this.opts = opts;
  }

  /** A member's overlapping MCP calls must not replace each other's approved target. */
  serialize<T>(call: () => Promise<T>): Promise<T> {
    const result = this.calls.then(call);
    this.calls = result.catch(() => {});
    return result;
  }

  private wantedConnection(): BrowserConnection {
    const desktop = this.opts.embedded;
    if (!desktop || this.explicitConnection) return this.connection;
    const settings = desktop.settings();
    const p = settings.mode === 'external' ? externalBrowserProfile(settings) : undefined;
    return p ? { kind: 'user', browser: p.browser, dir: p.dir, name: p.name } : { kind: 'own' };
  }

  /** In tool lists use the next connection; after prepare use the backend actually selected for this call. */
  settingsMode(prepared = false): BrowserMode {
    const connection = prepared ? this.connection : this.wantedConnection();
    return this.opts.embedded && connection.kind === 'own' ? 'embedded' : 'external';
  }

  /** readOnly: a read-only turn's read; what it may not do (open a tab, take one showing another site) throws ReadOnlyRefusal. */
  async prepare(name: BrowserToolName, args: Record<string, unknown>, turn: AbortSignal, signal: AbortSignal, readOnly = false): Promise<void> {
    const desktop = this.opts.embedded;
    this.embeddedTarget = null;
    this.embeddedRevision = null;
    if (!desktop) return;
    if (!this.explicitConnection) {
      await this.connect(this.wantedConnection());
    }
    if (name === 'browser_connect' || name === 'browser_profiles' || this.connection.kind !== 'own') return;
    const target = desktop.bridge.target(desktop.roomId, desktop.agentId, turn);
    const page = await desktop.bridge.prepare(target, name, browserArgs(name, args), signal, readOnly ? { host: this.shownHost } : undefined);
    if (page.refused) throw new ReadOnlyRefusal(page.refused);
    this.embeddedTarget = target;
    this.embeddedRevision = page.revision;
    this.pageUrls = page.url ? [page.url] : null;
  }

  /**
   * A read in a read-only turn, before prepare, found without taking, opening or loading a tab or starting a browser
   * (#22032): 'empty' when no page is open (the read would open one), 'shared' when it is the first read of a shared
   * tab this member was not shown (it would ask, see sharedRead); null: it may go on.
   */
  async readOnlyBlock(name: BrowserToolName, turn: AbortSignal, signal: AbortSignal): Promise<'empty' | 'shared' | null> {
    if (name === 'browser_profiles') return null;
    const desktop = this.opts.embedded;
    const connection = this.wantedConnection();
    if (!desktop || connection.kind !== 'own') {
      // Playwright's browser: nothing is open until it runs on that browser, or after its last tab list showed none
      // (closed with browser_close, say); a read would open it again. (Its window closed by the user is not known.)
      const running = this.rpc?.running && JSON.stringify(connection) === JSON.stringify(this.connection);
      return running && this.pageUrls?.length ? null : 'empty';
    }
    if (name === 'browser_tabs') return null; // the list, which takes no tab
    const page = await desktop.bridge.peek(desktop.bridge.target(desktop.roomId, desktop.agentId, turn), signal);
    if (!page) return 'empty';
    if (page.held) return null;
    const host = pageHost(page.url);
    return host && host !== this.shownHost && SHARED_READS.includes(name) ? 'shared' : null;
  }

  /** A shared tab can have been opened by someone else. Its first read asks for this member's own permission. */
  sharedRead(plan: BrowserPlan, name: BrowserToolName, lang: AgentLanguage): BrowserPlan {
    if (!this.embeddedTarget || plan.kind.kind !== 'observe' || !plan.host || plan.host === this.shownHost ||
        !SHARED_READS.includes(name)) return plan;
    return { ...plan, kind: { kind: 'act' }, reason: lang === 'zh'
      ? `允许这位成员读取共享标签页 ${plan.host}，网页内容会发给模型`
      : `Let this member read the shared tab at ${plan.host}. The page content is sent to the model.` };
  }

  private start(): Promise<JsonRpcProcess> {
    if (this.rpc?.running) return Promise.resolve(this.rpc);
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const cli = browserCli();
      const c = this.connection;
      const found = c.kind === 'user' ? (installedBrowsers()[c.browser] ? { channel: c.browser, path: installedBrowsers()[c.browser]! } : null) : findBrowser(this.opts.choice());
      if (!cli) throw new RpcError('missing @playwright/mcp');
      if (!found) throw new RpcError('no Google Chrome or Microsoft Edge found');
      mkdirSync(this.opts.outDir, { recursive: true });
      let profileDir: string | null = null;
      if (c.kind === 'own') {
        profileDir = join(this.opts.profileRoot, found.channel);
        mkdirSync(profileDir, { recursive: true });
      }
      const args = playwrightArgs(cli, found, c.kind === 'user' ? c.dir : null, profileDir, this.opts.outDir, !!this.opts.headless);
      // In the desktop app this process is Electron: run the script as plain Node.
      const env: NodeJS.ProcessEnv = { ...this.opts.env, ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: '1' } : {}) };
      if (c.kind === 'user') {
        // A saved token: the extension connects without asking in the browser (Playwright reads it from here only).
        // The user saved it for this profile in the settings (and can remove it there): no tab is picked then, the
        // member gets a new tab of its own. Without one the user picks the tab to share, also in the desktop app.
        const token = await this.opts.extensionToken?.(c.browser, c.dir).catch(() => null);
        if (token) env.PLAYWRIGHT_MCP_EXTENSION_TOKEN = token;
      }
      const rpc: JsonRpcProcess = new JsonRpcProcess(
        process.execPath,
        args,
        {
          onNotification: () => {},
          onServerRequest: (id) => rpc.respondError(id, -32601, 'not supported'),
          onExit: () => {
            if (this.rpc === rpc) this.rpc = null;
          },
        },
        { cwd: this.opts.outDir, env, name: 'Playwright MCP', protocolLog: this.opts.protocolLog },
      );
      rpc.start();
      try {
        await rpc.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'harness-team', version: '1' } }, 30_000);
      } catch (e) {
        await rpc.close();
        throw e;
      }
      rpc.notify('notifications/initialized');
      this.rpc = rpc;
      return rpc;
    })();
    return this.starting.finally(() => {
      this.starting = null;
    });
  }

  /** The current tab's URL, for the user to see. */
  get pageUrl(): string | null {
    return this.pageUrls?.join('\n') ?? null;
  }

  /** Host of the current tab, when every reading agrees. */
  get pageHost(): string | null {
    const hosts = new Set((this.pageUrls ?? []).map(pageHost));
    return hosts.size === 1 ? [...hosts][0]! : null;
  }

  /** Reads the current tab again (when the browser runs). */
  /**
   * browser_connect: the next call starts Playwright on that browser. The running one stops (Harness Team's own
   * window closes; the user's own browser stays open).
   */
  async connect(next: BrowserConnection): Promise<void> {
    const same = JSON.stringify(next) === JSON.stringify(this.connection);
    if (same) return;
    await this.stop();
    this.connection = next;
    this.userPicksTab = next.kind === 'user';
  }

  async readPage(signal: AbortSignal): Promise<void> {
    if (this.embeddedTarget && this.opts.embedded) {
      const page = await this.opts.embedded.bridge.page(this.embeddedTarget, signal);
      this.pageUrls = page.url ? [page.url] : null;
      return;
    }
    if (!this.rpc?.running) {
      this.pageUrls = null;
      return;
    }
    const r = await this.call('browser_tabs', { action: 'list' }, signal);
    this.pageUrls = currentTabUrls(r.raw);
  }

  /**
   * Before a call: refuses a URL to open, or a page to act on, that is this computer or the local network (a name
   * may resolve there). Throws a message for the model.
   */
  async checkTarget(plan: BrowserPlan, allowPrivate: boolean): Promise<void> {
    if (allowPrivate || plan.kind.kind === 'observe' || plan.kind.kind === 'connect') return;
    const urls = plan.kind.kind === 'navigate' ? [String(plan.args.url)] : (this.pageUrls ?? []);
    for (const raw of urls) {
      let u: URL;
      try {
        u = new URL(raw);
      } catch {
        continue;
      }
      if ((u.protocol === 'http:' || u.protocol === 'https:') && (await privateHost(u.hostname))) {
        throw new Error(`${u.host} is this computer or the local network; the browser does not open or act on it`);
      }
    }
  }

  /**
   * After a call: reads which page the tab shows now and returns why it may not go to the model (null: it may).
   * browser_tabs answers with the tab list itself.
   */
  async checkPage(name: BrowserToolName, r: BrowserResult, gate: PageGate, signal: AbortSignal): Promise<string | null> {
    if (name === 'browser_close') {
      this.pageUrls = null;
      this.shownHost = null;
      return null;
    }
    // Switching to another browser forgot the page already (stop); choosing the one in use again changes nothing, and
    // its open page stays known (a read-only turn may read it, #22306).
    if (name === 'browser_connect' || name === 'browser_profiles') return null;
    try {
      if (!this.embeddedTarget && name === 'browser_tabs' && !r.isError) this.pageUrls = currentTabUrls(r.raw);
      else await this.readPage(signal);
    } catch (e) {
      this.shownHost = null;
      return `could not confirm which page is open (${e instanceof Error ? e.message : String(e)}); its content is withheld`;
    }
    // The first page after connecting the user's browser is the tab the user picked to share.
    if (this.userPicksTab && this.rpc?.running) {
      this.userPicksTab = false;
      if (!r.isError) this.shownHost = this.pageHost;
    }
    const refusal = await pageRefusal(this.pageUrls ?? [], gate, this.shownHost);
    this.shownHost = refusal ? null : this.pageHost;
    return refusal;
  }

  async call(name: BrowserToolName, args: Record<string, unknown>, signal: AbortSignal): Promise<BrowserResult> {
    const answer = (text: string): BrowserResult => ({ text, media: [], isError: false, raw: text });
    if (name === 'browser_profiles')
      return answer(profilesText(browserProfiles(), this.connection, installedBrowsers(), (p) => !!this.opts.extensionTokenSaved?.(p.browser, p.dir)));
    if (name === 'browser_connect') {
      const next: BrowserConnection =
        args.browser === 'chrome' || args.browser === 'msedge'
          ? { kind: 'user', browser: args.browser, dir: String(args.profile), name: String(args.name ?? args.profile) }
          : { kind: 'own' };
      this.explicitConnection = true;
      await this.connect(next);
      return answer(
        next.kind === 'own'
          ? `Now using ${connectionText(next)}.`
          : `Now using ${connectionText(next)}. On the next browser call, ${BROWSER_LABEL[next.browser]} shows Playwright’s page asking the user to pick the tab to share and allow it; ask the user to do that (the call waits up to 2 minutes).`,
      );
    }
    if (this.embeddedTarget && this.opts.embedded)
      return this.opts.embedded.bridge.call(this.embeddedTarget, name, args, this.embeddedRevision, signal);
    const rpc = await this.start();
    const aborted = new Promise<never>((_, reject) => {
      if (signal.aborted) reject(new RpcError('cancelled: the user stopped the turn'));
      signal.addEventListener('abort', () => reject(new RpcError('cancelled: the user stopped the turn')), { once: true });
    });
    aborted.catch(() => {});
    const r = await Promise.race([rpc.request<{ content?: unknown[]; isError?: boolean }>('tools/call', { name, arguments: args }, CALL_TIMEOUT_MS), aborted]);
    const texts: string[] = [];
    const media: ToolMedia[] = [];
    for (const c of Array.isArray(r?.content) ? r.content : []) {
      const item = c as { type?: string; text?: string; data?: string; mimeType?: string };
      if (item.type === 'text' && typeof item.text === 'string') texts.push(item.text);
      else if (item.type === 'image' && typeof item.data === 'string') media.push({ type: 'image', mime: item.mimeType || 'image/png', data: item.data, name: 'screenshot' });
    }
    const raw = texts.join('\n');
    return { text: tidy(raw), media, isError: !!r?.isError, raw };
  }

  /**
   * Copies approved files into this process's folder (Playwright reads files only there) under their own names, and
   * returns the copies. The browser may read them when the page sends the form, so they stay until the session ends.
   */
  stageUploads(files: UploadFile[]): string[] {
    const dir = join(this.opts.outDir, 'uploads', randomUUID());
    mkdirSync(dir, { recursive: true });
    const used = new Set<string>();
    return files.map((f, i) => {
      let name = basename(f.path);
      if (used.has(name.toLowerCase())) name = `${i + 1}-${name}`;
      used.add(name.toLowerCase());
      const to = join(dir, name);
      copyFileSync(f.path, to);
      return to;
    });
  }

  /** Stops Playwright (the next call starts it again). */
  private async stop(): Promise<void> {
    const rpc = this.rpc ?? (await this.starting?.catch(() => null)) ?? null;
    this.rpc = null;
    this.pageUrls = null;
    this.shownHost = null;
    await rpc?.close().catch(() => {});
  }

  async close(): Promise<void> {
    await this.stop();
    try {
      rmSync(join(this.opts.outDir, 'uploads'), { recursive: true, force: true });
    } catch {
      // a copy the browser still holds: removed with the next session
    }
  }
}

/**
 * The model reads results, not Playwright's files: the generated code is left out, and links to files Playwright
 * wrote (snapshots, screenshots) become a hint or plain text.
 */
export function tidy(text: string): string {
  return text
    .replace(/### Ran Playwright code\n```[a-z]*\n[\s\S]*?\n```\n?/g, '')
    .replace(/^- \[Snapshot\]\([^)]*\)$/gm, '- (call browser_snapshot to read the page)')
    .replace(/\[([^\]\n]+)\]\((?!https?:)[^)\n]*\)/g, '$1')
    .trim();
}
