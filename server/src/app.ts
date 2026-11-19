import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { closeSync, createReadStream, existsSync, openSync, readFileSync, readSync, statSync } from 'node:fs';
import { errorNotice, L, NoticeError, type NoticeText, zhText } from '../../shared/notices.ts';
import { AGENT_AVATAR_MAX, AGENT_AVATAR_RE, ATTACHMENT_LIMITS, CHAT_API_FORMATS, CHAT_MODEL_FIELD_NAMES, IMAGE_MIME_TYPES } from '../../shared/protocol.ts';
import { basename, extname, isAbsolute, join, normalize, resolve, sep } from 'node:path';
import type { Duplex } from 'node:stream';
import { WebSocketServer, type WebSocket } from 'ws';
import { z } from 'zod';
import type { BrowserSettingsResponse, KimiWebbridgeResponse, KimiWebbridgeState, OlderMessages, PostMessageResponse, ServerEvent } from '../../shared/protocol.ts';
import { AntigravityAdapter, type AntigravityAdapterOptions } from './adapters/antigravity/adapter.ts';
import { DshAdapter, type DshAdapterOptions } from './adapters/dsh/adapter.ts';
import { OpenCodeAdapter, type OpenCodeAdapterOptions } from './adapters/opencode/adapter.ts';
import { CursorAdapter, type CursorAdapterOptions } from './adapters/cursor/adapter.ts';
import { GrokAdapter, type GrokAdapterOptions } from './adapters/grok/adapter.ts';
import { KimiAdapter, type KimiAdapterOptions, kimiWebbridgeState } from './adapters/kimi/adapter.ts';
import { CopilotAdapter, type CopilotAdapterOptions } from './adapters/copilot/adapter.ts';
import { ClaudeAdapter, type ClaudeAdapterOptions } from './adapters/claude/adapter.ts';
import { CodexAdapter, type CodexAdapterOptions } from './adapters/codex/adapter.ts';
import { MockAdapter } from './adapters/mock.ts';
import { AdapterRegistry } from './adapters/registry.ts';
import { Core, CoreError } from './core.ts';
import { prepareDatabase } from './db.ts';
import { acquireDataDirLock, updateLockUrl } from './instance.ts';
import { EventBus } from './events.ts';
import {
  type AccessPolicy,
  checkApi,
  checkHost,
  checkWebSocket,
  loadOrCreateToken,
  policyFor,
  TOKEN_COOKIE,
  WS_PROTOCOL,
  tokenEquals,
} from './security.ts';
import { Store } from './store.ts';
import type { DetectedRuntimes } from './harnesses.ts';
import { claudeProjectsDir, claudeRecentWorkspaces, DirListError, listDirectories, recentWorkspaces } from './workspaces.ts';
import { realPath, relativeInside } from './path-key.ts';
import { TEAM_MCP_PATH, createTeamMcpHandler, runTeamTool, teamToolsFor } from './team/mcp.ts';
import { BROWSER_MCP_PATH, createBrowserMcpHandler } from './team/browser-mcp.ts';
import { commandEnv } from './adapters/chat/coding-tools.ts';
import { isSecretName } from './adapters/chat/project-tools.ts';
import { ChatAdapter, type ChatHost } from './adapters/chat/adapter.ts';
import { parseUiPrefs, UiPrefsFile } from './ui-prefs.ts';
import { BrowserSettingsFile, browserProfiles, browserUnavailable, ExtensionTokens, findBrowser, installedBrowsers, openExtensionStore, type LaunchBrowser } from './adapters/chat/browser.ts';
import { checkConnection, testModel } from './adapters/chat/call.ts';
import { ChatConfigError, ChatProviders } from './adapters/chat/providers.ts';
import { KeyFiles, KeyStoreUnavailableError, type SecretBox } from './adapters/chat/secrets.ts';
import { PlanUsageService } from './plan-usage.ts';
import { ChildProcessFile } from './child-processes.ts';
import { RemoteError, RemoteService } from './remote/service.ts';

export const SERVER_VERSION: string = (JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version: string }).version;

export interface AppOptions {
  /** 0 = pick a free port (tests). */
  port: number;
  dataDir: string;
  /** Directory with the built web UI (production). */
  webDistDir?: string;
  /** Use Vite dev middleware instead of the built UI. */
  dev?: boolean;
  mockChunkDelayMs?: number;
  /** How often a session another program has open is tried again (tests use a short one). */
  busyRetryMs?: number;
  /** Chat members' stream idle limit (tests use a short one). */
  chatIdleMs?: number;
  /** Tests only: chat members' fetch_url may reach loopback addresses. */
  chatFetchAllowPrivate?: boolean;
  /** Tests only: chat members' browser runs without a window. */
  chatBrowserHeadless?: boolean;
  /** Raw Playwright MCP protocol of chat members' browsers (JSONL). */
  browserProtocolLog?: string;
  /** Tests only: how the user's Chrome / Edge is started to install Playwright's extension. */
  launchBrowser?: LaunchBrowser;
  /** Tests only: the user's Chrome / Edge profiles (default: browserProfiles() on this computer). */
  browserProfiles?: typeof browserProfiles;
  /** Tests only: how Kimi Browser Extension is detected (default: kimiWebbridgeState on this computer). */
  kimiWebbridge?: () => Promise<KimiWebbridgeState>;
  /** Register the real Codex runtime (official app-server). Omitted = Codex stays unavailable. */
  codex?: CodexAdapterOptions | null;
  /** Register Claude Code through the user's own `claude` CLI (subscription login). Omitted = unavailable. */
  claude?: ClaudeAdapterOptions | null;
  /** Register Antigravity through Google's official ACP runtime (`agy acp`). Omitted = unavailable. */
  antigravity?: AntigravityAdapterOptions | null;
  /** Register DeepSeek Harness through DeepSeek's official ACP runtime (`dsh --profile acp`). Omitted = unavailable. */
  dsh?: DshAdapterOptions | null;
  /** Register OpenCode through its official ACP runtime (`opencode acp`). Omitted = unavailable. */
  opencode?: OpenCodeAdapterOptions | null;
  /** Register Cursor through its official ACP runtime (`cursor-agent acp`). Omitted = unavailable. */
  cursor?: CursorAdapterOptions | null;
  /** Register Grok Build through its official ACP runtime (`grok agent stdio`). Omitted = unavailable. */
  grok?: GrokAdapterOptions | null;
  /** Register Kimi Code through its official ACP runtime (`kimi acp`). Omitted = unavailable. */
  kimi?: KimiAdapterOptions | null;
  /** Register GitHub Copilot CLI through its official ACP runtime (`copilot --acp --stdio`). Omitted = unavailable. */
  copilot?: CopilotAdapterOptions | null;
  /** Why a real runtime has no adapter at start (shown on its card in the add-member form). */
  missingRuntimes?: { codex?: NoticeText; claude?: NoticeText; antigravity?: NoticeText; dsh?: NoticeText; opencode?: NoticeText; cursor?: NoticeText; grok?: NoticeText; kimi?: NoticeText; copilot?: NoticeText };
  /** Detects the CLIs again (POST /api/runtimes/detect), so installing or logging in needs no restart. */
  detectRuntimes?: () => Promise<DetectedRuntimes>;
  /** Serve the built-in Team MCP to real runtimes (default true). */
  teamMcp?: boolean;
  /** Append a JSONL audit line per Team MCP tool call (no tokens). */
  teamMcpAuditLog?: string;
  /** Database copies kept in <dataDir>/backups (default 10). */
  keepBackups?: number;
  /**
   * Claude Code session-log folder read for "recent workspaces" (default `<CLAUDE_CONFIG_DIR or ~/.claude>/projects`).
   * null = do not read it.
   */
  claudeProjectsDir?: string | null;
  /** The system key store for chat member API keys (desktop app); null = only environment variables. */
  secrets?: SecretBox | null;
  /** Remote access: relay and phone page addresses (null or missing = not available). */
  remote?: { relayUrl: string | null; appUrl: string | null; desktopName?: string; pairingMs?: number } | null;
}

export interface RunningApp {
  url: string;
  launchUrl: string;
  port: number;
  token: string;
  core: Core;
  store: Store;
  /** What happened to the database at start (backup taken before use / migration). */
  startup: { backupFile: string | null; fromVersion: number; migrated: number[] };
  /** `resume`: continue the running turns at the next start (the user chose that when quitting). */
  close(opts?: { resume?: boolean }): Promise<void>;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.woff2': 'font/woff2',
};

const AgentLanguageSchema = z.enum(['zh', 'en']);
const CreateRoom = z.object({
  name: z.string(),
  projectDir: z.string().max(1000).nullable().optional(),
  agentLanguage: AgentLanguageSchema.optional(),
  parallelInFolder: z.boolean().optional(),
});
const RuntimeKindSchema = z.enum(['mock', 'codex', 'claude', 'antigravity', 'dsh', 'opencode', 'cursor', 'grok', 'kimi', 'copilot', 'chat']);
/** Any mode a runtime offers (PERMISSION_MODES); the Core checks it belongs to the member's runtime. */
const PermissionModeSchema = z.enum([
  'manual',
  'acceptEdits',
  'plan',
  'auto',
  'dontAsk',
  'bypassPermissions',
  'read-only',
  'workspace-write',
  'untrusted',
  'auto-review',
  'full-access',
  'default',
  'accept-edits',
  'skip-permissions',
  'build',
  'agent',
  'ask',
  'yolo',
  'autopilot',
]);
const CreateAgent = z.object({
  handle: z.string().max(100).nullable().optional(),
  displayName: z.string().max(200),
  runtimeKind: RuntimeKindSchema,
  workspace: z.string().max(1000).optional(),
  worktree: z.boolean().optional(),
  model: z.string().max(200).nullable().optional(),
  effort: z.string().max(40).nullable().optional(),
  speed: z.string().max(40).nullable().optional(),
  permissionMode: PermissionModeSchema.nullable().optional(),
  acknowledgePermissionRisk: z.string().max(100).optional(),
  collabMode: z.enum(['restricted', 'full']).optional(),
  acknowledgeCollabRisk: z.string().max(100).optional(),
  language: AgentLanguageSchema.nullable().optional(),
  chrome: z.boolean().optional(),
  browser: z.boolean().optional(),
  providerId: z.string().max(100).nullable().optional(),
  chat: z.lazy(() => ChatMemberSchema).optional(),
});
/** Only display name / model / effort / speed / permission mode / avatar / language / Claude in Chrome are editable. Strict: handle, runtime or workspace in the body is refused. */
const UpdateAgent = z
  .object({
    displayName: z.string().max(200).optional(),
    model: z.string().max(200).nullable().optional(),
    effort: z.string().max(40).nullable().optional(),
    speed: z.string().max(40).nullable().optional(),
    permissionMode: PermissionModeSchema.nullable().optional(),
    acknowledgePermissionRisk: z.string().max(100).optional(),
    avatar: z.string().max(AGENT_AVATAR_MAX).regex(AGENT_AVATAR_RE).nullable().optional(),
    collabMode: z.enum(['restricted', 'full']).optional(),
    acknowledgeCollabRisk: z.string().max(100).optional(),
    language: AgentLanguageSchema.nullable().optional(),
    chrome: z.boolean().optional(),
    browser: z.boolean().optional(),
    chat: z.lazy(() => ChatMemberSchema).optional(),
  })
  .strict();
const BrowserSettingsSchema = z.object({
  browser: z.enum(['auto', 'chrome', 'msedge']),
  fileUpload: z.boolean(),
  evaluate: z.boolean(),
  autoModes: z.boolean(),
  blockPrivate: z.boolean(),
  alwaysApps: z.array(z.object({ key: z.string().min(1).max(4000), label: z.string().max(400) })).max(200),
});
const BrowserExtensionInstall = z.object({ browser: z.enum(['chrome', 'msedge']), dir: z.string().min(1).max(200) });
const BrowserExtensionToken = BrowserExtensionInstall.extend({ token: z.string().max(1000).nullable() });

const ChatMemberSchema = z
  .object({
    projectTools: z.boolean(),
    webSearch: z.boolean(),
    webFetch: z.boolean().default(false),
    browser: z.boolean().default(false),
    dailyTokenLimit: z.number().int().min(0).max(1_000_000_000),
    maxToolRounds: z.number().int().min(0).max(200),
  })
  .strict();
const ChatKey = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('none') }).strict(),
  z.object({ kind: z.literal('env'), name: z.string().max(128) }).strict(),
  z.object({ kind: z.literal('app'), value: z.string().max(4096) }).strict(),
]);
const SaveChatProvider = z
  .object({
    label: z.string().max(100).optional(),
    presetId: z.string().max(40).nullable().optional(),
    format: z.enum(CHAT_API_FORMATS as [string, ...string[]]).optional(),
    baseUrl: z.string().max(500).optional(),
    enabled: z.boolean().optional(),
    vertexProject: z.string().max(100).nullable().optional(),
    vertexLocation: z.string().max(60).nullable().optional(),
    key: ChatKey.optional(),
  })
  .strict();
const AddChatModel = z.object({ id: z.string().max(200) }).strict();
const ModelCatalogQuery = z.object({ refresh: z.boolean().optional(), cwd: z.string().max(4096).nullable().optional() }).strict();
const ConfirmBody = z.object({ confirm: z.boolean().optional() }).passthrough();
const SaveChatModel = z
  // partialRecord: an enum-keyed z.record is exhaustive and would add every missing field as undefined.
  .object({ fields: z.partialRecord(z.enum(CHAT_MODEL_FIELD_NAMES), z.unknown()) })
  .strict();
const FIXED_AGENT_FIELDS = ['handle', 'runtimeKind', 'workspace', 'worktree', 'isMock', 'id', 'createdAt', 'providerId'];
const SetAvatarDefault = z.object({ avatar: z.string().max(AGENT_AVATAR_MAX).regex(AGENT_AVATAR_RE).nullable() }).strict();
const AddMember = z.object({ agentId: z.string(), defaultReply: z.boolean().optional(), inRoomFolder: z.boolean().optional(), worktree: z.boolean().optional() });
const UpdateMember = z
  .object({ defaultReply: z.boolean().optional(), workspace: z.string().max(1000).nullable().optional(), worktree: z.boolean().optional() })
  .strict()
  .refine((b) => b.defaultReply !== undefined || b.workspace !== undefined || b.worktree !== undefined, 'nothing to change');
const ReorderMembers = z.object({ agentIds: z.array(z.string()).max(1000) }).strict();
const DecideApproval = z.object({ decision: z.enum(['allow', 'allow_session', 'allow_prefix', 'allow_all_edits', 'allow_always', 'deny']), answers: z.record(z.string(), z.unknown()).optional() });
const ChooseSession = z.object({ choice: z.enum(['restore', 'retry', 'new']) });
const InterruptAgent = z.object({ roomId: z.string().min(1).optional() });
const QuotaHandoff = z.object({ agentId: z.string().max(100) });
const PostMessage = z.object({
  body: z.string(),
  clientMessageId: z.string(),
  attachmentIds: z.array(z.string().max(100)).max(ATTACHMENT_LIMITS.perMessage).optional(),
  steer: z.boolean().optional(),
  quotedFrom: z.array(z.string().max(100)).max(50).optional(),
});
const UpdateRoom = z.object({
  name: z.string().max(200).optional(),
  autoPaused: z.boolean().optional(),
  autoHopLimit: z.number().int().nullable().optional(),
  projectDir: z.string().max(1000).nullable().optional(),
  pinned: z.boolean().optional(),
  archived: z.boolean().optional(),
  agentLanguage: AgentLanguageSchema.optional(),
  parallelInFolder: z.boolean().optional(),
});

const ScheduleRepeatSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('once'), at: z.string().max(40) }),
  z.object({ kind: z.literal('daily'), time: z.string().max(5) }),
  z.object({ kind: z.literal('weekly'), time: z.string().max(5), days: z.array(z.number().int()).max(7) }),
  z.object({ kind: z.literal('interval'), minutes: z.number().int() }),
]);
const CreateSchedule = z.object({
  agentIds: z.array(z.string().max(100)).min(1).max(1000).nullable(),
  prompt: z.string().max(20000),
  repeat: ScheduleRepeatSchema,
  enabled: z.boolean().optional(),
});
const UpdateSchedule = z.object({
  agentIds: z.array(z.string().max(100)).min(1).max(1000).nullable().optional(),
  prompt: z.string().max(20000).optional(),
  repeat: ScheduleRepeatSchema.optional(),
  enabled: z.boolean().optional(),
  revision: z.number().int().optional(),
});
const RunSchedule = z.object({ revision: z.number().int().optional() });

class HttpError extends Error {
  readonly status: number;
  readonly notice: NoticeText | null;
  constructor(status: number, message: string | NoticeText) {
    super(typeof message === 'string' ? message : zhText(message));
    this.status = status;
    this.notice = typeof message === 'string' ? null : message;
  }
}

export async function startApp(opts: AppOptions): Promise<RunningApp> {
  const lock = acquireDataDirLock(opts.dataDir);
  let prepared;
  try {
    prepared = await prepareDatabase(join(opts.dataDir, 'harness-team.sqlite'), {
      backupDir: join(opts.dataDir, 'backups'),
      keepBackups: opts.keepBackups,
    });
  } catch (e) {
    lock.release();
    throw e;
  }
  const db = prepared.db;
  const store = new Store(db);
  const bus = new EventBus();
  const registry = new AdapterRegistry();
  registry.register(new MockAdapter({ chunkDelayMs: opts.mockChunkDelayMs }));
  const browserSettings = new BrowserSettingsFile(opts.dataDir);
  const uiPrefs = new UiPrefsFile(opts.dataDir);
  const extensionTokens = new ExtensionTokens(opts.dataDir, opts.secrets ?? null);
  const codexAlways = { allows: (key: string) => browserSettings.allowsApp(key), allow: (key: string, label: string) => browserSettings.allowApp(key, label) };
  // App-servers a previous run left running (it crashed or was ended) still hold the members' threads open: ended first.
  const children = new ChildProcessFile(opts.dataDir);
  await children.cleanup().catch(() => 0);
  if (opts.codex) registry.register(new CodexAdapter({ clientVersion: SERVER_VERSION, alwaysApps: codexAlways, processes: children, ...opts.codex }));
  if (opts.claude) registry.register(new ClaudeAdapter(opts.claude));
  if (opts.antigravity) registry.register(new AntigravityAdapter(opts.antigravity));
  if (opts.dsh) registry.register(new DshAdapter(opts.dsh));
  if (opts.opencode) registry.register(new OpenCodeAdapter(opts.opencode));
  if (opts.cursor) registry.register(new CursorAdapter(opts.cursor));
  if (opts.grok) registry.register(new GrokAdapter(opts.grok));
  if (opts.kimi) registry.register(new KimiAdapter(opts.kimi));
  if (opts.copilot) registry.register(new CopilotAdapter(opts.copilot));
  const chatProviders = new ChatProviders(db, new KeyFiles(opts.dataDir, opts.secrets ?? null));
  let chatHost: ChatHost | null = null;
  registry.register(
    new ChatAdapter({
      db,
      providers: chatProviders,
      dataDir: opts.dataDir,
      host: () => chatHost,
      idleMs: opts.chatIdleMs,
      fetchAllowPrivate: opts.chatFetchAllowPrivate,
      browserSettings,
      browserHeadless: opts.chatBrowserHeadless,
      browserProtocolLog: opts.browserProtocolLog,
      extensionTokens,
    }),
  );
  const browserSettingsResponse = (): BrowserSettingsResponse => {
    const settings = browserSettings.get();
    const have = installedBrowsers();
    return {
      settings,
      installed: { chrome: !!have.chrome, msedge: !!have.msedge },
      using: findBrowser(settings.browser)?.channel ?? null,
      unavailable: browserUnavailable(),
      profiles: (opts.browserProfiles ?? browserProfiles)()
        .filter((p) => !!have[p.browser])
        .map((p) => ({ ...p, token: extensionTokens.has(p.browser, p.dir) })),
      tokenStore: extensionTokens.available,
    };
  };
  for (const kind of ['codex', 'claude', 'antigravity', 'dsh', 'opencode', 'cursor', 'grok', 'kimi', 'copilot'] as const) {
    const why = opts.missingRuntimes?.[kind];
    if (why && !registry.get(kind)) registry.setMissing(kind, why);
  }
  const planUsage = new PlanUsageService(registry, bus);
  let core: Core;
  try {
    core = new Core(store, bus, registry, {
      protectedDirs: [opts.dataDir],
      attachmentsDir: join(opts.dataDir, 'attachments'),
      browserDir: join(opts.dataDir, 'browser'),
      chatModels: chatProviders,
      planUsage: (k) => planUsage.get(k),
      ...(opts.busyRetryMs ? { busyRetryMs: opts.busyRetryMs } : {}),
    });
    const c = core;
    chatHost = {
      agent: (id) => store.getAgent(id),
      projectDir: (roomId) => store.getRoom(roomId)?.projectDir ?? null,
      tokensToday: (agentId) => store.agentTokensOnDay(agentId),
      teamTools: (id) => teamToolsFor(c, id),
      runTeamTool: (id, name, args) => runTeamTool(c, id, name, args),
    };
    core.recover();
  } catch (e) {
    for (const a of registry.all()) await a.dispose?.().catch(() => {});
    db.close();
    lock.release();
    throw e;
  }

  /** Applies a new detection: adapters are created, updated or marked unusable; running sessions are left alone. */
  function applyRuntimes(found: DetectedRuntimes) {
    const codex = registry.get('codex');
    if (found.codex.options) {
      if (codex instanceof CodexAdapter) codex.update(found.codex.options);
      else registry.register(new CodexAdapter({ clientVersion: SERVER_VERSION, alwaysApps: codexAlways, processes: children, ...found.codex.options }));
      registry.setMissing('codex', null);
    } else if (codex instanceof CodexAdapter) codex.update({ problem: found.codex.missing });
    else registry.setMissing('codex', found.codex.missing);
    const claude = registry.get('claude');
    if (found.claude.options) {
      if (claude instanceof ClaudeAdapter) claude.update(found.claude.options);
      else registry.register(new ClaudeAdapter(found.claude.options));
      registry.setMissing('claude', null);
    } else if (claude instanceof ClaudeAdapter) claude.update({ problem: found.claude.missing });
    else registry.setMissing('claude', found.claude.missing);
    const ag = registry.get('antigravity');
    if (found.antigravity.options) {
      if (ag instanceof AntigravityAdapter) ag.update(found.antigravity.options);
      else registry.register(new AntigravityAdapter(found.antigravity.options));
      registry.setMissing('antigravity', null);
    } else if (ag instanceof AntigravityAdapter) ag.update({ problem: found.antigravity.missing });
    else registry.setMissing('antigravity', found.antigravity.missing);
    const dsh = registry.get('dsh');
    if (found.dsh.options) {
      if (dsh instanceof DshAdapter) dsh.update(found.dsh.options);
      else registry.register(new DshAdapter(found.dsh.options));
      registry.setMissing('dsh', null);
    } else if (dsh instanceof DshAdapter) dsh.update({ problem: found.dsh.missing });
    else registry.setMissing('dsh', found.dsh.missing);
    const oc = registry.get('opencode');
    if (found.opencode.options) {
      if (oc instanceof OpenCodeAdapter) oc.update(found.opencode.options);
      else registry.register(new OpenCodeAdapter(found.opencode.options));
      registry.setMissing('opencode', null);
    } else if (oc instanceof OpenCodeAdapter) oc.update({ problem: found.opencode.missing });
    else registry.setMissing('opencode', found.opencode.missing);
    const cur = registry.get('cursor');
    if (found.cursor.options) {
      if (cur instanceof CursorAdapter) cur.update(found.cursor.options);
      else registry.register(new CursorAdapter(found.cursor.options));
      registry.setMissing('cursor', null);
    } else if (cur instanceof CursorAdapter) cur.update({ problem: found.cursor.missing });
    else registry.setMissing('cursor', found.cursor.missing);
    const gk = registry.get('grok');
    if (found.grok.options) {
      if (gk instanceof GrokAdapter) gk.update(found.grok.options);
      else registry.register(new GrokAdapter(found.grok.options));
      registry.setMissing('grok', null);
    } else if (gk instanceof GrokAdapter) gk.update({ problem: found.grok.missing });
    else registry.setMissing('grok', found.grok.missing);
    const km = registry.get('kimi');
    if (found.kimi.options) {
      if (km instanceof KimiAdapter) km.update(found.kimi.options);
      else registry.register(new KimiAdapter(found.kimi.options));
      registry.setMissing('kimi', null);
    } else if (km instanceof KimiAdapter) km.update({ problem: found.kimi.missing });
    else registry.setMissing('kimi', found.kimi.missing);
    const cp = registry.get('copilot');
    if (found.copilot.options) {
      if (cp instanceof CopilotAdapter) cp.update(found.copilot.options);
      else registry.register(new CopilotAdapter(found.copilot.options));
      registry.setMissing('copilot', null);
    } else if (cp instanceof CopilotAdapter) cp.update({ problem: found.copilot.missing });
    else registry.setMissing('copilot', found.copilot.missing);
    core.runtimesChanged();
    bus.publish({ type: 'runtimes.updated', runtimes: registry.describeAll() });
  }
  let detecting: Promise<void> | null = null;
  const redetect = (): Promise<void> => {
    if (!opts.detectRuntimes) return Promise.resolve();
    detecting ??= opts.detectRuntimes().then(applyRuntimes).finally(() => {
      detecting = null;
    });
    return detecting;
  };

  const token = loadOrCreateToken(opts.dataDir);
  let policy: AccessPolicy = policyFor(opts.port, token);
  let localUrl = '';
  const remote = new RemoteService({
    dataDir: opts.dataDir,
    relayUrl: opts.remote?.relayUrl ?? null,
    appUrl: opts.remote?.appUrl ?? null,
    desktopName: opts.remote?.desktopName,
    pairingMs: opts.remote?.pairingMs,
    bus,
    local: () => ({ url: localUrl, token }),
    serverVersion: SERVER_VERSION,
  });

  const server: Server = createServer();
  const teamMcp = createTeamMcpHandler({
    core,
    serverVersion: SERVER_VERSION,
    allowedHosts: () => policy.allowedHosts,
    auditLog: opts.teamMcpAuditLog,
  });
  // Harness Team's browser for runtime members (Agent.browser), served next to Team MCP.
  const browserMcp = createBrowserMcpHandler({
    core,
    dataDir: opts.dataDir,
    settings: browserSettings,
    serverVersion: SERVER_VERSION,
    allowedHosts: () => policy.allowedHosts,
    env: () => commandEnv(process.env, chatProviders.keyEnvNames()),
    allowPrivate: opts.chatFetchAllowPrivate,
    headless: opts.chatBrowserHeadless,
    protocolLog: opts.browserProtocolLog,
    auditLog: opts.teamMcpAuditLog,
    extensionTokens,
  });
  const wss = new WebSocketServer({
    noServer: true,
    maxPayload: 64 * 1024,
    // Answer with the page's own subprotocol, never the one that carries the token.
    handleProtocols: (offered) => (offered.has(WS_PROTOCOL) ? WS_PROTOCOL : false),
  });

  let vite: { middlewares: (req: IncomingMessage, res: ServerResponse, next: () => void) => void; close(): Promise<void> } | null =
    null;
  if (opts.dev) {
    const { createServer: createVite } = await import('vite');
    vite = await createVite({
      configFile: resolve(import.meta.dirname, '../../vite.config.ts'),
      server: { middlewareMode: true, hmr: { server } },
      appType: 'spa',
    });
  }

  server.on('request', (req, res) => {
    handleRequest(req, res).catch((err) => {
      if (err instanceof ChatConfigError) err = new HttpError(err.status, err.notice);
      if (err instanceof KeyStoreUnavailableError) err = new HttpError(503, err.notice);
      let status = err instanceof HttpError || err instanceof CoreError ? err.status : 500;
      let message = status === 500 ? 'internal error' : (err as Error).message;
      if (err instanceof z.ZodError) {
        status = 400;
        message = 'invalid request: ' + err.issues.map((i) => `${i.path.join('.') || '(body)'} ${i.message}`).join('; ');
      }
      if (status === 500) console.error(err);
      // `notice`: the same message in both languages, so the UI can show it in the user's language.
      const notice = status !== 500 && (err instanceof HttpError || err instanceof CoreError) ? err.notice : null;
      if (!res.headersSent) sendJson(res, status, notice ? { error: message, notice } : { error: message });
      else res.end();
    });
  });

  async function handleRequest(req: IncomingMessage, res: ServerResponse) {
    setSecurityHeaders(res, !!opts.dev, policy);
    let url: URL;
    try {
      url = new URL(req.url ?? '/', 'http://localhost');
    } catch {
      return sendText(res, 400, 'bad request');
    }

    if (url.pathname.startsWith(TEAM_MCP_PATH)) {
      // Agent-side collaboration endpoint; authenticated only by the per-session token in the path.
      return teamMcp(req, res, url.pathname.slice(TEAM_MCP_PATH.length));
    }
    if (url.pathname.startsWith(BROWSER_MCP_PATH)) {
      // Same token as Team MCP; only answered while the member's browser is on and it runs a turn there.
      return browserMcp.handle(req, res, url.pathname.slice(BROWSER_MCP_PATH.length));
    }

    if (url.pathname.startsWith('/api/')) {
      const check = checkApi(req, policy, {
        binary: UPLOAD_PATH.test(url.pathname),
        viewKey: RAW_ATTACHMENT_PATH.test(url.pathname) ? url.searchParams.get('k') : null,
      });
      if (!check.ok) return sendJson(res, check.status, { error: check.reason });
      return handleApi(req, res, url);
    }

    const host = checkHost(req, policy);
    if (!host.ok) return sendText(res, host.status, host.reason);

    if (url.pathname === '/auth') {
      // Login link printed on the console. The token goes to the page in the fragment (never sent to a server), and the
      // page keeps it in its own storage, which, unlike a cookie, no other port of this host can read. The cookie older
      // versions set is cleared.
      if (!tokenEquals(url.searchParams.get('token') ?? undefined, token)) return sendText(res, 401, 'invalid token');
      res.setHeader('Set-Cookie', `${TOKEN_COOKIE}=; HttpOnly; SameSite=Strict; Path=/; Max-Age=0`);
      res.setHeader('Cache-Control', 'no-store');
      res.statusCode = 302;
      res.setHeader('Location', `/#ht=${token}&hv=${policy.viewKey}`);
      return res.end();
    }

    if (vite) {
      return vite.middlewares(req, res, () => sendText(res, 404, 'not found'));
    }
    return serveStatic(req, res, url.pathname);
  }

  async function handleApi(req: IncomingMessage, res: ServerResponse, url: URL) {
    const method = req.method ?? 'GET';
    const parts = url.pathname.split('/').filter(Boolean).slice(1); // drop "api"
    const [a, b, c, d, e] = parts;

    if (method === 'GET' && a === 'session' && !b) {
      return sendJson(res, 200, { ok: true, serverVersion: SERVER_VERSION });
    }
    if (a === 'plan-usage' && !b && method === 'GET') return sendJson(res, 200, { usage: planUsage.list() });
    if (a === 'plan-usage' && b === 'refresh' && !c && method === 'POST') return sendJson(res, 200, { usage: await planUsage.refresh(true) });
    if (a === 'usage' && !b && method === 'GET') {
      return sendJson(res, 200, core.usageSummary(isoParam(url, 'from'), isoParam(url, 'to')));
    }
    if (a === 'runtimes' && !b && method === 'GET') {
      return sendJson(res, 200, { runtimes: registry.describeAll() });
    }
    if (a === 'runtimes' && b === 'detect' && !c && method === 'POST') {
      await redetect();
      return sendJson(res, 200, { runtimes: registry.describeAll() });
    }
    if (a === 'rooms' && !b) {
      if (method === 'GET') return sendJson(res, 200, { rooms: core.listRooms() });
      if (method === 'POST') {
        const body = CreateRoom.parse(await readJson(req));
        return sendJson(res, 201, { room: core.createRoom(body.name, body.projectDir, body.agentLanguage, body.parallelInFolder === true) });
      }
    }
    if (a === 'rooms' && b && !c && method === 'GET') {
      return sendJson(res, 200, core.roomSnapshot(b, intParam(url, 'limit')));
    }
    if (a === 'rooms' && b && !c && method === 'DELETE') {
      await core.deleteRoom(b);
      return sendJson(res, 200, { ok: true });
    }
    if (a === 'rooms' && b && c === 'settings' && !d && method === 'POST') {
      const body = UpdateRoom.parse(await readJson(req));
      return sendJson(res, 200, { room: core.updateRoom(b, body) });
    }
    if (a === 'rooms' && b && c === 'schedules') {
      if (!d && method === 'POST') return sendJson(res, 201, { schedule: core.createSchedule(b, CreateSchedule.parse(await readJson(req))) });
      if (d && parts.length === 4 && method === 'POST') return sendJson(res, 200, { schedule: core.updateSchedule(b, d, UpdateSchedule.parse(await readJson(req))) });
      if (d && parts.length === 4 && method === 'DELETE') {
        core.deleteSchedule(b, d);
        return sendJson(res, 200, { ok: true });
      }
      if (d && e === 'run' && parts.length === 5 && method === 'POST') return sendJson(res, 200, { schedule: core.runScheduleNow(b, d, RunSchedule.parse(await readJson(req)).revision) });
    }
    if (a === 'rooms' && b && c === 'members' && !d && method === 'POST') {
      const body = AddMember.parse(await readJson(req));
      core.addMember(b, body.agentId, body.defaultReply === true, body.inRoomFolder === true, body.worktree === true);
      return sendJson(res, 200, { ok: true });
    }
    if (a === 'rooms' && b && c === 'members' && d === 'order' && parts.length === 4 && method === 'PUT') {
      core.reorderMembers(b, ReorderMembers.parse(await readJson(req)).agentIds);
      return sendJson(res, 200, { ok: true });
    }
    if (a === 'rooms' && b && c === 'members' && d && parts.length === 4 && method === 'PATCH') {
      const body = UpdateMember.parse(await readJson(req));
      let room = body.workspace !== undefined ? await core.setMemberWorkspace(b, d, body.workspace) : undefined;
      // After a folder in the same request: the worktree is made from the new folder.
      if (body.worktree !== undefined) room = await core.setMemberWorktree(b, d, body.worktree);
      if (body.defaultReply !== undefined) room = core.setDefaultReply(b, d, body.defaultReply);
      return sendJson(res, 200, { room: room! });
    }
    if (a === 'rooms' && b && c === 'members' && d && parts.length === 4 && method === 'DELETE') {
      await core.removeMember(b, d);
      return sendJson(res, 200, { ok: true });
    }
    if (a === 'rooms' && b && c === 'messages' && !d) {
      if (method === 'GET') {
        const after = intParam(url, 'afterSeq');
        const before = intParam(url, 'beforeSeq');
        const limit = intParam(url, 'limit');
        if (before !== undefined) return sendJson(res, 200, core.messagesBefore(b, before, limit) satisfies OlderMessages);
        const messages = after === undefined ? core.roomSnapshot(b, limit).messages : core.messagesAfter(b, after, limit);
        return sendJson(res, 200, { messages });
      }
      if (method === 'POST') {
        const body = PostMessage.parse(await readJson(req));
        await core.prepareMessage(b, body.body);
        const sent = core.sendUserMessage(b, body.body, body.clientMessageId, body.attachmentIds ?? [], body.steer ?? false, undefined, body.quotedFrom ?? []);
        return sendJson(res, 201, { message: sent.message, ...(body.steer ? { queued: sent.queued } : {}) } satisfies PostMessageResponse);
      }
    }
    if (a === 'rooms' && b && c === 'attachments' && !d && method === 'POST') {
      // Raw file bytes; the original name (URL-encoded) in X-Filename. Size is enforced while reading.
      const ct = (req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
      if (ct !== 'application/octet-stream') throw new HttpError(415, 'content-type must be application/octet-stream');
      let name = '';
      try {
        name = decodeURIComponent(String(req.headers['x-filename'] ?? ''));
      } catch {
        name = '';
      }
      // The larger of the two limits here; Core applies the per-kind limit once it knows what the bytes are.
      const bytes = await readRaw(req, Math.max(ATTACHMENT_LIMITS.imageBytes, ATTACHMENT_LIMITS.fileBytes));
      return sendJson(res, 201, { attachment: core.uploadAttachment(b, name, bytes) });
    }
    if (a === 'attachments' && b && !c && method === 'DELETE') {
      core.deleteAttachment(b);
      return sendJson(res, 200, { ok: true });
    }
    if (a === 'attachments' && b && c === 'raw' && !d && method === 'GET') {
      const { path, info } = core.attachmentFile(b);
      if (!existsSync(path)) throw new HttpError(404, 'attachment file missing');
      res.statusCode = 200;
      // Only the detected image types are ever served inline; anything else downloads.
      const image = info.kind === 'image' && IMAGE_TYPES.has(info.mime);
      res.setHeader('Content-Type', image ? info.mime : 'application/octet-stream');
      res.setHeader('Content-Length', String(statSync(path).size));
      res.setHeader('Content-Disposition', `${image ? 'inline' : 'attachment'}; filename*=UTF-8''${encodeURIComponent(info.name)}`);
      res.setHeader('Cache-Control', 'private, max-age=31536000, immutable');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      createReadStream(path).pipe(res);
      return;
    }
    if (a === 'files' && !b && method === 'GET') {
      // A file a message links to, for a UI that cannot open it on this computer itself (a phone, another computer, a
      // browser). Only inside a chat's or a member's folder (its own, or the one it works in in a chat); images and PDFs as
      // they are, text as plain text.
      const rooms = core.listRooms();
      const f = workspaceFile(url.searchParams.get('path'), [
        ...rooms.flatMap((r) => [r.projectDir, ...Object.values(r.memberWorkspaces ?? {})]),
        ...core.listAgents().map((m) => m.workspace),
      ]);
      res.statusCode = 200;
      res.setHeader('Content-Type', f.type);
      res.setHeader('Content-Length', String(f.size));
      res.setHeader('Content-Disposition', `inline; filename*=UTF-8''${encodeURIComponent(basename(f.path))}`);
      res.setHeader('Cache-Control', 'no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Content-Security-Policy', "default-src 'none'; sandbox");
      createReadStream(f.path).pipe(res);
      return;
    }
    if (a === 'attention' && !b && method === 'GET') return sendJson(res, 200, { ...core.attention(), remoteOnline: remote.onlineCount(), pairingRequest: remote.state().pairing?.request != null });
    if (a === 'remote') {
      try {
        if (!b && method === 'GET') return sendJson(res, 200, remote.state());
        if (b === 'pairing' && !c && method === 'GET') return sendJson(res, 200, { pairing: remote.currentPairing() });
        if (b === 'pairing' && !c && method === 'POST') return sendJson(res, 200, await remote.startPairing());
        if (b === 'pairing' && !c && method === 'DELETE') return sendJson(res, 200, remote.cancelPairing());
        if (b === 'pairing' && c === 'decision' && !d && method === 'POST') {
          const body = RemoteDecision.parse(await readJson(req));
          return sendJson(res, 200, await remote.decide(body.allow, body.request));
        }
        if (b === 'devices' && c && !d && method === 'PATCH') return sendJson(res, 200, remote.renameDevice(c, RenameDevice.parse(await readJson(req)).name));
        if (b === 'devices' && c && !d && method === 'DELETE') return sendJson(res, 200, await remote.removeDevice(c));
        if (b === 'computers' && !c && method === 'POST') return sendJson(res, 200, remote.joinComputer(JoinComputer.parse(await readJson(req)).code));
        if (b === 'computers' && c === 'join' && !d && method === 'DELETE') return sendJson(res, 200, remote.cancelJoin());
        if (b === 'computers' && c === 'watch' && !d && method === 'POST') return sendJson(res, 200, remote.watchComputers());
        if (b === 'computers' && c && d === 'open' && method === 'POST') return sendJson(res, 200, { url: remote.computerUrl(c) });
        if (b === 'computers' && c && !d && method === 'DELETE') return sendJson(res, 200, remote.forgetComputer(c));
      } catch (err) {
        if (err instanceof RemoteError) throw new HttpError(err.status, L(err.zh, err.message));
        throw err;
      }
    }
    if (a === 'agents' && !b) {
      if (method === 'GET') return sendJson(res, 200, { agents: core.listAgents() });
      if (method === 'POST') {
        const body = CreateAgent.parse(await readJson(req));
        return sendJson(res, 201, { agent: await core.createAgent(body) });
      }
    }
    if (a === 'agents' && b === 'handle-suggestion' && !c && method === 'GET') {
      const kind = RuntimeKindSchema.parse(url.searchParams.get('runtimeKind') ?? 'mock');
      return sendJson(res, 200, { handle: core.suggestHandle(url.searchParams.get('displayName') ?? '', kind) });
    }
    if (a === 'agents' && b && b !== 'handle-suggestion' && !c && method === 'GET') {
      return sendJson(res, 200, core.agentDetail(b));
    }
    if (a === 'agents' && b && b !== 'handle-suggestion' && !c && method === 'DELETE') {
      await core.deleteAgent(b);
      return sendJson(res, 200, { ok: true });
    }
    if (a === 'agents' && b && c === 'commands' && !d && method === 'GET') {
      return sendJson(res, 200, await core.agentCommands(b, url.searchParams.get('refresh') === '1'));
    }
    if (a === 'agents' && b && !c && method === 'PATCH') {
      const raw = await readJson(req);
      const fixed = raw && typeof raw === 'object' ? FIXED_AGENT_FIELDS.filter((k) => k in (raw as object)) : [];
      if (fixed.length) {
        throw new HttpError(
          400,
          L(
            '创建后不可修改：{fields}（@ 名称、Runtime、工作目录和模型来源关系到原生会话、计费、Worktree 分支和 @提及）',
            'Cannot be changed after creation: {fields} (the handle, runtime, working folder and model source decide the native session, billing, worktree branch and @mentions)',
            { fields: [...fixed] },
          ),
        );
      }
      return sendJson(res, 200, await core.updateAgent(b, UpdateAgent.parse(raw)));
    }
    if (a === 'kimi-webbridge' && !b && method === 'GET') {
      const state = await (opts.kimiWebbridge ?? kimiWebbridgeState)();
      return sendJson(res, 200, { state } satisfies KimiWebbridgeResponse);
    }
    if (a === 'browser-extension' && b === 'install' && method === 'POST') {
      const { browser, dir } = BrowserExtensionInstall.parse(await readJson(req));
      try {
        openExtensionStore(browser, dir, opts.launchBrowser, () => (opts.browserProfiles ?? browserProfiles)());
      } catch (e) {
        throw new HttpError(400, e instanceof Error ? e.message : String(e));
      }
      return sendJson(res, 200, { ok: true });
    }
    if (a === 'browser-extension' && b === 'token' && method === 'PUT') {
      const { browser, dir, token } = BrowserExtensionToken.parse(await readJson(req));
      if (!(opts.browserProfiles ?? browserProfiles)().some((p) => p.browser === browser && p.dir === dir)) throw new HttpError(400, L('没有这个浏览器个人资料', 'No such browser profile'));
      if (token === null || !token.trim()) extensionTokens.remove(browser, dir);
      else {
        if (!extensionTokens.available) throw new HttpError(400, L('系统密钥库不可用，无法保存', 'The system key store is not available'));
        try {
          await extensionTokens.save(browser, dir, token);
        } catch (e) {
          const bad = e instanceof Error && e.message === 'not a Playwright extension token';
          throw new HttpError(400, bad ? L('不是 Playwright 扩展的 token', 'Not a Playwright extension token') : e instanceof Error ? e.message : String(e));
        }
      }
      return sendJson(res, 200, browserSettingsResponse());
    }
    if (a === 'ui-prefs' && !b) {
      if (method === 'GET') return sendJson(res, 200, { prefs: uiPrefs.get() });
      if (method === 'PUT') {
        const next = parseUiPrefs(await readJson(req));
        if (!next) throw new HttpError(400, 'invalid preferences');
        uiPrefs.set(next);
        bus.publish({ type: 'ui-prefs.updated', prefs: next });
        return sendJson(res, 200, { prefs: next });
      }
    }
    if (a === 'browser-settings' && !b) {
      if (method === 'GET') return sendJson(res, 200, browserSettingsResponse());
      if (method === 'PUT') {
        browserSettings.set(BrowserSettingsSchema.parse(await readJson(req)));
        return sendJson(res, 200, browserSettingsResponse());
      }
    }
    if (a === 'chat-providers') {
      const dec = (v: string | undefined) => {
        try {
          return v === undefined ? undefined : decodeURIComponent(v);
        } catch {
          throw new HttpError(400, 'bad path');
        }
      };
      const [id, sub, modelId] = [dec(b), c, dec(d)];
      if (!id && method === 'GET') return sendJson(res, 200, chatProviders.response());
      if (!id && method === 'POST') {
        const p = await chatProviders.create(SaveChatProvider.parse(await readJson(req)) as Parameters<ChatProviders['create']>[0]);
        return sendJson(res, 201, { provider: p });
      }
      if (id && !sub && parts.length === 2 && method === 'PATCH') {
        const p = await chatProviders.update(id, SaveChatProvider.parse(await readJson(req)) as Parameters<ChatProviders['update']>[1]);
        return sendJson(res, 200, { provider: p });
      }
      if (id && !sub && parts.length === 2 && method === 'DELETE') {
        const hadAvatar = !!core.avatarDefaults()[`chat:${id}`];
        chatProviders.delete(id, store.providerInUse(id));
        if (hadAvatar) bus.publish({ type: 'avatar-defaults.updated', defaults: core.avatarDefaults() });
        return sendJson(res, 200, { ok: true });
      }
      if (id && sub === 'models' && !modelId && parts.length === 3 && method === 'POST') {
        return sendJson(res, 201, { provider: chatProviders.addModel(id, AddChatModel.parse(await readJson(req)).id) });
      }
      if (id && sub === 'models' && modelId && parts.length === 4 && method === 'PATCH') {
        const body = SaveChatModel.parse(await readJson(req)) as Parameters<ChatProviders['updateModel']>[2];
        return sendJson(res, 200, { provider: chatProviders.updateModel(id, modelId, body) });
      }
      if (id && sub === 'models' && modelId && parts.length === 4 && method === 'DELETE') {
        return sendJson(res, 200, { provider: chatProviders.removeModel(id, modelId, store.providerInUse(id, modelId)) });
      }
      if (id && sub === 'check' && parts.length === 3 && method === 'POST') {
        const p = chatProviders.get(id);
        if (!p) throw new HttpError(404, 'provider not found');
        return sendJson(res, 200, await checkConnection(p, await chatProviders.key(id)));
      }
      if (id && sub === 'models' && modelId && e === 'test' && parts.length === 5 && method === 'POST') {
        // A billed request: only with an explicit confirmation from the user.
        const body = ConfirmBody.parse(await readJson(req));
        if (body.confirm !== true) throw new HttpError(400, 'confirm required');
        const p = chatProviders.get(id);
        const m = p?.models.find((x) => x.id === modelId);
        if (!p || !m) throw new HttpError(404, 'model not found');
        // Optionally at one of the model's speeds: the answer says which tier the API used.
        const speed = typeof body.speed === 'string' ? body.speed : null;
        if (speed !== null && !m.speeds.includes(speed)) throw new HttpError(400, 'unknown speed');
        return sendJson(res, 200, await testModel(p, m, await chatProviders.key(id), speed));
      }
    }
    if (a === 'avatar-defaults' && !b && method === 'GET') return sendJson(res, 200, { defaults: core.avatarDefaults() });
    if (a === 'avatar-defaults' && b && !c && method === 'PUT') {
      let key: string;
      try {
        key = decodeURIComponent(b);
      } catch {
        throw new HttpError(400, 'bad path');
      }
      // A model provider's default avatar: only for a saved provider.
      if (key.startsWith('chat:') && !chatProviders.get(key.slice(5))) throw new HttpError(404, 'provider not found');
      return sendJson(res, 200, { defaults: core.setAvatarDefault(key, SetAvatarDefault.parse(await readJson(req)).avatar) });
    }
    // POST, not GET: it starts the harness CLI in `cwd`, and a GET could be sent by an image in a chat message.
    if (a === 'runtimes' && b && c === 'models' && !d && method === 'POST') {
      const kind = RuntimeKindSchema.parse(b);
      const { refresh, cwd } = ModelCatalogQuery.parse(await readJson(req));
      return sendJson(res, 200, { catalog: await core.modelCatalog(kind, { refresh: refresh === true, cwd: cwd || null }) });
    }
    if (a === 'workspaces' && b === 'recent' && !c && method === 'GET') {
      // Project directories the user already worked in with Codex / Claude Code (and existing members), for the
      // member form. Paths only; see workspaces.ts for exactly what is read. `?history=0` (the "include Codex / Claude
      // Code history" switch turned off) skips reading their history: only folders of existing members.
      const history = url.searchParams.get('history') !== '0';
      const codex = history ? registry.get('codex') : undefined;
      const claudeDir = opts.claudeProjectsDir === undefined ? claudeProjectsDir() : opts.claudeProjectsDir;
      return sendJson(
        res,
        200,
        await recentWorkspaces({
          codex: codex?.describe().available && codex.recentWorkspaces ? () => codex.recentWorkspaces!() : undefined,
          claude: history && claudeDir ? async () => claudeRecentWorkspaces(claudeDir) : undefined,
          harness: () =>
            core
              .listAgents()
              .filter((ag) => ag.workspace)
              .map((ag) => ({ path: ag.workspace!, at: Date.parse(ag.createdAt) || null })),
        }),
      );
    }
    if (a === 'fs' && b === 'dirs' && !c && method === 'GET') {
      // In-app folder browser (the desktop shell also offers the native Windows dialog). Directory names only.
      try {
        return sendJson(res, 200, listDirectories(url.searchParams.get('path') || null));
      } catch (e) {
        if (e instanceof DirListError) throw new HttpError(e.status, errorNotice(e));
        throw e;
      }
    }
    if (a === 'messages' && b && c === 'withdraw' && !d && method === 'POST') {
      // The local user takes back a queued message of theirs (cookie-authenticated user API only).
      return sendJson(res, 200, core.withdrawMessage(b));
    }
    if (a === 'messages' && b && c === 'steer' && !d && method === 'POST') {
      // The local user adds a queued message of theirs to the running turn (cookie-authenticated user API only).
      return sendJson(res, 200, core.steerQueuedMessage(b));
    }
    if (a === 'approvals' && b && !c && method === 'POST') {
      // The local user's decision on a native approval request (cookie-authenticated user API only).
      const body = DecideApproval.parse(await readJson(req));
      return sendJson(res, 200, { message: core.decideApproval(b, body.decision, body.answers) });
    }
    if (a === 'quota' && b && c === 'resend' && !d && method === 'POST') {
      // "Send again after the reset" on a plan-limit notice: a one-time scheduled task for the member.
      await readJson(req);
      return sendJson(res, 200, { message: core.quotaResend(b) });
    }
    if (a === 'quota' && b && c === 'handoff' && !d && method === 'POST') {
      const body = QuotaHandoff.parse(await readJson(req));
      return sendJson(res, 200, { message: core.quotaHandoff(b, body.agentId) });
    }
    if (a === 'resume' && b && !c && method === 'POST') {
      // "Continue" on a turn cut off when the app quit or stopped.
      await readJson(req);
      return sendJson(res, 200, { message: core.resumeTurn(b) });
    }
    if (a === 'session-choices' && b && !c && method === 'POST') {
      // The user's answer to "a member's session could not be resumed" (restore / retry / new session).
      const body = ChooseSession.parse(await readJson(req));
      return sendJson(res, 200, { message: await core.chooseSession(b, body.choice) });
    }
    if (a === 'rooms' && b && c === 'interrupt' && !d && method === 'POST') {
      await readJson(req);
      return sendJson(res, 202, core.interruptRoom(b));
    }
    if (a === 'agents' && b && c === 'interrupt' && !d && method === 'POST') {
      const body = InterruptAgent.parse(await readJson(req));
      return sendJson(res, 202, core.interruptAgent(b, body.roomId ?? null));
    }
    return sendJson(res, 404, { error: 'not found' });
  }

  function serveStatic(req: IncomingMessage, res: ServerResponse, pathname: string) {
    const root = opts.webDistDir;
    if (!root || !existsSync(join(root, 'index.html'))) {
      return sendText(res, 503, 'Web UI is not built. Run "npm start" (builds the UI) or "npm run dev".');
    }
    if (req.method !== 'GET' && req.method !== 'HEAD') return sendText(res, 405, 'method not allowed');
    let rel: string;
    try {
      rel = normalize(decodeURIComponent(pathname)).replace(/^([/\\])+/, '');
    } catch {
      return sendText(res, 400, 'bad path');
    }
    let file = resolve(root, rel);
    if (file !== resolve(root) && !file.startsWith(resolve(root) + sep)) return sendText(res, 403, 'forbidden');
    if (!existsSync(file) || !statSync(file).isFile()) file = join(root, 'index.html'); // SPA fallback
    const type = MIME[extname(file).toLowerCase()] ?? 'application/octet-stream';
    res.statusCode = 200;
    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', file.endsWith('index.html') ? 'no-cache' : 'public, max-age=31536000, immutable');
    if (req.method === 'HEAD') return res.end();
    createReadStream(file).pipe(res);
  }

  // ---- WebSocket: server -> client event stream ----
  const refuse = (socket: Duplex, status: number, reason: string) => {
    socket.end(`HTTP/1.1 ${status} ${reason}\r\nConnection: close\r\nContent-Length: 0\r\n\r\n`);
    socket.destroy();
  };
  // Upgrades left to Vite's HMR in dev; closed with the server so they cannot hold it open.
  const devUpgrades = new Set<Duplex>();
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    // Runs before any check, for anyone who can reach the port: nothing here may throw.
    try {
      let pathname: string;
      try {
        pathname = new URL(req.url ?? '/', 'http://localhost').pathname;
      } catch {
        return refuse(socket, 400, 'Bad Request');
      }
      if (pathname !== '/ws') {
        if (!vite) return refuse(socket, 404, 'Not Found');
        devUpgrades.add(socket);
        socket.once('close', () => devUpgrades.delete(socket));
        return;
      }
      const check = checkWebSocket(req, policy);
      if (!check.ok) return refuse(socket, check.status, check.reason);
      wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws));
    } catch {
      socket.destroy();
    }
  });

  function onConnection(ws: WebSocket) {
    const send = (ev: ServerEvent) => {
      if (ws.readyState === ws.OPEN) ws.send(JSON.stringify(ev));
    };
    send({ type: 'hello', serverVersion: SERVER_VERSION, eventSeq: bus.currentSeq });
    const unsubscribe = bus.subscribe(send);
    // Client -> server traffic is not used yet; commands go through the HTTP API.
    ws.on('message', () => {});
    ws.on('close', unsubscribe);
    ws.on('error', unsubscribe);
  }

  try {
    await new Promise<void>((resolveListen, reject) => {
      server.once('error', reject);
      server.listen(opts.port, '127.0.0.1', () => resolveListen());
    });
  } catch (e) {
    for (const a of registry.all()) await a.dispose?.().catch(() => {});
    if (vite) await vite.close().catch(() => {});
    db.close();
    lock.release();
    throw (e as NodeJS.ErrnoException).code === 'EADDRINUSE'
      ? new NoticeError(L('端口 {port} 已被占用；请用 --port 指定其他端口（或 --port 0 自动选择）', 'Port {port} is already in use; choose another one with --port (or --port 0 to pick one automatically)', { port: opts.port }))
      : e;
  }
  const addr = server.address();
  const port = typeof addr === 'object' && addr ? addr.port : opts.port;
  policy = policyFor(port, token);
  const url = `http://127.0.0.1:${port}`;
  localUrl = url;
  remote.start();
  updateLockUrl(lock, url);
  core.start(opts.teamMcp === false ? null : `${url}${TEAM_MCP_PATH}`, opts.teamMcp === false ? null : `${url}${BROWSER_MCP_PATH}`);

  return {
    url,
    launchUrl: `${url}/auth?token=${token}`,
    port,
    token,
    core,
    store,
    startup: { backupFile: prepared.backupFile, fromVersion: prepared.fromVersion, migrated: prepared.migrated },
    async close(opts: { resume?: boolean } = {}) {
      remote.close();
      await core.shutdown(opts);
      await browserMcp.close();
      for (const a of registry.all()) await a.dispose?.().catch(() => {});
      for (const client of wss.clients) client.terminate();
      wss.close();
      if (vite) await vite.close();
      for (const s of devUpgrades) s.destroy();
      const closed = new Promise<void>((r) => server.close(() => r()));
      server.closeAllConnections();
      await closed;
      db.close();
      lock.release();
    },
  };
}

function setSecurityHeaders(res: ServerResponse, dev: boolean, policy: AccessPolicy) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('X-Frame-Options', 'DENY');
  // Windows it opens keep it as their opener: another computer's page gets its keys from here by message (RemoteDialog).
  res.setHeader('Cross-Origin-Opener-Policy', 'same-origin-allow-popups');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-origin');
  if (!dev) {
    const ws = [...policy.allowedHosts].map((h) => `ws://${h}`).join(' ');
    res.setHeader(
      'Content-Security-Policy',
      `default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; ` +
        `connect-src 'self' ${ws}; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`,
    );
  }
}

function sendJson(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(body));
}

function sendText(res: ServerResponse, status: number, text: string) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.end(text);
}

/** Optional timestamp query parameter, normalized to the ISO form usage rows are stored in (so text order = time order). */
function isoParam(url: URL, name: string): string | null {
  const v = url.searchParams.get(name);
  if (!v) return null;
  const t = Date.parse(v);
  if (Number.isNaN(t)) throw new HttpError(400, `${name} must be a timestamp`);
  return new Date(t).toISOString();
}

function intParam(url: URL, name: string): number | undefined {
  const v = url.searchParams.get(name);
  if (v === null) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n) || n < 0) throw new HttpError(400, `invalid ${name}`);
  return n;
}

const RemoteDecision = z.object({ allow: z.boolean(), request: z.string().min(1).max(64) });
const RenameDevice = z.object({ name: z.string().min(1).max(64) });
const JoinComputer = z.object({ code: z.string().min(1).max(32) });

const UPLOAD_PATH = /^\/api\/rooms\/[^/]+\/attachments$/;
const RAW_ATTACHMENT_PATH = /^\/api\/attachments\/[^/]+\/raw$/;
const IMAGE_TYPES = new Set<string>(IMAGE_MIME_TYPES);

const WORKSPACE_FILE_MAX = 20 * 1024 * 1024;
const INLINE_TYPES: Record<string, string> = { '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf' };

/**
 * A file inside one of `roots` (followed to its real path, so a link out of the folder does not count), with the type it
 * is served as: an image or PDF by its extension, otherwise plain text unless its first bytes look binary. Never HTML or
 * SVG, so nothing in a workspace runs as a page.
 */
export function workspaceFile(path: string | null, roots: (string | null | undefined)[]): { path: string; size: number; type: string } {
  if (!path || !isAbsolute(path)) throw new HttpError(400, 'path must be absolute');
  let real: string;
  let st;
  try {
    real = realPath(path);
    st = statSync(real);
  } catch {
    throw new HttpError(404, L('文件不存在', 'File not found'));
  }
  const rels = roots.flatMap((r) => {
    if (!r) return [];
    try {
      const rel = relativeInside(realPath(r), real);
      return rel === null ? [] : [rel];
    } catch {
      return [];
    }
  });
  if (!rels.length) throw new HttpError(403, L('只能打开群聊或成员文件夹里的文件', 'Only files in a chat’s or member’s folder can be opened'));
  // What the model tools never read is not opened here either: files that usually hold secrets, and git's own folder.
  if (rels.some((rel) => rel.split('/').some((part) => isSecretName(part) || part.toLowerCase() === '.git')))
    throw new HttpError(403, L('这个文件可能含有密钥，不能打开', 'This file may hold secrets and cannot be opened'));
  if (!st.isFile()) throw new HttpError(400, L('不是文件', 'Not a file'));
  if (st.size > WORKSPACE_FILE_MAX) throw new HttpError(413, L('文件太大（上限 20 MB）', 'File too large (max 20 MB)'));
  let type = INLINE_TYPES[extname(real).toLowerCase()];
  if (!type) {
    const head = Buffer.alloc(Math.min(st.size, 8192));
    const fd = openSync(real, 'r');
    try {
      readSync(fd, head, 0, head.length, 0);
    } finally {
      closeSync(fd);
    }
    type = head.includes(0) ? 'application/octet-stream' : 'text/plain; charset=utf-8';
  }
  return { path: real, size: st.size, type };
}

async function readRaw(req: IncomingMessage, max: number): Promise<Buffer> {
  const declared = Number(req.headers['content-length']);
  if (Number.isFinite(declared) && declared > max) throw new HttpError(413, `file too large (max ${Math.round(max / 1024 / 1024)} MB)`);
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > max) throw new HttpError(413, `file too large (max ${Math.round(max / 1024 / 1024)} MB)`);
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

async function readJson(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > 256 * 1024) throw new HttpError(413, 'request body too large');
    chunks.push(chunk as Buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8');
  if (!raw) return {};
  try {
    return JSON.parse(raw);
  } catch {
    throw new HttpError(400, 'invalid JSON');
  }
}
