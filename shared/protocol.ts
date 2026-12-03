import type { Localized, NoticeText } from './notices.ts';

export type { Localized, NoticeText } from './notices.ts';
// Shared wire types between the Core (server) and the Web UI.
// Keep this file free of runtime dependencies so both sides can import it.

/** `chat` = a chat member: Harness Team calls a model API with the user's own key (no external harness). */
export type RuntimeKind = 'mock' | 'codex' | 'claude' | 'antigravity' | 'dsh' | 'opencode' | 'cursor' | 'grok' | 'kimi' | 'copilot' | 'codebuddy' | 'pi' | 'chat';

/**
 * How far other members may orchestrate an Antigravity member (an automatic-orchestration permission, not an auth or
 * billing type). restricted = only the local user wakes it, and its Team MCP is read-only; full = the same automatic
 * collaboration as Claude Code / Codex (queue, pause, relay limit). Native approvals always stay with the user.
 */
export type CollabMode = 'restricted' | 'full';
/**
 * Version of the full-mode risk warning. Enabling full mode must send this exact value (the user ticked the box under
 * this text); a new text gets a new version, so an old confirmation does not carry over.
 */
export const COLLAB_WARNING_VERSION = 'ag-full-2026-11-07';
/** Antigravity terms page linked from the warning. */
export const ANTIGRAVITY_TERMS_URL = 'https://antigravity.google/terms';

/**
 * Alibaba Cloud Bailian's Token Plan (and Coding Plan) subscriptions may only be used interactively in the coding tools
 * Alibaba lists, not by automation or other applications (Token Plan permissions page, read 2026-11-22). Harness Team
 * does not take them: only pay-as-you-go API keys.
 */
export const BAILIAN_TOKEN_PLAN_TERMS_URL = 'https://help.aliyun.com/zh/model-studio/token-plan-permissions-and-usage';

/** A Base URL of a Bailian subscription plan (token-plan.<region>.maas.aliyuncs.com, coding.dashscope.aliyuncs.com, …). */
export function isBailianPlanUrl(baseUrl: string): boolean {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host.endsWith('.aliyuncs.com') && /^(token-plan|coding)[.-]/.test(host);
}

/** A Bailian subscription key (Token Plan keys start with sk-sp-) for a Bailian Base URL. */
export function isBailianPlanKey(baseUrl: string, key: string): boolean {
  let host: string;
  try {
    host = new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return false;
  }
  return host.endsWith('.aliyuncs.com') && key.trim().startsWith('sk-sp-');
}

export type SenderKind = 'user' | 'agent' | 'system';

/** chat = normal message; activity = tool/runtime activity; approval = native approval request; system = notices. */
export type MessageKind = 'chat' | 'activity' | 'approval' | 'system';

export type MessageStatus = 'streaming' | 'complete' | 'failed' | 'interrupted';

/** waiting = has queued work but another agent is using the same workspace directory. */
export type AgentStatus = 'idle' | 'working' | 'waiting' | 'offline' | 'error';

/**
 * Language Harness Team uses with the agents of a room: the framing it adds around messages, the standing rules, the
 * Team tool descriptions, and the closing "reply in …" line. The agents' replies follow it; the UI language is separate.
 */
export type AgentLanguage = 'zh' | 'en';

export interface Room {
  id: string;
  name: string;
  createdAt: string;
  /** Agent-to-agent pushes are held (not dispatched) while paused. User messages are still delivered. */
  autoPaused: boolean;
  /**
   * Max consecutive agent-to-agent hops since the last user message before pushes are skipped; null = no limit
   * (the default for new rooms; pausing still stops the relay).
   */
  autoHopLimit: number | null;
  /** Project folder the room is grouped under in the sidebar; members added from other chats work here by default. */
  projectDir: string | null;
  /**
   * More project folders of this chat, after the main one (`projectDir`): members get them too, besides the folder
   * they work in (#18451). Empty without a main one.
   */
  extraDirs: string[];
  /** Shown first in its group. */
  pinned: boolean;
  /** Moved to the archived section of the sidebar. Display only: the room keeps working. */
  archived: boolean;
  /** Takes effect from each member's next turn. */
  agentLanguage: AgentLanguage;
  /**
   * Members of this chat that share a working folder start their turns without waiting for each other; each turn is
   * told who else is working in that folder. Enabled by default for new chats.
   */
  parallelInFolder: boolean;
  /**
   * Agent members (ids, joining order) that a user message without any @mention goes to. Empty: such a message goes
   * to the member that last posted a chat message in the room; with no such member it wakes nobody.
   */
  defaultResponders: string[];
  /** Members that work in another folder than their own in this chat (agent id -> folder); the rest use their own. */
  memberWorkspaces: Record<string, string>;
  /** Created on first use by a native member without a project or individual folder. Files survive project switches. */
  managedWorkspace?: string;
}

export function usesRoomWorkspace(kind: RuntimeKind): boolean {
  return kind !== 'mock' && kind !== 'chat';
}

export function memberWorkingFolder(room: Room, agent: Pick<Agent, 'id' | 'runtimeKind' | 'workspace'>): string | null {
  return room.memberWorkspaces[agent.id] ?? agent.workspace ??
    (usesRoomWorkspace(agent.runtimeKind) ? room.projectDir ?? room.managedWorkspace ?? null : null);
}

export const DEFAULT_ROOM_PARALLEL_IN_FOLDER = true;
/** Project folders a chat may have besides its main one. */
export const ROOM_EXTRA_DIRS_MAX = 10;

export interface RoomPatch {
  /** 1-80 characters after trimming. */
  name?: string;
  autoPaused?: boolean;
  autoHopLimit?: number | null;
  /** null = not grouped under a project (the extra folders go too). */
  projectDir?: string | null;
  /** The chat's other project folders, in order; at most ROOM_EXTRA_DIRS_MAX. */
  extraDirs?: string[];
  /**
   * With `extraDirs`: the list as the window showed it. Then only what was added and taken out against it changes; a
   * folder another window added or took out meanwhile stays so (#18858). Without it, `extraDirs` is the whole list.
   */
  extraDirsBase?: string[];
  pinned?: boolean;
  archived?: boolean;
  agentLanguage?: AgentLanguage;
  parallelInFolder?: boolean;
}

/** Token counts summed over turns. Disjoint: total = input + cacheRead + cacheWrite + output (reasoning is part of output). */
export interface UsageTotals {
  /** Member turns that reported usage. */
  turns: number;
  /** Of those, the turns that reported token counts (the others reported only a cost: their tokens are unknown). */
  tokenTurns: number;
  input: number;
  cacheRead: number;
  cacheWrite: number;
  output: number;
  reasoning: number;
  /**
   * Estimated cost at API list prices: Claude Code's own estimate, plus Codex / Antigravity tokens priced from the
   * built-in list-price table (server/src/pricing.ts). null when nothing in the group could be priced.
   */
  costUsd: number | null;
  /** Some turns in the group used a model without a price, so costUsd leaves them out. */
  costPartial: boolean;
}

export interface UsageGroup extends UsageTotals {
  /** Project folder, room id, model id, agent id or local date (YYYY-MM-DD); null = unknown. */
  key: string | null;
  /** Display text where the key alone is not readable (room name or "@handle"). */
  label?: string;
  /** byModel: the runtime that reported the model. */
  runtimeKind?: string;
}

export const USAGE_GROUPS = ['project', 'room', 'model', 'member'] as const;
export type UsageGroupBy = typeof USAGE_GROUPS[number];
export type UsageFilter = { group: UsageGroupBy; key: string | null; runtimeKind?: string };

/** Only turns run by members inside Harness Team; usage from the CLIs used elsewhere is not counted. */
export interface UsageSummary {
  from: string | null;
  to: string | null;
  totals: UsageTotals;
  byProject: UsageGroup[];
  byRoom: UsageGroup[];
  byModel: UsageGroup[];
  byAgent: UsageGroup[];
  /** Local calendar days, oldest first; days without usage are omitted. */
  byDay: UsageGroup[];
}

/**
 * Share of the prompt (all input tokens) that was read from the runtime's cache: cacheRead ÷ (input + cacheRead +
 * cacheWrite). null when there was no input at all.
 */
export const cacheHitRate = (u: Pick<UsageTotals, 'input' | 'cacheRead' | 'cacheWrite'>): number | null => {
  const prompt = u.input + u.cacheRead + u.cacheWrite;
  return prompt > 0 ? u.cacheRead / prompt : null;
};

export const usageTotal =(u: Pick<UsageTotals, 'input' | 'cacheRead' | 'cacheWrite' | 'output'>): number =>
  u.input + u.cacheRead + u.cacheWrite + u.output;

/**
 * When a scheduled task runs, in the local time of the machine the server runs on. `time` is "HH:MM" (24 h); `days`
 * are weekdays, 0 = Sunday.
 */
export type ScheduleRepeat =
  | { kind: 'once'; at: string }
  | { kind: 'daily'; time: string }
  | { kind: 'weekly'; time: string; days: number[] }
  | { kind: 'interval'; minutes: number };

/** Shortest gap between two runs of an `interval` task. */
export const SCHEDULE_MIN_INTERVAL_MINUTES = 5;
/** The same for a task a member creates through Team MCP. */
export const SCHEDULE_MEMBER_MIN_INTERVAL_MINUTES = 30;
/** How many tasks the members of one chat may have created at once. */
export const SCHEDULE_MEMBER_MAX_PER_ROOM = 10;

/**
 * A prompt sent to one member of a chat at set times. When it runs, it is posted as `@handle prompt` and delivered like
 * a message from the user (a busy member gets it after its current turn): as the user's own message when the user set
 * it up, as the creating member's message when a member did (Team MCP create_schedule). A member's task starts paused
 * and `pending`, and runs only after the user switches it on. A run that was due while the app was closed or the
 * computer slept is not made up for later.
 */
export interface ScheduledTask {
  id: string;
  roomId: string;
  /** The assignees, in order (at least one); null = every member of the chat (posted as `@all`). */
  agentIds: string[] | null;
  prompt: string;
  repeat: ScheduleRepeat;
  /** false = paused (or a one-time task that already ran or was missed). */
  enabled: boolean;
  nextRunAt: string | null;
  lastRunAt: string | null;
  /** How the last due time ended: posted, missed (the app was not running then), or failed (`lastError`). */
  lastResult: 'sent' | 'missed' | 'failed' | null;
  lastError?: NoticeText;
  /** The member that created it through Team MCP; null = the user. */
  createdBy: string | null;
  /** A member's task the user has not switched on since the member created or changed it: it does not run on its own. */
  pending: boolean;
  /** Goes up whenever the assignees, prompt or rule change; switching on and running now name the one the user saw. */
  revision: number;
  createdAt: string;
  updatedAt: string;
}

/**
 * Delivery of one message to one agent. Stages are recorded separately: stored (message row) → queued/held →
 * dispatched (sent to the runtime) → accepted (runtime confirmed the native turn) → replied (first output observed)
 * → completed / interrupted / failed. `unknown` = the Core stopped after dispatch; never re-run automatically.
 * `skipped` = not delivered because the room's automatic hop budget was used up.
 */
export type DeliveryState =
  | 'queued'
  | 'held'
  | 'skipped'
  | 'dispatched'
  | 'accepted'
  | 'completed'
  | 'interrupted'
  | 'failed'
  | 'unknown';

export interface DeliveryInfo {
  id: string;
  roomId: string;
  messageId: string;
  agentId: string;
  state: DeliveryState;
  /** user = the source message came from the user; agent = from another agent (automatic push). */
  origin: 'user' | 'agent';
  /** Agent-to-agent hops since the last user message (0 for user messages). */
  hop: number;
  replyMessageId: string | null;
  /** Why it was not delivered (Chinese, or the runtime's own text). */
  error: string | null;
  /** The same reason in both languages, when the server wrote it that way. */
  errorNotice?: NoticeText | null;
  createdAt: string;
  dispatchedAt: string | null;
  acceptedAt: string | null;
  repliedAt: string | null;
  finishedAt: string | null;
}

export interface Agent {
  id: string;
  handle: string;
  displayName: string;
  runtimeKind: RuntimeKind;
  /** True when the agent is backed by a mock/simulated runtime. Never hide this in the UI. */
  isMock: boolean;
  /** Member's chosen folder. Null for a native member follows the folder of the chat it is running in. */
  workspace: string | null;
  /**
   * Native model id chosen for this agent (Codex `model/list` id, or the value given to Claude Code `--model`).
   * null = follow the runtime's own default configuration. Absent in rows written before Phase 5 → null.
   */
  model: string | null;
  /** Native effort level (Codex reasoning effort / Claude Code `--effort`). null = the runtime's default for the model. */
  effort: string | null;
  /**
   * Native permission mode chosen for this agent (see PERMISSION_MODES). null = follow the user's own Claude Code /
   * Codex configuration (no flag or override is sent; the only behaviour before this setting existed).
   */
  permissionMode: PermissionMode | null;
  createdAt: string;
  /** Set when the agent was deleted: it is in no room any more and is kept only so its old messages keep an author. */
  deletedAt: string | null;
  /**
   * Chat members: the model provider (ChatProvider.id) the member calls, with `model` as the model id there. Any other
   * runtime: set only for members created on the removed model-provider route (Claude Code with an API / plan key,
   * schema v7–16), which no longer run.
   */
  providerId: string | null;
  /** Chat members only (null for other runtimes): see ChatMemberSettings. */
  chat: ChatMemberSettings | null;
  /**
   * Picture chosen by the user for this member, as a small data URL (see AGENT_AVATAR_RE). Display only in this app:
   * it is never sent to Claude Code or Codex. null = the runtime's letter mark ("CC" / "Cx").
   */
  avatar: string | null;
  /** Antigravity only (null for other runtimes): see CollabMode. Enforced by the Core. */
  collabMode: CollabMode | null;
  /** When the user last confirmed the full-mode warning, and which version of it (null = never). */
  collabConfirmedAt: string | null;
  collabWarningVersion: string | null;
  /**
   * How the runtime itself last reported this member's own login is billed (null = not reported yet). Shown instead
   * of the detection when they differ, e.g. an API key from a settings file detection does not see.
   */
  billingSeen: RuntimeBilling | null;
  /** Language this member is spoken to and replies in; null = the room's (Room.agentLanguage). */
  language: AgentLanguage | null;
  /**
   * Claude Code members only (null for other runtimes): started with `--chrome`, so Claude in Chrome's browser tools
   * are available when the extension is installed and connected. Each tool call still asks through approvals.
   */
  chrome: boolean | null;
  /**
   * Runtime members (null for API members, which have their own browser setting): Harness Team's browser (Playwright,
   * BrowserSettings) is offered to the member's session as an MCP server. Each site and action asks in the chat unless
   * the member's permission mode skips approvals. Default off.
   */
  browser: boolean | null;
  /**
   * Runtime members (null for API members): Harness Team's desktop control (Windows apps through Cua Driver,
   * DesktopSettings) is offered to the member's session as an MCP server, Codex included (its CLI alone has no computer
   * use, #25802). Each app asks in the chat; foreground steps ask too unless DesktopSettings.allowForeground. Default off.
   */
  desktop: boolean | null;
  /**
   * Codex and Claude Code members: the speed chosen for this member, one of the model's RuntimeModelOption.speeds or
   * STANDARD_SPEED. null = follow the runtime's own configuration (Codex service_tier, Claude Code fastMode); nothing is sent.
   * API members: one of the model's ChatModelFields.speeds; null = the standard speed (nothing is sent).
   */
  speed: string | null;
  /**
   * The context window in tokens (CONTEXT_WINDOW_RANGES runtimes). Codex: model_context_window; Codex keeps it within
   * the model's largest window, and with an API key input past LONG_CONTEXT_TOKENS is billed at the long-context rate (a
   * subscription's quota has no such rate). OpenCode: the chosen model's limit.context. null = the model's own window.
   */
  contextWindow: number | null;
  /**
   * When the runtime compacts the conversation (AUTO_COMPACT_RANGE runtimes). Codex: the token count
   * (model_auto_compact_token_limit). Claude Code: the auto-compact window (autoCompactWindow). OpenCode and dsh
   * (AUTO_COMPACT_PERCENT): the percentage of the window. null = the runtime's own setting.
   */
  autoCompact: number | null;
  /** Copilot members: the context tier (one of CONTEXT_TIERS.copilot, `--context`). null = Copilot's own setting. */
  contextTier: string | null;
}

/** A member avatar: a base64 WebP / PNG / JPEG data URL, as the page makes it (128 px square). */
export const AGENT_AVATAR_RE = /^data:image\/(?:webp|png|jpeg);base64,[A-Za-z0-9+/]+={0,2}$/;
/** Upper bound on the stored data URL; a 128 px WebP is a few KB, a PNG of a photo stays well under this. */
export const AGENT_AVATAR_MAX = 120_000;
export const isAgentAvatar = (v: unknown): v is string => typeof v === 'string' && v.length <= AGENT_AVATAR_MAX && AGENT_AVATAR_RE.test(v);

/** Runtimes that can have a default member avatar: shown for that runtime's members without a picture of their own. */
export const AVATAR_DEFAULT_KINDS = ['claude', 'codex', 'antigravity', 'dsh', 'opencode', 'cursor', 'grok', 'kimi', 'copilot', 'codebuddy', 'pi'] as const;
export type AvatarDefaultKind = (typeof AVATAR_DEFAULT_KINDS)[number];
/** Chat members take their default avatar per saved model provider: `chat:<ChatProvider.id>`. */
export type AvatarDefaultKey = AvatarDefaultKind | `chat:${string}`;
/** Default avatar per runtime or model provider (data URLs, see AGENT_AVATAR_RE); a missing key = the letter mark. Display only. */
export type AvatarDefaults = Partial<Record<AvatarDefaultKey, string>>;
/**
 * How an @mention from one member reaches another that is working on a turn in the same chat: `queue` = with its next
 * turn; `steer` = into the running turn when its runtime can take it (otherwise queued). Idle members start a turn
 * either way, and messages from the user are not affected.
 */
export type RelayDelivery = 'queue' | 'steer';
export const RELAY_DELIVERIES: readonly RelayDelivery[] = ['queue', 'steer'];
/** Settings of the team as a whole, kept by the computer (`team-settings.json` in the data folder). */
export interface TeamSettings {
  relayDelivery: RelayDelivery;
}
export const DEFAULT_TEAM_SETTINGS: TeamSettings = { relayDelivery: 'queue' };

/**
 * Voice input (docs/VOICE_INPUT_DESIGN.md): an optional component of the computer that turns speech into text on the
 * computer itself. `absent` = not installed; `downloading` (with `progress`); `ready`; `error` (with `error`).
 * `wanted` = the user asked for it (installer checkbox or Settings); removing it turns this off. `supported` = this
 * computer's platform has the speech runtime. Clients show the microphone only when the status is `ready`.
 */
export type VoiceStatus = 'absent' | 'downloading' | 'ready' | 'error';
export interface VoiceState {
  status: VoiceStatus;
  wanted: boolean;
  supported: boolean;
  model: { name: string; license: string; bytes: number };
  progress: { received: number; total: number } | null;
  error: NoticeText | null;
}
/** What the computer turned a recording into: the text, the recording's length and how long recognition took. */
export interface VoiceTranscript {
  text: string;
  audioMs: number;
  ms: number;
}
/** Recordings sent for transcription: 16 kHz mono 16-bit PCM, at most this long. */
export const VOICE_SAMPLE_RATE = 16000;
export const VOICE_MAX_SECONDS = 60;
/**
 * Dictation (words appear while the user speaks): `POST /api/voice/dictations` opens one; the page sends what it
 * recorded since its last request (16 kHz mono 16-bit PCM, `?offset=` = samples sent before, so a retry is not counted
 * twice) and gets the words so far back; `…/end` waits for the last words. At most this long.
 */
export const VOICE_DICTATION_MAX_SECONDS = 600;
export interface VoiceDictationStart {
  id: string;
  maxSeconds: number;
}
/** `text`: words of the pauses already reached (settled); `partial`: what is being said now (may still change). */
export interface VoiceDictationState {
  text: string;
  partial: string;
  /** Samples the computer has (the offset of the next request). */
  received: number;
}

/**
 * The user's own look of the app (language, theme, colors, name and picture), kept by the computer so every window
 * and every paired device shows the same. Display only: agents never see the name or the picture.
 */
export interface UiPrefs {
  lang: 'zh' | 'en';
  theme: 'system' | 'light' | 'dark';
  /** A palette id of the web UI (unknown ids fall back to the default there). */
  palette: string;
  /** Empty = the default "You". */
  userName: string;
  /** A data URL (see AGENT_AVATAR_RE), or null for the letter mark. */
  userAvatar: string | null;
  /** Default for API members' thinking rows. Older preferences omit it and use expanded. */
  expandApiReasoning?: boolean;
  /** The workflow button next to Relay in chats (#2316). Older preferences omit it: hidden. */
  showWorkflowShortcut?: boolean;
}
/**
 * The order the user dragged the chat list into (#17141): project groups by key (the folder, lowercased and without
 * trailing slashes; "" for chats without one) and chats by id. Those not listed (new ones) come after the listed ones,
 * groups by name; within a group pinned chats stay first.
 */
export interface SidebarOrder {
  groups: string[];
  rooms: string[];
}
export const SIDEBAR_ORDER_LIMITS = { groups: 1000, groupKey: 4096, rooms: 10000, roomId: 100 } as const;
export interface UiPrefsSnapshot {
  prefs: UiPrefs | null;
  /** Where it stands among the events (read, saved or sent at): the newer of two is the one with the higher. */
  eventSeq?: number;
  /** The host desktop's current OS appearance, independent of the saved theme choice. */
  systemTheme?: 'light' | 'dark';
}
export const UI_USER_NAME_MAX = 40;
export const isAvatarDefaultKind = (v: unknown): v is AvatarDefaultKind => (AVATAR_DEFAULT_KINDS as readonly unknown[]).includes(v);
export const chatAvatarKey = (providerId: string): AvatarDefaultKey => `chat:${providerId}`;
export const isAvatarDefaultKey = (v: unknown): v is AvatarDefaultKey =>
  isAvatarDefaultKind(v) || (typeof v === 'string' && /^chat:[A-Za-z0-9_-]{1,64}$/.test(v));
/** Which default avatar a member shows without a picture of its own (null = none can be set: mock members). */
export function avatarDefaultKey(agent: { runtimeKind: string; providerId?: string | null }): AvatarDefaultKey | null {
  if (agent.runtimeKind === 'chat') return agent.providerId ? chatAvatarKey(agent.providerId) : null;
  return isAvatarDefaultKind(agent.runtimeKind) ? agent.runtimeKind : null;
}

/** How a harness's own login is billed: its plan (subscription) or per token (API key, cloud provider). */
export type RuntimeBilling = 'subscription' | 'metered_api';

/**
 * One usage window of a harness plan. session = the rolling 5-hour window (only on plans that have one), weekly = all
 * models, model = a weekly window of some models (`label`), other = any other length (`minutes`), extra = Claude Code's
 * extra usage (billed beyond the plan) against its monthly limit.
 */
export interface PlanUsageWindow {
  kind: 'session' | 'weekly' | 'model' | 'other' | 'extra';
  /** `model`: the model's name. `other`: what the window counts (`premium`, `chat`, `month`, `monthCode`) or the harness's own name. */
  label: string | null;
  minutes: number | null;
  /** 0–100. */
  usedPercent: number;
  /** ISO time the window resets, if the harness said. */
  resetsAt: string | null;
}

/** Harnesses whose plan usage Harness Team reads from the harness itself. */
export const PLAN_RUNTIMES = ['claude', 'codex', 'copilot', 'grok', 'kimi'] as const;

/**
 * What a harness's own plan has used, as the harness reports it (Codex `account/rateLimits/read`, Claude Code
 * `get_usage`, Copilot `account.getQuota`, Grok `_x.ai/billing`, Kimi Code `GET /api/v1/oauth/usage`).
 */
export interface PlanUsage {
  runtime: (typeof PLAN_RUNTIMES)[number];
  /** metered_api = the login bills per token: there is no plan to show. */
  billing: RuntimeBilling | null;
  /** The plan's name as the harness reports it (e.g. pro, max, plus). */
  plan: string | null;
  windows: PlanUsageWindow[];
  /** Codex credits. */
  credits: { balance: number | null; unlimited: boolean } | null;
  /** No ordinary use left until a window resets. */
  limitReached: boolean;
  checkedAt: string;
  /** Why the last read failed (the windows are then from before, if any). */
  error: string | null;
}
/**
 * Permission modes a member can be given: every mode the runtime itself offers.
 * - Claude Code: `--permission-mode` (manual is the CLI's name for "default").
 * - Codex: sandbox + approval policy + approvals reviewer, as the presets of Codex's own permission menu (auto-review
 *   routes approvals to Codex's own reviewer subagent; full-access is danger-full-access with approval policy never).
 * - Antigravity: the ACP session mode (`mode` config option / session/set_mode), and skip-permissions, which starts
 *   that member's `agy acp` process with `--dangerously-skip-permissions` (the session mode then follows agy).
 * - DeepSeek Harness (dsh): its permission preset, which `dsh --profile acp` reads from DSH_PERMISSION_MODE when that
 *   member's process starts (read-only / workspace-write / danger-full-access; dsh's ACP server has no session modes).
 * - OpenCode: its ACP session mode (`mode` config option): build, or plan (read-only). For "follow my settings" nothing
 *   is sent and OpenCode's own permission rules apply.
 * - Cursor: its ACP session mode: agent (tools still ask through session/request_permission), plan (read-only
 *   planning) or ask (read-only Q&A). Offered only when `agent acp` reports them.
 * - Kimi Code: its ACP session mode: default (asks before edits and commands), plan (read-only planning), auto
 *   (Kimi approves what it considers safe and asks for the rest) or yolo (approves everything). Offered only when
 *   `kimi acp` reports them.
 * - GitHub Copilot CLI: its ACP session mode (`copilot --acp` reports them as session-mode URLs ending in #agent,
 *   #plan, #autopilot): agent (tools ask through session/request_permission), plan (plans before acting) or autopilot
 *   (Copilot turns on allow-all and runs to completion without asking). Offered only when Copilot reports them.
 * - Chat members: Harness Team runs their tools itself and asks itself: read-only (the read tools at most; also when
 *   nothing is chosen), manual (every file write and command asks), acceptEdits (file writes inside the project run,
 *   commands ask) or full-access (nothing asks, no sandbox). Writes and commands need the chat's project folder.
 * Whether this machine allows a mode (local settings, managed requirements, what the runtime reports) is in
 * RuntimeModelCatalog.permissionModes.
 * The modes in RISKY_PERMISSION_MODES run tools without any approval and need the user's confirmation of
 * PERMISSION_WARNING_VERSION when chosen.
 */
export type ClaudePermissionMode = 'manual' | 'acceptEdits' | 'plan' | 'auto' | 'dontAsk' | 'bypassPermissions';
export type CodexPermissionMode = 'read-only' | 'workspace-write' | 'untrusted' | 'auto-review' | 'full-access';
export type AntigravityPermissionMode = 'default' | 'accept-edits' | 'auto' | 'plan' | 'skip-permissions';
export type OpenCodePermissionMode = 'build' | 'plan';
export type CursorPermissionMode = 'agent' | 'plan' | 'ask';
export type KimiPermissionMode = 'default' | 'plan' | 'auto' | 'yolo';
export type CopilotPermissionMode = 'agent' | 'plan' | 'autopilot';
export type ChatPermissionMode = 'read-only' | 'manual' | 'acceptEdits' | 'full-access';
export type PermissionMode =
  | ClaudePermissionMode
  | CodexPermissionMode
  | AntigravityPermissionMode
  | OpenCodePermissionMode
  | CursorPermissionMode
  | KimiPermissionMode
  | CopilotPermissionMode
  | ChatPermissionMode;
export const PERMISSION_MODES: Record<RuntimeKind, readonly PermissionMode[]> = {
  claude: ['manual', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'],
  codex: ['read-only', 'workspace-write', 'untrusted', 'auto-review', 'full-access'],
  antigravity: ['default', 'accept-edits', 'auto', 'plan', 'skip-permissions'],
  dsh: ['read-only', 'workspace-write', 'full-access'],
  opencode: ['build', 'plan'],
  cursor: ['agent', 'plan', 'ask'],
  // `grok agent stdio` reports no session modes and ignores plan: Grok's own permission setting applies.
  grok: [],
  kimi: ['default', 'plan', 'auto', 'yolo'],
  copilot: ['agent', 'plan', 'autopilot'],
  codebuddy: ['default'],
  // pi has no permission modes and asks before nothing (its security docs); read-only reviews restrict its tools.
  pi: [],
  mock: [],
  chat: ['read-only', 'manual', 'acceptEdits', 'full-access'],
};
/** Modes in which nothing asks for approval at all. Choosing one needs `acknowledgePermissionRisk`. */
export const RISKY_PERMISSION_MODES: readonly PermissionMode[] = ['bypassPermissions', 'full-access', 'skip-permissions', 'yolo', 'autopilot'];
/** Version of the warning shown before a risky mode is chosen; a new text gets a new version. */
export const PERMISSION_WARNING_VERSION = 'perm-skip-2026-11-08';
/** Modes in which the runtime's own reviewer or classifier decides instead of the user (Claude / Antigravity / Kimi auto, Codex auto-review). */
export const AUTO_PERMISSION_MODES: readonly PermissionMode[] = ['auto', 'auto-review'];

/** How a member's permission mode treats Harness Team's browser approvals (BrowserSettings.autoModes). */
export type BrowserApprovalMode = 'ask' | 'auto' | 'full';
export function browserApprovalMode(mode: PermissionMode | null | undefined): BrowserApprovalMode {
  if (mode && RISKY_PERMISSION_MODES.includes(mode)) return 'full';
  if (mode && AUTO_PERMISSION_MODES.includes(mode)) return 'auto';
  return 'ask';
}

/**
 * Whether a browser action must be approved by the user. With BrowserSettings.autoModes on, unrestricted modes never
 * nor do auto modes (the harness's own auto reviewer judges the call, as with its other tools; uploads stay subject to
 * BrowserSettings.fileUpload); off, every mode asks. Reading the open page never asks.
 */
export function browserActionAsks(mode: BrowserApprovalMode, autoModes: boolean, kind: 'observe' | 'navigate' | 'act' | 'upload' | string): boolean {
  if (kind === 'observe') return false;
  return !autoModes || mode === 'ask';
}

/** The permission mode the native runtime itself last reported for this agent. */
export interface AgentPermissionReport {
  /** As the runtime reports it, e.g. "default" (Claude Code) or "workspaceWrite · on-request" (Codex). */
  native: string;
  /** The reported mode as one of PERMISSION_MODES, when it is one of them. */
  mode: PermissionMode | null;
  source: Localized;
  reportedAt: string;
  /** Set when the runtime reported something other than the mode chosen for the agent. */
  mismatch?: Localized | null;
  /** Set when the mode in effect runs tools without asking you (bypass / full access / never ask) or denies silently. */
  risky?: Localized | null;
}

/** What the native runtime itself last reported as in effect for this agent (not what was requested). */
export interface AgentEffectiveConfig {
  model: string | null;
  effort: string | null;
  /** Where it came from, e.g. "Codex thread/start 响应" or "Claude Code get_settings.applied". */
  source: Localized;
  reportedAt: string;
  /** Set when the runtime reported something different from what the agent is configured for. */
  mismatch?: Localized | null;
}

export interface AgentWithStatus extends Agent {
  /** Overall: working when it runs a turn in any chat, waiting when it only waits for a folder. */
  status: AgentStatus;
  /** The chats it is working or waiting in now (a member runs one turn at a time per chat). */
  busyIn?: Record<string, 'working' | 'waiting'>;
  /**
   * The chats where the turn it runs now takes an added message (Steer): not while that turn is being prepared or
   * stopped, in a read-only or blind review, or with a runtime that cannot steer.
   */
  steerIn?: string[];
  /** Latest config reported by the native runtime in this server run; null until a session reported it. */
  effective?: AgentEffectiveConfig | null;
  /** Permission mode the native runtime last reported in this server run; null until a session reported it. */
  permission?: AgentPermissionReport | null;
  /** True when a saved model/effort/permission change waits for the current turn to end before it is applied. */
  configPending?: boolean;
  /** How this member is billed: the harness's own login as detected or reported (null = unknown). */
  billing?: RuntimeBilling | null;
}

/** One model the native runtime offers, as discovered from the runtime itself (never a hardcoded list). */
export interface RuntimeModelOption {
  /** Native id passed back to the runtime (Codex model id / Claude Code `--model` value). */
  id: string;
  displayName: string;
  description?: Localized | null;
  /** Full model the runtime resolves an alias to (Claude Code), when reported. */
  resolvedModel?: string | null;
  /** Effort levels this model supports, as reported by the runtime. Empty = effort cannot be chosen. */
  efforts: string[];
  /** The runtime's default effort for this model, when reported. */
  defaultEffort: string | null;
  /** The runtime's own default model. */
  isDefault: boolean;
  /** How this model is billed when the runtime's model id tells (absent = the runtime's billing). */
  billing?: RuntimeBilling | null;
  /** Known standard input and output rates in USD per million tokens, where the provider rate is known. */
  rates?: { input: number; output: number };
  /** Faster tiers the runtime offers for this model on this account (Codex model/list serviceTiers, Claude Code fast mode). */
  speeds?: RuntimeSpeedOption[];
  /** The model's largest context window, when the runtime records it (Codex models_cache.json). */
  maxContext?: number | null;
}

/** Standard speed chosen explicitly: sent as such, so a faster tier in the runtime's own configuration is not used. */
export const STANDARD_SPEED = 'standard';

/** Runtimes whose members can choose a speed (Agent.speed). */
export const SPEED_RUNTIMES: ReadonlySet<RuntimeKind> = new Set<RuntimeKind>(['codex', 'claude']);

/** Agent.contextWindow bounds per runtime; Codex itself keeps the window within the model's largest one. */
export const CONTEXT_WINDOW_RANGES: Partial<Record<RuntimeKind, { min: number; max: number }>> = {
  chat: { min: 1_000, max: 10_000_000 },
  codex: { min: 32_000, max: 1_000_000 },
  opencode: { min: 8_000, max: 2_000_000 },
};
/** Agent.autoCompact bounds per runtime; Claude Code refuses an auto-compact window under 100k. */
export const AUTO_COMPACT_RANGE: Partial<Record<RuntimeKind, { min: number; max: number }>> = {
  chat: { min: 1_000, max: 10_000_000 },
  codex: { min: 10_000, max: 1_000_000 },
  claude: { min: 100_000, max: 1_000_000 },
  opencode: { min: 30, max: 95 },
  dsh: { min: 30, max: 95 },
};
/** Runtimes whose Agent.autoCompact is a percentage of the window, not a token count. */
export const AUTO_COMPACT_PERCENT: ReadonlySet<RuntimeKind> = new Set<RuntimeKind>(['opencode', 'dsh']);
/** dsh compacts at 80% of the window when nothing is set (dsh-compaction-basic thresholdRatio 0.8). */
export const DSH_COMPACT_DEFAULT = 80;
/** Agent.contextTier values per runtime: Copilot's `--context` tiers. */
export const CONTEXT_TIERS: Partial<Record<RuntimeKind, readonly string[]>> = {
  copilot: ['default', 'long_context'],
};
/** Codex: input past this many tokens is billed at the long-context rate. */
export const LONG_CONTEXT_TOKENS = 272_000;

/**
 * The window a Codex member without Agent.contextWindow gets: LONG_CONTEXT_TOKENS with an API key (no long-context
 * rate), else the model's largest one. Null = not known: nothing is sent and Codex uses its own.
 */
export function codexDefaultWindow(billing: RuntimeBilling | null | undefined, maxContext: number | null | undefined): number | null {
  return billing === 'metered_api' ? LONG_CONTEXT_TOKENS : maxContext || null;
}
/** HT's estimate of Codex's default threshold, also used in member settings. */
export const codexCompactAt = (window: number) => Math.floor((window * 9) / 10);
/** Effective API member compaction threshold, leaving room for output. */
export function chatCompactAt(model: Pick<ChatModelFields, 'contextTokens' | 'maxOutputTokens' | 'compactAt'>, override?: number | null): number {
  const { contextTokens, maxOutputTokens, compactAt } = model;
  const inputBudget = contextTokens - Math.min(maxOutputTokens, contextTokens / 4);
  return Math.floor(Math.min(inputBudget, Math.max(1_024, override ?? compactAt * contextTokens)));
}
/** Claude Code member without Agent.autoCompact: the largest window; Claude Code keeps it within the model's own. */
export const CLAUDE_AUTO_COMPACT_DEFAULT = 1_000_000;
/** The model's window as Claude Code 2.1.328 reports it: 200K for Haiku 4.5, Opus 4.6 and Sonnet 4.6, else 1M. */
export const claudeMaxContext = (model: string | null | undefined) =>
  /haiku-4-5|opus-4-6|sonnet-4-6/.test(model ?? '') ? 200_000 : CLAUDE_AUTO_COMPACT_DEFAULT;

/** A faster tier, as the runtime itself reports it. */
export interface RuntimeSpeedOption {
  /** Sent back to the runtime: the Codex service tier id, or "fast" for Claude Code fast mode. */
  id: string;
  name: string;
  description?: Localized | null;
  /** False when the runtime reports that this account cannot use it now; `reason` says why. */
  available: boolean;
  reason?: Localized | null;
}

/** Where a recent workspace was found: Codex threads, Claude Code session logs, or existing Harness Team members. */
export type WorkspaceSource = 'codex' | 'claude' | 'harness';

export interface RecentWorkspace {
  /** Absolute directory that exists right now. */
  path: string;
  /** Last path segment, for display. */
  name: string;
  sources: WorkspaceSource[];
  /** Last use reported by any source (ISO), when known. */
  lastUsedAt: string | null;
}

export interface RecentWorkspacesResponse {
  workspaces: RecentWorkspace[];
  /** Sources that could not be read (Chinese). The list from the other sources is still returned. */
  errors: { source: WorkspaceSource; message: Localized }[];
}

export type DirPlaceId = 'home' | 'desktop' | 'oneDriveDesktop' | 'documents' | 'downloads';

/** One level of the in-app folder browser. Directory names only. */
export interface DirListing {
  /** null = the starting level (drives on Windows, `/` elsewhere). */
  path: string | null;
  /** null = go back to the starting level. */
  parent: string | null;
  /** `git`: the folder has a `.git` entry (a repository or worktree root). */
  dirs: { name: string; path: string; git?: boolean }[];
  /** Shortcuts such as the home, Desktop, Documents and Downloads folders that exist. `id` lets the UI translate. */
  places: { id: DirPlaceId; label: string; path: string }[];
  /** More subdirectories exist than were returned. */
  truncated: boolean;
}

export interface RuntimeModelCatalog {
  runtimeKind: RuntimeKind;
  /** True when the list came from the runtime; false = discovery failed or the runtime has no model choice. */
  available: boolean;
  /** How the list was obtained, e.g. "codex app-server model/list". */
  source: Localized;
  /** Reason when unavailable. Creating with the default configuration is still possible. */
  error: Localized | null;
  models: RuntimeModelOption[];
  /** What "跟随默认配置" resolves to right now, when the runtime reports it. */
  nativeDefault: { model: string | null; effort: string | null; efforts: string[]; speeds?: RuntimeSpeedOption[]; note?: Localized | null } | null;
  /**
   * Whether each of PERMISSION_MODES[runtimeKind] can be used on this machine (for the catalog's folder), as the
   * runtime itself reports it. Omitted when it could not be checked: every mode is then offered and the runtime's own
   * report at the start of a turn decides.
   */
  permissionModes?: PermissionModeAvailability[];
  fetchedAt: string;
}

export interface PermissionModeAvailability {
  id: PermissionMode;
  available: boolean;
  /** Why it is not available (what turned it off), when available is false. */
  reason: Localized | null;
}

/**
 * Effort a Codex turn runs with when the model is chosen explicitly and effort is left at "Default": the configured
 * (native default) effort when this model supports it, else the model's own default. Shared by the Core and the UI label.
 */
export function codexImplicitEffort(entry: Pick<RuntimeModelOption, 'efforts' | 'defaultEffort'>, configured: string | null | undefined): string | null {
  return configured && entry.efforts.includes(configured) ? configured : entry.defaultEffort;
}

/** A file the local user attached to a message. The bytes stay in the app's data directory, never in a workspace. */
export interface AttachmentInfo {
  id: string;
  /** Safe display and on-disk name; the original name is not retained. */
  name: string;
  nameRedacted?: true;
  nameRedactionUncertain?: true;
  /**
   * Images: detected from the file's own bytes. Other files: `application/pdf` only when the bytes say so, otherwise
   * a type from the extension (display only; such files are always served as downloads). Never taken from the client.
   */
  mime: string;
  kind: 'image' | 'file';
  size: number;
}

/** Image types sent to the runtimes as images (decided by file signature; SVG is never treated as an image). */
export const IMAGE_MIME_TYPES = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const;
export const ATTACHMENT_LIMITS = {
  perMessage: 10,
  imageBytes: 5 * 1024 * 1024,
  fileBytes: 20 * 1024 * 1024,
  roomBytes: 1024 * 1024 * 1024,
} as const;

export interface Message {
  id: string;
  roomId: string;
  /** Idempotency UUID supplied by the sending composer, also present on its withdrawn marker. */
  clientMessageId?: string;
  /** Per-room monotonically increasing order assigned by the Core. */
  seq: number;
  kind: MessageKind;
  senderKind: SenderKind;
  /** Agent id for agent messages, 'user' for the local user, 'system' for Core notices. Assigned by the Core, never by clients. */
  senderId: string;
  body: string;
  /** The stored body or display metadata replaced source content. */
  contentRedacted?: true;
  /** A pre-provenance row contains a replacement marker of unknown origin. */
  redactionUncertain?: true;
  status: MessageStatus;
  mentions: string[];
  replyTo: string | null;
  /** Structured details for activity/approval messages (and native ids for chat items). Set by the Core only. */
  meta: MessageMeta | null;
  /** Files the local user attached (images only for now). Absent when there are none. */
  attachments?: AttachmentInfo[];
  createdAt: string;
  updatedAt: string;
}

export type ActivityKind = 'command' | 'fileChange' | 'mcpToolCall' | 'webSearch' | 'plan' | 'notice' | 'reasoning' | 'other';

/**
 * One file an agent's edit tool changed, as the runtime reported it (Codex: its own unified diff; Claude Code: the
 * Edit/Write tool input, so `diff` holds the replaced and new text as -/+ lines without line numbers). Changes made by
 * shell commands are not included: the runtimes do not report them.
 */
export interface FileChange {
  /** Relative to the agent's workspace when inside it. */
  path: string;
  change: 'add' | 'update' | 'delete' | 'edit' | 'write';
  diff: string;
  /** The diff was cut to keep the message small. */
  truncated?: boolean;
}

/**
 * `restore` = bring the archived session back and continue in it, `retry` = try to resume again, `new` = start a new
 * native session (the old one's context is gone). Messages to that member wait until the user picks one.
 */
export type SessionChoiceOption = 'restore' | 'retry' | 'new';
export interface SessionChoice {
  agentId: string;
  nativeSessionId: string;
  reason: 'archived' | 'missing' | 'busy' | 'other';
  options: SessionChoiceOption[];
  /** `resumed` = resumed by Harness Team itself once the program that had it open let go (reason `busy`). */
  state: 'pending' | SessionChoiceOption | 'resumed';
}

/**
 * A member stopped because its harness's plan limit was reached. The user can have the work sent to it again when the
 * limit resets (a one-time scheduled task), or hand it to another member (a chat message to that member).
 */
export interface QuotaChoice {
  agentId: string;
  resetsAt: string | null;
  /** The messages the member was answering. */
  sourceIds: string[];
  state: 'pending' | 'scheduled' | 'resent' | 'handedOff';
  scheduleId?: string;
  toAgentId?: string;
  /** The folder the stopped turn ran in. */
  cwd?: string | null;
  /** Handoffs withdrawn because their receiver left before getting them: the next one has its own id. */
  attempt?: number;
  /** The stopped turn was a workflow step: it is handled on the run card (sending again or handing off here is refused). */
  workflow?: boolean;
}

/**
 * Members whose turn stopped because Harness Team quit or stopped: "continue" sends them a message to go on in their
 * resumed session. `auto`: the user chose to continue when quitting; it is sent at the next start.
 * `ignored`: the user dismissed the prompt without sending a continuation.
 */
export interface ResumeChoice {
  agentIds: string[];
  state: 'pending' | 'auto' | 'sent' | 'ignored';
  /** The turn stopped before sending these original deliveries. Resume them, including their attachments. */
  retryDeliveryIds?: string[];
  /** Execution context recorded before the interruption, per member. */
  targets?: Record<string, ResumeTarget>;
}

export interface ResumeTarget {
  workspace: string | null;
  nativeSessionId: string | null;
}

/**
 * Handing a member's turn to another member of the same chat (DETAILED_DESIGN §16). `takeover` = go on with the work,
 * `review` = check it. The record is the user's handoff message itself (its id is the handoff id).
 */
export type HandoffMode = 'takeover' | 'review';
/** What to do when the source member is still working in this chat: wait for its turn to end, or stop it first. */
export type HandoffWhenBusy = 'wait' | 'stop';

export interface HandoffRequest {
  /** When editing a recovered handoff, copy a file already sent by another version of this handoff. */
  copyBoundAttachments?: boolean;
  /** A reply of the source member in this chat (any message of the turn). */
  sourceMessageId: string;
  /** The only member the handoff message goes to; @mentions in the body do not route it. */
  toAgentId: string;
  mode: HandoffMode;
  /** Default `wait`. Only matters while the source member is working in this chat. */
  whenBusy?: HandoffWhenBusy;
  /** `review` only: run the reviewer's turn in its runtime's read-only mode. Refused (409) when not available. */
  readOnly?: boolean;
  /**
   * `snapshot` of the preview the user saw. When the source turn has ended and the package would now differ (its Git
   * state changed), the send is refused (409, notice code `err.handoffChanged`) so the new content can be shown first.
   */
  snapshot?: string;
}

/**
 * `waiting` = held until the source member's turn in this chat ends; `confirm` = that turn's outcome is unknown (the
 * app stopped during it): sent only when the user says so; `sent` = delivered (its delivery shows the progress).
 */
export type HandoffState = 'waiting' | 'confirm' | 'sent';

export interface HandoffMeta {
  type: 'handoff';
  fromAgentId: string;
  toAgentId: string;
  sourceMessageId: string;
  mode: HandoffMode;
  whenBusy: HandoffWhenBusy;
  readOnly: boolean;
  state: HandoffState;
  /** What the receiver gets after the user's text; filled when it is sent (null while waiting). */
  package: string | null;
}

export interface HandoffPreviewRequest {
  sourceMessageId: string;
  toAgentId: string;
  mode: HandoffMode;
  /** `review`: preview the read-only variant (default: read-only when available). */
  readOnly?: boolean;
}

export interface HandoffPreview {
  fromAgentId: string;
  /** The package as it would be sent now. While `sourceBusy`, the final reply and changes are added when it is sent. */
  package: string;
  /** Identifies `package`; sent back as `HandoffRequest.snapshot`. */
  snapshot: string;
  /** The source member is running a turn in this chat now. */
  sourceBusy: boolean;
  /** Whether the receiver can run a read-only review turn; when not, why (for the greyed option). */
  readOnlyAvailable: boolean;
  readOnlyReason: NoticeText | null;
  /** Working folders of both members in this chat (null = none). */
  fromWorkspace: string | null;
  toWorkspace: string | null;
}

/**
 * Workflows (DETAILED_DESIGN §17): a template of steps HT runs, each member step a message to the member bound to its
 * role. Version 1 is the segment-A audit loop (its structure fixed); version 2 (segment B) is any list of steps:
 * - `task`: a member does something; goes on to `next` once its turn ended normally.
 * - `review`: a member gives a verdict (`workflow_result`); `onPass` / `onNeedsFix` (a new round).
 * - `wait`: the run stops until the user goes on from the card; `prompt` is the note shown to the user.
 * - `parallel`: its `branches` run at the same time; once every branch has ended the run goes on to `next`.
 * Prompts can use variables (`{{task}}`, `{{steps.<key>.reply}}`…, see WORKFLOW_VARIABLES), checked when saved.
 */
export type WorkflowStepKind = 'task' | 'review' | 'wait' | 'parallel';
/**
 * Variables a prompt (or a wait note) may use. `<key>` is another step's key; a step that has not run yet gives an
 * empty value marked as such. `reply`: the last reply of that step's latest attempt that ended normally; `summary` /
 * `findings`: a review's verdict; `brief`: a task step's brief (scope, checks, design; the notes too when not blind).
 * A blind review cannot use `reply` or `brief`.
 */
export const WORKFLOW_VARIABLES = ['task', 'steps.<key>.reply', 'steps.<key>.summary', 'steps.<key>.findings', 'steps.<key>.brief'] as const;
/** Limits of a version-2 template. */
export const WORKFLOW_LIMITS = { roles: 8, steps: 30, branches: 6, stepsPerBranch: 10 } as const;
/** `required`: the run starts only when the member can run read-only; `preferred`: read-only when it can. */
export type WorkflowReadOnly = 'required' | 'preferred' | 'off';

export interface WorkflowRoleDef {
  key: string;
  name: string;
}

/** A branch of a `parallel` step: its steps run in order (a null `next` / `onPass` ends the branch). */
export interface WorkflowBranchDef {
  key: string;
  name: string;
  /** The first one starts the branch. `task`, `review` and `wait` only; transitions stay inside the branch. */
  steps: WorkflowStepDef[];
}

export interface WorkflowStepDef {
  /** Unique in the template (branch steps included): letters, digits, `-` and `_`, ≤40. */
  key: string;
  name: string;
  kind: WorkflowStepKind;
  /** `task` / `review`: key of the role whose member runs the step ('' for `wait` / `parallel`). */
  role: string;
  /** `task` / `review`: sent to the member with the task and the previous turn's handoff package. `wait`: the note on the card. */
  prompt: string;
  /** `parallel` only: 2 to WORKFLOW_LIMITS.branches branches. */
  branches?: WorkflowBranchDef[];
  /** `wait` only: go on by itself after this many minutes (1-10080); the user can go on before. Absent: only the user. */
  minutes?: number;
  /** Review steps only. */
  readOnly?: WorkflowReadOnly;
  /**
   * Review steps only: a blind review. The member gets the task, what changed and the scope and checks of the brief, not
   * the previous member's reply, its name or the chat around; the turn runs in a new native session of its own.
   */
  blind?: boolean;
  /** Wait for the user's approval on the run card before the step is sent. */
  confirmBefore?: boolean;
  /** `task`, `wait`, `parallel`: the step that follows (null = the run, or the branch, is done). */
  next?: string | null;
  /** Review steps: where `pass` and `needs_fix` go (null = done). `needs_fix` starts a new round. */
  onPass?: string | null;
  onNeedsFix?: string | null;
}

export interface WorkflowDef {
  /** 1: the segment-A audit loop (structure fixed). 2: any steps. Templates saved from now on are 2; older runs and templates keep 1. */
  version: 1 | 2;
  name: string;
  roles: WorkflowRoleDef[];
  /** The first step starts the run. */
  steps: WorkflowStepDef[];
  /** Fix rounds (a review's `needs_fix` sending the work back). Default 3. */
  maxRounds: number;
  /** Member turns per run, retries included. Default 12. */
  maxTurns: number;
}

/**
 * Roles whose reviews must come from different members: the first review reached in each branch of a parallel step
 * that decides by them (`onPass` set), as in the cross-audit (also in a copy of it). One list per such step.
 * Preserve repeated roles so validation can reject a single role in two branches.
 */
export function independentReviewRoles(def: Pick<WorkflowDef, 'steps'>): string[][] {
  const out: string[][] = [];
  for (const s of def.steps) {
    if (s.kind !== 'parallel' || s.onPass === undefined) continue;
    const roles = firstReviewRoles(s);
    if (roles.length > 1) out.push(roles);
  }
  return out;
}

/** The role of the first review reached in each branch of a parallel step, in branch order (one per branch that has one). */
export function firstReviewRoles(s: WorkflowStepDef): string[] {
  const roles: string[] = [];
  for (const { steps } of s.branches ?? []) {
    let review: WorkflowStepDef | undefined = steps[0];
    // Non-review steps have one route. The bound also covers a draft with an invalid cycle.
    for (let hops = 0; review && hops < steps.length; hops++) {
      if (review.kind === 'review') {
        roles.push(review.role);
        break;
      }
      const next = review.next;
      review = next ? steps.find((step) => step.key === next) : undefined;
    }
  }
  return roles;
}

export interface WorkflowTemplate {
  /** `builtin:audit-loop`, or the id of a saved template (usable in every chat). */
  id: string;
  builtIn: boolean;
  /** Always null: saved templates are shared by all chats (the field is kept for clients that read it). */
  roomId: string | null;
  /** Saved templates and edited built-in ones: goes up on every save (0: a built-in one as shipped). */
  revision: number;
  def: WorkflowDef;
  updatedAt: string;
  /** A built-in template the user edited: "restore default" brings back the one shipped (in the chat's language). */
  modified?: boolean;
  /** The chats it is offered in, to the user and to members (null or absent: every chat). */
  rooms?: string[] | null;
  /** Goes up whenever those chats are changed (0: never). */
  roomsRevision?: number;
}

export interface WorkflowTemplateList {
  templates: WorkflowTemplate[];
  /** The role bindings (role key -> agent id) and template of the last run started in this chat. */
  last: { templateId: string; bindings: Record<string, string>; roles?: WorkflowRoleDef[] } | null;
  /** Members of the chat whose runtime can run a read-only turn (the rest cannot take a `required` review step). */
  readOnlyAgentIds: string[];
  /** Members whose runtime can open a session of its own for one turn (the rest cannot take a blind review step). */
  blindAgentIds: string[];
}

export interface SaveWorkflowTemplateRequest {
  def: WorkflowDef;
  /** Overwrite this saved or built-in template (409 when `revision` is not its current one); absent = save as new. */
  id?: string;
  /** The chats it is offered in (null: every chat; absent: unchanged, every chat for a new one). */
  rooms?: string[] | null;
  /** With `rooms` for an existing template: the revision of its chats the user saw (409 when changed meanwhile). */
  roomsRevision?: number;
  revision?: number;
}

export interface WorkflowStartRequest {
  templateId: string;
  /** The template as edited in the block, unsaved (same steps as the template; checked by the server). */
  def?: WorkflowDef;
  /** Role key -> agent id; every role bound to a member of the chat. */
  bindings: Record<string, string>;
  /** The member's proposal this start takes up (still pending, in this chat): its card then shows the run. */
  proposalMessageId?: string;
}

export interface WorkflowVerdict {
  verdict: 'pass' | 'needs_fix' | 'blocked';
  summary: string;
  findings: string[];
  /** Doubts about the design itself or better ways; they do not change the verdict (see the `adopt` action). */
  suggestions?: string[];
  /**
   * A review after a fix: items of what the fix was to handle (1-based) that the fixer disputed or did in part, and the
   * reviewer still holds after reading why. Any of them holds the run for the user (`dispute`).
   */
  upheld?: { item: number; reason: string }[];
}

/** How the fixer answered one item it was to handle. */
export interface WorkflowResponse {
  /** 1-based, as numbered in the step message. */
  item: number;
  stance: 'fixed' | 'disputed' | 'partial';
  note: string;
}

/** An item the fixer disputed (or did in part) and the reviewer still holds: the user settles it on the card. */
export interface WorkflowDispute {
  item: number;
  text: string;
  stance: 'disputed' | 'partial';
  /** Why the fixer did not (fully) make it. */
  fixer: string;
  /** Why the reviewer holds it. */
  reviewer: string;
  /** The user's previous instruction, when this is a renewed dispute over a custom ruling. */
  instruction?: string;
}

export const WORKFLOW_RULING_TEXT_MAX = 1000;

/** What the member of a task step leaves for the review (`workflow_brief`); each part may be empty. */
export interface WorkflowBrief {
  /** Files, commit range, what is not part of it. */
  scope: string;
  /** How to build and check it. */
  verify: string;
  /** Build: what it was meant to do; fix: how each problem was handled. */
  intent: string;
  /** What was not checked or is known not done. */
  gaps: string;
  /** Where the design is written: documents and sections, decisions made (given in a blind review too). */
  design: string;
  /** Fix steps: an answer to each item it was to handle. */
  responses?: WorkflowResponse[];
}

/**
 * `pending`: not sent yet (waits for an approval or a limit decision); `running`: sent, the member's turn is not over;
 * then how that turn ended. `skipped`: never sent (the run was cancelled, or the member left first).
 */
export type WorkflowAttemptState = 'pending' | 'running' | 'completed' | 'interrupted' | 'failed' | 'unknown' | 'skipped';

export interface WorkflowAttempt {
  id: string;
  stepKey: string;
  /** 0 for the first pass; each `needs_fix` adds one. */
  round: number;
  /** 1-based count of attempts of this step in this round (a retry is a new attempt). */
  n: number;
  agentId: string;
  readOnly: boolean;
  /** The step message (null while pending). */
  messageId: string | null;
  state: WorkflowAttemptState;
  /** The verdict the run went on by. Given by the user, it has no summary or findings of its own (see `reported`). */
  verdict: WorkflowVerdict | null;
  /** Who gave the verdict: the member through `workflow_result`, or the user on the card. */
  verdictBy: 'agent' | 'user' | null;
  /** The member's own verdict through `workflow_result` (kept when the user decides); null when it gave none. */
  reported?: WorkflowVerdict | null;
  /** Task steps: the member's brief for the review (null: none). */
  brief?: WorkflowBrief | null;
  /** Review steps: indexes of `reported.suggestions` the user adopted. */
  adopted?: number[];
  /**
   * Suggestions the user adopted that this attempt carries: the indexes in `adoptFrom`'s reported suggestions. They go on
   * past waits, reviews and parallel steps until a task step makes them (that one has them too; the steps after it not).
   */
  adopt?: number[];
  /** The review attempt `adopt` refers to (older records: the review the attempt goes on from). */
  adoptFrom?: string;
  /** Review steps: the disputes it held the run for. */
  disputes?: WorkflowDispute[];
  /** Review steps: the disputed items the user chose to have fixed (the rest are not; [] = none). */
  ruling?: number[];
  /** The user's custom instructions for particular items in `ruling`. */
  rulingInstructions?: Record<number, string>;
  /** Wait steps: the note for the user, its variables filled in when the step was reached. */
  note?: string;
  /** Timed wait steps: when the run goes on by itself (set once the step waits; a paused run goes on when resumed). */
  waitUntil?: string;
  /** The user let this attempt go past the run's turn limit (it is sent although the limit has been reached). */
  pastTurnLimit?: boolean;
  /** The user approved this attempt of a `confirmBefore` step (a later hold of it does not ask again). */
  confirmed?: boolean;
  createdAt: string;
  endedAt: string | null;
}

export type WorkflowRunState = 'running' | 'paused' | 'finished' | 'cancelled';

/**
 * Why the run waits for the user. `approval`: a step with `confirmBefore`; `roundLimit` / `turnLimit`: the next step
 * would go past a limit; `outcome`: the turn failed, was interrupted or its outcome is unknown; `noVerdict`: a review
 * turn ended without `workflow_result`; `blocked`: the reviewer said `blocked`; `member`: the bound member left the
 * chat; `user`: paused by the user; `dispute`: the reviewer still holds items the fixer disputed (`disputes`).
 */
/** `needsFix`: a review reported needs_fix, but its step has nowhere to send the work (`onNeedsFix` null). */
export type WorkflowHoldReason = 'approval' | 'roundLimit' | 'turnLimit' | 'outcome' | 'noVerdict' | 'blocked' | 'member' | 'user' | 'dispute' | 'wait' | 'needsFix';

/**
 * What the user can do on the run card (each with the `attemptId` of the hold it answers; 409 when stale):
 * - `approve`: send the pending step (approval and limit holds);
 * - `accept`: count the held attempt as done (`verdict` required for review steps; defaults to the recorded one); on a
 *   `dispute`, `fix` lists the disputed items to have fixed (the others are not);
 * - `retry`: send the held step again as a new attempt;
 * - `pause` / `resume` / `cancel` (no attemptId needed);
 * - `adopt`: on a finished run, send suggestions of a review attempt (`attemptId`, `suggestions`) to a new fix round;
 * - `rebind`: from now on a role is another member of the chat (`role`, `agentId`; no attemptId): steps not sent yet
 *   and later ones go to it, and so does `retry`; a step already running stays with its member.
 */
export type WorkflowAction = 'approve' | 'accept' | 'retry' | 'pause' | 'resume' | 'cancel' | 'adopt' | 'rebind';

export interface WorkflowActionRequest {
  action: WorkflowAction;
  /** approve / accept / retry: the hold the card showed (`run.hold`); another one now is a stale click (409). */
  attemptId?: string;
  reason?: WorkflowHoldReason;
  verdict?: 'pass' | 'needs_fix';
  /** adopt: indexes into the attempt's `reported.suggestions`. */
  suggestions?: number[];
  /** accept on a `dispute`: the items (WorkflowDispute.item) to fix as reviewed. */
  fix?: number[];
  /** accept on a `dispute`: the items to handle according to the user's own instructions. */
  instructions?: { item: number; text: string }[];
  /**
   * approve on a `turnLimit`: let the run take this many more turns from now (1-50; `turnsAllowed` goes up), which
   * also lets the other lines held at the limit go on. Absent: only this attempt goes past the limit.
   */
  turns?: number;
  /** With `turns`: the run's `turnsAllowed` the card showed (another value now: a stale or repeated click, 409). */
  expectedTurnsAllowed?: number;
  /**
   * approve on a `roundLimit` / `turnLimit`: no limit of that kind for the rest of this run (the template's stays), and
   * every line held at it goes on.
   */
  unlimited?: boolean;
  /** rebind: the role (WorkflowRoleDef.key) and the member it goes to. */
  role?: string;
  agentId?: string;
  /** rebind: the run's `bindingsRevision` the card showed (another value now: a stale request, 409). */
  bindingsRevision?: number;
}

/**
 * Where a run is: one per branch that has not ended (one in all for a run without a parallel step). A `wait` step has
 * an attempt too (its `agentId` is ''), so every hold names an attempt.
 */
export interface WorkflowCursor {
  /** null: the main line; else the key of the branch. */
  branch: string | null;
  stepKey: string;
  attemptId: string;
  /** Fix rounds of this line (each `needs_fix` adds one; checked against `maxRounds`). */
  round: number;
  hold: { reason: WorkflowHoldReason; attemptId: string } | null;
}

export interface WorkflowRun {
  id: string;
  roomId: string;
  /** The user's message that started the run (its text is the task); the card is shown on it. */
  messageId: string;
  templateId: string;
  /** The template as it was when the run started (a later edit does not change the run). */
  def: WorkflowDef;
  revision: number;
  bindings: Record<string, string>;
  state: WorkflowRunState;
  hold: { reason: WorkflowHoldReason; attemptId: string | null } | null;
  /** The step the run is at (with parallel branches: the first cursor's; see `cursors`). */
  stepKey: string;
  round: number;
  /** Every line the run is at: one, or one per running branch of a parallel step (empty once the run has ended). */
  cursors: WorkflowCursor[];
  turnsUsed: number;
  /** Turns the run may take: `def.maxTurns` plus what the user let through on the card. */
  turnsAllowed: number;
  /** The user lifted the repair round limit / the turn limit for this run on its card; the template keeps its own. */
  noRoundLimit: boolean;
  noTurnLimit: boolean;
  /** Goes up each time the user gives a role to another member (`rebind` names the one it saw). */
  bindingsRevision: number;
  attempts: WorkflowAttempt[];
  /** Estimated cost of the run's turns (see UsageTotals.costUsd); null when nothing could be priced. */
  costUsd: number | null;
  createdAt: string;
  updatedAt: string;
}

/** The user's message that started a run: the run card. Updated in place (`message.updated`) as the run goes on. */
export interface WorkflowMeta {
  type: 'workflow';
  run: WorkflowRun;
}

/**
 * A workflow a member proposed (Team MCP propose_workflow). Nothing runs until the user starts it from its card, as
 * proposed or edited in the composer's workflow block; a run started so is the user's, like any other (#15150).
 */
export interface WorkflowProposal {
  templateId: string;
  /** The template as the member proposed it (a copy taken then). */
  def: WorkflowDef;
  /** Role key -> agent id. */
  bindings: Record<string, string>;
  task: string;
  proposedBy: string;
  state: 'pending' | 'started' | 'dismissed';
  /** The user's selection at start (another template, other members, the task). The member's fields above stay as proposed. */
  confirmed?: Pick<WorkflowProposal, 'def' | 'bindings' | 'task'> & { templateId?: string };
  /** The message of the run started from it. */
  runMessageId: string | null;
}

/** The member's message carrying a proposal (its card); delivered to no one. */
export interface WorkflowProposalMeta {
  type: 'workflowProposal';
  proposal: WorkflowProposal;
}

/** A step message: sent by the trusted source "Workflow" (senderKind `system`, senderId `workflow`) to one member. */
export interface WorkflowStepMeta {
  type: 'workflowStep';
  runId: string;
  attemptId: string;
  stepKey: string;
  stepName: string;
  round: number;
  toAgentId: string;
  readOnly: boolean;
  /** The task, the previous turn's handoff package and (fix steps) the findings: what the member gets after the prompt. */
  package: string;
}

/** A nonblocking question delivered with a native agent message. Answers are ordinary user replies. */
export interface MemberQuestion {
  title: string;
  options?: string[];
}

/** Where native items/requests came from. `nativeItemId`/`nativeRequestId` are the runtime's own ids. */
export type MessageMeta =
  | WorkflowMeta
  | WorkflowStepMeta
  | WorkflowProposalMeta
  /** A user message handing a member's turn to another member (see HandoffMeta). */
  | HandoffMeta
  /**
   * A slash command the local user sent to one member (`@handle /name args`, the whole message). Run through the
   * runtime's own protocol method; never sent as chat text, never part of other members' context, never relayed.
   * A group command uses ALL_HANDLE as agentId; its deliveries identify the selected members.
   */
  | { type: 'command'; agentId: string; name: string; args: string; skill?: true }
  /** A user message posted by a scheduled task when it ran (an ordinary chat message otherwise). */
  | { type: 'scheduled'; scheduleId: string }
  /** A user message withdrawn before any member got it: its text, attachments and deliveries are gone. */
  | { type: 'withdrawn' }
  /** System notice written by the server: `notice` is the translatable form of the body. */
  | {
      type: 'notice';
      notice: NoticeText;
      /** A member's stored session could not be resumed: the user decides what happens (see `Core.chooseSession`). */
      sessionChoice?: SessionChoice;
      /** A member's plan limit was reached: send again after the reset, or hand off (see `Core.quotaResend`). */
      quota?: QuotaChoice;
      /** Turns cut off when the app quit or stopped: continue them (see `Core.resumeTurn`). */
      resume?: ResumeChoice;
      /** A member's reply that ended as a notice (failed, no text): how the member was billed then. */
      billing?: RuntimeBilling | null;
      /** A member's reply (e.g. to `/diff`): the folder it was about. */
      cwd?: string | null;
    }
  | {
      type: 'chat';
      runtime: RuntimeKind;
      questionnaire?: { questions: MemberQuestion[]; answers?: string[] };
      nativeTurnId?: string;
      nativeItemId?: string;
      phase?: string | null;
      /** Set when the agent posted this through the Team MCP `send_message` tool (not its turn reply). */
      via?: 'team_mcp';
      intent?: MessageIntent | null;
      /** The folder the member's turn ran in (a handoff of that turn names it, even after the member moved). */
      cwd?: string | null;
      /** How the member was billed when it wrote this (absent on older messages: its current billing is shown). */
      billing?: RuntimeBilling | null;
    }
  | {
      type: 'activity';
      runtime: RuntimeKind;
      nativeTurnId?: string;
      nativeItemId: string;
      activity: ActivityKind;
      /** One-line summary, e.g. the command line or "修改 2 个文件". */
      title: string;
      /** Longer details (command output tail, diff), shown collapsed. */
      detail?: string | null;
      /** Runtime's own status string, e.g. inProgress / completed / failed / declined. */
      nativeStatus?: string | null;
      /** The folder the member's turn ran in. */
      cwd?: string | null;
      /** fileChange only: the files and their diffs (absent on older messages). */
      files?: FileChange[];
      /** `title` as a translatable text (absent on older messages and for raw command lines). */
      label?: NoticeText;
    }
  | {
      type: 'approval';
      runtime: RuntimeKind;
      nativeTurnId?: string;
      nativeItemId?: string | null;
      /** JSON-RPC id of the runtime's server request; the decision must be sent back on this exact id. */
      nativeRequestId: string;
      /** Native method, e.g. item/commandExecution/requestApproval. */
      nativeMethod: string;
      title: string;
      detail?: string | null;
      /**
       * pending → waiting for a human; resolved → answered (by the user in the group, or the runtime's own lifecycle);
       * cancelled → the turn ended / was interrupted / the process restarted first (never approved).
       */
      state: 'pending' | 'resolved' | 'cancelled';
      /** Native decision value sent back (e.g. accept, decline, allow, deny) or reported by the runtime. */
      decision?: string | null;
      /** Decisions the user may choose while pending (Phase 5). Absent on older messages: not answerable. */
      options?: ApprovalDecision[];
      /** Set when the local user decided in the group chat. */
      decidedBy?: 'user' | null;
      userDecision?: ApprovalDecision | null;
      decidedAt?: string | null;
      /** Working directory of the agent that asked (scope shown on the card). */
      workspace?: string | null;
      /** `title` as a translatable text (absent on older messages). */
      label?: NoticeText;
      /** The runtime's own reason for asking, shown on its own line (older messages have it inside `detail`). */
      reason?: string | null;
      /** Chat members: the command prefix that `allow_prefix` lets through for the rest of the session. */
      prefix?: string | null;
      /** Claude Code: the rules and folders that `allow_session` adds for the rest of the session. */
      scope?: string | null;
      /** The runtime asks for answers (questions, an MCP form, a link to open): `allow` sends them. */
      form?: ApprovalForm;
      /** What the user answered, as shown on the card (secret fields left out). */
      answers?: Record<string, string>;
    };

/** One field of a native form, as the runtime described it. */
export type ApprovalField =
  | {
      kind: 'choice';
      id: string;
      label: string;
      header?: string | null;
      description?: string | null;
      options: { value: string; label: string; description?: string | null }[];
      multiple: boolean;
      /** A typed answer may be given instead of the options. */
      other: boolean;
      required: boolean;
      default?: string[] | null;
      minItems?: number | null;
      maxItems?: number | null;
    }
  | {
      kind: 'text';
      id: string;
      label: string;
      header?: string | null;
      description?: string | null;
      secret: boolean;
      format?: 'email' | 'uri' | 'date' | 'date-time' | null;
      required: boolean;
      default?: string | null;
      minLength?: number | null;
      maxLength?: number | null;
    }
  | {
      kind: 'number';
      id: string;
      label: string;
      description?: string | null;
      integer: boolean;
      required: boolean;
      default?: number | null;
      min?: number | null;
      max?: number | null;
    }
  | { kind: 'boolean'; id: string; label: string; description?: string | null; required: boolean; default?: boolean | null };

/** A native request that asks for answers. No fields + no url = a plain allow / deny question. */
export interface ApprovalForm {
  fields: ApprovalField[];
  /** URL mode: the user finishes something on this page, then confirms. */
  url?: string | null;
}

/** The user's answers, by field id: text → string, number → number, boolean → boolean, choice → chosen option values and/or a typed answer. */
export type ApprovalAnswerValue = string | number | boolean | { selected: string[]; other?: string | null };
export type ApprovalAnswers = Record<string, ApprovalAnswerValue>;

/**
 * A human decision on a native approval request, chosen by the local user in the group chat.
 * allow = this request only; allow_session = the runtime's own session-scoped approval (Codex acceptForSession; for
 * chat members: this exact command, or this file, for the rest of the session); allow_prefix = chat members: commands
 * that start with the request's `prefix` for the rest of the session; allow_all_edits = chat members: every file write
 * for the rest of the session; allow_always = Codex app approvals (Computer Use "Allow Codex to use Chrome?"): this app
 * from now on, kept in the browser settings until removed there; deny = refuse (the turn continues and the agent may
 * try something else).
 */
export type ApprovalDecision = 'allow' | 'allow_session' | 'allow_prefix' | 'allow_all_edits' | 'allow_always' | 'deny';

/** Optional label an agent attaches via Team MCP. Informational only; it never grants anything. */
export type MessageIntent = 'chat' | 'progress' | 'blocked' | 'help' | 'review';

export interface RuntimeCapabilities {
  streaming: boolean;
  nativeTools: boolean;
  nativeApprovals: boolean;
  interrupt: boolean;
  resume: boolean;
  steer: boolean;
  teamMcp: boolean;
  /** Takes the fixed Harness Team rules once per native session through an official instructions option. */
  standingInstructions: boolean;
  /** Slash commands members of this runtime offer in the chat (`@handle /name`). Absent = none. */
  commands?: RuntimeCommand[];
  /**
   * A skill turn (`@handle /skill args`) carries the normal Harness Team turn text next to the native skill input
   * (Codex: a `skill` input item beside the text). Absent/false = the skill is sent bare as `/name args`, which the
   * runtime expands itself (Claude Code), so the member sees no chat context in that turn.
   */
  skillContext?: boolean;
  /**
   * The runtime itself lists skills for its members (`GET /api/agents/:id/commands` asks it). Set by the registry for
   * adapters with `listSkills`. Absent/false (API members, …) = no skills: the composer neither asks nor shows a
   * Skills section for such a member.
   */
  skills?: boolean;
  /**
   * A bare slash command runs without the member's saved model, effort and permission mode (Codex: review/start and
   * thread/compact/start take no overrides), so a changed setting is still pending after it.
   */
  commandsSkipConfig?: boolean;
}

/**
 * A slash command offered in the chat. `native` = run through the runtime's own protocol method (never sent as chat
 * text); `settings` = changed in the member's settings, where Harness Team keeps what the runtime is started with.
 */
export interface RuntimeCommand {
  name: string;
  description: Localized;
  /** What may follow the name, e.g. "[instructions]"; absent = takes no arguments (skills always take them). */
  args?: Localized | null;
  /**
   * `skill` = a skill or custom command installed for this member's runtime (listed per member, see AgentCommands);
   * `session` = Harness Team starts a new native session for the member in this chat (the old one stays in the
   * runtime's own session list); `diff` = Harness Team shows the git changes in the member's working folder (no turn).
   */
  action: 'native' | 'settings' | 'skill' | 'session' | 'diff';
  /** Skills: where it is installed (user, project, a plugin …) as the runtime reports it. */
  source?: Localized | null;
}

/** Batch commands have a dispatchable implementation for everyone. Member settings and workspace skills are individual. */
export function commonRuntimeCommands(lists: readonly (readonly RuntimeCommand[])[]): RuntimeCommand[] {
  const dispatchable = (command: RuntimeCommand) => command.action !== 'settings' && command.action !== 'skill';
  return (lists[0] ?? []).filter(dispatchable).flatMap((command) => {
    const matches = lists.map((list) => list.find((c) => c.name === command.name && dispatchable(c)));
    if (matches.some((c) => !c)) return [];
    return [{ ...command, args: matches.every((c) => c?.args) ? command.args : null }];
  });
}

/**
 * `GET /api/agents/:id/commands`: what `@handle /` offers for one member. `commands` = the runtime's built-in commands
 * of Harness Team (always first); `skills` = skills the member's own runtime reports as installed for its workspace
 * (never the runtime's own built-in commands). Members on an API / plan-key provider list no skills.
 */
export interface AgentCommands {
  agentId: string;
  commands: RuntimeCommand[];
  skills: RuntimeCommand[];
  /** Why the skills could not be listed (shown in the list); null = listed (possibly none). */
  skillsError: Localized | null;
  /** Listed, but some skills failed to load (shown under the list). */
  skillsWarning: Localized | null;
  fetchedAt: string;
}

/**
 * `@handle /name args` (or `/name @handle args`) as the whole message: the handle as typed, the command name (lower
 * case) and the arguments.
 */
export function parseSlashCommand(text: string): { handle: string; name: string; args: string; commandFirst: boolean } | null {
  const command = parseAddressedSlashCommand(text);
  return command?.handles.length === 1 ? { handle: command.handles[0]!, name: command.name, args: command.args, commandFirst: command.commandFirst } : null;
}

/**
 * A slash command for the members mentioned right before it (`@a @b /name args`) or, with nothing before it, right
 * after its name (`/name @a @b args`, #24069; `commandFirst`). Mentions further on are part of the arguments, not
 * recipients. `/flow` first is the chat's workflow command: mentions after it are its task's text.
 */
export function parseAddressedSlashCommand(text: string): { handles: string[]; name: string; args: string; commandFirst: boolean } | null {
  const handlesOf = (mentions: string) => mentions.trim().split(/\s+/).map((handle) => handle.slice(1));
  const m = /^\s*((?:@[^\s@]+\s+)+)\/([A-Za-z][\w:-]*)(?:\s+([\s\S]*))?$/.exec(text);
  if (m) return { handles: handlesOf(m[1]!), name: m[2]!.toLowerCase(), args: (m[3] ?? '').trim(), commandFirst: false };
  // The arguments start with something other than "@": an "@" right after the recipients that names no member
  // ("/name @a @", "/name @a @b@c") makes no command of it, not an argument (#24654).
  const f = /^\s*\/([A-Za-z][\w:-]*)((?:\s+@[^\s@]+)+)(?:\s+([^\s@][\s\S]*))?\s*$/.exec(text);
  if (!f || f[1]!.toLowerCase() === 'flow') return null;
  return { handles: handlesOf(f[2]!), name: f[1]!.toLowerCase(), args: (f[3] ?? '').trim(), commandFirst: true };
}

/**
 * The name of a command written first ("/name @…", not "/flow"), also when what follows its "@" is no member name
 * ("/name @", "/name @a@b"): such a message is a command, never one for the default member or chat.
 */
export function commandFirstName(text: string): string | null {
  const m = /^\s*\/([A-Za-z][\w:-]*)\s+@/.exec(text);
  return m && m[1]!.toLowerCase() !== 'flow' ? m[1]!.toLowerCase() : null;
}

/**
 * Concrete integration behind a runtime kind. Kept distinct on purpose: these are native harnesses with their
 * own tools, sessions and auth, not interchangeable "LLM providers".
 * - codex-app-server: official `codex app-server` (ChatGPT login)
 * - claude-native-cli: user's unmodified `claude` CLI in -p stream-json mode (claude.ai subscription login)
 * - claude-agent-sdk-api: planned, Claude Agent SDK with the user's own Console API key (not implemented)
 */
export type RuntimeBackend = 'mock' | 'codex-app-server' | 'claude-native-cli' | 'claude-agent-sdk-api' | 'antigravity-acp' | 'dsh-acp' | 'opencode-acp' | 'cursor-acp' | 'grok-acp' | 'kimi-acp' | 'copilot-acp' | 'codebuddy-acp' | 'pi-rpc' | 'chat-api';

export interface RuntimeDescriptor {
  kind: RuntimeKind;
  /** Which integration serves this kind (absent for placeholders). */
  backend?: RuntimeBackend | null;
  label: string;
  isMock: boolean;
  /** Whether this runtime can currently be used to create agents. */
  available: boolean;
  /** Human-readable reason when unavailable (e.g. "not implemented until Phase 2"). */
  note: Localized | null;
  /**
   * False when the CLI was not found, could not run or is too old: nothing of this kind can run (not even on a model
   * provider). Absent = true.
   */
  installed?: boolean;
  /** Short reason, shown on the runtime's card, when it cannot be chosen (not found, too old, not logged in…). */
  problem?: Localized | null;
  /** This runtime needs an absolute folder at execution; the user may leave it to the chat. */
  requiresWorkspace: boolean;
  /** Detected native version, e.g. "codex-cli 0.166.0-alpha.6". */
  version?: string | null;
  /** How the harness's own login is billed, as detected (null = unknown or not logged in). Never changed by Harness Team. */
  billing?: RuntimeBilling | null;
  capabilities: RuntimeCapabilities;
  /** A newer release of the CLI Harness Team runs, for an npm install it can name (null = none, or not known). */
  update?: RuntimeUpdate | null;
  /** Codex on Windows: an update of the Codex app that Harness Team's Codex process keeps from installing. */
  desktopUpdate?: CodexDesktopUpdate | null;
}

/** RuntimeDescriptor.update: only shown, never installed by Harness Team. */
export interface RuntimeUpdate {
  /** The installed package's version (read from its package.json). */
  current: string;
  /** The newest release on npm (its `latest` tag). */
  latest: string;
  /** What updates it, for the user to copy (e.g. `npm i -g @openai/codex@latest`). */
  command: string;
}

/**
 * RuntimeDescriptor.desktopUpdate. `blocked`: Windows could not install the Codex app `to` because the old `from` is in
 * use by Harness Team's Codex process; `releasing`: waiting for the Codex members' current turns to end; `released`:
 * that process was ended and messages to Codex members wait until the app is updated (or the user goes on); `stale`:
 * the app was updated, but Codex's settings still point to the removed `from` until the Codex app is opened once.
 */
export interface CodexDesktopUpdate {
  state: 'blocked' | 'releasing' | 'released' | 'stale';
  from: string;
  to: string | null;
  /** released: processes of the old app that could not be ended. */
  left?: number;
  /** released: what Harness Team's Codex process had started could not be looked at, so it is not known whether it all ended. */
  unverified?: boolean;
}

// ---- Remote access ----

export interface RemoteDevice {
  id: string;
  name: string;
  /** e.g. 'ios', 'android', 'windows', 'mac', 'other'. */
  platform: string;
  addedAt: string;
  lastSeenAt: string | null;
  online: boolean;
}

/** Another computer this one connects to (paired with its code). */
export interface RemoteComputer {
  desktopId: string;
  name: string;
  addedAt: string;
  /** While the list is being watched (the Remote dialog is open); null otherwise. */
  state: 'connecting' | 'offline' | 'online' | 'removed' | null;
}

export interface RemoteState {
  /** False when this build has no relay configured. */
  available: boolean;
  relay: 'off' | 'connecting' | 'online' | 'offline';
  desktopName: string;
  devices: RemoteDevice[];
  /** Open pairing (the code itself only comes back from POST /api/remote/pairing). */
  pairing: null | { expiresAt: string; request: null | { id: string; name: string; platform: string } };
  /** Computers this one connects to. */
  computers: RemoteComputer[];
  /** Connecting to another computer with its code: reaching it, then waiting for the user there to allow it. */
  joining: null | 'connecting' | 'confirming';
  /** Why the last attempt to connect to a computer failed (cleared by the next). */
  joinError: { en: string; zh: string } | null;
}

export interface RemotePairing {
  /** 8 symbols, shown as XXXX-XXXX. */
  code: string;
  /** Phone link carried by the QR code. */
  url: string;
  expiresAt: string;
}

// ---- WebSocket server -> client events ----

export type ServerEvent =
  | { type: 'hello'; serverVersion: string; eventSeq: number; /** Members operate this computer now (desktop control). */ desktopBusy?: boolean }
  | { type: 'room.created'; eventSeq: number; room: Room }
  | { type: 'agent.created'; eventSeq: number; agent: AgentWithStatus }
  | { type: 'agent.updated'; eventSeq: number; agent: AgentWithStatus }
  | { type: 'member.added'; eventSeq: number; roomId: string; agentId: string }
  /** The agent left the room (removed by the user, or deleted). The agent itself may still exist. */
  | { type: 'member.removed'; eventSeq: number; roomId: string; agentId: string }
  /** The room's member list was put in a new order (dragged in the members panel). */
  | { type: 'members.reordered'; eventSeq: number; roomId: string; agentIds: string[] }
  | {
      type: 'agent.status';
      eventSeq: number;
      agentId: string;
      /** Overall status (see AgentWithStatus). */
      status: AgentStatus;
      /** The chat that changed, and the member's status there. */
      roomId?: string;
      roomStatus?: 'idle' | 'working' | 'waiting';
      busyIn?: Record<string, 'working' | 'waiting'>;
      steerIn?: string[];
    }
  | { type: 'context.updated'; eventSeq: number; roomId: string; agentId: string; usage: ContextUsage | null }
  | { type: 'message.created'; eventSeq: number; message: Message }
  /** `offset` = body length before this delta, so clients can reconcile deltas with a (partially flushed) snapshot. */
  | { type: 'message.delta'; eventSeq: number; roomId: string; messageId: string; offset: number; delta: string }
  | { type: 'message.updated'; eventSeq: number; message: Message }
  | { type: 'room.updated'; eventSeq: number; room: Room }
  /** The room and everything in it were deleted by the local user. */
  | { type: 'room.deleted'; eventSeq: number; roomId: string }
  | { type: 'delivery.updated'; eventSeq: number; delivery: DeliveryInfo }
  /** A scheduled task was created, changed or ran. */
  | { type: 'schedule.updated'; eventSeq: number; schedule: ScheduledTask }
  | { type: 'schedule.deleted'; eventSeq: number; roomId: string; scheduleId: string }
  /** A workflow template was saved or deleted in the chat (load the list again). */
  /** The saved templates changed (they are shared by all chats). */
  | { type: 'workflow-templates.updated'; eventSeq: number }
  /** The default member avatars changed (set or removed in the settings or the member dialog). */
  | { type: 'avatar-defaults.updated'; eventSeq: number; defaults: AvatarDefaults }
  /** The installed runtimes were detected again (Check again in the add-member form). */
  | { type: 'runtimes.updated'; eventSeq: number; runtimes: RuntimeDescriptor[] }
  /** A harness reported how much of its plan is used. */
  | { type: 'plan-usage.updated'; eventSeq: number; usage: PlanUsage }
  /** Remote access changed: devices, their connections, the relay connection or pairing. */
  | { type: 'remote.updated'; eventSeq: number; remote: RemoteState }
  /** The user's language, theme, colors, name or picture changed (in any window or on a paired device). */
  | ({ type: 'ui-prefs.updated'; eventSeq: number } & UiPrefsSnapshot)
  /** The chat list was dragged into another order (in any window or on a paired device). */
  | { type: 'sidebar-order.updated'; eventSeq: number; order: SidebarOrder }
  /** The team's settings changed (in any window or on a paired device). */
  | { type: 'team-settings.updated'; eventSeq: number; settings: TeamSettings }
  /** Whether a member's desktop control step is under way (the app shows Stop while it is). */
  | { type: 'desktop.busy'; eventSeq: number; busy: boolean }
  /** The voice input component changed: installed, downloading (progress), removed or failed. */
  | { type: 'voice.updated'; eventSeq: number; voice: VoiceState }
  /** Output of a chat's terminal tab; `seq` counts per tab (a snapshot names the last one it holds). */
  | { type: 'terminal.data'; eventSeq: number; roomId: string; tabId: string; seq: number; data: string }
  /** A terminal tab opened or changed (running, exited, title). */
  | { type: 'terminal.tab'; eventSeq: number; roomId: string; tab: TerminalTab }
  | { type: 'terminal.closed'; eventSeq: number; roomId: string; tabId: string }
  /** The global terminal shell changed. */
  | { type: 'terminal.settings'; eventSeq: number; selected: TerminalShellId };

// ---- Chat terminals (docs/TERMINAL_DESIGN.md) ----

/** pwsh / powershell / gitbash / cmd on Windows, `wsl:<distro>`, or a POSIX shell's name (bash, zsh, fish). */
export type TerminalShellId = string;

export interface TerminalShell {
  id: TerminalShellId;
  label: string;
  available: boolean;
  /** Why it cannot be chosen (not installed, no WSL distribution…). */
  reason?: { zh: string; en: string };
  /** Members can run commands in it (it reports where each command ends and its exit code). */
  agent: boolean;
}

export interface TerminalShellsResponse {
  /** This computer can run terminals at all (false: `why`). */
  supported: boolean;
  why?: { zh: string; en: string };
  shells: TerminalShell[];
  /** The global terminal shell (TERMINAL_DESIGN §2). */
  selected: TerminalShellId;
}

export interface TerminalTab {
  id: string;
  roomId: string;
  title: string;
  shell: TerminalShellId;
  cwd: string;
  /** Who opened it: members type only into tabs they opened. */
  owner: { kind: 'user' } | { kind: 'agent'; agentId: string };
  /** A command a member sent is still running. */
  running: boolean;
  /** The shell ended (the tab stays until closed). */
  exitCode?: number;
  createdAt: string;
  /** Its size now, set by this computer's panel; a paired device shows it at this size (scaled to fit). */
  cols: number;
  rows: number;
}

/**
 * Which runtimes' own command tools follow the global terminal shell once the user has chosen one (TERMINAL_DESIGN
 * §2): `all` (any member shell), `bash` (only when it is Git Bash / bash). Others use their own shell; API members'
 * run_command always follows.
 */
export const RUNTIME_SHELL_FOLLOW: Partial<Record<string, 'all' | 'bash'>> = { claude: 'all', opencode: 'bash', chat: 'all' };

export interface TerminalSnapshot {
  /** The screen and scrollback, to write into a fresh terminal view. */
  data: string;
  /** The last `terminal.data` seq it holds: later chunks follow it. */
  seq: number;
}

/** Distributes Omit over a union so each event variant keeps its own fields. */
export type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;

export type ServerEventInput = DistributiveOmit<Exclude<ServerEvent, { type: 'hello' }>, 'eventSeq'>;

// ---- HTTP API payloads ----

/**
 * The user withdrew a message of theirs that is still queued. `removed`: nobody had it yet, so the message is left as
 * a "withdrawn" mark and its text and attachments come back for editing. Otherwise some members already got it: only the queued copies are
 * cancelled (`cancelled` of them) and the message stays. For agent relays, cancellation always keeps the original.
 */
export type WithdrawMessageResponse =
  | { removed: true; body: string; attachments: AttachmentInfo[] }
  | { removed: false; cancelled: number };

export interface CreateAgentRequest {
  /** Chat context for native configuration validation; does not pin a member to its current project. */
  roomId?: string;
  /**
   * The billing the form showed for the chosen model (the default model on "follow"), for a runtime billed per model by
   * logins the user can change (pi): what the member was told. Absent: the Core reads the folder's model list.
   */
  billingShown?: RuntimeBilling | null;
  /** Optional: when omitted or empty the Core generates a unique handle from the display name / runtime. */
  handle?: string;
  displayName: string;
  runtimeKind: RuntimeKind;
  workspace?: string;
  /**
   * Phase 5: create a separate Git worktree of `workspace` (a Git repository) for this agent, on a new branch
   * `ht/<handle>` from the repository's current HEAD, so it can edit in parallel without touching the same files.
   * A worktree only separates working copies; it is not a security sandbox.
   */
  worktree?: boolean;
  /** Native model id from the runtime's catalog; omitted/null = follow the runtime's default configuration. */
  model?: string | null;
  /** Effort supported by the chosen model; omitted/null = the runtime's default. */
  effort?: string | null;
  /** One of the model's speeds or STANDARD_SPEED; omitted/null = follow the runtime's own configuration. */
  speed?: string | null;
  /** Agent.contextWindow (CONTEXT_WINDOW_RANGES runtimes only); omitted/null = the model's own window. */
  contextWindow?: number | null;
  /** Agent.autoCompact (AUTO_COMPACT_RANGE runtimes only); omitted/null = the runtime's own setting. */
  autoCompact?: number | null;
  /** Agent.contextTier (CONTEXT_TIERS runtimes only); omitted/null = the runtime's own setting. */
  contextTier?: string | null;
  /** One of PERMISSION_MODES[runtimeKind]; omitted/null = follow the user's own runtime configuration. */
  permissionMode?: PermissionMode | null;
  /** PERMISSION_WARNING_VERSION, sent only after the user confirmed the warning for a mode in RISKY_PERMISSION_MODES. */
  acknowledgePermissionRisk?: string;
  /** Antigravity members only; omitted = restricted. 'full' needs `acknowledgeCollabRisk`. */
  collabMode?: CollabMode;
  /** COLLAB_WARNING_VERSION, sent only after the user ticked the full-mode warning. */
  acknowledgeCollabRisk?: string;
  /** Omitted/null = follow the room's language. */
  language?: AgentLanguage | null;
  /** Claude Code members only (refused otherwise); omitted = off. The app ticks it for a new Claude Code member. */
  chrome?: boolean;
  /** Runtime members whose runtime takes MCP servers (refused otherwise); omitted = off. */
  browser?: boolean;
  /** Runtime members: Harness Team's desktop control (Agent.desktop). */
  desktop?: boolean;
  /** Chat members: the provider whose `model` they call (required for runtimeKind 'chat', refused otherwise). */
  providerId?: string;
  /** Chat members only; omitted fields take the defaults (DEFAULT_CHAT_MEMBER). */
  chat?: Partial<ChatMemberSettings>;
}

/** Only these can change after creation. Handle, runtime and workspace are fixed (sessions and @mentions depend on them). */
export interface UpdateAgentRequest {
  roomId?: string;
  /**
   * The billing the form showed for the chosen model (the default model on "follow"), for a runtime billed per model by
   * logins the user can change (pi): what the member was told. Absent: the Core reads the folder's model list.
   */
  billingShown?: RuntimeBilling | null;
  /** Set together with the settings checked in this folder. Null follows the chat again. */
  roomWorkspace?: string | null;
  displayName?: string;
  model?: string | null;
  effort?: string | null;
  speed?: string | null;
  contextWindow?: number | null;
  autoCompact?: number | null;
  contextTier?: string | null;
  permissionMode?: PermissionMode | null;
  /** PERMISSION_WARNING_VERSION, sent only after the user confirmed the warning for a mode in RISKY_PERMISSION_MODES. */
  acknowledgePermissionRisk?: string;
  /** A data URL matching AGENT_AVATAR_RE, or null to go back to the letter mark. */
  avatar?: string | null;
  /** Antigravity members only. 'full' needs `acknowledgeCollabRisk`. */
  collabMode?: CollabMode;
  /** COLLAB_WARNING_VERSION, sent only after the user ticked the full-mode warning. */
  acknowledgeCollabRisk?: string;
  /** null = follow the room's language. */
  language?: AgentLanguage | null;
  /** Claude Code members only: Claude in Chrome on or off (the idle process restarts on the same session). */
  chrome?: boolean;
  /** Runtime members: Harness Team's browser on or off (the idle session reopens on the same native session). */
  browser?: boolean;
  /** Runtime members: Harness Team's desktop control on or off (the idle session reopens on the same native session). */
  desktop?: boolean;
  /** Chat members only: `model` is another model of the same provider; these change the member's own settings. */
  chat?: Partial<ChatMemberSettings>;
}

export interface UpdateAgentResponse {
  agent: AgentWithStatus;
  /** now = applies from the next turn (agent idle); after_turn = saved, the running turn keeps its config. */
  applies: 'now' | 'after_turn' | 'unchanged';
}

/** Member detail view: native sessions per room (exact ids) and what the runtime reported. */
export interface AgentSessionDetail {
  roomId: string;
  roomName: string | null;
  nativeSessionId: string;
  status: 'active' | 'lost' | 'closed' | string;
  /** True when a native session/process is open in this server run. */
  live: boolean;
  /** Settings the runtime reported when the session was opened (auth, permissions, sandbox, model), one per line. */
  info: NoticeText[] | null;
}

export interface AgentDetailResponse {
  agent: AgentWithStatus;
  sessions: AgentSessionDetail[];
}

/**
 * A member that was working when a message was sent with `steer`, but gets it with its next turn instead:
 * `unsupported` = its runtime cannot add a message to a running turn.
 */
export interface SteerSkip {
  agentId: string;
  handle: string;
  reason: 'unsupported';
}

/** A queued message the user added to the running turn: the members it could not go to now (it stays queued for them). */
export interface SteerQueuedResponse {
  queued: SteerSkip[];
}

export interface PostMessageResponse {
  message: Message;
  /** Only for a message sent with `steer`. */
  queued?: SteerSkip[];
}

export interface RoomSnapshot {
  room: Room;
  members: AgentWithStatus[];
  messages: Message[];
  /** Deliveries whose source message is in `messages`. */
  deliveries: DeliveryInfo[];
  /** Queued user/member messages older than the latest history page, with all their delivery states. */
  queuedBeforePage?: OlderMessages;
  schedules: ScheduledTask[];
  /** The last available context usage for each member in this chat, by agent id. */
  context?: Record<string, ContextUsage>;
  /**
   * The last event published before this was read: a member status from a later event the client already applied is
   * newer than `members` here.
   */
  eventSeq?: number;
}

/** How full a member's context window is in one chat (its session there), as its harness last reported it. */
export interface ContextUsage {
  usedTokens: number;
  maxTokens: number;
  /** Estimated from the API member's conversation and request settings. */
  estimated?: true;
  /** 0–100. */
  percent: number;
  /** Tokens at which the harness compacts the conversation on its own (null = not reported). */
  compactAt: number | null;
  /** How a threshold was derived when the harness did not report it directly. */
  compactAtSource?: 'setting' | 'estimate';
  checkedAt: string;
}

/** GET /api/rooms/:id/messages?beforeSeq=…: the page before the oldest loaded message, with its deliveries. */
export interface OlderMessages {
  messages: Message[];
  deliveries: DeliveryInfo[];
}

export interface CreateScheduleRequest {
  /** One or more members; null = every member (`@all`). */
  agentIds: string[] | null;
  prompt: string;
  repeat: ScheduleRepeat;
  enabled?: boolean;
}

export interface UpdateScheduleRequest {
  agentIds?: string[] | null;
  prompt?: string;
  repeat?: ScheduleRepeat;
  enabled?: boolean;
  /** The task's `revision` the user saw: refused (409) when it changed since. */
  revision?: number;
}

export interface ApiError {
  error: string;
}

/** Applies a streamed delta to a body that may already contain part of it (e.g. after a resync). */
export function applyDelta(body: string, offset: number, delta: string): string | null {
  if (offset > body.length) return null; // gap: wait for the final message.updated
  const end = offset + delta.length;
  if (end <= body.length) return body; // already included
  return body + delta.slice(body.length - offset);
}

/**
 * Handles may use letters and digits of any script (Chinese, Japanese, Cyrillic…) plus "_" and "-", starting with a
 * letter; length is counted in code points. Kept as typed apart from NFKC (full-width -> half-width).
 */
export const HANDLE_PATTERN = /^\p{L}[\p{L}\p{M}\p{N}_-]{0,31}$/u;
export const HANDLE_MAX = 32;
export const handleLength = (h: string): number => [...h].length;

/** Same key everywhere a handle is compared (dedupe, mentions, assignees): NFKC + lower case. */
export const handleKey = (h: string): string => h.normalize('NFKC').toLowerCase();

/** `@all` addresses every agent member of the room; it can never be an agent handle. */
export const ALL_HANDLE = 'all';
export const RESERVED_HANDLES = new Set([ALL_HANDLE, 'user', 'system', 'everyone', 'here']);

const ASCII_WORD = /[A-Za-z0-9_-]/;

/**
 * Extract @handles (as `handleKey`s) from a message body. "@" must start the text or follow a character that is not
 * an ASCII letter/digit/_/@, so "mail a@b.com" is not a mention while "请@codex 看" is.
 *
 * With `known` (the room's handles), a token also matches the longest known handle it starts with when the next
 * character is not an ASCII letter/digit/_/-: scripts without spaces work ("@codex-前端请看" -> codex-前端), while
 * "@codex-frontend2" never matches "codex-frontend".
 */
/** A path as typed or pasted, without surrounding spaces and the quotes of Explorer's "Copy as path". */
export function unquotePath(path: string): string {
  const p = path.trim();
  return p.length >= 2 && (p[0] === '"' || p[0] === "'") && p[p.length - 1] === p[0] ? p.slice(1, -1).trim() : p;
}

export function parseMentions(body: string, known?: Iterable<string>): string[] {
  const out = new Set<string>();
  const keys = known ? [...new Set([...known].map(handleKey))].sort((a, b) => b.length - a.length) : null;
  const re = /(^|[^A-Za-z0-9_@])@(\p{L}[\p{L}\p{M}\p{N}_-]*)/gu;
  // Only the token is normalized: NFKC on the whole body would turn a full-width "＠" (used to quote without
  // waking anyone) into a real "@".
  for (const m of body.matchAll(re)) {
    const token = handleKey(m[2] ?? '');
    if (!token) continue;
    if (!keys || keys.includes(token)) {
      out.add(token);
      continue;
    }
    const hit = keys.find((k) => token.startsWith(k) && !ASCII_WORD.test(token.charAt(k.length)));
    if (hit) out.add(hit);
  }
  return [...out];
}

// ---- Chat members: model providers called with the user's own API key ----

/** Wire format of a model API. The Base URL is written up to the version; the format appends the path. */
export type ChatApiFormat = 'openai_chat' | 'anthropic' | 'openai_responses' | 'gemini';
export const CHAT_API_FORMATS: readonly ChatApiFormat[] = ['openai_chat', 'anthropic', 'openai_responses', 'gemini'];

/** Per-member settings of a chat member (stored in its config). */
export interface ChatMemberSettings {
  /** Read-only project tools (list_dir, glob, read_file, search) in the room's project folder. */
  projectTools: boolean;
  /** The model's native web search, when the model has the capability. */
  webSearch: boolean;
  /** fetch_url: GET requests Harness Team makes for the model, each approved by the user unless in full access. */
  webFetch: boolean;
  /** Browser tools (Playwright MCP on the system Chrome or Edge): opening a site and acting on it ask the user unless in full access. */
  browser: boolean;
  /** Tokens (all kinds) this member may use per local day; 0 = no limit. */
  dailyTokenLimit: number;
  /** Tool rounds per turn before the turn stops; 0 = no limit. */
  maxToolRounds: number;
  /** The model's Pro reasoning (its Pro mapping, e.g. OpenAI reasoning.mode "pro"), besides the reasoning level. */
  pro: boolean;
}
export const DEFAULT_CHAT_MEMBER: ChatMemberSettings = { projectTools: false, webSearch: false, webFetch: false, browser: false, dailyTokenLimit: 0, maxToolRounds: 0, pro: false };

/** USD per 1M tokens. */
export interface ChatModelPrice {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
}

/** Everything a model can be configured with. Fields the user did not set follow the recommended values. */
export interface ChatModelFields {
  displayName: string;
  enabled: boolean;
  contextTokens: number;
  maxOutputTokens: number;
  image: boolean;
  pdf: boolean;
  tools: boolean;
  webSearch: boolean;
  /** Tags from low to high; empty = reasoning is not controlled. */
  reasoningLevels: string[];
  /** JSON text merged into the request body: a "{level}" template, or one entry per tag. '' = none. */
  reasoningMapping: string;
  /** Faster tiers a member can ask this model for (e.g. fast, ultrafast, priority); empty = only the standard speed. */
  speeds: string[];
  /** JSON text merged into the request body for a chosen speed: a "{speed}" template, or one entry per tier. '' = none. */
  speedMapping: string;
  /** JSON object text merged into the request body for a member with Pro reasoning on. '' = the model has none. */
  proMapping: string;
  /** JSON object text merged into every request body ("{session}" = a stable hash of member and chat). '' = none. */
  extraBody: string;
  /** JSON object text of extra request headers (string values, "{session}" allowed). '' = none. */
  extraHeaders: string;
  /** cache_control markers on the system prompt and the last message. */
  explicitCache: boolean;
  /** Send the model's reasoning back across turns (inside one turn's tool loop it is always sent back). */
  replayReasoning: boolean;
  /** Fraction of the context window at which the conversation is compacted. */
  compactAt: number;
  price: ChatModelPrice | null;
}
export const CHAT_MODEL_FIELD_NAMES = [
  'displayName', 'enabled', 'contextTokens', 'maxOutputTokens', 'image', 'pdf', 'tools', 'webSearch', 'reasoningLevels',
  'reasoningMapping', 'speeds', 'speedMapping', 'proMapping', 'extraBody', 'extraHeaders', 'explicitCache', 'replayReasoning', 'compactAt', 'price',
] as const satisfies readonly (keyof ChatModelFields)[];

export interface ChatModel extends ChatModelFields {
  /** Model id sent to the API. */
  id: string;
  /** What the known-model table recommends for this id, Base URL and format (or the conservative defaults). */
  recommended: ChatModelFields;
  /** Fields the user set by hand: they no longer follow `recommended`. */
  manual: (keyof ChatModelFields)[];
  /** True when the known-model table has this id (otherwise `recommended` is the conservative default). */
  known: boolean;
  /** The built-in list price right now (server/src/pricing.ts), used when `price` is null; null when unknown. */
  listPrice: ChatModelPrice | null;
}

/** Where the provider's key comes from. The key itself never leaves the Core; only its last 4 characters are shown. */
export type ChatKeySource = { kind: 'none' } | { kind: 'env'; name: string; present: boolean } | { kind: 'app'; hint: string };

export interface ChatProvider {
  id: string;
  label: string;
  /** Preset it was made from (null = custom). */
  presetId: string | null;
  format: ChatApiFormat;
  baseUrl: string;
  key: ChatKeySource;
  /** Gemini format on Vertex AI: project and location (null project = the global endpoint without a project). */
  vertexProject: string | null;
  vertexLocation: string | null;
  enabled: boolean;
  models: ChatModel[];
  /** A provider row left by the removed Claude Code provider route: shown, but needs its format and key again. */
  legacy: boolean;
  createdAt: string;
}

export interface ChatPreset {
  id: string;
  label: string;
  format: ChatApiFormat;
  baseUrl: string;
  /** The Vertex AI preset: project / location fields are offered. */
  vertex: boolean;
  /** Model ids added when a provider is created from this preset (from the known-model table). */
  models: string[];
}

export interface ChatProvidersResponse {
  providers: ChatProvider[];
  presets: ChatPreset[];
  /** Whether keys can be stored encrypted in the app (desktop app); otherwise only environment variables work. */
  appKeys: boolean;
  /** Browser tools of chat members: null = available; otherwise why not (the package is missing, or no Edge or Chrome was found). */
  browserUnavailable: 'package' | 'no_browser' | null;
}

/** Which browser chat members drive: auto = Chrome, else Edge. A chosen browser that is missing falls back to the other. */
export type BrowserChoice = 'auto' | 'chrome' | 'msedge';
export type BrowserMode = 'embedded' | 'external';

/** An app a Codex member may use from now on ("Allow Codex to use Chrome?" answered with allow_always). */
export interface AlwaysAllowedApp {
  /** Connector, tool and parameters of the request (opaque). */
  key: string;
  /** What it is, for the settings list (e.g. "Computer Use: chrome"). */
  label: string;
}

/** App-wide browser settings (Harness Team's browser, for chat and runtime members). */
export interface BrowserSettings {
  browser: BrowserChoice;
  /** Windows desktop default. Older settings files use the embedded browser. */
  mode?: BrowserMode;
  /** browser_file_upload: send files of this computer to a page's file chooser (each upload approved unless skipped by autoModes). */
  fileUpload: boolean;
  /** browser_evaluate: run JavaScript in the page (approved like a click unless skipped by autoModes). */
  evaluate: boolean;
  /**
   * Members in an auto mode (AUTO_PERMISSION_MODES) or a mode without approvals (RISKY_PERMISSION_MODES, chat
   * full-access) use the browser without asking, uploads included. Off: every mode asks.
   */
  autoModes: boolean;
  /** Keep this computer (localhost, 127.0.0.1) and the local network (192.168.x.x, .local, ...) out of the browser and web fetch. */
  blockPrivate: boolean;
  /** Codex app approvals answered with "always allow". */
  alwaysApps: AlwaysAllowedApp[];
}
export const DEFAULT_BROWSER_SETTINGS: BrowserSettings = { browser: 'auto', fileUpload: true, evaluate: false, autoModes: true, blockPrivate: false, alwaysApps: [] };

/** Mode switches do not write the policy that was just displayed. Scoped saves do not switch the browser. */
/** One change made in the settings: merged over what is saved, so another window's change to another switch stays. */
export interface BrowserSettingsChange {
  browser?: BrowserChoice;
  fileUpload?: boolean;
  evaluate?: boolean;
  autoModes?: boolean;
  blockPrivate?: boolean;
  /** An app approved with "always allow" removed again. */
  removeAlwaysApp?: string;
}
export type BrowserSettingsUpdate = { mode: BrowserMode } | (BrowserSettings & { scope?: BrowserMode }) | { scope?: BrowserMode; change: BrowserSettingsChange };

export interface BrowserSettingsResponse {
  settings: BrowserSettings;
  /** Which browsers are installed. */
  installed: { chrome: boolean; msedge: boolean };
  /** The browser members get now (null: none). */
  using: Exclude<BrowserChoice, 'auto'> | null;
  embedded?: boolean;
  mode?: BrowserMode;
  unavailable: 'package' | 'no_browser' | null;
  /** Profiles of the user's installed Chrome / Edge, and whether Playwright's extension is in each (browser_connect). */
  profiles: { browser: Exclude<BrowserChoice, 'auto'>; dir: string; name: string; extension: boolean; token: boolean }[];
  /** Tokens of Playwright's extension can be saved (the desktop app's system key store). */
  tokenStore: boolean;
}

/** App-wide settings of Harness Team's desktop control (members operating Windows apps through Cua Driver). */
export interface DesktopSettings {
  /**
   * Foreground steps (the window is raised and the real mouse and keyboard are used for a moment) run without asking.
   * Off: each foreground step asks in the chat. Background steps never take the mouse, the keyboard or the focus.
   */
  allowForeground: boolean;
  /**
   * No foreground step while another app fills the main display in front (a game): it would take the front back and the
   * real mouse could land in it (#25930). On by default.
   */
  guardFullscreen: boolean;
  /** Apps a member may operate without asking ("always allow" on the app's card). */
  alwaysApps: AlwaysAllowedApp[];
}
export const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = { allowForeground: false, guardFullscreen: true, alwaysApps: [] };

/** One change made in the settings: merged over what is saved. */
export interface DesktopSettingsChange {
  allowForeground?: boolean;
  guardFullscreen?: boolean;
  /** An app approved with "always allow" removed again. */
  removeAlwaysApp?: string;
}

export interface DesktopSettingsResponse {
  settings: DesktopSettings;
  /** The Cua Driver members use (null: none found, see unavailable). */
  driver: { path: string; version: string } | null;
  /** Why members cannot operate apps on this computer now (null: they can). */
  unavailable: Localized | null;
}

/** A share link made on this computer (a chat's page on the relay, encrypted; the key is the link's fragment). */
export interface ShareLink {
  id: string;
  roomId: string;
  roomName: string;
  /** The whole link, key included. */
  link: string;
  createdAt: string;
  expiresAt: string;
  /** Messages on the page, and the earlier ones left out to keep it within the size limit. */
  messages: number;
  skipped: number;
}

export interface EmbeddedBrowserState {
  roomId: string;
  active: string | null;
  /** annotating: the user's annotation mode is on in that tab. */
  tabs: { id: string; url: string; title: string; busy: boolean; annotating?: boolean }[];
}

/** One comment the user made in the built-in browser's annotation mode, for the composer. */
export interface BrowserAnnotation {
  roomId: string;
  action: 'add';
  url: string;
  title: string;
  /** A picked element, or a dragged-out area. */
  kind: 'element' | 'area';
  /** The element ("button “Save”") or the area's size. */
  label: string;
  /** The selected text, or the element's text (never what was typed into fields). */
  text: string;
  comment: string;
  /** Its number, as on the pin in the page (counted across the chat's pages). */
  number: number;
  /** PNG (base64) of the picked part with a margin around it, outlined. */
  png: string | null;
}

/** What the user did in the built-in browser's annotation mode, for that chat's composer. */
export type BrowserAnnotationEvent =
  | BrowserAnnotation
  | { roomId: string; action: 'screenshot'; url: string; title: string; png: string }
  | { roomId: string; action: 'edit'; number: number; comment: string }
  | { roomId: string; action: 'remove'; number: number }
  | { roomId: string; action: 'discard' | 'send' };

/**
 * Kimi Browser Extension (formerly Kimi WebBridge), Kimi Code's own browser: a global Kimi plugin (a skill the model
 * follows with its shell tool) plus a local service and a Chrome / Edge extension. Every Kimi session loads it once
 * installed; there is no per-member switch. ready = installed, service running, extension connected.
 */
export type KimiWebbridgeState = 'ready' | 'no_extension' | 'not_running' | 'not_installed';
export interface KimiWebbridgeResponse {
  state: KimiWebbridgeState;
}

export interface SaveChatProviderRequest {
  label?: string;
  presetId?: string | null;
  format?: ChatApiFormat;
  baseUrl?: string;
  enabled?: boolean;
  vertexProject?: string | null;
  vertexLocation?: string | null;
  /** Set the key: an environment variable name, a key to encrypt in the app, or none. Omitted = unchanged. */
  key?: { kind: 'none' } | { kind: 'env'; name: string } | { kind: 'app'; value: string };
}

/** A model change: a field set to null goes back to following the recommended value. */
export interface SaveChatModelRequest {
  fields: { [K in keyof ChatModelFields]?: ChatModelFields[K] | null };
}

export interface ChatConnectionCheck {
  ok: boolean;
  /** Model ids the provider's model list returned; without a list, the provider's preset models (or none). */
  models: string[];
  /** Whether the provider answered with a model list (DeepSeek's Anthropic endpoint and Vertex AI have none). */
  listed: boolean;
  error: Localized | null;
}

/** Result of one short (billed) test message to a model. */
export interface ChatModelTest {
  ok: boolean;
  /** The start of the answer. */
  text: string;
  /** Tokens as the API reported them (input without cache reads; output with reasoning). */
  usage: { input: number; cacheRead: number; cacheWrite: number; output: number; reasoning: number } | null;
  /** The service tier / speed the API reported using (null = it did not say). */
  tier: string | null;
  error: Localized | null;
}
