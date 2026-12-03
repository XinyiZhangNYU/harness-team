import { randomUUID } from 'node:crypto';
import { WINDOWS_TERMINATE_PROCESS } from '../../../../shared/system-end.ts';
import { execFile } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathKey } from '../../path-key.ts';
import { type CliLaunch, cliFromPath, compareCliVersions, findCli, olderThan, parseVersion, versionLabel } from '../cli-path.ts';
import {
  type ActivityKind,
  type AgentLanguage,
  type ApprovalAnswers,
  type ApprovalDecision,
  type ApprovalField,
  type ApprovalForm,
  codexImplicitEffort,
  type CodexDesktopUpdate,
  type CodexPermissionMode,
  codexCompactAt,
  codexDefaultWindow,
  PERMISSION_MODES,
  type PermissionMode,
  type PermissionModeAvailability,
  type RuntimeBilling,
  type RuntimeCommand,
  type RuntimeDescriptor,
  type RuntimeModelCatalog,
  type RuntimeModelOption,
  type RuntimeSpeedOption,
  STANDARD_SPEED,
  type FileChange,
  type MemberQuestion,
  type ContextUsage,
  type PlanUsage,
} from '../../../../shared/protocol.ts';
import { L, type Localized, localized, N, NoticeError, type NoticeText, zhText } from '../../../../shared/notices.ts';
import {
  type AgentSession,
  type ApprovalAnswer,
  denyText,
  type EffectiveModel,
  type EffectivePermission,
  type ModelConfig,
  type OpenSessionArgs,
  ResumeFailedError,
  type RuntimeAdapter,
  SKILL_NAME,
  SKILLS_TTL_MS,
  cwdKey,
  type SkillInfo,
  type SkillList,
  type SteerAnswer,
  type SteerInput,
  type TeamMcpConfig,
  type TurnEvent,
  type TurnAttachment,
  type TurnEventSink,
  type TurnInput,
  type TurnResult,
  type TurnUsage,
  NO_TURN,
  REQUEST_GONE,
  REQUEST_INTERRUPTED,
  unsupportedDecision,
} from '../types.ts';
import { JsonRpcProcess, type RpcId, RpcError, RpcProcessExit } from './rpc.ts';
import { codexContextUsage, codexPlanUsage, meteredPlanUsage } from '../../plan-usage.ts';
import { choiceTexts, elicitationContent, fieldsFromSchema } from '../forms.ts';
import { type ChildProcessTracker, descendantsOf, processInfo, type ProcessInfo } from '../../child-processes.ts';
import { defaultKillTree } from '../claude/process.ts';
import { type AppPackage, blockedInstalls, compareVersions, configPackages, inFolder, installedAppPackages, newestPackage, packageOfPath, packagedCodexClis, readDeploymentLog } from './desktop-update.ts';

/**
 * Codex runtime through the official `codex app-server` (stdio JSON-RPC, protocol v2).
 *
 * - One shared app-server process per adapter, started lazily; notifications and server requests are routed by threadId.
 * - A thread is started/resumed with the reviewer of the member's permission mode: `approvalsReviewer: "user"` (native
 *   approvals come to the group chat, decided by a human) for every chosen mode except auto-review, which the user
 *   chose for Codex's own reviewer subagent. On "follow" the user's own `approvals_reviewer` (config/read) is kept.
 *   Sandbox and approval policy are inherited from the user's Codex config unless a permission mode is chosen.
 * - Which modes this machine allows is read from configRequirements/read (managed allowed sandbox modes / approval
 *   policies / feature requirements) and experimentalFeature/list (guardian_approval = auto-review).
 * - Approval requests are surfaced as events and left pending until the local user decides in the group chat
 *   (`respondApproval`, called only by the Core). The decision is sent back on the exact JSON-RPC request id.
 *   Nothing here answers "accept" on its own: turn end, interrupt, process exit and requests outside a turn are
 *   always cancelled/declined.
 */

export interface CodexAdapterOptions {
  /** Executable to spawn (codex.exe, or `node` for tests). */
  command: string;
  /** Arguments before Codex's own (an npm install on Windows runs `node <codex.js>`). */
  argsPrefix?: string[];
  /** Defaults to ["app-server"]. */
  args?: string[];
  /** Why no Codex member can run right now (too old, not logged in, no longer found). */
  problem?: NoticeText | null;
  /** How Codex's own login is billed, from `codex login status` (ChatGPT plan or API key). */
  billing?: RuntimeBilling | null;
  version?: string | null;
  /** Output of `codex login status` (no secrets), for display. */
  loginStatus?: Localized | null;
  /** Append every protocol line to this JSONL file (opt-in receipts). */
  protocolLog?: string;
  /** How long to wait for `turn/completed` after `turn/interrupt` before reporting failure. */
  interruptTimeoutMs?: number;
  clientVersion?: string;
  /**
   * Finds the Codex binary again. Used when the remembered executable is gone (the Codex desktop app replaces its
   * versioned bin directory when it updates itself while Harness Team runs).
   */
  redetect?: () => Promise<CodexDetection>;
  /** Codex app approvals the user answered with "always allow" (kept by Harness Team, removable in its settings). */
  alwaysApps?: AlwaysApprovals;
  /** Records each app-server while it runs, so the next start ends one a crashed run left holding threads. */
  processes?: ChildProcessTracker;
  /** Codex's models_cache.json, for each model's largest window (the default window); absent = not read. */
  modelsCache?: string | null;
  /**
   * The shared app-server (and the programs it started) is ended once no member thread has been open and nothing used
   * it for this long, and no thread has a command left running in the background; the next use starts it again and
   * the threads are resumed. Absent / 0 = kept running (set on Windows, where a running program cannot be replaced, so
   * Codex and its app could not update while Harness Team keeps them in use).
   */
  idleReleaseMs?: number;
  /**
   * Windows: watches for an update of the Codex app that Windows could not install because Harness Team's Codex process
   * uses the old version (CodexDesktopUpdate). `codexHome`: Codex's folder with config.toml.
   */
  desktopUpdates?: {
    codexHome: string;
    readLog?: () => Promise<string>;
    checkEveryMs?: number;
    /** Tests only: the Codex app packages Windows has installed (installedAppPackages). */
    installed?: () => Promise<AppPackage[]>;
    /** Tests only: a CLI's `--version` line. */
    probe?: (command: string) => Promise<string>;
  } | null;
  /**
   * Where a release the user asked for is kept while messages wait for the app's update, so a restart of Harness Team
   * keeps them waiting (no Codex is started until the app was updated or the user chose Keep using).
   */
  holdFile?: string;
  /** Restore full launch options when HT restarted during an update without a CLI. */
  restoreLaunch?: () => Promise<void>;
  /** Tests only: how the programs a released app-server started are found and ended. */
  releaseTree?: {
    descendants(pid: number): Promise<Map<number, ProcessInfo>>;
    probe(pids: number[]): Promise<Map<number, ProcessInfo>>;
    kill(pid: number): void;
  };
}

/** How often the idle app-server and the Codex app's update are looked at. */
const WATCH_MS = 60_000;
/** How often Windows' install log is read while Harness Team's Codex process runs. */
const DESKTOP_CHECK_MS = 60 * 60_000;
/** After ending a released app-server, how long its programs get to exit before they are counted. */
const RELEASE_SETTLE_MS = 1500;

export interface AlwaysApprovals {
  allows(key: string): boolean;
  allow(key: string, label: string): void;
}

export interface CodexDetection {
  command: string | null;
  /** Arguments before Codex's own (an npm install on Windows runs `node <codex.js>`). */
  argsPrefix?: string[];
  /** The `--version` line. */
  version: string | null;
  loginStatus: Localized | null;
  loggedIn: boolean;
  /** Not found / could not run. */
  error: Localized | null;
  /** Found, but no Codex member can run: too old or not logged in. */
  problem?: NoticeText | null;
  /** ChatGPT login = subscription; API-key login = per token (allowed, shown on the member). Null when logged out. */
  billing?: RuntimeBilling | null;
}

/**
 * Oldest Codex whose app-server has every method Harness Team calls (thread/compact/start, thread/unarchive,
 * skills/list, config/read). Checked against published builds without any model request: 0.95.0 lacks
 * thread/compact/start; 0.96.0 has all of them.
 */
export const MIN_CODEX_VERSION = '0.96.0';
/**
 * thread/resume `excludeTurns` (skip sending the whole history back) is experimental before 0.151.0: those builds
 * refuse it ("requires experimentalApi capability"). Checked in the published protocol sources
 * (`#[experimental("thread/resume.excludeTurns")]` through rust-v0.150.1). Harness Team opts into experimental APIs
 * only for `thread/backgroundTerminals/*` (CodexSession.close, CodexTurn.stopTurnTerminals) and keeps this gate.
 */
const EXCLUDE_TURNS_SINCE = '0.151.0';

/** Finds the official Codex CLI binary without touching its credentials (`login status` is Codex's own check). */
export async function detectCodex(env: NodeJS.ProcessEnv = process.env): Promise<CodexDetection> {
  // The Codex app's own CLI in its package: a newer app does not always refresh its CLI folder (#20741).
  const packaged = process.platform === 'win32' && !env.HT_CODEX_PATH ? await packagedCodexClis().catch(() => []) : [];
  const found = await findCodexBinary(env, packaged);
  if (!found) {
    return {
      command: null,
      version: null,
      loginStatus: null,
      loggedIn: false,
      error: env.HT_CODEX_PATH
        ? L('HT_CODEX_PATH 指向的文件不存在或不是可执行文件：{path}', 'The file HT_CODEX_PATH points to does not exist or is not an executable: {path}', { path: env.HT_CODEX_PATH })
        : L('未找到 codex', 'codex was not found'),
    };
  }
  const base = { command: found.command, argsPrefix: found.argsPrefix };
  let version: string;
  try {
    version = found.version ?? versionLine(await run(found.command, [...found.argsPrefix, '--version'], env));
  } catch (e) {
    return { ...base, version: null, loginStatus: null, loggedIn: false, error: L('无法运行 codex：{error}', 'Could not run codex: {error}', { error: firstLine(e) }) };
  }
  if (olderThan(version, MIN_CODEX_VERSION)) {
    return { ...base, version, loginStatus: null, loggedIn: false, error: null, problem: tooOld(version) };
  }
  let loginStatus: Localized;
  let loggedIn = false;
  try {
    const out = statusLines(await run(found.command, [...found.argsPrefix, 'login', 'status'], env));
    loginStatus = out;
    loggedIn = /logged in/i.test(out) && !/not logged in/i.test(out);
  } catch (e) {
    // `codex login status` exits non-zero when logged out.
    const out = statusLines((e as { output?: string }).output ?? '');
    loginStatus = out || L('未登录或无法确认：{error}', 'Not logged in, or it cannot be confirmed: {error}', { error: firstLine(e) });
  }
  const apiKey = loggedIn && typeof loginStatus === 'string' && /api key/i.test(loginStatus);
  const problem = loggedIn ? null : L('Codex 未登录：在终端运行 codex login', 'Codex is not logged in: run codex login in a terminal');
  return { ...base, version, loginStatus, loggedIn, error: null, problem, billing: loggedIn ? (apiKey ? 'metered_api' : 'subscription') : null };
}

/** How the app-server's account is billed (`account/read`). Null = not reported (older Codex, custom provider). */
export function codexAccountBilling(res: any): RuntimeBilling | null {
  const type = res?.account?.type;
  if (typeof type !== 'string') return null;
  return type === 'chatgpt' ? 'subscription' : 'metered_api';
}

function tooOld(version: string): NoticeText {
  return L('Codex {v} 版本过旧，需要 {min} 或更高版本', 'Codex {v} is too old; {min} or later is needed', { v: versionLabel(version), min: MIN_CODEX_VERSION });
}

/** Codex may print warnings before its answer; keep the line with the version. */
function versionLine(out: string): string {
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return lines.find((l) => parseVersion(l) && !/^warning/i.test(l)) ?? lines[0] ?? '';
}

function statusLines(out: string): string {
  return out
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l && !/^warning/i.test(l))
    .join(' ');
}

function firstLine(e: unknown): string {
  return (e as Error).message.split('\n')[0] ?? 'error';
}

async function findCodexBinary(env: NodeJS.ProcessEnv, packaged: string[] = []): Promise<(CliLaunch & { version?: string }) | null> {
  if (env.HT_CODEX_PATH) return cliFromPath(env.HT_CODEX_PATH, env);
  const onPath = findCli('codex', env, codexInstallDirs(env));
  // Harness Team started from a Codex session has the package's copy on PATH; started so, that copy could not start
  // sandboxed commands ("registered Core launch requires an installed app", #3846, 2026-11-20): the app's CLI folder is
  // taken first, and no package copy (the one on PATH only when there is no folder).
  if (onPath && isPackagedCodex(onPath.path)) return codexFromDesktopApp(env) ?? onPath;
  if (onPath) return onPath;
  // Otherwise the package's copy runs sandboxed commands outside the app (Codex 0.171, 2026-12-01, #20764): the highest
  // version of it and the CLI folder's copies that answers is taken.
  const candidates = desktopCodexCandidates(env, process.platform, packaged);
  if (candidates.length < 2) return candidates[0] ? { command: candidates[0], argsPrefix: [], path: candidates[0] } : codexFromDesktopApp(env);
  const best = await highestCodex(candidates, (p) => run(p, ['--version'], env).then(versionLine));
  // Its --version line was read already: not asked again (the package could be replaced in between, #21162 R07).
  return best ? { command: best.command, argsPrefix: [], path: best.command, ...(best.version ? { version: best.version } : {}) } : null;
}

/** The Codex app's CLI copies on Windows (its CLI folder, then `packaged`) that exist, newest file first. */
function desktopCodexCandidates(env: NodeJS.ProcessEnv, platform: NodeJS.Platform, packaged: string[] = []): string[] {
  if (platform !== 'win32') return [];
  const root = env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'OpenAI', 'Codex', 'bin') : null;
  const inFolder = root && existsSync(root) ? readdirSync(root).map((d) => join(root, d, 'codex.exe')) : [];
  const mtime = (p: string) => {
    try {
      return statSync(p).mtimeMs;
    } catch {
      return -1;
    }
  };
  return [...inFolder, ...packaged]
    .map((p) => ({ p, at: mtime(p) }))
    .filter((c) => c.at >= 0)
    .sort((a, b) => b.at - a.at)
    .map((c) => c.p);
}

/**
 * The candidate whose `--version` is the highest (a file's time is no version: a restored copy can be newer and older,
 * #21039 T03), pre-releases included (0.171.0-alpha.13.2 after alpha.9, #21162 R04), with that line. One that does not
 * answer is passed over (T05); none answering: the first, without a version (its error is then shown). Equal versions
 * keep the given order.
 */
export async function highestCodex(candidates: string[], probe: (command: string) => Promise<string>): Promise<{ command: string; version: string | null } | undefined> {
  const versions = await Promise.all(candidates.map((c) => probe(c).then((v) => (parseVersion(v) ? v : null), () => null)));
  let best = -1;
  for (let i = 0; i < candidates.length; i++) {
    const v = versions[i];
    if (!v) continue;
    if (best < 0 || (compareCliVersions(v, versions[best]) ?? 0) > 0) best = i;
  }
  if (!candidates.length) return undefined;
  return best >= 0 ? { command: candidates[best]!, version: versions[best]! } : { command: candidates[0]!, version: null };
}

/** Where OpenAI's install script puts the CLI on Windows (it updates itself; not on PATH for an app started before). */
export function codexInstallDirs(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): string[] {
  return platform === 'win32' && env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'Programs', 'OpenAI', 'Codex', 'bin')] : [];
}

/** A codex.exe inside a Windows app package (C:\Program Files\WindowsApps\…). */
export function isPackagedCodex(path: string | undefined): boolean {
  return !!path && /[\\/]WindowsApps[\\/][^\\/]+[\\/]/i.test(path);
}

/**
 * The Codex CLI that a desktop app carries, for when none is on PATH: the Codex app on Windows keeps it in a versioned
 * folder and in its package (`packaged`: those copies; a newer app does not always refresh the folder), the newest
 * file is taken; ChatGPT for Mac inside its bundle. `appDirs` (macOS): where apps are installed.
 */
export function codexFromDesktopApp(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
  appDirs: string[] = ['/Applications', join(homedir(), 'Applications')],
  packaged: string[] = [],
): CliLaunch | null {
  if (platform === 'darwin') {
    for (const dir of appDirs) {
      const found = cliFromPath(join(dir, 'ChatGPT.app', 'Contents', 'Resources', 'codex-cli', 'CodexCLI.app', 'Contents', 'MacOS', 'codex'), env);
      if (found) return found;
    }
    return null;
  }
  const first = desktopCodexCandidates(env, platform, packaged)[0];
  return first ? { command: first, argsPrefix: [], path: first } : null;
}

function run(cmd: string, args: string[], env: NodeJS.ProcessEnv = process.env): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 20_000, windowsHide: true, env }, (err, stdout, stderr) => {
      if (err) reject(Object.assign(new Error(`${err.message}\n${stderr}`), { output: `${stdout}${stderr}` }));
      else resolve(`${stdout}${stderr}`);
    });
  });
}

// ---------------------------------------------------------------------------------------------------------------

const APPROVAL_METHODS = new Set([
  'item/commandExecution/requestApproval',
  'item/fileChange/requestApproval',
  'item/permissions/requestApproval',
  'item/tool/requestUserInput',
  'mcpServer/elicitation/request',
  // legacy v1 shapes (keyed by conversationId)
  'execCommandApproval',
  'applyPatchApproval',
]);

interface ThreadListener {
  onNotification(method: string, params: any): void;
  onServerRequest(id: RpcId, method: string, params: any): boolean;
  onExit(reason: string, code: number | null): void;
}

/** One running app-server process. */
class CodexConnection {
  readonly rpc: JsonRpcProcess;
  readonly ready: Promise<void>;
  private readonly listeners = new Map<string, ThreadListener>();
  /** Notifications that belong to no thread (e.g. `skills/changed`). */
  onGlobal: ((method: string, params: any) => void) | null = null;
  /** Further listeners for notifications that belong to no thread (an /mcp-login waiting for its completion). */
  readonly globalWatchers = new Set<(method: string, params: any) => void>();
  alive = true;
  exitReason: string | null = null;
  /** Whether thread/resume may send `excludeTurns` (EXCLUDE_TURNS_SINCE). */
  readonly excludeTurns: boolean;
  /** The CLI this process runs, and its version (a newer one found meanwhile is used from the next start). */
  readonly command: string;
  readonly version: string | null;
  /** The process ended (closed or gone). */
  onClosed: (() => void) | null = null;
  /** Threads opened on this process: asked for commands left running in the background before it is released. */
  readonly threads = new Set<string>();

  constructor(opts: CodexAdapterOptions) {
    this.excludeTurns = !olderThan(opts.version, EXCLUDE_TURNS_SINCE);
    this.command = opts.command;
    this.version = opts.version ?? null;
    const rpc: JsonRpcProcess = new JsonRpcProcess(
      opts.command,
      [...(opts.argsPrefix ?? []), ...(opts.args ?? ['app-server'])],
      {
        onNotification: (method, params) => {
          const tid = threadIdOf(params);
          if (tid) this.listeners.get(tid)?.onNotification(method, params);
          else {
            this.onGlobal?.(method, params);
            for (const w of this.globalWatchers) w(method, params);
          }
        },
        onServerRequest: (id, method, params) => {
          const tid = threadIdOf(params);
          const l = tid ? this.listeners.get(tid) : undefined;
          if (l && l.onServerRequest(id, method, params)) return;
          // Nothing is waiting for it: never approve; decline/cancel where the protocol allows, else error.
          respondCancel(rpc, id, method, 'no active Harness Team turn for this request');
        },
        onExit: (reason, code) => {
          this.alive = false;
          this.exitReason = reason;
          if (pid) opts.processes?.remove(pid);
          this.onClosed?.();
          for (const l of [...this.listeners.values()]) l.onExit(reason, code);
        },
      },
      { protocolLog: opts.protocolLog },
    );
    this.rpc = rpc;
    this.rpc.start();
    const pid = rpc.pid;
    if (pid && this.alive) opts.processes?.add(pid, opts.command);
    this.ready = (async () => {
      await rpc.request(
        'initialize',
        {
          clientInfo: { name: 'harness-team', title: 'Harness Team', version: opts.clientVersion ?? '0.0.0' },
          // For thread/backgroundTerminals/*: commands a turn leaves running in the background are not ended by
          // turn/interrupt, only by these (Codex 0.167). Requests it adds that Harness Team does not know are refused.
          capabilities: { experimentalApi: true, requestAttestation: false },
        },
        30_000,
      );
      rpc.notify('initialized');
    })();
    this.ready.catch(() => {});
  }

  listen(threadId: string, l: ThreadListener): () => void {
    this.listeners.set(threadId, l);
    return () => {
      if (this.listeners.get(threadId) === l) this.listeners.delete(threadId);
    };
  }

  close() {
    this.alive = false;
    return this.rpc.close();
  }
}

function threadIdOf(params: any): string | undefined {
  if (!params || typeof params !== 'object') return undefined;
  return params.threadId ?? params.conversationId ?? params.thread?.id ?? undefined;
}

/**
 * A yes / no MCP approval that offers to be remembered (the computer-use plugin's "Allow Codex to use <app>?", or an
 * MCP tool call Codex asks about): `_meta.persist` lists "session" and maybe "always". Answering with
 * `_meta.persist` is how the Codex desktop app stops it from asking again; the plugin itself keeps no memory, so
 * Harness Team remembers the answer and gives it again.
 */
export interface PersistableApproval {
  /** Identifies what was approved: connector or server, tool, and its parameters. */
  key: string;
  /** Shown in the settings list of "always allowed" approvals. */
  label: string;
  /** Shown on the buttons ("Allow Google Chrome for this session"). */
  scope: string;
  always: boolean;
}

const SCOPE_MAX = 80;

export function persistableApproval(method: string, p: any, form: ApprovalForm | null): PersistableApproval | null {
  if (method !== 'mcpServer/elicitation/request' || !form || form.url || form.fields.length) return null;
  const meta = p?._meta;
  if (!meta || typeof meta !== 'object' || meta.codex_approval_kind !== 'mcp_tool_call') return null;
  const persist: unknown[] = Array.isArray(meta.persist) ? meta.persist : typeof meta.persist === 'string' ? [meta.persist] : [];
  if (!persist.includes('session')) return null;
  const owner = typeof meta.connector_id === 'string' && meta.connector_id ? meta.connector_id : `server:${String(p.serverName ?? '')}`;
  const tool = typeof meta.tool_name === 'string' ? meta.tool_name : '';
  let params: string;
  try {
    params = JSON.stringify(meta.tool_params ?? null) ?? 'null';
  } catch {
    return null;
  }
  const shown = Array.isArray(meta.tool_params_display)
    ? meta.tool_params_display.map((d: any) => (d && d.value != null ? String(d.value) : '')).filter(Boolean).join(', ')
    : '';
  const name = typeof meta.connector_name === 'string' && meta.connector_name ? meta.connector_name : String(p.serverName ?? owner);
  const what = (shown || tool).replace(/[\r\n]+/g, ' ');
  const scope = what || name;
  return {
    key: `${owner}\u0000${tool}\u0000${params}`,
    label: what ? `${name}: ${what}` : name,
    scope: scope.length > SCOPE_MAX ? `${scope.slice(0, SCOPE_MAX - 1)}…` : scope,
    always: persist.includes('always'),
  };
}

/** Decisions a human may give for each native request type. Anything we cannot express safely is deny-only. */
export function approvalOptions(method: string, form: ApprovalForm | null = null, persist: PersistableApproval | null = null): ApprovalDecision[] {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
    case 'execCommandApproval':
    case 'applyPatchApproval':
      return ['allow', 'allow_session', 'deny'];
    case 'item/tool/requestUserInput':
    case 'mcpServer/elicitation/request':
      // Answered with the user's own answers (or, for an MCP yes / no question, a plain accept).
      if (persist) return persist.always ? ['allow', 'allow_session', 'allow_always', 'deny'] : ['allow', 'allow_session', 'deny'];
      return form ? ['allow', 'deny'] : ['deny'];
    default:
      // permissions (needs an explicit permission profile): only refusing is supported from the group chat.
      return ['deny'];
  }
}

/**
 * The form a request asks the user to fill in: request_user_input questions, or an MCP elicitation (a flat form, an
 * empty yes / no form such as the browser plugin's "Allow Codex to use Chrome?", or a link to open). null = nothing
 * we can answer faithfully (the request stays refuse-only).
 */
export function requestForm(method: string, p: any): ApprovalForm | null {
  if (method === 'item/tool/requestUserInput') {
    const qs: any[] = Array.isArray(p?.questions) ? p.questions : [];
    if (!qs.length) return null;
    const fields: ApprovalField[] = [];
    for (const q of qs) {
      const id = typeof q?.id === 'string' && q.id ? q.id : null;
      if (!id || fields.some((f) => f.id === id)) return null;
      const label = String(q.question || q.header || id);
      const header = typeof q.header === 'string' && q.header && q.header !== label ? q.header : null;
      const options = Array.isArray(q.options) ? q.options.filter((o: any) => typeof o?.label === 'string' && o.label) : [];
      if (options.length && !q.isSecret) {
        fields.push({
          kind: 'choice',
          id,
          label,
          header,
          options: options.map((o: any) => ({ value: o.label, label: o.label, description: typeof o.description === 'string' ? o.description : null })),
          multiple: false,
          other: !!q.isOther,
          required: true,
        });
      } else fields.push({ kind: 'text', id, label, header, secret: !!q.isSecret, required: true });
    }
    return { fields };
  }
  if (method === 'mcpServer/elicitation/request') {
    if (p?.mode === 'url') return typeof p.url === 'string' && /^https?:\/\//i.test(p.url) ? { fields: [], url: p.url } : null;
    if (p?.mode === 'form' || p?.mode === 'openai/form' || p?.mode === 'openaiForm') {
      const fields = fieldsFromSchema(p.requestedSchema);
      return fields ? { fields } : null;
    }
  }
  return null;
}

/** Sends the user's decision for one native request. Returns the native decision label. */
function respondDecision(rpc: JsonRpcProcess, id: RpcId, p: PendingRequest, decision: ApprovalDecision, lang: AgentLanguage, answers: ApprovalAnswers = {}): string {
  switch (p.method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval': {
      const d = decision === 'allow' ? 'accept' : decision === 'allow_session' ? 'acceptForSession' : 'decline';
      rpc.respond(id, { decision: d });
      return d;
    }
    case 'execCommandApproval':
    case 'applyPatchApproval': {
      if (decision === 'deny') {
        rpc.respond(id, { decision: { denied: { rejection: denyText('denied', lang) } } });
        return 'denied';
      }
      const d = decision === 'allow' ? 'approved' : 'approved_for_session';
      rpc.respond(id, { decision: d });
      return d;
    }
    case 'mcpServer/elicitation/request':
      if ((decision === 'allow_session' || decision === 'allow_always') && p.persist && p.form) {
        const persist = decision === 'allow_always' ? 'always' : 'session';
        rpc.respond(id, { action: 'accept', content: elicitationContent(p.form, answers), _meta: { persist } });
        return `accept (${persist})`;
      }
      if (decision === 'allow' && p.form) {
        rpc.respond(id, { action: 'accept', content: p.form.url ? null : elicitationContent(p.form, answers), _meta: null });
        return 'accept';
      }
      rpc.respond(id, { action: 'decline', content: null, _meta: null });
      return 'decline';
    case 'item/tool/requestUserInput':
      if (decision === 'allow' && p.form) {
        const form = p.form;
        rpc.respond(id, { answers: Object.fromEntries(form.fields.map((f) => [f.id, { answers: choiceTexts(f, answers[f.id]) }])) });
        return 'answered';
      }
      rpc.respondError(id, -32000, 'declined by the user in Harness Team');
      return 'declined';
    default:
      rpc.respondError(id, -32000, 'denied by the user in Harness Team');
      return 'denied';
  }
}

/** Answers a pending server request without granting anything. */
function respondCancel(rpc: JsonRpcProcess, id: RpcId, method: string, why: string) {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return rpc.respond(id, { decision: 'cancel' });
    case 'execCommandApproval':
    case 'applyPatchApproval':
      return rpc.respond(id, { decision: 'abort' });
    case 'mcpServer/elicitation/request':
      return rpc.respond(id, { action: 'cancel', content: null, _meta: null });
    default:
      // permissions / requestUserInput / dynamic tools / token refresh / attestation: we grant nothing.
      return rpc.respondError(id, -32000, why);
  }
}

const CATALOG_TTL_MS = 60_000;

export class CodexAdapter implements RuntimeAdapter {
  readonly kind = 'codex' as const;
  private opts: CodexAdapterOptions;
  get alwaysApps(): AlwaysApprovals | undefined {
    return this.opts.alwaysApps;
  }
  /** Thread id -> MCP approvals allowed "for this session" on it; kept here so a thread closed for being idle and reopened keeps them. */
  private readonly threadApprovals = new Map<string, Set<string>>();
  sessionApprovalsOf(threadId: string): Set<string> {
    let set = this.threadApprovals.get(threadId);
    if (!set) this.threadApprovals.set(threadId, (set = new Set()));
    return set;
  }
  /** Thread id -> what Codex's auto-review denied there, newest first (`item/autoApprovalReview/completed`), for `/approve`. */
  private readonly threadDenials = new Map<string, unknown[]>();
  denialsOf(threadId: string): unknown[] {
    let list = this.threadDenials.get(threadId);
    if (!list) this.threadDenials.set(threadId, (list = []));
    return list;
  }
  private conn: CodexConnection | null = null;
  private starting: Promise<CodexConnection> | null = null;
  /** cwd ('' = none) -> catalog; config/read is cwd-specific (project config layers). */
  private readonly catalogs = new Map<string, { at: number; value: Promise<RuntimeModelCatalog> }>();
  /** cwd -> enabled skills from `skills/list` (cleared on `skills/changed`). */
  private readonly skillLists = new Map<string, { at: number; value: Promise<SkillList> }>();

  /** Member threads open now (opened, not yet unloaded or closed). */
  private readonly openSessions = new Set<CodexSession>();
  /** Work that needs the connection, including dispatched deliveries still opening a session. */
  private activeUses = 0;
  /** Member threads being opened now (a turn follows at once). */
  private opening = 0;
  /** Last time anything used the app-server (idleReleaseMs). */
  private lastUse = Date.now();
  private watchTimer: ReturnType<typeof setInterval> | null = null;
  private watching: Promise<void> | null = null;
  /** The Codex app's update this Harness Team keeps from installing, and its release (desktopUpdates). */
  private desktop: CodexDesktopUpdate | null = null;
  /** "from>to" of the update notice the user closed or went on from: not shown again for the same versions. */
  private dismissed: string | null = null;
  private lastDesktopCheck = 0;
  private lastCliCheck = 0;
  private releasing: Promise<void> | null = null;
  private releaseDetailsPending = false;
  /** What describe() shows changed on its own (the desktop update), or messages held for it may go out again. */
  onStateChange?: () => void;

  constructor(opts: CodexAdapterOptions) {
    this.opts = opts;
    this.desktop = opts.desktopUpdates ? readHold(opts.holdFile) : null;
    if (opts.idleReleaseMs || opts.desktopUpdates) {
      this.watchTimer = setInterval(() => void this.watch(), WATCH_MS);
      this.watchTimer.unref?.();
    }
  }

  describe(): RuntimeDescriptor {
    const problem = this.opts.problem ?? null;
    return {
      kind: 'codex',
      backend: 'codex-app-server',
      label: 'Codex',
      isMock: false,
      available: !problem,
      installed: !!this.opts.command,
      problem,
      note: problem ? L('不可用：{problem}', 'Not available: {problem}', { problem }) : L(
        '{version} · {login}。沙箱与审批策略沿用你的 Codex 配置；审批人是你，选了「自动审批（auto-review）」权限模式的成员除外（由 Codex 的审核代理决定，结果显示在群聊中）。需要你确认的请求显示在群聊中，只有你在群内点选才会批准。',
        '{version} · {login}. Sandbox and approval policy follow your Codex configuration; the approver is you, except for members set to the Auto-review permission mode (Codex’s reviewer agent decides; its decisions appear in the chat). Requests that need your confirmation appear in the chat and are approved only when you click there.',
        { version: this.runningVersion() ?? 'codex', login: this.opts.loginStatus ?? L('登录状态未知', 'login status unknown') },
      ),
      requiresWorkspace: true,
      version: this.runningVersion(),
      billing: problem ? null : (this.opts.billing ?? null),
      desktopUpdate: this.shownDesktopUpdate(),
      capabilities: {
        streaming: true,
        nativeTools: true,
        nativeApprovals: true,
        interrupt: true,
        resume: true,
        // turn/steer (app-server protocol of the installed Codex: threadId, input, expectedTurnId).
        steer: true,
        teamMcp: true,
        standingInstructions: true,
        commands: CODEX_COMMANDS,
        skillContext: true,
        commandsSkipConfig: true,
      },
    };
  }

  /** New detection results (Check again): the next app-server start uses them; a running one is kept. */
  update(found: Partial<CodexAdapterOptions>): void {
    this.opts = { ...this.opts, ...found };
    this.catalogs.clear();
    this.skillLists.clear();
  }

  /** Shared app-server connection; restarted after a crash (threads are then re-resumed by id). */
  async connection(): Promise<CodexConnection> {
    if (this.opts.problem) throw new NoticeError(this.opts.problem);
    this.lastUse = Date.now();
    if (this.held() && !this.conn?.alive) {
      throw new NoticeError(L('Codex 已为更新桌面版而暂停：更新完成或点「继续使用」后恢复', 'Codex is paused for the Codex app’s update: it goes on once the app was updated, or when you choose Keep using'));
    }
    if (this.conn?.alive) {
      await this.conn.ready;
      return this.conn;
    }
    if (!this.starting) {
      this.starting = (async () => {
        if (!existsSync(this.opts.command)) await this.redetect();
        let c = new CodexConnection(this.opts);
        try {
          await c.ready;
        } catch (e) {
          await c.close().catch(() => {});
          if (existsSync(this.opts.command) || !this.opts.redetect || (e instanceof RpcProcessExit && e.exitCode === WINDOWS_TERMINATE_PROCESS)) {
            if (e instanceof RpcProcessExit) throw e;
            throw new NoticeError(L('无法启动 codex app-server：{error}', 'Could not start codex app-server: {error}', { error: (e as Error).message }));
          }
          // The binary vanished between the check and the spawn (self-update in progress): look once more.
          await this.redetect();
          c = new CodexConnection(this.opts);
          try {
            await c.ready;
          } catch (e2) {
            await c.close().catch(() => {});
            if (e2 instanceof RpcProcessExit) throw e2;
            throw new NoticeError(L('无法启动 codex app-server：{error}', 'Could not start codex app-server: {error}', { error: (e2 as Error).message }));
          }
        }
        // Codex watches the skill folders and says when they changed: list again on the next request.
        // Codex also says when the plan usage changed (after a turn): read it again, once for a burst.
        c.onGlobal = (method) => {
          if (method === 'skills/changed') this.skillLists.clear();
          else if (method === 'account/rateLimits/updated') this.planUsageChanged();
        };
        this.conn = c;
        // When it ends, the version shown is the one the next start uses.
        c.onClosed = () => {
          if (c.version !== (this.opts.version ?? null)) this.onStateChange?.();
        };
        return c;
      })().finally(() => {
        this.starting = null;
      });
    }
    return this.starting;
  }

  /**
   * Before a member's thread is opened: the account the app-server reports (`account/read`) is reported to the Core,
   * and a member shown on the ChatGPT plan whose account now bills per token is stopped (the member is then marked
   * per-token, so sending again is the user's own choice). A Codex without `account/read` is not checked.
   */
  private async checkBilling(c: CodexConnection, args: OpenSessionArgs): Promise<void> {
    let res: any;
    try {
      res = await c.rpc.request('account/read', { refreshToken: false }, 15_000);
    } catch {
      return;
    }
    const actual = codexAccountBilling(res);
    if (!actual) return;
    const shown = args.billing ? args.billing() : (this.opts.billing ?? null);
    args.onBilling?.(actual);
    if (shown !== 'subscription' || actual !== 'metered_api') return;
    throw new NoticeError(
      L(
        'Codex 报告的账户类型是 {type}，按 token 计费，但该成员显示的是 ChatGPT 账户，本消息未发送。该成员现在标为按量计费：再发一次消息就按 token 计费运行。想继续用 ChatGPT 账户，请先在终端里运行 codex login 改回，再发消息。Harness Team 不会自行切换计费方式。',
        'Codex reports the account type {type}, which is billed per token, but this member shows the ChatGPT account, so the message was not sent. The member is now marked as billed per token: send the message again to run it per token. To stay on the ChatGPT account, run codex login in a terminal first, then send it again. Harness Team never switches billing on its own.',
        { type: String(res.account.type) },
      ),
    );
  }

  onPlanUsage?: (usage: PlanUsage) => void;
  private planTimer: ReturnType<typeof setTimeout> | null = null;

  private planUsageChanged(): void {
    if (!this.onPlanUsage || this.planTimer) return;
    this.planTimer = setTimeout(() => {
      this.planTimer = null;
      this.readPlanUsage().then((u) => u && this.onPlanUsage?.(u), () => {});
    }, 2000);
    this.planTimer.unref?.();
  }

  /**
   * The ChatGPT plan's usage (`account/rateLimits/read`, no model request). An account billed per token has no plan
   * to read. `supportsLunaReserve` is never sent: it would let Codex fall back to another model on its own.
   */
  async readPlanUsage(): Promise<PlanUsage | null> {
    if (this.opts.problem) return null;
    const c = await this.connection();
    const account = await c.rpc.request('account/read', { refreshToken: false }, 15_000).catch(() => null);
    const billing = codexAccountBilling(account) ?? this.opts.billing ?? null;
    if (billing === 'metered_api') return meteredPlanUsage('codex');
    return codexPlanUsage(await c.rpc.request('account/rateLimits/read', { excludeResetCreditDetails: true }, 15_000), billing);
  }

  /** Re-locates the Codex binary after it disappeared; throws (with what happened) if none is found. */
  private async redetect(): Promise<void> {
    const old = this.opts.command;
    const found = this.opts.redetect ? await this.opts.redetect().catch(() => null) : null;
    if (!found?.command || !found.version || !existsSync(found.command)) {
      throw new NoticeError(
        L(
          'codex 可执行文件已不存在：{old}（Codex 可能已自动更新）{again}。请确认 Codex 已安装后重启 Harness Team，或用 HT_CODEX_PATH 指定路径。',
          'The codex executable no longer exists: {old} (Codex may have updated itself){again}. Make sure Codex is installed and restart Harness Team, or set the path with HT_CODEX_PATH.',
          {
            old,
            again: this.opts.redetect
              ? L('；重新探测也未找到可用的 codex{why}', '; looking again found no usable codex either{why}', { why: found?.error ? L('（{e}）', ' ({e})', { e: found.error }) : null })
              : null,
          },
        ),
      );
    }
    this.opts = { ...this.opts, command: found.command, argsPrefix: found.argsPrefix ?? [], version: found.version, loginStatus: found.loginStatus, billing: found.billing ?? null };
    this.catalogs.clear();
    console.log(`Codex runtime re-detected after the old executable disappeared: ${found.version} (${found.command})`);
  }

  /** Agent.contextWindow, else the default window for the model and this login (codexDefaultWindow). */
  contextFor(model: string | null | undefined, contextWindow: number | null | undefined, autoCompact: number | null | undefined): CodexContextConfig {
    if (contextWindow) return { contextWindow, autoCompact };
    const max = this.opts.billing === 'metered_api' ? null : maxContextOf(readMaxContexts(this.opts.modelsCache), model);
    return { contextWindow: codexDefaultWindow(this.opts.billing, max), autoCompact };
  }

  async openSession(args: OpenSessionArgs): Promise<AgentSession> {
    const cwd = args.agent.workspace;
    if (!cwd) throw new NoticeError(L('Codex 成员需要工作目录（workspace）', 'Codex members need a working folder (workspace)'));
    this.opening++;
    try {
      return await this.openSessionNow(args, cwd);
    } finally {
      this.opening--;
      this.lastUse = Date.now();
      if (this.desktop?.state === 'releasing') void this.finishRelease();
    }
  }

  private async openSessionNow(args: OpenSessionArgs, cwd: string): Promise<AgentSession> {
    const conn = await this.connection();
    await this.checkBilling(conn, args);
    const want = codexMode(args.agent.permissionMode);
    const context = this.contextFor(args.agent.model, args.agent.contextWindow, args.agent.autoCompact);
    const res = await openThread(conn, cwd, args.resumeNativeSessionId, args.teamMcp, args.instructions, want, want ? 'user' : await this.ownReviewer(cwd), args.browserMcp, context, args.desktopMcp);
    const s = new CodexSession(this, conn, res.threadId, cwd, res.info, this.opts.interruptTimeoutMs ?? 20_000, args.teamMcp, args.instructions);
    conn.threads.add(res.threadId);
    this.openSessions.add(s);
    this.lastUse = Date.now();
    s.browserMcp = args.browserMcp;
    s.desktopMcp = args.desktopMcp;
    s.extraDirs = args.extraDirs ?? [];
    s.retiredDirs = args.retiredDirs ?? [];
    if (args.language) s.language = args.language;
    if (args.onContext) s.onContext = args.onContext;
    if (args.onAdapterState) s.onAdapterState = args.onAdapterState;
    const source = args.resumeNativeSessionId ? RESUME_SOURCE : L('Codex thread/start 响应', 'Codex thread/start response');
    s.current = { model: res.model, effort: res.effort, source };
    s.notePermission(res.sandbox, res.approvalPolicy, want, source, res.reviewer);
    // What this thread's previous session knew (CodexSession.adapterState): the user's own setting, and whether the
    // thread was left on another one (a mode, or a read-only review) without being given it back.
    const saved = args.resumeNativeSessionId ? savedPermission(args.adapterState) : null;
    if (want) {
      s.overridden = true;
      s.baseline = saved?.baseline ?? null;
    } else if (!args.resumeNativeSessionId) {
      // A new thread opened without an override: what Codex reports is the user's own setting, restored when "follow"
      // is chosen again after a mode.
      s.baseline = { sandbox: res.sandbox, approvalPolicy: res.approvalPolicy };
    } else {
      // A resumed thread keeps the sandbox / approval policy of its last turn, which may be a mode chosen earlier
      // (verified with Codex 0.167). "Follow" means the user's own config.toml; when the thread differs from it, the
      // next turn sends the user's settings back. When config.toml does not set both, the setting the previous session
      // knew as the user's goes back the same way; with neither, what the thread reports is kept.
      const own = await this.permissionDefaults(cwd);
      const base = own
        ? { sandbox: own.sandboxPolicy, approvalPolicy: own.approvalPolicy }
        : saved?.overridden && saved.baseline
          ? saved.baseline
          : null;
      if (base && !samePermission(base.sandbox, base.approvalPolicy, res.sandbox, res.approvalPolicy)) {
        s.baseline = base;
        s.overridden = true;
      } else s.baseline = { sandbox: res.sandbox, approvalPolicy: res.approvalPolicy };
    }
    return s;
  }

  /**
   * The user's own sandbox / approval policy from `config/read` (config.toml), to go back to after a permission mode
   * was chosen and then set to "follow" again. null when the configuration does not set both (Codex then decides
   * from its built-in rules, which Harness Team does not guess).
   */
  async permissionDefaults(cwd: string): Promise<{ approvalPolicy: unknown; sandboxPolicy: Record<string, unknown> } | null> {
    try {
      const conn = await this.connection();
      const cfg: any = (await conn.rpc.request('config/read', { cwd }, 15_000))?.config ?? {};
      const mode = cfg.sandbox_mode;
      if (!cfg.approval_policy || typeof mode !== 'string') return null;
      if (mode === 'read-only') return { approvalPolicy: cfg.approval_policy, sandboxPolicy: { type: 'readOnly', networkAccess: false } };
      if (mode === 'danger-full-access') return { approvalPolicy: cfg.approval_policy, sandboxPolicy: { type: 'dangerFullAccess' } };
      if (mode === 'workspace-write') return { approvalPolicy: cfg.approval_policy, sandboxPolicy: workspaceWritePolicy(cfg.sandbox_workspace_write) };
      return null;
    } catch {
      return null;
    }
  }

  /**
   * The approver of the user's own configuration (`approvals_reviewer` in config.toml): what "follow" uses. Anything but
   * auto_review (or its legacy name guardian_subagent), or an unreadable configuration, is the user.
   */
  async ownReviewer(cwd: string): Promise<CodexReviewer> {
    try {
      const conn = await this.connection();
      const v = (await conn.rpc.request('config/read', { cwd }, 15_000) as any)?.config?.approvals_reviewer;
      return codexReviewer(v) === 'auto_review' ? 'auto_review' : 'user';
    } catch {
      return 'user';
    }
  }

  /** The workspace-write settings (writable roots, network) of the user's config.toml, when it sets them. */
  async workspaceWriteDefaults(cwd: string): Promise<Record<string, unknown> | null> {
    try {
      const conn = await this.connection();
      const ww = (await conn.rpc.request('config/read', { cwd }, 15_000) as any)?.config?.sandbox_workspace_write;
      return ww && typeof ww === 'object' ? workspaceWritePolicy(ww) : null;
    } catch {
      return null;
    }
  }

  /**
   * Working directories of the user's Codex threads (CLI, IDE/desktop app; Codex's default "interactive" sources), from
   * the official `thread/list` read from Codex's local thread index (`useStateDbOnly`). No model request is made.
   */
  /** The official `thread/unarchive` (same as unarchiving the thread in the Codex app). No model request. */
  async restoreSession(threadId: string): Promise<void> {
    const conn = await this.connection();
    await conn.rpc.request('thread/unarchive', { threadId }, 30_000);
  }

  async recentWorkspaces(): Promise<{ path: string; at: number | null }[]> {
    const conn = await this.connection();
    const out: { path: string; at: number | null }[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 5; page++) {
      const res: any = await conn.rpc.request(
        'thread/list',
        { limit: 100, sortKey: 'updated_at', useStateDbOnly: true, ...(cursor ? { cursor } : {}) },
        15_000,
      );
      for (const t of Array.isArray(res?.data) ? res.data : []) {
        if (typeof t?.cwd !== 'string' || !t.cwd) continue;
        const sec = typeof t.updatedAt === 'number' ? t.updatedAt : typeof t.createdAt === 'number' ? t.createdAt : null;
        out.push({ path: t.cwd, at: sec === null ? null : sec * 1000 });
      }
      cursor = typeof res?.nextCursor === 'string' && res.nextCursor ? res.nextCursor : null;
      if (!cursor) break;
    }
    return out;
  }

  /**
   * Enabled skills from the official `skills/list` for `cwd` (user, repo, system and admin scopes as Codex reports
   * them). Reads skill files only; no model request.
   */
  listSkills(opts: { cwd: string; refresh?: boolean }): Promise<SkillList> {
    const key = cwdKey(opts.cwd);
    const hit = this.skillLists.get(key);
    if (hit && !opts.refresh && Date.now() - hit.at < SKILLS_TTL_MS) return hit.value;
    const value = this.fetchSkills(opts.cwd, !!opts.refresh);
    this.skillLists.set(key, { at: Date.now(), value });
    void value.then((r) => {
      if (r.error && this.skillLists.get(key)?.value === value) this.skillLists.delete(key); // never cache failures
    });
    return value;
  }

  private async fetchSkills(cwd: string, forceReload: boolean): Promise<SkillList> {
    try {
      const conn = await this.connection();
      const res: any = await conn.rpc.request('skills/list', { cwds: [cwd], ...(forceReload ? { forceReload: true } : {}) }, 20_000);
      const entry = (Array.isArray(res?.data) ? res.data : [])[0];
      const reserved = new Set(CODEX_COMMANDS.map((c) => c.name));
      const seen = new Set<string>();
      const skills: SkillInfo[] = [];
      for (const s of Array.isArray(entry?.skills) ? entry.skills : []) {
        if (!s || s.enabled === false || typeof s.name !== 'string' || !SKILL_NAME.test(s.name)) continue;
        const k = s.name.toLowerCase();
        if (reserved.has(k) || seen.has(k)) continue;
        seen.add(k);
        const scope = String(s.scope ?? '');
        const source: Localized | null = s.pluginId
          ? L('插件 {name}', 'plugin {name}', { name: String(s.pluginId) })
          : scope === 'user'
            ? L('用户', 'user')
            : scope === 'repo'
              ? L('仓库', 'repo')
              : scope === 'system'
                ? L('Codex 自带', 'Codex system')
                : scope === 'admin'
                  ? L('管理员', 'admin')
                  : scope || null;
        const short = s.interface?.shortDescription ?? s.interface?.short_description ?? s.shortDescription;
        skills.push({
          name: s.name,
          description: String((typeof short === 'string' && short.trim()) || s.description || ''),
          args: null,
          source,
          path: typeof s.path === 'string' ? s.path : null,
        });
      }
      const errs: any[] = Array.isArray(entry?.errors) ? entry.errors : [];
      const first = String(errs[0]?.message ?? JSON.stringify(errs[0]));
      const error = !skills.length && errs.length
        ? L('Codex skills/list 报告错误：{error}', 'Codex skills/list reported an error: {error}', { error: first })
        : null;
      // Some loaded and some did not: keep the usable ones and say the list is incomplete.
      const warning = skills.length && errs.length
        ? L('有 {n} 个 Skill 未能加载：{error}', '{n} skill(s) failed to load: {error}', { n: errs.length, error: first })
        : null;
      return { skills, error, warning };
    } catch (e) {
      return { skills: [], error: L('无法从 Codex 读取 Skills：{error}', 'Could not read the skills from Codex: {error}', { error: (e as Error).message }) };
    }
  }

  /**
   * Models from the official `model/list` (visible ones only, every page) and the native defaults from `config/read`
   * (user/project config.toml; falls back to the model Codex marks isDefault). No model request is made.
   */
  listModels(opts: { refresh?: boolean; cwd?: string | null } = {}): Promise<RuntimeModelCatalog> {
    const key = opts.cwd ?? '';
    const hit = this.catalogs.get(key);
    if (hit && !opts.refresh && Date.now() - hit.at < CATALOG_TTL_MS) return hit.value;
    const value = this.fetchCatalog(opts.cwd ?? null);
    this.catalogs.set(key, { at: Date.now(), value });
    void value.then((c) => {
      if (!c.available && this.catalogs.get(key)?.value === value) this.catalogs.delete(key); // never cache failures
    });
    return value;
  }

  private async fetchCatalog(cwd: string | null): Promise<RuntimeModelCatalog> {
    const base = { runtimeKind: 'codex' as const, source: 'codex app-server model/list + config/read', fetchedAt: new Date().toISOString() };
    try {
      const conn = await this.connection();
      const models: RuntimeModelOption[] = [];
      const maxes = readMaxContexts(this.opts.modelsCache);
      // Every model this Codex build knows, hidden ones included (a configured hidden model still runs).
      const known = new Set<string>();
      let cursor: string | null = null;
      for (let page = 0; page < 20; page++) {
        const res: any = await conn.rpc.request('model/list', { includeHidden: true, ...(cursor ? { cursor } : {}) }, 20_000);
        for (const m of Array.isArray(res?.data) ? res.data : []) {
          const id = String(m?.model ?? m?.id ?? '');
          if (!id) continue;
          known.add(id);
          if (m.hidden) continue;
          models.push({
            id,
            displayName: String(m.displayName ?? id),
            description: typeof m.description === 'string' ? m.description : null,
            resolvedModel: null,
            efforts: (Array.isArray(m.supportedReasoningEfforts) ? m.supportedReasoningEfforts : [])
              .map((e: any) => String(e?.reasoningEffort ?? e ?? ''))
              .filter(Boolean),
            defaultEffort: typeof m.defaultReasoningEffort === 'string' ? m.defaultReasoningEffort : null,
            isDefault: !!m.isDefault,
            speeds: codexSpeeds(m.serviceTiers),
            maxContext: maxes.get(id) ?? null,
          });
        }
        cursor = typeof res?.nextCursor === 'string' && res.nextCursor ? res.nextCursor : null;
        if (!cursor) break;
      }
      if (!models.length) return { ...base, available: false, error: L('Codex model/list 未返回可用模型', 'Codex model/list returned no usable model'), models, nativeDefault: null };
      let cfgModel: string | null = null;
      let cfgEffort: string | null = null;
      let note: Localized | null = null;
      let unknownModel = false;
      try {
        const cfg: any = await conn.rpc.request('config/read', cwd ? { cwd } : {}, 15_000);
        cfgModel = typeof cfg?.config?.model === 'string' ? cfg.config.model : null;
        cfgEffort = typeof cfg?.config?.model_reasoning_effort === 'string' ? cfg.config.model_reasoning_effort : null;
        // A model this Codex build does not know (config.toml written by a newer Codex, e.g. the desktop app) fails on
        // the first request; the default is then the one this build marks. Other providers' models are not in model/list.
        const provider = cfg?.config?.model_provider;
        if (cfgModel && !known.has(cfgModel) && (provider == null || provider === 'openai')) {
          note = L('你的 Codex 配置的模型 {model} 不是这个版本的 Codex（{version}）提供的模型', 'The model {model} in your Codex configuration is not offered by this Codex version ({version})', {
            model: cfgModel,
            version: this.opts.version ?? 'codex',
          });
          cfgModel = null;
          unknownModel = true;
        }
      } catch (e) {
        note = L('config/read 失败（{error}），默认模型按 model/list 的 isDefault 推断', 'config/read failed ({error}); the default model is inferred from isDefault in model/list', { error: (e as Error).message });
      }
      const permissionModes = await codexModeAvailability(conn);
      const defModel = cfgModel ?? models.find((m) => m.isDefault)?.id ?? null;
      const entry = models.find((m) => m.id === defModel);
      return {
        ...base,
        available: true,
        error: null,
        models,
        nativeDefault: {
          model: defModel,
          // Replacing an unknown model, it is sent explicitly, so the effort must be one that model takes.
          effort: unknownModel && entry ? codexImplicitEffort(entry, cfgEffort) : (cfgEffort ?? entry?.defaultEffort ?? null),
          efforts: entry?.efforts ?? [],
          speeds: entry?.speeds ?? [],
          note: note ?? (cfgModel ? L('来自你的 Codex 配置（config.toml）', 'From your Codex configuration (config.toml)') : L('来自 Codex model/list 标记的默认模型', 'The default model marked by Codex model/list')),
        },
        ...(permissionModes ? { permissionModes } : {}),
      };
    } catch (e) {
      return { ...base, available: false, error: L('无法读取 Codex 模型列表：{error}', 'Could not read the Codex model list: {error}', { error: (e as Error).message }), models: [], nativeDefault: null };
    }
  }

  // ---- Releasing the shared app-server (Windows: so Codex and the Codex app can update) ----

  /** The version of the CLI the running app-server was started with, else the one the next start uses (#21039 T04). */
  private runningVersion(): string | null {
    return this.conn?.alive ? this.conn.version : (this.opts.version ?? null);
  }

  /** Messages to Codex members wait (stay queued) while the old Codex app is being released for its update. */
  held(): boolean {
    return this.desktop?.state === 'releasing' || this.desktop?.state === 'released';
  }

  private shownDesktopUpdate(): CodexDesktopUpdate | null {
    const d = this.desktop;
    if (!d) return null;
    if ((d.state === 'blocked' || d.state === 'stale') && this.dismissed === `${d.from}>${d.to ?? ''}`) return null;
    return { ...d };
  }

  private setDesktop(next: CodexDesktopUpdate | null): void {
    if (JSON.stringify(next) === JSON.stringify(this.desktop)) return;
    this.desktop = next;
    this.onStateChange?.();
  }

  /** A session's turn started or ended, or a session was opened or closed. */
  noteTurn(delta: 1 | -1 | 0): void {
    this.activeUses = Math.max(0, this.activeUses + delta);
    this.lastUse = Date.now();
    if (delta <= 0 && this.desktop?.state === 'releasing') void this.finishRelease();
  }

  /** The session's thread is no longer open (unloaded when idle, or closed). */
  sessionGone(s: CodexSession): void {
    this.openSessions.delete(s);
    this.lastUse = Date.now();
  }

  /** The member's thread was opened again on a new app-server (after one was released or crashed). */
  sessionReopened(s: CodexSession, conn: CodexConnection): void {
    conn.threads.add(s.nativeSessionId);
    this.openSessions.add(s);
  }

  private busy(): boolean {
    return this.activeUses > 0 || this.opening > 0 || [...this.openSessions].some((s) => s.busy);
  }

  reserveDelivery(): () => void {
    this.noteTurn(1);
    return () => this.noteTurn(-1);
  }

  /**
   * Looks at the idle app-server and at the Codex app's update (every minute; tests call it with their own time). An
   * app-server nothing used for idleReleaseMs, with no member thread open, is ended.
   */
  watch(now = Date.now()): Promise<void> {
    this.watching ??= (async () => {
      try {
        await this.checkDesktop(now);
        await this.checkNewerCli(now);
        if (this.desktop?.state === 'releasing') await this.finishRelease();
        else if (!this.held()) await this.releaseIfIdle(now);
      } finally {
        this.watching = null;
      }
    })();
    return this.watching;
  }

  /**
   * Windows: the Codex app updated while Harness Team runs puts a newer CLI in its package (not always in its CLI folder):
   * once an hour, when a package copy is newer than the CLI in use, Codex is looked for again. The next app-server start
   * uses what is found (a running one is kept); the version shown changes at once.
   */
  private async checkNewerCli(now: number): Promise<void> {
    const opt = this.opts.desktopUpdates;
    if (!opt || !this.opts.redetect || this.held()) return;
    if (this.lastCliCheck && now - this.lastCliCheck < (opt.checkEveryMs ?? DESKTOP_CHECK_MS)) return;
    this.lastCliCheck = now;
    const packaged = await packagedCodexClis(opt.installed ?? installedAppPackages).catch(() => []);
    const probe = opt.probe ?? ((p: string) => run(p, ['--version']).then(versionLine));
    let newer = false;
    for (const p of packaged) {
      if (this.held()) return;
      if (p.toLowerCase() === this.opts.command.toLowerCase()) continue;
      const v = await probe(p).catch(() => null);
      if (v && (compareCliVersions(this.opts.version, v) ?? 0) < 0) newer = true;
    }
    // A release may have started meanwhile: nothing of Codex is started then (#21039 T07).
    if (!newer || this.held()) return;
    const found = await this.opts.redetect().catch(() => null);
    if (this.held() || !found?.command || !found.version || found.problem || !existsSync(found.command)) return;
    // The same path can have been updated in place, or logged in since: what was found counts, not only its path (R06).
    // The arguments too: an npm shim runs the same node.exe with its own script (#21279 R06).
    const same = found.command === this.opts.command && JSON.stringify(found.argsPrefix ?? []) === JSON.stringify(this.opts.argsPrefix ?? []) &&
      found.version === this.opts.version && !this.opts.problem &&
      JSON.stringify(found.loginStatus ?? null) === JSON.stringify(this.opts.loginStatus ?? null) && (found.billing ?? null) === (this.opts.billing ?? null);
    if (same) return;
    // Found usable: an earlier reason it could not be used no longer holds (T06).
    this.update({ command: found.command, argsPrefix: found.argsPrefix ?? [], version: found.version, loginStatus: found.loginStatus, billing: found.billing ?? null, problem: null });
    this.onStateChange?.();
  }

  private async releaseIfIdle(now: number): Promise<void> {
    const ms = this.opts.idleReleaseMs ?? 0;
    const c = this.conn;
    if (!ms || !c?.alive || this.starting || this.openSessions.size || this.busy() || now - this.lastUse < ms) return;
    if (!(await this.nothingInBackground(c))) return;
    // Something used it while the threads were asked.
    if (this.conn !== c || this.openSessions.size || this.busy() || this.lastUse > now) return;
    await this.releaseConnection(c);
  }

  /**
   * No thread on `c` has a command left running in the background (a dev server a turn started): ending the app-server
   * would end those. A thread Codex already unloaded (it does about a minute after Harness Team let go of it, ending its
   * background commands) is no longer found. Any other answer, or none, keeps the app-server.
   */
  private async nothingInBackground(c: CodexConnection): Promise<boolean> {
    for (const threadId of [...c.threads]) {
      try {
        const res: any = await c.rpc.request('thread/backgroundTerminals/list', { threadId, cursor: null, limit: 1 }, 10_000);
        if (Array.isArray(res?.data) && res.data.length) return false;
      } catch (e) {
        if (/thread not found/i.test((e as Error).message)) {
          c.threads.delete(threadId);
          continue;
        }
        return false;
      }
    }
    return true;
  }

  /**
   * Ends app-server `c` and every program it started (the computer-use plugin's programs from the Codex app's folder
   * included), and returns how many of those are still running afterwards (null: could not be looked at). Members'
   * threads are resumed on the next app-server when they run again.
   */
  private async releaseConnection(c: CodexConnection): Promise<number | null> {
    if (this.conn === c) this.conn = null;
    const tree = this.opts.releaseTree ?? { descendants: descendantsOf, probe: processInfo, kill: defaultKillTree };
    const pid = c.rpc.pid;
    const below = pid ? await tree.descendants(pid).catch(() => null) : null;
    await c.close().catch(() => {});
    // The app-server itself (it may run from the app's package): counted while its exit was not seen, read when the
    // count is made, so an exit during the checks below counts (#21162 R08, #21279 R08).
    const root = () => (c.rpc.running ? 1 : 0);
    if (!below) return root() || null;
    const running = async () => {
      const now = await tree.probe([...below.keys()]);
      return [...now].filter(([p, info]) => {
        const was = below.get(p);
        return was && Math.abs(info.startedAt - was.startedAt) <= 1 && info.exe === was.exe;
      }).map(([p]) => p);
    };
    try {
      let left = await running();
      if (!left.length) return root();
      for (const p of left) tree.kill(p);
      await new Promise((r) => setTimeout(r, RELEASE_SETTLE_MS));
      left = await running();
      return left.length + root();
    } catch {
      return root() || null;
    }
  }

  /**
   * The Codex app's update, as far as Codex's settings and Windows' install log tell (desktopUpdates):
   * - `stale`: config.toml points into an app version that is no longer installed (the app updated, but was not opened
   *   since, so the computer-use plugin's programs are not found);
   * - `blocked`: while Harness Team's app-server runs, Windows logged that a newer app could not be installed because the
   *   version config.toml points into was in use;
   * - `released`: done once config.toml points into another installed version (the updated app was opened).
   */
  private async checkDesktop(now: number): Promise<void> {
    const opt = this.opts.desktopUpdates;
    if (!opt) return;
    const d = this.desktop;
    const pkgs = configPackages(opt.codexHome);
    if (d?.state === 'released') {
      if (this.releaseDetailsPending) this.releaseDetailsPending = !writeHold(this.opts.holdFile, d);
      // Updated: the version Windows could not install (`to`), or a later one, is in place: config.toml points into it
      // (the app was opened), or, when it names no app path, Windows has it installed (#21039 T01). Another version
      // that is merely still there is no update (#21162 R02).
      const reached = (v: string) => (d.to ? compareVersions(v, d.to) >= 0 : compareVersions(v, d.from) > 0);
      const moved = pkgs.length
        ? pkgs.every((p) => reached(p.version) && existsSync(p.root))
        : (await (opt.installed ?? installedAppPackages)().catch(() => [])).some((p) => reached(p.version) && existsSync(p.root));
      if (moved && this.desktop === d) await this.endHold(true);
      return;
    }
    if (d?.state === 'releasing') return;
    const gone = pkgs.find((p) => !existsSync(p.root));
    // The package Harness Team's app-server itself runs from (the app's CLI, #21039 T01), else the one config.toml points into.
    const own = this.conn?.alive ? packageOfPath(this.conn.command) : null;
    // config.toml points into a removed version: "open the app once". When Harness Team's app-server runs from an
    // installed package, a blocked update of that package is shown instead, with its release (#21162 R03).
    const otherwise: CodexDesktopUpdate | null = gone ? { state: 'stale', from: gone.version, to: null } : null;
    if (gone && !own) return this.setDesktop(otherwise);
    const from = own ?? newestPackage(pkgs);
    if (!from || !this.conn?.alive) return this.setDesktop(null);
    if (d?.state === 'stale' && !gone) this.setDesktop(null);
    if (this.lastDesktopCheck && now - this.lastDesktopCheck < (opt.checkEveryMs ?? DESKTOP_CHECK_MS)) {
      if (gone && d?.state !== 'blocked') this.setDesktop(otherwise);
      return;
    }
    this.lastDesktopCheck = now;
    const observed = this.desktop;
    const conn = this.conn;
    const current = () => this.desktop === observed && this.conn === conn && conn.alive;
    let xml: string;
    try {
      xml = await (opt.readLog ?? readDeploymentLog)();
    } catch {
      if (current()) {
        this.lastDesktopCheck = 0;
        this.setDesktop(otherwise);
      }
      return;
    }
    if (!current()) return;
    const to = blockedInstalls(xml).filter((b) => compareVersions(b.version, from.version) > 0).sort((a, b) => compareVersions(b.version, a.version))[0];
    if (!to || !this.conn?.alive) return this.setDesktop(otherwise);
    // Only when Harness Team's app-server runs from that version, or a program it started does (a thread's computer-use
    // plugin). When the processes cannot be looked at, nothing is claimed: the next check looks again.
    if (!own) {
      const pid = conn.rpc.pid;
      const below = pid ? await (this.opts.releaseTree?.descendants ?? descendantsOf)(pid).catch(() => null) : null;
      if (!current()) return;
      if (!below) {
        this.lastDesktopCheck = 0;
        return this.setDesktop(null);
      }
      if (![...below.values()].some((p) => inFolder(p.exe, from.root))) return this.setDesktop(null);
    }
    this.setDesktop(this.conn?.alive ? { state: 'blocked', from: from.version, to: to.version } : null);
  }

  /**
   * "Release and update": no new turn starts for Codex members (their messages wait), the running ones finish, then the
   * app-server and everything it started is ended. Returns false when there is nothing to release.
   */
  startRelease(): boolean {
    const d = this.shownDesktopUpdate();
    if (d?.state !== 'blocked' || !this.conn?.alive) return false;
    const hold: CodexDesktopUpdate = { state: 'releasing', from: d.from, to: d.to };
    if (!writeHold(this.opts.holdFile, hold)) {
      throw new NoticeError(L('无法保存 Codex 暂停记录，请重试。', 'Could not save the Codex pause. Please retry.'));
    }
    this.setDesktop(hold);
    void this.finishRelease();
    return true;
  }

  private finishRelease(): Promise<void> {
    if (this.releasing || this.desktop?.state !== 'releasing' || this.busy()) return this.releasing ?? Promise.resolve();
    this.releasing = (async () => {
      try {
        const c = this.conn;
        const left = c ? await this.releaseConnection(c) : 0;
        const d = this.desktop;
        if (d?.state !== 'releasing') return;
        // null: what it started could not be looked at, so it is not known whether all of it ended.
        const released: CodexDesktopUpdate = { state: 'released', from: d.from, to: d.to, ...(left ? { left } : {}), ...(left === null ? { unverified: true } : {}) };
        // If this detail cannot be saved, the durable 'releasing' record still holds the queue on restart.
        this.releaseDetailsPending = !writeHold(this.opts.holdFile, released);
        this.setDesktop(released);
        // Already updated meanwhile (the app was opened): go on at once.
        await this.checkDesktop(Date.now());
      } finally {
        this.releasing = null;
      }
    })();
    return this.releasing;
  }

  /**
   * Messages to Codex members go out again: the app was updated (`updated`: the Codex CLI is looked for again, the
   * app's new copy included), or the user chose to keep using Codex without waiting (that update's notice is not shown
   * again). The user closing the notice of a blocked or stale update (`dismiss`) hides it the same way.
   */
  async endHold(updated = false): Promise<void> {
    const d = this.desktop;
    if (!d || d.state !== 'released') return;
    const usable = await this.checkHeldLaunch(d);
    if (this.desktop !== d) return;
    if (!usable) {
      if (updated) return;
      throw new NoticeError(L('暂未检测到可用的 Codex CLI。消息仍在排队，CLI 恢复后请再点「继续使用」。', 'No usable Codex CLI was detected. Messages are still queued. Try Keep using again when the CLI is available.'));
    }
    if (!writeHold(this.opts.holdFile, null)) {
      if (updated) return;
      throw new NoticeError(L('无法清除 Codex 暂停记录。消息仍在排队，请稍后重试。', 'Could not clear the Codex pause. Messages are still queued. Please retry.'));
    }
    this.releaseDetailsPending = false;
    if (!updated) this.dismissed = `${d.from}>${d.to ?? ''}`;
    this.lastDesktopCheck = 0;
    this.setDesktop(null);
  }

  private async checkHeldLaunch(hold: CodexDesktopUpdate): Promise<boolean> {
    if (!this.opts.command) {
      await this.opts.restoreLaunch?.().catch(() => {});
    } else if (this.opts.redetect) {
      const found = await this.opts.redetect().catch(() => null);
      if (this.desktop !== hold || !found?.command || !found.version || found.problem || found.error || !existsSync(found.command)) return false;
      this.update({ command: found.command, argsPrefix: found.argsPrefix ?? [], version: found.version, loginStatus: found.loginStatus, billing: found.billing ?? null, problem: null });
    }
    return !!this.opts.command && !this.opts.problem && !!this.opts.version && existsSync(this.opts.command);
  }

  /** The user closed the notice of a blocked or stale update: not shown again for these versions. */
  dismissDesktopUpdate(): void {
    const d = this.desktop;
    if (!d || (d.state !== 'blocked' && d.state !== 'stale')) return;
    this.dismissed = `${d.from}>${d.to ?? ''}`;
    this.onStateChange?.();
  }

  async dispose(): Promise<void> {
    if (this.planTimer) clearTimeout(this.planTimer);
    if (this.watchTimer) clearInterval(this.watchTimer);
    this.watchTimer = null;
    const c = this.conn;
    this.conn = null;
    if (c) await c.close();
  }
}

/** A release kept from before a restart (CodexAdapterOptions.holdFile): Codex stays released until the update. */
export function readHold(file: string | undefined): CodexDesktopUpdate | null {
  if (!file) return null;
  try {
    const v = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof v?.from !== 'string' || !(typeof v.to === 'string' || v.to === null)) return null;
    return {
      state: 'released', from: v.from, to: v.to,
      ...(Number.isSafeInteger(v.left) && v.left > 0 ? { left: v.left } : {}),
      ...(v.unverified === true || v.state !== 'released' ? { unverified: true } : {}),
    };
  } catch {
    return null;
  }
}

function writeHold(file: string | undefined, hold: CodexDesktopUpdate | null): boolean {
  if (!file) return true;
  try {
    if (hold) {
      writeFileSync(`${file}.tmp`, JSON.stringify(hold));
      renameSync(`${file}.tmp`, file);
    } else rmSync(file, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** Preserve native question boundaries. Unrecognized item data keeps its ordinary text fallback. */
function memberQuestions(raw: unknown): MemberQuestion[] | undefined {
  if (!Array.isArray(raw) || !raw.length) return undefined;
  const questions: MemberQuestion[] = [];
  for (const q of raw) {
    if (typeof q?.title !== 'string' || !q.title.trim()) return undefined;
    if (q.options != null && (!Array.isArray(q.options) || !q.options.every((s: unknown) => typeof s === 'string' && s.trim()))) return undefined;
    questions.push(q.options?.length ? { title: q.title, options: q.options } : { title: q.title });
  }
  return questions;
}

/** The service tiers model/list offers this account for a model (e.g. "priority" = Fast; "ultrafast" only on the plans
 *  that have it). The standard tier is not listed: it is always available. */
export function codexSpeeds(tiers: unknown): RuntimeSpeedOption[] {
  const out: RuntimeSpeedOption[] = [];
  for (const t of Array.isArray(tiers) ? tiers : []) {
    const id = typeof t?.id === 'string' ? t.id : '';
    if (!id || id === 'default' || id === STANDARD_SPEED || out.some((o) => o.id === id)) continue;
    out.push({ id, name: typeof t.name === 'string' && t.name ? t.name : id, description: typeof t.description === 'string' && t.description ? t.description : null, available: true });
  }
  return out;
}

/** thread/start or exact thread/resume. Refuses to continue unless the runtime confirms the human reviewer. */
/**
 * Per-thread config override that adds the built-in Team MCP server next to the user's own MCP servers (a dotted
 * key replaces only this one entry). Its tools are collaboration-only, so they are approved without a prompt; every
 * other tool keeps the user's sandbox/approval policy and human reviewer.
 */
/**
 * Config every Harness Team thread is opened with. Codex runs turns in Default mode, where request_user_input (the
 * model's question to the user, a question card in the chat) is off unless this under-development feature is on;
 * Codex builds that do not know the key ignore it. Codex warns about enabled under-development features on every
 * thread start, so that warning is turned off with it.
 */
export type CodexContextConfig = { contextWindow?: number | null; autoCompact?: number | null };

/** Where Codex keeps its model list (written by Codex itself; no credentials). */
export const codexModelsCache = () => join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'models_cache.json');

/** Each model's largest window from models_cache.json (`max_context_window`); empty when it cannot be read. */
export function readMaxContexts(file: string | null | undefined): Map<string, number> {
  const out = new Map<string, number>();
  if (!file) return out;
  try {
    const j = JSON.parse(readFileSync(file, 'utf8'));
    for (const m of Array.isArray(j?.models) ? j.models : []) {
      const n = m?.max_context_window;
      if (typeof m?.slug === 'string' && Number.isInteger(n) && n > 0) out.set(m.slug, n);
    }
  } catch {
    // no cache yet, or a format this build does not know: Codex's own window
  }
  return out;
}

/** The model's largest window; with no model (Codex's own default) or one not listed, the value every model shares. */
function maxContextOf(maxes: Map<string, number>, model: string | null | undefined): number | null {
  const own = model ? maxes.get(model) : undefined;
  if (own) return own;
  const all = new Set(maxes.values());
  return all.size === 1 ? [...all][0]! : null;
}

export const CODEX_THREAD_CONFIG: Record<string, unknown> = {
  'features.default_mode_request_user_input': true,
  suppress_unstable_features_warning: true,
};

// Team terminal and browser calls may wait for a user decision as well as for the operation itself.
const MCP_TOOL_TIMEOUT_SECONDS = 3_600;

export function codexThreadConfig(team: TeamMcpConfig | undefined, browser?: TeamMcpConfig, context?: CodexContextConfig, desktop?: TeamMcpConfig): Record<string, unknown> {
  return {
    config: {
      ...CODEX_THREAD_CONFIG,
      // Agent.contextWindow / Agent.autoCompact; absent = the user's own config.toml or the model's defaults.
      ...(context?.contextWindow ? { model_context_window: context.contextWindow } : {}),
      ...(context?.autoCompact ? { model_auto_compact_token_limit: context.autoCompact } : {}),
      ...(team
        ? {
            [`mcp_servers.${team.serverName}`]: {
              url: team.url,
              required: false,
              startup_timeout_sec: 20,
              tool_timeout_sec: MCP_TOOL_TIMEOUT_SECONDS,
              default_tools_approval_mode: 'approve',
            },
          }
        : {}),
      // Harness Team's browser (Agent.browser) asks the user in the chat itself, so Codex does not ask again; a call
      // may wait that long for the user's answer.
      ...(browser
        ? {
            [`mcp_servers.${browser.serverName}`]: {
              url: browser.url,
              required: false,
              startup_timeout_sec: 20,
              tool_timeout_sec: MCP_TOOL_TIMEOUT_SECONDS,
              default_tools_approval_mode: 'approve',
            },
          }
        : {}),
      // Harness Team's desktop control (Agent.desktop) likewise asks in the chat itself (#25802: a Codex CLI without
      // the desktop app has no computer use of its own).
      ...(desktop
        ? {
            [`mcp_servers.${desktop.serverName}`]: {
              url: desktop.url,
              required: false,
              startup_timeout_sec: 20,
              tool_timeout_sec: MCP_TOOL_TIMEOUT_SECONDS,
              default_tools_approval_mode: 'approve',
            },
          }
        : {}),
    },
  };
}

/**
 * Permission modes as Codex settings, the presets of Codex's own permission menu plus untrusted. The approver is the
 * user except in auto-review (Codex's reviewer subagent decides); full-access runs without a sandbox and never asks.
 */
export type CodexReviewer = 'user' | 'auto_review';
export const CODEX_MODES: Record<
  CodexPermissionMode,
  { sandbox: 'read-only' | 'workspace-write' | 'danger-full-access'; approvalPolicy: 'on-request' | 'untrusted' | 'never'; reviewer: CodexReviewer }
> = {
  'read-only': { sandbox: 'read-only', approvalPolicy: 'on-request', reviewer: 'user' },
  'workspace-write': { sandbox: 'workspace-write', approvalPolicy: 'on-request', reviewer: 'user' },
  untrusted: { sandbox: 'workspace-write', approvalPolicy: 'untrusted', reviewer: 'user' },
  'auto-review': { sandbox: 'workspace-write', approvalPolicy: 'on-request', reviewer: 'auto_review' },
  'full-access': { sandbox: 'danger-full-access', approvalPolicy: 'never', reviewer: 'user' },
};

/**
 * Which modes this machine's Codex allows: the managed requirements (`configRequirements/read`, i.e. requirements.toml
 * or MDM) for sandbox modes and approval policies, and Codex's own auto-review feature (`guardian_approval` in
 * `experimentalFeature/list`, or a requirement that turns it off). null when neither could be read.
 */
export async function codexModeAvailability(conn: CodexConnection): Promise<PermissionModeAvailability[] | null> {
  let req: any = null;
  let reqRead = false;
  try {
    req = ((await conn.rpc.request('configRequirements/read', {}, 15_000)) as any)?.requirements ?? null;
    reqRead = true;
  } catch {
    // older Codex: no managed requirements to compare with
  }
  let autoReview: boolean | null = null;
  let featuresRead = false;
  try {
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const res: any = await conn.rpc.request('experimentalFeature/list', cursor ? { cursor } : {}, 15_000);
      featuresRead = true;
      const f = (Array.isArray(res?.data) ? res.data : []).find((x: any) => x?.name === 'guardian_approval');
      if (f) {
        autoReview = f.enabled === true;
        break;
      }
      cursor = typeof res?.nextCursor === 'string' && res.nextCursor ? res.nextCursor : null;
      if (!cursor) break;
    }
  } catch {
    // older Codex: the thread/start check still refuses a reviewer it does not take
  }
  if (!reqRead && !featuresRead) return null;
  const sandboxes: unknown[] | null = Array.isArray(req?.allowedSandboxModes) ? req.allowedSandboxModes : null;
  const policies: unknown[] | null = Array.isArray(req?.allowedApprovalPolicies) ? req.allowedApprovalPolicies : null;
  return PERMISSION_MODES.codex.map((id): PermissionModeAvailability => {
    const spec = CODEX_MODES[id as CodexPermissionMode];
    const off = (reason: Localized): PermissionModeAvailability => ({ id, available: false, reason });
    if (sandboxes && !sandboxes.includes(spec.sandbox)) {
      return off(L('管理策略（requirements.toml）禁止沙箱模式 {v}。', 'Managed policy (requirements.toml) disallows sandbox mode {v}.', { v: spec.sandbox }));
    }
    if (policies && !policies.includes(spec.approvalPolicy)) {
      return off(L('管理策略（requirements.toml）禁止审批策略 {v}。', 'Managed policy (requirements.toml) disallows approval policy {v}.', { v: spec.approvalPolicy }));
    }
    if (spec.reviewer === 'auto_review') {
      if (req?.featureRequirements?.guardian_approval === false) {
        return off(L('管理策略（requirements.toml）已禁用自动审核（guardian_approval）。', 'Managed policy (requirements.toml) disables auto-review (guardian_approval).'));
      }
      if (autoReview === false) return off(L('Codex 未启用自动审核（guardian_approval）。', 'Codex auto-review (guardian_approval) is disabled.'));
    }
    return { id, available: true, reason: null };
  });
}

/** The reviewer Codex reported (`guardian_subagent` is its legacy name for auto_review); unknown values stay as they are. */
export function codexReviewer(v: unknown): string | null {
  if (typeof v !== 'string' || !v) return null;
  return v === 'guardian_subagent' ? 'auto_review' : v;
}

function codexMode(m: PermissionMode | null | undefined): CodexPermissionMode | null {
  if (!m) return null;
  if (!(m in CODEX_MODES)) throw new NoticeError(L('内部错误：拒绝使用权限模式 {mode}', 'Internal error: refusing the permission mode {mode}', { mode: m }));
  return m as CodexPermissionMode;
}

/** A workspace-write SandboxPolicy from config.toml's [sandbox_workspace_write] (or the conservative default). */
function workspaceWritePolicy(ww: any): Record<string, unknown> {
  return {
    type: 'workspaceWrite',
    writableRoots: Array.isArray(ww?.writable_roots) ? ww.writable_roots.map(String) : [],
    networkAccess: ww?.network_access === true,
    excludeTmpdirEnvVar: ww?.exclude_tmpdir_env_var === true,
    excludeSlashTmp: ww?.exclude_slash_tmp === true,
  };
}

/** CodexSession.adapterState() as saved with the binding; null when absent or not readable. */
function savedPermission(state: string | null | undefined): { baseline: { sandbox: unknown; approvalPolicy: unknown } | null; overridden: boolean } | null {
  if (!state) return null;
  try {
    const v = JSON.parse(state);
    const b = v?.baseline;
    const baseline = b && typeof b === 'object' && b.sandbox != null && b.approvalPolicy != null ? { sandbox: b.sandbox, approvalPolicy: b.approvalPolicy } : null;
    return { baseline, overridden: v?.overridden === true };
  } catch {
    return null;
  }
}

/** SandboxPolicy.type of a reported sandbox (object form, or the SandboxMode string some responses use). */
/** Same sandbox kind and approval policy (the details of a workspace-write sandbox are not compared). */
function samePermission(sandboxA: unknown, approvalA: unknown, sandboxB: unknown, approvalB: unknown): boolean {
  return sandboxType(sandboxA) === sandboxType(sandboxB) && JSON.stringify(approvalA) === JSON.stringify(approvalB);
}

function sandboxType(sb: unknown): string | null {
  if (typeof sb === 'string') return ({ 'read-only': 'readOnly', 'workspace-write': 'workspaceWrite', 'danger-full-access': 'dangerFullAccess' } as Record<string, string>)[sb] ?? sb;
  const t = (sb as any)?.type;
  return typeof t === 'string' ? t : null;
}

/**
 * The sandbox / approval policy Codex reported, as a permission mode, compared with the agent's choice. Running
 * without a sandbox or never asking is flagged so the chat says so.
 */
export function codexPermission(
  sandbox: unknown,
  approvalPolicy: unknown,
  want: PermissionMode | null | undefined,
  source: Localized,
  reviewer: string | null = 'user',
): EffectivePermission {
  const type = sandboxType(sandbox);
  const policy = typeof approvalPolicy === 'string' ? approvalPolicy : approvalPolicy == null ? null : JSON.stringify(approvalPolicy);
  const rev = reviewer ?? 'user';
  let mode: CodexPermissionMode | null = null;
  for (const [m, spec] of Object.entries(CODEX_MODES) as [CodexPermissionMode, (typeof CODEX_MODES)[CodexPermissionMode]][]) {
    if (sandboxType(spec.sandbox) === type && spec.approvalPolicy === policy && spec.reviewer === rev) mode = m;
  }
  const native = `${type ?? '?'} · ${policy ?? '?'}${rev !== 'user' ? ` · ${rev}` : ''}`;
  const mismatch =
    want && mode !== want
      ? L('Codex 报告的权限是 {got}，不是所选的 {want}', 'Codex reports the permissions {got}, not the chosen {want}', { got: native, want })
      : null;
  const noSandbox = type === 'dangerFullAccess';
  // Never asking within the read-only sandbox lets nothing write: not flagged (a read-only review turn runs so).
  const neverAsks = policy === 'never' && type !== 'readOnly';
  const risky =
    noSandbox || neverAsks
      ? L('{a}{b}如不希望这样，请在成员设置中选择一个权限模式。', '{a}{b}If you do not want that, choose a permission mode in the member settings.', {
          a: noSandbox ? L('Codex 报告当前不使用沙箱（danger-full-access）：命令可以改动工作目录以外的文件。', 'Codex reports that it runs without a sandbox (danger-full-access): commands can change files outside the working folder. ') : null,
          b: neverAsks ? L('Codex 报告当前的审批策略是 never：不会在群里向你请求审批。', 'Codex reports the approval policy never: it will not ask you for approval in the chat. ') : null,
        })
      : null;
  return { native, mode, source, mismatch, risky, ...(type === 'readOnly' ? { nativeReadOnly: true } : {}) };
}

async function openThread(
  conn: CodexConnection,
  cwd: string,
  resumeId?: string,
  team?: TeamMcpConfig,
  instructions?: string,
  perm?: CodexPermissionMode | null,
  followReviewer: CodexReviewer = 'user',
  browser?: TeamMcpConfig,
  context?: CodexContextConfig,
  desktop?: TeamMcpConfig,
): Promise<{ threadId: string; info: NoticeText[]; model: string | null; effort: string | null; sandbox: unknown; approvalPolicy: unknown; reviewer: string }> {
  let res: any;
  // The approver: the one of the chosen mode (Codex's own reviewer for auto-review, otherwise the user), or for
  // "follow" the one of the user's own config.toml (approvals_reviewer).
  const reviewer: CodexReviewer = perm ? CODEX_MODES[perm].reviewer : followReviewer;
  // developerInstructions: the official per-thread option for extra developer instructions (the Harness Team rules).
  // A chosen permission mode is the official sandbox / approvalPolicy thread option; nothing is sent for "follow".
  const extra = {
    ...codexThreadConfig(team, browser, context, desktop),
    ...(instructions ? { developerInstructions: instructions } : {}),
    ...(perm ? { sandbox: CODEX_MODES[perm].sandbox, approvalPolicy: CODEX_MODES[perm].approvalPolicy } : {}),
  };
  if (resumeId) {
    try {
      res = await conn.rpc.request('thread/resume', { threadId: resumeId, cwd, approvalsReviewer: reviewer, ...(conn.excludeTurns ? { excludeTurns: true } : {}), ...extra });
    } catch (e) {
      if (!conn.alive) throw e;
      const msg = (e as Error).message;
      // Codex's own wording: "session <id> is archived. Run `codex unarchive <id>` …" / "no rollout found for thread id" /
      // "thread <id> already has an active writer" (another Codex process has the thread open: one writer per thread).
      const reason = /\bis archived\b/i.test(msg)
        ? 'archived'
        : /no rollout found|not found|does not exist/i.test(msg)
          ? 'missing'
          : /already has an? (active|live local) writer/i.test(msg)
            ? 'busy'
            : 'other';
      throw new ResumeFailedError(`无法恢复 Codex 线程 ${resumeId}：${msg}`, reason, msg);
    }
    if (res?.thread?.id !== resumeId) throw new ResumeFailedError(`Codex 返回了不同的线程 ${res?.thread?.id}，拒绝使用`, 'other', `thread/resume returned another thread (${res?.thread?.id})`);
  } else {
    res = await conn.rpc.request('thread/start', { cwd, approvalsReviewer: reviewer, ...extra });
  }
  const threadId = String(res?.thread?.id ?? '');
  if (!threadId) throw new NoticeError(L('Codex 未返回线程 id', 'Codex returned no thread id'));
  if (res.approvalsReviewer !== undefined && codexReviewer(res.approvalsReviewer) !== reviewer) {
    throw new NoticeError(
      reviewer === 'user'
        ? L('Codex 未接受人工审批人（approvalsReviewer={v}），拒绝运行', 'Codex did not accept you as the approver (approvalsReviewer={v}); it will not run', { v: String(JSON.stringify(res.approvalsReviewer)) })
        : L('Codex 未接受所选的审批人 {want}（approvalsReviewer={v}），拒绝运行', 'Codex did not accept the chosen approver {want} (approvalsReviewer={v}); it will not run', {
            want: reviewer,
            v: String(JSON.stringify(res.approvalsReviewer)),
          }),
    );
  }
  return {
    threadId,
    info: describeThread(res, !!resumeId),
    model: typeof res.model === 'string' ? res.model : null,
    effort: typeof res.reasoningEffort === 'string' ? res.reasoningEffort : null,
    sandbox: res.sandbox ?? null,
    approvalPolicy: res.approvalPolicy ?? null,
    reviewer: codexReviewer(res.approvalsReviewer) ?? reviewer,
  };
}

/** What turn/start must carry so the turn runs with `cfg`. Throws (Chinese) instead of running with something else. */
export async function turnOverrides(
  adapter: CodexAdapter,
  cwd: string,
  cfg: ModelConfig | undefined,
  current: EffectiveModel | null,
): Promise<{ model?: string; effort?: string; note?: NoticeText }> {
  const explicit = !!(cfg && (cfg.model || cfg.effort));
  if (!explicit) {
    // Follow Codex's own default. Only when an earlier override (this or a previous run) left the thread on another
    // model/effort is the native default sent back explicitly; otherwise nothing is sent and Codex decides.
    if (!current?.model) return {};
    const cat = await adapter.listModels({ cwd });
    const d = cat.available ? cat.nativeDefault : null;
    if (!d?.model) return { note: N('codex.defaultsUnreadable', { error: cat.error ?? L('未知原因', 'unknown reason'), model: current.model }) };
    if (d.model === current.model && (d.effort ?? null) === (current.effort ?? null)) return {};
    return { model: d.model, ...(d.effort ? { effort: d.effort } : {}) };
  }
  const cat = await adapter.listModels({ cwd });
  if (!cat.available) {
    throw new NoticeError(
      L('无法确认所选模型/Effort 是否可用：{error}。为避免以其他配置运行，本消息未发送', 'Cannot confirm that the chosen model / effort is available: {error}. To avoid running with other settings, this message was not sent', { error: cat.error }),
    );
  }
  const model = cfg!.model ?? cat.nativeDefault?.model ?? null;
  if (!model) throw new NoticeError(L('无法确定 Codex 默认模型，无法应用所选 Effort；本消息未发送', 'Cannot tell Codex’s default model, so the chosen effort cannot be applied; this message was not sent'));
  const entry = cat.models.find((m) => m.id === model);
  if (!entry) {
    throw new NoticeError(
      L('模型 {model} 已不在 Codex model/list 的可用列表中；本消息未发送，请在成员设置中重新选择', 'The model {model} is no longer listed by Codex model/list; this message was not sent. Choose again in the member settings.', { model }),
    );
  }
  let effort = cfg!.effort;
  if (effort) {
    if (!entry.efforts.includes(effort)) {
      throw new NoticeError(
        L('模型 {model} 不支持 Effort {effort}（可选：{options}）；本消息未发送', 'The model {model} does not support the effort {effort} (available: {options}); this message was not sent', {
          model,
          effort,
          options: entry.efforts.length ? entry.efforts : L('无', 'none'),
        }),
      );
    }
  } else {
    // "Default effort" with an explicit model: the configured effort when this model supports it, else the model's own default.
    effort = codexImplicitEffort(entry, cat.nativeDefault?.effort);
  }
  return { model, ...(effort ? { effort } : {}) };
}

/** The serviceTierForTurn value for a member's speed: null = nothing sent (Codex uses the thread's own tier, i.e. the
 *  user's config.toml), "default" for standard, else a tier model/list still offers for the model this turn uses.
 *  Throws (no message sent) rather than run at another speed. */
export async function turnServiceTier(adapter: CodexAdapter, cwd: string, speed: string | null, model: string | null): Promise<string | null> {
  if (!speed) return null;
  if (speed === STANDARD_SPEED) return 'default';
  const cat = await adapter.listModels({ cwd });
  if (!cat.available) {
    throw new NoticeError(L('无法确认所选速度是否可用：{error}；本消息未发送', 'Cannot confirm that the chosen speed is available: {error}; this message was not sent', { error: cat.error }));
  }
  const id = model ?? cat.nativeDefault?.model ?? null;
  const speeds = (id ? cat.models.find((m) => m.id === id)?.speeds : null) ?? cat.nativeDefault?.speeds ?? [];
  if (!speeds.some((s) => s.id === speed && s.available)) {
    throw new NoticeError(
      L('Codex 没有为模型 {model} 提供速度 {speed}（可选：{options}）；本消息未发送，请在成员设置中重新选择', 'Codex does not offer the speed {speed} for the model {model} (available: {options}); this message was not sent. Choose again in the member settings.', {
        model: id ?? '?',
        speed,
        options: speeds.length ? speeds.map((s) => s.name).join(', ') : L('仅标准', 'standard only'),
      }),
    );
  }
  return speed;
}

function describeThread(res: any, resumed: boolean): NoticeText[] {
  const sb = res.sandbox ?? {};
  const sandbox =
    typeof sb === 'string'
      ? N('codex.sandbox', { type: sb })
      : N('codex.sandbox', {
          type: sb.type ?? '?',
          net: sb.networkAccess ? N('codex.sandboxNet') : null,
          roots: Array.isArray(sb.writableRoots) && sb.writableRoots.length ? N('codex.sandboxRoots', { list: sb.writableRoots.join(', ') }) : null,
        });
  const policy = typeof res.approvalPolicy === 'string' ? res.approvalPolicy : JSON.stringify(res.approvalPolicy);
  const lines = [
    N(resumed ? 'codex.threadResumed' : 'codex.threadNew'),
    N('session.id', { id: String(res.thread?.id) }),
    N('codex.model', { model: res.model ?? '?', effort: res.reasoningEffort ? N('fmt.paren', { x: res.reasoningEffort }) : null }),
    N('session.cwd', { path: res.cwd ?? '?' }),
    sandbox,
    N('codex.policy', { policy, reviewer: res.approvalsReviewer ?? '?' }),
  ];
  if (Array.isArray(res.instructionSources) && res.instructionSources.length) {
    lines.push(N('session.instructions', { list: res.instructionSources.join(', ') }));
  }
  return lines;
}

// ---------------------------------------------------------------------------------------------------------------

const DETAIL_MAX = 6000;

class CodexSession implements AgentSession {
  readonly nativeSessionId: string;
  readonly info: NoticeText[];
  /** Model/effort Codex last reported for this thread (thread/start|resume, thread/settings/updated, model/rerouted). */
  current: EffectiveModel | null = null;
  /** Set while a previous turn's native end is unconfirmed (see TurnResult.nativeSettled). */
  private unsettled: Promise<void> | null = null;
  private conn: CodexConnection;
  private running = false;
  private turn: TurnRun | null = null;
  /** Thread-cumulative token counts Codex last reported (the baseline for the next turn's usage). */
  private usageTotal: TokenBreakdown | null = null;
  /** How full the thread's context window was at Codex's last token report. */
  private context: ContextUsage | null = null;
  /** OpenSessionArgs.onContext. */
  onContext: ((nativeSessionId: string, usage: ContextUsage) => void) | null = null;
  /** MCP approvals the user allowed "for this session" on this thread (PersistableApproval.key). */
  private get sessionApprovals(): Set<string> {
    return this.adapter.sessionApprovalsOf(this.nativeSessionId);
  }
  private readonly adapter: CodexAdapter;
  private readonly cwd: string;
  private readonly interruptTimeoutMs: number;
  private readonly teamMcp: TeamMcpConfig | undefined;
  /** Harness Team's browser this thread was opened with (Agent.browser); given again on a re-resume. */
  browserMcp: TeamMcpConfig | undefined;
  /** Harness Team's desktop control this thread was opened with (Agent.desktop); likewise. */
  desktopMcp: TeamMcpConfig | undefined;
  /** Harness Team rules this thread was opened with; given again when it is re-resumed after an app-server restart. */
  private readonly instructions: string | undefined;
  /** The room's agent language, for the reason sent back with a "no" (OpenSessionArgs.language). */
  language: () => AgentLanguage = () => 'zh';
  /** Sandbox / approval policy Codex last reported for this thread, as a permission mode. */
  permission: EffectivePermission | null = null;
  /** The sandbox policy object Codex last reported (its writable roots / network are reused for workspace-write). */
  private sandbox: unknown = null;
  /** The chat's other project folders: writable too where the sandbox lets the member write in its folder (#18451). */
  extraDirs: string[] = [];
  /** Folders the chat gave the previous session of this thread and no longer has: taken out of its writable roots. */
  retiredDirs: string[] = [];
  /** The approver Codex last reported for this thread (`user`, or `auto_review` when that mode was chosen). */
  private reviewer: string = 'user';
  /** What Codex used before any override: the user's own setting (known when the thread was opened without one). */
  baseline: { sandbox: unknown; approvalPolicy: unknown } | null = null;
  /** A permission mode was applied to this thread (opened with one, or sent on turn/start). */
  overridden = false;
  /** OpenSessionArgs.onAdapterState: saves adapterState() with the binding right away. */
  onAdapterState: ((nativeSessionId: string, state: string | null) => void) | null = null;

  constructor(
    adapter: CodexAdapter,
    conn: CodexConnection,
    threadId: string,
    cwd: string,
    info: NoticeText[],
    interruptTimeoutMs: number,
    teamMcp?: TeamMcpConfig,
    instructions?: string,
  ) {
    this.teamMcp = teamMcp;
    this.instructions = instructions;
    this.adapter = adapter;
    this.cwd = cwd;
    this.interruptTimeoutMs = interruptTimeoutMs;
    this.conn = conn;
    this.nativeSessionId = threadId;
    this.info = info;
  }

  async runTurn(input: TurnInput, sink: TurnEventSink, signal: AbortSignal): Promise<TurnResult> {
    if (this.running) return { status: 'failed', error: 'this Codex thread is already running a turn' };
    if (this.unsettled) {
      // Never start a turn on a thread whose previous turn Codex has not confirmed as ended.
      return { status: 'failed', error: L('该 Codex 线程的上一回合尚未被 Codex 确认结束，本消息未发送', 'Codex has not confirmed that the previous turn of this thread ended; this message was not sent') };
    }
    if (signal.aborted) return { status: 'interrupted' }; // nothing was sent
    this.running = true;
    this.adapter.noteTurn(1);
    let beforeSend = true;
    const beginDispatch = () => {
      if (signal.aborted) return false;
      beforeSend = false;
      input.onDispatch?.();
      return true;
    };
    try {
      if (!this.conn.alive) {
        // app-server restarted: resume this exact thread on the new process (never "most recent").
        this.conn = await this.adapter.connection();
        this.adapter.sessionReopened(this, this.conn);
        const want = codexMode(input.config?.permissionMode);
        const context = this.adapter.contextFor(input.config?.model, input.config?.contextWindow, input.config?.autoCompact);
        const r = await openThread(this.conn, this.cwd, this.nativeSessionId, this.teamMcp, this.instructions, want, want ? 'user' : await this.adapter.ownReviewer(this.cwd), this.browserMcp, context, this.desktopMcp);
        this.current = { model: r.model, effort: r.effort, source: RESUME_SOURCE };
        this.notePermission(r.sandbox, r.approvalPolicy, want, RESUME_SOURCE, r.reviewer);
        if (want) this.overridden = true;
        sink(noticeEvent(N('codex.restarted', { id: this.nativeSessionId })));
      }
      // A slash command's method takes no model or permission override: a changed setting goes with the next turn.
      // A skill is an ordinary turn with the skill's own input item next to the text.
      const command = input.command && !input.command.skill ? input.command : null;
      if (command && ['approve', 'reload', 'mcp-login'].includes(command.name)) {
        if (!beginDispatch()) return { status: 'interrupted' };
        if (command.name === 'approve') return await this.approveDenied(command.args, sink);
        if (command.name === 'reload') return await this.reload(sink);
        return await this.mcpLogin(command.args.trim(), sink, signal);
      }
      let skill: { name: string; path: string } | null = null;
      if (input.command?.skill) {
        let path = input.command.skill.path;
        if (!path) {
          const list = await this.adapter.listSkills({ cwd: this.cwd });
          path = list.skills.find((s) => s.name === input.command!.name)?.path ?? null;
        }
        if (!path) return { status: 'failed', error: L('Codex 没有报告 Skill {name} 的位置', 'Codex did not report where the skill {name} is', { name: input.command.name }) };
        skill = { name: input.command.name, path };
      }
      let overrides: { model?: string; effort?: string; note?: NoticeText } = {};
      let serviceTier: string | null = null;
      if (!command) {
        try {
          overrides = await turnOverrides(this.adapter, this.cwd, input.config, this.current);
          serviceTier = await turnServiceTier(this.adapter, this.cwd, input.config?.speed ?? null, overrides.model ?? this.current?.model ?? null);
        } catch (e) {
          // The catalogue also serves the UI and can report unavailability instead of throwing.
          throw this.conn.rpc.exitError ?? e;
        }
      }
      if (overrides.note) sink(noticeEvent(overrides.note));
      // A read-only review: the read-only sandbox (no network) and nothing asked of anyone; the next turn is back on the
      // member's own setting (#21558).
      const strict = !command && input.config?.readOnlyReview === true;
      const want = strict ? null : codexMode(input.config?.permissionMode);
      const perm: { approvalPolicy?: unknown; sandboxPolicy?: unknown; approvalsReviewer?: CodexReviewer; note?: NoticeText } = command
        ? {}
        : strict
          ? this.readOnlyReviewPermission()
          : await this.withExtraRoots(await this.permissionOverrides(want));
      if (perm.note) sink(noticeEvent(perm.note));
      // Saved before the thread can be on another setting: if Harness Team stops abruptly during this turn, the reopened
      // thread still gives the member's own setting back (#21957). Not saved, not sent.
      if (perm.approvalPolicy !== undefined && this.overridden && this.onAdapterState) {
        try {
          this.onAdapterState(this.nativeSessionId, this.adapterState());
        } catch (e) {
          return { status: 'failed', error: L('无法保存该会话的权限状态，本消息未发送：{error}', 'Could not save this session’s permission state; this message was not sent: {error}', { error: (e as Error).message }) };
        }
      }
      const requested = overrides.model || overrides.effort ? { model: overrides.model ?? null, effort: overrides.effort ?? null } : null;
      const turn = new TurnRun(this.conn, this.nativeSessionId, sink, signal, this.interruptTimeoutMs, {
        requested,
        explicit: !!(input.config && (input.config.model || input.config.effort)),
        serviceTier,
        onSettings: (e) => {
          this.current = e;
          sink({ type: 'config.effective', effective: e });
        },
        permission:
          perm.approvalPolicy !== undefined
            ? { approvalPolicy: perm.approvalPolicy, sandboxPolicy: perm.sandboxPolicy, approvalsReviewer: perm.approvalsReviewer ?? 'user' }
            : perm.sandboxPolicy !== undefined
              ? { sandboxPolicy: perm.sandboxPolicy }
              : null,
        // Only the sandbox changed (the chat's other folders added, #18451): kept once Codex took it, so it is not sent again.
        onSandbox: (sandbox) => {
          this.sandbox = sandbox;
        },
        onPermission: (sandbox, approvalPolicy, source, reviewer) => {
          this.notePermission(sandbox, approvalPolicy, want, source, reviewer);
          sink({ type: 'permission.effective', permission: this.permission! });
        },
      }, {
        base: this.usageTotal,
        model: () => this.current?.model ?? null,
        onTotal: (t) => (this.usageTotal = t),
        onContext: (c) => {
          const configured = input.config?.autoCompact;
          const usage: ContextUsage = {
            ...c,
            compactAt: configured ?? codexCompactAt(c.maxTokens),
            compactAtSource: configured == null ? 'estimate' : 'setting',
          };
          this.context = usage;
          this.onContext?.(this.nativeSessionId, usage);
        },
      });
      turn.language = this.language;
      turn.remembered = { session: this.sessionApprovals, always: this.adapter.alwaysApps };
      turn.onDenied = (p) => {
        const list = this.adapter.denialsOf(this.nativeSessionId);
        list.unshift(p);
        list.splice(MAX_DENIALS);
      };
      this.turn = turn;
      if (this.conn.rpc.exitError) throw this.conn.rpc.exitError;
      if (!beginDispatch()) return { status: 'interrupted' };
      const result = await turn.run(input.text, requested, input.attachments ?? [], command, skill);
      const settled = result.nativeSettled;
      if (settled) {
        this.unsettled = settled;
        void settled.then(() => {
          if (this.unsettled === settled) this.unsettled = null;
          this.adapter.noteTurn(0);
        });
      }
      return result;
    } catch (e) {
      if (e instanceof RpcProcessExit) return { status: 'failed', error: e.message,
        runtimeExited: { code: e.exitCode, ...(beforeSend && { beforeSend: true }) } };
      if (beforeSend && signal.aborted) return { status: 'interrupted' };
      return { status: 'failed', error: (e as Error).message };
    } finally {
      this.turn = null;
      this.running = false;
      this.adapter.noteTurn(-1);
    }
  }

  /** A turn runs, or Codex has not confirmed yet that the last one ended. */
  get busy(): boolean {
    return this.running || !!this.unsettled;
  }

  /**
   * `/approve [n]`: tells Codex the user approves the n-th most recent action its auto-review denied on this thread
   * (thread/approveGuardianDeniedAction, as the Codex TUI's /approve). Codex adds that approval to the thread without
   * starting a turn; the action may then be run once, as it was, in the next turn.
   */
  private async approveDenied(args: string, sink: TurnEventSink): Promise<TurnResult> {
    const list = this.adapter.denialsOf(this.nativeSessionId);
    const raw = args.trim();
    const n = raw ? Number(raw) : 1;
    if (!Number.isInteger(n) || n < 1) return { status: 'failed', error: L('/approve 后面只能跟序号（1 = 最近一次拒绝）', '/approve takes only a number (1 = the latest denial)') };
    const p = list[n - 1] as any;
    if (!p) {
      return {
        status: 'failed',
        error: list.length
          ? L('这个会话最近只有 {count} 次被审核代理拒绝的操作', 'This session has only {count} recent auto-review denials', { count: String(list.length) })
          : L('这个会话最近没有被 Codex 审核代理拒绝的操作', 'Codex auto-review has denied nothing in this session recently'),
      };
    }
    await this.conn.rpc.request('thread/approveGuardianDeniedAction', { threadId: this.nativeSessionId, event: guardianDenialEvent(p) });
    list.splice(n - 1, 1);
    sink(noticeEvent(N('codex.approved', { action: autoReviewAction(p.action) })));
    return { status: 'completed' };
  }

  respondApproval(nativeRequestId: string, decision: ApprovalDecision, answers?: ApprovalAnswers): ApprovalAnswer {
    const card = this.loginCard;
    if (card && card.id === nativeRequestId) {
      if (decision !== 'allow' && decision !== 'deny') return { ok: false, error: L('这张卡片只能选「已完成」或「拒绝」', 'This card takes only Done or Decline') };
      this.loginCard = null;
      card.resolve(decision);
      return { ok: true, nativeDecision: decision === 'allow' ? 'done' : 'cancel' };
    }
    if (!this.turn) return { ok: false, error: NO_TURN };
    return this.turn.respond(nativeRequestId, decision, answers);
  }

  /** /mcp-login's card waiting for the user (Harness Team's own: no request of Codex's waits on it). */
  private loginCard: { id: string; resolve: (decision: 'allow' | 'deny') => void } | null = null;

  /** This thread's MCP servers as Codex reports them (mcpServerStatus/list, every page). */
  private async mcpStatus(): Promise<CodexMcpServer[]> {
    const out: CodexMcpServer[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 10; page++) {
      const r: any = await this.conn.rpc.request('mcpServerStatus/list', { threadId: this.nativeSessionId, detail: 'toolsAndAuthOnly', ...(cursor ? { cursor } : {}) }, 20_000);
      for (const s of Array.isArray(r?.data) ? r.data : []) {
        if (typeof s?.name === 'string') {
          out.push({
            name: s.name,
            authStatus: s.authStatus ?? null,
            runtimeStatus: s.runtimeStatus ?? null,
            tools: s.tools && typeof s.tools === 'object' ? Object.keys(s.tools).length : 0,
            toolsError: typeof s.toolsError === 'string' ? s.toolsError : s.toolsError ? JSON.stringify(s.toolsError) : null,
          });
        }
      }
      cursor = typeof r?.nextCursor === 'string' && r.nextCursor ? r.nextCursor : null;
      if (!cursor) break;
    }
    return out;
  }

  /**
   * /reload: Codex reads its MCP server config again (config/mcpServer/reload) and the skill folders (skills/list with
   * forceReload); the thread and its conversation stay. No model request.
   */
  private async reload(sink: TurnEventSink): Promise<TurnResult> {
    const zh = this.language() !== 'en';
    await this.conn.rpc.request('config/mcpServer/reload', undefined, 60_000);
    const skills = await this.adapter.listSkills({ cwd: this.cwd, refresh: true });
    const servers = await this.mcpStatus().catch((e: Error) => e);
    const list = servers instanceof Error
      ? zh ? `读取失败（${servers.message}）` : `could not be read (${servers.message})`
      : servers.map((s) => `${s.name}（${s.runtimeStatus ?? s.authStatus ?? '?'}）`).join('、') || (zh ? '无' : 'none');
    const text = zh
      ? `已重新读取 MCP 服务配置和 Skills。MCP 服务：${list}；Skills：${skills.error ? `读取失败（${localized(skills.error, 'zh')}）` : `${skills.skills.length} 个`}。`
      : `Reloaded the MCP server config and the skills. MCP servers: ${list}; skills: ${skills.error ? `could not be read (${localized(skills.error, 'en')})` : skills.skills.length}.`;
    sink({ type: 'text.done', itemId: `reload:${randomUUID()}`, text });
    return { status: 'completed' };
  }

  /**
   * /mcp-login [server]: signs in to an MCP server that needs it (the one named, else each one Codex reports as needing
   * sign-in). Codex's mcpServer/oauth/login gives the sign-in page; a card opens it, and the turn waits until Codex
   * reports the server signed in (its own local callback takes the browser's redirect), the user declines, the turn
   * stops, or 10 minutes pass; then Codex reads its MCP config again so this thread uses it. No model request.
   */
  private async mcpLogin(wanted: string, sink: TurnEventSink, signal: AbortSignal): Promise<TurnResult> {
    const zh = this.language() !== 'en';
    const lines: string[] = [];
    const needs = (s: { authStatus: string | null; runtimeStatus: string | null }) => s.runtimeStatus === 'authenticationRequired' || s.authStatus === 'notLoggedIn';
    const signedIn = (s: { authStatus: string | null; runtimeStatus: string | null }) => s.authStatus === 'oAuth' || s.authStatus === 'bearerToken' || s.runtimeStatus === 'connected';
    const servers = await this.mcpStatus();
    const named = wanted ? servers.filter((s) => s.name === wanted || s.name.endsWith(`:${wanted}`)) : servers.filter(needs);
    const list = servers.map((s) => `${s.name}（${s.runtimeStatus ?? s.authStatus ?? '?'}）`).join('、') || (zh ? '无' : 'none');
    if (!named.length) {
      lines.push(
        wanted
          ? zh ? `这个会话里没有名为「${wanted}」的 MCP 服务。现有：${list}` : `This session has no MCP server named “${wanted}”. It has: ${list}`
          : zh ? `没有需要登录的 MCP 服务。现有：${list}` : `No MCP server needs sign-in. It has: ${list}`,
      );
    }
    for (const server of named) {
      if (signal.aborted) return { status: 'interrupted' };
      if (!needs(server) && signedIn(server)) {
        lines.push(zh ? `「${server.name}」已经登录，不用再登录。` : `“${server.name}” is already signed in.`);
        continue;
      }
      if (server.authStatus === 'unsupported') {
        lines.push(zh ? `「${server.name}」不支持 OAuth 登录。` : `“${server.name}” does not support OAuth sign-in.`);
        continue;
      }
      // Codex's own word on this sign-in (mcpServer/oauthLogin/completed for this server and thread). One that comes
      // before this attempt's loginId is known may be an earlier attempt's (its timeout): kept until the id is known,
      // then only the one for this attempt counts.
      type Completion = { loginId: string | null; success: boolean; error: string | null };
      let loginId: string | null = null;
      let started = false;
      const early: Completion[] = [];
      let completed: Completion | null = null;
      const onCompleted = (method: string, p: any) => {
        if (method !== 'mcpServer/oauthLogin/completed' || p?.name !== server.name) return;
        if (p.threadId && p.threadId !== this.nativeSessionId) return;
        const c: Completion = { loginId: typeof p.loginId === 'string' ? p.loginId : null, success: p.success === true, error: typeof p.error === 'string' && p.error ? p.error : null };
        if (!started) early.push(c);
        else if (!loginId || !c.loginId || c.loginId === loginId) completed = c;
      };
      const unlisten = this.conn.listen(this.nativeSessionId, { onNotification: onCompleted, onServerRequest: () => false, onExit: () => {} });
      this.conn.globalWatchers.add(onCompleted);
      try {
      let res: any;
      try {
        res = await this.conn.rpc.request('mcpServer/oauth/login', { name: server.name, threadId: this.nativeSessionId }, 60_000);
      } catch (e) {
        lines.push(zh ? `「${server.name}」无法开始登录：${(e as Error).message}` : `Could not start sign-in to “${server.name}”: ${(e as Error).message}`);
        continue;
      }
      loginId = typeof res?.loginId === 'string' ? res.loginId : null;
      started = true;
      // With an id, only its own completion; an older Codex says no id: the latest one is taken.
      completed = (loginId ? early.find((c) => c.loginId === loginId) : early.at(-1)) ?? null;
      const url = typeof res?.authorizationUrl === 'string' && /^https:\/\//i.test(res.authorizationUrl) ? res.authorizationUrl : null;
      if (!url) {
        lines.push(zh ? `「${server.name}」没有给出登录页面。` : `“${server.name}” gave no sign-in page.`);
        continue;
      }
      const id = `mcp-login:${randomUUID()}`;
      let decided: 'allow' | 'deny' | null = null;
      this.loginCard = { id, resolve: (d) => (decided = d) };
      sink({
        type: 'approval.requested',
        nativeRequestId: id,
        nativeMethod: 'mcpServer/oauth/login',
        itemId: null,
        ...titled(N('approval.mcpLogin', { server: server.name })),
        reason: null,
        detail: url,
        options: ['allow', 'deny'],
        form: { fields: [], url },
      });
      // Until Codex says how this sign-in ended, the user declines, the turn stops, or 10 minutes pass. With a loginId
      // only Codex's completion for it counts (an older sign-in may still be stored while a new one is asked for);
      // without one (an older Codex), the server turning from not signed in to signed in, or connecting, counts.
      const until = Date.now() + 10 * 60_000;
      let authorized = false;
      let status = server.runtimeStatus ?? server.authStatus ?? '?';
      const wasSignedIn = server.authStatus === 'oAuth' || server.authStatus === 'bearerToken';
      while (!signal.aborted && decided !== 'deny' && !completed && Date.now() < until) {
        await new Promise((r) => setTimeout(r, 1500));
        if (signal.aborted || completed) break;
        if (loginId) continue;
        const now = (await this.mcpStatus().catch(() => [])).find((s) => s.name === server.name);
        if (now) status = now.runtimeStatus ?? now.authStatus ?? status;
        if (now && (now.runtimeStatus === 'connected' || (!wasSignedIn && (now.authStatus === 'oAuth' || now.authStatus === 'bearerToken')))) {
          authorized = true;
          break;
        }
      }
      const outcome = completed as { success: boolean; error: string | null } | null;
      if (outcome?.success) authorized = true;
      if (this.loginCard?.id === id) {
        this.loginCard = null;
        sink({ type: 'approval.resolved', nativeRequestId: id, decision: authorized ? 'allow' : 'cancelled' });
      }
      if (signal.aborted) return { status: 'interrupted' };
      if (!authorized) {
        lines.push(
          outcome && !outcome.success
            ? zh ? `「${server.name}」登录失败：${outcome.error ?? '授权没有完成'}` : `Sign-in to “${server.name}” failed: ${outcome.error ?? 'not authorized'}`
            : decided === 'deny'
              ? zh ? `「${server.name}」的登录已取消。` : `Sign-in to “${server.name}” was cancelled.`
              : zh ? `「${server.name}」还没登录成功（状态：${status}）。可以再发一次 /mcp-login ${server.name}。` : `“${server.name}” is not signed in yet (${status}). Send /mcp-login ${server.name} again.`,
        );
        continue;
      }
      // Signed in: the thread reads the MCP config again and connects; only a connected server is said usable.
      let reloadError: string | null = null;
      await this.conn.rpc.request('config/mcpServer/reload', undefined, 60_000).catch((e: Error) => { reloadError = e.message; });
      let now: CodexMcpServer | undefined;
      for (let i = 0; i < 10 && !signal.aborted; i++) {
        now = (await this.mcpStatus().catch(() => [])).find((s) => s.name === server.name);
        if (!now || now.runtimeStatus === 'connected' || now.runtimeStatus === 'failed') break;
        await new Promise((r) => setTimeout(r, 1000));
      }
      if (signal.aborted) return { status: 'interrupted' };
      if (now?.runtimeStatus === 'connected') {
        lines.push(zh
          ? `「${server.name}」已登录并连上，本会话现在就能用它的工具（${now.tools} 个）。`
          : `Signed in to “${server.name}” and connected: its tools (${now.tools}) work in this session now.`);
      } else {
        const why = [reloadError && (zh ? `重新读取配置失败：${reloadError}` : `reading the config again failed: ${reloadError}`), now?.toolsError]
          .filter(Boolean).join(zh ? '；' : '; ');
        lines.push(zh
          ? `「${server.name}」已授权，但还没连上（状态：${now?.runtimeStatus ?? '未知'}${why ? `；${why}` : ''}）。`
          : `“${server.name}” is authorized but not connected (${now?.runtimeStatus ?? 'unknown'}${why ? `; ${why}` : ''}).`);
      }
      } finally {
        unlisten();
        this.conn.globalWatchers.delete(onCompleted);
      }
    }
    sink({ type: 'text.done', itemId: `mcp-login:${randomUUID()}`, text: lines.join('\n') });
    return { status: 'completed' };
  }

  steer(input: SteerInput): Promise<SteerAnswer> {
    if (!this.turn) return Promise.resolve({ ok: false, error: NO_TURN });
    return this.turn.steer(input);
  }

  /** Records what Codex reported (thread open, thread/settings/updated, or the accepted turn/start parameters). */
  notePermission(sandbox: unknown, approvalPolicy: unknown, want: CodexPermissionMode | null, source: Localized, reviewer?: unknown) {
    if (sandbox != null) this.sandbox = sandbox;
    const r = codexReviewer(reviewer);
    if (r) this.reviewer = r;
    this.permission = codexPermission(sandbox ?? this.sandbox, approvalPolicy, want, source, this.reviewer);
    // Back on the user's own setting (Codex took the turn that sent it back, or reports it): nothing left to restore.
    // Not before: a turn stopped before it went out has restored nothing.
    if (!want && this.overridden && this.baseline && samePermission(this.baseline.sandbox, this.baseline.approvalPolicy, sandbox ?? this.sandbox, approvalPolicy)) {
      this.overridden = false;
    }
  }

  /** Kept with the binding: the user's own setting and whether the thread is off it, for when the thread is opened again. */
  adapterState(): string | null {
    return this.baseline || this.overridden ? JSON.stringify({ baseline: this.baseline, overridden: this.overridden }) : null;
  }

  /**
   * What turn/start must carry for the chosen mode ("for this turn and subsequent turns"): nothing when Codex already
   * reports it. Back on "follow" after an override, the user's own setting is sent back (as reported when the thread
   * was opened without an override, else from config.toml); when neither is known the thread keeps its current
   * permissions and the chat says so.
   */
  /**
   * The chat's other project folders added to the writable roots of a workspace-write sandbox (the one asked for now,
   * else the one Codex reported), once: Codex keeps them for the thread. A read-only sandbox can read them already.
   */
  private async withExtraRoots<T extends { sandboxPolicy?: unknown }>(perm: T): Promise<T> {
    if (!this.extraDirs.length && !this.retiredDirs.length) return perm;
    let sandbox = perm.sandboxPolicy ?? this.sandbox;
    if (sandboxType(sandbox) !== 'workspaceWrite' || !sandbox) return perm;
    const has = (list: readonly string[], d: string) => list.some((r) => pathKey(r) === pathKey(d));
    const listed = typeof sandbox === 'object' ? (sandbox as { writableRoots?: unknown }).writableRoots : undefined;
    const roots = Array.isArray(listed) ? listed.map(String) : [];
    // The user's own settings only when needed: a folder to take back is there, or the sandbox was reported by name.
    const own = typeof sandbox !== 'object' || this.retiredDirs.some((d) => has(roots, d)) ? await this.adapter.workspaceWriteDefaults(this.cwd) : null;
    // Reported by name only: the user's workspace-write settings (or the defaults) as the base.
    if (typeof sandbox !== 'object') sandbox = own ?? workspaceWritePolicy(null);
    const ownRoots = Array.isArray(own?.writableRoots) ? (own.writableRoots as unknown[]).map(String) : [];
    // A folder the chat gave it before and no longer has goes again, also on a thread resumed with it (#18858); one the
    // user set in config.toml stays. Then the chat's folders now.
    const kept = roots.filter((r) => !has(this.retiredDirs, r) || has(this.extraDirs, r) || has(ownRoots, r));
    const want = [...kept, ...this.extraDirs.filter((d) => !has(kept, d))];
    if (want.length === roots.length && want.every((d) => has(roots, d))) return perm;
    return { ...perm, sandboxPolicy: { ...(sandbox as Record<string, unknown>), writableRoots: want } };
  }

  /** A read-only review turn: Codex's read-only sandbox without network, approval policy never (no one is asked). */
  private readOnlyReviewPermission(): { approvalPolicy: unknown; sandboxPolicy: unknown; approvalsReviewer: CodexReviewer } {
    this.overridden = true;
    return { approvalPolicy: 'never', sandboxPolicy: { type: 'readOnly', networkAccess: false }, approvalsReviewer: 'user' };
  }

  private async permissionOverrides(
    want: CodexPermissionMode | null,
  ): Promise<{ approvalPolicy?: unknown; sandboxPolicy?: unknown; approvalsReviewer?: CodexReviewer; note?: NoticeText }> {
    if (want) {
      this.overridden = true;
      if (this.permission?.mode === want) return {};
      const spec = CODEX_MODES[want];
      const approvalsReviewer = spec.reviewer;
      if (spec.sandbox === 'read-only') return { approvalPolicy: spec.approvalPolicy, sandboxPolicy: { type: 'readOnly', networkAccess: false }, approvalsReviewer };
      if (spec.sandbox === 'danger-full-access') return { approvalPolicy: spec.approvalPolicy, sandboxPolicy: { type: 'dangerFullAccess' }, approvalsReviewer };
      // Keep the writable roots / network access the user configured for workspace-write.
      const known = [this.sandbox, this.baseline?.sandbox].find((s) => sandboxType(s) === 'workspaceWrite' && typeof s === 'object');
      const sandboxPolicy = known ? { ...(known as Record<string, unknown>) } : ((await this.adapter.workspaceWriteDefaults(this.cwd)) ?? workspaceWritePolicy(null));
      return { approvalPolicy: spec.approvalPolicy, sandboxPolicy, approvalsReviewer };
    }
    if (!this.overridden) return {};
    const base = this.baseline
      ? { approvalPolicy: this.baseline.approvalPolicy, sandboxPolicy: this.baseline.sandbox }
      : await this.adapter.permissionDefaults(this.cwd);
    if (!base || base.approvalPolicy == null || base.sandboxPolicy == null) {
      return {
        note: L(
          '无法确定你自己的 Codex 权限设置（config.toml 未同时设置 sandbox_mode 与 approval_policy）；该成员在本会话中保持当前的权限（{now}）。',
          'Cannot tell your own Codex permission settings (config.toml does not set both sandbox_mode and approval_policy); this member keeps its current permissions ({now}) in this session.',
          { now: this.permission?.native ?? '?' },
        ),
      };
    }
    // Cleared once Codex takes it (notePermission), so a turn stopped before it went out sends it again next time.
    this.baseline ??= { sandbox: base.sandboxPolicy, approvalPolicy: base.approvalPolicy };
    // Back to "follow": the approver of the user's own configuration too.
    return { ...base, approvalsReviewer: await this.adapter.ownReviewer(this.cwd) };
  }

  get effective(): EffectiveModel | null {
    return this.current;
  }

  /**
   * Unloaded to be opened again (idle, or reopened with other settings). Harness Team does not end its background
   * commands; Codex itself unloads a thread nobody is subscribed to about a minute later, which ends them (Codex 0.167).
   */
  private unloaded = false;

  async unload(): Promise<void> {
    this.unloaded = true;
    this.adapter.sessionGone(this);
    // thread/resume on a thread the app-server still has loaded keeps that thread's MCP servers; unsubscribed, the
    // thread is unloaded and the next thread/resume starts it with the new ones.
    if (!this.conn.alive || this.running) return;
    await this.conn.rpc.request('thread/unsubscribe', { threadId: this.nativeSessionId }).catch(() => {});
  }

  async contextUsage(): Promise<ContextUsage | null> {
    return this.context;
  }

  async close(): Promise<void> {
    // The shared process is owned by the adapter; the thread stays resumable on disk. Closed for good (the member left
    // the chat or was deleted, the chat was deleted, the app quits): the commands its turns left running in the
    // background are ended. A Codex without the method refuses it and they keep running, as before.
    this.adapter.sessionGone(this);
    if (this.unloaded || !this.conn.alive) return;
    await this.conn.rpc.request('thread/backgroundTerminals/clean', { threadId: this.nativeSessionId }, 10_000).catch(() => {});
  }
}

interface PendingRequest {
  id: RpcId;
  method: string;
  form: ApprovalForm | null;
  options: ApprovalDecision[];
  persist?: PersistableApproval | null;
}

/** Where a turn finds the approvals already remembered: this thread's "for this session" and the app's "always". */
interface RememberedApprovals {
  session: Set<string>;
  always: AlwaysApprovals | undefined;
}

interface TurnSettingsHooks {
  /** What turn/start carried (null = nothing; Codex keeps the thread's own settings). */
  requested: { model: string | null; effort: string | null } | null;
  /** The agent asked for this explicitly (a different report is then a mismatch the user must see). */
  explicit: boolean;
  onSettings(e: EffectiveModel): void;
  /** Sandbox / approval policy turn/start carries (null = nothing; Codex keeps the thread's own). */
  /** approvalPolicy / approvalsReviewer absent: only the sandbox is sent (the approval stays as it is). */
  permission?: { approvalPolicy?: unknown; sandboxPolicy: unknown; approvalsReviewer?: CodexReviewer } | null;
  /** turn/start took a sandbox sent without an approval policy. */
  onSandbox?: (sandbox: unknown) => void;
  onPermission?(sandbox: unknown, approvalPolicy: unknown, source: Localized, reviewer?: unknown): void;
  /** The service tier for this turn only (serviceTierForTurn; "default" = standard). Omitted: the thread's own tier. */
  serviceTier?: string | null;
}

/** Codex TokenUsageBreakdown (thread/tokenUsage/updated). inputTokens includes cachedInputTokens. */
interface TokenBreakdown {
  inputTokens: number;
  cachedInputTokens: number;
  cacheWriteInputTokens: number;
  outputTokens: number;
  reasoningOutputTokens: number;
}

const tokenNum = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : 0);

function breakdown(v: any): TokenBreakdown | null {
  if (!v || typeof v !== 'object') return null;
  return {
    inputTokens: tokenNum(v.inputTokens),
    cachedInputTokens: tokenNum(v.cachedInputTokens),
    cacheWriteInputTokens: tokenNum(v.cacheWriteInputTokens),
    outputTokens: tokenNum(v.outputTokens),
    reasoningOutputTokens: tokenNum(v.reasoningOutputTokens),
  };
}

const minus = (a: TokenBreakdown, b: TokenBreakdown): TokenBreakdown => ({
  inputTokens: Math.max(0, a.inputTokens - b.inputTokens),
  cachedInputTokens: Math.max(0, a.cachedInputTokens - b.cachedInputTokens),
  cacheWriteInputTokens: Math.max(0, a.cacheWriteInputTokens - b.cacheWriteInputTokens),
  outputTokens: Math.max(0, a.outputTokens - b.outputTokens),
  reasoningOutputTokens: Math.max(0, a.reasoningOutputTokens - b.reasoningOutputTokens),
});

/**
 * One turn's usage from Codex's thread-cumulative totals: `total` at the end minus the total before the turn. The
 * baseline is the previous turn's last total; for the first turn seen on a thread (new, or resumed after a restart) it
 * is the first report's total minus its `last` (the one model call that report covers). Disjoint counts as TurnUsage.
 */
export function codexTurnUsage(base: TokenBreakdown, end: TokenBreakdown, model: string | null): TurnUsage | null {
  const d = minus(end, base);
  const cached = Math.min(d.cachedInputTokens, d.inputTokens);
  const row: TurnUsage = {
    model,
    input: d.inputTokens - cached,
    cacheRead: cached,
    cacheWrite: d.cacheWriteInputTokens,
    output: d.outputTokens,
    reasoning: Math.min(d.reasoningOutputTokens, d.outputTokens),
    costUsd: null,
  };
  return row.input + row.cacheRead + row.cacheWrite + row.output > 0 ? row : null;
}

interface TurnUsageHooks {
  base: TokenBreakdown | null;
  model(): string | null;
  onTotal(total: TokenBreakdown): void;
  onContext(context: ContextUsage): void;
}

/** State for one turn on one thread. */
class TurnRun {
  private turnId: string | null = null;
  private turnIdWaiters: ((id: string | null) => void)[] = [];
  private readonly pending = new Map<string, PendingRequest>();
  private readonly phases = new Map<string, string | null>();
  private readonly output = new Map<string, { text: string; lastEmit: number }>();
  private readonly items = new Map<string, any>();
  private lastError: string | null = null;
  private quotaShown = false;

  /** Codex said the plan's usage limit is reached: shown once per turn, with the actions for it. */
  private quotaReached(error: any) {
    if (this.quotaShown || error?.codexErrorInfo !== 'usageLimitExceeded') return;
    this.quotaShown = true;
    this.emit({ type: 'quota.reached', notice: N('codex.quotaReached'), resetsAt: null });
  }
  /** `/review`: the finished review, shown only when Codex sends no agentMessage with it. */
  private reviewText: string | null = null;
  /** The review was already shown as a reply: a non-commentary agentMessage after it, or one with the same text. */
  private reviewShown = false;
  private replyTexts = new Set<string>();
  private finish!: (r: TurnResult) => void;
  private readonly done: Promise<TurnResult>;
  private finished = false;
  private interruptTimer: NodeJS.Timeout | null = null;
  /** The native turn is known to be over (turn/completed, turn/start rejected, or app-server gone). */
  private nativeEnded = false;
  private settleNative!: () => void;
  private readonly nativeSettled: Promise<void> = new Promise((r) => (this.settleNative = r));

  private readonly conn: CodexConnection;
  private readonly threadId: string;
  private readonly sink: TurnEventSink;
  private readonly signal: AbortSignal;
  private readonly interruptTimeoutMs: number;
  private readonly settings: TurnSettingsHooks | null;
  private settingsReported = false;
  private permissionReported = false;
  private readonly usageHooks: TurnUsageHooks | null;
  private usageBase: TokenBreakdown | null;
  private usageEnd: TokenBreakdown | null = null;
  /** Set by the session (OpenSessionArgs.language). */
  language: () => AgentLanguage = () => 'zh';
  /** Set by the session: approvals the user already answered with "for this session" / "always". */
  remembered: RememberedApprovals | null = null;
  /** An action Codex's auto-review denied in this turn (the raw notification), kept for `/approve`. */
  onDenied: ((notification: unknown) => void) | null = null;
  /** A slash command's turn (`/review`, `/compact`): Codex takes no added input there. */
  private command = false;

  constructor(
    conn: CodexConnection,
    threadId: string,
    sink: TurnEventSink,
    signal: AbortSignal,
    interruptTimeoutMs: number,
    settings: TurnSettingsHooks | null = null,
    usage: TurnUsageHooks | null = null,
  ) {
    this.settings = settings;
    this.usageHooks = usage;
    this.usageBase = usage?.base ?? null;
    this.conn = conn;
    this.threadId = threadId;
    this.sink = sink;
    this.signal = signal;
    this.interruptTimeoutMs = interruptTimeoutMs;
    this.done = new Promise((r) => (this.finish = r));
  }

  async run(
    text: string,
    overrides: { model: string | null; effort: string | null } | null = null,
    attachments: TurnAttachment[] = [],
    command: { name: string; args: string } | null = null,
    skill: { name: string; path: string } | null = null,
  ): Promise<TurnResult> {
    this.command = !!command;
    const start = command
      ? codexCommandRequest(this.threadId, command)
      : {
          method: 'turn/start',
          params: {
            threadId: this.threadId,
            // Images as Codex's own local-image input (as the Codex desktop app sends them); other files only by path in the text.
            input: [
              { type: 'text', text, text_elements: [] },
              ...attachments.filter((a) => a.kind === 'image').map((a) => ({ type: 'localImage', path: a.path })),
              // `@member /skill`: Codex's own skill input (as its composer sends a chosen skill).
              ...(skill ? [{ type: 'skill', name: skill.name, path: skill.path }] : []),
            ],
            // Official per-turn override ("for this turn and subsequent turns"); omitted = Codex keeps its own settings.
            ...(overrides?.model ? { model: overrides.model } : {}),
            ...(overrides?.effort ? { effort: overrides.effort } : {}),
            // Official per-turn tier: does not change the thread's own tier, so a member back on "follow" sends nothing.
            ...(this.settings?.serviceTier ? { serviceTierForTurn: this.settings.serviceTier } : {}),
            ...(this.settings?.permission
              ? {
                  ...(this.settings.permission.approvalPolicy !== undefined ? { approvalPolicy: this.settings.permission.approvalPolicy } : {}),
                  sandboxPolicy: this.settings.permission.sandboxPolicy,
                  ...(this.settings.permission.approvalsReviewer ? { approvalsReviewer: this.settings.permission.approvalsReviewer } : {}),
                }
              : {}),
          },
        };
    const unlisten = this.conn.listen(this.threadId, {
      onNotification: (m, p) => this.onNotification(m, p),
      onServerRequest: (id, m, p) => this.onServerRequest(id, m, p),
      onExit: (reason, code) => {
        this.markNativeEnded();
        this.end({ status: 'failed', runtimeExited: { code }, error: L('codex app-server 已退出：{reason}', 'codex app-server exited: {reason}', { reason }) });
      },
    });
    const onAbort = () => void this.interrupt();
    this.signal.addEventListener('abort', onAbort, { once: true });
    try {
      this.conn.rpc
        .request(start.method, start.params)
        .then((res: any) => {
          // thread/compact/start answers {} and announces its turn with turn/started only.
          if (!command || res?.turn?.id) this.setTurnId(String(res?.turn?.id ?? ''));
          // Accepted. If Codex does not echo the settings, record what was sent (labelled as such).
          if (overrides && this.settings && !this.settingsReported) {
            this.settings.onSettings({ model: overrides.model, effort: overrides.effort, source: L('turn/start 参数（已被 Codex 接受）', 'turn/start parameters (accepted by Codex)') });
          }
          const perm = this.settings?.permission;
          if (perm && perm.approvalPolicy === undefined) this.settings!.onSandbox?.(perm.sandboxPolicy);
          else if (perm && !this.permissionReported) {
            this.settings!.onPermission?.(perm.sandboxPolicy, perm.approvalPolicy, L('turn/start 参数（已被 Codex 接受）', 'turn/start parameters (accepted by Codex)'), perm.approvalsReviewer);
          }
        })
        .catch((e) => {
          this.markNativeEnded(); // turn/start rejected: no native turn to wait for
          this.setTurnId(null);
          this.end({ status: 'failed', error: L('{method} 失败：{error}', '{method} failed: {error}', { method: start.method, error: (e as Error).message }) });
        });
      return await this.done;
    } finally {
      this.signal.removeEventListener('abort', onAbort);
      if (this.interruptTimer) clearTimeout(this.interruptTimer);
      // Unconfirmed native end: keep listening for the late turn/completed (or the process exit) that settles it.
      if (this.nativeEnded) unlisten();
      else void this.nativeSettled.then(unlisten);
    }
  }

  /** Tracks the thread total even after an unconfirmed end, so the next turn's baseline stays right. */
  private onTokenUsage(p: any) {
    if (p?.turnId && this.turnId && p.turnId !== this.turnId) return;
    const context = codexContextUsage(p?.tokenUsage);
    if (context) this.usageHooks?.onContext(context);
    const total = breakdown(p?.tokenUsage?.total);
    if (!total) return;
    if (!this.usageBase) {
      const last = breakdown(p?.tokenUsage?.last);
      this.usageBase = last ? minus(total, last) : total;
    }
    if (!this.finished) this.usageEnd = total;
    this.usageHooks?.onTotal(total);
  }

  private markNativeEnded() {
    if (this.nativeEnded) return;
    this.nativeEnded = true;
    this.settleNative();
  }

  private emit(ev: TurnEvent) {
    if (!this.finished) this.sink(ev);
  }

  private end(r: TurnResult) {
    if (this.finished) return;
    // Anything still waiting for a human can no longer be answered meaningfully.
    for (const [key, p] of this.pending) {
      respondCancel(this.conn.rpc, p.id, p.method, 'turn ended');
      this.sink({ type: 'approval.resolved', nativeRequestId: key, decision: 'cancelled' });
    }
    this.pending.clear();
    this.finished = true;
    const usage = this.usageBase && this.usageEnd ? codexTurnUsage(this.usageBase, this.usageEnd, this.usageHooks?.model() ?? null) : null;
    if (usage) r = { ...r, usage: [usage] };
    // Ended on our side only (interrupt timeout): the native turn may still run. Fail closed until Codex confirms.
    this.finish(this.nativeEnded ? r : { ...r, nativeSettled: this.nativeSettled });
  }

  private setTurnId(id: string | null) {
    if (id && !this.turnId) {
      this.turnId = id;
      this.emit({ type: 'turn.started', nativeTurnId: id });
    }
    for (const w of this.turnIdWaiters) w(this.turnId);
    this.turnIdWaiters = [];
  }

  private async interrupt() {
    if (this.finished) return;
    // 1) cancel pending human requests (never approve), 2) ask Codex to interrupt, 3) wait for turn/completed.
    for (const [key, p] of this.pending) {
      respondCancel(this.conn.rpc, p.id, p.method, 'interrupted by user');
      this.emit({ type: 'approval.resolved', nativeRequestId: key, decision: 'cancelled' });
    }
    this.pending.clear();
    const turnId = this.turnId ?? (await new Promise<string | null>((r) => this.turnIdWaiters.push(r)));
    if (this.finished || !turnId) return;
    this.interruptTimer = setTimeout(
      () =>
        this.end({
          status: 'failed',
          error: L(
            '已请求中断，但 {ms} ms 内未收到 Codex 的结束确认；原生回合可能仍在运行，确认结束前不会向该成员或同一工作目录派发新任务',
            'You asked to interrupt, but Codex did not confirm the end within {ms} ms; the native turn may still be running, and nothing new goes to this member or the same working folder until it has ended',
            { ms: this.interruptTimeoutMs },
          ),
        }),
      this.interruptTimeoutMs,
    );
    try {
      await this.conn.rpc.request('turn/interrupt', { threadId: this.threadId, turnId }, 15_000);
    } catch (e) {
      this.emit(noticeEvent(N('codex.interruptFailed', { error: (e as Error).message })));
    }
    await this.stopTurnTerminals().catch(() => {});
  }

  /**
   * Ends the background commands this turn started: turn/interrupt leaves them running. Ones earlier turns left (a dev
   * server asked for then) are kept. A Codex without these methods refuses them and the commands keep running.
   */
  private async stopTurnTerminals(): Promise<void> {
    if (!this.conn.alive || !this.items.size) return;
    const ids: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 20; page++) {
      const res: any = await this.conn.rpc.request('thread/backgroundTerminals/list', { threadId: this.threadId, cursor, limit: 100 }, 10_000);
      for (const t of Array.isArray(res?.data) ? res.data : []) {
        if (t?.processId != null && this.items.has(String(t.itemId))) ids.push(String(t.processId));
      }
      cursor = typeof res?.nextCursor === 'string' ? res.nextCursor : null;
      if (!cursor) break;
    }
    await Promise.all(
      ids.map((processId) =>
        this.conn.rpc.request('thread/backgroundTerminals/terminate', { threadId: this.threadId, processId }, 10_000).catch(() => {}),
      ),
    );
  }

  /**
   * Adds the user's message to this turn with `turn/steer`. `expectedTurnId` makes Codex refuse it when this turn is
   * no longer the active one, so it is never added to a later turn.
   */
  async steer(input: SteerInput): Promise<SteerAnswer> {
    if (this.command) return { ok: false, error: L('Codex 的命令回合不接受插话', 'A Codex command turn takes no added message') };
    const turnId = this.turnId ?? (await new Promise<string | null>((r) => this.turnIdWaiters.push(r)));
    if (this.finished || !turnId || this.signal.aborted || !this.conn.rpc.running) return { ok: false, error: NO_TURN };
    try {
      await this.conn.rpc.request(
        'turn/steer',
        {
          threadId: this.threadId,
          expectedTurnId: turnId,
          input: [
            { type: 'text', text: input.text, text_elements: [] },
            ...(input.attachments ?? []).filter((a) => a.kind === 'image').map((a) => ({ type: 'localImage', path: a.path })),
          ],
        },
        15_000,
      );
      return { ok: true };
    } catch (e) {
      const error = L('turn/steer 失败：{error}', 'turn/steer failed: {error}', { error: (e as Error).message });
      // An error answer is Codex refusing it; no answer (timed out, the app-server gone) leaves open whether it took it.
      return e instanceof RpcError && e.code !== undefined ? { ok: false, error } : { ok: false, error, unknown: true };
    }
  }

  /** The user's decision for one pending request of this turn, sent on its exact JSON-RPC id. */
  respond(key: string, decision: ApprovalDecision, answers?: ApprovalAnswers): ApprovalAnswer {
    const p = this.pending.get(key);
    if (this.finished || !p) return { ok: false, error: REQUEST_GONE };
    if (this.signal.aborted) return { ok: false, error: REQUEST_INTERRUPTED };
    if (!p.options.includes(decision)) return { ok: false, error: unsupportedDecision(p.method, decision) };
    this.pending.delete(key);
    const nativeDecision = respondDecision(this.conn.rpc, p.id, p, decision, this.language(), answers);
    if (p.persist && this.remembered) {
      if (decision === 'allow_session') this.remembered.session.add(p.persist.key);
      else if (decision === 'allow_always') this.remembered.always?.allow(p.persist.key, p.persist.label);
    }
    return { ok: true, nativeDecision };
  }

  private onServerRequest(id: RpcId, method: string, p: any): boolean {
    if (this.finished || !APPROVAL_METHODS.has(method)) return false;
    if (this.signal.aborted) return false; // interrupting: the connection-level handler cancels it
    const key = String(id);
    const form = requestForm(method, p);
    const persist = persistableApproval(method, p, form);
    if (persist && form && this.remembered) {
      // Already answered "for this session" / "always" by the user: give the same answer again, as the Codex app does.
      const always = persist.always && !!this.remembered.always?.allows(persist.key);
      if (always || this.remembered.session.has(persist.key)) {
        this.conn.rpc.respond(id, { action: 'accept', content: elicitationContent(form, {}), _meta: { persist: always ? 'always' : 'session' } });
        return true;
      }
    }
    const options = approvalOptions(method, form, persist);
    this.pending.set(key, { id, method, form, options, persist });
    const { title, label, reason, detail } = describeRequest(method, p, this.items.get(p.itemId));
    this.emit({
      type: 'approval.requested',
      nativeRequestId: key,
      nativeMethod: method,
      itemId: p.itemId ?? p.callId ?? null,
      title,
      label,
      reason,
      // Questions shown as a form need no list of them above it.
      detail: form && method === 'item/tool/requestUserInput' ? null : detail,
      options,
      ...(form ? { form } : {}),
      ...(persist ? { scope: persist.scope } : {}),
    });
    return true;
  }

  private onNotification(method: string, p: any) {
    if (method === 'thread/tokenUsage/updated') return this.onTokenUsage(p);
    if (this.finished) {
      // After an unconfirmed interrupt only the native end matters (late output is not shown).
      if (method === 'turn/completed' && (!this.turnId || !p.turn?.id || p.turn.id === this.turnId)) this.markNativeEnded();
      return;
    }
    switch (method) {
      case 'turn/started':
        this.setTurnId(String(p.turn?.id ?? ''));
        return;
      case 'turn/completed': {
        const t = p.turn ?? {};
        if (this.turnId && t.id && t.id !== this.turnId) return;
        this.markNativeEnded();
        const status = t.status === 'completed' ? 'completed' : t.status === 'interrupted' ? 'interrupted' : 'failed';
        if (status === 'completed' && this.reviewText && !this.reviewShown && !this.replyTexts.has(this.reviewText.trim())) {
          this.emit({ type: 'text.done', itemId: 'review', text: this.reviewText, phase: 'final_answer' });
        }
        if (status === 'failed') this.quotaReached(t.error);
        const error = status === 'failed' ? (t.error?.message ?? this.lastError ?? `turn ended with status ${t.status}`) : undefined;
        this.end({ status, error });
        return;
      }
      case 'serverRequest/resolved': {
        const key = String(p.requestId);
        if (this.pending.delete(key)) this.emit({ type: 'approval.resolved', nativeRequestId: key });
        return;
      }
      case 'error': {
        const msg = p.error?.message ?? 'unknown error';
        if (p.willRetry) this.emit(noticeEvent(N('codex.retrying', { error: msg })));
        else {
          this.lastError = msg;
          this.quotaReached(p.error);
        }
        return;
      }
      case 'warning':
        if (p.message) this.emit(noticeEvent(N('codex.warning', { message: String(p.message) })));
        return;
      case 'item/autoApprovalReview/completed': {
        // Codex's own reviewer decided (auto-review): shown in the chat, since no approval card comes to the user.
        if (this.turnId && p.turnId && p.turnId !== this.turnId) return;
        if (p.review?.status === 'denied' && p.reviewId) this.onDenied?.(p);
        const key = AUTO_REVIEW_NOTICE[String(p.review?.status ?? '')];
        if (!key) return;
        this.emit(
          noticeEvent(
            N(key, {
              action: autoReviewAction(p.action),
              risk: String(p.review?.riskLevel ?? '-'),
              rationale: clipHead(String(p.review?.rationale ?? '-'), 400),
            }),
          ),
        );
        return;
      }
      case 'thread/settings/updated': {
        const ts = p.threadSettings ?? {};
        if (ts.sandboxPolicy !== undefined || ts.approvalPolicy !== undefined || ts.approvalsReviewer !== undefined) {
          this.permissionReported = true;
          this.settings?.onPermission?.(ts.sandboxPolicy ?? null, ts.approvalPolicy ?? null, 'Codex thread/settings/updated', ts.approvalsReviewer);
        }
        const model = typeof ts.model === 'string' ? ts.model : null;
        const effort = typeof ts.effort === 'string' ? ts.effort : null;
        this.settingsReported = true;
        const req = this.settings?.requested;
        const differs = !!req && ((req.model !== null && req.model !== model) || (req.effort !== null && req.effort !== effort));
        this.settings?.onSettings({
          model,
          effort,
          source: 'Codex thread/settings/updated',
          mismatch:
            differs && this.settings.explicit
              ? L('Codex 报告的生效配置（{model} · {effort}）与所选（{wantModel} · {wantEffort}）不一致', 'The settings Codex reports ({model} · {effort}) differ from the chosen ones ({wantModel} · {wantEffort})', {
                  model: model ?? '?',
                  effort: effort ?? DEFAULT_WORD,
                  wantModel: req!.model ?? DEFAULT_WORD,
                  wantEffort: req!.effort ?? DEFAULT_WORD,
                })
              : null,
        });
        return;
      }
      case 'model/rerouted': {
        // Codex (server side) moved this turn to another model. Never hidden.
        const to = String(p.toModel ?? '?');
        this.settingsReported = true;
        this.settings?.onSettings({
          model: to,
          effort: this.settings.requested?.effort ?? null,
          source: 'Codex model/rerouted',
          mismatch: L(
            'Codex 将本回合从模型 {from} 改路由到 {to}（原因：{reason}）。这是 Codex 服务端的决定，Harness Team 未更改你的配置。',
            'Codex rerouted this turn from the model {from} to {to} (reason: {reason}). This was decided by the Codex server; Harness Team did not change your configuration.',
            { from: String(p.fromModel ?? '?'), to, reason: typeof p.reason === 'string' ? p.reason : String(JSON.stringify(p.reason)) },
          ),
        });
        return;
      }
      case 'item/agentMessage/delta':
        this.emit({ type: 'text.delta', itemId: p.itemId, text: String(p.delta ?? ''), phase: this.phases.get(p.itemId) ?? null });
        return;
      case 'item/commandExecution/outputDelta': {
        const o = this.output.get(p.itemId) ?? { text: '', lastEmit: 0 };
        o.text = (o.text + String(p.delta ?? '')).slice(-DETAIL_MAX);
        this.output.set(p.itemId, o);
        const item = this.items.get(p.itemId);
        if (item && Date.now() - o.lastEmit > 1000) {
          o.lastEmit = Date.now();
          this.emitItem(item, false);
        }
        return;
      }
      case 'turn/plan/updated': {
        const steps = Array.isArray(p.plan) ? p.plan : [];
        const mark: Record<string, string> = { completed: '[x]', inProgress: '[~]', pending: '[ ]' };
        const detail = [p.explanation, ...steps.map((s: any) => `${mark[s.status] ?? '[ ]'} ${s.step}`)].filter(Boolean).join('\n');
        this.emit({
          type: 'activity',
          itemId: `plan:${p.turnId ?? this.turnId}`,
          activity: 'plan',
          ...titled(N('tool.plan', { done: steps.filter((s: any) => s.status === 'completed').length, total: steps.length })),
          detail,
          nativeStatus: null,
          done: false,
        });
        return;
      }
      case 'item/started':
      case 'item/completed': {
        const item = p.item;
        if (!item?.id) return;
        this.items.set(item.id, item);
        if (item.type === 'exitedReviewMode') {
          // The finished review (`/review`). Codex 0.167 also sends it as an agentMessage right after (verified live);
          // kept for the end of the turn in case it does not.
          if (method === 'item/completed' && item.review) this.reviewText = String(item.review);
          return;
        }
        if (item.type === 'agentMessage') {
          this.phases.set(item.id, item.phase ?? null);
          if (method === 'item/completed') {
            // Progress (`commentary`) never stands in for the review result.
            if (item.text && item.phase !== 'commentary') {
              this.replyTexts.add(String(item.text).trim());
              if (this.reviewText !== null) this.reviewShown = true;
            }
            const questions = item.delivery === 'async' ? memberQuestions(item.questions) : undefined;
            this.emit({ type: 'text.done', itemId: item.id, text: String(item.text ?? ''), phase: item.phase ?? null, questions });
          }
          return;
        }
        this.emitItem(item, method === 'item/completed');
        return;
      }
      default:
        return; // token usage, hooks, mcp startup, diffs (covered by fileChange items), etc.
    }
  }

  private emitItem(item: any, done: boolean) {
    const mapped = mapItem(item, this.output.get(item.id)?.text);
    if (!mapped) return;
    this.emit({ type: 'activity', itemId: item.id, done, nativeStatus: item.status ?? null, ...mapped, failed: done ? mapped.failed : undefined });
  }
}

/** Slash commands of a Codex member, each the app-server method the Codex TUI uses for it. */
/** An MCP server of a thread as mcpServerStatus/list reports it. */
type CodexMcpServer = { name: string; authStatus: string | null; runtimeStatus: string | null; tools: number; toolsError: string | null };

const CODEX_COMMANDS: RuntimeCommand[] = [
  { name: 'compact', action: 'native', description: L('压缩本会话的上下文（Codex thread/compact/start）', 'Compact this session’s context (Codex thread/compact/start)') },
  {
    name: 'review',
    action: 'native',
    args: L('[base <分支> | commit <sha> | 审查要求]', '[base <branch> | commit <sha> | instructions]'),
    description: L('审查代码改动（Codex review/start）；不带参数 = 未提交的改动', 'Review code changes (Codex review/start); no argument = uncommitted changes'),
  },
  {
    name: 'approve',
    action: 'native',
    args: L('[序号]', '[number]'),
    description: L('批准审核代理刚拒绝的操作，允许重试一次（Codex /approve）', 'Approve an action auto-review just denied, for one retry (Codex /approve)'),
  },
  { name: 'new', action: 'session', description: L('开始新会话，旧会话留在 Codex 的会话列表里', 'Start a new session; the old one stays in Codex’s session list') },
  { name: 'clear', action: 'session', description: L('同 /new：开始新会话', 'Same as /new: start a new session') },
  {
    name: 'reload',
    action: 'native',
    description: L('重新读取 MCP 服务配置和 Skills，会话保留（Codex config/mcpServer/reload、skills/list）', 'Read the MCP server config and the skills again; the session stays (Codex config/mcpServer/reload, skills/list)'),
  },
  {
    name: 'mcp-login',
    action: 'native',
    args: L('[服务名]', '[server]'),
    description: L('登录需要授权的 MCP 服务，登录后在本会话直接可用（Codex mcpServer/oauth/login）', 'Sign in to an MCP server that needs it; usable in this session right away (Codex mcpServer/oauth/login)'),
  },
  { name: 'model', action: 'settings', description: L('更换模型（成员设置）', 'Change the model (member settings)') },
  { name: 'effort', action: 'settings', description: L('更换 Effort（成员设置）', 'Change the effort (member settings)') },
  { name: 'fast', action: 'settings', description: L('更换速度（成员设置）', 'Change the speed (member settings)') },
  { name: 'autocompact', action: 'settings', description: L('更换自动压缩阈值（成员设置）', 'Change when the context is compacted (member settings)') },
  { name: 'diff', action: 'diff', description: L('显示成员工作目录的 git 改动（含未跟踪文件）', 'Show the git changes in the member’s working folder (untracked files included)') },
];

const MAX_DENIALS = 10;

/**
 * The denial as Codex's own GuardianAssessmentEvent (snake_case fields and enum values), built from the app-server's
 * camelCase `item/autoApprovalReview/completed` notification the way the Codex TUI builds it for /approve.
 */
export function guardianDenialEvent(p: any): Record<string, unknown> {
  const snake = (s: string) => s.replace(/[A-Z]/g, (m) => '_' + m.toLowerCase());
  const keys = (v: unknown): unknown =>
    Array.isArray(v) ? v.map(keys) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [snake(k), keys(x)])) : v;
  const action = (keys(p.action ?? {}) ?? {}) as Record<string, unknown>;
  for (const f of ['type', 'source', 'protocol']) if (typeof action[f] === 'string') action[f] = snake(action[f] as string);
  const review = p.review ?? {};
  return {
    id: p.reviewId,
    ...(p.targetItemId ? { target_item_id: p.targetItemId } : {}),
    turn_id: p.turnId ?? '',
    started_at_ms: p.startedAtMs ?? 0,
    ...(p.completedAtMs != null ? { completed_at_ms: p.completedAtMs } : {}),
    status: 'denied',
    ...(review.riskLevel ? { risk_level: review.riskLevel } : {}),
    ...(review.userAuthorization ? { user_authorization: review.userAuthorization } : {}),
    ...(review.rationale != null ? { rationale: review.rationale } : {}),
    ...(p.decisionSource ? { decision_source: snake(String(p.decisionSource)) } : {}),
    action,
  };
}

/** The app-server request behind a slash command. */
export function codexCommandRequest(threadId: string, command: { name: string; args: string }): { method: string; params: Record<string, unknown> } {
  switch (command.name) {
    case 'compact':
      return { method: 'thread/compact/start', params: { threadId } };
    case 'review':
      return { method: 'review/start', params: { threadId, target: reviewTarget(command.args), delivery: 'inline' } };
    default:
      throw new NoticeError(L('Codex 成员没有命令 /{name}', 'Codex members have no command /{name}', { name: command.name }));
  }
}

/** `/review` arguments: none = uncommitted changes, `base <branch>`, `commit <sha>`, anything else = instructions. */
export function reviewTarget(args: string): Record<string, unknown> {
  const text = args.trim();
  if (!text) return { type: 'uncommittedChanges' };
  const m = /^(base|commit)\s+(\S+)$/i.exec(text);
  if (m && m[1]!.toLowerCase() === 'base') return { type: 'baseBranch', branch: m[2] };
  if (m && /^[0-9a-f]{4,64}$/i.test(m[2]!)) return { type: 'commit', sha: m[2] };
  return { type: 'custom', instructions: text };
}

const RESUME_SOURCE = L('Codex thread/resume 响应', 'Codex thread/resume response');
const DEFAULT_WORD = L('默认', 'default');

function clip(s: string | null | undefined, max = DETAIL_MAX): string | null {
  if (!s) return null;
  return s.length > max ? `…（已截断，仅显示末尾 ${max} 字符）\n${s.slice(-max)}` : s;
}

function head(s: string | null | undefined, max = DETAIL_MAX): string | null {
  if (!s) return null;
  return s.length > max ? `${s.slice(0, max)}\n…（已截断）` : s;
}

type MappedItem = { activity: ActivityKind; title: string; label?: NoticeText; detail: string | null; failed: boolean; files?: FileChange[] };

const AUTO_REVIEW_NOTICE: Record<string, 'codex.autoReview.approved' | 'codex.autoReview.denied' | 'codex.autoReview.timedOut' | 'codex.autoReview.aborted'> = {
  approved: 'codex.autoReview.approved',
  denied: 'codex.autoReview.denied',
  timedOut: 'codex.autoReview.timedOut',
  aborted: 'codex.autoReview.aborted',
};

/** One line naming what Codex's reviewer decided on ([UNSTABLE] GuardianApprovalReviewAction in Codex 0.167). */
function autoReviewAction(a: any): string {
  const s = (() => {
    switch (a?.type) {
      case 'command':
        return String(a.command ?? '');
      case 'execve':
        return [a.program, ...(Array.isArray(a.argv) ? a.argv.slice(1) : [])].join(' ');
      case 'applyPatch':
        return `apply_patch ${(a.files ?? []).join(', ')}`;
      case 'networkAccess':
        return `${a.protocol ?? 'network'} ${a.host ?? a.target ?? ''}${a.port ? `:${a.port}` : ''}`;
      case 'mcpToolCall':
        return `MCP ${a.server ?? ''}/${a.toolName ?? ''}`;
      case 'writeStdin':
        return 'write_stdin';
      case 'requestPermissions':
        return `request_permissions${a.reason ? ` (${a.reason})` : ''}`;
      default:
        return String(a?.type ?? '?');
    }
  })();
  return clipHead(s, 300);
}

function clipHead(s: string, n: number): string {
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

function noticeEvent(n: NoticeText): { type: 'notice'; text: string; notice: NoticeText } {
  return { type: 'notice', text: zhText(n), notice: n };
}

/** title (Chinese, stored as the body) + label (translatable). */
function titled(n: NoticeText): { title: string; label: NoticeText } {
  return { title: zhText(n), label: n };
}

function codexChange(kind: unknown): FileChange['change'] {
  const k = typeof kind === 'string' ? kind : typeof (kind as any)?.type === 'string' ? (kind as any).type : '';
  return k === 'add' || k === 'delete' ? k : 'update';
}

/**
 * Codex reports an added or deleted file with its whole content as `diff` (only updates carry a unified diff); as
 * +/- lines it reads like the other diffs and its lines are counted.
 */
function codexDiff(change: FileChange['change'], diff: unknown): string {
  if (typeof diff !== 'string' || !diff) return '';
  if (change !== 'add' && change !== 'delete') return diff;
  const mark = change === 'add' ? '+' : '-';
  return diff
    .replace(/\r?\n$/, '')
    .split(/\r?\n/)
    .map((l) => mark + l)
    .join('\n');
}

function mapItem(item: any, liveOutput?: string): MappedItem | null {
  const failedStatus = ['failed', 'declined'].includes(item.status);
  switch (item.type) {
    case 'reasoning':
    case 'userMessage':
    case 'hookPrompt':
    case 'agentMessage':
      return null;
    case 'commandExecution': {
      const out = item.aggregatedOutput ?? liveOutput ?? '';
      const meta = [
        item.cwd ? `cwd: ${item.cwd}` : null,
        item.exitCode !== null && item.exitCode !== undefined ? `exit code: ${item.exitCode}` : null,
        item.durationMs ? `耗时: ${item.durationMs} ms` : null,
      ]
        .filter(Boolean)
        .join(' · ');
      return {
        activity: 'command',
        title: String(item.command ?? '(command)'),
        detail: [meta, clip(out)].filter(Boolean).join('\n\n') || null,
        failed: failedStatus || (typeof item.exitCode === 'number' && item.exitCode !== 0),
      };
    }
    case 'fileChange': {
      const changes: any[] = Array.isArray(item.changes) ? item.changes : [];
      const paths = changes.map((c) => c.path);
      return {
        activity: 'fileChange',
        ...titled(paths.length ? N('tool.files', { n: paths.length, list: paths.join(', ') }) : N('tool.filesPlain')),
        detail: head(changes.map((c) => `--- ${c.path} (${typeof c.kind === 'string' ? c.kind : (c.kind?.type ?? '')})\n${c.diff ?? ''}`).join('\n')),
        failed: failedStatus,
        files: changes
          .filter((c) => typeof c?.path === 'string')
          .map((c) => {
            const change = codexChange(c.kind);
            return { path: c.path, change, diff: codexDiff(change, c.diff) };
          }),
      };
    }
    case 'mcpToolCall':
      return {
        activity: 'mcpToolCall',
        title: `${item.server} · ${item.tool}`,
        detail: item.error?.message ? `错误：${item.error.message}` : head(item.result ? JSON.stringify(item.result.content ?? item.result, null, 1) : null, 3000),
        failed: failedStatus || !!item.error,
      };
    case 'webSearch': {
      const q = item.query || item.action?.query || item.action?.url || '';
      return { activity: 'webSearch', ...titled(N('tool.webSearch', { query: q })), detail: null, failed: false };
    }
    case 'plan':
      return { activity: 'plan', ...titled(N('tool.planPlain')), detail: head(item.text), failed: false };
    case 'dynamicToolCall':
      return { activity: 'other', ...titled(N('tool.other', { name: `${item.namespace ? `${item.namespace}.` : ''}${item.tool}` })), detail: null, failed: failedStatus || item.success === false };
    case 'collabAgentToolCall':
    case 'subAgentActivity':
      return { activity: 'other', ...titled(N('tool.subActivity', { what: `${item.type}${item.tool ? ` · ${typeof item.tool === 'string' ? item.tool : JSON.stringify(item.tool)}` : ''}` })), detail: null, failed: failedStatus };
    case 'imageView':
      return { activity: 'other', ...titled(N('tool.viewImage', { path: String(item.path) })), detail: null, failed: false };
    case 'contextCompaction':
      return { activity: 'notice', ...titled(N('tool.compacted')), detail: null, failed: false };
    case 'enteredReviewMode':
      return { activity: 'notice', ...titled(N('tool.reviewStarted', { what: String(item.review ?? '') })), detail: null, failed: false };
    default:
      return { activity: 'other', title: String(item.type), detail: null, failed: failedStatus };
  }
}

function describeRequest(method: string, p: any, item: any): { title: string; label?: NoticeText; reason: string | null; detail: string | null } {
  const reason = p.reason ? String(p.reason) : null;
  const t = (n: NoticeText) => ({ ...titled(n), reason });
  switch (method) {
    case 'item/commandExecution/requestApproval':
    {
      // `command` is Codex's own quoted rendering (on Windows its backslashes are escaped, e.g. "C:\Users"); it stays
      // as reported. The parsed commands (`commandActions`) are listed under it as they will run, unescaped.
      const actions: string[] = Array.isArray(p.commandActions)
        ? p.commandActions.map((a: any) => (typeof a?.command === 'string' ? a.command : '')).filter(Boolean)
        : [];
      const lines = [...actions.map((c) => `$ ${c}`), p.cwd ? `cwd: ${p.cwd}` : null].filter(Boolean);
      return { ...t(N('approval.command', { command: p.command ?? item?.command ?? '(?)' })), detail: head(lines.join('\n'), 3000) || null };
    }
    case 'item/fileChange/requestApproval': {
      const changes: any[] = Array.isArray(item?.changes) ? item.changes : [];
      return {
        ...t(N('approval.files', { list: changes.length ? N('approval.filesList', { list: changes.map((c) => c.path).join(', ') }) : null })),
        detail: [p.grantRoot ? zhText(N('approval.grantRoot', { path: p.grantRoot })) : null, head(changes.map((c) => c.diff).join('\n'), 3000)].filter(Boolean).join('\n') || null,
      };
    }
    case 'item/permissions/requestApproval':
      return { ...t(N('approval.permissions')), detail: head(JSON.stringify(p.permissions, null, 1), 3000) };
    case 'item/tool/requestUserInput':
      return {
        ...t(N('approval.question')),
        detail: head((p.questions ?? []).map((q: any) => `- ${q.question ?? q.header ?? JSON.stringify(q)}`).join('\n'), 3000),
      };
    case 'mcpServer/elicitation/request':
      return { ...t(N('approval.mcpInput', { server: String(p.serverName) })), detail: [p.message, p.url].filter(Boolean).join('\n') || null };
    case 'execCommandApproval':
      return { ...t(N('approval.command', { command: Array.isArray(p.command) ? p.command.join(' ') : String(p.command) })), detail: p.cwd ? `cwd: ${p.cwd}` : null };
    case 'applyPatchApproval':
      return { ...t(N('approval.patch')), detail: null };
    default:
      return { title: method, reason, detail: null };
  }
}
