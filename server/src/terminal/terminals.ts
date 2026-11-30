import { execFile } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import serializePkg from '@xterm/addon-serialize';
import headlessPkg from '@xterm/headless';
import pty from 'node-pty';
import type { ServerEventInput, TerminalShellId, TerminalShellsResponse, TerminalSnapshot, TerminalTab } from '../../../shared/protocol.ts';
import { setAgentShellPref } from './shell-pref.ts';
import { agentShell, defaultShell, detectShells, type ShellLaunch } from './shells.ts';

/**
 * Chat terminals (docs/TERMINAL_DESIGN.md): tabs per chat, each a real shell in a pseudo-terminal (node-pty; ConPTY
 * on Windows), shown in the chat's terminal panel. A headless xterm keeps each tab's screen and scrollback, for a panel
 * opened later (snapshot) and for members reading it as text. Shells members use are started with an integration that
 * marks prompts and finished commands with their exit code (OSC 133, carrying a per-tab nonce so a program printing
 * the same sequence cannot fake it).
 */

const { Terminal: Headless } = headlessPkg as unknown as typeof import('@xterm/headless');
const { SerializeAddon } = serializePkg as unknown as typeof import('@xterm/addon-serialize');

type HeadlessTerminal = InstanceType<typeof Headless>;
type Marker = NonNullable<ReturnType<HeadlessTerminal['registerMarker']>>;

const COLS = 120;
const ROWS = 30;
const SCROLLBACK = 5000;
const FLUSH_MS = 16;

export class TerminalError extends Error {
  readonly status: number;
  readonly zh: string;
  constructor(status: number, en: string, zh: string) {
    super(en);
    this.status = status;
    this.zh = zh;
  }
}

/** The global terminal shell (TERMINAL_DESIGN §2): one small file in the data folder. */
export class TerminalSettingsFile {
  private readonly file: string;
  private cached: { shell: TerminalShellId | null } | undefined;
  constructor(dataDir: string) {
    this.file = join(dataDir, 'terminal-settings.json');
  }
  get(): { shell: TerminalShellId | null } {
    if (this.cached) return this.cached;
    try {
      const v = JSON.parse(readFileSync(this.file, 'utf8')) as { shell?: unknown };
      this.cached = { shell: typeof v.shell === 'string' && v.shell ? v.shell : null };
    } catch {
      this.cached = { shell: null };
    }
    return this.cached;
  }
  set(shell: TerminalShellId): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify({ shell }));
    renameSync(tmp, this.file);
    this.cached = { shell };
  }
}

/** PowerShell (7 and 5.1) integration, given as -EncodedCommand after the user's profile (no script file: execution policy does not apply). */
function powershellIntegration(nonce: string): string {
  return [
    `$global:__htNonce = '${nonce}'`,
    '$global:__htLastHist = -1',
    '$global:__htFirst = $true',
    '$global:__htPrompt = $function:prompt',
    'function global:prompt {',
    '  $ok = $global:?',
    '  $native = $global:LASTEXITCODE',
    '  $e = [char]27; $b = [char]7',
    '  $h = Get-History -Count 1',
    "  $out = ''",
    '  if (-not $global:__htFirst) {',
    '    if ($h -and $h.Id -ne $global:__htLastHist) {',
    '      $code = if ($ok) { 0 } elseif ($native -is [int] -and $native -ne 0) { $native } else { 1 }',
    '      $out += "$e]133;D;$code;nonce=$($global:__htNonce)$b"',
    '    } else { $out += "$e]133;D;nonce=$($global:__htNonce)$b" }',
    '  }',
    '  $global:__htFirst = $false',
    '  if ($h) { $global:__htLastHist = $h.Id }',
    '  $here = $executionContext.SessionState.Path.CurrentFileSystemLocation.ProviderPath',
    '  $out += "$e]133;A;nonce=$($global:__htNonce);cwd=$here$b"',
    '  $p = if ($global:__htPrompt) { & $global:__htPrompt } else { "PS $($executionContext.SessionState.Path.CurrentLocation)> " }',
    '  $global:LASTEXITCODE = $native',
    '  return $out + $p + "$e]133;B;nonce=$($global:__htNonce)$b"',
    '}',
  ].join('\n');
}

/** bash integration (Git Bash; bash elsewhere): the user's own startup files first, then the marks. */
function bashIntegration(nonce: string, git: boolean): string {
  return [
    ...(git ? ['[ -f /etc/profile ] && . /etc/profile'] : []),
    'if [ -f ~/.bash_profile ]; then . ~/.bash_profile; elif [ -f ~/.bashrc ]; then . ~/.bashrc; fi',
    `__ht_nonce='${nonce}'`,
    '__ht_first=1',
    '__ht_prompt() {',
    '  local ec=$?',
    `  if [ -z "$__ht_first" ]; then printf '\\033]133;D;%s;nonce=%s\\007' "$ec" "$__ht_nonce"; fi`,
    '  __ht_first=',
    `  printf '\\033]133;A;nonce=%s;cwd=%s\\007' "$__ht_nonce" "${git ? '$(pwd -W 2>/dev/null || pwd)' : '$PWD'}"`,
    '  return $ec',
    '}',
    'PROMPT_COMMAND="__ht_prompt${PROMPT_COMMAND:+;$PROMPT_COMMAND}"',
    'PS1="${PS1}\\[\\033]133;B;nonce=${__ht_nonce}\\007\\]"',
    '',
  ].join('\n');
}

/**
 * node-pty 1.1 on Windows (ConPTY) frees its output worker and the pseudo-console only in kill(), which forks a helper
 * that cannot attach once the shell has gone (and prints "AttachConsole failed"). After the shell has exited, the two
 * are freed here directly; otherwise kill(). Without this the output worker keeps Node from exiting.
 */
function releasePty(proc: pty.IPty): void {
  const agent = (proc as unknown as {
    _agent?: { _conoutSocketWorker?: { dispose(): void }; _ptyNative?: { kill(pty: number, dll: boolean): void }; _pty?: number; _useConptyDll?: boolean; _inSocket?: { destroy(): void } };
  })._agent;
  if (process.platform !== 'win32' || !agent?._conoutSocketWorker || !agent._ptyNative || agent._pty === undefined) {
    try {
      proc.kill();
    } catch {
      // already gone
    }
    return;
  }
  try {
    agent._inSocket?.destroy();
  } catch {
    // already closed
  }
  try {
    agent._ptyNative.kill(agent._pty, !!agent._useConptyDll);
  } catch {
    // already closed
  }
  try {
    agent._conoutSocketWorker.dispose();
  } catch {
    // already disposed
  }
}

interface Mark {
  kind: 'A' | 'B' | 'D';
  code?: number;
  /** A: the shell's current folder (the rest of the payload after `;cwd=`). */
  cwd?: string;
}

/** Parses an OSC 133 payload carrying this tab's nonce (others are ignored). */
export function parseMark(payload: string, nonce: string): Mark | null {
  const at = payload.indexOf(';cwd=');
  const head = at >= 0 ? payload.slice(0, at) : payload;
  const parts = head.split(';');
  const kind = parts[0];
  if (kind !== 'A' && kind !== 'B' && kind !== 'D') return null;
  if (!parts.includes(`nonce=${nonce}`)) return null;
  const n = kind === 'D' && parts[1] !== undefined && /^-?\d+$/.test(parts[1]) ? Number(parts[1]) : undefined;
  const cwd = kind === 'A' && at >= 0 ? payload.slice(at + 5) : undefined;
  return { kind, ...(n !== undefined ? { code: n } : {}), ...(cwd ? { cwd } : {}) };
}

interface Tab {
  info: TerminalTab;
  shell: ShellLaunch;
  proc: pty.IPty;
  term: HeadlessTerminal;
  serialize: InstanceType<typeof SerializeAddon>;
  nonce: string;
  /** The shell reports prompts and exit codes. */
  integrated: boolean;
  /** At a prompt (integration): ready for the next command. */
  atPrompt: boolean;
  /** The prompt has been printed in full (its end mark, B, came last): a command typed now starts after it. */
  promptShown: boolean;
  /** The user typed into it: members no longer type there (TERMINAL_DESIGN §5.1). */
  userTyped: boolean;
  seq: number;
  /** The last seq the headless terminal has taken in (what a snapshot holds). */
  written: number;
  pending: string[];
  timer: ReturnType<typeof setTimeout> | null;
  onMark: ((m: Mark) => void) | null;
  scriptFile: string | null;
  /**
   * Where the last finished command's output ended. A marker, not a line number: once the scrollback is full, every
   * new line drops the oldest and the numbers shift under it (Astra #11341).
   */
  doneMarker: Marker | null;
  /** The column on that line where it ended (the next prompt starts there). */
  doneCol: number;
  /** Closed: late output and the exit are ignored. */
  closed: boolean;
  /** The shell's current folder, as its last prompt reported it. */
  cwdNow: string | null;
  /** The shell process has ended. */
  procExited: boolean;
}

/** The cursor's line in the whole buffer (scrollback included). */
/** Two folders are the same (any separator; Windows: any case). Unknown (null) is never the same. */
function sameDir(a: string | null, b: string): boolean {
  if (!a) return false;
  const norm = (p: string) => {
    const r = resolve(p.replace(/[\\/]+$/, '') || p);
    return process.platform === 'win32' ? r.toLowerCase() : r;
  };
  return norm(a) === norm(b);
}

/** The environment without Harness Team's and Electron's own variables. */
function withoutOwn(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (v !== undefined && !/^(HT_|ELECTRON_)/i.test(k)) env[k] = v;
  return env;
}

function absoluteLine(term: HeadlessTerminal): number {
  const b = term.buffer.active;
  return b.baseY + b.cursorY;
}

/** Buffer lines `from`…`to` as text (the last one up to column `toCol`, when given), wrapped lines joined back. */
export function bufferText(term: HeadlessTerminal, from: number, to: number, toCol?: number): string {
  const b = term.buffer.active;
  const out: string[] = [];
  for (let i = Math.max(0, from); i <= Math.min(to, b.length - 1); i++) {
    const line = b.getLine(i);
    if (!line) continue;
    const text = i === to && toCol !== undefined ? line.translateToString(true, 0, toCol) : line.translateToString(true);
    if (line.isWrapped && out.length) out[out.length - 1] += text;
    else out.push(text);
  }
  while (out.length && !out[out.length - 1]!.trim()) out.pop();
  return out.join('\n');
}

export class Terminals {
  private readonly tabs = new Map<string, Tab>();
  private shellCache: { at: number; shells: ShellLaunch[] } | null = null;
  readonly settings: TerminalSettingsFile;
  private readonly dataDir: string;
  private readonly publish: (e: ServerEventInput) => void;

  /** The environment of members' tabs (the one run_command uses). */
  private readonly memberEnv: () => NodeJS.ProcessEnv;

  constructor(opts: { dataDir: string; publish: (e: ServerEventInput) => void; memberEnv?: () => NodeJS.ProcessEnv }) {
    this.dataDir = opts.dataDir;
    this.publish = opts.publish;
    this.memberEnv = opts.memberEnv ?? (() => withoutOwn(process.env));
    this.settings = new TerminalSettingsFile(opts.dataDir);
    void this.refreshPref().catch(() => {});
  }

  /** The shell the user chose for members, for the runtimes that follow it (shell-pref.ts); null until chosen. */
  async chosenForAgents(): Promise<ShellLaunch | null> {
    return this.settings.get().shell ? this.forAgents() : null;
  }

  private async refreshPref(): Promise<void> {
    const s = await this.chosenForAgents();
    setAgentShellPref(s?.file && (s.kind === 'powershell' || s.kind === 'bash') ? { id: s.id, file: s.file, kind: s.kind } : null);
  }

  async shells(fresh = false): Promise<ShellLaunch[]> {
    if (!fresh && this.shellCache && Date.now() - this.shellCache.at < 30_000) return this.shellCache.shells;
    const shells = await detectShells();
    this.shellCache = { at: Date.now(), shells };
    return shells;
  }

  /** The chosen shell if still available, else the default. */
  async selected(): Promise<TerminalShellId> {
    const shells = await this.shells();
    const chosen = this.settings.get().shell;
    return chosen && shells.some((s) => s.id === chosen && s.available) ? chosen : defaultShell(shells);
  }

  async describe(): Promise<TerminalShellsResponse> {
    const shells = await this.shells(true);
    const strip = ({ id, label, available, reason, agent }: ShellLaunch) => ({ id, label, available, ...(reason ? { reason } : {}), agent });
    const supported = shells.some((s) => s.available);
    return {
      supported,
      ...(supported ? {} : { why: { zh: '这台电脑上找不到可用的终端', en: 'No terminal shell was found on this computer' } }),
      shells: shells.map(strip),
      selected: await this.selected(),
    };
  }

  async choose(id: TerminalShellId): Promise<TerminalShellId> {
    const shells = await this.shells(true);
    const s = shells.find((x) => x.id === id);
    if (!s) throw new TerminalError(400, 'No such shell', '没有这个终端');
    if (!s.available) throw new TerminalError(400, s.reason?.en ?? 'This shell is not available', s.reason?.zh ?? '这个终端不可用');
    this.settings.set(id);
    await this.refreshPref();
    this.publish({ type: 'terminal.settings', selected: id });
    return id;
  }

  /** The shell members run commands in (the chosen one, or Windows PowerShell when members cannot use it). */
  async forAgents(): Promise<ShellLaunch | null> {
    return agentShell(await this.shells(), await this.selected());
  }

  list(roomId: string): TerminalTab[] {
    return [...this.tabs.values()].filter((t) => t.info.roomId === roomId).map((t) => ({ ...t.info }));
  }

  private tab(roomId: string, tabId: string): Tab {
    const t = this.tabs.get(tabId);
    if (!t || t.info.roomId !== roomId) throw new TerminalError(404, 'No such terminal tab', '没有这个终端标签');
    return t;
  }

  /** Opens a tab in `cwd` with `shellId` (default: the global shell). */
  async open(roomId: string, opts: { cwd: string; title?: string; owner: TerminalTab['owner']; shellId?: TerminalShellId }): Promise<TerminalTab> {
    const shells = await this.shells();
    const id = opts.shellId ?? (opts.owner.kind === 'agent' ? (await this.forAgents())?.id : await this.selected());
    const shell = shells.find((s) => s.id === id && s.available);
    if (!shell?.file) throw new TerminalError(409, 'No terminal shell is available', '没有可用的终端');
    if (!existsSync(opts.cwd)) throw new TerminalError(400, 'The folder does not exist', '目录不存在');
    const nonce = randomBytes(12).toString('hex');
    const tabId = randomUUID();
    let args: string[] = [];
    let scriptFile: string | null = null;
    // Members' tabs: as run_command (no provider keys, no API keys, nothing of Harness Team's or Electron's); the
    // user's own tabs keep the user's environment, without Harness Team's and Electron's variables.
    const base = opts.owner.kind === 'agent' ? this.memberEnv() : withoutOwn(process.env);
    const env: Record<string, string> = { ...(base as Record<string, string>), TERM: 'xterm-256color' };
    if (shell.kind === 'powershell') {
      args = ['-NoLogo', '-NoExit', '-EncodedCommand', Buffer.from(powershellIntegration(nonce), 'utf16le').toString('base64')];
    } else if (shell.kind === 'bash') {
      const dir = join(this.dataDir, 'terminal');
      mkdirSync(dir, { recursive: true });
      scriptFile = join(dir, `ht-bash-${tabId}.sh`);
      writeFileSync(scriptFile, bashIntegration(nonce, shell.id === 'gitbash'));
      args = ['--rcfile', scriptFile.replace(/\\/g, '/'), '-i'];
      if (shell.id === 'gitbash') {
        env.CHERE_INVOKING = '1';
        env.MSYSTEM ||= 'MINGW64';
      }
    } else if (shell.id.startsWith('wsl:')) {
      args = ['-d', shell.id.slice(4), '--cd', opts.cwd];
    }
    const proc = pty.spawn(shell.file, args, { name: 'xterm-256color', cols: COLS, rows: ROWS, cwd: opts.cwd, env });
    const term = new Headless({ cols: COLS, rows: ROWS, scrollback: SCROLLBACK, allowProposedApi: true });
    const serialize = new SerializeAddon();
    term.loadAddon(serialize);
    const info: TerminalTab = {
      id: tabId,
      roomId,
      title: (opts.title ?? '').trim().slice(0, 60) || shell.label,
      shell: shell.id,
      cwd: opts.cwd,
      owner: opts.owner,
      running: false,
      createdAt: new Date().toISOString(),
      cols: COLS,
      rows: ROWS,
    };
    const tab: Tab = {
      info,
      shell,
      proc,
      term,
      serialize,
      nonce,
      integrated: shell.kind !== 'none',
      atPrompt: false,
      promptShown: false,
      userTyped: false,
      seq: 0,
      written: 0,
      pending: [],
      timer: null,
      onMark: null,
      scriptFile,
      doneMarker: null,
      doneCol: 0,
      closed: false,
      cwdNow: null,
      procExited: false,
    };
    term.parser.registerOscHandler(133, (payload) => {
      const m = parseMark(payload, nonce);
      if (m) {
        if (m.kind === 'A' || m.kind === 'B') tab.atPrompt = true;
        tab.promptShown = m.kind === 'B';
        if (m.cwd) tab.cwdNow = m.cwd;
        if (m.kind === 'D') {
          // Where the command's output ends (the next prompt follows).
          tab.doneMarker?.dispose();
          tab.doneMarker = term.registerMarker(0) ?? null;
          tab.doneCol = term.buffer.active.cursorX;
          if (tab.info.running) {
            tab.info.running = false;
            this.publish({ type: 'terminal.tab', roomId, tab: { ...tab.info } });
          }
        }
        tab.onMark?.(m);
      }
      return true;
    });
    proc.onData((d) => this.output(tab, d));
    proc.onExit(({ exitCode }) => {
      tab.procExited = true;
      // After the last output has come through (node-pty flushes for a moment after the exit).
      if (process.platform === 'win32') setTimeout(() => releasePty(proc), 1500);
      if (tab.closed) return;
      this.flush(tab);
      tab.info.exitCode = exitCode;
      tab.info.running = false;
      tab.onMark?.({ kind: 'D', code: exitCode });
      this.publish({ type: 'terminal.tab', roomId, tab: { ...tab.info } });
    });
    this.tabs.set(tabId, tab);
    this.publish({ type: 'terminal.tab', roomId, tab: { ...info } });
    return { ...info };
  }

  private output(tab: Tab, data: string): void {
    if (tab.closed) return;
    tab.pending.push(data);
    tab.timer ??= setTimeout(() => this.flush(tab), FLUSH_MS);
  }

  private flush(tab: Tab): void {
    if (tab.timer) clearTimeout(tab.timer);
    tab.timer = null;
    if (!tab.pending.length) return;
    const data = tab.pending.join('');
    tab.pending = [];
    const seq = ++tab.seq;
    tab.term.write(data, () => {
      tab.written = seq;
    });
    this.publish({ type: 'terminal.data', roomId: tab.info.roomId, tabId: tab.info.id, seq, data });
  }

  /** The user's keystrokes from the panel. */
  input(roomId: string, tabId: string, data: string): void {
    const tab = this.tab(roomId, tabId);
    if (tab.info.exitCode !== undefined) return;
    tab.userTyped = true;
    tab.proc.write(data);
  }

  resize(roomId: string, tabId: string, cols: number, rows: number): void {
    const tab = this.tab(roomId, tabId);
    const c = Math.max(20, Math.min(500, Math.floor(cols)));
    const r = Math.max(5, Math.min(200, Math.floor(rows)));
    if (tab.info.exitCode === undefined) tab.proc.resize(c, r);
    tab.term.resize(c, r);
    // Viewers elsewhere (a paired device) lay the screen out at this size.
    if (tab.info.cols !== c || tab.info.rows !== r) {
      tab.info.cols = c;
      tab.info.rows = r;
      this.publish({ type: 'terminal.tab', roomId, tab: { ...tab.info } });
    }
  }

  /** What the tab shows now, and the last data seq it includes (TerminalSnapshot). */
  snapshot(roomId: string, tabId: string): Promise<TerminalSnapshot> {
    const tab = this.tab(roomId, tabId);
    this.flush(tab);
    // After the headless terminal has taken in everything already sent.
    return new Promise((resolve) => tab.term.write('', () => resolve({ data: tab.serialize.serialize(), seq: tab.written })));
  }

  /** Closes a tab at once; the promise resolves when its shell has exited (callers need not wait). */
  close(roomId: string, tabId: string): Promise<void> {
    const tab = this.tab(roomId, tabId);
    const ended = this.kill(tab);
    this.tabs.delete(tabId);
    this.publish({ type: 'terminal.closed', roomId, tabId });
    return ended;
  }

  /** The chat was deleted: its terminals go, with what runs in them. */
  closeRoom(roomId: string): void {
    for (const t of [...this.tabs.values()]) if (t.info.roomId === roomId) void this.close(roomId, t.info.id);
  }

  /** The app stops: every terminal ends; resolves once their shells have exited (at most a few seconds). */
  async closeAll(): Promise<void> {
    const ending = [...this.tabs.values()].map((t) => this.kill(t));
    this.tabs.clear();
    await Promise.all(ending);
  }

  /** Ends a tab's shell and what runs in it; resolves when the shell has exited (or after 4 s). */
  private kill(tab: Tab): Promise<void> {
    const exited = new Promise<void>((resolve) => {
      if (tab.procExited) return resolve();
      const timer = setTimeout(resolve, 4000);
      tab.proc.onExit(() => {
        clearTimeout(timer);
        resolve();
      });
    });
    tab.closed = true;
    if (tab.timer) clearTimeout(tab.timer);
    tab.timer = null;
    const pid = tab.proc.pid;
    const killPty = () => {
      try {
        tab.proc.kill();
      } catch {
        // already gone
      }
    };
    // Windows: the whole tree first (a dev server the shell started goes too); the pseudo-console is closed only if the
    // shell is still there afterwards (killing both at once made node-pty's console helper fail to attach).
    if (process.platform === 'win32' && tab.info.exitCode === undefined && pid) {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () => {
        setTimeout(() => {
          if (!tab.procExited) killPty();
        }, 3000);
      });
    } else if (tab.info.exitCode === undefined) killPty();
    tab.term.dispose();
    if (tab.scriptFile) rmSync(tab.scriptFile, { force: true });
    return exited;
  }

  // ---- for members (Team MCP terminal tools, team/terminal-tools.ts) ----

  /** Internal: the tab record, for the member tools. */
  get(roomId: string, tabId: string): Tab {
    return this.tab(roomId, tabId);
  }

  /** After the headless terminal has taken in everything the shell wrote so far. */
  private settled(tab: Tab): Promise<void> {
    this.flush(tab);
    return new Promise((resolve) => tab.term.write('', () => resolve()));
  }

  /** Waits for the shell's first prompt (a new tab), up to `ms`. */
  async waitForPrompt(roomId: string, tabId: string, ms: number, signal?: AbortSignal): Promise<boolean> {
    const tab = this.tab(roomId, tabId);
    const t0 = Date.now();
    while (!tab.atPrompt && tab.info.exitCode === undefined && Date.now() - t0 < ms && !signal?.aborted) await new Promise((r) => setTimeout(r, 50));
    await this.settled(tab);
    return tab.atPrompt;
  }

  /**
   * Types `command` (one checked line) into a member's tab and waits for it to finish (its exit code), for `waitFor`
   * to appear in its output, or for `timeoutMs` (then it keeps running). Returns its output so far as text.
   */
  async runCommand(
    roomId: string,
    tabId: string,
    command: string,
    opts: { timeoutMs: number; waitFor?: string; signal?: AbortSignal; member?: boolean; expectCwd?: string },
  ): Promise<{ finished: boolean; exitCode?: number; output: string; seen?: boolean; closed?: boolean; stopped?: boolean; userTyped?: boolean; movedTo?: string }> {
    const tab = this.tab(roomId, tabId);
    await this.settled(tab);
    // Bash prints its prompt (two lines in Git Bash) after the mark that ended the last command: the output starts after it.
    for (const until = Date.now() + 2000; tab.integrated && !tab.promptShown && !tab.closed && tab.info.exitCode === undefined && Date.now() < until; ) {
      await new Promise((r) => setTimeout(r, 20));
      await this.settled(tab);
    }
    // Checked again right before typing (the approval, the new tab and the wait for the prompt took time).
    if (tab.closed || tab.info.exitCode !== undefined) return { finished: false, output: '', closed: true };
    if (opts.signal?.aborted) return { finished: false, output: '', stopped: true };
    if (opts.member && (tab.userTyped || tab.info.running)) return { finished: false, output: '', userTyped: tab.userTyped };
    // The folder the user approved is still where the shell is (another command, or the shell's startup, may have moved it).
    if (opts.expectCwd !== undefined && !sameDir(tab.cwdNow, opts.expectCwd)) return { finished: false, output: '', movedTo: tab.cwdNow ?? '' };
    // The prompt line the command is typed on, kept as the scrollback moves; dropped from the top by a longer output.
    const startMarker = tab.term.registerMarker(0);
    const startLine = absoluteLine(tab.term);
    const from = () => (startMarker ? (startMarker.isDisposed ? 0 : startMarker.line + 1) : startLine + 1);
    let exit: number | undefined;
    let done = false;
    tab.onMark = (m) => {
      if (m.kind === 'D') {
        done = true;
        exit = m.code;
      }
    };
    tab.info.running = true;
    tab.atPrompt = false;
    tab.promptShown = false;
    this.publish({ type: 'terminal.tab', roomId, tab: { ...tab.info } });
    tab.proc.write(`${command}\r`);
    const t0 = Date.now();
    const needle = opts.waitFor?.toLowerCase();
    let seen = false;
    try {
      while (!done && !tab.closed && tab.info.exitCode === undefined && Date.now() - t0 < opts.timeoutMs && !opts.signal?.aborted) {
        await new Promise((r) => setTimeout(r, 100));
        if (needle) {
          await this.settled(tab);
          if (bufferText(tab.term, from(), absoluteLine(tab.term)).toLowerCase().includes(needle)) {
            seen = true;
            break;
          }
        }
      }
      if (tab.closed) return { finished: false, output: '', closed: true };
      // The turn stopped: so does its command (Ctrl+C, then the tab's shell if it keeps running).
      if (!done && opts.signal?.aborted && tab.info.exitCode === undefined) {
        tab.proc.write('\x03');
        const until = Date.now() + 3000;
        while (!done && !tab.closed && tab.info.exitCode === undefined && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
        if (!done && !tab.closed) await this.close(roomId, tabId);
        return { finished: false, output: '', stopped: true };
      }
      await this.settled(tab);
      // The shell itself ended (`exit 7`): its last output may still be on the way, and no prompt marked where it ends.
      const shellEnded = tab.info.exitCode !== undefined;
      if (shellEnded) {
        await new Promise((r) => setTimeout(r, 300));
        await this.settled(tab);
      }
      const doneAt = tab.doneMarker && !tab.doneMarker.isDisposed ? tab.doneMarker.line : null;
      // Up to where the command's output ended, not the prompt that follows it.
      const output = done && !shellEnded && doneAt !== null ? bufferText(tab.term, from(), doneAt, tab.doneCol) : bufferText(tab.term, from(), absoluteLine(tab.term));
      return { finished: done, ...(exit !== undefined ? { exitCode: exit } : {}), output, ...(needle ? { seen } : {}) };
    } finally {
      tab.onMark = null;
      startMarker?.dispose();
    }
  }

  /** The last `lines` lines of a tab as text, or its lines holding `query` (with their numbers). */
  async readText(roomId: string, tabId: string, opts: { lines: number; query?: string }): Promise<string> {
    const tab = this.tab(roomId, tabId);
    await this.settled(tab);
    const last = absoluteLine(tab.term);
    if (opts.query) {
      const q = opts.query.toLowerCase();
      const all = bufferText(tab.term, 0, last).split('\n');
      return all.flatMap((l, i) => (l.toLowerCase().includes(q) ? [`${i + 1}: ${l}`] : [])).slice(-opts.lines).join('\n');
    }
    return bufferText(tab.term, Math.max(0, last - opts.lines + 1), last);
  }

  /** Where the tab's shell is now (its last prompt), else where it started. */
  cwdOf(roomId: string, tabId: string): string {
    const tab = this.tab(roomId, tabId);
    return tab.cwdNow ?? tab.info.cwd;
  }

  /** Whether a member's command is running in the tab (interactive keys are for that only). */
  busy(roomId: string, tabId: string): boolean {
    return this.tab(roomId, tabId).info.running;
  }

  /** Keys a member sends to its tab (Ctrl+C, Enter, arrows…). */
  keys(roomId: string, tabId: string, data: string): void {
    const tab = this.tab(roomId, tabId);
    if (tab.info.exitCode === undefined) tab.proc.write(data);
  }

  /** Whether a member may type its next command into this tab (TERMINAL_DESIGN §5.1). */
  reusable(roomId: string, tabId: string, agentId: string): 'ok' | 'notYours' | 'userTyped' | 'running' | 'exited' | 'noMarks' {
    const tab = this.tab(roomId, tabId);
    if (tab.info.owner.kind !== 'agent' || tab.info.owner.agentId !== agentId) return 'notYours';
    if (tab.info.exitCode !== undefined) return 'exited';
    if (tab.userTyped) return 'userTyped';
    if (!tab.integrated) return 'noMarks';
    if (tab.info.running) return 'running';
    return 'ok';
  }
}
