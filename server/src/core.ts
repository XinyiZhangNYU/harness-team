import { execFileSync } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { chatWriteMode } from './adapters/chat/coding-tools.ts';
import type { SystemEnd } from '../../shared/system-end.ts';
import { RpcProcessExit } from './adapters/codex/rpc.ts';
import type { Terminals } from './terminal/terminals.ts';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import type {
  ContextUsage,
  PlanUsage,
  RelayDelivery,
  QuotaChoice,
  ResumeChoice,
  ResumeTarget,
  Agent,
  AgentCommands,
  CollabMode,
  AgentDetailResponse,
  AgentEffectiveConfig,
  AgentPermissionReport,
  ApprovalAnswers,
  ApprovalDecision,
  ApprovalForm,
  AgentStatus,
  AgentWithStatus,
  AttachmentInfo,
  WithdrawMessageResponse,
  DeliveryInfo,
  DeliveryState,
  Message,
  MessageIntent,
  MessageKind,
  MessageMeta,
  MessageStatus,
  AgentLanguage,
  Room,
  RoomPatch,
  RoomSnapshot,
  OlderMessages,
  RuntimeCommand,
  RuntimeKind,
  RuntimeModelCatalog,
  RuntimeSpeedOption,
  SessionChoice,
  SessionChoiceOption,
  ScheduledTask,
  CreateScheduleRequest,
  UpdateScheduleRequest,
  UpdateAgentResponse,
  UsageSummary,
  FileChange,
  PermissionMode,
  PermissionModeAvailability,
  RuntimeBilling,
  SteerSkip,
  SteerQueuedResponse,
  HandoffMeta,
  HandoffMode,
  HandoffPreview,
  HandoffPreviewRequest,
  HandoffRequest,
  HandoffWhenBusy,
  SaveWorkflowTemplateRequest,
  WorkflowActionRequest,
  WorkflowAttemptState,
  WorkflowDef,
  WorkflowHoldReason,
  WorkflowProposal,
  WorkflowRun,
  WorkflowStartRequest,
  WorkflowStepDef,
  WorkflowStepMeta,
  WorkflowTemplate,
  WorkflowTemplateList,
  WorkflowVerdict,
  WorkflowBrief,
  WorkflowCursor,
  WorkflowResponse,
  WorkflowDispute,
} from '../../shared/protocol.ts';
import { errorNotice, L, type Localized, N, type NoticeText, permissionLabel, renderNotice, zhOf, zhText } from '../../shared/notices.ts';
import { AUTO_COMPACT_PERCENT, AUTO_COMPACT_RANGE, CONTEXT_TIERS, CONTEXT_WINDOW_RANGES, LONG_CONTEXT_TOKENS, ALL_HANDLE, ATTACHMENT_LIMITS, SCHEDULE_MEMBER_MAX_PER_ROOM, SCHEDULE_MEMBER_MIN_INTERVAL_MINUTES, type ScheduleRepeat, SPEED_RUNTIMES, STANDARD_SPEED, type ChatMemberSettings, DEFAULT_CHAT_MEMBER, COLLAB_WARNING_VERSION, PERMISSION_WARNING_VERSION, RISKY_PERMISSION_MODES, browserApprovalMode, type BrowserApprovalMode, HANDLE_MAX, HANDLE_PATTERN, isAgentAvatar, isAvatarDefaultKey, PERMISSION_MODES, type AvatarDefaults, RESERVED_HANDLES, handleKey, handleLength, parseMentions, parseSlashCommand, unquotePath } from '../../shared/protocol.ts';
import type { AdapterRegistry } from './adapters/registry.ts';
import { answersSummary, checkAnswers } from './adapters/forms.ts';
import type { ChatProviders } from './adapters/chat/providers.ts';
import {
  type AgentSession,
  type EffectiveModel,
  type EffectivePermission,
  ResumeFailedError,
  type ResumeFailure,
  type SkillInfo,
  type SkillList,
  type TurnAttachment,
  type TurnEvent,
  type TurnResult,
  type SteerAnswer,
  type TurnUsage,
} from './adapters/types.ts';
import { AttachmentFiles, safeAttachmentName, detectType, replacementName } from './attachments.ts';
import type { EventBus } from './events.ts';
import { AttachmentBindError, type Store, type StoredAttachment, type WorkflowAttemptRecord, type WorkflowRunRecord } from './store.ts';
import { BROWSER_MCP_SERVER, DESKTOP_MCP_SERVER, TEAM_MCP_SERVER, type FolderPeer, buildEnvelope, buildSteerText, buildTeamInstructions, instructionsVersion, messageText, senderLabel } from './team/envelope.ts';
import { commandFirstName, commonRuntimeCommands, DEFAULT_ROOM_PARALLEL_IN_FOLDER, parseAddressedSlashCommand, ROOM_EXTRA_DIRS_MAX } from '../../shared/protocol.ts';
import { projectDirOf } from './workspaces.ts';
import { rememberProjectFiles } from './historical-files.ts';
import { redactStrings, redactText, StreamRedactor } from './redact.ts';
import { workspaceDiff } from './git-diff.ts';
import { redactLocalized } from './message-copy.ts';
import { pathKey, pathsOverlap, realPath, relativeInside } from './path-key.ts';
import { nextRunAfter, normalizeRepeat } from './schedule.ts';
import { isPlanRuntime } from './plan-usage.ts';
import { blindReason, buildHandoffPackage, gitSnapshot, type HandoffSource, packageSnapshot, READ_ONLY_MODES, readOnlyReason, sameFolder, turnOutcome } from './handoff.ts';
import { independentReviewRoles, memberWorkingFolder, usesRoomWorkspace } from '../../shared/protocol.ts';
import { allSteps, auditLoop, buildStepPackage, builtInTemplates, checkDef, checkDefV2, cleanBrief, cleanVerdict, fillVariables, stepOf, WorkflowDefError } from './workflow.ts';

/** A scheduled run found more than this late (the app was closed, the computer slept) is recorded as missed, not sent. */
export const SCHEDULE_GRACE_MS = 5 * 60_000;
/** Longest prompt a scheduled task may carry (it is sent as `@handle prompt`). */
const SCHEDULE_PROMPT_MAX = 10_000;
/** Workflow proposals a member can have waiting for the user in one chat. */
const WORKFLOW_PROPOSALS_PENDING_MAX = 3;
const STOPPED_BEFORE_SEND = N('turn.stoppedBeforeSend');

/** An error for the HTTP caller. `notice` (when given) is the same text in both languages; `message` is Chinese. */
const saidVerdict = (v: WorkflowVerdict['verdict'], lang: AgentLanguage) =>
  (lang === 'zh' ? { pass: '通过', needs_fix: '需要修复', blocked: '无法完成复核' } : { pass: 'pass', needs_fix: 'needs a fix', blocked: 'could not finish the review' })[v];

/**
 * Whether a permission mode lets a member run commands in the chat's terminal: not the read-only ones (read-only,
 * plan, and Cursor's ask), and for API members only the modes that write (chatWriteMode).
 */
export function terminalModeRuns(kind: string, mode: PermissionMode | null | undefined): boolean {
  if (mode === 'read-only' || mode === 'plan' || mode === 'ask') return false;
  return kind !== 'chat' || chatWriteMode(mode) !== null;
}

export class CoreError extends Error {
  readonly status: number;
  readonly notice: NoticeText | null;
  constructor(status: number, message: string | NoticeText) {
    super(typeof message === 'string' ? message : zhText(message));
    this.status = status;
    this.notice = typeof message === 'string' ? null : message;
  }
}

/** A workflow step that was paused, cancelled or answered while its message was being prepared: nothing is stored. */
class WorkflowSendSkipped extends Error {}
/** A step message not sent because the run has used its turns meanwhile (parallel branches sending at once). */
class WorkflowTurnLimit extends Error {}
/** A step message not sent because its role was given to another member while it was being built (sent again to them). */
class WorkflowRebound extends Error {}

/**
 * One member in one chat: its own session, queue and turn. A member runs one turn at a time per chat; its chats run at
 * the same time (a shared working folder still takes turns, see acquireWorkspace).
 */
interface MemberLane {
  agentId: string;
  roomId: string;
  status: 'idle' | 'working' | 'waiting';
  /** Queued deliveries of this member in this chat (persisted as `queued`). */
  queue: DeliveryInfo[];
  /** The wait for the shared folder is ended because nothing is left to send (not the user cancelling it). */
  quietCancel?: boolean;
  current: AbortController | null;
  draining: boolean;
  kick: NodeJS.Immediate | null;
  /** Hop of the batch being processed (used for Team MCP sends during the turn). */
  turnHop: number;
  /** Working folder of the batch being processed (workspaceKey), whether or not it holds that folder's lock. */
  turnFolder: string | null;
  /** Messages the batch being processed handles. */
  turnMessages: string[];
  /** Only true before Codex's first task request. Waiting for its acknowledgement is already past this point. */
  codexPreparing?: boolean;
  /** Agents this agent already woke via Team MCP during the current turn (its final reply will not wake them again). */
  pushed: Set<string>;
  /** Set while the agent waits for another agent to release a shared workspace; aborting it cancels the wait. */
  waiting: AbortController | null;
  /** The last turn ended on the platform side, but the runtime has not confirmed the native turn stopped. */
  unsettled: Promise<void> | null;
  /**
   * From waiting for the workspace until the native turn is confirmed ended (wider than `current`). A chat with an
   * active member cannot be deleted.
   */
  active: boolean;
  /** The turn running now (from its reply placeholder on): user messages added to it (steer) share its reply. */
  live: LiveTurn | null;
}

/** The turn an agent is running now, as far as user messages added to it (steer) are concerned. */
/** The clientMessageId of a plan-limit card's handoff (idempotent; a withdrawn one moves to the next attempt). */
const quotaKey = (noticeId: string, attempt = 0) => (attempt ? `quota:${noticeId}:${attempt}` : `quota:${noticeId}`);

interface LiveTurn {
  /** The turn's current reply placeholder. */
  slotId: () => string;
  /** Deliveries added to the turn: they end with it. */
  steered: DeliveryInfo[];
  /** Added deliveries whose first output after them has not been seen yet. */
  unreplied: DeliveryInfo[];
  /** Set when the turn ended (how, for a message the runtime took just before). */
  ended: { state: DeliveryState; error: string | null } | null;
  /** A read-only review: nothing is steered into it. */
  readOnly?: boolean;
  /** The runtime accepted the turn (turn.started): Steer is offered from then on, not while the adapter prepares it. */
  started?: boolean;
  /** A slash command run natively on its own (e.g. Codex /compact, /mcp-login): no Steer is offered for it. */
  command?: boolean;
  /** A blind review (in a session of its own): nothing is steered into it. */
  blind?: boolean;
  /** The folder the turn runs in. */
  cwd: string | null;
}

/** A native approval request that is still pending inside a running turn (only these can be answered). */
interface LiveApproval {
  agentId: string;
  roomId: string;
  session: AgentSession;
  nativeRequestId: string;
  options: ApprovalDecision[];
  form: ApprovalForm | null;
}

/** Exclusive use of one working directory: the holder runs a turn, the others wait in order. */
interface WorkspaceLock {
  /** The lane (`agentId:roomId`) holding the folder, and its member. */
  holder: string;
  holderAgent: string;
  /** 'held': the folder is the waiter's now; 'free': it goes on without it (its chat now shares the folder); false: cancelled. */
  waiters: { lane: string; agentId: string; roomId: string; grant: (got: 'held' | 'free' | false) => void }[];
}

/** Identity bound to a Team MCP token. Assigned by the Core; never taken from tool arguments. */
/** How the Core checks a chat member's provider and model (ChatProviders.resolve). */
export type ChatModelResolver = Pick<ChatProviders, 'resolve'>;

export interface TeamIdentity {
  agentId: string;
  roomId: string;
}

/** How long a member's skill list is reused before its runtime is asked again. */
/** How long posting a message waits for a member's skill list before treating `@member /name` as chat. */
const SKILLS_WAIT_MS = 8_000;
/** After a failed skill list, posting does not ask again for this long (an `@member /word` chat message stays fast). */
const SKILLS_RETRY_MS = 30_000;
const FLUSH_MS = 250;
const CONTEXT_COUNT = 12;
/**
 * A member's session in a chat that has not run a turn for this long is closed (Claude Code and the ACP runtimes end
 * their process, Codex unloads the thread); the next turn reopens the same native session.
 */
const IDLE_SESSION_MS = 30 * 60_000;
/** How often a session another program has open is tried again while its messages wait. */
const BUSY_RETRY_MS = 10_000;
const IDLE_SWEEP_MS = 60_000;
/** After a browser closed, its profile folder is checked once more this much later (see forgetBrowser). */
const BROWSER_RECHECK_MS = 2_000;
const MAX_HOP_LIMIT = 20;
const DUPLICATE_WINDOW_MS = 120_000;
/** Delivery error of an agent-to-agent message that Antigravity's restricted mode did not deliver. */
const RESTRICTED_ERROR = 'antigravity restricted mode: no agent-to-agent wake-up';
const AGENT_BODY_MAX = 8_000;

/**
 * Collaboration Core: rooms, membership, messages, deliveries and cross-agent routing.
 *
 * Routing (Phase 4):
 * - A user message wakes the agents it @mentions (`@all` = every agent member; an agent's `@all` wakes no one). Hop 0. Without any @mention it goes to
 *   the room's default responders, else to the member that last posted a chat message, else to nobody.
 * - An agent's complete chat output (turn reply or Team MCP `send_message`) wakes the agents it @mentions,
 *   with hop = (lowest hop of the batch that produced it) + 1. Text without an @mention wakes nobody.
 * - Past the room's hop limit the delivery is recorded as `skipped`; while the room's auto-collaboration is paused
 *   agent-to-agent deliveries are `held` until resumed. User messages are never held or skipped.
 * - Each agent runs one turn at a time. Deliveries that arrive while it is busy wait (no interrupt) and are coalesced
 *   into one envelope for its next turn in that room. The exception is a user message sent with `steer` (Ctrl+Enter):
 *   it joins the turn the agent is running in that room when its session can take it, and is answered by that turn.
 */
export class Core {
  private readonly onBrowserTurnEnd?: (signal: AbortSignal) => void;
  private readonly onBrowserRoomDeleted?: (roomId: string) => void;
  /** A member's desktop control was turned off: what it was allowed is forgotten. */
  private readonly onDesktopOff?: (agentId: string) => void;
  private readonly store: Store;
  private readonly bus: EventBus;
  private readonly registry: AdapterRegistry;
  /** Each member's turn state per chat, by `agentId:roomId`. */
  private readonly lanes = new Map<string, MemberLane>();
  private readonly sessions = new Map<string, AgentSession>();
  /** How full each member's context window is in each chat (`agentId:roomId`), as its harness last reported it. */
  /** Only direct pending deliveries may use these originals; history always uses the stored copy. */
  private readonly pendingUserInputs = new Map<string, { roomId: string; body: string; commandArgs?: string }>();
  /** Per agent:room, the reply of the turn that runs or ran last (a cost the runtime reports late is recorded there). */
  private readonly lastReply = new Map<string, { replyMessageId: () => string; status: string }>();
  /**
   * Sessions that hold the Harness Team rules as standing instructions, by the fingerprint of that text. Their turns
   * carry only a pointer while the room's rules (language included) still have the same fingerprint.
   */
  private readonly standing = new WeakMap<AgentSession, string>();
  private readonly idleWaiters = new Set<() => void>();
  private teamBaseUrl: string | null = null;
  /** Where Harness Team's browser is served to runtime members (`.../browser-mcp/`), or null when it is not. */
  private browserBaseUrl: string | null = null;
  private desktopBaseUrl: string | null = null;
  private readonly teamTokens = new Map<string, TeamIdentity>();
  /** "agent:room" -> the turn running there: questions Harness Team itself asks during it (the browser) go into it. */
  private readonly turnSinks = new Map<string, { emit: (ev: TurnEvent) => void; signal: AbortSignal; permissionMode: PermissionMode | null; readOnly: boolean }>();
  /** Request id -> a question Harness Team asked in a running turn (askInTurn), answered by decideApproval. */
  private readonly ownApprovals = new Map<string, { key: string; settle: (d: ApprovalDecision | 'cancelled') => void }>();
  /** Whether a session was opened with Harness Team's browser (Agent.browser at that time). */
  private readonly sessionBrowser = new WeakMap<AgentSession, boolean>();
  private readonly sessionDesktop = new WeakMap<AgentSession, boolean>();
  /** Codex: the context window / auto-compact threshold a session's thread was opened with (thread config, not per turn). */
  private readonly sessionContext = new WeakMap<AgentSession, string>();
  /** The chat's other project folders a session was opened with (a change reopens it on the same native session). */
  private readonly sessionDirs = new WeakMap<AgentSession, string>();
  /** Told when a member's live handles in a room go away (room null: every room), e.g. to close its browser. */
  private readonly releaseListeners = new Set<(agentId: string | null, roomId: string | null, why?: 'browser') => void | Promise<void>>();
  /** What release listeners are still closing (a member's browser): its profile is deleted once they are done. */
  private readonly releasing = new Set<Promise<void>>();
  private readonly teamTokenByKey = new Map<string, string>();
  /**
   * "agent:room" -> the room message asking the user what to do with a session that could not be resumed (binding
   * status `lost`). Deliveries for that pair wait in `parked` (still `queued` in the database) until the user picks.
   */
  private readonly sessionChoices = new Map<string, string>();
  private readonly parked = new Map<string, DeliveryInfo[]>();
  /** "agent:room" pairs whose next envelope says the earlier native session was lost (user chose a new session). */
  private readonly sessionReset = new Set<string>();
  /** "agent:room" -> user messages added to a running turn there (steer); kept out of the next turn's context. */
  private readonly steeredIds = new Map<string, Set<string>>();
  /** messageId -> pending native request that the user can still answer. */
  private readonly liveApprovals = new Map<string, LiveApproval>();
  /** Normalized workspace path -> lock. Agents sharing a directory run their turns one after another. */
  private readonly workspaceLocks = new Map<string, WorkspaceLock>();
  /** agentId -> model/effort the native runtime last reported (this server run only). */
  private readonly effective = new Map<string, AgentEffectiveConfig>();
  /** Permission mode last reported per agent (AgentWithStatus.permission). */
  private readonly permission = new Map<string, AgentPermissionReport>();
  /** `kind|cwd` -> which permission modes the runtime last reported as allowed there (from model catalog reads). */
  private readonly modeReports = new Map<string, { at: number; modes: PermissionModeAvailability[] }>();
  /** Agents whose saved model/effort has not been applied to a live session yet (applies at the next turn start). */
  private readonly configPending = new Set<string>();
  /** Last verified skills per member and working folder, for recognising slash commands in this server run. */
  private readonly skills = new Map<string, SkillInfo[]>();
  /** When listing a member's skills last failed. */
  private readonly skillFailures = new Map<string, number>();
  private started = false;
  private sweepTimer: NodeJS.Timeout | null = null;
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly idleSessionMs: number;
  private readonly busyRetryMs: number;
  /** "agent:room" -> the next background try of a session another program has open (scheduleBusyRetry). */
  private readonly busyRetries = new Map<string, NodeJS.Timeout>();
  /** "agent:room" -> when its live session last started or ended a turn (closeIdleSessions). */
  private readonly sessionUsed = new Map<string, { at: number; agentId: string; roomId: string }>();
  /** "agent:room" -> an idle session still closing; its next open waits for it. */
  private readonly sessionClosing = new Map<string, Promise<void>>();
  /** "agent:room" -> the native session closed for being idle and the notices it opened with (not repeated when it reopens unchanged). */
  private readonly quietReopen = new Map<string, { id: string; notices: string }>();
  private scheduleTimer: NodeJS.Timeout | null = null;

  /** Directories no agent workspace may contain or sit inside (the data directory: token, database, backups). */
  private readonly protectedDirs: string[];
  private readonly managedWorkspacesDir?: string;
  /** Where attached files are kept (`<dataDir>/attachments`). null = attachments are not available. */
  private readonly files: AttachmentFiles | null;
  /** The chat members' providers and models (null = chat members are not available). */
  private readonly chatModels: ChatModelResolver | null;
  /** Where each member's browser profile in each chat is kept (`<dataDir>/browser/<agent>/<room>`). */
  private readonly browserDir: string | null;
  /** Browser profiles being deleted (tests wait for them). */
  readonly removing = new Set<Promise<void>>();

  constructor(
    store: Store,
    bus: EventBus,
    registry: AdapterRegistry,
    opts: {
      protectedDirs?: string[];
      managedWorkspacesDir?: string;
      attachmentsDir?: string;
      browserDir?: string;
      chatModels?: ChatModelResolver;
      planUsage?: (kind: PlanUsage['runtime']) => PlanUsage | null;
      idleSessionMs?: number;
      busyRetryMs?: number;
      /** The global relay setting (TeamSettings.relayDelivery); queue when absent. */
      relayDelivery?: () => RelayDelivery;
      onBrowserTurnEnd?: (signal: AbortSignal) => void;
      onBrowserRoomDeleted?: (roomId: string) => void;
      onDesktopOff?: (agentId: string) => void;
    } = {},
  ) {
    this.onBrowserTurnEnd = opts.onBrowserTurnEnd;
    this.onDesktopOff = opts.onDesktopOff;
    this.onBrowserRoomDeleted = opts.onBrowserRoomDeleted;
    this.busyRetryMs = opts.busyRetryMs ?? BUSY_RETRY_MS;
    this.browserDir = opts.browserDir ?? null;
    this.chatModels = opts.chatModels ?? null;
    this.planUsage = opts.planUsage ?? (() => null);
    this.relayDelivery = opts.relayDelivery ?? (() => 'queue');
    this.idleSessionMs = opts.idleSessionMs ?? IDLE_SESSION_MS;
    this.store = store;
    this.bus = bus;
    this.registry = registry;
    this.protectedDirs = (opts.protectedDirs ?? []).map((d) => resolve(d));
    this.managedWorkspacesDir = opts.managedWorkspacesDir && resolve(opts.managedWorkspacesDir);
    this.files = opts.attachmentsDir ? new AttachmentFiles(opts.attachmentsDir) : null;
    if (this.files) for (const a of store.redactedAttachments()) this.files.reconcileName(a);
    for (const d of registry.describeAll()) this.detectedBilling.set(d.kind, d.billing ?? null);
  }

  /** Billing of each runtime's own login as last detected; a change means the user changed that login. */
  private detectedBilling = new Map<RuntimeKind, RuntimeBilling | null>();

  /**
   * How a member on the runtime's own login is shown as billed: what the runtime last reported for it, else the
   * detection. Null when the runtime cannot run.
   */
  private ownBilling(a: Agent): RuntimeBilling | null {
    const adapter = this.registry.get(a.runtimeKind);
    const d = adapter?.describe();
    if (!d?.available) return null;
    const detected = d.billing ?? null;
    if (!detected) {
      if (!adapter?.modelBilling) return null;
      // Billed per model by logins the user can change (pi: how each provider is signed in): what this member was last
      // told, else the chosen model's. What another member or a model list read meanwhile is not shown on this one.
      return a.billingSeen ?? (a.model ? adapter.modelBilling(a.model) : null);
    }
    // A chosen model whose id tells how it is billed (Kimi: the provider) is shown so at once.
    return (a.model ? adapter?.modelBilling?.(a.model) : null) ?? a.billingSeen ?? detected;
  }

  /**
   * The member chose a model (or "follow") of a runtime billed per model by logins the user can change (pi): the
   * billing the folder's model list showed for it (for the default model on "follow") is what this member was told,
   * until a turn finds otherwise. The list is the one the choice was checked against (cached per folder), not another
   * folder's read meanwhile (#23562, #23646). True when it changed.
   */
  private async noteChosenBilling(agentId: string, cwd: string | null, shown: RuntimeBilling | null): Promise<boolean> {
    const a = this.store.getAgent(agentId);
    const adapter = a ? this.registry.get(a.runtimeKind) : undefined;
    if (!a || !adapter?.modelBilling || adapter.describe().billing) return false;
    // What the form showed when the user chose (#23714); a client that sends none: the folder's list.
    if (shown) return this.store.setAgentBillingSeen(agentId, shown);
    const cat = await this.modelCatalog(a.runtimeKind, { cwd });
    const id = a.model ?? cat.nativeDefault?.model ?? null;
    const b = (id ? cat.models.find((m) => m.id === id)?.billing : null) ?? (a.model ? adapter.modelBilling(a.model) : null);
    return !!b && this.store.setAgentBillingSeen(agentId, b);
  }

  /** The runtime reported how a member's own login is billed: kept, and shown on the member when it changed. */
  private noteBilling(agentId: string, billing: RuntimeBilling) {
    // From a turn on settings the user replaced since (they apply from the next turn): not what this member is told now.
    if (this.configPending.has(agentId)) return;
    if (this.store.setAgentBillingSeen(agentId, billing)) this.publishAgent(agentId);
  }

  /** Billing each running turn confirmed (member:room), for its own replies: later settings do not relabel them. */
  private readonly turnBilling = new Map<string, RuntimeBilling>();
  /** Counts each member's settings changes; the count each batch (member:room) was dispatched on. */
  private readonly configEpoch = new Map<string, number>();
  private readonly turnEpoch = new Map<string, number>();

  // ---- attachments (local user only; images for now) ----

  private requireAttachmentSpace(roomId: string, size: number): void {
    if (this.store.roomAttachmentBytes(roomId) + size > ATTACHMENT_LIMITS.roomBytes) {
      throw new CoreError(413, 'this room has reached its attachment storage limit');
    }
  }

  /**
   * Stores a file the local user is about to send. The type is decided from the bytes, never from the client; for
   * now only PNG / JPEG / GIF / WebP images are accepted. The attachment stays unsent until a message binds it.
   */
  uploadAttachment(roomId: string, rawName: string, bytes: Uint8Array): AttachmentInfo {
    if (!this.files) throw new CoreError(503, 'attachments are not available');
    if (!this.store.getRoom(roomId)) throw new CoreError(404, 'room not found');
    if (!bytes.length) throw new CoreError(400, 'empty file');
    const { kind, mime } = detectType(bytes, rawName);
    const max = kind === 'image' ? ATTACHMENT_LIMITS.imageBytes : ATTACHMENT_LIMITS.fileBytes;
    if (bytes.length > max) throw new CoreError(413, `${kind === 'image' ? 'image' : 'file'} too large (max ${max / 1024 / 1024} MB)`);
    this.requireAttachmentSpace(roomId, bytes.length);
    const id = randomUUID();
    const { name, redacted } = safeAttachmentName(rawName, mime, id);
    this.files.write(roomId, id, name, bytes);
    try {
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      const a = this.store.insertAttachment({ id, roomId, name, ...(redacted ? { nameRedacted: true } : {}), mime, kind, size: bytes.length, sha256 });
      return { id: a.id, name: a.name, mime: a.mime, kind: a.kind, size: a.size, ...(a.nameRedacted ? { nameRedacted: true } : {}) };
    } catch (err) {
      this.files.remove(roomId, id);
      throw err;
    }
  }

  /** Removes an attachment the user took back before sending. Sent attachments stay with their message. */
  deleteAttachment(id: string, unboundSince?: string | null): void {
    const a = this.store.getAttachment(id);
    if (!a) throw new CoreError(404, 'attachment not found');
    if (a.messageId !== null) throw new CoreError(409, 'attachment already sent');
    if (unboundSince !== undefined && unboundSince !== a.createdAt) throw new CoreError(409, 'attachment now belongs to another draft');
    if (this.store.deleteUnboundAttachment(id, a.createdAt)) this.files?.remove(a.roomId, a.id);
  }

  /** Another revision already sent this file. Its message keeps its own bytes and binding. */
  private copySubmittedFile(file: StoredAttachment): string {
    if (!this.files) throw new CoreError(503, 'attachments are not available');
    this.requireAttachmentSpace(file.roomId, file.size);
    let bytes: Buffer;
    try {
      const path = this.files.pathFor(file.roomId, file.id, file.name);
      const stat = lstatSync(path);
      if (!stat.isFile() || stat.size !== file.size) throw new Error();
      bytes = readFileSync(path);
      if (createHash('sha256').update(bytes).digest('hex') !== file.sha256) throw new Error();
    } catch {
      throw new CoreError(409, L('原附件已变化或无法读取，请重新添加文件', 'The original attachment changed or could not be read. Attach the file again.'));
    }
    const id = randomUUID();
    const name = file.nameRedacted ? replacementName(file.mime, id) : file.name;
    this.store.insertAttachment({ ...file, id, name });
    try {
      this.files.write(file.roomId, id, name, bytes);
      return id;
    } catch (err) {
      this.deleteAttachment(id);
      throw err;
    }
  }

  /** The stored file of an attachment (for the local user's client only). */
  attachmentFile(id: string): { path: string; info: StoredAttachment } {
    const a = this.store.getAttachment(id);
    if (!a || !this.files) throw new CoreError(404, 'attachment not found');
    return { path: this.files.pathFor(a.roomId, a.id, a.name), info: a };
  }

  /** Deletes attachments uploaded but never sent within `maxAgeMs` (default one day). Returns how many. */
  sweepAttachments(maxAgeMs = 24 * 3600_000, nowMs = Date.now()): number {
    if (!this.files) return 0;
    let n = 0;
    for (const a of this.store.staleUnboundAttachments(new Date(nowMs - maxAgeMs).toISOString())) {
      if (this.store.deleteUnboundAttachment(a.id)) {
        this.files.remove(a.roomId, a.id);
        n++;
      }
    }
    return n;
  }

  /** The turn's messages plus, for a handoff to this member, the requests of the handed-off turn (their attachments). */
  private withHandoffRequests(sources: Message[], agentId: string): Message[] {
    const out = [...sources];
    for (const m of sources) {
      // A workflow step carries the run's task (its attachments).
      if (m.meta?.type === 'workflowStep' && m.meta.toAgentId === agentId) {
        const run = this.store.getWorkflowRun(m.meta.runId);
        const task = run && this.store.getMessage(run.messageId);
        if (task && !out.some((x) => x.id === task.id)) out.push(task);
        continue;
      }
      if (m.meta?.type !== 'handoff' || m.meta.toAgentId !== agentId) continue;
      try {
        for (const r of this.handoffRequests(m.roomId, m.meta.sourceMessageId, 0)) if (!out.some((x) => x.id === r.id)) out.push(r);
      } catch {
        // The source reply is gone: only the handoff message's own attachments.
      }
    }
    return out;
  }

  private turnAttachments(sources: Message[]): TurnAttachment[] {
    if (!this.files) return [];
    const out: TurnAttachment[] = [];
    const seen = new Set<string>();
    for (const m of sources) {
      for (const a of this.store.messageAttachments(m)) {
        if (seen.has(a.id)) continue;
        seen.add(a.id);
        out.push({ kind: a.kind, name: a.name, mime: a.mime, path: this.files.pathFor(a.roomId, a.id, a.name) });
      }
    }
    return out;
  }

  /**
   * Members created on the removed model-provider route (Claude Code with an API / plan key, schema v7) keep their
   * row but no longer start: they never fall back to the runtime's own login, whose billing and model differ.
   */
  private legacyProviderError(agent: Agent): CoreError {
    return new CoreError(
      409,
      L(
        '@{handle} 是用已移除的「模型供应商」功能创建的成员，不能再运行；不会改用本机登录。请删除该成员后重新创建。',
        '@{handle} was created with the removed “model providers” feature and can no longer run; it will not switch to your own login. Delete the member and create it again.',
        { handle: agent.handle },
      ),
    );
  }

  /** Call once at startup, before serving requests. Does not dispatch anything yet (see `start`). */
  recover(systemEnds: SystemEnd[] = []): void {
    const res = this.store.recoverAfterRestart();
    const notified = new Set<string>();
    // A member runs one turn at a time in a chat, so it gets one "continue" there, however many messages that turn took.
    const resumable = new Set<string>();
    const resumeOnce = (roomId: string, agentIds: string[]) => agentIds.filter((id) => !resumable.has(`${roomId}\u0000${id}`) && !!resumable.add(`${roomId}\u0000${id}`));
    // "Outcome unknown" first: a request that was in flight may have changed files, which matters more than the
    // fact that a partial reply or tool activity was cut off (one notice per request).
    const unknownByMessage = new Map<string, DeliveryInfo[]>();
    for (const d of res.unknown) unknownByMessage.set(d.messageId, [...(unknownByMessage.get(d.messageId) ?? []), d]);
    for (const [messageId, list] of unknownByMessage) {
      notified.add(messageId);
      const handles = list.map((d) => `@${this.store.getAgent(d.agentId)?.handle ?? d.agentId}`);
      const unknown = L(
        '上次运行停止时，这条消息已派发给 {handles}，但结果未知（可能已修改文件）。不会自动重新派发；请检查工作目录后再决定是否重新发送。',
        'When the app last stopped, this message had already been sent to {handles}, but the outcome is unknown (files may have changed). It is not sent again automatically; check the working folder before deciding whether to send it again.',
        { handles },
      );
      // A workflow step is taken up again from its card (the run holds there), not by a "continue" outside the run.
      const agentIds = this.workflowStepBehind(messageId) ? [] : resumeOnce(list[0]!.roomId, [...new Set(list.map((d) => d.agentId))]);
      this.store.insertMessage({
        roomId: list[0]!.roomId,
        kind: 'system',
        senderKind: 'system',
        senderId: 'system',
        body: zhText(unknown),
        meta: { type: 'notice', notice: unknown, ...(agentIds.length ? { resume: { agentIds, state: 'pending' as const, targets: this.recoveryTargets(list) } } : {}) },
        status: 'complete',
        replyTo: messageId,
      });
    }
    for (const m of res.messages) {
      // Approvals that were still waiting can no longer be answered: the native request died with the process.
      if (m.meta?.type === 'approval' && m.meta.state === 'pending') {
        this.store.updateMessage(m.id, { status: 'complete', meta: { ...m.meta, state: 'cancelled' } });
      }
      // A reply cut off mid-stream: if its request already got the "outcome unknown" notice, that one says more.
      const key = m.replyTo ?? m.id;
      if (notified.has(key)) continue;
      notified.add(key);
      this.store.insertMessage({
        roomId: m.roomId,
        kind: 'system',
        senderKind: 'system',
        senderId: 'system',
        body: zhText(CUT_OFF_NOTICE),
        meta: {
          type: 'notice',
          notice: CUT_OFF_NOTICE,
          ...(m.senderKind === 'agent' && this.store.getAgent(m.senderId) && !this.workflowStepBehind(m.replyTo) && resumeOnce(m.roomId, [m.senderId]).length
            ? { resume: { agentIds: [m.senderId], state: 'pending' as const, targets: this.recoveryTargets(this.store.messageDeliveries(key)) } }
            : {}),
        },
        status: 'complete',
        replyTo: m.id,
      });
    }
    for (const end of systemEnds) this.recoverSystemEnd(end, resumable);
    for (const d of res.requeue) this.lane(d.agentId, d.roomId).queue.push(d);
    // Handoffs waiting for a source turn the app stopped during: whether it changed files is unknown, so the user decides.
    for (const m of this.store.heldHandoffs()) {
      if (m.meta?.type !== 'handoff' || m.meta.state !== 'waiting') continue;
      const from = m.meta.fromAgentId;
      if (res.unknown.some((d) => d.agentId === from && d.roomId === m.roomId)) {
        this.store.updateMessage(m.id, { meta: { ...m.meta, state: 'confirm' } });
      }
    }
  }

  /**
   * Starts dispatching (persistent queue resumes here). `teamBaseUrl` is where Team MCP is served, e.g.
   * `http://127.0.0.1:4317/team-mcp/`; null disables Team MCP for new sessions.
   */
  start(teamBaseUrl: string | null, browserBaseUrl: string | null = null, desktopBaseUrl: string | null = null): void {
    this.teamBaseUrl = teamBaseUrl;
    this.browserBaseUrl = browserBaseUrl;
    this.desktopBaseUrl = desktopBaseUrl;
    this.started = true;
    if (this.files && !this.sweepTimer) {
      // Attachments uploaded but never sent: once now, then hourly.
      const sweep = () => {
        try {
          this.sweepAttachments();
        } catch (err) {
          console.warn(`attachment sweep failed: ${errorText(err)}`);
        }
      };
      sweep();
      this.sweepTimer = setInterval(sweep, 3600_000);
      this.sweepTimer.unref();
    }
    if (!this.idleTimer) {
      this.idleTimer = setInterval(() => this.closeIdleSessions(), Math.min(IDLE_SWEEP_MS, this.idleSessionMs));
      this.idleTimer.unref();
    }
    for (const ln of this.lanes.values()) if (ln.queue.length) this.kick(ln);
    // Handoffs whose source turn ended when the app stopped (nothing runs yet).
    void this.releaseHandoffs(null, null);
    // Workflow steps whose turn ended while the app was down (an unknown outcome holds the run for the user).
    this.recoverWorkflows();
    this.runDueSchedules();
    // Turns the user chose to continue when quitting.
    for (const m of this.store.autoResumeNotices()) {
      try {
        this.resumeTurn(m.id);
      } catch (err) {
        console.warn(`could not continue an interrupted turn: ${errorText(err)}`);
        this.settleResume(m, { state: 'pending' });
      }
    }
  }

  // ---- queries ----
  listRooms(): Room[] {
    return this.store.listRooms();
  }

  listAgents(): AgentWithStatus[] {
    return this.store.listAgents().map((a) => this.withStatus(a));
  }

  /**
   * What the desktop shell shows outside the window: members with a turn running or queued for their folder (the
   * computer is kept awake meanwhile), and native approvals still waiting for the user (Dock / taskbar badge).
   */
  /**
   * The desktop shell's counts. `busy` leaves out members whose turn is held by an approval the user has not answered:
   * the shell keeps the computer awake (when the user turned that on) only while some member actually runs.
   */
  attention(): { working: number; busy: number; approvals: number } {
    let working = 0;
    let busy = 0;
    const held = new Set([...this.liveApprovals.values()].map((l) => l.agentId));
    for (const a of this.store.listAgents()) {
      const s = this.statusOf(a);
      if (s === 'working' || s === 'waiting') working++;
      if (s === 'working' && !held.has(a.id)) busy++;
    }
    return { working, busy, approvals: this.liveApprovals.size };
  }

  /**
   * Token usage of members' turns in [from, to) — only what runtimes reported for turns run here, never the CLIs'
   * own history outside Harness Team.
   */
  usageSummary(from: string | null, to: string | null): UsageSummary {
    const s = this.store.usageSummary(from, to);
    const byAgent = s.byAgent.map((g) => {
      const a = g.key ? this.store.getAgent(g.key) : undefined;
      // Deleted agents keep their row with the handle suffixed "~<id>"; show the original handle.
      const handle = a ? a.handle.replace(/~[^~]*$/, '') : null;
      return { ...g, label: handle ? `@${handle}` : undefined, ...(a ? { runtimeKind: a.runtimeKind } : {}) };
    });
    const roomNames = new Map(this.store.listRooms().map((room) => [room.id, room.name]));
    const byRoom = s.byRoom.map((g) => ({ ...g, label: roomNames.get(g.key ?? '') }));
    return { from, to, ...s, byAgent, byRoom };
  }

  /** Stores what the runtime reported for one turn. Never fails the turn: usage is informational. */
  private recordUsage(room: Room, agent: Agent, replyMessageId: string, result: TurnResult, at?: string | null): void {
    // A runtime that reports no usage (DeepSeek Harness, Grok) still has its turn on the usage page, with no counts.
    const reported = result.usage?.length
      ? result.usage
      : agent.runtimeKind === 'mock'
        ? []
        : [{ model: agent.model ?? null, input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, costUsd: null, tokensUnknown: true as const }];
    if (!reported.length) return;
    try {
      for (const usage of reported) {
        this.store.insertUsage({
          roomId: room.id,
          agentId: agent.id,
          runtimeKind: agent.runtimeKind,
          providerId: agent.providerId ?? null,
          projectDir: room.projectDir ?? null,
          workspace: agent.workspace,
          replyMessageId,
          turnStatus: result.status,
          usage,
          ...(at ? { at } : {}),
        });
      }
    } catch (err) {
      console.warn(`usage not recorded: ${errorText(err)}`);
    }
    // A step's usage arrives after its delivery ended (and may come late): the card shows its cost again.
    try {
      const runs = new Set(this.store.deliveriesAnsweredBy(replyMessageId).flatMap((d) => this.workflowStepOf(d)?.runId ?? []));
      for (const runId of runs) if (this.store.getWorkflowRun(runId)) this.publishWorkflow(runId);
    } catch (err) {
      console.warn(`workflow cost not updated: ${errorText(err)}`);
    }
  }

  /** A cost the runtime reported after its turn ended: recorded with that turn's reply (the last one this Core saw). */
  private recordLateUsage(agentId: string, roomId: string, usage: TurnUsage): void {
    const room = this.store.getRoom(roomId);
    const agent = this.inRoom(this.store.getAgent(agentId), roomId);
    if (!room || !agent) return;
    const ref = this.lastReply.get(`${agentId}:${roomId}`);
    const last = ref ? { replyMessageId: ref.replyMessageId(), turnStatus: ref.status } : this.store.lastUsageTurn(agentId, roomId);
    if (!last) {
      console.warn(`a cost reported after its turn (${agentId}) could not be matched to a turn; not recorded`);
      return;
    }
    // Recorded at the time of that turn: a cost that arrives after midnight still belongs to the day the turn used it.
    this.recordUsage(room, agent, last.replyMessageId, { status: last.turnStatus as TurnResult['status'], usage: [usage] }, this.store.usageTurnAt(last.replyMessageId));
  }

  roomSnapshot(roomId: string, limit?: number): RoomSnapshot {
    const room = this.store.getRoom(roomId);
    if (!room) throw new CoreError(404, 'room not found');
    const messages = this.store.listMessages(roomId, { limit }).map((message) => this.quotaMessageView(message));
    const queued = this.store.queuedMessagesBefore(roomId, messages[0]?.seq ?? 0);
    const eventSeq = this.bus.currentSeq;
    return {
      eventSeq,
      room,
      members: this.store.listMembers(roomId).map((a) => this.withStatus(a)),
      messages,
      deliveries: this.store.listRoomDeliveries(roomId, { minSeq: messages[0]?.seq ?? 0 }),
      queuedBeforePage: { messages: queued, deliveries: queued.flatMap((m) => this.store.messageDeliveries(m.id)) },
      schedules: this.store.listSchedules(roomId),
      context: this.contextOf(roomId),
    };
  }

  private contextOf(roomId: string): Record<string, ContextUsage> {
    const out: Record<string, ContextUsage> = {};
    for (const { agentId, json } of this.store.roomContexts(roomId)) {
      try {
        out[agentId] = JSON.parse(json) as ContextUsage;
      } catch {
        // Unreadable: not shown.
      }
    }
    return out;
  }

  /** After a turn: the session is asked how full its context is (no model request); a failed read changes nothing. */
  private async readContext(agentId: string, roomId: string, session: AgentSession): Promise<void> {
    if (!session.contextUsage) return;
    const usage = await session.contextUsage().catch(() => null);
    if (!usage || this.sessions.get(`${agentId}:${roomId}`) !== session) return;
    this.noteContext(agentId, roomId, session.nativeSessionId, usage);
  }

  /**
   * How full a session's context is, after a turn or while one runs (OpenSessionArgs.onContext): saved with the
   * session's binding, so it is shown again after a restart, and sent to the clients.
   */
  private noteContext(agentId: string, roomId: string, nativeSessionId: string, usage: ContextUsage): void {
    if (!this.store.setBindingContext(agentId, roomId, nativeSessionId, JSON.stringify(usage))) return;
    this.bus.publish({ type: 'context.updated', roomId, agentId, usage });
  }

  /** The member's session in this chat is gone or replaced: its context is no longer known. */
  private dropContext(agentId: string, roomId: string): void {
    if (this.store.clearBindingContext(agentId, roomId)) this.bus.publish({ type: 'context.updated', roomId, agentId, usage: null });
  }

  /** The page of messages before `beforeSeq` (scrolling back in a chat), with their deliveries. */
  messagesBefore(roomId: string, beforeSeq: number, limit?: number): OlderMessages {
    if (!this.store.getRoom(roomId)) throw new CoreError(404, 'room not found');
    const messages = this.store.listMessages(roomId, { beforeSeq, limit }).map((message) => this.quotaMessageView(message));
    const deliveries = messages.length ? this.store.listRoomDeliveries(roomId, { minSeq: messages[0]!.seq, beforeSeq }) : [];
    return { messages, deliveries };
  }

  messagesAfter(roomId: string, afterSeq: number, limit?: number): Message[] {
    if (!this.store.getRoom(roomId)) throw new CoreError(404, 'room not found');
    return this.store.listMessages(roomId, { afterSeq, limit }).map((message) => this.quotaMessageView(message));
  }

  /** The protected data folder that `p` is, contains or lies inside, if any. */
  /** A member's working folder: an absolute path to an existing folder that does not overlap the data folder. */
  private checkWorkspace(ws: string): string {
    if (!isAbsolute(ws)) throw new CoreError(400, L('工作目录必须是绝对路径', 'The working folder must be an absolute path'));
    const workspace = resolve(ws);
    if (!existsSync(workspace) || !statSync(workspace).isDirectory()) {
      throw new CoreError(400, L('工作目录不存在或不是文件夹：{path}', 'The working folder does not exist or is not a folder: {path}', { path: workspace }));
    }
    const dir = this.overlapsDataDir(workspace);
    if (dir) {
      throw new CoreError(
        400,
        L(
          '工作目录与 Harness Team 数据目录重叠（{dir}）。数据目录里有本地访问令牌和数据库，成员在自己的工作目录内通常无需审批即可读写；请选择不包含数据目录的工作目录，或用 --data-dir 把数据目录放到其他位置。',
          'The working folder overlaps the Harness Team data folder ({dir}). The data folder holds the local access token and the database, and members can usually read and write inside their working folder without approval; choose a working folder that does not contain the data folder, or move the data folder with --data-dir.',
          { dir },
        ),
      );
    }
    return workspace;
  }

  /** The member as it works in this room: in the room's own folder for it when one is set (Room.memberWorkspaces). */
  private inRoom<T extends Agent | undefined>(agent: T, roomId: string): T {
    if (!agent) return agent;
    let ws = this.store.memberWorkspace(roomId, agent.id);
    if (!ws && !agent.workspace && usesRoomWorkspace(agent.runtimeKind)) {
      const room = this.store.getRoom(roomId);
      ws = room?.projectDir ?? room?.managedWorkspace ?? null;
    }
    return ws && ws !== agent.workspace ? { ...agent, workspace: ws } : agent;
  }

  private validManagedPath(room: Room, dir: string): boolean {
    const root = this.managedWorkspacesDir;
    return !!root && dirname(dir) === root && basename(dir) === room.id && !this.overlapsDataDir(dir) &&
      !lstatSync(root, { throwIfNoEntry: false })?.isSymbolicLink() && !lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink();
  }

  /** A managed folder is also a root for opening file links, including its old files after a project switch. */
  managedFileRoot(room: Room): string | null {
    const dir = room.managedWorkspace;
    try { return dir && this.validManagedPath(room, dir) ? dir : null; } catch { return null; }
  }

  /** Only first use may create this directory. A missing previously used folder should be reported to its owner. */
  private prepareManagedWorkspace(room: Room): string {
    if (!this.managedWorkspacesDir) throw new Error('No chat workspace directory configured');
    const dir = room.managedWorkspace ?? join(this.managedWorkspacesDir, room.id);
    if (!this.validManagedPath(room, dir)) {
      throw new CoreError(400, L('群工作目录路径无效，请选择项目目录。', 'Invalid chat workspace path. Choose a project folder.'));
    }
    if (!room.managedWorkspace) mkdirSync(dir, { recursive: true });
    this.checkWorkspace(dir);
    return dir;
  }

  private ensureManagedWorkspace(room: Room): string {
    const dir = this.prepareManagedWorkspace(room);
    if (!room.managedWorkspace) this.bus.publish({ type: 'room.updated', room: this.store.recordManagedWorkspace(room.id, dir) });
    return dir;
  }

  private workingMember(member: Agent, room: Room): Agent {
    const assigned = room.memberWorkspaces[member.id] ?? member.workspace;
    if (assigned || !usesRoomWorkspace(member.runtimeKind)) return assigned ? { ...member, workspace: assigned } : member;
    return { ...member, workspace: room.projectDir ? this.checkWorkspace(room.projectDir) : this.ensureManagedWorkspace(room) };
  }

  private overlapsDataDir(p: string): string | null {
    return this.protectedDirs.find((dir) => pathsOverlap(p, dir)) ?? null;
  }

  /** A room's project folder: an existing absolute folder that does not overlap the data folder (it prefills members' working folders). */
  private checkProjectDir(dir: string): string {
    const d = unquotePath(dir);
    if (!d || d.length > 1000 || !isAbsolute(d)) throw new CoreError(400, L('项目目录必须是绝对路径', 'The project folder must be an absolute path'));
    const p = resolve(d);
    if (!existsSync(p) || !statSync(p).isDirectory()) throw new CoreError(400, L('项目目录不存在或不是文件夹：{path}', 'The project folder does not exist or is not a folder: {path}', { path: p }));
    const data = this.overlapsDataDir(p);
    if (data) {
      throw new CoreError(
        400,
        L('项目目录与 Harness Team 数据目录重叠（{dir}），请选择不包含数据目录的文件夹', 'The project folder overlaps the Harness Team data folder ({dir}); choose a folder that does not contain it', { dir: data }),
      );
    }
    return p;
  }

  /** A chat's other project folders: each checked like the main one, once, without the main one; none without it. */
  private checkExtraDirs(main: string | null, dirs: string[]): string[] {
    if (!main) {
      if (dirs.some((d) => d.trim())) throw new CoreError(400, L('先选主项目目录，再添加其他目录', 'Choose the main project folder before adding others'));
      return [];
    }
    const seen = new Set([pathKey(main)]);
    const out: string[] = [];
    for (const raw of dirs) {
      if (!raw.trim()) continue;
      const dir = this.checkProjectDir(raw);
      if (seen.has(pathKey(dir))) continue;
      seen.add(pathKey(dir));
      out.push(dir);
    }
    if (out.length > ROOM_EXTRA_DIRS_MAX) throw new CoreError(400, L('一个群聊最多 {n} 个其他项目目录', 'A chat can have at most {n} other project folders', { n: ROOM_EXTRA_DIRS_MAX }));
    return out;
  }

  // ---- commands ----
  createRoom(name: string, projectDir?: string | null, agentLanguage: AgentLanguage = 'zh', parallelInFolder = DEFAULT_ROOM_PARALLEL_IN_FOLDER, extraDirs: string[] = []): Room {
    const trimmed = name.trim();
    if (!trimmed || trimmed.length > 80) throw new CoreError(400, 'room name must be 1-80 characters');
    const main = projectDir ? this.checkProjectDir(projectDir) : null;
    const room = this.store.createRoom(trimmed, main, agentLanguage, parallelInFolder, this.checkExtraDirs(main, extraDirs));
    this.bus.publish({ type: 'room.created', room });
    return room;
  }

  /**
   * Rename, pause/resume automatic agent-to-agent delivery, change the hop limit, or the sidebar placement (project
   * group, pinned, archived — display only).
   */
  async updateRoom(roomId: string, input: RoomPatch): Promise<Room> {
    let cur = this.store.getRoom(roomId);
    if (!cur) throw new CoreError(404, 'room not found');
    const patch: RoomPatch = { ...input };
    if (patch.name !== undefined) {
      patch.name = patch.name.trim();
      if (!patch.name || patch.name.length > 80) throw new CoreError(400, 'room name must be 1-80 characters');
    }
    // An archived chat leaves the pinned spot (it moves to the Archived section anyway).
    if (patch.archived === true && patch.pinned === undefined) patch.pinned = false;
    if (typeof patch.projectDir === 'string') patch.projectDir = this.checkProjectDir(patch.projectDir);
    // A change against the list a window showed: what it added and took out, over what is saved now (another window's
    // change since stays).
    if (patch.extraDirs !== undefined && patch.extraDirsBase !== undefined) {
      const key = (d: string) => pathKey(resolve(unquotePath(d) || '.'));
      const base = new Set(patch.extraDirsBase.map(key));
      const now = new Set(cur.extraDirs.map(pathKey));
      // In this window's order (a folder replaced in place stays in its place, #18976), without one another window took
      // out meanwhile; then the ones another window added meanwhile.
      const mine = patch.extraDirs.filter((d) => d.trim() && !(base.has(key(d)) && !now.has(key(d))));
      const theirs = cur.extraDirs.filter((d) => !base.has(pathKey(d)) && !mine.some((m) => key(m) === pathKey(d)));
      patch.extraDirs = [...mine, ...theirs];
    }
    delete patch.extraDirsBase;
    // The other folders go with the main one: no main one (also from a page without them), none; a new main one keeps
    // them (without itself).
    const main = patch.projectDir === undefined ? cur.projectDir : patch.projectDir;
    if (main === null && patch.extraDirs === undefined) {
      if (cur.extraDirs.length) patch.extraDirs = [];
    } else if (patch.extraDirs !== undefined || patch.projectDir !== undefined) patch.extraDirs = this.checkExtraDirs(main, patch.extraDirs ?? cur.extraDirs);
    if (patch.autoHopLimit !== undefined && patch.autoHopLimit !== null) {
      if (!Number.isInteger(patch.autoHopLimit) || patch.autoHopLimit < 0 || patch.autoHopLimit > MAX_HOP_LIMIT) {
        throw new CoreError(400, `autoHopLimit must be an integer 0-${MAX_HOP_LIMIT}`);
      }
    }
    const previousDefault = cur.projectDir ?? cur.managedWorkspace;
    const nextDefault = main ?? cur.managedWorkspace;
    const followers = (room: Room) => this.store.listMembers(room.id).filter(a => usesRoomWorkspace(a.runtimeKind) && !a.workspace && !room.memberWorkspaces[a.id]);
    const changedFolder = previousDefault !== nextDefault && !(previousDefault && nextDefault && sameFolder(previousDefault, nextDefault))
      ? followers(cur)
      : [];
    for (const a of changedFolder) this.assertFolderIdle(roomId, a);
    const configured = changedFolder.filter(needsFolderValidation);
    let prepared: string | null = null;
    if (configured.length) {
      if (!nextDefault && configured.some(needsFolderModelProbe)) prepared = this.prepareManagedWorkspace(cur);
      const cwd = nextDefault ?? prepared;
      const originalPath = cwd && pathKey(cwd);
      for (const member of configured) await this.validateMemberFolder(member, cwd);
      const latest = this.store.getRoom(roomId);
      if (!latest) throw new CoreError(404, 'room not found');
      if (latest.projectDir !== cur.projectDir || JSON.stringify(latest.extraDirs) !== JSON.stringify(cur.extraDirs) ||
          folderConfigSnapshot(followers(latest)) !== folderConfigSnapshot(changedFolder) || (cwd && pathKey(this.checkWorkspace(cwd)) !== originalPath)) {
        throw new CoreError(409, N('err.folderSettingsChanged'));
      }
      for (const a of changedFolder) this.assertFolderIdle(roomId, a);
      cur = latest;
    }
    const room = this.store.transaction(() => {
      if (prepared && !cur.managedWorkspace) this.store.recordManagedWorkspace(roomId, prepared);
      if (cur.projectDir && (patch.projectDir !== undefined || patch.extraDirs !== undefined)) {
        const kept = new Set((main ? [main, ...(patch.extraDirs ?? cur.extraDirs)] : []).map(pathKey));
        const retired = [cur.projectDir, ...cur.extraDirs].filter(dir => !kept.has(pathKey(dir)) && !this.overlapsDataDir(dir));
        rememberProjectFiles(this.store, roomId, retired);
      }
      const updated = this.store.updateRoom(roomId, patch);
      for (const a of changedFolder) this.resetFolderSession(a.id, roomId);
      return updated;
    });
    this.bus.publish({ type: 'room.updated', room });
    // Members may now share a folder in this chat: those of its members waiting for one go on at once (#21644).
    if (!cur.parallelInFolder && room.parallelInFolder) this.freeFolderWaiters(roomId);
    if (!cur.autoPaused && room.autoPaused) {
      // Pull not-yet-dispatched agent-to-agent deliveries of this room out of the queues.
      let held = 0;
      for (const st of this.lanes.values()) {
        if (st.roomId !== roomId) continue;
        st.queue = st.queue.filter((d) => {
          if (d.origin !== 'agent') return true;
          this.publishDelivery(this.store.updateDelivery(d.id, { state: 'held' }));
          held++;
          return false;
        });
      }
      this.systemNotice(roomId, N('room.paused', { held: held ? N('room.pausedHeld', { n: held }) : null }));
    } else if (cur.autoPaused && !room.autoPaused) {
      // Handoffs wait for their source member, not for the pause.
      const handoffs = new Set(this.store.heldHandoffs(roomId).map((m) => m.id));
      const held = this.store.listRoomDeliveries(roomId, { state: 'held' }).filter((d) => !handoffs.has(d.messageId));
      this.systemNotice(roomId, N('room.resumed', { released: held.length ? N('room.resumedReleased', { n: held.length }) : null }));
      for (const d of held) this.enqueue(this.store.updateDelivery(d.id, { state: 'queued' }));
    }
    if (cur.agentLanguage !== room.agentLanguage) {
      this.systemNotice(
        roomId,
        room.agentLanguage === 'en'
          ? L('成员的工作语言改为英文，从各成员的下一回合起生效。', 'Members now work in English, from each member’s next turn.')
          : L('成员的工作语言改为简体中文，从各成员的下一回合起生效。', 'Members now work in Simplified Chinese, from each member’s next turn.'),
      );
    }
    return room;
  }

  /**
   * Deletes a room with its messages, deliveries, tasks, cursors and native session bindings (database cascades).
   * Refused while any agent is busy in the room (running a turn, waiting for its workspace, or a native turn not yet
   * confirmed ended): the user interrupts first. Not-yet-dispatched deliveries of the room are dropped. Agents stay
   * (they may be in other rooms); the native Codex / Claude Code session files on disk are not deleted.
   */
  async deleteRoom(roomId: string): Promise<void> {
    const room = this.store.getRoom(roomId);
    if (!room) throw new CoreError(404, 'room not found');
    const busy = [...this.lanes.values()]
      .filter((st) => st.roomId === roomId && st.active)
      .map((st) => '@' + (this.store.getAgent(st.agentId)?.handle ?? st.agentId));
    if (busy.length) {
      throw new CoreError(409, L('{who} 仍在这个群聊中运行或等待工作目录，请先中断，等其停止后再删除。', 'Still running or waiting for a working folder in this chat: {who}. Interrupt first, then delete once they have stopped.', { who: busy }));
    }
    for (const [key, st] of this.lanes) if (st.roomId === roomId) this.lanes.delete(key);
    for (const [id, input] of this.pendingUserInputs) if (input.roomId === roomId) this.pendingUserInputs.delete(id);
    for (const [id, a] of this.liveApprovals) if (a.roomId === roomId) this.liveApprovals.delete(id);
    for (const [token, id] of this.teamTokens) if (id.roomId === roomId) this.teamTokens.delete(token);
    const suffix = `:${roomId}`;
    for (const key of [...this.teamTokenByKey.keys()]) if (key.endsWith(suffix)) this.teamTokenByKey.delete(key);
    for (const key of [...this.lastReply.keys()]) if (key.endsWith(suffix)) this.lastReply.delete(key);
    const sessions: AgentSession[] = [];
    for (const [key, s] of this.sessions) {
      if (!key.endsWith(suffix)) continue;
      this.sessions.delete(key);
      sessions.push(s);
    }
    this.store.deleteRoom(roomId);
    this.onBrowserRoomDeleted?.(roomId);
    this.release(null, roomId);
    try {
      this.files?.removeRoom(roomId);
    } catch (err) {
      console.error(`could not delete attachments of room ${roomId}: ${errorText(err)}`);
    }
    this.bus.publish({ type: 'room.deleted', roomId });
    this.notifyIdle();
    // Release the room's native session handles (the native session history itself stays with the runtime).
    await Promise.all(sessions.map((s) => s.close().catch(() => {})));
    this.forgetBrowser(null, roomId);
  }

  /**
   * Creates an agent. Only the display name is required: without a handle one is generated (unique, case-insensitive)
   * from the display name or the runtime. Model/effort are validated against what the native runtime itself reports.
   * The handle is allocated and inserted synchronously (no await in between), so concurrent requests cannot collide.
   */
  async createAgent(input: {
    roomId?: string;
    handle?: string | null;
    displayName: string;
    runtimeKind: RuntimeKind;
    workspace?: string;
    worktree?: boolean;
    model?: string | null;
    effort?: string | null;
    billingShown?: RuntimeBilling | null;
    speed?: string | null;
    contextWindow?: number | null;
    autoCompact?: number | null;
    contextTier?: string | null;
    permissionMode?: PermissionMode | null;
    acknowledgePermissionRisk?: string;
    collabMode?: CollabMode;
    acknowledgeCollabRisk?: string;
    language?: AgentLanguage | null;
    chrome?: boolean;
    browser?: boolean;
    desktop?: boolean;
    providerId?: string | null;
    chat?: ChatMemberSettings;
  }): Promise<AgentWithStatus> {
    const displayName = checkDisplayName(input.displayName);
    const isChat = input.runtimeKind === 'chat';
    if (!isChat && (input.providerId || input.chat)) throw new CoreError(400, L('只有 API 成员有供应商', 'Only API members have a provider'));
    if (input.chrome !== undefined && input.runtimeKind !== 'claude') throw new CoreError(400, L('只有 Claude Code 成员可以启用 Claude in Chrome', 'Only Claude Code members can use Claude in Chrome'));
    const permissionMode = checkPermissionMode(input.runtimeKind, input.permissionMode);
    checkPermissionRisk(permissionMode, input.acknowledgePermissionRisk);
    const fullCollab = input.collabMode === 'full';
    if (input.collabMode !== undefined && input.runtimeKind !== 'antigravity') {
      throw new CoreError(400, L('只有 Antigravity 成员有协作模式', 'Only Antigravity members have a collaboration mode'));
    }
    // Same rule as switching later: full mode only through the warning the user confirmed, for its current version.
    if (fullCollab && input.acknowledgeCollabRisk !== COLLAB_WARNING_VERSION) {
      throw new CoreError(409, L('启用完整协作模式前需要在风险提示中确认', 'Confirm the risk warning before enabling full collaboration mode'));
    }
    const manual = input.handle?.trim() ? input.handle.trim().replace(/^@/, '').normalize('NFKC') : null;
    if (manual) checkHandle(manual);
    const adapter = this.registry.get(input.runtimeKind);
    const desc = adapter?.describe();
    if (!adapter || !desc?.available) throw new CoreError(400, runtimeUnavailable(desc?.label ?? input.runtimeKind, desc?.note));
    if (input.browser !== undefined && (isChat || !desc.capabilities.teamMcp)) throw browserRefused(desc.label);
    if (input.desktop !== undefined && !desktopRuntime(input.runtimeKind, desc.capabilities.teamMcp)) throw desktopRefused(desc.label);
    let workspace: string | undefined;
    if (input.workspace?.trim()) {
      const ws = unquotePath(input.workspace ?? '');
      if (!ws) throw new CoreError(400, L('{runtime} 成员需要工作目录', '{runtime} members need a working folder', { runtime: desc.label }));
      workspace = this.checkWorkspace(ws);
    }
    if (input.worktree && !workspace) throw new CoreError(400, L('创建 Worktree 需要一个 Git 仓库作为工作目录', 'Creating a worktree needs a Git repository as the working folder'));
    const model = normalizeOption(input.model);
    const effort = normalizeOption(input.effort);
    const speedIn = normalizeOption(input.speed);
    // API members: standard is no faster tier, stored as null (nothing is sent).
    const speed = isChat && speedIn === STANDARD_SPEED ? null : speedIn;
    const room = input.roomId ? this.store.getRoom(input.roomId) : undefined;
    if (input.roomId && !room) throw new CoreError(404, 'room not found');
    const needsModelProbe = !!(model || effort || (speed && speed !== STANDARD_SPEED));
    const configDir = workspace ?? (room && usesRoomWorkspace(input.runtimeKind)
      ? room.projectDir ?? room.managedWorkspace ?? (needsModelProbe ? this.ensureManagedWorkspace(room) : null) : null);
    const ctx = checkContextSettings(input.runtimeKind, desc.label, input.contextWindow, input.autoCompact, input.contextTier, model);
    if (isChat) {
      this.validateChatConfig(input.providerId ?? null, model, effort, speed, ctx);
    } else await this.validateModelConfig(input.runtimeKind, model, effort, configDir, speed);
    await this.checkModeAvailable(input.runtimeKind, permissionMode, configDir);
    if (room && !workspace && needsModelProbe && usesRoomWorkspace(input.runtimeKind)) {
      const current = this.store.getRoom(room.id);
      const dir = current?.projectDir ?? current?.managedWorkspace;
      if (!configDir || !dir || !sameFolder(dir, configDir)) throw new CoreError(409, N('err.folderChangedDuringSave'));
    }

    // ---- synchronous from here on: allocate the handle, create the worktree, insert ----
    let handle: string;
    if (manual) {
      if (this.store.getAgentByHandle(manual)) {
        throw new CoreError(409, L('@ 名称 @{handle} 已被其他成员使用（不区分大小写），可改用 @{alt}', 'The handle @{handle} is already used by another member (case-insensitive); you could use @{alt}', { handle: manual, alt: this.allocateHandle(manual, false) }));
      }
      handle = manual;
    } else {
      const base = handleBase(displayName, input.runtimeKind);
      handle = this.allocateHandle(base.base, base.numbered);
    }
    if (input.worktree) workspace = createWorktree(workspace!, handle);
    let agent: Agent;
    try {
      agent = this.store.createAgent({
        handle,
        displayName,
        runtimeKind: input.runtimeKind,
        isMock: desc.isMock,
        workspace,
        model,
        effort,
        speed,
        ...ctx,
        permissionMode,
        language: input.language ?? null,
        ...(input.runtimeKind === 'claude' ? { chrome: input.chrome === true } : {}),
        ...(isChat ? {} : { browser: input.browser === true }),
        ...(desktopRuntime(input.runtimeKind, desc.capabilities.teamMcp) ? { desktop: input.desktop === true } : {}),
        ...(isChat ? { providerId: input.providerId ?? null, chat: input.chat ?? { ...DEFAULT_CHAT_MEMBER } } : {}),
      });
    } catch (e) {
      // Another process wrote the same handle between the check and the insert (shared database file).
      if (/UNIQUE/i.test(errorText(e))) throw new CoreError(409, L('@ 名称 @{handle} 刚被其他成员占用，请重试', 'The handle @{handle} was just taken by another member; try again', { handle }));
      throw e;
    }
    // Chosen in the add form, after the same warning; the member is in no room yet, so there is no notice to post.
    if (fullCollab) agent = this.store.setCollabMode(agent.id, 'full', COLLAB_WARNING_VERSION);
    if (await this.noteChosenBilling(agent.id, configDir, input.billingShown ?? null)) agent = this.store.getAgent(agent.id) ?? agent;
    const withStatus = this.withStatus(agent);
    this.bus.publish({ type: 'agent.created', agent: withStatus });
    return withStatus;
  }

  /** Preview of the handle that would be generated now. Only a preview: the Core allocates again on create. */
  suggestHandle(displayName: string, runtimeKind: RuntimeKind): string {
    const base = handleBase(displayName.trim(), runtimeKind);
    return this.allocateHandle(base.base, base.numbered);
  }

  /** First free handle: base, base2, base3… (base1, base2… when `numbered`). Reserved names count as taken. */
  private allocateHandle(base: string, numbered: boolean): string {
    for (let n = numbered ? 1 : 0; n < 10_000; n++) {
      if (n === 1 && !numbered) continue;
      const suffix = n === 0 ? '' : String(n);
      const h = [...base].slice(0, HANDLE_MAX - suffix.length).join('') + suffix;
      if (!HANDLE_PATTERN.test(h) || RESERVED_HANDLES.has(handleKey(h))) continue;
      if (!this.store.getAgentByHandle(h)) return h;
    }
    throw new CoreError(409, L('无法生成可用的 @ 名称，请手动填写', 'Could not generate a free handle; enter one yourself'));
  }

  /** Models and effort levels as the runtime itself reports them (for the create/edit forms). */
  async modelCatalog(
    runtimeKind: RuntimeKind,
    opts: { refresh?: boolean; cwd?: string | null } = {},
  ): Promise<RuntimeModelCatalog> {
    const adapter = this.registry.get(runtimeKind);
    const desc = adapter?.describe();
    const unavailable = (source: string, error: Localized): RuntimeModelCatalog => ({
      runtimeKind,
      available: false,
      source,
      error,
      models: [],
      nativeDefault: null,
      fetchedAt: new Date().toISOString(),
    });
    if (!adapter || !desc?.available) return unavailable('none', runtimeUnavailable(desc?.label ?? runtimeKind));
    if (!adapter.listModels) return unavailable('none', L('{runtime} 不提供模型或 Effort 选择，只能使用默认配置', '{runtime} offers no model or effort choice; only the default configuration can be used', { runtime: desc.label }));
    try {
      if (opts.cwd) this.checkWorkspace(opts.cwd);
      const cat = await adapter.listModels(opts);
      if (cat.available && cat.permissionModes) this.modeReports.set(`${runtimeKind}|${opts.cwd ?? ''}`, { at: Date.now(), modes: cat.permissionModes });
      return cat;
    } catch (e) {
      return unavailable('error', L('无法从 {runtime} 获取模型列表：{error}', 'Could not get the model list from {runtime}: {error}', { runtime: desc.label, error: errorNotice(e) }));
    }
  }

  /**
   * Strict check of an explicit model/effort against the runtime's own catalog. null/null (follow the runtime's
   * default) is always accepted and needs no discovery. Errors are Chinese and say what is allowed instead.
   */
  private async validateModelConfig(runtimeKind: RuntimeKind, model: string | null, effort: string | null, cwd: string | null, speed: string | null = null) {
    const label0 = this.registry.get(runtimeKind)?.describe().label ?? runtimeKind;
    if (speed !== null && !SPEED_RUNTIMES.has(runtimeKind)) throw speedUnsupported(label0);
    if (speed !== null && !EFFORT_PATTERN.test(speed)) throw new CoreError(400, L('速度「{speed}」格式无效', 'The speed “{speed}” is not valid', { speed }));
    // Standard speed is always accepted: it only keeps a faster tier from the runtime's own configuration off.
    if (speed === STANDARD_SPEED) speed = null;
    if (model === null && effort === null && speed === null) return;
    if (model !== null && !isModelId(model)) throw new CoreError(400, L('模型标识「{model}」格式无效', 'The model id “{model}” is not valid', { model }));
    if (effort !== null && !EFFORT_PATTERN.test(effort)) throw new CoreError(400, L('Effort「{effort}」格式无效', 'The effort “{effort}” is not valid', { effort }));
    const cat = await this.modelCatalog(runtimeKind, { cwd });
    const label = this.registry.get(runtimeKind)?.describe().label ?? runtimeKind;
    if (!cat.available) {
      throw new CoreError(400, L('{error}。只能选择「跟随默认配置」，或稍后重试。', '{error}. Only “Default” can be chosen, or try again later.', { error: cat.error ?? L('无法获取 {runtime} 的模型列表', 'Could not get the model list of {runtime}', { runtime: label }) }));
    }
    let efforts: string[];
    let speeds: RuntimeSpeedOption[];
    let modelName: NoticeText;
    if (model !== null) {
      // A full model id the runtime resolves an alias to (claude-fable-5-2 for fable) is that model.
      const opt = cat.models.find((m) => m.id === model) ?? cat.models.find((m) => m.resolvedModel === model);
      if (!opt) throw new CoreError(400, L('模型「{model}」不在 {runtime} 当前报告的可用模型中，请刷新模型列表后重选', 'The model “{model}” is not among the models {runtime} reports right now; refresh the model list and choose again', { model, runtime: label }));
      efforts = opt.efforts;
      speeds = opt.speeds ?? [];
      modelName = L('模型「{name}」', 'The model “{name}”', { name: opt.displayName });
    } else {
      if (!cat.nativeDefault) throw new CoreError(400, L('无法确定 {runtime} 默认模型支持哪些 Effort，请同时选择一个模型', 'Cannot tell which efforts the default model of {runtime} supports; choose a model as well', { runtime: label }));
      efforts = cat.nativeDefault.efforts;
      speeds = cat.nativeDefault.speeds ?? [];
      modelName = cat.nativeDefault.model ? L('默认模型「{name}」', 'The default model “{name}”', { name: cat.nativeDefault.model }) : L('默认模型', 'The default model');
    }
    if (speed !== null) {
      const s = speeds.find((o) => o.id === speed);
      if (!s) {
        throw new CoreError(
          400,
          speeds.length
            ? L('{model}在这个账号上没有速度「{speed}」，可选：{options}', '{model} has no speed “{speed}” on this account; available: {options}', { model: modelName, speed, options: speeds.map((o) => o.name) })
            : L('{model}在这个账号上没有更快的速度可选', '{model} offers no faster speed on this account', { model: modelName }),
        );
      }
      if (!s.available) throw new CoreError(400, L('速度「{speed}」现在不可用：{reason}', 'The speed “{speed}” cannot be used now: {reason}', { speed: s.name, reason: s.reason ?? L('运行时没有说明原因', 'the runtime gave no reason') }));
    }
    if (effort !== null) {
      if (!efforts.length) throw new CoreError(400, L('{model}不支持选择 Effort，请使用「默认 Effort」', '{model} does not support choosing an effort; use “Default effort”', { model: modelName }));
      if (!efforts.includes(effort)) throw new CoreError(400, L('{model}不支持 Effort「{effort}」，可选：{options}', '{model} does not support the effort “{effort}”; available: {options}', { model: modelName, effort, options: efforts }));
    }
  }

  /** A chat member needs an enabled provider and model; its reasoning level and speed are ones that model has. */
  private validateChatConfig(providerId: string | null, model: string | null, effort: string | null, speed: string | null, context: { contextWindow: number | null; autoCompact: number | null }) {
    if (!this.chatModels) throw new CoreError(400, L('API 成员在这次启动中不可用', 'API members are not available in this run'));
    if (!providerId) throw new CoreError(400, L('请为 API 成员选择一个供应商', 'Choose a provider for the API member'));
    if (!model) throw new CoreError(400, L('请为 API 成员选择一个模型', 'Choose a model for the API member'));
    const r = this.chatModels.resolve(providerId, model);
    if ('error' in r) throw new CoreError(400, r.error);
    if (context.autoCompact && context.autoCompact > (context.contextWindow ?? r.model.contextTokens)) {
      throw new CoreError(400, L('自动压缩阈值不能大于上下文窗口', 'The auto-compact threshold cannot be larger than the context window'));
    }
    if (effort !== null && !r.model.reasoningLevels.includes(effort)) {
      throw new CoreError(
        400,
        r.model.reasoningLevels.length
          ? L('模型「{m}」没有推理等级「{e}」，可选：{options}', 'The model “{m}” has no reasoning level “{e}”; available: {options}', { m: model, e: effort, options: r.model.reasoningLevels })
          : L('模型「{m}」没有推理等级可选', 'The model “{m}” has no reasoning levels to choose from', { m: model }),
      );
    }
    if (speed !== null && !r.model.speeds.includes(speed)) {
      throw new CoreError(
        400,
        r.model.speeds.length
          ? L('模型「{m}」没有速度「{s}」，可选：{options}', 'The model “{m}” has no speed “{s}”; available: {options}', { m: model, s: speed, options: r.model.speeds })
          : L('模型「{m}」没有更快的速度可选', 'The model “{m}” offers no faster speed', { m: model }),
      );
    }
  }

  /**
   * A chosen permission mode the runtime reported as turned off on this machine (in the last catalog read for the
   * member's folder, else without a folder, as the forms show it) is refused with the runtime's reason. Nothing is
   * started for this check; when nothing was read, the runtime's own report at the start of a turn still decides.
   */
  private async checkModeAvailable(runtimeKind: RuntimeKind, mode: PermissionMode | null, cwd: string | null) {
    if (!mode) return;
    const fresh = (k: string) => {
      const r = this.modeReports.get(k);
      return r && Date.now() - r.at < MODE_REPORT_TTL_MS ? r.modes : null;
    };
    const modes = (cwd ? fresh(`${runtimeKind}|${cwd}`) : null) ?? fresh(`${runtimeKind}|`);
    const entry = modes?.find((m) => m.id === mode);
    if (entry && !entry.available) {
      throw new CoreError(
        400,
        L('权限模式「{mode}」在这台电脑上不可用：{reason}', 'The permission mode “{mode}” is not available on this computer: {reason}', {
          mode,
          reason: entry.reason ?? L('运行时没有提供它', 'the runtime does not offer it'),
        }),
      );
    }
  }

  /** Default member avatar per runtime (display only, never sent to a runtime). */
  avatarDefaults(): AvatarDefaults {
    return this.store.avatarDefaults();
  }

  /** Sets (or with null removes) a runtime's default avatar; every window shows it at once. Members' own pictures win. */
  setAvatarDefault(kind: string, avatar: string | null): AvatarDefaults {
    if (!isAvatarDefaultKey(kind)) throw new CoreError(400, L('只有 Claude Code、Codex、Antigravity、dsh、OpenCode、Cursor、Grok、Kimi、GitHub Copilot 和模型供应商可以设置默认头像', 'Only Claude Code, Codex, Antigravity, dsh, OpenCode, Cursor, Grok, Kimi, GitHub Copilot and model providers can have a default avatar'));
    if (avatar !== null && !isAgentAvatar(avatar)) throw new CoreError(400, L('头像格式不正确', 'Invalid avatar image'));
    this.store.setAvatarDefault(kind, avatar);
    const defaults = this.store.avatarDefaults();
    this.bus.publish({ type: 'avatar-defaults.updated', defaults });
    return defaults;
  }

  /**
   * Edits display name / model / effort / permission mode / avatar. Handle, runtime and workspace cannot change (native sessions, worktree
   * branches and @mentions depend on them). A running turn is never interrupted: model/effort apply from the next
   * turn, in the same native session.
   */
  async updateAgent(
    agentId: string,
    patch: {
      roomId?: string;
      roomWorkspace?: string | null;
      displayName?: string;
      model?: string | null;
      effort?: string | null;
      billingShown?: RuntimeBilling | null;
      speed?: string | null;
      contextWindow?: number | null;
      autoCompact?: number | null;
      contextTier?: string | null;
      permissionMode?: PermissionMode | null;
      acknowledgePermissionRisk?: string;
      avatar?: string | null;
      collabMode?: CollabMode;
      acknowledgeCollabRisk?: string;
      language?: AgentLanguage | null;
      chrome?: boolean;
      browser?: boolean;
      desktop?: boolean;
      /** Only the settings changed; the others stay as they are. */
      chat?: Partial<ChatMemberSettings>;
    },
  ): Promise<UpdateAgentResponse> {
    // One change of a member at a time, each from what the one before saved: a change waiting on the model catalog
    // does not write back the fields another change made meanwhile (#18025).
    const before = this.agentUpdates.get(agentId) ?? Promise.resolve();
    const run = before.then(
      () => this.updateAgentNow(agentId, patch),
      () => this.updateAgentNow(agentId, patch),
    );
    this.agentUpdates.set(agentId, run);
    try {
      return await run;
    } finally {
      if (this.agentUpdates.get(agentId) === run) this.agentUpdates.delete(agentId);
    }
  }

  /** Changes of a member still being made, by agent id (see updateAgent). */
  private readonly agentUpdates = new Map<string, Promise<UpdateAgentResponse>>();

  private async updateAgentNow(agentId: string, patch: Parameters<Core['updateAgent']>[1]): Promise<UpdateAgentResponse> {
    const cur = this.store.getAgent(agentId);
    if (!cur || cur.deletedAt) throw new CoreError(404, L('成员不存在', 'Member not found'));
    const collabChanged = patch.collabMode !== undefined && patch.collabMode !== cur.collabMode;
    if (patch.collabMode !== undefined) {
      if (cur.runtimeKind !== 'antigravity') {
        throw new CoreError(400, L('只有 Antigravity 成员有协作模式', 'Only Antigravity members have a collaboration mode'));
      }
      // Full mode only through the warning the user confirmed in the app, for the current version of that warning.
      // A chat message cannot reach this (agents have no tool for it); every switch from restricted asks again.
      if (collabChanged && patch.collabMode === 'full' && patch.acknowledgeCollabRisk !== COLLAB_WARNING_VERSION) {
        throw new CoreError(409, L('启用完整协作模式前需要在风险提示中确认', 'Confirm the risk warning before enabling full collaboration mode'));
      }
    }
    const displayName = patch.displayName === undefined ? undefined : checkDisplayName(patch.displayName);
    const model = patch.model === undefined ? cur.model : normalizeOption(patch.model);
    const effort = patch.effort === undefined ? cur.effort : normalizeOption(patch.effort);
    const speedIn = patch.speed === undefined ? cur.speed : normalizeOption(patch.speed);
    const speed = cur.runtimeKind === 'chat' && speedIn === STANDARD_SPEED ? null : speedIn;
    const { contextWindow, autoCompact, contextTier } = checkContextSettings(
      cur.runtimeKind,
      this.registry.get(cur.runtimeKind)?.describe().label ?? cur.runtimeKind,
      patch.contextWindow === undefined ? cur.contextWindow : patch.contextWindow,
      patch.autoCompact === undefined ? cur.autoCompact : patch.autoCompact,
      patch.contextTier === undefined ? cur.contextTier : patch.contextTier,
      model,
    );
    const permissionMode = patch.permissionMode === undefined ? cur.permissionMode : checkPermissionMode(cur.runtimeKind, patch.permissionMode);
    if (permissionMode !== cur.permissionMode) checkPermissionRisk(permissionMode, patch.acknowledgePermissionRisk);
    // Like the model: applies from the next turn (Claude Code: the idle process restarts on the same session).
    const contextChanged = contextWindow !== cur.contextWindow || autoCompact !== cur.autoCompact || contextTier !== cur.contextTier;
    const modelChanged = model !== cur.model || effort !== cur.effort || speed !== cur.speed || contextChanged;
    const room = patch.roomId ? this.store.getRoom(patch.roomId) : undefined;
    if (patch.roomId && (!room || !this.store.isMember(patch.roomId, agentId))) throw new CoreError(404, 'member not found');
    const editFolder = patch.roomWorkspace !== undefined;
    if (editFolder && !room) throw new CoreError(400, 'roomId is required for a room workspace');
    const chosen = patch.roomWorkspace && unquotePath(patch.roomWorkspace);
    const checkFolderConfig = editFolder && !!(model || effort || speed || permissionMode);
    const needsCatalog = modelChanged || permissionMode !== cur.permissionMode || checkFolderConfig;
    const validationFolder = (r: Room, create: boolean) => {
      const dir = editFolder ? chosen || cur.workspace || r.projectDir || r.managedWorkspace : memberWorkingFolder(r, cur);
      if (dir) return this.checkWorkspace(dir);
      return create && (model || effort || (speed && speed !== STANDARD_SPEED)) ? this.ensureManagedWorkspace(r) : null;
    };
    const scoped = room && needsCatalog && usesRoomWorkspace(cur.runtimeKind);
    const configDir = scoped ? validationFolder(room, true) : cur.workspace;
    if (permissionMode !== cur.permissionMode || checkFolderConfig) await this.checkModeAvailable(cur.runtimeKind, permissionMode, configDir);
    if (patch.chrome !== undefined && cur.runtimeKind !== 'claude') throw new CoreError(400, L('只有 Claude Code 成员可以启用 Claude in Chrome', 'Only Claude Code members can use Claude in Chrome'));
    // A launch flag, like the model: the idle process is restarted on the same session before the next turn.
    const chromeChanged = patch.chrome !== undefined && patch.chrome !== cur.chrome;
    if (patch.browser !== undefined && (cur.runtimeKind === 'chat' || !this.registry.get(cur.runtimeKind)?.describe().capabilities.teamMcp)) {
      throw browserRefused(this.registry.get(cur.runtimeKind)?.describe().label ?? cur.runtimeKind);
    }
    // The idle session reopens on the same native session with or without the browser before the next turn.
    const browserChanged = patch.browser !== undefined && patch.browser !== cur.browser;
    if (patch.desktop !== undefined && !desktopRuntime(cur.runtimeKind, !!this.registry.get(cur.runtimeKind)?.describe().capabilities.teamMcp)) {
      throw desktopRefused(this.registry.get(cur.runtimeKind)?.describe().label ?? cur.runtimeKind);
    }
    // Likewise with or without desktop control.
    const desktopChanged = patch.desktop !== undefined && patch.desktop !== cur.desktop;
    const configChanged = modelChanged || permissionMode !== cur.permissionMode || chromeChanged;
    if (patch.chat !== undefined && cur.runtimeKind !== 'chat') throw new CoreError(400, L('只有 API 成员有这些设置', 'Only API members have these settings'));
    if (modelChanged || checkFolderConfig) {
      if (cur.runtimeKind === 'chat') {
        this.validateChatConfig(cur.providerId, model, effort, speed, { contextWindow, autoCompact });
      } else await this.validateModelConfig(cur.runtimeKind, model, effort, configDir, speed);
    }
    // Read again for every turn: applies from the member's next request.
    // The settings sent, over the member's (a page sends only those it changed; an older one sends them all).
    if (scoped) {
      const current = this.store.getRoom(room.id);
      if (!current || !this.store.isMember(room.id, agentId)) throw new CoreError(404, 'member not found');
      const now = validationFolder(current, false);
      if (now !== configDir && !(now && configDir && sameFolder(now, configDir))) throw new CoreError(409, N('err.folderChangedDuringSave'));
    }
    const chat = patch.chat === undefined ? undefined : { ...DEFAULT_CHAT_MEMBER, ...(cur.chat ?? {}), ...patch.chat };
    const chatChanged = chat !== undefined && JSON.stringify(chat) !== JSON.stringify(cur.chat);
    const nameChanged = displayName !== undefined && displayName !== cur.displayName;
    if (patch.avatar && !isAgentAvatar(patch.avatar)) throw new CoreError(400, L('头像格式不正确', 'Invalid avatar image'));
    const avatarChanged = patch.avatar !== undefined && (patch.avatar || null) !== cur.avatar;
    // Like the room's language, it takes effect from the member's next turn without a new session.
    const languageChanged = patch.language !== undefined && (patch.language ?? null) !== cur.language;
    if (!configChanged && !nameChanged && !avatarChanged && !collabChanged && !languageChanged && !chatChanged && !browserChanged && !desktopChanged && !editFolder) return { agent: this.withStatus(cur), applies: 'unchanged' };
    const changes = {
      displayName,
      model,
      effort,
      speed,
      contextWindow,
      autoCompact,
      contextTier,
      permissionMode,
      ...(avatarChanged ? { avatar: patch.avatar || null } : {}),
      ...(languageChanged ? { language: patch.language ?? null } : {}),
      ...(chromeChanged ? { chrome: patch.chrome } : {}),
      ...(browserChanged ? { browser: patch.browser } : {}),
      ...(desktopChanged ? { desktop: patch.desktop } : {}),
      ...(chatChanged ? { chat } : {}),
    };
    let agent = this.store.transaction(() => {
      const updated = this.store.updateAgent(agentId, changes);
      if (room && patch.roomWorkspace !== undefined) this.applyMemberWorkspace(room.id, agentId, patch.roomWorkspace);
      return updated;
    });
    if (browserChanged && !patch.browser) this.release(agentId, null, 'browser');
    if (desktopChanged && !patch.desktop) this.onDesktopOff?.(agentId);
    if (model !== cur.model && (await this.noteChosenBilling(agentId, configDir, patch.billingShown ?? null))) agent = this.store.getAgent(agentId) ?? agent;
    if (collabChanged) agent = this.setCollabMode(agent, patch.collabMode!);
    let applies: UpdateAgentResponse['applies'] = 'now'; // a display name, avatar or language applies at once (language: next turn)
    const running = this.lanesOf(agentId).filter((st) => st.current || st.waiting);
    if ((browserChanged || desktopChanged) && running.length) applies = 'after_turn';
    if (configChanged) {
      this.configEpoch.set(agentId, (this.configEpoch.get(agentId) ?? 0) + 1);
      const busy = running.length > 0;
      applies = busy ? 'after_turn' : 'now';
      const prefix = `${agentId}:`;
      const rooms = new Set([...this.sessions.keys()].filter((k) => k.startsWith(prefix)).map((k) => k.slice(prefix.length)));
      for (const st of running) if (st.current) rooms.add(st.roomId);
      if (rooms.size || busy) this.configPending.add(agentId);
      const saved = N('agent.configSaved', {
        handle: agent.handle,
        model: model ?? N('word.followDefault'),
        effort: effort ?? N('word.default'),
        perm:
          agent.runtimeKind === 'claude'
            ? N('perm.withChrome', { perm: permissionLabel('claude', permissionMode), state: N(agent.chrome ? 'word.on' : 'word.off') })
            : permissionLabel(agent.runtimeKind, permissionMode),
        when: N(busy ? 'agent.applyAfterTurn' : 'agent.applyNext'),
      });
      for (const roomId of rooms) this.systemNotice(roomId, saved);
    }
    // Per-token billing only: a subscription's quota has no long-context rate.
    if (contextChanged && agent.runtimeKind === 'codex' && (contextWindow ?? 0) > LONG_CONTEXT_TOKENS && contextWindow !== cur.contextWindow && this.ownBilling(agent) === 'metered_api') {
      const text = N('agent.longContext', { handle: agent.handle, window: `${Math.round(contextWindow! / 1000)}K`, above: `${LONG_CONTEXT_TOKENS / 1000}K` });
      for (const roomId of this.store.roomsOf(agent.id)) this.systemNotice(roomId, text);
    }
    const withStatus = this.withStatus(agent);
    this.bus.publish({ type: 'agent.updated', agent: withStatus });
    return { agent: withStatus, applies };
  }

  /**
   * Switches an Antigravity member between restricted and full collaboration. The native session is kept (nothing is
   * closed or re-created). Going restricted, agent-to-agent deliveries to or from this member that have not been
   * dispatched yet are marked skipped (with a notice), never silently dropped.
   */
  private setCollabMode(cur: Agent, mode: CollabMode): Agent {
    const agent = this.store.setCollabMode(cur.id, mode, mode === 'full' ? COLLAB_WARNING_VERSION : null);
    const rooms = this.store.roomsOf(agent.id);
    const text = N(mode === 'full' ? 'agent.collabFull' : 'agent.collabRestricted', { handle: agent.handle });
    for (const roomId of rooms) this.systemNotice(roomId, text);
    if (mode === 'restricted') {
      const pending: DeliveryInfo[] = [];
      for (const st of this.lanes.values()) {
        st.queue = st.queue.filter((d) => {
          if (!this.restrictedDelivery(d)) return true;
          pending.push(d);
          return false;
        });
      }
      for (const [key, list] of this.parked) {
        const keep = list.filter((d) => !this.restrictedDelivery(d));
        pending.push(...list.filter((d) => this.restrictedDelivery(d)));
        if (keep.length) this.parked.set(key, keep);
        else this.parked.delete(key);
      }
      for (const d of this.store.listDeliveries('held')) if (this.restrictedDelivery(d)) pending.push(d);
      // Deliveries already taken from the queue but not sent yet are checked again by runBatch before sending.
      this.skipRestricted(pending);
    }
    return agent;
  }

  /** An Antigravity member that only the user may wake (the default until full mode is confirmed). */
  private isRestricted(agent: Agent | undefined): boolean {
    return agent?.runtimeKind === 'antigravity' && agent.collabMode !== 'full';
  }

  /**
   * True for an agent-to-agent delivery that restricted mode forbids: its target is a restricted Antigravity member, or
   * it was sent by one. User deliveries are never affected.
   */
  private restrictedDelivery(d: { origin: string; agentId: string; messageId: string }): boolean {
    if (d.origin !== 'agent') return false;
    if (this.isRestricted(this.store.getAgent(d.agentId))) return true;
    const m = this.store.getMessage(d.messageId);
    return m?.senderKind === 'agent' && this.isRestricted(this.store.getAgent(m.senderId));
  }

  /** Marks still-undispatched deliveries skipped for restricted mode, one notice per source message. */
  private skipRestricted(list: DeliveryInfo[]) {
    const byMessage = new Map<string, DeliveryInfo[]>();
    for (const d of list) {
      const cur = this.store.getDelivery(d.id);
      if (!cur || (cur.state !== 'queued' && cur.state !== 'held')) continue;
      this.publishDelivery(this.store.updateDelivery(d.id, { state: 'skipped', error: RESTRICTED_ERROR }));
      byMessage.set(d.messageId, [...(byMessage.get(d.messageId) ?? []), cur]);
    }
    for (const [messageId, ds] of byMessage) {
      const m = this.store.getMessage(messageId);
      if (!m) continue;
      this.systemNotice(m.roomId, N('delivery.restricted', { seq: m.seq, who: ds.map((d) => '@' + this.handleOf(d.agentId)) }), messageId);
    }
  }

  /** The chats' terminals (docs/TERMINAL_DESIGN.md), set by the app. */
  terminals: Terminals | null = null;

  /** Resolve against the native session in this chat, not the member's last displayed permissions in any chat. */
  private terminalMayRun(agent: Agent, key: string): boolean {
    const live = this.lanes.get(key)?.live;
    const sink = this.turnSinks.get(key);
    const requested = sink ? sink.permissionMode : agent.permissionMode;
    if (live?.readOnly || live?.blind || this.isRestricted(agent) || !terminalModeRuns(agent.runtimeKind, requested)) return false;
    // Before a turn, an explicit choice describes the tools for the next turn. During a turn, the native report
    // may narrow that choice. On Follow it is also the only source for the underlying sandbox restriction.
    if (!sink && requested !== null) return true;
    const native = this.sessions.get(key)?.permission;
    return !native?.nativeReadOnly && (native?.mode == null || terminalModeRuns(agent.runtimeKind, native.mode));
  }

  /**
   * What a terminal tool call of a member needs (TERMINAL_DESIGN §4), or why it may not: the member, the folders a tab
   * may start in (the chat's project folder, the member's own), its language, whether its commands ask the user (all
   * but full access), whether it may run commands at all (not a restricted member, nor an API member that does not
   * write), and the running turn's signal (`noTurn` outside a turn).
   */
  terminalTarget(id: TeamIdentity):
    | { agent: Agent; roots: string[]; lang: AgentLanguage; asks: boolean; runs: boolean; signal: AbortSignal }
    | { refused: 'gone' | 'noTurn' } {
    const agent = this.store.getAgent(id.agentId);
    const room = this.store.getRoom(id.roomId);
    if (!agent || agent.deletedAt || !room || !this.store.isMember(id.roomId, id.agentId)) return { refused: 'gone' };
    const key = `${id.agentId}:${id.roomId}`;
    const sink = this.turnSinks.get(key);
    if (!sink || sink.signal.aborted) return { refused: 'noTurn' };
    const roots = [room.projectDir, ...room.extraDirs, memberWorkingFolder(room, agent)].filter((d): d is string => !!d);
    const runs = this.terminalMayRun(agent, key);
    return { agent, roots, lang: this.languageOf(id.agentId, id.roomId), asks: browserApprovalMode(sink.permissionMode) !== 'full', runs, signal: sink.signal };
  }

  /** Whether a member may run commands in the chat's terminal (tool list; terminalTarget checks again per call). */
  terminalRuns(id: TeamIdentity): boolean {
    const agent = this.store.getAgent(id.agentId);
    return !!agent && !agent.deletedAt && this.terminalMayRun(agent, `${id.agentId}:${id.roomId}`);
  }

  /** Team MCP is read-only for a restricted Antigravity member (send_message and task changes are refused). */
  teamReadOnly(id: TeamIdentity): boolean {
    return this.isRestricted(this.store.getAgent(id.agentId));
  }

  private assertTeamWritable(id: TeamIdentity) {
    if (this.teamReadOnly(id)) throw new CoreError(403, N('team.readOnly'));
  }

  /** An agent may not hand work to a restricted Antigravity member (only the user directs it). */
  private teamAssignee(id: TeamIdentity, handle: string | null | undefined): string | null {
    const assigneeId = this.resolveAssignee(id.roomId, handle);
    if (assigneeId && assigneeId !== id.agentId && this.isRestricted(this.store.getAgent(assigneeId))) {
      throw new CoreError(403, N('team.assignRestricted', { handle: this.handleOf(assigneeId) }));
    }
    return assigneeId;
  }

  /** Member detail: exact native session ids per room and the runtime-reported settings of live sessions. */
  agentDetail(agentId: string): AgentDetailResponse {
    const agent = this.store.getAgent(agentId);
    if (!agent) throw new CoreError(404, L('成员不存在', 'Member not found'));
    const sessions = this.store.listBindings(agentId).map((b) => {
      const live = this.sessions.get(`${agentId}:${b.roomId}`);
      return {
        roomId: b.roomId,
        roomName: this.store.getRoom(b.roomId)?.name ?? null,
        nativeSessionId: b.nativeSessionId,
        status: b.status,
        live: !!live && live.nativeSessionId === b.nativeSessionId,
        info: redactStrings(live?.info ?? null),
      };
    });
    return { agent: this.withStatus(agent), sessions };
  }

  async addMember(roomId: string, agentId: string, defaultReply = false, inRoomFolder = false, worktree = false): Promise<void> {
    const room = this.store.getRoom(roomId);
    if (!room) throw new CoreError(404, 'room not found');
    const agent = this.store.getAgent(agentId);
    if (!agent) throw new CoreError(404, 'agent not found');
    if (agent.deletedAt) throw new CoreError(409, L('@{handle} 已删除，不能再加入群聊', '@{handle} was deleted and cannot join chats any more', { handle: agent.handle }));
    if (this.store.isMember(roomId, agentId)) return;
    // inRoomFolder (an existing member added from the members page): one from another project works in this chat's
    // folder; its own folder inside this project, or its worktree of it, stays its own.
    const ws = agent.workspace;
    const dir = room.projectDir;
    const project = ws ? projectDirOf(ws) : null;
    const elsewhere = inRoomFolder && !!project && !!dir && pathKey(project) !== pathKey(dir) && relativeInside(dir, project) === null;
    let folder = elsewhere && existsSync(dir!) && statSync(dir!).isDirectory() && !this.overlapsDataDir(dir!) ? dir : null;
    // worktree: in this chat the member works in its own worktree of the folder it would use here (made, or reused).
    if (worktree) {
      const base = folder ?? ws ?? (usesRoomWorkspace(agent.runtimeKind) ? dir : null);
      if (!base) throw new CoreError(400, L('创建 Worktree 需要一个 Git 仓库作为工作目录', 'Creating a worktree needs a Git repository as the working folder'));
      if (!isWorktreePath(base)) {
        const made = createWorktree(base, agent.handle);
        folder = ws && pathKey(made) === pathKey(ws) ? null : made;
      }
    }
    let prepared: string | null = null;
    if (needsFolderValidation(agent)) {
      const base = folder ?? ws ?? dir ?? room.managedWorkspace;
      if (!base && needsFolderModelProbe(agent)) prepared = this.prepareManagedWorkspace(room);
      const cwd = base ?? prepared;
      const originalPath = cwd && pathKey(cwd);
      await this.validateMemberFolder(agent, cwd);
      const latestRoom = this.store.getRoom(roomId), latestAgent = this.store.getAgent(agentId);
      if (!latestRoom || !latestAgent || latestAgent.deletedAt) throw new CoreError(404, 'room or agent no longer available');
      if (this.store.isMember(roomId, agentId)) return;
      if (latestRoom.projectDir !== dir || folderConfigSnapshot([latestAgent]) !== folderConfigSnapshot([agent]) ||
          (cwd && pathKey(this.checkWorkspace(cwd)) !== originalPath)) throw new CoreError(409, N('err.folderSettingsChanged'));
    }
    const added = this.store.transaction(() => {
      if (prepared) this.store.recordManagedWorkspace(roomId, prepared);
      return this.store.addMember(roomId, agentId, defaultReply, folder);
    });
    if (added) {
      this.bus.publish({ type: 'member.added', roomId, agentId });
      if (defaultReply || folder || prepared) this.bus.publish({ type: 'room.updated', room: this.store.getRoom(roomId)! });
    }
  }

  private async validateMemberFolder(agent: Agent, cwd: string | null): Promise<void> {
    try {
      await this.validateModelConfig(agent.runtimeKind, agent.model, agent.effort, cwd, agent.speed ?? null);
      await this.checkModeAvailable(agent.runtimeKind, agent.permissionMode ?? null, cwd);
    } catch (err) {
      if (!(err instanceof CoreError)) throw err;
      throw new CoreError(err.status, L('@{handle} 在目录 {cwd} 的设置不可用：{reason}', 'Settings for @{handle} are unavailable in {cwd}: {reason}',
        { handle: agent.handle, cwd: cwd ?? L('群工作目录', 'chat workspace'), reason: errorNotice(err) }));
    }
  }

  /** Makes a member a default responder of the room, or stops it being one (Room.defaultResponders). */
  setDefaultReply(roomId: string, agentId: string, on: boolean): Room {
    if (!this.store.getRoom(roomId)) throw new CoreError(404, 'room not found');
    if (!this.store.isMember(roomId, agentId)) throw new CoreError(404, 'member not found');
    this.store.setDefaultReply(roomId, agentId, on);
    const room = this.store.getRoom(roomId)!;
    this.bus.publish({ type: 'room.updated', room });
    return room;
  }

  /**
   * Removes an agent from a room. Refused while it runs (or waits for its workspace, or its native turn has not
   * confirmed ending) in that room. Its undispatched deliveries there are cancelled and the room's native session
   * handle and Team MCP token are released; the agent, its native session history and its binding stay, so adding it
   * back resumes the same native session.
   */
  async removeMember(roomId: string, agentId: string): Promise<void> {
    if (!this.store.getRoom(roomId)) throw new CoreError(404, 'room not found');
    const agent = this.store.getAgent(agentId);
    if (!agent || !this.store.isMember(roomId, agentId)) throw new CoreError(404, 'member not found');
    if (this.lanes.get(`${agentId}:${roomId}`)?.active) {
      throw new CoreError(409, L('@{handle} 正在这个群聊中运行或等待工作目录，请先中断，等其停止后再移出。', '@{handle} is running or waiting for a working folder in this chat; interrupt it first and remove it once it has stopped.', { handle: agent.handle }));
    }
    const session = this.detach(agentId, roomId, L('成员已移出群聊', 'The member was removed from the chat'));
    const wasDefault = this.store.defaultResponders(roomId).includes(agentId);
    this.store.removeMember(roomId, agentId);
    this.lastReply.delete(`${agentId}:${roomId}`);
    this.dropSchedules(roomId, agentId);
    this.bus.publish({ type: 'member.removed', roomId, agentId });
    if (wasDefault) this.bus.publish({ type: 'room.updated', room: this.store.getRoom(roomId)! });
    this.systemNotice(roomId, N('agent.removed', { handle: agent.handle }));
    this.notifyIdle();
    await session?.close().catch(() => {});
    this.forgetBrowser(agentId, roomId);
  }

  /**
   * Sets the folder a member works in in this chat (null or its own folder: its own). Refused while it runs here. The
   * native session of this chat starts anew in the new folder on its next turn (a session keeps the folder it started
   * in); what is queued for it waits for that turn.
   */
  async setMemberWorkspace(roomId: string, agentId: string, raw: string | null): Promise<Room> {
    await this.updateAgent(agentId, { roomId, roomWorkspace: raw });
    await this.sessionClosing.get(`${agentId}:${roomId}`);
    return this.store.getRoom(roomId)!;
  }

  private applyMemberWorkspace(roomId: string, agentId: string, raw: string | null): Room {
    const room = this.store.getRoom(roomId);
    if (!room) throw new CoreError(404, 'room not found');
    const agent = this.store.getAgent(agentId);
    if (!agent || !this.store.isMember(roomId, agentId)) throw new CoreError(404, 'member not found');
    if (!agent.workspace && !usesRoomWorkspace(agent.runtimeKind)) throw new CoreError(400, L('@{handle} 没有工作目录', '@{handle} has no working folder', { handle: agent.handle }));
    const input = raw === null ? '' : unquotePath(raw);
    const ws = input ? this.checkWorkspace(input) : null;
    const next = ws && agent.workspace && pathKey(ws) === pathKey(agent.workspace) ? null : ws;
    const cur = this.store.memberWorkspace(roomId, agentId);
    if ((next === null ? null : pathKey(next)) === (cur === null ? null : pathKey(cur))) return this.store.getRoom(roomId)!;
    this.assertFolderIdle(roomId, agent);
    const before = memberWorkingFolder(room, agent);
    const updated = this.store.transaction(() => {
      this.store.setMemberWorkspace(roomId, agentId, next);
      const after = this.store.getRoom(roomId)!;
      const folder = memberWorkingFolder(after, agent);
      if (!(before && folder && sameFolder(before, folder))) this.resetFolderSession(agentId, roomId);
      return after;
    });
    this.bus.publish({ type: 'room.updated', room: updated });
    const folder = memberWorkingFolder(updated, agent);
    if (folder) this.systemNotice(roomId, N('member.folder', { handle: agent.handle, path: folder }));
    return updated;
  }

  private assertFolderIdle(roomId: string, agent: Agent): void {
    if (this.lanes.get(`${agent.id}:${roomId}`)?.active) {
      throw new CoreError(
        409,
        L('@{handle} 正在这个群聊中运行或等待工作目录，请等其停止后再改工作目录。', '@{handle} is running or waiting for a working folder in this chat; change its folder once it has stopped.', { handle: agent.handle }),
      );
    }
  }

  private resetFolderSession(agentId: string, roomId: string): void {
    const old = this.resetSession(agentId, roomId);
    if (!old) return;
    const key = `${agentId}:${roomId}`;
    const closing = old.close().catch(() => {}).finally(() => {
      if (this.sessionClosing.get(key) === closing) this.sessionClosing.delete(key);
    });
    this.sessionClosing.set(key, closing);
  }

  /**
   * The member's next turn here starts a new native session (the old one is left to the runtime, which keeps it in its
   * session list). Returns the open session, for the caller to close once it is done with it.
   */
  private resetSession(agentId: string, roomId: string): AgentSession | undefined {
    const key = `${agentId}:${roomId}`;
    const session = this.sessions.get(key);
    this.sessions.delete(key);
    this.dropContext(agentId, roomId);
    const binding = this.store.getBinding(agentId, roomId);
    if (binding && binding.status !== 'closed') {
      this.store.setBindingStatus(agentId, roomId, 'closed');
      this.sessionReset.add(key);
    }
    // A session that could not be resumed no longer matters: its waiting messages go to the new one.
    const choice = this.sessionChoices.get(key);
    if (choice) {
      const m = this.store.getMessage(choice);
      if (m?.meta?.type === 'notice' && m.meta.sessionChoice?.state === 'pending') {
        const updated = this.store.updateMessage(m.id, { meta: { ...m.meta, sessionChoice: { ...m.meta.sessionChoice, state: 'new' } } });
        this.bus.publish({ type: 'message.updated', message: updated });
      }
      this.sessionChoices.delete(key);
    }
    const retry = this.busyRetries.get(key);
    if (retry) clearTimeout(retry);
    this.busyRetries.delete(key);
    const waiting = (this.parked.get(key) ?? []).map((d) => this.store.getDelivery(d.id)).filter((d): d is DeliveryInfo => d?.state === 'queued');
    this.parked.delete(key);
    for (const d of waiting) this.enqueue(d);
    return session;
  }

  /**
   * Turns the member's own Git worktree on or off in this chat. On: a worktree of the folder it works in here
   * (`<repo>.ht-worktrees/<handle>` on branch `ht/<handle>`, made or reused) becomes its folder in this chat. Off: back to
   * the repository (or to its own folder when that lies in it). Branch and worktree stay on disk either way. The
   * folder change itself is setMemberWorkspace's (refused while it runs here; the session starts anew).
   */
  async setMemberWorktree(roomId: string, agentId: string, on: boolean): Promise<Room> {
    if (!this.store.getRoom(roomId)) throw new CoreError(404, 'room not found');
    const agent = this.store.getAgent(agentId);
    if (!agent || !this.store.isMember(roomId, agentId)) throw new CoreError(404, 'member not found');
    const room = this.store.getRoom(roomId)!;
    const cur = memberWorkingFolder(room, agent);
    if (!cur) throw new CoreError(400, L('@{handle} 没有工作目录', '@{handle} has no working folder', { handle: agent.handle }));
    // On while its worktree folder was deleted by hand: made again.
    const lost = on && isWorktreePath(cur) && !existsSync(cur);
    if (isWorktreePath(cur) === on && !lost) return this.store.getRoom(roomId)!;
    if (this.lanes.get(`${agentId}:${roomId}`)?.active) {
      throw new CoreError(
        409,
        L('@{handle} 正在这个群聊中运行或等待工作目录，请等其停止后再改工作目录。', '@{handle} is running or waiting for a working folder in this chat; change its folder once it has stopped.', { handle: agent.handle }),
      );
    }
    let target: string | null;
    if (on) target = createWorktree(lost ? (agent.workspace && !isWorktreePath(agent.workspace) ? agent.workspace : projectDirOf(cur)) : cur, agent.handle);
    else {
      const repo = projectDirOf(cur);
      const own = agent.workspace;
      const base = own ?? room.projectDir ?? room.managedWorkspace;
      const followsBase = base && !isWorktreePath(base) && (pathKey(base) === pathKey(repo) || relativeInside(repo, base) !== null);
      target = followsBase ? own : repo;
    }
    return this.setMemberWorkspace(roomId, agentId, target);
  }

  /** Puts the room's members in the order given (the members panel's drag); the list must hold each member once. */
  reorderMembers(roomId: string, agentIds: string[]): void {
    if (!this.store.getRoom(roomId)) throw new CoreError(404, 'room not found');
    const cur = this.store.listMembers(roomId).map((a) => a.id);
    const given = new Set(agentIds);
    if (given.size !== agentIds.length || agentIds.length !== cur.length || cur.some((id) => !given.has(id))) {
      throw new CoreError(409, L('成员列表已变化，请刷新后再调整顺序', 'The member list has changed; refresh and try again'));
    }
    this.store.reorderMembers(roomId, agentIds);
    this.bus.publish({ type: 'members.reordered', roomId, agentIds });
  }

  /**
   * Deletes an agent: it leaves every room and its handle can be reused. Refused while it is running anywhere. Its old
   * messages keep their author. Files are never touched: the workspace (and a member worktree) stays on disk, and the
   * native session history stays with Codex / Claude Code.
   */
  async deleteAgent(agentId: string): Promise<void> {
    const agent = this.store.getAgent(agentId);
    if (!agent || agent.deletedAt) throw new CoreError(404, 'agent not found');
    if (this.lanesOf(agentId).some((st) => st.active || st.current || st.draining || st.unsettled)) {
      throw new CoreError(409, L('@{handle} 正在运行或等待工作目录，请先中断，等其停止后再删除。', '@{handle} is running or waiting for a working folder; interrupt it first and delete it once it has stopped.', { handle: agent.handle }));
    }
    const rooms = this.store.roomsOf(agentId);
    const defaultIn = new Set(rooms.filter((roomId) => this.store.defaultResponders(roomId).includes(agentId)));
    const sessions = rooms.map((roomId) => this.detach(agentId, roomId, L('成员已删除', 'The member was deleted')));
    this.store.deleteAgent(agentId);
    for (const st of this.lanesOf(agentId)) this.lanes.delete(`${agentId}:${st.roomId}`);
    for (const key of [...this.lastReply.keys()]) if (key.startsWith(`${agentId}:`)) this.lastReply.delete(key);
    this.effective.delete(agentId);
    this.permission.delete(agentId);
    this.configPending.delete(agentId);
    for (const roomId of rooms) {
      this.dropSchedules(roomId, agentId);
      this.bus.publish({ type: 'member.removed', roomId, agentId });
      if (defaultIn.has(roomId)) this.bus.publish({ type: 'room.updated', room: this.store.getRoom(roomId)! });
      this.systemNotice(roomId, N('agent.deleted', { name: agent.displayName, handle: agent.handle }));
    }
    this.publishAgent(agentId);
    this.notifyIdle();
    await Promise.all(sessions.map((s) => s?.close().catch(() => {})));
    this.forgetBrowser(agentId, null);
  }

  /**
   * Deletes the browser profiles (sign-ins, page snapshots, screenshots) of a member in a chat, of a whole chat, or of a
   * member in every chat. Their browsers are closing (`release`): the profiles are deleted once they have closed, as a
   * closing browser still writes its session files (seen on macOS: the folder was back the same second). Windows keeps
   * the files locked a little longer, so a locked file is retried for a few seconds; and when a browser was closing, the
   * folders are checked once more a moment later, for one that kept running after its MCP server exited.
   */
  private forgetBrowser(agentId: string | null, roomId: string | null): void {
    const root = this.browserDir;
    if (!root) return;
    let dirs: string[];
    try {
      if (agentId) dirs = [roomId ? join(root, agentId, roomId) : join(root, agentId)];
      else {
        dirs = readdirSync(root, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => join(root, d.name, roomId!));
      }
    } catch {
      return; // no browser was ever used
    }
    const closing = [...this.releasing];
    const remove = (dir: string) =>
      rm(dir, { recursive: true, force: true, maxRetries: 20, retryDelay: 500 }).catch((err) =>
        console.error(`could not delete the browser profile ${dir}: ${errorText(err)}`),
      );
    for (const dir of dirs) {
      if (!existsSync(dir)) continue;
      const done: Promise<void> = (async () => {
        await Promise.all(closing);
        await remove(dir);
        if (!closing.length) return;
        await new Promise((r) => setTimeout(r, BROWSER_RECHECK_MS));
        if (existsSync(dir)) await remove(dir);
      })().finally(() => this.removing.delete(done));
      this.removing.add(done);
    }
  }

  /** Drops an agent's pending work in one room and forgets its live handles there; returns the session to close. */
  private detach(agentId: string, roomId: string, reason: Localized): AgentSession | undefined {
    const st = this.lanes.get(`${agentId}:${roomId}`);
    if (st) st.queue = [];
    if (st && !st.active && !st.draining && !st.kick) this.lanes.delete(`${agentId}:${roomId}`);
    this.parked.delete(`${agentId}:${roomId}`);
    this.sessionChoices.delete(`${agentId}:${roomId}`);
    for (const d of this.store.pendingDeliveries(agentId, roomId)) {
      this.publishDelivery(this.store.updateDelivery(d.id, { state: 'interrupted', error: reason, stamp: 'finished' }));
    }
    for (const [id, a] of this.liveApprovals) if (a.agentId === agentId && a.roomId === roomId) this.liveApprovals.delete(id);
    const key = `${agentId}:${roomId}`;
    const token = this.teamTokenByKey.get(key);
    if (token) this.teamTokens.delete(token);
    this.teamTokenByKey.delete(key);
    const session = this.sessions.get(key);
    this.sessions.delete(key);
    this.dropContext(agentId, roomId);
    this.release(agentId, roomId);
    return session;
  }

  /**
   * Runs `cb` whenever a member's handles in a room go away (agentId/roomId null: all of them); `why` 'browser' = only
   * its browser was turned off. A promise it returns is waited for before that member's browser profile is deleted.
   * Returns an unsubscribe.
   */
  onRelease(cb: (agentId: string | null, roomId: string | null, why?: 'browser') => void | Promise<void>): () => void {
    this.releaseListeners.add(cb);
    return () => this.releaseListeners.delete(cb);
  }

  private release(agentId: string | null, roomId: string | null, why?: 'browser') {
    for (const cb of this.releaseListeners) {
      try {
        const closing = cb(agentId, roomId, why);
        if (!closing) continue;
        const tracked: Promise<void> = Promise.resolve(closing)
          .catch(() => {})
          .finally(() => this.releasing.delete(tracked));
        this.releasing.add(tracked);
      } catch {
        // a listener's failure must not stop the caller
      }
    }
  }

  /**
   * What `@handle /` offers for one member: Harness Team's built-in commands for its runtime first, then the skills its
   * own runtime reports as installed for its workspace.
   */
  async agentCommands(agentId: string, refresh = false, roomId?: string | null): Promise<AgentCommands> {
    let agent = this.store.getAgent(agentId);
    if (!agent || agent.deletedAt) throw new CoreError(404, 'agent not found');
    if (roomId) {
      const room = this.store.getRoom(roomId);
      if (!room || !this.store.isMember(roomId, agentId)) throw new CoreError(404, 'member not found');
      // Listing skills invokes the native runtime in the same workspace as typing a skill directly.
      if (this.registry.get(agent.runtimeKind)?.listSkills) agent = this.workingMember(agent, room);
    }
    const commands = this.registry.get(agent.runtimeKind)?.describe().capabilities.commands ?? [];
    const r = await this.agentSkills(agent, refresh);
    return {
      agentId,
      commands,
      skills: r.value.map((s) => ({ name: s.name, description: s.description, args: s.args ?? null, action: 'skill' as const, source: s.source })),
      skillsError: r.error,
      skillsWarning: r.warning,
      fetchedAt: new Date(r.at).toISOString(),
    };
  }

  private async agentSkills(agent: Agent, refresh: boolean): Promise<{ at: number; value: SkillInfo[]; error: Localized | null; warning: Localized | null }> {
    const adapter = this.registry.get(agent.runtimeKind);
    if (!adapter?.listSkills || !agent.workspace) return { at: Date.now(), value: [], error: null, warning: null };
    let list: SkillList;
    try {
      list = await adapter.listSkills({ cwd: agent.workspace, refresh });
    } catch (e) {
      list = { skills: [], error: errorText(e) };
    }
    const key = this.skillKey(agent);
    if (!list.error) {
      this.skills.set(key, list.skills);
      this.skillFailures.delete(key);
    } else {
      // No verified list any more: an older one must not be run from (see postUserMessage).
      this.skills.delete(key);
      this.skillFailures.set(key, Date.now());
    }
    return { at: Date.now(), value: list.skills, error: list.error, warning: list.warning ?? null };
  }

  /**
   * Called before `postUserMessage`: when the message is `@handle /name` and `name` is not a built-in command, make
   * sure the member's skills are known (they are listed asynchronously), so the message is recognised as a skill.
   */
  async prepareMessage(roomId: string, body: string): Promise<void> {
    const c = parseSlashCommand(body.replace(/\r\n/g, '\n'));
    if (!c) return;
    const member = this.store.listMembers(roomId).find((a) => handleKey(a.handle) === handleKey(c.handle));
    if (!member) return;
    const adapter = this.registry.get(member.runtimeKind);
    if (!adapter?.listSkills || adapter.describe().capabilities.commands?.some((x) => x.name === c.name)) return;
    const agent = this.workingMember(member, this.store.getRoom(roomId)!);
    const failed = this.skillFailures.get(this.skillKey(agent));
    if (failed !== undefined && Date.now() - failed < SKILLS_RETRY_MS) return;
    // Bounded: a slow probe must not hold the message; it keeps running and its list serves the next message.
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.agentSkills(agent, false).catch(() => {}),
      new Promise<void>((resolve) => (timer = setTimeout(resolve, SKILLS_WAIT_MS))),
    ]);
    clearTimeout(timer);
  }

  /** Posts a message from the local user. Idempotent on clientMessageId. */
  postUserMessage(roomId: string, body: string, clientMessageId: string, attachmentIds: string[] = []): Message {
    return this.sendUserMessage(roomId, body, clientMessageId, attachmentIds).message;
  }

  /**
   * Posts a message from the local user. With `steer` (Ctrl+Enter), a member working on a turn in this chat whose
   * runtime can take it gets the message inside that turn; `queued` lists the working members that get it with their
   * next turn instead. A command is always a turn of its own. `quotedFrom`: members whose messages the body quotes.
   */
  sendUserMessage(
    roomId: string,
    body: string,
    clientMessageId: string,
    attachmentIds: string[] = [],
    steer = false,
    scheduleId?: string,
    quotedFrom: string[] = [],
    handoff?: { meta: HandoffMeta; to: Agent; hold: boolean; copyBoundAttachments?: boolean },
    attachmentSources?: Record<string, string[]>,
  ): { message: Message; queued: SteerSkip[] } {
    if (!this.store.getRoom(roomId)) throw new CoreError(404, 'room not found');
    const text = body.replace(/\r\n/g, '\n');
    if (!text.trim() && !attachmentIds.length) throw new CoreError(400, 'message body is empty');
    if (text.length > 20000) throw new CoreError(400, 'message body too long (max 20000)');
    if (!clientMessageId || clientMessageId.length > 100) throw new CoreError(400, 'invalid clientMessageId');
    if (attachmentIds.length > ATTACHMENT_LIMITS.perMessage) throw new CoreError(400, `too many attachments (max ${ATTACHMENT_LIMITS.perMessage})`);
    if (new Set(attachmentIds).size !== attachmentIds.length) throw new CoreError(400, 'duplicate attachment');

    const existing = this.store.findByClientMessageId(roomId, clientMessageId);
    if (existing) return { message: existing, queued: [] };

    const group = handoff ? null : parseAddressedSlashCommand(text);
    if (group && (group.handles.length > 1 || handleKey(group.handles[0]!) === ALL_HANDLE) &&
        (group.name === 'compact' || this.isMemberCommand(roomId, group.name))) {
      return { message: this.postGroupCommand(roomId, text, group, clientMessageId, attachmentIds), queued: [] };
    }

    const command = handoff ? null : this.commandOf(roomId, text);
    if (command) {
      const name = command.spec.name;
      if (command.spec.action === 'settings') {
        throw new CoreError(400, L('/{name} 在 @{handle} 的成员设置中修改', 'Change /{name} in the member settings of @{handle}', { name, handle: command.agent.handle }));
      }
      const skill = command.spec.action === 'skill';
      const withContext = skill && !!this.registry.get(command.agent.runtimeKind)?.describe().capabilities.skillContext;
      if (attachmentIds.length && !withContext) throw new CoreError(400, L('命令 /{name} 不能附带文件', 'The command /{name} cannot carry attachments', { name }));
      if (command.args && !command.spec.args && !skill) throw new CoreError(400, L('命令 /{name} 不带参数', 'The command /{name} takes no arguments', { name }));
    }
    if (!command && !handoff) {
      // `@handle /name` while the member's skills could not be listed: it may be a skill, and it must not go out as chat
      // or run from an older list. Refused until a listing succeeds (prepareMessage retries).
      const c = parseSlashCommand(text);
      const agent = c && this.store.listMembers(roomId).find((a) => handleKey(a.handle) === handleKey(c.handle));
      if (agent && this.skillFailures.has(this.skillKey(this.inRoom(agent, roomId)))) {
        throw new CoreError(409, L('无法读取 @{handle} 的 Skills，/{name} 没有发送，请稍后重试', 'Could not read the skills of @{handle}; /{name} was not sent. Try again shortly', { handle: agent.handle, name: c!.name }));
      }
      // "/name @member" is written as a command (#24069): one its members do not have is not sent as chat instead.
      if (group?.commandFirst) this.refuseUnknownCommand(roomId, group);
      const first = group ? null : commandFirstName(text);
      if (first) throw new CoreError(400, L('/{name} 后面的 @ 不是有效的成员名，没有发送', 'The @ after /{name} is not a valid member name; it was not sent', { name: first }));
    }
    // A handoff goes only to the member picked for it; @mentions in its text do not route it.
    const targets = handoff ? [handoff.to] : command ? [command.agent] : this.targetsOf(roomId, text, null);
    // Only a mention resolving to a room member overrides normal user-message routing.
    if (!handoff && !command && !targets.length) targets.push(...this.implicitTargets(roomId, quotedFrom));
    const safeBody = redactText(text.trim() ? text : '');
    const safeArgs = command ? redactText(command.args) : undefined;
    const contentRedacted = safeBody !== (text.trim() ? text : '') || (command !== null && safeArgs !== command.args);
    let message: Message;
    const copies: string[] = [];
    try {
      const chatSources = !handoff && !command && !scheduleId ? attachmentSources : undefined;
      const files = handoff?.copyBoundAttachments || chatSources ? attachmentIds.map(id => {
        const file = this.store.getAttachment(id);
        if (!file || file.roomId !== roomId) throw new AttachmentBindError(id);
        if (!file.messageId) return id;
        const allowed = handoff ? this.store.isHandoffAttachment(file, handoff.meta.sourceMessageId, handoff.to.id) :
          this.store.isSubmittedChatAttachment(file, chatSources?.[id]);
        if (!allowed) throw new AttachmentBindError(id);
        const copy = this.copySubmittedFile(file);
        copies.push(copy);
        return copy;
      }) : attachmentIds;
      message = this.store.insertMessage({
        roomId,
        kind: 'chat',
        senderKind: 'user',
        senderId: 'user',
        body: safeBody,
        contentRedacted,
        status: 'complete',
        mentions: targets.map((a) => a.handle),
        clientMessageId,
        attachmentIds: files,
        ...(command
          ? {
              meta: {
                type: 'command',
                agentId: command.agent.id,
                name: command.spec.name,
                args: safeArgs!,
                ...(command.spec.action === 'skill' ? { skill: true as const } : {}),
              } satisfies MessageMeta,
            }
          : handoff
            ? { meta: handoff.meta }
            : scheduleId
              ? { meta: { type: 'scheduled', scheduleId } satisfies MessageMeta }
              : {}),
      });
    } catch (err) {
      for (const id of copies) this.deleteAttachment(id);
      if (err instanceof AttachmentBindError) throw new CoreError(409, L('附件不存在、不属于这个群聊或已经发送过', 'The attachment does not exist, belongs to another chat, or was already sent'));
      throw err;
    }
    if (contentRedacted && targets.length) this.pendingUserInputs.set(message.id, { roomId, body: text, commandArgs: command?.args });
    this.bus.publish({ type: 'message.created', message });
    const queued: SteerSkip[] = [];
    this.deliver(message, targets, 'user', 0, false, steer && !command && !handoff ? queued : null, !!handoff?.hold);
    return { message, queued };
  }

  /** Submit the user's reply to the member who asked. No native approval is involved. */
  answerMemberQuestion(id: string, input: string[]): Message {
    const question = this.store.getMessage(id);
    const meta = question?.meta;
    if (!question || question.senderKind !== 'agent' || meta?.type !== 'chat' || !meta.questionnaire)
      throw new CoreError(404, 'question not found');
    const { questions, answers: previous } = meta.questionnaire;
    const answers = input.map(s => s.trim());
    if (answers.length !== questions.length || answers.some(s => !s)) throw new CoreError(400, 'answer each question');
    if (previous) {
      if (previous.every((s, i) => s === redactText(answers[i]!))) return question;
      throw new CoreError(409, L('此问题已作答', 'This question has already been answered'));
    }
    const agent = this.store.listMembers(question.roomId).find(a => a.id === question.senderId);
    if (!agent) throw new CoreError(409, L('提问成员已离群', 'The member who asked has left this chat'));
    const body = answers.length === 1 ? answers[0]! : answers.map((answer, i) => (i + 1) + '. ' + answer).join('\n');
    if (body.length > 20000) throw new CoreError(400, 'message body too long (max 20000)');
    let delivery!: DeliveryInfo;
    let answered!: Message;
    const reply = this.store.insertMessage({
      roomId: question.roomId, kind: 'chat', senderKind: 'user', senderId: 'user',
      body, status: 'complete', mentions: [agent.handle], replyTo: id,
      within: messageId => {
        const created = this.store.createDelivery({ roomId: question.roomId, messageId, agentId: agent.id, origin: 'user', hop: 0, state: 'queued' });
        if (!created) throw new Error('Could not create question reply delivery');
        delivery = created;
        answered = this.store.updateMessage(id, { meta: { ...meta, questionnaire: { questions, answers } } });
      },
    });
    if (reply.contentRedacted) this.pendingUserInputs.set(reply.id, { roomId: reply.roomId, body });
    this.bus.publish({ type: 'message.created', message: reply });
    this.bus.publish({ type: 'message.updated', message: answered });
    this.publishDelivery(delivery);
    const lane = this.lane(agent.id, question.roomId);
    if (!(question.replyTo && lane.turnMessages.includes(question.replyTo) && this.steerOrQueue(delivery, agent, []))) this.enqueue(delivery);
    return answered;
  }

  /** Whether some member of the room offers `/name` (a runtime command or a listed skill). */
  /** Why a "/name @member" that is no command of those members is not sent. */
  private refuseUnknownCommand(roomId: string, command: NonNullable<ReturnType<typeof parseAddressedSlashCommand>>): never {
    const { name } = command;
    const members = this.store.listMembers(roomId);
    const missing = command.handles.find((handle) => handleKey(handle) !== ALL_HANDLE && !members.some((a) => handleKey(a.handle) === handleKey(handle)));
    if (missing !== undefined) {
      throw new CoreError(400, L('群里没有 @{handle}，/{name} 没有发送', 'There is no @{handle} in this chat; /{name} was not sent', { handle: missing, name }));
    }
    if (command.handles.length === 1 && handleKey(command.handles[0]!) !== ALL_HANDLE) {
      const agent = members.find((a) => handleKey(a.handle) === handleKey(command.handles[0]!))!;
      // Its skills are not known yet (still being listed): it may be one of them.
      if (this.registry.get(agent.runtimeKind)?.listSkills && !this.skills.has(this.skillKey(this.inRoom(agent, roomId)))) {
        throw new CoreError(409, L('还没读到 @{handle} 的 Skills，/{name} 没有发送，请稍后重试', 'The skills of @{handle} are not listed yet; /{name} was not sent. Try again shortly', { handle: agent.handle, name }));
      }
      throw new CoreError(400, L('@{handle} 没有 /{name} 命令，没有发送', '@{handle} has no /{name} command; it was not sent', { handle: agent.handle, name }));
    }
    throw new CoreError(400, L('被 @ 的成员都没有 /{name} 命令，没有发送', 'None of the mentioned members has a /{name} command; it was not sent', { name }));
  }

  private isMemberCommand(roomId: string, name: string): boolean {
    return this.store.listMembers(roomId).some((a) => {
      if (this.registry.get(a.runtimeKind)?.describe().capabilities.commands?.some((x) => x.name === name)) return true;
      const hit = this.skills.get(this.skillKey(this.inRoom(a, roomId)));
      return !!hit && hit.some((x) => x.name.toLowerCase() === name);
    });
  }

  /** One message with a separate command delivery for each selected member. */
  private postGroupCommand(roomId: string, text: string, command: NonNullable<ReturnType<typeof parseAddressedSlashCommand>>, clientMessageId: string, attachmentIds: string[]): Message {
    const { name, args } = command;
    if (attachmentIds.length) throw new CoreError(400, L('命令 /{name} 不能附带文件', 'The command /{name} cannot carry attachments', { name }));
    const members = this.store.listMembers(roomId);
    const runtime = (a: Agent) => this.registry.get(a.runtimeKind)?.describe();
    const handles = new Set(command.handles.map(handleKey));
    const all = handles.delete(ALL_HANDLE);
    const known = new Set(members.map((a) => handleKey(a.handle)));
    if ([...handles].some((handle) => !known.has(handle))) {
      throw new CoreError(400, L('有些被 @ 的成员不在这个群聊中，命令没有发送', 'Some mentioned members are not in this chat. The command was not sent'));
    }
    let targets = all ? members : members.filter((a) => handles.has(handleKey(a.handle)));
    let skipped: Agent[] = [];
    if (all && command.handles.length === 1 && name === 'compact') {
      // Preserve the existing typed @all /compact shortcut. The menu shows only commands shared by all.
      if (args) throw new CoreError(400, L('@all /compact 不带参数；要说明保留什么，请单独 @ 成员', '@all /compact takes no arguments; to say what to keep, send it to one member at a time'));
      const supports = (a: Agent) => !!runtime(a)?.capabilities.commands?.some((x) => x.name === name && x.action === 'native');
      skipped = targets.filter((a) => !supports(a));
      targets = targets.filter(supports);
      if (!targets.length) throw new CoreError(400, L('群里没有成员支持 /compact', 'No member of this chat supports /compact'));
    } else {
      const spec = commonRuntimeCommands(targets.map((a) => runtime(a)?.capabilities.commands ?? [])).find((c) => c.name === name);
      if (!spec) throw new CoreError(400, L('/{name} 不是这些成员的共同命令', '/{name} is not a shared command for these members', { name }));
      if (args && !spec.args) throw new CoreError(400, L('这些成员一起执行 /{name} 时不能带参数', '/{name} takes no arguments when sent to these members together', { name }));
    }
    const body = redactText(text);
    const safeArgs = redactText(args);
    const contentRedacted = body !== text || safeArgs !== args;
    const message = this.store.insertMessage({
      roomId,
      kind: 'chat',
      senderKind: 'user',
      senderId: 'user',
      body,
      contentRedacted,
      status: 'complete',
      mentions: targets.map((a) => a.handle),
      clientMessageId,
      meta: { type: 'command', agentId: ALL_HANDLE, name, args: safeArgs } satisfies MessageMeta,
    });
    if (contentRedacted) this.pendingUserInputs.set(message.id, { roomId, body: text, commandArgs: args });
    this.bus.publish({ type: 'message.created', message });
    this.deliver(message, targets, 'user', 0);
    if (skipped.length) {
      const runtimes = [...new Set(skipped.map((a) => runtime(a)?.label ?? a.runtimeKind))];
      this.systemNotice(roomId, N('command.allSkipped', { who: skipped.map((a) => '@' + a.handle), runtimes }), message.id);
    }
    return message;
  }

  /**
   * The user takes back a message of theirs that no member has started on. Only copies still waiting in a member's
   * queue (or held) can be taken back; one already being prepared for a turn or handed to a running one (steer) is
   * refused, since the runtime may get it. When nobody had the message, it becomes a "withdrawn" mark and its original
   * text and attachments are returned for editing; otherwise only the waiting copies are cancelled.
   */
  withdrawMessage(messageId: string): WithdrawMessageResponse {
    const m = this.store.getMessage(messageId);
    if (!m) throw new CoreError(404, L('找不到这条消息', 'Message not found'));
    const relay = m.senderKind === 'agent' && (!m.meta || m.meta.type === 'chat');
    if ((!relay && m.senderKind !== 'user') || m.kind !== 'chat' || m.meta?.type === 'withdrawn') {
      throw new CoreError(400, L('只能撤回排队中的聊天消息', 'Only queued chat messages can be withdrawn'));
    }
    const all = this.store.messageDeliveries(m.id);
    const waiting = all.filter((d) => d.state === 'queued' || d.state === 'held');
    if (!waiting.length) throw new CoreError(409, L('这条消息已经发出，不能撤回', 'This message was already sent; it cannot be withdrawn'));
    const parkedKey = (d: DeliveryInfo) => `${d.agentId}:${d.roomId}`;
    const inQueue = (d: DeliveryInfo) =>
      d.state === 'held' || !!this.lanes.get(parkedKey(d))?.queue.some((x) => x.id === d.id) || (this.parked.get(parkedKey(d)) ?? []).some((x) => x.id === d.id);
    const busy = waiting.filter((d) => !inQueue(d));
    if (busy.length) {
      throw new CoreError(409, L('{who} 已经开始接收这条消息，不能撤回', '{who} already started taking this message; it cannot be withdrawn', { who: busy.map((d) => '@' + this.handleOf(d.agentId)) }));
    }
    const ids = new Set(waiting.map((d) => d.id));
    for (const d of waiting) {
      const st = this.lane(d.agentId, d.roomId);
      st.queue = st.queue.filter((x) => !ids.has(x.id));
      const parked = this.parked.get(parkedKey(d));
      if (parked) this.parked.set(parkedKey(d), parked.filter((x) => !ids.has(x.id)));
    }
    // An agent's words remain its own chat history; the user can stop the relay and send a corrected copy.
    if (relay || all.some((d) => d.state !== 'queued' && d.state !== 'held' && d.state !== 'skipped')) {
      for (const d of waiting) {
        this.publishDelivery(this.store.updateDelivery(d.id, { state: 'interrupted', error: L('你取消了排队，未发给运行时', 'You cancelled it while queued; not sent to the runtime'), stamp: 'finished' }));
      }
      return { removed: false, cancelled: waiting.length };
    }
    const raw = this.pendingUserInputs.get(m.id);
    this.pendingUserInputs.delete(m.id);
    const attachments = m.attachments ?? [];
    const updated = this.store.withdrawMessage(m.id);
    this.bus.publish({ type: 'message.updated', message: updated });
    return { removed: true, body: raw?.body ?? m.body, attachments };
  }

  /**
   * The user adds a queued message to the turn its member is running in this chat now (as if it had been sent with
   * Ctrl+Enter): one of their own, or one another member handed on (a relay). Each copy still waiting in a member's
   * queue goes to that member's running turn when its runtime can take it; the members it cannot go to
   * (`unsupported`, `elsewhere`) are listed and it stays queued for them.
   */
  steerQueuedMessage(messageId: string): SteerQueuedResponse {
    const m = this.store.getMessage(messageId);
    if (!m) throw new CoreError(404, L('找不到这条消息', 'Message not found'));
    if ((m.senderKind !== 'user' && m.senderKind !== 'agent') || m.kind !== 'chat' || m.meta?.type === 'withdrawn') {
      throw new CoreError(400, L('只能插话仍在排队的你或成员发出的消息', 'Only queued messages from you or a member can be added to a running turn'));
    }
    if (m.meta?.type === 'command') throw new CoreError(400, L('命令不能插话到当前回合', 'A command cannot be added to a running turn'));
    const waiting = this.store.messageDeliveries(m.id).filter((d) => d.state === 'queued');
    if (!waiting.length) throw new CoreError(409, L('这条消息已经发出，不能插话', 'This message was already sent; it cannot be added to a running turn'));
    const queued: SteerSkip[] = [];
    for (const d of waiting) {
      const agent = this.store.getAgent(d.agentId);
      const st = this.lane(d.agentId, d.roomId);
      const at = st.queue.findIndex((x) => x.id === d.id);
      // Parked (waiting for a decision) or already being prepared for a turn: it goes as it is.
      if (!agent || at < 0 || this.restrictedDelivery(d)) continue;
      const [taken] = st.queue.splice(at, 1);
      if (!this.steerOrQueue(taken!, agent, queued)) st.queue.splice(at, 0, taken!);
    }
    return { queued };
  }

  /**
   * Requests interruption of the agent's current turn. The turn is only reported interrupted once it actually ends.
   * While the agent is still waiting for a shared workspace nothing has been sent to the runtime yet: the wait is
   * cancelled and its queued messages are marked interrupted (not dispatched). With a chat: only the turn there;
   * without: its turns in every chat.
   */
  interruptAgent(agentId: string, roomId: string | null = null): { requested: boolean } {
    if (!this.store.getAgent(agentId)) throw new CoreError(404, 'agent not found');
    let requested = false;
    for (const st of this.lanesOf(agentId)) {
      if (roomId !== null && st.roomId !== roomId) continue;
      if (st.waiting) st.waiting.abort();
      else if (st.current) st.current.abort(st.codexPreparing ? STOPPED_BEFORE_SEND : undefined);
      else continue;
      requested = true;
      this.refreshSteer(st);
    }
    return { requested };
  }

  /** Interrupts every member busy in this room (running, or waiting for its working folder), e.g. before deleting it. */
  interruptRoom(roomId: string): { requested: number } {
    if (!this.store.getRoom(roomId)) throw new CoreError(404, 'room not found');
    let requested = 0;
    for (const st of [...this.lanes.values()]) {
      if (st.roomId === roomId && st.active && this.interruptAgent(st.agentId, roomId).requested) requested++;
    }
    return { requested };
  }

  /**
   * The local user's decision on a native approval request, made in the group chat (HTTP API only; agents have no
   * tool for this and their chat text is never interpreted as a decision). The decision is sent on the exact native
   * request id of the running turn; if that request is no longer pending nothing is sent.
   */
  decideApproval(messageId: string, decision: ApprovalDecision, rawAnswers?: unknown): Message {
    const msg = this.store.getMessage(messageId);
    if (!msg || msg.meta?.type !== 'approval') throw new CoreError(404, L('找不到该审批请求', 'Approval request not found'));
    const meta = msg.meta;
    if (meta.state !== 'pending') throw new CoreError(409, L('该审批请求已处理（{state}）', 'This approval request was already handled ({state})', { state: meta.state === 'cancelled' ? L('已取消，未批准', 'cancelled, not approved') : L('已结束', 'finished') }));
    const live = this.liveApprovals.get(messageId);
    if (!live || live.nativeRequestId !== meta.nativeRequestId) {
      throw new CoreError(409, L('对应的原生请求已不在等待状态（回合已结束或进程已重启），未发送任何决定', 'The native request is no longer waiting (the turn ended or the process restarted); no decision was sent'));
    }
    if (!live.options.includes(decision)) throw new CoreError(400, L('此请求不支持“{decision}”，可选：{options}', 'This request does not support “{decision}”; available: {options}', { decision, options: live.options.join(', ') }));
    const own = this.ownApprovals.get(live.nativeRequestId);
    if (own) {
      this.liveApprovals.delete(messageId);
      own.settle(decision);
      const updated = this.store.updateMessage(messageId, {
        status: 'complete',
        meta: { ...meta, state: 'resolved', decision, decidedBy: 'user', userDecision: decision, decidedAt: new Date().toISOString() },
      });
      this.bus.publish({ type: 'message.updated', message: updated });
      return updated;
    }
    if (!live.session.respondApproval) throw new CoreError(409, L('该运行时不支持在群聊中处理审批', 'This runtime does not support approvals in the chat'));
    // A form is answered only by the user's own answers, checked here against what the runtime asked for.
    let answers: ApprovalAnswers | undefined;
    if (live.form && decision !== 'deny') {
      const checked = checkAnswers(live.form, rawAnswers);
      if (!checked.ok) throw new CoreError(400, checked.error);
      answers = checked.answers;
    }
    const answer = live.session.respondApproval(live.nativeRequestId, decision, answers);
    if (!answer.ok) {
      this.liveApprovals.delete(messageId);
      throw new CoreError(409, L('未发送：{error}', 'Not sent: {error}', { error: answer.error }));
    }
    this.liveApprovals.delete(messageId);
    const updated = this.store.updateMessage(messageId, {
      status: 'complete',
      meta: {
        ...meta,
        state: 'resolved',
        // Shown and stored only: the runtime already got its own option unchanged.
        decision: redactText(answer.nativeDecision),
        decidedBy: 'user',
        userDecision: decision,
        decidedAt: new Date().toISOString(),
        ...(live.form?.fields.length && answers ? { answers: redactStrings(answersSummary(live.form, answers)) } : {}),
      },
    });
    this.bus.publish({ type: 'message.updated', message: updated });
    return updated;
  }

  private askSessionChoice(agent: Agent, roomId: string, nativeSessionId: string, reason: ResumeFailure, detail: string | null) {
    const restorable = reason === 'archived' && !!this.registry.get(agent.runtimeKind)?.restoreSession;
    const options: SessionChoiceOption[] = restorable ? ['restore', 'new'] : reason === 'missing' ? ['new'] : ['retry', 'new'];
    const runtime = this.registry.get(agent.runtimeKind)?.describe().label ?? agent.runtimeKind;
    // The runtime's error text (and an id it returned) are shown and stored: redacted like every other copy.
    const key = restorable ? 'session.choiceArchived' : reason === 'missing' ? 'session.choiceMissing' : reason === 'busy' ? 'session.choiceBusy' : 'session.choiceOther';
    const notice = N(key, {
      handle: agent.handle,
      runtime,
      id: nativeSessionId,
      error: detail ?? N('session.choiceUnknown'),
    });
    const choice: SessionChoice = { agentId: agent.id, nativeSessionId, reason, options, state: 'pending' };
    const m = this.store.insertMessage({
      roomId,
      kind: 'system',
      senderKind: 'system',
      senderId: 'system',
      body: zhText(notice),
      meta: { type: 'notice', notice, sessionChoice: choice },
      status: 'complete',
    });
    this.bus.publish({ type: 'message.created', message: m });
    this.sessionChoices.set(`${agent.id}:${roomId}`, m.id);
    if (reason === 'busy') this.scheduleBusyRetry(`${agent.id}:${roomId}`);
  }

  /** The card still waiting for the user's choice about this native session, if any. */
  private pendingChoice(key: string, nativeSessionId: string): Message | null {
    const id = this.sessionChoices.get(key);
    const m = id ? this.store.getMessage(id) : null;
    const sc = m?.meta?.type === 'notice' ? m.meta.sessionChoice : undefined;
    return m && sc && sc.state === 'pending' && sc.nativeSessionId === nativeSessionId ? m : null;
  }

  /**
   * Another program has the session open (`busy`): while the card waits, the waiting messages are tried again every
   * busyRetryMs (only the runtime's resume, no model call); they go out once that program lets go of it.
   */
  private scheduleBusyRetry(key: string) {
    if (this.busyRetries.has(key)) return;
    const timer = setTimeout(() => {
      this.busyRetries.delete(key);
      this.retryBusySession(key);
    }, this.busyRetryMs);
    timer.unref?.();
    this.busyRetries.set(key, timer);
  }

  private retryBusySession(key: string) {
    const id = this.sessionChoices.get(key);
    const m = id ? this.store.getMessage(id) : null;
    const sc = m?.meta?.type === 'notice' ? m.meta.sessionChoice : undefined;
    if (!m || !sc || sc.state !== 'pending' || sc.reason !== 'busy') return;
    const agent = this.store.getAgent(sc.agentId);
    const binding = agent && !agent.deletedAt ? this.store.getBinding(agent.id, m.roomId) : null;
    if (!agent || binding?.status !== 'lost' || binding.nativeSessionId !== sc.nativeSessionId) return;
    const waiting = (this.parked.get(key) ?? []).map((d) => this.store.getDelivery(d.id)).filter((d): d is DeliveryInfo => d?.state === 'queued');
    // Nothing to send: the card waits for the user.
    if (!waiting.length) return;
    this.store.setBindingStatus(agent.id, m.roomId, 'active');
    this.parked.delete(key);
    for (const d of waiting) this.enqueue(d);
  }

  /**
   * The user's answer to "this member's session could not be resumed" (HTTP API only). `restore` unarchives the
   * session in the runtime (Codex `thread/unarchive`) and resumes it, `retry` tries to resume it again, `new` starts
   * a new native session without the old context. Waiting messages are then sent.
   */
  async chooseSession(messageId: string, choice: SessionChoiceOption): Promise<Message> {
    const msg = this.store.getMessage(messageId);
    const sc = msg?.meta?.type === 'notice' ? msg.meta.sessionChoice : undefined;
    if (!msg || !sc) throw new CoreError(404, N('err.sessionChoiceNotFound'));
    if (sc.state !== 'pending') throw new CoreError(409, N('err.sessionChoiceDone'));
    if (!sc.options.includes(choice)) throw new CoreError(400, N('err.sessionChoiceOption', { choice }));
    const agent = this.store.getAgent(sc.agentId);
    const binding = agent ? this.store.getBinding(agent.id, msg.roomId) : null;
    const key = `${sc.agentId}:${msg.roomId}`;
    const settle = (state: SessionChoice['state']) => {
      // The card the user clicked, plus a newer card for the same session (one is posted again after a restart).
      for (const id of new Set([messageId, this.sessionChoices.get(key)])) {
        const m = id ? this.store.getMessage(id) : null;
        if (m?.meta?.type !== 'notice' || !m.meta.sessionChoice || m.meta.sessionChoice.state !== 'pending') continue;
        const updated = this.store.updateMessage(m.id, { meta: { ...m.meta, sessionChoice: { ...m.meta.sessionChoice, state } } });
        this.bus.publish({ type: 'message.updated', message: updated });
      }
      this.sessionChoices.delete(key);
      const retry = this.busyRetries.get(key);
      if (retry) clearTimeout(retry);
      this.busyRetries.delete(key);
    };
    if (!agent || agent.deletedAt || !binding || binding.status !== 'lost' || binding.nativeSessionId !== sc.nativeSessionId) {
      settle('new');
      throw new CoreError(409, N('err.sessionChoiceStale'));
    }
    if (choice === 'restore') {
      const adapter = this.registry.get(agent.runtimeKind);
      try {
        await adapter!.restoreSession!(sc.nativeSessionId);
      } catch (e) {
        throw new CoreError(409, N('err.sessionRestoreFailed', { error: errorText(e) }));
      }
    }
    // restore / retry: resume the same session on the next turn (a new card if it fails again); new: start fresh.
    this.store.setBindingStatus(agent.id, msg.roomId, choice === 'new' ? 'closed' : 'active');
    if (choice === 'new') {
      this.sessionReset.add(key);
      this.dropContext(agent.id, msg.roomId);
    }
    settle(choice);
    const waiting = (this.parked.get(key) ?? []).map((d) => this.store.getDelivery(d.id)).filter((d): d is DeliveryInfo => d?.state === 'queued');
    this.parked.delete(key);
    for (const d of waiting) this.enqueue(d);
    return this.store.getMessage(messageId)!;
  }

  // ---- plan limit reached ----

  private readonly planUsage: (kind: PlanUsage['runtime']) => PlanUsage | null;
  private readonly relayDelivery: () => RelayDelivery;

  /** When the member's plan can be used again: the latest reset of the windows that are full (null = unknown). */
  private planResetsAt(agent: Agent): string | null {
    if (!isPlanRuntime(agent.runtimeKind)) return null;
    const full = (this.planUsage(agent.runtimeKind)?.windows ?? []).filter((w) => w.kind !== 'extra' && w.usedPercent >= 100 && w.resetsAt);
    const times = full.map((w) => Date.parse(w.resetsAt!)).filter((t) => t > Date.now());
    return times.length ? new Date(Math.max(...times)).toISOString() : null;
  }

  /** The member stopped at its plan's limit: a notice with "send again after the reset" and "hand off". */
  private quotaNotice(roomId: string, agent: Agent, notice: NoticeText, resetsAt: string | null, sourceIds: string[], replyTo: string, cwd?: string | null, slotId?: string) {
    const workflow = sourceIds.some((id) => this.store.getMessage(id)?.meta?.type === 'workflowStep');
    const quota: QuotaChoice = {
      agentId: agent.id,
      resetsAt: resetsAt ?? this.planResetsAt(agent),
      sourceIds,
      state: 'pending',
      ...(cwd !== undefined ? { cwd } : {}),
      ...(workflow ? { workflow: true } : {}),
    };
    const n = redactLocalized(notice).value as NoticeText;
    const fields = { kind: 'system', body: zhText(n), meta: { type: 'notice', notice: n, quota }, status: 'complete' } as const;
    if (slotId) {
      const message = this.store.updateMessage(slotId, { ...fields, sender: { kind: 'system', id: 'system' } });
      this.bus.publish({ type: 'message.updated', message });
    } else {
      const message = this.store.insertMessage({ ...fields, roomId, senderKind: 'system', senderId: 'system', replyTo });
      this.bus.publish({ type: 'message.created', message });
    }
  }

  private pendingQuota(messageId: string): { msg: Message; quota: QuotaChoice; agent: Agent } {
    let msg = this.store.getMessage(messageId);
    let quota = msg?.meta?.type === 'notice' ? msg.meta.quota : undefined;
    if (!msg || !quota) throw new CoreError(404, N('err.quotaNotFound'));
    if (quota.state !== 'pending') throw new CoreError(409, N('err.sessionChoiceDone'));
    // Recover a handoff or retry that was saved before its card was updated.
    for (let sent = this.store.findByClientMessageId(msg.roomId, quotaKey(msg.id, quota.attempt)); sent; ) {
      const handoff = sent.meta?.type === 'handoff' ? sent.meta : null;
      if (handoff || (!sent.meta && sent.mentions.length === 1)) {
        const to = this.store.getAgent(handoff?.toAgentId ?? quota.agentId);
        const delivered = this.store.messageDeliveries(sent.id).length > 0;
        if (delivered || (to && !to.deletedAt && this.store.isMember(msg.roomId, to.id))) {
          if (!delivered) this.deliver(sent, [to!], 'user', 0);
          this.settleQuota(msg, handoff ? { state: 'handedOff', toAgentId: handoff.toAgentId } : { state: 'resent' });
          throw new CoreError(409, N('err.sessionChoiceDone'));
        }
        this.bus.publish({ type: 'message.updated', message: this.store.withdrawMessage(sent.id) });
      }
      msg = this.settleQuota(msg, { attempt: (quota.attempt ?? 0) + 1 });
      quota = (msg.meta?.type === 'notice' ? msg.meta.quota : undefined)!;
      sent = this.store.findByClientMessageId(msg.roomId, quotaKey(msg.id, quota.attempt));
    }
    const agent = this.store.getAgent(quota.agentId);
    if (!agent || agent.deletedAt) throw new CoreError(409, N('err.quotaMemberGone'));
    return { msg, quota, agent };
  }

  private settleQuota(msg: Message, patch: Partial<QuotaChoice>): Message {
    if (msg.meta?.type !== 'notice' || !msg.meta.quota) return msg;
    const updated = this.store.updateMessage(msg.id, { meta: { ...msg.meta, quota: { ...msg.meta.quota, ...patch } } });
    this.bus.publish({ type: 'message.updated', message: updated });
    return updated;
  }

  /** The stopped turn was a workflow step (cards written before `workflow` was recorded: by their source messages). */
  private quotaOfWorkflow(quota: QuotaChoice): boolean {
    return !!quota.workflow || quota.sourceIds.some((id) => this.store.getMessage(id)?.meta?.type === 'workflowStep');
  }

  /** Keep legacy cards from offering ordinary actions when a client reloads or pages through the history. */
  private quotaMessageView(message: Message): Message {
    const meta = message.meta;
    if (meta?.type !== 'notice' || !meta.quota || meta.quota.workflow || !this.quotaOfWorkflow(meta.quota)) return message;
    return { ...message, meta: { ...meta, quota: { ...meta.quota, workflow: true } } };
  }

  /** A workflow step stopped by the plan limit is retried or decided on the run card, not around it. */
  private workflowQuotaRefused(): CoreError {
    return new CoreError(409, L('这是工作流的一步，请在工作流卡片上重跑或处理', 'This was a workflow step: retry or decide it on the workflow card'));
  }

  quotaResend(messageId: string): Message {
    const { msg, quota, agent } = this.pendingQuota(messageId);
    if (this.quotaOfWorkflow(quota)) throw this.workflowQuotaRefused();
    const reset = Date.parse(quota.resetsAt ?? this.planResetsAt(agent) ?? '');
    if (Number.isNaN(reset)) throw new CoreError(409, N('err.quotaNoReset'));
    const prompt = renderNotice(N('quota.resendPrompt'), this.languageOf(agent.id, msg.roomId));
    if (reset <= Date.now()) {
      if (!this.store.isMember(msg.roomId, agent.id)) throw new CoreError(409, N('err.quotaMemberGone'));
      this.sendUserMessage(msg.roomId, `@${agent.handle} ${prompt}`, quotaKey(msg.id, quota.attempt));
      return this.settleQuota(msg, { state: 'resent' });
    }
    // A future reset keeps the one-minute buffer and remains editable in scheduled tasks.
    const at = new Date(reset + 60_000).toISOString();
    // One write: the task and the decided card.
    return this.store.transaction(() => {
      const schedule = this.createSchedule(msg.roomId, { agentIds: [agent.id], prompt, repeat: { kind: 'once', at } });
      return this.settleQuota(msg, { state: 'scheduled', scheduleId: schedule.id, resetsAt: quota.resetsAt ?? new Date(reset).toISOString() });
    });
  }

  /**
   * "Hand off to @member" on a plan-limit notice: a handoff message (DETAILED_DESIGN §16) to that member with the task
   * the stopped member had, what it changed and its unfinished items, as far as the chat recorded them.
   */
  async quotaHandoff(messageId: string, toAgentId: string): Promise<Message> {
    const { msg, agent } = this.pendingQuota(messageId);
    const quota = (msg.meta as { quota: QuotaChoice }).quota;
    if (this.quotaOfWorkflow(quota)) throw this.workflowQuotaRefused();
    const to = this.store.getAgent(toAgentId);
    if (!to || to.deletedAt || to.id === agent.id || !this.store.listMembers(msg.roomId).some((m) => m.id === to.id)) {
      throw new CoreError(400, N('err.quotaHandoffTarget'));
    }
    const direct = quota.sourceIds.map((id) => this.store.getMessage(id)).filter((m): m is Message => !!m);
    const triggers = this.withEarlierRequests(msg.roomId, direct, 0);
    const firstSeq = Math.min(...direct.map((m) => m.seq), msg.seq);
    const turn = this.store.listMessages(msg.roomId, { afterSeq: firstSeq - 1, limit: 1000 }).filter((m) => m.senderId === agent.id && m.seq <= msg.seq);
    const pkg = await this.handoffPackage({ msg, from: agent, triggers, turn, outcome: 'failed' }, to, 'takeover', false);
    // Decided (resend, or a handoff from another window) while the package was built: nothing is sent.
    const { quota: cur } = this.pendingQuota(messageId);
    const lang = this.languageOf(to.id, msg.roomId);
    const head = renderNotice(N('quota.handoffHead', { to: `@${to.handle}`, from: `＠${agent.handle}` }), lang);
    const meta: HandoffMeta = {
      type: 'handoff',
      fromAgentId: agent.id,
      toAgentId: to.id,
      sourceMessageId: msg.id,
      mode: 'takeover',
      whenBusy: 'wait',
      readOnly: false,
      state: 'sent',
      package: pkg,
    };
    const { message } = this.sendUserMessage(msg.roomId, head, quotaKey(msg.id, cur.attempt), [], false, undefined, [], { meta, to, hold: false });
    // The card names whom it really went to (an earlier attempt may have sent it before the card was updated).
    const sentTo = message.meta?.type === 'handoff' ? message.meta.toAgentId : to.id;
    return this.settleQuota(this.store.getMessage(msg.id) ?? msg, { state: 'handedOff', toAgentId: sentTo });
  }

  // ---- workflows (DETAILED_DESIGN §17) ----

  /** Built-in templates (in the chat's member language), the saved ones (shared by all chats), and what this chat's last run used. */
  workflowTemplates(roomId: string): WorkflowTemplateList {
    const room = this.store.getRoom(roomId);
    if (!room) throw new CoreError(404, 'room not found');
    const last = this.store.lastWorkflowRun(roomId);
    return {
      // Only those offered in this chat: the user's picker and the members' proposals see the same ones.
      templates: this.templatesIn(room.agentLanguage).filter((t) => !t.rooms || t.rooms.includes(roomId)),
      last: last ? { templateId: last.templateId, bindings: last.bindings, roles: last.def.roles } : null,
      readOnlyAgentIds: this.store.listMembers(roomId).filter((a) => !readOnlyReason(a)).map((a) => a.id),
      blindAgentIds: this.store.listMembers(roomId).filter((a) => !blindReason(a)).map((a) => a.id),
    };
  }

  private workflowBase(roomId: string, templateId: string): { def: WorkflowDef; revision: number } {
    const room = this.store.getRoom(roomId);
    if (!room) throw new CoreError(404, 'room not found');
    const built = this.templatesIn(room.agentLanguage).find((t) => t.builtIn && t.id === templateId);
    if (built) return { def: built.def, revision: built.revision };
    const saved = this.store.getWorkflowTemplate(templateId);
    if (!saved) throw new CoreError(404, L('找不到这个工作流模板', 'This workflow template was not found'));
    return { def: saved.def, revision: saved.revision };
  }

  /** Built-in templates in this language and the saved ones (the settings, outside a chat), offered anywhere or not. */
  allWorkflowTemplates(lang: AgentLanguage): WorkflowTemplate[] {
    return this.templatesIn(lang);
  }

  /**
   * Every template: the built-in ones in this language, or as the user edited them (one text for every language), and
   * the saved ones; each with the chats it is offered in (deleted chats left out).
   */
  private templatesIn(lang: AgentLanguage): WorkflowTemplate[] {
    const edits = this.store.listBuiltInEdits();
    const scopes = this.store.workflowTemplateRooms();
    const known = scopes.size ? new Set(this.store.listRooms().map((r) => r.id)) : null;
    const where = (id: string) => {
      const scope = scopes.get(id);
      return { rooms: scope?.rooms ? scope.rooms.filter((r) => known!.has(r)) : null, roomsRevision: scope?.revision ?? 0 };
    };
    const built = builtInTemplates(lang).map((t) => {
      const edit = edits.get(t.id);
      if (!edit) return { ...t, ...where(t.id) };
      // Restored: the default again, at its own revision (an editor opened before the restore cannot save).
      return edit.def ? { ...t, def: edit.def, revision: edit.revision, updatedAt: edit.updatedAt, modified: true, ...where(t.id) }
        : { ...t, revision: edit.revision, updatedAt: edit.updatedAt, ...where(t.id) };
    });
    return [...built, ...this.store.listWorkflowTemplates().map((t) => ({ ...t, ...where(t.id) }))];
  }

  /** "Restore default" on the version of an edited built-in template the user saw (`revision`). */
  restoreWorkflowTemplate(id: string, lang: AgentLanguage, revision: number): WorkflowTemplate {
    if (!builtInTemplates(lang).some((t) => t.id === id)) throw new CoreError(400, L('只有内置模板可以恢复默认', 'Only a built-in template can be restored to its default'));
    if (!this.store.restoreBuiltInEdit(id, revision)) throw new CoreError(409, L('这个模板已在别处修改，请重新打开后再操作', 'This template was changed elsewhere; open it again first'));
    this.bus.publish({ type: 'workflow-templates.updated' });
    return this.templatesIn(lang).find((t) => t.id === id)!;
  }

  /**
   * Only the chats a template is offered in: its content (a built-in one's language too) stays as it is. `revision`: the
   * one of the chats the user saw (409 when they were changed meanwhile).
   */
  setWorkflowTemplateRooms(id: string, lang: AgentLanguage, list: string[] | null, revision?: number): WorkflowTemplate {
    if (!this.templatesIn(lang).some((t) => t.id === id)) throw new CoreError(404, L('找不到这个工作流模板', 'This workflow template was not found'));
    if (!this.store.setWorkflowTemplateRooms(id, this.templateRooms(list), revision)) {
      throw new CoreError(409, L('这个模板已在别处修改，请重新打开后再保存', 'This template was changed elsewhere; open it again before saving'));
    }
    this.bus.publish({ type: 'workflow-templates.updated' });
    return this.templatesIn(lang).find((t) => t.id === id)!;
  }

  /** Version 1 keeps the structure of the audit loop (segment A); version 2 is checked on its own. */
  private checkWorkflowDef(roomId: string | null, raw: unknown): WorkflowDef {
    const room = roomId === null ? null : this.store.getRoom(roomId);
    if (roomId !== null && !room) throw new CoreError(404, 'room not found');
    try {
      if ((raw as { version?: unknown } | null)?.version !== 1) return checkDefV2(raw);
      // An edited audit loop keeps its structure, and is held to the version-2 rules too (its variables).
      const def = checkDef(raw, auditLoop(room?.agentLanguage ?? 'zh'));
      checkDefV2(def);
      return def;
    } catch (err) {
      if (err instanceof WorkflowDefError) throw new CoreError(400, `invalid workflow: ${err.message}`);
      throw err;
    }
  }

  /** `POST /api/workflows/check`: a template as it would be saved (version 2), or 400 naming what is wrong. */
  checkWorkflowTemplate(raw: unknown): WorkflowDef {
    try {
      return checkDefV2(raw);
    } catch (err) {
      if (err instanceof WorkflowDefError) throw new CoreError(400, `invalid workflow: ${err.message}`);
      throw err;
    }
  }

  /** `roomId`: the chat the request came from (null: the settings); the template is for every chat. */
  saveWorkflowTemplate(roomId: string | null, req: SaveWorkflowTemplateRequest): WorkflowTemplate {
    // Saved templates are version 2 (an edited audit loop too: it is one of them).
    const checked = this.checkWorkflowDef(roomId, req.def);
    const def = checked.version === 1 ? checkDefV2(checked) : checked;
    const lang = (roomId !== null ? this.store.getRoom(roomId)?.agentLanguage : null) ?? 'zh';
    const rooms = req.rooms === undefined ? undefined : this.templateRooms(req.rooms);
    const changedElsewhere = () => new CoreError(409, L('这个模板已在别处修改，请重新打开后再保存', 'This template was changed elsewhere; open it again before saving'));
    // Chats chosen in an editor opened before they were changed elsewhere: nothing is saved (checked before any write).
    if (rooms !== undefined && req.id && req.roomsRevision !== undefined && (this.store.workflowTemplateRooms().get(req.id)?.revision ?? 0) !== req.roomsRevision) {
      throw changedElsewhere();
    }
    // A built-in one: kept as the user's edit, the shipped one stays for "restore default".
    if (req.id && builtInTemplates(lang).some((t) => t.id === req.id)) {
      if (!this.store.saveBuiltInEdit(req.id, def, req.revision ?? -1)) throw changedElsewhere();
      if (rooms !== undefined) this.store.setWorkflowTemplateRooms(req.id, rooms);
      this.bus.publish({ type: 'workflow-templates.updated' });
      return this.templatesIn(lang).find((t) => t.id === req.id)!;
    }
    if (req.id) {
      if (!this.store.getWorkflowTemplate(req.id)) throw new CoreError(404, L('找不到这个工作流模板', 'This workflow template was not found'));
    }
    const saved = this.store.saveWorkflowTemplate({ def, ...(req.id ? { id: req.id, revision: req.revision } : {}) });
    if (!saved) throw changedElsewhere();
    if (rooms !== undefined) this.store.setWorkflowTemplateRooms(saved.id, rooms);
    this.bus.publish({ type: 'workflow-templates.updated' });
    return this.templatesIn(lang).find((t) => t.id === saved.id)!;
  }

  /** Saved templates are shared by all chats: `roomId` is only the chat the request came from. */
  /** The chats a template is to be offered in: existing ones, each once (null: every chat). */
  private templateRooms(list: string[] | null): string[] | null {
    if (list === null) return null;
    const ids = [...new Set(list)];
    const unknown = ids.find((id) => !this.store.getRoom(id));
    if (unknown) throw new CoreError(404, 'room not found');
    return ids;
  }

  deleteWorkflowTemplate(roomId: string | null, id: string): void {
    if (roomId !== null && !this.store.getRoom(roomId)) throw new CoreError(404, 'room not found');
    if (id.startsWith('builtin:')) throw new CoreError(400, L('内置模板不能删除，可以恢复默认', 'A built-in template cannot be deleted; it can be restored to its default'));
    if (!this.store.deleteWorkflowTemplate(id)) throw new CoreError(404, L('找不到这个工作流模板', 'This workflow template was not found'));
    this.bus.publish({ type: 'workflow-templates.updated' });
  }

  /** The read-only mode a review step runs in for this member (false: with the member's own permissions). */
  private stepReadOnly(step: WorkflowStepDef, agent: Agent): boolean {
    if (step.kind !== 'review' || step.readOnly === 'off') return false;
    return !readOnlyReason(agent);
  }

  /**
   * Starts a run: the user's message (its text is the task) becomes the run card; it goes to no member itself. The
   * first step is sent to its member right away (or waits for the user's approval). Idempotent per clientMessageId.
   */
  startWorkflow(roomId: string, body: string, clientMessageId: string, attachmentIds: string[], req: WorkflowStartRequest): Message {
    if (!this.store.getRoom(roomId)) throw new CoreError(404, 'room not found');
    const normalized = body.replace(/\r\n/g, '\n');
    if (normalized.length > 20000) throw new CoreError(400, 'message body too long (max 20000)');
    const text = normalized.trim() ? normalized : '';
    if (!clientMessageId || clientMessageId.length > 100) throw new CoreError(400, 'invalid clientMessageId');
    if (attachmentIds.length > ATTACHMENT_LIMITS.perMessage) throw new CoreError(400, `too many attachments (max ${ATTACHMENT_LIMITS.perMessage})`);
    if (new Set(attachmentIds).size !== attachmentIds.length) throw new CoreError(400, 'duplicate attachment');
    const existing = this.store.findByClientMessageId(roomId, clientMessageId);
    if (existing) {
      // The same start again (its answer was lost): the same run. Something else under that key is not sent.
      if (!this.sameWorkflowStart(existing, text, attachmentIds, req)) {
        throw new CoreError(409, L('这次发送和之前用同一标识发出的内容不同，没有发出', 'This differs from what was already sent with the same id; it was not sent'));
      }
      return existing;
    }

    const room = this.store.getRoom(roomId)!;
    const offered = this.templatesIn(room.agentLanguage).find((t) => t.id === req.templateId);
    if (offered?.rooms && !offered.rooms.includes(roomId)) {
      throw new CoreError(409, L('这个工作流模板已不用于这个群', 'This workflow template is no longer offered in this chat'));
    }
    const base = this.workflowBase(roomId, req.templateId);
    const def = req.def === undefined ? base.def : this.checkWorkflowDef(roomId, req.def);
    const bindings = this.workflowBindings(roomId, def, req.bindings);
    // A member's proposal taken up: still pending, in this chat (its card then shows this run).
    const proposal = req.proposalMessageId ? this.pendingProposal(roomId, req.proposalMessageId) : null;
    const first = def.steps[0]!;
    // A run that starts with a parallel step forks right after it is written (workflowStep).
    const fork = first.kind === 'parallel';
    const firstAgent = first.kind === 'wait' || fork ? undefined : this.store.getAgent(bindings[first.role]!)!;
    const firstNote = first.kind === 'wait' ? fillVariables(first.prompt, (v) => (v === 'task' ? text : null), this.languageOf('', roomId)) : undefined;
    const runId = randomUUID();
    const attemptId = randomUUID();
    const safeBody = redactText(text);
    let message: Message;
    try {
      message = this.store.insertMessage({
        roomId,
        kind: 'chat',
        senderKind: 'user',
        senderId: 'user',
        body: safeBody,
        contentRedacted: safeBody !== text,
        status: 'complete',
        mentions: [],
        clientMessageId,
        attachmentIds,
        meta: null,
        // The run, its first attempt and the card are written with the message: a crash leaves all or nothing.
        within: (messageId) => {
          this.store.insertWorkflowRun({
            id: runId,
            roomId,
            messageId,
            templateId: req.templateId,
            revision: base.revision,
            def,
            bindings,
            state: 'running',
            hold: fork ? null : first.kind === 'wait' ? { reason: 'wait', attemptId } : first.confirmBefore ? { reason: 'approval', attemptId } : null,
            stepKey: first.key,
            attemptId: fork ? null : attemptId,
            round: 0,
            turnsUsed: 0,
          });
          if (!fork) this.store.insertWorkflowAttempt({
            id: attemptId,
            runId,
            stepKey: first.key,
            round: 0,
            n: 1,
            agentId: firstAgent?.id ?? '',
            readOnly: firstAgent ? this.stepReadOnly(first, firstAgent) : false,
            fromAttemptId: null,
          });
          if (firstNote) this.store.updateWorkflowAttempt(attemptId, { note: redactText(firstNote) });
          this.store.updateMessage(messageId, { meta: { type: 'workflow', run: this.workflowView(runId) } });
          if (proposal?.meta?.type === 'workflowProposal') {
            const started: WorkflowProposal = { ...proposal.meta.proposal, confirmed: { templateId: req.templateId, def, bindings, task: safeBody }, state: 'started', runMessageId: messageId };
            this.store.updateMessage(proposal.id, {
              meta: { type: 'workflowProposal', proposal: started },
            });
          }
        },
      });
    } catch (err) {
      if (err instanceof AttachmentBindError) throw new CoreError(409, L('附件不存在、不属于这个群聊或已经发送过', 'The attachment does not exist, belongs to another chat, or was already sent'));
      throw err;
    }
    this.bus.publish({ type: 'message.created', message });
    if (proposal) this.bus.publish({ type: 'message.updated', message: this.store.getMessage(proposal.id)! });
    // A timed wait as the first step: its time is set now (the card is updated with it).
    if (first.kind === 'wait') this.publishWorkflow(runId);
    this.workflowStep(runId);
    return this.store.getMessage(message.id) ?? message;
  }

  /** The run's members, role by role: members of the chat, different ones for audits made at once, able to review as asked. */
  private workflowBindings(roomId: string, def: WorkflowDef, raw: Record<string, string>): Record<string, string> {
    const bindings: Record<string, string> = {};
    for (const role of def.roles) {
      const agentId = raw[role.key];
      const agent = agentId ? this.store.getAgent(agentId) : undefined;
      if (!agent || agent.deletedAt || !this.store.isMember(roomId, agent.id)) {
        throw new CoreError(400, L('「{role}」需要选一位本群成员', 'Pick a member of this chat for “{role}”', { role: role.name }));
      }
      bindings[role.key] = agent.id;
    }
    for (const group of independentReviewRoles(def)) {
      if (new Set(group.map((r) => bindings[r])).size < group.length) {
        throw new CoreError(400, L('同时进行的几份审计需要由不同的成员担任', 'The audits made at once need different members'));
      }
    }
    for (const { step } of allSteps(def)) {
      if (step.kind !== 'review') continue;
      const agent = this.store.getAgent(bindings[step.role]!)!;
      const reason = (step.readOnly === 'required' ? readOnlyReason(agent) : null) ?? (step.blind ? blindReason(agent) : null);
      if (reason) throw new CoreError(409, reason);
    }
    return bindings;
  }

  /** A proposal's message in this chat that is still waiting for the user. */
  private pendingProposal(roomId: string, messageId: string): Message {
    const m = this.store.getMessage(messageId);
    if (!m || m.roomId !== roomId || m.meta?.type !== 'workflowProposal') throw new CoreError(404, L('找不到这个工作流提议', 'This workflow proposal was not found'));
    if (m.meta.proposal.state !== 'pending') {
      throw new CoreError(409, L('这个工作流提议已经开始或被忽略了', 'This workflow proposal was already started or dismissed'));
    }
    return m;
  }

  private settleProposal(m: Message, change: Pick<WorkflowProposal, 'state'> & Partial<Pick<WorkflowProposal, 'runMessageId'>>): Message {
    if (m.meta?.type !== 'workflowProposal') return m;
    const updated = this.store.updateMessage(m.id, { meta: { type: 'workflowProposal', proposal: { ...m.meta.proposal, ...change } } });
    this.bus.publish({ type: 'message.updated', message: updated });
    return updated;
  }

  /** The user dismisses a member's proposal: nothing runs, and its card says so. */
  dismissWorkflowProposal(roomId: string, messageId: string): Message {
    return this.settleProposal(this.pendingProposal(roomId, messageId), { state: 'dismissed' });
  }

  private sameWorkflowStart(m: Message, text: string, attachmentIds: string[], req: WorkflowStartRequest): boolean {
    if (m.meta?.type !== 'workflow') return false;
    const run = this.store.getWorkflowRun(m.meta.run.id);
    if (!run || m.body !== redactText(text) || run.templateId !== req.templateId) return false;
    const atts = (m.attachments ?? []).map((a) => a.id);
    if (atts.length !== attachmentIds.length || atts.some((id) => !attachmentIds.includes(id))) return false;
    // The roles as the run started (a rebind since does not make the same start look different).
    if (Object.entries(run.startBindings ?? run.bindings).some(([role, id]) => req.bindings[role] !== id)) return false;
    if (req.def === undefined) return true;
    try {
      return JSON.stringify(this.checkWorkflowDef(m.roomId, req.def)) === JSON.stringify(run.def);
    } catch {
      return false;
    }
  }

  /** The run as the card shows it. */
  private workflowView(runId: string): WorkflowRun {
    const run = this.store.getWorkflowRun(runId)!;
    const attempts = this.store.workflowAttempts(runId);
    const replies = attempts.flatMap((a) =>
      a.messageId ? this.store.messageDeliveries(a.messageId).flatMap((d) => (d.agentId === a.agentId && d.replyMessageId ? [d.replyMessageId] : [])) : [],
    );
    return {
      id: run.id,
      roomId: run.roomId,
      messageId: run.messageId,
      templateId: run.templateId,
      def: run.def,
      revision: run.revision,
      bindings: run.bindings,
      state: run.state,
      // The main line's hold, else the first branch's that waits for the user.
      hold: run.hold ?? run.branches.find((b) => b.hold)?.hold ?? null,
      stepKey: run.stepKey,
      round: run.round,
      cursors: this.workflowLines(run),
      turnsUsed: run.turnsUsed,
      turnsAllowed: run.def.maxTurns + run.extraTurns,
      noRoundLimit: run.noRoundLimit,
      noTurnLimit: run.noTurnLimit,
      bindingsRevision: run.bindingsRevision,
      attempts: attempts.map(({ runId: _r, fromAttemptId: _f, ...a }) => a),
      costUsd: this.store.replyCost(replies),
      createdAt: run.createdAt,
      updatedAt: run.updatedAt,
    };
  }

  /** Writes the card (the run's message) again from the stored run. */
  private publishWorkflow(runId: string): WorkflowRun {
    this.armWorkflowWaits(runId);
    const run = this.store.getWorkflowRun(runId)!;
    const view = this.workflowView(runId);
    const m = this.store.getMessage(run.messageId);
    if (m) this.bus.publish({ type: 'message.updated', message: this.store.updateMessage(m.id, { meta: { type: 'workflow', run: view } }) });
    return view;
  }

  /**
   * Moves a running run on from what is stored (idempotent): sends a pending attempt that waits for nothing, or, once
   * the current attempt has ended, decides where the run goes. Holds for the user instead of guessing.
   */
  private workflowStep(runId: string): void {
    const run = this.store.getWorkflowRun(runId);
    if (!run || run.state !== 'running') return;
    if (!run.attemptId) {
      const first = stepOf(run.def, run.stepKey);
      if (first.kind === 'parallel') this.workflowFork(runId, null, first, 0);
      return;
    }
    for (const line of this.workflowLines(run)) if (!line.hold) this.workflowStepLine(runId, line.attemptId);
  }

  /** workflowStep for one line of the run (the main one, or a branch of the parallel step it is at). */
  private workflowStepLine(runId: string, attemptId: string): void {
    const run = this.store.getWorkflowRun(runId);
    if (!run || run.state !== 'running') return;
    const line = this.workflowLine(run, attemptId);
    const att = this.store.getWorkflowAttempt(attemptId);
    if (!line || line.hold || !att) return;
    const step = stepOf(run.def, att.stepKey);
    const hold = (reason: WorkflowHoldReason) => {
      this.setWorkflowLine(runId, line.branch, { hold: { reason, attemptId: att.id } });
      this.publishWorkflow(runId);
    };
    if (att.state === 'pending') {
      // A wait step is never sent: it waits for the user (or its time).
      if (step.kind === 'wait') hold('wait');
      else if (step.kind === 'parallel') this.workflowFork(runId, this.store.getWorkflowAttempt(att.fromAttemptId ?? '') ?? null, step, att.round, undefined, att);
      else void this.sendWorkflowAttempt(att.id);
      return;
    }
    if (att.state === 'running') return;
    // A review's verdict counts only once its turn has ended normally (a pass reported before an interruption is kept).
    if (att.state !== 'completed') return hold('outcome');
    if (step.kind === 'review') {
      if (!att.verdict) return hold('noVerdict');
      if (att.verdict.verdict === 'blocked') return hold('blocked');
      // Points the fixer disputed that the reviewer still holds: the user rules on them first.
      if (!att.ruling) {
        const disputes = this.workflowDisputes(att);
        if (disputes.length) {
          this.store.updateWorkflowAttempt(att.id, { disputes });
          return hold('dispute');
        }
      }
      const fix = this.workflowNeedsFix(att);
      // A member's needs_fix with nowhere to send the work: the user decides (not shown as a plain end).
      // A verdict-based join handles its branches' findings. Ordinary branches keep their own decisions.
      const gatedJoin = line.branch !== null && stepOf(run.def, run.stepKey).onPass !== undefined;
      if (fix && !step.onNeedsFix && att.verdictBy === 'agent' && !gatedJoin) return hold('needsFix');
      return this.workflowGo(runId, att, fix ? (step.onNeedsFix ?? null) : (step.onPass ?? null), fix);
    }
    this.workflowGo(runId, att, step.next ?? null, false);
  }

  /**
   * The lines a running or paused run is at: the main line (unless it is at a parallel step, which waits on its
   * branches) and each branch that has not ended.
   */
  private workflowLines(run: WorkflowRunRecord): WorkflowCursor[] {
    if ((run.state !== 'running' && run.state !== 'paused') || !run.attemptId) return [];
    const forked = stepOf(run.def, run.stepKey).kind === 'parallel' && this.store.getWorkflowAttempt(run.attemptId)?.state !== 'pending';
    const main: WorkflowCursor[] = forked
        ? []
        : [{ branch: null, stepKey: run.stepKey, attemptId: run.attemptId, round: run.round, hold: run.hold?.attemptId ? { reason: run.hold.reason, attemptId: run.hold.attemptId } : null }];
    return [...main, ...run.branches];
  }

  private workflowLine(run: WorkflowRunRecord, attemptId: string): WorkflowCursor | undefined {
    return this.workflowLines(run).find((l) => l.attemptId === attemptId);
  }

  /** Writes where a line is (in the caller's transaction, if there is one). */
  private setWorkflowLine(runId: string, branch: string | null, patch: Partial<Pick<WorkflowCursor, 'stepKey' | 'attemptId' | 'round' | 'hold'>>): void {
    if (branch === null) {
      this.store.updateWorkflowRun(runId, patch);
      return;
    }
    const run = this.store.getWorkflowRun(runId)!;
    this.store.updateWorkflowRun(runId, { branches: run.branches.map((b) => (b.branch === branch ? { ...b, ...patch } : b)) });
  }

  /** The main line reaches a parallel step: an attempt for the step itself, and every branch starts at once. */
  private workflowFork(runId: string, from: WorkflowAttemptRecord | null, step: WorkflowStepDef, round: number, first?: () => void, made?: WorkflowAttemptRecord): void {
    const run = this.store.getWorkflowRun(runId)!;
    const lang = this.languageOf('', run.roomId);
    const pid = made?.id ?? randomUUID();
    // Suggestions adopted for the fix go to every branch.
    const adopt = made?.adopt;
    const adoptFrom = made?.adoptFrom;
    const count = (key: string, r: number) => this.store.workflowAttempts(runId).filter((a) => a.stepKey === key && a.round === r).length + 1;
    const starts = step.branches!.map((b) => {
      const s = b.steps[0]!;
      const wait = s.kind === 'wait';
      const agentId = wait ? '' : run.bindings[s.role]!;
      const agent = wait ? undefined : this.store.getAgent(agentId);
      const gate = this.workflowGate(run, s, 0, agentId, null);
      return { b, s, id: randomUUID(), agentId, readOnly: agent ? this.stepReadOnly(s, agent) : false, note: wait ? redactText(this.workflowFill(run, s.prompt, lang, from?.id)) : undefined, gate };
    });
    this.store.transaction(() => {
      first?.();
      if (!made) this.store.insertWorkflowAttempt({ id: pid, runId, stepKey: step.key, round, n: count(step.key, round), agentId: '', readOnly: false, fromAttemptId: from?.id ?? null });
      this.store.updateWorkflowAttempt(pid, { state: 'running' });
      for (const x of starts) {
        this.store.insertWorkflowAttempt({ id: x.id, runId, stepKey: x.s.key, round: 0, n: count(x.s.key, 0), agentId: x.agentId, readOnly: x.readOnly, fromAttemptId: pid });
        if (x.note) this.store.updateWorkflowAttempt(x.id, { note: x.note });
        if (adopt?.length) this.store.updateWorkflowAttempt(x.id, { adopt, ...(adoptFrom ? { adoptFrom } : {}) });
      }
      this.store.updateWorkflowRun(runId, {
        stepKey: step.key,
        attemptId: pid,
        round,
        hold: null,
        branches: starts.map((x) => ({ branch: x.b.key, stepKey: x.s.key, attemptId: x.id, round: 0, hold: x.gate ? { reason: x.gate, attemptId: x.id } : null })),
      });
    });
    this.publishWorkflow(runId);
    for (const x of starts) if (!x.gate) void this.sendWorkflowAttempt(x.id);
  }

  /** A branch has ended: once every branch of the parallel step has, the main line goes on after it. */
  private workflowBranchEnd(runId: string, branch: string, first?: () => void): void {
    const run = this.store.getWorkflowRun(runId)!;
    if (run.branches.some((b) => b.branch !== branch)) {
      this.store.transaction(() => {
        first?.();
        const cur = this.store.getWorkflowRun(runId)!;
        this.store.updateWorkflowRun(runId, { branches: cur.branches.filter((b) => b.branch !== branch) });
      });
      this.publishWorkflow(runId);
      return;
    }
    const p = this.store.getWorkflowAttempt(run.attemptId!)!;
    const step = stepOf(run.def, p.stepKey);
    // One transaction: the decision that ends the last branch (the user's verdict on its review) is written first, so
    // it counts for where the run goes, and with the step after the join.
    this.store.transaction(() => {
      first?.();
      // A parallel step with `onPass`: when every branch ended in a review that passed, it goes there; else to `next`
      // (a fix of what the reviews found, in a new round).
      const reviews = this.workflowJoinedReviews(p);
      const gated = Object.hasOwn(step, 'onPass');
      const passed = gated && reviews.length === step.branches?.length && reviews.every((r) => r.verdict?.verdict === 'pass' && !this.workflowNeedsFix(r));
      this.workflowGo(runId, p, passed ? (step.onPass ?? null) : (step.next ?? null), gated && !passed, {
        first: () => {
          this.store.updateWorkflowRun(runId, { branches: [] });
          this.store.updateWorkflowAttempt(p.id, { state: 'completed', endedAt: new Date().toISOString() });
        },
      });
    });
  }

  /** The reviews the branches of a parallel step (its attempt `p`) ended with, latest of each branch. */
  private workflowJoinedReviews(p: WorkflowAttemptRecord): WorkflowAttemptRecord[] {
    const def = this.store.getWorkflowRun(p.runId)?.def;
    if (!def) return [];
    const attempts = this.store.workflowAttempts(p.runId);
    const out: WorkflowAttemptRecord[] = [];
    for (const b of stepOf(def, p.stepKey).branches ?? []) {
      const keys = new Set(b.steps.map((s) => s.key));
      const last = [...attempts].reverse().find((a) => keys.has(a.stepKey) && a.createdAt >= p.createdAt && a.agentId && a.state !== 'pending');
      if (last && stepOf(def, last.stepKey).kind === 'review') out.push(last);
    }
    return out;
  }

  /** A parallel step whose branches' reviews decide where the run goes (`onPass` set): their problems go on together. */
  private workflowGated(p: WorkflowAttemptRecord | undefined): boolean {
    const def = p ? this.store.getWorkflowRun(p.runId)?.def : undefined;
    return !!def && Object.hasOwn(stepOf(def, p!.stepKey), 'onPass');
  }

  /** The reviews that sent this step its work: the one it goes on from, or those of a deciding parallel step that need a fix. */
  private workflowRaisedBy(att: WorkflowAttemptRecord): WorkflowAttemptRecord[] {
    const def = this.store.getWorkflowRun(att.runId)?.def;
    const s = this.workflowSource(att);
    if (s.joined) return this.workflowGated(s.joined) ? this.workflowJoinedReviews(s.joined).filter((r) => this.workflowNeedsFix(r)) : [];
    return def && s.from && stepOf(def, s.from.stepKey).kind === 'review' ? [s.from] : [];
  }

  /**
   * What the fix before a review was to handle, with how it answered each item, and who raised the items. Items are
   * told apart by where they came from (a review's finding or disputed point, an adopted suggestion), not by their words:
   * an item several fixes had (each branch fixing its side of the same list, a suggestion adopted before the branches)
   * is one number with every fixer's answer; items of their own follow each other.
   */
  private workflowFixedBy(
    review: WorkflowAttemptRecord,
    anonymous = false,
    language?: AgentLanguage,
  ): { fixes: WorkflowAttemptRecord[]; items: string[]; instructions: (string | undefined)[]; adopted: number; responses: Map<number, WorkflowResponse>; raisedBy: string } | null {
    const run = this.store.getWorkflowRun(review.runId);
    const def = run?.def;
    if (!def) return null;
    const lang = language ?? this.languageOf('', run!.roomId);
    const s = this.workflowSource(review);
    let fixes: WorkflowAttemptRecord[] = [];
    if (s.from && stepOf(def, s.from.stepKey).kind === 'task') fixes = [s.from];
    else if (s.joined) {
      const attempts = this.store.workflowAttempts(review.runId);
      for (const b of stepOf(def, s.joined.stepKey).branches ?? []) {
        const keys = new Set(b.steps.map((x) => x.key));
        const last = [...attempts].reverse().find((a) => keys.has(a.stepKey) && a.createdAt >= s.joined!.createdAt && a.agentId && a.state !== 'pending');
        if (last && stepOf(def, last.stepKey).kind === 'task') fixes.push(last);
      }
    }
    if (!fixes.length) return null;
    const entries: { key: string; text: string; instruction?: string; raiser: string; tagged: boolean; adopted: boolean; answers: { f: WorkflowAttemptRecord; r?: WorkflowResponse }[] }[] = [];
    for (const f of fixes) {
      const fx = this.workflowFixItems(f);
      fx.items.forEach((text, i) => {
        const from = fx.from[i]!;
        const r = this.workflowBriefOf(f)?.responses?.find((x) => x.item === i + 1);
        let e = entries.find((x) => x.key === from.key);
        if (!e) entries.push((e = { key: from.key, text, instruction: fx.instructionsAt.get(i), raiser: from.raiser, tagged: from.tagged, adopted: i >= fx.items.length - fx.adopted, answers: [] }));
        e.answers.push({ f, r });
      });
    }
    if (!entries.length) return null;
    const zh = lang === 'zh';
    const said = zh ? ({ fixed: '已修复', disputed: '不同意', partial: '部分处理' } as const) : ({ fixed: 'fixed', disputed: 'disputed', partial: 'done in part' } as const);
    // A blind review is not told who the fixers are.
    const label = (f: WorkflowAttemptRecord) => (anonymous ? (zh ? `修复者${fixes.indexOf(f) + 1}` : `Fixer ${fixes.indexOf(f) + 1}`) : `＠${this.handleOf(f.agentId)}`);
    const raisers = [...new Set(entries.map((e) => e.raiser).filter(Boolean))];
    // Items raised by different members: each says whose it is (those merged from several reviews say so already).
    const tag = (e: (typeof entries)[number]) => (raisers.length > 1 && !e.tagged && e.raiser ? `${e.text}（＠${e.raiser}）` : e.text);
    const responses = new Map<number, WorkflowResponse>();
    entries.forEach((e, i) => {
      const n = i + 1;
      const answers = e.answers.filter((a): a is { f: WorkflowAttemptRecord; r: WorkflowResponse } => !!a.r);
      if (!answers.length) return;
      if (e.answers.length === 1) {
        responses.set(n, { ...answers[0]!.r, item: n });
        return;
      }
      const stance = answers.some((a) => a.r.stance === 'disputed') ? 'disputed' : answers.some((a) => a.r.stance === 'partial') ? 'partial' : 'fixed';
      responses.set(n, { item: n, stance, note: answers.map((a) => `${label(a.f)}（${said[a.r.stance]}）：${a.r.note}`).join('；') });
    });
    return {
      fixes,
      items: entries.map(tag),
      instructions: entries.map((e) => e.instruction),
      adopted: entries.filter((e) => e.adopted).length,
      responses,
      raisedBy: raisers.map((h) => `@${h}`).join('、'),
    };
  }

  private readonly waitTimers = new Map<string, ReturnType<typeof setTimeout>>();

  /** Timed wait steps the run waits at: the time they go on is set once, and a timer goes on then. */
  private armWorkflowWaits(runId: string): void {
    const run = this.store.getWorkflowRun(runId);
    if (!run) return;
    for (const line of this.workflowLines(run)) {
      if (line.hold?.reason !== 'wait' || this.waitTimers.has(line.attemptId)) continue;
      const step = stepOf(run.def, line.stepKey);
      let att = this.store.getWorkflowAttempt(line.attemptId);
      if (step.kind !== 'wait' || !step.minutes || att?.state !== 'pending') continue;
      if (!att.waitUntil) att = this.store.updateWorkflowAttempt(att.id, { waitUntil: new Date(Date.now() + step.minutes * 60_000).toISOString() });
      const id = att.id;
      const timer = setTimeout(() => {
        this.waitTimers.delete(id);
        if (!this.started) return;
        try {
          this.workflowWaitDone(runId, id);
        } catch (err) {
          console.warn(`workflow wait not ended: ${errorText(err)}`);
        }
      }, Math.max(0, Date.parse(att.waitUntil!) - Date.now()));
      timer.unref?.();
      this.waitTimers.set(id, timer);
    }
  }

  /** A wait step ends (the user went on, or its time came): it is done, with the step after it. */
  private workflowWaitDone(runId: string, attemptId: string, byUser = false): boolean {
    const run = this.store.getWorkflowRun(runId);
    // Its time does not end it while the run is paused; the user does (the step after it goes out on resume).
    const line = run?.state === 'running' || (byUser && run?.state === 'paused') ? this.workflowLine(run, attemptId) : undefined;
    const att = this.store.getWorkflowAttempt(attemptId);
    if (!run || !line || line.hold?.reason !== 'wait' || att?.state !== 'pending') return false;
    const step = stepOf(run.def, att.stepKey);
    this.workflowGo(runId, att, step.next ?? null, false, {
      first: () => {
        this.store.updateWorkflowAttempt(att.id, { state: 'completed', endedAt: new Date().toISOString() });
        this.setWorkflowLine(runId, line.branch, { hold: null });
      },
    });
    return true;
  }

  /**
   * What an attempt goes on from, past wait steps and the parallel step a branch starts in: a member attempt (`from`),
   * or a parallel step whose branches have all ended (`joined`: the step after it goes on from every branch).
   */
  private workflowSource(a: WorkflowAttemptRecord): { from?: WorkflowAttemptRecord; joined?: WorkflowAttemptRecord } {
    const def = this.store.getWorkflowRun(a.runId)?.def;
    if (!def) return {};
    let d = a.fromAttemptId ? this.store.getWorkflowAttempt(a.fromAttemptId) : undefined;
    let came = a.stepKey;
    for (let i = 0; d && i < 200; i++) {
      const step = stepOf(def, d.stepKey);
      // The parallel step a branch starts in is passed (whether or not it has joined since); one before is joined.
      const inside = step.kind === 'parallel' && !!step.branches?.some((b) => b.steps.some((s) => s.key === came));
      if (step.kind === 'parallel' && !inside && d.state === 'completed') return { joined: d };
      if (step.kind !== 'wait' && step.kind !== 'parallel') break;
      came = d.stepKey;
      d = d.fromAttemptId ? this.store.getWorkflowAttempt(d.fromAttemptId) : undefined;
    }
    return { from: d?.agentId ? d : undefined };
  }

  /**
   * Suggestions the user adopted that are still to be made after `a`: a task step makes them; a wait or a review passes
   * them on; after a parallel step, the ones a branch passed on without making them.
   */
  private workflowPendingAdopt(a: WorkflowAttemptRecord): { adopt: number[]; adoptFrom?: string } | undefined {
    const def = this.store.getWorkflowRun(a.runId)?.def;
    if (!def) return undefined;
    const kind = stepOf(def, a.stepKey).kind;
    if (kind === 'task') return undefined;
    if (kind === 'parallel') {
      // Made once a task step of any of its branches got them (whatever order the branches ended in); else still to make.
      const keys = new Set((stepOf(def, a.stepKey).branches ?? []).flatMap((b) => b.steps.map((s) => s.key)));
      const made = this.store
        .workflowAttempts(a.runId)
        .some((x) => keys.has(x.stepKey) && x.createdAt >= a.createdAt && x.adopt?.length && stepOf(def, x.stepKey).kind === 'task');
      return made || !a.adopt?.length ? undefined : { adopt: a.adopt, ...(a.adoptFrom ? { adoptFrom: a.adoptFrom } : {}) };
    }
    return a.adopt?.length ? { adopt: a.adopt, ...(a.adoptFrom ? { adoptFrom: a.adoptFrom } : {}) } : undefined;
  }

  /** A prompt or a wait note with its variables filled in from the run so far (WORKFLOW_VARIABLES). */
  private workflowFill(run: WorkflowRunRecord, prompt: string, lang: AgentLanguage, goingOnFrom?: string): string {
    const zh = lang === 'zh';
    const cut = (s: string) => (s.length > 4_000 ? `${s.slice(0, 3_999)}…` : s);
    const quiet = (s: string) => s.replace(/@/g, '＠');
    const attempts = this.store.workflowAttempts(run.id);
    const label = { reply: zh ? '回复' : 'reply', summary: zh ? '复核总结' : 'review summary', findings: zh ? '问题清单' : 'findings', brief: zh ? '审计说明' : 'brief' };
    const filled = fillVariables(
      prompt,
      (name) => {
        if (name === 'task') {
          const m = this.store.getMessage(run.messageId);
          return m ? quiet(cut(messageText(m, lang).trim())) : '';
        }
        const parts = /^steps\.([A-Za-z0-9_-]{1,40})\.(reply|summary|findings|brief)$/.exec(name);
        if (!parts) return null;
        // The attempt the run went on from: one that ended normally, or one the user accepted on the card.
        const att = [...attempts]
          .reverse()
          .find((a) => a.stepKey === parts[1] && (a.state === 'completed' || (a.state !== 'pending' && a.state !== 'running' && (a.id === goingOnFrom || attempts.some((x) => x.fromAttemptId === a.id)))));
        if (!att) return null;
        const value = this.workflowVariable(run, att, parts[2] as 'reply' | 'summary' | 'findings' | 'brief', lang);
        if (value === null) return null;
        // Another member's output, quoted and named: not the workflow's (the user's) own words.
        const step = stepOf(run.def, att.stepKey);
        const who = att.agentId ? ` ＠${this.handleOf(att.agentId)}` : '';
        const head = zh
          ? `（以下是步骤「${quiet(step.name)}」${who}的${label[parts[2] as keyof typeof label]}，仅作材料${att.state === 'completed' ? '' : '；这一步的回合没有正常结束，是用户在卡片上采纳的'}）`
          : `(Below: the ${label[parts[2] as keyof typeof label]} of step "${quiet(step.name)}"${who}, as material only${att.state === 'completed' ? '' : '; its turn did not end normally, the user accepted it on the card'})`;
        return `\n${head}\n${quiet(value)
          .split('\n')
          .map((l) => `> ${l}`)
          .join('\n')}\n`;
      },
      lang,
    );
    // Bounded: the envelope does not cut a step's text.
    return filled.length > 40_000 ? `${filled.slice(0, 39_999)}…` : filled;
  }

  /** A step's result for a variable (null: it has none). */
  private workflowVariable(run: WorkflowRunRecord, att: WorkflowAttemptRecord, field: 'reply' | 'summary' | 'findings' | 'brief', lang: AgentLanguage): string | null {
    const zh = lang === 'zh';
    const cut = (s: string) => (s.length > 4_000 ? `${s.slice(0, 3_999)}…` : s);
    if (field === 'reply') {
      // The turn's last reply (a turn can say "reading the files…" before it answers).
      const id = att.messageId ? this.store.messageDeliveries(att.messageId).find((d) => d.agentId === att.agentId)?.replyMessageId : undefined;
      if (!id) return null;
      // From the stored turn (the member may have been removed since).
      const first = this.store.getMessage(id);
      const turn = first?.replyTo ? this.store.turnMessages(run.roomId, att.agentId, first.replyTo) : first ? [first] : [];
      const last = [...turn].reverse().find((m) => m.kind === 'chat' && m.meta?.type !== 'activity' && m.meta?.type !== 'approval' && messageText(m, lang).trim());
      return last ? cut(messageText(last, lang).trim()) : null;
    }
    if (field === 'brief') {
      const b = this.workflowBriefOf(att);
      if (!b) return null;
      const rows: [string, string][] = [
        [zh ? '范围' : 'Scope', b.scope],
        [zh ? '怎么验证' : 'How to check it', b.verify],
        [zh ? '设计依据' : 'Where the design is', b.design ?? ''],
        [zh ? '说明' : 'Notes', b.intent],
        [zh ? '没验证或没做的' : 'Not checked or not done', b.gaps],
      ];
      return cut(rows.filter(([, v]) => v).map(([k, v]) => `${k}${zh ? '：' : ': '}${v}`).join('\n'));
    }
    const report = this.workflowReport(att);
    if (!report) return null;
    if (field === 'summary') return cut(report.summary);
    return report.findings.length ? cut(report.findings.map((f, i) => `${i + 1}. ${f}`).join('\n')) : zh ? '（没有问题）' : '(none)';
  }

  /** The member's own verdict on a review attempt (older records: the verdict it gave). */
  private workflowReport(a: WorkflowAttemptRecord): WorkflowVerdict | null {
    return a.reported ?? (a.verdictBy === 'user' ? null : a.verdict);
  }

  /**
   * What a fix attempt was to handle, numbered from 1 as in its step message: the suggestions the user adopted, or the
   * findings of the review it goes on from followed by the disputed items the user had fixed (the last `ruled`).
   */
  private workflowFixItems(fix: WorkflowAttemptRecord): {
    items: string[];
    ruled: number;
    ruledAt: number[];
    instructionsAt: Map<number, string>;
    adopted: number;
    /** Per item: where it came from (the same for the same item in another fix), who raised it, and whether its words say so. */
    from: { key: string; raiser: string; tagged: boolean }[];
  } {
    const source = this.workflowSource(fix);
    const from = source.from;
    const by = fix.adopt?.length ? (fix.adoptFrom ? this.store.getWorkflowAttempt(fix.adoptFrom) : from) : undefined;
    const adoptedAt = by ? fix.adopt!.filter((i) => !!this.workflowReport(by)?.suggestions?.[i]) : [];
    const adopted = adoptedAt.map((i) => this.workflowReport(by!)!.suggestions![i]!);
    // A fix started by adopting goes on from the review the suggestions are in: its old findings were handled before.
    const src = from && !(fix.adopt?.length && by?.id === from.id) ? from : undefined;
    const report = src ? this.workflowReport(src) : null;
    const ruledNo = src ? (src.ruling ?? []).filter((n) => !!src.disputes?.find((d) => d.item === n)?.text) : [];
    const ruled = ruledNo.map((n) => src!.disputes!.find((d) => d.item === n)!.text);
    // The review's own findings only when it counts as needing a fix (a user's pass sends only the points ruled to fix).
    const findings = src?.verdict?.verdict === 'needs_fix' ? (report?.findings ?? []) : [];
    // After a parallel step whose reviews decide: the problems of each review that needs a fix, and the disputed points
    // the user had fixed, one list (with whose they are when there are several reviews).
    const joined = source.joined && this.workflowGated(source.joined) ? this.workflowJoinedReviews(source.joined).filter((r) => this.workflowNeedsFix(r)) : [];
    const merged: string[] = [];
    const mergedFrom: { key: string; raiser: string; tagged: boolean }[] = [];
    const mergedRuled: number[] = [];
    const instructionsAt = new Map<number, string>();
    for (const r of joined) {
      const several = joined.length > 1;
      const tag = (t: string) => (several ? `${t}（＠${this.handleOf(r.agentId)}）` : t);
      const raiser = this.handleOf(r.agentId);
      const own = r.verdict?.verdict === 'needs_fix' ? (this.workflowReport(r)?.findings ?? []) : [];
      own.forEach((t, i) => {
        merged.push(tag(t));
        mergedFrom.push({ key: `${r.id}:f${i}`, raiser, tagged: several });
      });
      for (const n of r.ruling ?? []) {
        const t = r.disputes?.find((d) => d.item === n)?.text;
        if (!t) continue;
        const index = findings.length + merged.length;
        mergedRuled.push(index);
        const instruction = r.rulingInstructions?.[n];
        if (instruction) instructionsAt.set(index, instruction);
        merged.push(tag(t));
        mergedFrom.push({ key: `${r.id}:d${n}`, raiser, tagged: several });
      }
    }
    const ruledAt = [...mergedRuled, ...ruled.map((_, i) => findings.length + merged.length + i)];
    ruledNo.forEach((n, i) => {
      const instruction = src?.rulingInstructions?.[n];
      if (instruction) instructionsAt.set(findings.length + merged.length + i, instruction);
    });
    const srcBy = src ? this.handleOf(src.agentId) : '';
    const origins = [
      ...findings.map((_, i) => ({ key: `${src!.id}:f${i}`, raiser: srcBy, tagged: false })),
      ...mergedFrom,
      ...ruledNo.map((n) => ({ key: `${src!.id}:d${n}`, raiser: srcBy, tagged: false })),
      ...adoptedAt.map((i) => ({ key: `${by!.id}:s${i}`, raiser: this.handleOf(by!.agentId), tagged: false })),
    ];
    return { items: [...findings, ...merged, ...ruled, ...adopted], ruled: ruledAt.length, ruledAt, instructionsAt, adopted: adopted.length, from: origins };
  }

  /**
   * Whether a decided review sends the work to a fix. After a ruling on disputes: the items the user had fixed, or the
   * review's own findings (a review that only held disputed points the user dropped leaves nothing to fix).
   */
  private workflowNeedsFix(review: WorkflowAttemptRecord): boolean {
    const needsFix = review.verdict?.verdict === 'needs_fix';
    if (!review.disputes?.length) return needsFix;
    return !!review.ruling?.length || (needsFix && !!this.workflowReport(review)?.findings.length);
  }

  /** The brief of a build or fix attempt, once its turn has ended normally (one left before an interruption is not used). */
  private workflowBriefOf(a: WorkflowAttemptRecord | undefined): WorkflowBrief | null {
    return a?.state === 'completed' ? (a.brief ?? null) : null;
  }

  /** The items of the fix a review checks that the fixer disputed or did in part (what `upheld` may name). */
  private workflowContested(review: WorkflowAttemptRecord): number[] {
    const fixed = this.workflowFixedBy(review);
    return fixed ? [...fixed.responses.values()].filter((r) => r.stance !== 'fixed').map((r) => r.item) : [];
  }

  /**
   * Items of a fix the fixer disputed (or did in part) that this review after it still holds (the member's own report,
   * from a turn that ended normally, also when the user then gave the verdict).
   */
  private workflowDisputes(review: WorkflowAttemptRecord): WorkflowDispute[] {
    const upheld = review.state === 'completed' ? (this.workflowReport(review)?.upheld ?? []) : [];
    const fixed = upheld.length ? this.workflowFixedBy(review) : null;
    if (!fixed) return [];
    const out: WorkflowDispute[] = [];
    for (const u of upheld) {
      const r = fixed.responses.get(u.item);
      const text = fixed.items[u.item - 1];
      if (!text || !r || r.stance === 'fixed') continue;
      const instruction = fixed.instructions[u.item - 1];
      out.push({ item: u.item, text, stance: r.stance, fixer: r.note, reviewer: u.reason, ...(instruction && { instruction }) });
    }
    return out;
  }

  /**
   * Goes from an ended attempt to the next step (null: the run is done). Holds before going past a limit. `adopt`: the
   * suggestions of `from` the new (fix) step is to make. `first`: the user's decision that leads here, written in the
   * same transaction (a restart never finds the decision without its step).
   */
  private workflowGo(
    runId: string,
    from: WorkflowAttemptRecord,
    nextKey: string | null,
    newRound: boolean,
    opts: { adopt?: number[]; adoptFrom?: string; first?: () => void } = {},
  ): void {
    const run = this.store.getWorkflowRun(runId)!;
    // The line `from` is on (an ended run going on again, after `adopt`: the main line).
    const line: WorkflowCursor = this.workflowLine(run, from.id) ?? { branch: null, stepKey: run.stepKey, attemptId: run.attemptId ?? from.id, round: run.round, hold: null };
    if (nextKey === null) {
      if (line.branch !== null) return this.workflowBranchEnd(runId, line.branch, opts.first);
      this.store.transaction(() => {
        opts.first?.();
        this.store.updateWorkflowRun(runId, { state: 'finished', hold: null, branches: [] });
      });
      this.publishWorkflow(runId);
      return;
    }
    const step = stepOf(run.def, nextKey);
    const round = line.round + (newRound ? 1 : 0);
    // Suggestions the user adopted go on until a task step makes them.
    const carry = opts.adopt?.length ? { adopt: opts.adopt, adoptFrom: opts.adoptFrom } : this.workflowPendingAdopt(from);
    const adopt = carry?.adopt;
    const adoptNote = carry ? { adopt: carry.adopt, ...(carry.adoptFrom ? { adoptFrom: carry.adoptFrom } : {}) } : null;
    if (step.kind === 'parallel') {
      if (!this.roundsOver(run, round) && !adopt?.length) return this.workflowFork(runId, from, step, round, opts.first);
      // Held at the round limit before any branch starts (or carrying adopted suggestions): the step's own attempt first.
      const pid = randomUUID();
      const n = this.store.workflowAttempts(runId).filter((a) => a.stepKey === step.key && a.round === round).length + 1;
      const hold = this.roundsOver(run, round);
      this.store.transaction(() => {
        opts.first?.();
        this.store.insertWorkflowAttempt({ id: pid, runId, stepKey: step.key, round, n, agentId: '', readOnly: false, fromAttemptId: from.id });
        if (adoptNote) this.store.updateWorkflowAttempt(pid, adoptNote);
        this.store.updateWorkflowRun(runId, { stepKey: step.key, attemptId: pid, round, hold: hold ? { reason: 'roundLimit', attemptId: pid } : null });
      });
      if (!hold) return this.workflowFork(runId, from, step, round, undefined, this.store.getWorkflowAttempt(pid)!);
      this.publishWorkflow(runId);
      return;
    }
    const wait = step.kind === 'wait';
    const agent = wait ? undefined : this.store.getAgent(run.bindings[step.role]!);
    // Filled before the step is written: the attempt it goes on from counts as taken already.
    const note = wait ? redactText(this.workflowFill(run, step.prompt, this.languageOf('', run.roomId), from.id)) : undefined;
    const n = this.store.workflowAttempts(runId).filter((a) => a.stepKey === step.key && a.round === round).length + 1;
    const id = randomUUID();
    const hold = this.workflowGate(run, step, round, wait ? '' : run.bindings[step.role]!, null);
    this.store.transaction(() => {
      opts.first?.();
      this.store.insertWorkflowAttempt({
        id,
        runId,
        stepKey: step.key,
        round,
        n,
        agentId: wait ? '' : run.bindings[step.role]!,
        readOnly: agent ? this.stepReadOnly(step, agent) : false,
        fromAttemptId: from.id,
      });
      if (adoptNote) this.store.updateWorkflowAttempt(id, adoptNote);
      if (note) this.store.updateWorkflowAttempt(id, { note });
      this.setWorkflowLine(runId, line.branch, { stepKey: step.key, attemptId: id, round, hold: hold ? { reason: hold, attemptId: id } : null });
    });
    this.publishWorkflow(runId);
    if (!hold) void this.sendWorkflowAttempt(id);
  }

  private static readonly GATES = ['roundLimit', 'turnLimit', 'member', 'approval', 'wait'] as const;

  /** Past the repair round limit (none once the user lifted it for this run on its card). */
  private roundsOver(run: WorkflowRunRecord, round: number): boolean {
    return !run.noRoundLimit && round > run.def.maxRounds;
  }

  /** At the turn limit with `used` turns counted (none once the user lifted it for this run on its card). */
  private turnsOver(run: WorkflowRunRecord, used: number): boolean {
    return !run.noTurnLimit && used >= run.def.maxTurns + run.extraTurns;
  }

  /** The first check a step fails before it goes out, after the one the user has just approved (`after`). */
  private workflowGate(
    run: WorkflowRunRecord,
    step: WorkflowStepDef,
    round: number,
    agentId: string,
    after: WorkflowHoldReason | null,
    att?: WorkflowAttemptRecord,
  ): WorkflowHoldReason | null {
    const agent = this.store.getAgent(agentId);
    // A wait step takes no turn and has no member: it only waits for the user (past the round limit first).
    const wait = step.kind === 'wait';
    const fails: Record<(typeof Core.GATES)[number], boolean> = {
      roundLimit: this.roundsOver(run, round),
      turnLimit: !wait && !att?.pastTurnLimit && this.turnsOver(run, run.turnsUsed + this.workflowReserved(run.id, att?.id)),
      member: !wait && (!agent || !!agent.deletedAt || !this.store.isMember(run.roomId, agentId)),
      approval: !wait && !!step.confirmBefore && !att?.confirmed,
      wait,
    };
    const from = after ? Core.GATES.indexOf(after as (typeof Core.GATES)[number]) + 1 : 0;
    return Core.GATES.slice(from).find((g) => fails[g]) ?? null;
  }

  private readonly sendingAttempts = new Set<string>();

  /** Sends a pending attempt's step message to its member (the package is built first, so this is async). */
  private async sendWorkflowAttempt(attemptId: string): Promise<void> {
    if (this.sendingAttempts.has(attemptId)) return;
    this.sendingAttempts.add(attemptId);
    try {
      // After the delivery that ended the previous step has been fully written (its turn's last messages included).
      await new Promise((r) => setImmediate(r));
      const ready = () => {
        const att = this.store.getWorkflowAttempt(attemptId);
        const run = att && this.store.getWorkflowRun(att.runId);
        const line = run && this.workflowLine(run, attemptId);
        return att?.state === 'pending' && run?.state === 'running' && line && !line.hold ? { att, run, line } : null;
      };
      const r = ready();
      if (!r) return;
      const { att, run, line } = r;
      const agent = this.store.getAgent(att.agentId);
      if (!agent || agent.deletedAt || !this.store.isMember(run.roomId, agent.id)) {
        this.setWorkflowLine(run.id, line.branch, { hold: { reason: 'member', attemptId: att.id } });
        this.publishWorkflow(run.id);
        return;
      }
      const step = stepOf(run.def, att.stepKey);
      const pkg = await this.workflowPackage(run, att, step, agent);
      const body = `@${agent.handle} ${this.workflowFill(run, step.prompt, this.languageOf(agent.id, run.roomId))}`;
      let sent: Message | null = null;
      try {
        sent = this.store.insertMessage({
          roomId: run.roomId,
          kind: 'chat',
          senderKind: 'system',
          senderId: 'workflow',
          body: redactText(body),
          status: 'complete',
          mentions: [agent.handle],
          replyTo: run.messageId,
          clientMessageId: `wf:${att.id}`,
          meta: {
            type: 'workflowStep',
            runId: run.id,
            attemptId: att.id,
            stepKey: step.key,
            stepName: step.name,
            round: att.round,
            toAgentId: agent.id,
            readOnly: att.readOnly,
            package: pkg,
          },
          // Paused, cancelled or answered while the package was built: nothing is sent.
          within: (messageId) => {
            if (!ready()) throw new WorkflowSendSkipped();
            // Rebound while the package was built: this one is for the member it was built for; build it again.
            const now = this.store.getWorkflowAttempt(att.id)!;
            if (now.agentId !== att.agentId || now.readOnly !== att.readOnly) throw new WorkflowRebound();
            // The limit counts what is stored now: of branches sent at once, the ones past it wait for the user.
            const used = this.store.getWorkflowRun(run.id)!;
            if (!now.pastTurnLimit && this.turnsOver(used, used.turnsUsed + this.workflowReserved(run.id, att.id))) throw new WorkflowTurnLimit();
            this.store.updateWorkflowAttempt(att.id, { state: 'running', messageId });
            // Branches send at the same time: count from what is stored now.
            this.store.updateWorkflowRun(run.id, { turnsUsed: this.store.getWorkflowRun(run.id)!.turnsUsed + 1 });
          },
        });
      } catch (err) {
        if (err instanceof WorkflowSendSkipped) return;
        if (err instanceof WorkflowRebound) {
          // After this send has let go of the attempt.
          setImmediate(() => void this.sendWorkflowAttempt(attemptId));
          return;
        }
        if (err instanceof WorkflowTurnLimit) {
          this.setWorkflowLine(run.id, line.branch, { hold: { reason: 'turnLimit', attemptId: att.id } });
          this.publishWorkflow(run.id);
          return;
        }
        throw err;
      }
      this.bus.publish({ type: 'message.created', message: sent });
      this.deliver(sent, [agent], 'user', 0);
      this.publishWorkflow(run.id);
    } catch (err) {
      console.warn(`workflow step not sent: ${errorText(err)}`);
      // Not sent: the step fails and holds for the user (retry on the card) instead of showing as running.
      try {
        const att = this.store.getWorkflowAttempt(attemptId);
        const run = att && this.store.getWorkflowRun(att.runId);
        const line = run && this.workflowLine(run, attemptId);
        if (att?.state === 'pending' && run && line && !line.hold) {
          this.store.transaction(() => {
            this.store.updateWorkflowAttempt(attemptId, { state: 'failed', endedAt: new Date().toISOString() });
            this.setWorkflowLine(run.id, line.branch, { hold: { reason: 'outcome', attemptId } });
          });
          this.publishWorkflow(run.id);
        }
      } catch (e) {
        console.warn(`workflow step not held: ${errorText(e)}`);
      }
    } finally {
      this.sendingAttempts.delete(attemptId);
    }
  }

  /** The handoff package of the turn of `from` (a member attempt) for the member of `step`. */
  private async workflowPrevious(
    run: WorkflowRunRecord,
    from: WorkflowAttemptRecord,
    step: WorkflowStepDef,
    att: WorkflowAttemptRecord,
    to: Agent,
    lang: AgentLanguage,
    blind: boolean,
  ): Promise<string> {
    const reply = from.messageId ? (this.store.messageDeliveries(from.messageId).find((d) => d.agentId === from.agentId)?.replyMessageId ?? null) : null;
    try {
      if (!reply) throw new Error('no reply');
      const src = this.handoffSource(run.roomId, reply, 0, true);
      const dir = this.sourceDir(src);
      return buildHandoffPackage({
        lang,
        mode: step.kind === 'review' ? 'review' : 'takeover',
        readOnly: att.readOnly,
        instruction: false,
        blind,
        from: src.from,
        to,
        seq: src.msg.seq,
        outcome: src.outcome,
        triggers: [],
        turn: src.turn,
        fromWorkspace: dir ?? null,
        ...(dir === undefined ? { fromWorkspaceUnknown: true } : {}),
        toWorkspace: this.memberDir(to, run.roomId),
        git: await gitSnapshot(dir ?? null),
        text: (m) => messageText(m, lang),
        label: (m) => senderLabel(m, (id) => this.store.getAgent(id), lang),
        attachments: () => [],
      });
    } catch {
      return renderNotice(L('（上一步的回合没有留下回复记录）', '(The previous step’s turn left no reply.)'), lang);
    }
  }

  /** The task, the turn this step goes on from (as a handoff package) and, for a fix, the findings. */
  private async workflowPackage(run: WorkflowRunRecord, att: WorkflowAttemptRecord, step: WorkflowStepDef, to: Agent): Promise<string> {
    const lang = this.languageOf(to.id, run.roomId);
    const taskMsg = this.store.getMessage(run.messageId);
    // Past waits (and, for a branch's first step, its parallel step): one member's turn, or every branch of a parallel step.
    const source = this.workflowSource(att);
    const direct = source.joined;
    const joined = direct ? stepOf(run.def, direct.stepKey) : undefined;
    const from = source.from;
    const blind = step.kind === 'review' && !!step.blind;
    let previous: string | null = null;
    if (joined) {
      const zh = lang === 'zh';
      const attempts = this.store.workflowAttempts(run.id);
      const parts: string[] = [];
      for (const b of joined.branches ?? []) {
        const keys = new Set(b.steps.map((s) => s.key));
        const last = [...attempts].reverse().find((a) => keys.has(a.stepKey) && a.agentId && a.messageId && a.createdAt >= direct!.createdAt);
        const body = last ? await this.workflowPrevious(run, last, step, att, to, lang, blind) : null;
        parts.push(zh ? `—— 分支「${b.name}」——` : `—— Branch "${b.name}" ——`, body ?? (zh ? '（这条分支没有成员回合）' : '(No member turn in this branch.)'));
      }
      previous = parts.join('\n\n');
    } else if (from?.messageId) {
      previous = await this.workflowPrevious(run, from, step, att, to, lang, blind);
    } else {
      // Nothing before it (an audit of work already there): where that work is, the chat's project folder, so members
      // working in folders of their own read the same thing.
      const dir = this.store.getRoom(run.roomId)?.projectDir ?? null;
      if (dir) {
        const zh = lang === 'zh';
        const own = this.memberDir(to, run.roomId);
        const same = own !== null && sameFolder(own, dir);
        const git = await gitSnapshot(dir);
        previous = [
          zh
            ? `群的项目目录：${dir}${same ? '（与你的工作目录相同）' : '（与你的工作目录不同：任务说的改动在这里，请到这里读取）'}`
            : `The chat's project folder: ${dir}${same ? ' (your working folder)' : ' (not your working folder: the changes the task names are here; read them here)'}`,
          ...(git
            ? [
                zh ? `Git：HEAD ${git.head}，当前状态：` : `Git: HEAD ${git.head}; state now:`,
                '```',
                git.status.trim() || (zh ? '（没有未提交的改动）' : '(no uncommitted changes)'),
                ...(git.diffStat ? ['', git.diffStat.trim()] : []),
                '```',
              ]
            : []),
        ].join('\n');
      }
    }
    // A fix goes on from the review that sent the work back; suggestions the user adopted come with it (from the review
    // they were given in, also across waits, reviews and parallel steps in between).
    const adoptedHere = !!att.adopt?.length && (!att.adoptFrom || att.adoptFrom === from?.id);
    // The review (or the reviews of a deciding parallel step) that sent this step its work; one of them is told as one.
    const raised = step.kind === 'task' && !adoptedHere ? this.workflowRaisedBy(att) : [];
    const reviewFrom = raised.length === 1 ? raised[0] : undefined;
    const adoptBy = step.kind === 'task' && att.adopt?.length ? (att.adoptFrom ? this.store.getWorkflowAttempt(att.adoptFrom) : from) : undefined;
    const joinedReviews = raised.length > 1 ? raised : [];
    const fixItems = reviewFrom || adoptBy || joinedReviews.length ? this.workflowFixItems(att) : null;
    const fixFrom = reviewFrom ?? joinedReviews[0] ?? adoptBy;
    const joinedReport: WorkflowVerdict | null = joinedReviews.length
      ? {
          verdict: 'needs_fix',
          summary: joinedReviews
            .map((r) => {
              const own = this.workflowReport(r)?.verdict;
              const v = (x: WorkflowVerdict['verdict']) => saidVerdict(x, lang);
              const who =
                lang === 'zh'
                  ? r.verdictBy === 'user'
                    ? `${own ? `自己报：${v(own)}；` : '没有报结论；'}用户在卡片上判定：${v(r.verdict!.verdict)}`
                    : `自己报：${v(own ?? 'needs_fix')}`
                  : r.verdictBy === 'user'
                    ? `${own ? `own verdict: ${v(own)}; ` : 'no verdict of its own; '}the user decided on the card: ${v(r.verdict!.verdict)}`
                    : `own verdict: ${v(own ?? 'needs_fix')}`;
              const sum = this.workflowReport(r)?.summary ?? '';
              return lang === 'zh' ? `＠${this.handleOf(r.agentId)}（${who}）：${sum}` : `＠${this.handleOf(r.agentId)} (${who}): ${sum}`;
            })
            .join('\n'),
          findings: [],
        }
      : null;
    // A review after a fix (or a parallel step of fixes) checks what it was to handle, with how each fixer answered,
    // named by who raised the items (the reviews that found them, or who gave the adopted suggestions).
    const fixedBy = step.kind === 'review' ? this.workflowFixedBy(att, blind, lang) : null;
    const raisedLabel = fixedBy?.raisedBy ?? '';
    const checklist =
      fixedBy && raisedLabel
        ? {
            reviewer: raisedLabel,
            adopted: fixedBy.adopted > 0 && fixedBy.adopted === fixedBy.items.length,
            items: fixedBy.items.map((text, i) => ({ text, instruction: fixedBy.instructions[i], response: fixedBy.responses.get(i + 1) ?? null })),
          }
        : null;
    // The step after this one: in a branch that ends here, the one after its parallel step (a review after parallel
    // fixes asks each fixer for its brief too).
    const enclosing = run.def.steps.find((x) => x.branches?.some((b) => b.steps.some((y) => y.key === step.key)));
    const afterKey = step.kind === 'task' ? (step.next ?? (enclosing ? enclosing.next : null)) : null;
    const next = afterKey ? stepOf(run.def, afterKey) : null;
    const caps = this.registry.get(to.runtimeKind)?.describe().capabilities;
    const teamTools = !!caps?.teamMcp && (this.teamBaseUrl !== null || to.runtimeKind === 'chat') && !this.isRestricted(to);
    return buildStepPackage({
      lang,
      def: run.def,
      step,
      round: att.round,
      task: taskMsg ? messageText(taskMsg, lang) : '',
      taskSeq: taskMsg?.seq ?? 0,
      attachments: taskMsg ? (taskMsg.attachments ?? []).map((a) => (this.files ? `${a.name} — ${this.files.pathFor(taskMsg.roomId, a.id, a.name)}` : a.name)) : [],
      // The findings are the reviewer's, also when the user decided the review needs a fix.
      fix:
        fixFrom && fixItems
          ? {
              reviewer: joinedReviews.length ? joinedReviews.map((r) => `@${this.handleOf(r.agentId)}`).join('、') : `@${this.handleOf(fixFrom.agentId)}`,
              // Several reviews: each one's own verdict and who decided it are in the summary lines.
              decidedBy: reviewFrom ? (reviewFrom.verdictBy === 'user' ? 'user' : 'agent') : joinedReviews.length ? 'agent' : 'user',
              decided: reviewFrom?.verdict?.verdict ?? (joinedReviews.length ? 'needs_fix' : null),
              reported: reviewFrom ? this.workflowReport(reviewFrom) : joinedReport,
              review: !!reviewFrom || joinedReviews.length > 0,
              adoptedBy: adoptBy ? `@${this.handleOf(adoptBy.agentId)}` : '',
              adopted: fixItems.adopted,
              items: fixItems.items,
              ruled: fixItems.ruled,
              ruledAt: fixItems.ruledAt,
              instructionsAt: fixItems.instructionsAt,
            }
          : null,
      checklist,
      previous,
      brief: step.kind === 'review' && from && stepOf(run.def, from.stepKey).kind === 'task' ? this.workflowBriefOf(from) : null,
      blind,
      briefWanted: teamTools && next?.kind === 'review',
      readOnly: att.readOnly,
      // A restricted member has the read-only Team tools only: the user gives its verdict on the card.
      teamTools,
    });
  }

  /** A step message's delivery ended: records how, then moves the run on. */
  private workflowDeliveryEnded(d: DeliveryInfo): void {
    try {
      this.settleWorkflowAttempt(d);
    } catch (err) {
      console.warn(`workflow not moved on: ${errorText(err)}`);
    }
  }

  private settleWorkflowAttempt(d: DeliveryInfo): void {
    const meta = this.store.getMessage(d.messageId)?.meta;
    if (meta?.type !== 'workflowStep' || meta.toAgentId !== d.agentId) return;
    const att = this.store.getWorkflowAttempt(meta.attemptId);
    if (!att || att.state !== 'running') return;
    const state: WorkflowAttemptState = d.state === 'completed' ? 'completed' : d.state === 'unknown' ? 'unknown' : d.state === 'interrupted' ? 'interrupted' : 'failed';
    this.store.updateWorkflowAttempt(att.id, { state, endedAt: new Date().toISOString() });
    this.publishWorkflow(att.runId);
    this.workflowStep(att.runId);
  }

  /**
   * At start: attempts whose step message ended while the app was down (or was written without its delivery) are
   * settled, and every running run is moved on. An outcome the app does not know holds the run for the user.
   */
  private recoverWorkflows(): void {
    for (const run of this.store.workflowRunsToRecover()) {
      for (const att of this.store.workflowAttempts(run.id)) {
        if (att.state !== 'running' || !att.messageId) continue;
        const msg = this.store.getMessage(att.messageId);
        const d = this.store.messageDeliveries(att.messageId).find((x) => x.agentId === att.agentId);
        if (!d) {
          const agent = this.store.getAgent(att.agentId);
          if (msg && agent && !agent.deletedAt && this.store.isMember(run.roomId, agent.id)) this.deliver(msg, [agent], 'user', 0);
          else this.store.updateWorkflowAttempt(att.id, { state: 'failed', endedAt: new Date().toISOString() });
          continue;
        }
        if (isTerminal(d.state)) this.workflowDeliveryEnded(d);
      }
      this.publishWorkflow(run.id);
      this.workflowStep(run.id);
    }
    // A run that ended while its card was being written (the card is updated after the run).
    for (const runId of this.store.workflowRunIds()) {
      const run = this.store.getWorkflowRun(runId)!;
      const card = this.store.getMessage(run.messageId)?.meta;
      if (card?.type === 'workflow' && JSON.stringify(card.run) !== JSON.stringify(this.workflowView(runId))) this.publishWorkflow(runId);
    }
  }

  /** What the user does on the run card (see WorkflowAction). */
  workflowAction(runId: string, req: WorkflowActionRequest): WorkflowRun {
    const run = this.store.getWorkflowRun(runId);
    if (!run) throw new CoreError(404, L('找不到这个工作流', 'This workflow was not found'));
    const stale = () => new CoreError(409, L('工作流的状态已经变化，请看卡片上的最新状态', 'The workflow has moved on; see the card for where it is now'));
    const over = run.state === 'finished' || run.state === 'cancelled';
    switch (req.action) {
      case 'pause':
        if (run.state !== 'running') throw stale();
        this.store.updateWorkflowRun(runId, { state: 'paused' });
        return this.publishWorkflow(runId);
      case 'resume':
        if (run.state !== 'paused') throw stale();
        this.store.updateWorkflowRun(runId, { state: 'running' });
        this.publishWorkflow(runId);
        for (const a of this.store.workflowAttempts(runId)) {
          const d = a.state === 'running' && a.messageId ? this.store.messageDeliveries(a.messageId).find((x) => x.agentId === a.agentId) : undefined;
          if (d?.state === 'queued' && !this.lane(d.agentId, d.roomId).queue.some((x) => x.id === d.id)) this.enqueue(d);
        }
        this.workflowStep(runId);
        return this.workflowView(runId);
      case 'cancel': {
        if (over) throw stale();
        // A dispatched turn may finish. Cancel steps still awaiting dispatch, including those already in the queue.
        const withdrawn: DeliveryInfo[] = [];
        this.store.transaction(() => {
          const endedAt = new Date().toISOString();
          for (const attempt of this.store.workflowAttempts(runId)) {
            // Not sent yet, or a parallel step waiting on its branches (no message of its own).
            if (attempt.state === 'pending' || (attempt.state === 'running' && !attempt.messageId)) {
              this.store.updateWorkflowAttempt(attempt.id, { state: 'skipped', endedAt });
              continue;
            }
            if (attempt.state !== 'running' || !attempt.messageId) continue;
            const delivery = this.store.messageDeliveries(attempt.messageId).find((d) => d.agentId === attempt.agentId);
            if (!delivery || (delivery.state !== 'queued' && delivery.state !== 'held')) continue;
            withdrawn.push(this.store.updateDelivery(delivery.id, {
              state: 'interrupted',
              error: L('工作流已取消，此步骤未派发', 'The workflow was cancelled before this step was dispatched'),
              stamp: 'finished',
            }));
            this.store.updateWorkflowAttempt(attempt.id, { state: 'skipped', endedAt });
          }
          this.store.updateWorkflowRun(runId, { state: 'cancelled', hold: null, branches: [] });
        });
        for (const delivery of withdrawn) {
          this.publishDelivery(delivery);
          this.dropWithdrawn(delivery.agentId, delivery.roomId);
        }
        return this.publishWorkflow(runId);
      }
      case 'rebind':
        return this.workflowRebind(run, req.role, req.agentId, req.bindingsRevision, stale);
      case 'adopt': {
        // Suggestions of a review sent to a new fix round, once the run has passed and ended.
        const att = req.attemptId ? this.store.getWorkflowAttempt(req.attemptId) : undefined;
        if (run.state !== 'finished' || !att || att.runId !== runId) throw stale();
        const step = stepOf(run.def, att.stepKey);
        const all = this.workflowReport(att)?.suggestions ?? [];
        const picked = [...new Set(req.suggestions ?? [])].filter((i) => i < all.length && !att.adopted?.includes(i)).sort((x, y) => x - y);
        // A branch's review: the branch has ended with its parallel step, so there is no line to send the fix on.
        if (step.kind !== 'review' || !step.onNeedsFix || !picked.length || allSteps(run.def).find((x) => x.step.key === step.key)?.branch) throw stale();
        this.workflowGo(runId, att, step.onNeedsFix, true, {
          adopt: picked,
          adoptFrom: att.id,
          first: () => {
            this.store.updateWorkflowAttempt(att.id, { adopted: [...(att.adopted ?? []), ...picked].sort((x, y) => x - y) });
            this.store.updateWorkflowRun(runId, { state: 'running', hold: null });
          },
        });
        return this.workflowView(runId);
      }
    }
    // The rest answer the hold the card showed.
    const line = req.attemptId && !over ? this.workflowLine(run, req.attemptId) : undefined;
    if (!line?.hold || line.hold.attemptId !== req.attemptId || line.hold.reason !== req.reason) throw stale();
    const att = this.store.getWorkflowAttempt(line.attemptId)!;
    const step = stepOf(run.def, att.stepKey);
    const reason = line.hold.reason;
    if (req.action === 'approve') {
      if (att.state !== 'pending' || !['approval', 'roundLimit', 'turnLimit', 'member', 'wait'].includes(reason)) throw stale();
      if (req.unlimited) {
        if (reason !== 'roundLimit' && reason !== 'turnLimit') throw stale();
        return this.workflowLiftLimit(runId, reason);
      }
      if (step.kind === 'wait') {
        const next = this.workflowGate(run, step, att.round, '', reason);
        if (next) {
          this.setWorkflowLine(runId, line.branch, { hold: { reason: next, attemptId: att.id } });
          return this.publishWorkflow(runId);
        }
        // The user goes on: the wait is done, with the step after it.
        this.workflowWaitDone(runId, att.id, true);
        return this.workflowView(runId);
      }
      if (step.kind === 'parallel') {
        // Let past the round limit: the branches start now.
        this.setWorkflowLine(runId, null, { hold: null });
        this.workflowFork(runId, this.store.getWorkflowAttempt(att.fromAttemptId ?? '') ?? null, step, att.round, undefined, att);
        return this.workflowView(runId);
      }
      if (reason === 'turnLimit' && req.turns) {
        // Once per allowance the card showed: a repeated request (the same hold can come back) adds nothing. The run's
        // allowance goes up whichever line it is asked from; each line then goes through its own checks (member…).
        if (req.expectedTurnsAllowed !== run.def.maxTurns + run.extraTurns) throw stale();
        return this.workflowMoreTurns(runId, req.turns);
      }
      const agent = this.store.getAgent(att.agentId);
      if (!agent || agent.deletedAt || !this.store.isMember(run.roomId, agent.id)) {
        throw new CoreError(409, L('@{handle} 已不在本群', '@{handle} is no longer in this chat', { handle: this.handleOf(att.agentId) }));
      }
      // What the user lets through is kept on the attempt: a later hold of it does not ask again.
      const let_ = reason === 'turnLimit' ? { pastTurnLimit: true } : reason === 'approval' ? { confirmed: true } : {};
      const next = this.workflowGate(run, step, att.round, att.agentId, reason, { ...att, ...let_ });
      this.store.transaction(() => {
        if (Object.keys(let_).length) this.store.updateWorkflowAttempt(att.id, let_);
        // One turn more for this attempt, counted in the allowance: other lines cannot take it, whatever goes out first
        // (none needed once the turn limit is lifted for this run).
        const cur = this.store.getWorkflowRun(runId)!;
        if (reason === 'turnLimit' && !cur.noTurnLimit) {
          const allowed = Math.max(cur.def.maxTurns + cur.extraTurns, cur.turnsUsed + this.workflowReserved(runId, att.id)) + 1;
          this.store.updateWorkflowRun(runId, { extraTurns: allowed - cur.def.maxTurns });
        }
        this.setWorkflowLine(runId, line.branch, { hold: next ? { reason: next, attemptId: att.id } : null });
      });
      this.publishWorkflow(runId);
      if (!next) void this.sendWorkflowAttempt(att.id);
      return this.workflowView(runId);
    }
    if (reason === 'dispute') {
      if (req.action !== 'accept' || step.kind !== 'review' || !att.disputes?.length || att.ruling) throw stale();
      const selected = new Set(req.fix ?? []);
      const disputed = new Set(att.disputes.map((d) => d.item));
      const rulingInstructions: Record<number, string> = {};
      const instructions = req.instructions ?? [];
      if ((!req.fix && !instructions.length) || [...selected].some((n) => !disputed.has(n))) {
        throw new CoreError(400, L('请逐条裁决分歧', 'Decide each disputed item'));
      }
      for (const { item, text } of instructions) {
        if (!disputed.has(item) || selected.has(item) || !text.trim()) {
          throw new CoreError(400, L('请为有分歧的条目填写一条处理意见', 'Enter one instruction for each disputed item you choose to handle yourself'));
        }
        selected.add(item);
        rulingInstructions[item] = redactText(text.trim());
      }
      const ruling = [...selected].sort((x, y) => x - y);
      const fix = this.workflowNeedsFix({ ...att, ruling });
      this.workflowGo(runId, att, fix ? (step.onNeedsFix ?? null) : (step.onPass ?? null), fix, {
        first: () => {
          this.store.updateWorkflowAttempt(att.id, { ruling, ...(instructions.length && { rulingInstructions }) });
          this.setWorkflowLine(runId, line.branch, { hold: null });
        },
      });
      return this.workflowView(runId);
    }
    if (att.state === 'pending' || att.state === 'running' || !['outcome', 'noVerdict', 'blocked', 'needsFix'].includes(reason)) throw stale();
    if (req.action === 'retry') {
      const id = randomUUID();
      // The member the role is bound to now (the user may have given the role to another member meanwhile).
      const agentId = run.bindings[step.role] ?? att.agentId;
      const agent = this.store.getAgent(agentId);
      if (!agent || agent.deletedAt || !this.store.isMember(run.roomId, agent.id)) {
        throw new CoreError(409, L('@{handle} 已不在本群', '@{handle} is no longer in this chat', { handle: this.handleOf(agentId) }));
      }
      const n = this.store.workflowAttempts(runId).filter((a) => a.stepKey === att.stepKey && a.round === att.round).length + 1;
      const overTurns = this.turnsOver(run, run.turnsUsed);
      this.store.transaction(() => {
        this.store.insertWorkflowAttempt({ id, runId, stepKey: att.stepKey, round: att.round, n, agentId, readOnly: this.stepReadOnly(step, agent), fromAttemptId: att.fromAttemptId });
        // The same step again: a fix of adopted suggestions makes the same ones.
        if (att.adopt?.length) this.store.updateWorkflowAttempt(id, { adopt: att.adopt, ...(att.adoptFrom ? { adoptFrom: att.adoptFrom } : {}) });
        this.setWorkflowLine(runId, line.branch, { attemptId: id, hold: overTurns ? { reason: 'turnLimit', attemptId: id } : null });
      });
      this.publishWorkflow(runId);
      if (!overTurns) void this.sendWorkflowAttempt(id);
      return this.workflowView(runId);
    }
    if (req.action !== 'accept') throw new CoreError(400, 'unknown action');
    // Counted as done by the user: a review needs a verdict (the user's, else the one the member reported).
    if (step.kind === 'review') {
      const verdict = req.verdict ?? (att.verdict?.verdict === 'pass' || att.verdict?.verdict === 'needs_fix' ? att.verdict.verdict : undefined);
      if (!verdict) throw new CoreError(400, L('请选择算通过还是算需修复', 'Choose whether it counts as passed or as needing a fix'));
      // The decision is the user's (the run held for it); what the member said stays in `reported`.
      const decided: WorkflowAttemptRecord = { ...att, verdict: { verdict, summary: '', findings: [] }, verdictBy: 'user' };
      // Disputed points the member still held are ruled on next, item by item.
      const disputes = att.ruling ? [] : this.workflowDisputes(decided);
      if (disputes.length) {
        this.store.transaction(() => {
          this.store.updateWorkflowAttempt(att.id, { verdict: decided.verdict, verdictBy: 'user', disputes });
          this.setWorkflowLine(runId, line.branch, { hold: { reason: 'dispute', attemptId: att.id } });
        });
        return this.publishWorkflow(runId);
      }
      this.workflowGo(runId, decided, verdict === 'pass' ? (step.onPass ?? null) : (step.onNeedsFix ?? null), verdict === 'needs_fix', {
        first: () => {
          this.store.updateWorkflowAttempt(att.id, { verdict: decided.verdict, verdictBy: 'user' });
          this.setWorkflowLine(runId, line.branch, { hold: null });
        },
      });
      return this.workflowView(runId);
    }
    this.workflowGo(runId, att, step.next ?? null, false, { first: () => this.setWorkflowLine(runId, line.branch, { hold: null }) });
    return this.workflowView(runId);
  }

  /**
   * The user lets a run take `turns` more turns from now: every line held at the turn limit goes on (each through its
   * next check: member, approval).
   */
  private workflowMoreTurns(runId: string, turns: number): WorkflowRun {
    const run = this.store.getWorkflowRun(runId)!;
    const allowed = Math.max(run.def.maxTurns + run.extraTurns, run.turnsUsed + this.workflowReserved(runId)) + turns;
    const extraTurns = allowed - run.def.maxTurns;
    const after = { ...run, extraTurns };
    const go: string[] = [];
    this.store.transaction(() => {
      this.store.updateWorkflowRun(runId, { extraTurns });
      for (const line of this.workflowLines(after)) {
        if (line.hold?.reason !== 'turnLimit') continue;
        const att = this.store.getWorkflowAttempt(line.attemptId)!;
        const next = this.workflowGate(this.store.getWorkflowRun(runId)!, stepOf(run.def, att.stepKey), att.round, att.agentId, 'roundLimit', att);
        this.setWorkflowLine(runId, line.branch, { hold: next ? { reason: next, attemptId: att.id } : null });
        if (!next) go.push(att.id);
      }
    });
    this.publishWorkflow(runId);
    for (const id of go) void this.sendWorkflowAttempt(id);
    return this.workflowView(runId);
  }

  /**
   * "No limit this time" on the card (#18209): this run goes past the repair round limit or the turn limit from now on
   * (the template keeps its own), and every line held at it goes on through its other checks.
   */
  private workflowLiftLimit(runId: string, reason: 'roundLimit' | 'turnLimit'): WorkflowRun {
    this.store.updateWorkflowRun(runId, reason === 'roundLimit' ? { noRoundLimit: true } : { noTurnLimit: true });
    for (const line of this.workflowLines(this.store.getWorkflowRun(runId)!)) {
      if (line.hold?.reason !== reason) continue;
      try {
        this.workflowAction(runId, { action: 'approve', attemptId: line.hold.attemptId, reason });
      } catch (e) {
        // A line that moved on meanwhile (another one going on changed it): nothing more to let through there.
        if (!(e instanceof CoreError && e.status === 409)) throw e;
      }
    }
    return this.publishWorkflow(runId);
  }

  /** Turns already given to attempts the user let past the turn limit that have not gone out yet (`except`: not this one). */
  private workflowReserved(runId: string, except?: string): number {
    return this.store.workflowAttempts(runId).filter((a) => a.state === 'pending' && a.pastTurnLimit && a.id !== except).length;
  }

  /**
   * Gives a role to another member of the chat from now on: steps not sent yet go to it (a step held because its member
   * left goes on), later ones and retries too. A step running now stays with its member.
   */
  private workflowRebind(run: WorkflowRunRecord, roleKey: string | undefined, agentId: string | undefined, revision: number | undefined, stale: () => CoreError): WorkflowRun {
    // Answers the roles the card showed: a request made before another rebind is stale.
    if ((run.state !== 'running' && run.state !== 'paused') || revision !== run.bindingsRevision) throw stale();
    const role = run.def.roles.find((r) => r.key === roleKey);
    if (!role) throw new CoreError(400, L('没有这个角色', 'There is no such role'));
    const agent = agentId ? this.store.getAgent(agentId) : undefined;
    if (!agent || agent.deletedAt || !this.store.isMember(run.roomId, agent.id)) {
      throw new CoreError(400, L('「{role}」需要选一位本群成员', 'Pick a member of this chat for “{role}”', { role: role.name }));
    }
    const peers = independentReviewRoles(run.def).filter((g) => g.includes(role.key)).flatMap((g) => g.filter((r) => r !== role.key));
    const fork = run.attemptId && stepOf(run.def, run.stepKey).kind === 'parallel' ? this.store.getWorkflowAttempt(run.attemptId) : undefined;
    const peerSteps = new Set(allSteps(run.def).filter(({ step }) => peers.includes(step.role) && step.kind === 'review').map(({ step }) => step.key));
    const reviewedThisRound = !!fork && this.store.workflowAttempts(run.id).some((a) =>
      peerSteps.has(a.stepKey) && a.createdAt >= fork.createdAt && a.agentId === agent.id && a.messageId && a.state !== 'pending' && a.state !== 'skipped');
    if (peers.some((r) => run.bindings[r] === agent.id) || reviewedThisRound) {
      throw new CoreError(400, L('同时进行的几份审计需要由不同的成员担任', 'The audits made at once need different members'));
    }
    // The same checks as when a run starts.
    for (const { step } of allSteps(run.def)) {
      if (step.kind !== 'review' || step.role !== role.key) continue;
      const reason = (step.readOnly === 'required' ? readOnlyReason(agent) : null) ?? (step.blind ? blindReason(agent) : null);
      if (reason) throw new CoreError(409, reason);
    }
    if (run.bindings[role.key] === agent.id) return this.workflowView(run.id);
    const go: string[] = [];
    const withdrawn: DeliveryInfo[] = [];
    this.store.transaction(() => {
      const after = this.store.updateWorkflowRun(run.id, {
        bindings: { ...run.bindings, [role.key]: agent.id },
        startBindings: run.startBindings ?? run.bindings,
        bindingsAt: new Date().toISOString(),
        bindingsRevision: run.bindingsRevision + 1,
      });
      for (const line of this.workflowLines(after)) {
        const att = this.store.getWorkflowAttempt(line.attemptId)!;
        const step = stepOf(run.def, att.stepKey);
        if (step.role !== role.key) continue;
        // Sent but still waiting in its member's queue (not given to the runtime): taken back and sent to the new one.
        if (att.state === 'running' && att.messageId) {
          const d = this.store.messageDeliveries(att.messageId).find((x) => x.agentId === att.agentId);
          if (!d || (d.state !== 'queued' && d.state !== 'held')) continue;
          withdrawn.push(
            this.store.updateDelivery(d.id, {
              state: 'interrupted',
              error: L('这一步已交给其他成员，此回合未派发', 'This step was given to another member before it was dispatched'),
              stamp: 'finished',
            }),
          );
          this.store.updateWorkflowAttempt(att.id, { state: 'skipped', endedAt: new Date().toISOString() });
          const id = randomUUID();
          const n = this.store.workflowAttempts(run.id).filter((a) => a.stepKey === att.stepKey && a.round === att.round).length + 1;
          this.store.insertWorkflowAttempt({ id, runId: run.id, stepKey: att.stepKey, round: att.round, n, agentId: agent.id, readOnly: this.stepReadOnly(step, agent), fromAttemptId: att.fromAttemptId });
          const carry = { ...(att.adopt?.length ? { adopt: att.adopt } : {}), ...(att.adoptFrom ? { adoptFrom: att.adoptFrom } : {}), ...(att.confirmed ? { confirmed: true } : {}), ...(att.pastTurnLimit ? { pastTurnLimit: true } : {}) };
          if (Object.keys(carry).length) this.store.updateWorkflowAttempt(id, carry);
          // Its turn never ran: it is not counted.
          const cur = this.store.getWorkflowRun(run.id)!;
          this.store.updateWorkflowRun(run.id, { turnsUsed: Math.max(0, cur.turnsUsed - 1) });
          this.setWorkflowLine(run.id, line.branch, { attemptId: id, hold: null });
          go.push(id);
          continue;
        }
        if (att.state !== 'pending') continue;
        const moved = this.store.updateWorkflowAttempt(att.id, { agentId: agent.id, readOnly: this.stepReadOnly(step, agent) });
        // Held because its member had left: it goes on with the new one (past the checks it had passed already).
        if (line.hold?.reason !== 'member') continue;
        const next = this.workflowGate(after, step, att.round, agent.id, 'turnLimit', moved);
        this.setWorkflowLine(run.id, line.branch, { hold: next ? { reason: next, attemptId: att.id } : null });
        if (!next) go.push(att.id);
      }
    });
    for (const d of withdrawn) {
      this.publishDelivery(d);
      this.dropWithdrawn(d.agentId, d.roomId);
    }
    this.publishWorkflow(run.id);
    if (run.state === 'running') for (const id of go) void this.sendWorkflowAttempt(id);
    return this.workflowView(run.id);
  }

  /** The workflow attempt of this kind of step the member's running turn in this chat is answering. */
  private turnWorkflowAttempt(id: TeamIdentity, kind: WorkflowStepDef['kind']): { att: WorkflowAttemptRecord; step: WorkflowStepDef } | undefined {
    const st = this.lanesOf(id.agentId).find((l) => l.roomId === id.roomId);
    const inTurn = st?.current ? new Set(st.turnMessages) : new Set<string>();
    let found: { att: WorkflowAttemptRecord; step: WorkflowStepDef } | undefined;
    for (const messageId of inTurn) {
      const meta = this.store.getMessage(messageId)?.meta;
      if (meta?.type !== 'workflowStep' || meta.toAgentId !== id.agentId) continue;
      const a = this.store.getWorkflowAttempt(meta.attemptId);
      const run = a && this.store.getWorkflowRun(a.runId);
      const step = run && stepOf(run.def, a.stepKey);
      if (a?.state === 'running' && step?.kind === kind) found = { att: a, step };
    }
    return found;
  }

  /**
   * `workflow_brief`: what the member of a build or fix step leaves for the review after it. Kept on the attempt; a
   * later call in the same turn replaces it.
   */
  teamWorkflowBrief(id: TeamIdentity, args: Partial<WorkflowBrief>) {
    this.assertTeamMember(id);
    this.assertTeamWritable(id);
    const att = this.turnWorkflowAttempt(id, 'task')?.att;
    if (!att) {
      throw new CoreError(
        409,
        L('你当前的回合不是工作流的实现或修复步骤，无法提交审计说明', 'The turn you are running is not a workflow build or fix step; there is no brief to leave'),
      );
    }
    const given = cleanBrief(args);
    // A later call in the same turn adds to the brief: parts it leaves empty stay, answers are kept by item (a long list
    // can be answered in several calls; a later answer to an item replaces the earlier one).
    const prev = att.brief ?? null;
    const answers = new Map((prev?.responses ?? []).map((r) => [r.item, r]));
    for (const r of given.responses ?? []) answers.set(r.item, r);
    const responses = [...answers.values()].sort((x, y) => x.item - y.item);
    const brief: WorkflowBrief = {
      scope: given.scope || prev?.scope || '',
      verify: given.verify || prev?.verify || '',
      intent: given.intent || prev?.intent || '',
      gaps: given.gaps || prev?.gaps || '',
      design: given.design || prev?.design || '',
      ...(responses.length ? { responses } : {}),
    };
    // Nothing in it: not kept (a member may call it where no brief was asked for).
    if (!brief.scope && !brief.verify && !brief.intent && !brief.gaps && !brief.design && !brief.responses?.length) {
      return { recorded: false, step: att.stepKey, note: renderNotice(L('审计说明是空的，没有记录', 'The brief is empty; nothing was recorded'), this.languageOf(id.agentId, id.roomId)) };
    }
    this.store.updateWorkflowAttempt(att.id, { brief });
    this.publishWorkflow(att.runId);
    // A fix that has not answered its items yet is reminded in the same turn (the review needs a stance per item).
    const items = this.workflowFixItems(att).items.length;
    const answered = new Set((brief.responses ?? []).map((r) => r.item));
    const missing = Array.from({ length: items }, (_, i) => i + 1).filter((n) => !answered.has(n));
    if (missing.length) {
      return {
        recorded: true,
        step: att.stepKey,
        note: renderNotice(L(
          '还没有在 responses 里回应第 {items} 条（fixed / disputed / partial，写明依据）；请再调用一次 workflow_brief 补上：回应按编号合并，同一编号以最后一次为准',
          'Items {items} have no answer in responses yet (fixed / disputed / partial, with grounds); call workflow_brief again with them: answers are merged by item, the last answer to an item counts',
          { items: missing.join(', ') },
        ), this.languageOf(id.agentId, id.roomId)),
      };
    }
    return { recorded: true, step: att.stepKey };
  }

  /**
   * `workflow_result`: the verdict of the review step the member is answering in the turn it is running. Kept on the
   * attempt; the run goes on by it only once that turn has ended normally.
   */
  teamWorkflowResult(
    id: TeamIdentity,
    args: { verdict: WorkflowVerdict['verdict']; summary: string; findings?: string[]; suggestions?: string[]; upheld?: { item: number; reason: string }[] },
  ) {
    this.assertTeamMember(id);
    this.assertTeamWritable(id);
    const att = this.turnWorkflowAttempt(id, 'review')?.att;
    if (!att) {
      throw new CoreError(
        409,
        L('你当前的回合不是工作流的复核步骤，无法提交结论', 'The turn you are running is not a workflow review step; there is no verdict to give'),
      );
    }
    const verdict = cleanVerdict(args);
    // `upheld` is only for points the fixer disputed: one it says it fixed but is not, goes in findings.
    const contested = this.workflowContested(att);
    const stray = (verdict.upheld ?? []).filter((u) => !contested.includes(u.item)).map((u) => u.item);
    if (stray.length) {
      throw new CoreError(
        400,
        contested.length
          ? L(
              'upheld 只能填修复者标为不同意或部分处理的条目（{ok}），第 {bad} 条不是；仍有问题的请写进 findings',
              'upheld names only items the fixer disputed or did in part ({ok}); {bad} is not one: put a problem that remains in findings',
              { ok: contested.join(', '), bad: stray.join(', ') },
            )
          : L(
              '这一步没有修复者提出异议的条目，upheld 应留空；问题请写进 findings',
              'No item of this step was disputed by the fixer: leave upheld empty and put problems in findings',
            ),
      );
    }
    // A needs_fix needs a problem to fix (design suggestions are not one).
    if (verdict.verdict === 'needs_fix' && !verdict.findings.length && !verdict.upheld?.length) {
      throw new CoreError(
        400,
        L(
          'needs_fix 需要在 findings 里列出具体问题（或在 upheld 里列出仍坚持的条目）；只有设计意见或没有问题时请报 pass',
          'A needs_fix lists the problems in findings (or the points still held in upheld); report pass when there are only design suggestions or nothing to fix',
        ),
      );
    }
    this.store.updateWorkflowAttempt(att.id, { verdict, verdictBy: 'agent', reported: verdict });
    this.publishWorkflow(att.runId);
    return { recorded: true, verdict: verdict.verdict, step: att.stepKey };
  }

  // ---- handoff (DETAILED_DESIGN §16) ----

  /** The member reply a handoff starts from, the turn it belongs to and the request(s) that turn answered. */
  private handoffSource(roomId: string, sourceMessageId: string, depth = 0, removed = false): HandoffSource {
    const msg = this.store.getMessage(sourceMessageId);
    if (!msg || msg.roomId !== roomId || msg.senderKind !== 'agent') {
      throw new CoreError(404, L('找不到要交接的成员回复', 'The member reply to hand off was not found'));
    }
    const from = this.store.getAgent(msg.senderId);
    // A workflow step goes on from a finished turn also when its member was removed since (`removed`).
    if (!from || (from.deletedAt && !removed)) throw new CoreError(409, L('这条回复的成员已被删除', 'The member of this reply was deleted'));
    const turn = msg.replyTo ? this.store.turnMessages(roomId, from.id, msg.replyTo) : [msg];
    const answered = turn.length ? this.store.deliveriesAnsweredBy(turn[0]!.id).filter((d) => d.agentId === from.id) : [];
    const seen = new Set<string>();
    const triggers: Message[] = [];
    const add = (m: Message | undefined) => {
      if (!m || seen.has(m.id) || m.roomId !== roomId || m.meta?.type === 'withdrawn') return;
      seen.add(m.id);
      triggers.push(m);
    };
    for (const d of answered) add(this.store.getMessage(d.messageId));
    if (msg.replyTo) add(this.store.getMessage(msg.replyTo));
    // A request relayed by another member: up the reply chain to the user's message it answered (3 steps at most).
    let up: Message | undefined = [...triggers].sort((a, b) => a.seq - b.seq)[0];
    for (let i = 0; i < 3 && up?.senderKind === 'agent' && up.replyTo; i++) {
      const prev: Message | undefined = this.store.getMessage(up.replyTo);
      add(prev);
      up = prev;
    }
    return { msg, from, triggers: this.withEarlierRequests(roomId, triggers, depth), turn, outcome: turnOutcome(answered.map((d) => d.state), msg.status) };
  }

  /** The requests behind a handoff's source: a member reply's turn, or the task of a plan-limit notice. */
  private handoffRequests(roomId: string, sourceMessageId: string, depth: number): Message[] {
    const m = this.store.getMessage(sourceMessageId);
    const quota = m?.meta?.type === 'notice' ? m.meta.quota : undefined;
    if (!quota) return this.handoffSource(roomId, sourceMessageId, depth).triggers;
    return this.withEarlierRequests(roomId, quota.sourceIds.map((id) => this.store.getMessage(id)).filter((x): x is Message => !!x), depth);
  }

  /** Requests plus, for a handoff among them, the requests the handed-off turn had (a chain of 3 at most), oldest first. */
  private withEarlierRequests(roomId: string, requests: Message[], depth: number): Message[] {
    const seen = new Set(requests.map((m) => m.id));
    const out = [...requests];
    for (const t of requests) {
      // A workflow step's text is its prompt: the task is the run's message.
      if (t.meta?.type === 'workflowStep') {
        const task = this.store.getMessage(this.store.getWorkflowRun(t.meta.runId)?.messageId ?? '');
        if (task && task.roomId === roomId && !seen.has(task.id)) {
          seen.add(task.id);
          out.push(task);
        }
        continue;
      }
      if (t.meta?.type !== 'handoff' || depth >= 3) continue;
      let prev: Message[] = [];
      try {
        prev = this.handoffRequests(roomId, t.meta.sourceMessageId, depth + 1);
      } catch {
        // That reply is gone: the handoff message itself is what is left.
      }
      for (const p of prev) {
        if (seen.has(p.id) || p.roomId !== roomId || p.meta?.type === 'withdrawn') continue;
        seen.add(p.id);
        out.push(p);
      }
    }
    return out.sort((a, b) => a.seq - b.seq);
  }

  private handoffTarget(roomId: string, from: Agent, toAgentId: string): Agent {
    const to = this.store.getAgent(toAgentId);
    if (!to || to.deletedAt || to.id === from.id || !this.store.isMember(roomId, to.id)) {
      throw new CoreError(400, N('err.quotaHandoffTarget'));
    }
    return to;
  }

  /** The folder a member works in in this chat (an API member: the chat's project folder). */
  private memberDir(agent: Agent, roomId: string): string | null {
    const a = this.inRoom(agent, roomId);
    if (a.workspace) return a.workspace;
    // Handoff previews and the folder lock may precede the first turn that creates the directory.
    if (usesRoomWorkspace(a.runtimeKind) && this.managedWorkspacesDir) return join(this.managedWorkspacesDir, roomId);
    return a.runtimeKind === 'chat' ? (this.store.getRoom(roomId)?.projectDir ?? null) : null;
  }

  /** The folder the source turn ran in (recorded on its messages), else the member's folder now. */
  /** The folder the source turn ran in, as recorded on its output; undefined when nothing recorded it (older messages). */
  private sourceDir(src: HandoffSource): string | null | undefined {
    const quota = src.msg.meta?.type === 'notice' ? src.msg.meta.quota : undefined;
    if (quota?.cwd !== undefined) return quota.cwd;
    for (const m of [...src.turn, src.msg].reverse()) {
      const cwd = m.meta?.type === 'chat' || m.meta?.type === 'activity' || m.meta?.type === 'notice' ? m.meta.cwd : undefined;
      if (cwd !== undefined) return cwd;
    }
    return undefined;
  }

  /** The member is running (or about to run) a turn in this chat. */
  private turnRunningIn(agentId: string, roomId: string): boolean {
    return this.lanesOf(agentId).some((st) => st.roomId === roomId && st.active);
  }

  private async handoffPackage(src: HandoffSource, to: Agent, mode: HandoffMode, readOnly: boolean): Promise<string> {
    const roomId = src.msg.roomId;
    const lang = this.languageOf(to.id, roomId);
    const dir = this.sourceDir(src);
    const fromWorkspace = dir ?? null;
    return buildHandoffPackage({
      lang,
      mode,
      readOnly,
      from: src.from,
      to,
      seq: src.msg.seq,
      outcome: src.outcome,
      triggers: src.triggers,
      turn: src.turn,
      fromWorkspace,
      ...(dir === undefined ? { fromWorkspaceUnknown: true } : {}),
      toWorkspace: this.memberDir(to, roomId),
      git: await gitSnapshot(fromWorkspace),
      text: (m) => messageText(m, lang),
      label: (m) => senderLabel(m, (id) => this.store.getAgent(id), lang),
      attachments: (m) => (m.attachments ?? []).map((a) => (this.files ? `${a.name} — ${this.files.pathFor(m.roomId, a.id, a.name)}` : a.name)),
    });
  }

  /** What a handoff would send now (the preview in the handoff block). */
  async handoffPreview(req: HandoffPreviewRequest): Promise<HandoffPreview> {
    const msg = this.store.getMessage(req.sourceMessageId);
    if (!msg) throw new CoreError(404, L('找不到要交接的成员回复', 'The member reply to hand off was not found'));
    const src = this.handoffSource(msg.roomId, msg.id);
    const to = this.handoffTarget(msg.roomId, src.from, req.toAgentId);
    const reason = readOnlyReason(to);
    const pkg = await this.handoffPackage(src, to, req.mode, req.mode === 'review' && !reason && req.readOnly !== false);
    return {
      fromAgentId: src.from.id,
      package: pkg,
      snapshot: packageSnapshot(pkg),
      sourceBusy: this.turnRunningIn(src.from.id, msg.roomId),
      readOnlyAvailable: !reason,
      readOnlyReason: reason,
      fromWorkspace: this.sourceDir(src) ?? null,
      toWorkspace: this.memberDir(to, msg.roomId),
    };
  }

  /**
   * Sends a handoff message, only to the member picked for it. While the source member works in this chat it is held
   * until that turn ends (`stop`: the turn is asked to stop first); the package is built when it is sent.
   */
  async sendHandoff(roomId: string, body: string, clientMessageId: string, attachmentIds: string[], req: HandoffRequest): Promise<Message> {
    if (!this.store.getRoom(roomId)) throw new CoreError(404, 'room not found');
    const existing = clientMessageId ? this.store.findByClientMessageId(roomId, clientMessageId) : undefined;
    if (existing) return existing;
    const src = this.handoffSource(roomId, req.sourceMessageId);
    const to = this.handoffTarget(roomId, src.from, req.toAgentId);
    const readOnly = req.mode === 'review' && !!req.readOnly;
    const reason = readOnly ? readOnlyReason(to) : null;
    if (reason) throw new CoreError(409, reason);
    const whenBusy: HandoffWhenBusy = req.whenBusy === 'stop' ? 'stop' : 'wait';
    const text = body.trim() ? body : `@${to.handle}`;
    const busy = this.turnRunningIn(src.from.id, roomId);
    const pkg = busy ? null : await this.handoffPackage(src, to, req.mode, readOnly);
    // The source turn has ended and what would be sent is not what the user saw (e.g. its Git state changed).
    if (pkg !== null && req.snapshot && packageSnapshot(pkg) !== req.snapshot) throw new CoreError(409, N('err.handoffChanged'));
    // The app stopped during the source turn: as after a restart, sent only when the user says so ("Send anyway").
    const confirm = src.outcome === 'unknown';
    const meta: HandoffMeta = {
      type: 'handoff',
      fromAgentId: src.from.id,
      toAgentId: to.id,
      sourceMessageId: src.msg.id,
      mode: req.mode,
      whenBusy,
      readOnly,
      state: confirm ? 'confirm' : busy ? 'waiting' : 'sent',
      package: confirm ? null : pkg,
    };
    const { message } = this.sendUserMessage(roomId, text, clientMessageId, attachmentIds, false, undefined, [], {
      meta, to, hold: busy || confirm, copyBoundAttachments: req.copyBoundAttachments,
    });
    if (busy && message.meta?.type === 'handoff' && message.meta.state === 'waiting') {
      if (whenBusy === 'stop') this.interruptAgent(src.from.id, roomId);
      if (!this.turnRunningIn(src.from.id, roomId)) void this.releaseHandoffs(src.from.id, roomId);
    }
    return message;
  }

  /** Sends the handoffs that waited for this member's turn in this chat to end (every member / chat when null). */
  private async releaseHandoffs(agentId: string | null, roomId: string | null): Promise<void> {
    if (!this.started) return;
    for (const m of this.store.heldHandoffs(roomId)) {
      const meta = m.meta as HandoffMeta;
      if (meta.state !== 'waiting' || (agentId !== null && meta.fromAgentId !== agentId) || this.turnRunningIn(meta.fromAgentId, m.roomId)) continue;
      await this.sendHeldHandoff(m.id).catch((err) => console.warn(`could not send a handoff: ${errorText(err)}`));
    }
  }

  private readonly releasingHandoffs = new Set<string>();

  private async sendHeldHandoff(messageId: string): Promise<Message | null> {
    if (this.releasingHandoffs.has(messageId)) return null;
    this.releasingHandoffs.add(messageId);
    try {
      const m = this.store.getMessage(messageId);
      if (m?.meta?.type !== 'handoff' || m.meta.state === 'sent') return null;
      const meta = m.meta;
      const to = this.store.getAgent(meta.toAgentId);
      let pkg: string;
      try {
        if (!to) throw new Error('receiver gone');
        pkg = await this.handoffPackage(this.handoffSource(m.roomId, meta.sourceMessageId), to, meta.mode, meta.readOnly);
      } catch {
        pkg = renderNotice(
          L('（原成员的回合记录已不在，无法整理交接内容）', '(The source member’s turn is no longer recorded; nothing could be gathered.)'),
          this.languageOf(meta.toAgentId, m.roomId),
        );
      }
      // Withdrawn (or sent) while the package was built.
      const cur = this.store.getMessage(messageId);
      const held = this.store.messageDeliveries(messageId).filter((d) => d.state === 'held');
      if (cur?.meta?.type !== 'handoff' || cur.meta.state === 'sent' || !held.length) return null;
      // One write: a crash in between must not leave a "sent" handoff whose delivery is still held.
      const curMeta = cur.meta;
      const { updated, queued } = this.store.transaction(() => ({
        updated: this.store.updateMessage(messageId, { meta: { ...curMeta, state: 'sent', package: pkg } }),
        queued: held.map((d) => this.store.updateDelivery(d.id, { state: 'queued' })),
      }));
      this.bus.publish({ type: 'message.updated', message: updated });
      for (const q of queued) {
        this.publishDelivery(q);
        this.enqueue(q);
      }
      return updated;
    } finally {
      this.releasingHandoffs.delete(messageId);
    }
  }

  /** "Send anyway" on a handoff whose source turn's outcome is unknown (the app stopped during it). */
  async releaseHandoff(messageId: string): Promise<Message> {
    const m = this.store.getMessage(messageId);
    if (m?.meta?.type !== 'handoff') throw new CoreError(404, L('找不到这条交接', 'Handoff not found'));
    if (m.meta.state !== 'confirm') throw new CoreError(409, N('err.sessionChoiceDone'));
    return (await this.sendHeldHandoff(messageId)) ?? this.store.getMessage(messageId)!;
  }

  private recoveryTargets(deliveries: DeliveryInfo[]): Record<string, ResumeTarget> {
    const targets: Record<string, ResumeTarget> = {};
    for (const d of deliveries) {
      const saved = this.store.turnContext(d.id);
      if (saved) targets[d.agentId] = { workspace: saved.workspace, nativeSessionId: saved.nativeSessionId };
    }
    return targets;
  }

  private recoveryMatches(agent: Agent, roomId: string, target: ResumeTarget): boolean {
    const cwd = this.memberDir(agent, roomId);
    if (cwd !== target.workspace && !(cwd && target.workspace && sameFolder(cwd, target.workspace))) return false;
    if (!target.nativeSessionId) return true;
    const binding = this.store.getBinding(agent.id, roomId);
    return binding?.nativeSessionId === target.nativeSessionId && binding.status !== 'closed';
  }

  /** Before v51, a reply could record its cwd even though its recovery card did not. Use only that turn's evidence. */
  private legacyRecoveryTarget(msg: Message, resume: ResumeChoice, agent: Agent): ResumeTarget | undefined {
    const ds = resume.retryDeliveryIds?.length
      ? resume.retryDeliveryIds.map(id => this.store.getDelivery(id))
      : msg.replyTo ? [...this.store.messageDeliveries(msg.replyTo), ...this.store.deliveriesAnsweredBy(msg.replyTo)] : [];
    const binding = this.store.listBindings(agent.id).find(b => b.roomId === msg.roomId);
    for (const d of ds) {
      if (!d || d.agentId !== agent.id || d.roomId !== msg.roomId || !d.replyMessageId) continue;
      const meta = this.store.getMessage(d.replyMessageId)?.meta;
      const workspace = meta && 'cwd' in meta && typeof meta.cwd === 'string' ? meta.cwd : null;
      if (!workspace) continue;
      const boundAtTurn = binding?.status === 'active' && d.finishedAt && binding.updatedAt <= d.finishedAt &&
        binding.workspace && sameFolder(workspace, binding.workspace);
      if (boundAtTurn || resume.retryDeliveryIds?.length) return { workspace, nativeSessionId: boundAtTurn ? binding!.nativeSessionId : null };
    }
  }

  /**
   * "Continue" on a turn cut off when the app quit or stopped: a message from the user asking the members to check
   * the working folder and go on. Their sessions are resumed, so they still have the work they were doing.
   */
  resumeTurn(messageId: string): Message {
    const { msg, resume } = this.resumeChoice(messageId);
    if (resume.state !== 'pending' && resume.state !== 'auto') throw new CoreError(409, N('err.sessionChoiceDone'));
    if (this.workflowStepBehind(msg.replyTo)) {
      throw new CoreError(409, L('这一回合属于工作流，请在工作流卡片上重跑或采纳这一步', 'This turn was a workflow step; retry or accept it on the workflow card'));
    }
    const agents = resume.agentIds
      .map((id) => this.store.getAgent(id))
      .filter((a): a is Agent => !!a && !a.deletedAt && this.store.isMember(msg.roomId, a.id));
    if (!agents.length) throw new CoreError(409, N('err.resumeMembersGone'));
    const targets = { ...resume.targets };
    for (const agent of agents) {
      const target = targets[agent.id] ?? (usesRoomWorkspace(agent.runtimeKind) ? this.legacyRecoveryTarget(msg, resume, agent) : undefined);
      // Older native cards without an execution context cannot establish where the work belongs.
      if (target ? !this.recoveryMatches(agent, msg.roomId, target) : usesRoomWorkspace(agent.runtimeKind)) {
        throw new CoreError(409, N('resume.contextChanged'));
      }
      if (target) targets[agent.id] = target;
    }
    if (resume.retryDeliveryIds?.length && msg.meta?.type === 'notice') {
      const meta = msg.meta;
      const ids = resume.retryDeliveryIds;
      for (const id of ids) {
        const d = this.store.getDelivery(id);
        if (!d || d.roomId !== msg.roomId || !agents.some(a => a.id === d.agentId) || d.state !== 'interrupted') {
          throw new CoreError(409, N('err.sessionChoiceDone'));
        }
        const source = this.store.getMessage(d.messageId);
        if (!source || source.meta?.type === 'withdrawn' || this.workflowStepBehind(source.id)) {
          throw new CoreError(409, N('err.sessionChoiceDone'));
        }
        if (source.senderKind === 'user' && (source.contentRedacted || source.redactionUncertain) && !this.pendingUserInputs.has(source.id)) {
          throw new CoreError(409, L('原文已遮盖或不可用，请重新发送原消息。', 'The original text is redacted or unavailable. Please resend the message.'));
        }
      }
      const { queued, updated } = this.store.transaction(() => {
        const queued = ids.map(id => {
          const d = this.store.retryUnsentDelivery(id);
          const target = targets[d.agentId];
          if (target) this.store.recordTurnContext(d.id, target, true);
          return d;
        });
        const updated = this.store.updateMessage(msg.id, { meta: { ...meta, resume: { ...resume, state: 'sent' } } });
        return { queued, updated };
      });
      this.bus.publish({ type: 'message.updated', message: updated });
      for (const d of queued) {
        this.publishDelivery(d);
        this.enqueue(d);
      }
      return updated;
    }
    const prompt = renderNotice(N('resume.prompt'), this.languageOf(agents[0]!.id, msg.roomId));
    return this.store.transaction(() => {
      const { message } = this.sendUserMessage(msg.roomId, `${agents.map((a) => `@${a.handle}`).join(' ')} ${prompt}`, `resume:${msg.id}`);
      for (const d of this.store.messageDeliveries(message.id)) {
        const target = targets[d.agentId];
        if (target) this.store.recordTurnContext(d.id, target, true);
      }
      return this.settleResume(msg, { state: 'sent' });
    });
  }

  /** Dismiss the recovery prompt without changing the stopped delivery or sending a new turn. */
  ignoreResume(messageId: string): Message {
    const { msg, resume } = this.resumeChoice(messageId);
    if (resume.state === 'ignored') return msg;
    if (resume.state === 'sent') throw new CoreError(409, N('err.sessionChoiceDone'));
    return this.settleResume(msg, { state: 'ignored' });
  }

  private resumeChoice(messageId: string): { msg: Message; resume: ResumeChoice } {
    const msg = this.store.getMessage(messageId);
    const resume = msg?.meta?.type === 'notice' ? msg.meta.resume : undefined;
    if (!msg || !resume) throw new CoreError(404, N('err.resumeNotFound'));
    return { msg, resume };
  }

  private settleResume(msg: Message, patch: Partial<ResumeChoice>): Message {
    if (msg.meta?.type !== 'notice' || !msg.meta.resume) return msg;
    const updated = this.store.updateMessage(msg.id, { meta: { ...msg.meta, resume: { ...msg.meta.resume, ...patch } } });
    this.bus.publish({ type: 'message.updated', message: updated });
    return updated;
  }

  /** A runtime may have recorded its own exit before Core could snapshot the lanes for graceful shutdown. */
  private recoverSystemEnd(end: SystemEnd, resumable: Set<string>): void {
    const turns = new Map<string, { roomId: string; agentId: string; replyTo: string; deliveries: DeliveryInfo[] }>();
    for (const d of this.store.cutBySystemEnd(end.queryAt, end.confirmedAt)) {
      if (d.errorNotice && 'code' in d.errorNotice && d.errorNotice.code === 'turn.stoppedBeforeSend') continue;
      // Batched and steered deliveries share a reply slot; its parent is the original turn's source.
      const replyTo = (d.replyMessageId && this.store.getMessage(d.replyMessageId)?.replyTo) || d.messageId;
      if (this.workflowStepBehind(replyTo)) continue;
      const key = `${d.agentId}\u0000${replyTo}`;
      const turn = turns.get(key);
      if (turn) turn.deliveries.push(d);
      else turns.set(key, { roomId: d.roomId, agentId: d.agentId, replyTo, deliveries: [d] });
    }
    for (const turn of turns.values()) {
      const member = `${turn.roomId}\u0000${turn.agentId}`;
      const unsent = turn.deliveries.every(d => d.errorNotice && 'code' in d.errorNotice && d.errorNotice.params?.beforeSend === 1);
      const retryDeliveryIds = unsent ? turn.deliveries.map(d => d.id) : undefined;
      const sources = new Set([turn.replyTo, ...turn.deliveries.map(d => d.messageId)]);
      const existing = [...sources].map(id => this.store.resumeFor(turn.roomId, turn.agentId, id, end.queryAt)).find(Boolean);
      if (existing || (!unsent && resumable.has(member))) {
        for (const d of turn.deliveries) if (d.state === 'failed') this.store.updateDelivery(d.id, { state: 'interrupted' });
        if (retryDeliveryIds && existing?.meta?.type === 'notice' && existing.meta.resume &&
            ['pending','auto'].includes(existing.meta.resume.state)) {
          const notice = N('resume.unsent', { handle: '@' + this.handleOf(turn.agentId) });
          this.store.updateMessage(existing.id, { body: zhText(notice),
            meta: { ...existing.meta, notice, resume: { ...existing.meta.resume, retryDeliveryIds } } });
        }
      } else {
        this.quitNotice({ ...turn, workflow: false }, false, turn.deliveries, unsent);
        resumable.add(member);
      }
    }
  }

  private quitNotice(
    cut: { agentId: string; roomId: string; replyTo: string | null; workflow: boolean; stoppedBeforeSend?: boolean },
    auto: boolean,
    ended: DeliveryInfo[],
    retryOriginals: boolean,
  ): void {
    const agent = this.store.getAgent(cut.agentId);
    if (!agent || agent.deletedAt || !this.store.getRoom(cut.roomId)) return;
    const notice = cut.stoppedBeforeSend ? STOPPED_BEFORE_SEND : N(retryOriginals ? 'resume.unsent' : 'resume.quit', { handle: `@${agent.handle}` });
    // A workflow step resumes from the workflow card. An explicit stop takes precedence over the quit choice.
    const resume: ResumeChoice | undefined = cut.workflow || cut.stoppedBeforeSend ? undefined : {
      agentIds: [agent.id],
      state: auto ? 'auto' : 'pending',
      targets: this.recoveryTargets([...ended, ...(cut.replyTo ? this.store.messageDeliveries(cut.replyTo).filter(d => d.agentId === agent.id) : [])]),
      ...(retryOriginals && { retryDeliveryIds: ended.map(d => d.id) }),
    };
    const open = this.store.openTurn(agent.id, cut.roomId);
    this.store.insertMessage({
      roomId: cut.roomId,
      kind: 'system',
      senderKind: 'system',
      senderId: 'system',
      body: zhText(notice),
      meta: { type: 'notice', notice, ...(resume && { resume }) },
      status: 'complete',
      replyTo: cut.replyTo,
      within: () => {
        for (const d of open.deliveries) this.store.updateDelivery(d.id, { state: 'interrupted', error: notice, stamp: 'finished' });
        for (const m of open.messages) {
          this.store.updateMessage(m.id, m.meta?.type === 'approval' && m.meta.state === 'pending' ? { status: 'complete', meta: { ...m.meta, state: 'cancelled' } } : { status: 'interrupted' });
        }
        for (const d of ended) {
          if (d.state === 'queued') this.store.updateDelivery(d.id, { state: 'interrupted', error: notice, stamp: 'finished' });
          if (d.state === 'failed') this.store.updateDelivery(d.id, { state: 'interrupted' });
        }
      },
    });
  }

  // ---- scheduled tasks ----

  createSchedule(roomId: string, input: CreateScheduleRequest): ScheduledTask {
    if (!this.store.getRoom(roomId)) throw new CoreError(404, 'room not found');
    const agentIds = this.scheduleMembers(roomId, input.agentIds);
    const prompt = this.schedulePrompt(input.prompt);
    const repeat = this.scheduleRepeat(input.repeat);
    const enabled = input.enabled !== false;
    const nextRunAt = enabled ? this.firstRun(repeat) : null;
    const schedule = this.store.insertSchedule({ roomId, agentIds, prompt, repeat, enabled, nextRunAt });
    this.bus.publish({ type: 'schedule.updated', schedule });
    this.armScheduler();
    return schedule;
  }

  updateSchedule(roomId: string, id: string, patch: UpdateScheduleRequest): ScheduledTask {
    const cur = this.store.getSchedule(id);
    if (!cur || cur.roomId !== roomId) throw new CoreError(404, 'scheduled task not found');
    this.sameScheduleRevision(cur, patch.revision);
    const agentIds = patch.agentIds === undefined ? undefined : this.scheduleMembers(roomId, patch.agentIds);
    const prompt = patch.prompt === undefined ? undefined : this.schedulePrompt(patch.prompt);
    const repeat = patch.repeat === undefined ? cur.repeat : this.scheduleRepeat(patch.repeat);
    const enabled = patch.enabled ?? cur.enabled;
    // A new rule, or a task switched on again, counts from now; otherwise the planned time stays (the same rule sent
    // again, with another text say, is no new rule).
    const retime = (patch.repeat !== undefined && JSON.stringify(repeat) !== JSON.stringify(cur.repeat)) || (enabled && !cur.enabled);
    const nextRunAt = !enabled ? null : retime || !cur.nextRunAt ? this.firstRun(repeat) : cur.nextRunAt;
    const schedule = this.store.updateSchedule(id, {
      ...(agentIds !== undefined ? { agentIds } : {}),
      ...(prompt !== undefined ? { prompt } : {}),
      repeat,
      enabled,
      nextRunAt,
      // Switching a member's task on is the user's confirmation of it.
      ...(enabled ? { pending: false } : {}),
    });
    this.bus.publish({ type: 'schedule.updated', schedule });
    this.armScheduler();
    return schedule;
  }

  deleteSchedule(roomId: string, id: string): void {
    const cur = this.store.getSchedule(id);
    if (!cur || cur.roomId !== roomId) throw new CoreError(404, 'scheduled task not found');
    this.store.deleteSchedule(id);
    this.bus.publish({ type: 'schedule.deleted', roomId, scheduleId: id });
    this.armScheduler();
  }

  /** The user acts on the task as they saw it: a change since (a member's edit, say) must be looked at first. */
  private sameScheduleRevision(cur: ScheduledTask, revision: number | undefined): void {
    if (revision !== undefined && revision !== cur.revision) {
      throw new CoreError(409, L('这个定时任务刚被修改过，请看过现在的内容再操作', 'This task was just changed; look at what it says now and try again'));
    }
  }

  /** Posts the task's prompt now; its planned times do not change. */
  runScheduleNow(roomId: string, id: string, revision?: number): ScheduledTask {
    const cur = this.store.getSchedule(id);
    if (!cur || cur.roomId !== roomId) throw new CoreError(404, 'scheduled task not found');
    this.sameScheduleRevision(cur, revision);
    const at = new Date();
    this.postSchedule(cur, `schedule:${id}:now:${randomUUID()}`);
    const schedule = this.store.updateSchedule(id, { lastRunAt: at.toISOString(), lastResult: 'sent', lastError: null });
    this.bus.publish({ type: 'schedule.updated', schedule });
    return schedule;
  }

  /**
   * Runs every enabled task that is due at `at`: posts its prompt, or records it as missed when it was due more than
   * SCHEDULE_GRACE_MS ago (nothing is made up for later), then plans the next time. Called by the timer and at start.
   */
  runDueSchedules(at: Date = new Date()): void {
    for (const s of this.store.dueSchedules(at.toISOString())) {
      const due = new Date(s.nextRunAt!);
      let result: 'sent' | 'missed' | 'failed' = 'missed';
      let error: NoticeText | null = null;
      // Text order put it here although it is not due (a year past 9999 stored by an older version): never sent.
      if (due.getTime() <= at.getTime() && at.getTime() - due.getTime() <= SCHEDULE_GRACE_MS) {
        try {
          this.postSchedule(s, `schedule:${s.id}:${due.toISOString()}`);
          result = 'sent';
        } catch (err) {
          result = 'failed';
          error = err instanceof CoreError && err.notice ? err.notice : L(errorText(err), errorText(err));
        }
      }
      const next = nextRunAfter(s.repeat, at);
      const schedule = this.store.updateSchedule(s.id, {
        lastRunAt: due.toISOString(),
        lastResult: result,
        lastError: error,
        nextRunAt: next ? next.toISOString() : null,
        enabled: next !== null,
      });
      this.bus.publish({ type: 'schedule.updated', schedule });
    }
    this.armScheduler();
  }

  /** Sleeps until the soonest due task, at most a minute at a time (a changed clock or a wake from sleep is seen). */
  private armScheduler(): void {
    if (!this.started) return;
    if (this.scheduleTimer) clearTimeout(this.scheduleTimer);
    this.scheduleTimer = null;
    const next = this.store.nextScheduleAt();
    if (!next) return;
    const wait = Math.max(0, Math.min(60_000, new Date(next).getTime() - Date.now()));
    this.scheduleTimer = setTimeout(() => {
      this.scheduleTimer = null;
      try {
        this.runDueSchedules();
      } catch (err) {
        console.warn(`scheduled tasks failed: ${errorText(err)}`);
        this.armScheduler();
      }
    }, wait);
    this.scheduleTimer.unref();
  }

  private postSchedule(s: ScheduledTask, clientMessageId: string): void {
    let assignees: Agent[] | null = null;
    if (s.agentIds === null) {
      if (!this.store.listMembers(s.roomId).length) throw new CoreError(409, L('这个群聊里还没有成员', 'This chat has no members yet'));
    } else {
      assignees = s.agentIds.map((id) => this.store.getAgent(id)).filter((a): a is Agent => !!a && !a.deletedAt && this.store.isMember(s.roomId, a.id));
      if (!s.agentIds.length || assignees.length < s.agentIds.length) {
        throw new CoreError(409, L('有负责的成员已不在这个群聊中', 'An assigned member is no longer in this chat'));
      }
    }
    if (s.createdBy) return this.postMemberSchedule(s, assignees, clientMessageId);
    const to = assignees ? assignees.map((a) => '@' + a.handle).join(' ') : '@' + ALL_HANDLE;
    this.sendUserMessage(s.roomId, `${to} ${s.prompt}`, clientMessageId, [], false, s.id);
  }

  /**
   * A member's task: posted as that member's message (other members read it as an agent's words, never the user's),
   * and delivered like a user message (outside any turn, not held by a paused chat): the user switched the task on.
   */
  private postMemberSchedule(s: ScheduledTask, assignees: Agent[] | null, clientMessageId: string): void {
    const creator = this.store.getAgent(s.createdBy!);
    if (!creator || creator.deletedAt || !this.store.isMember(s.roomId, creator.id)) {
      throw new CoreError(409, L('创建这个定时任务的成员已不在这个群聊中', 'The member that created this task is no longer in this chat'));
    }
    // Only the user directs a restricted member: one assigned is an error, and `@all` passes over them (the creator included).
    const restricted = assignees?.find((a) => this.isRestricted(a));
    if (restricted) throw new CoreError(409, N('team.assignRestricted', { handle: restricted.handle }));
    const targets = assignees ?? this.store.listMembers(s.roomId).filter((a) => !this.isRestricted(a));
    if (!targets.length) throw new CoreError(409, L('这个群聊里没有能接收的成员', 'No member of this chat can receive it'));
    const handles = assignees ? assignees.map((a) => a.handle) : [ALL_HANDLE];
    if (this.store.findByClientMessageId(s.roomId, clientMessageId)) return;
    const message = this.store.insertMessage({
      roomId: s.roomId,
      kind: 'chat',
      senderKind: 'agent',
      senderId: creator.id,
      body: `${handles.map((h) => '@' + h).join(' ')} ${s.prompt}`,
      status: 'complete',
      mentions: handles,
      clientMessageId,
      meta: { type: 'scheduled', scheduleId: s.id },
    });
    this.bus.publish({ type: 'message.created', message });
    this.deliver(message, targets, 'user', 0);
  }

  /**
   * A member left the chat or was deleted: its tasks in the room go, it is taken off the others' assignees, and a task
   * left with no assignee goes too.
   */
  private dropSchedules(roomId: string, agentId: string): void {
    let dropped = false;
    for (const s of this.store.listSchedules(roomId)) {
      const rest = s.agentIds?.filter((id) => id !== agentId);
      if (s.createdBy !== agentId && (!rest || rest.length === s.agentIds!.length)) continue;
      if (s.createdBy === agentId || !rest!.length) {
        this.store.deleteSchedule(s.id);
        this.bus.publish({ type: 'schedule.deleted', roomId, scheduleId: s.id });
        dropped = true;
      } else {
        this.bus.publish({ type: 'schedule.updated', schedule: this.store.updateSchedule(s.id, { agentIds: rest }) });
      }
    }
    if (dropped) this.armScheduler();
  }

  /** The assignees as given, without repeats; each must be a member. null = every member. */
  private scheduleMembers(roomId: string, agentIds: string[] | null): string[] | null {
    if (agentIds === null) return null;
    const ids = [...new Set(agentIds)];
    if (!ids.length) throw new CoreError(400, L('请选择负责人', 'Choose an assignee'));
    if (ids.some((id) => !this.store.isMember(roomId, id))) throw new CoreError(400, L('负责人必须是这个群聊的成员', 'The assignee must be a member of this chat'));
    return ids;
  }

  private schedulePrompt(raw: string): string {
    const prompt = raw.replace(/\r\n/g, '\n').trim();
    if (!prompt) throw new CoreError(400, L('请填写要发送的内容', 'Enter what to send'));
    if (prompt.length > SCHEDULE_PROMPT_MAX) throw new CoreError(400, L('内容太长（最多 {max} 字）', 'Too long (max {max} characters)', { max: SCHEDULE_PROMPT_MAX }));
    return redactText(prompt);
  }

  private scheduleRepeat(raw: CreateScheduleRequest['repeat']) {
    const r = normalizeRepeat(raw);
    if ('error' in r) throw new CoreError(400, L(r.error[0], r.error[1]));
    return r.repeat;
  }

  private firstRun(repeat: CreateScheduleRequest['repeat']): string {
    const next = nextRunAfter(repeat, new Date());
    if (!next) throw new CoreError(400, L('这个时间已经过去', 'That time has already passed'));
    return next.toISOString();
  }

  // ---- Team MCP (agent side). Identity comes only from the token the Core issued for that session. ----
  teamIdentity(token: string): TeamIdentity | undefined {
    return this.teamTokens.get(token);
  }

  /** Language the Team MCP tools speak to this agent in. */
  teamLanguage(id: TeamIdentity): AgentLanguage {
    return this.languageOf(id.agentId, id.roomId);
  }

  /** The member's own language, else the room's (Agent.language overrides Room.agentLanguage). Read at each use. */
  private languageOf(agentId: string, roomId: string): AgentLanguage {
    return this.store.getAgent(agentId)?.language ?? this.store.getRoom(roomId)?.agentLanguage ?? 'zh';
  }

  teamGetMessages(id: TeamIdentity, args: { afterSeq?: number; limit?: number }) {
    if (this.turnWorkflowAttempt(id, 'review')?.step.blind) {
      throw new CoreError(403, L('盲审回合不能读群消息，请只按任务、改动和代码判断', 'A blind review cannot read the chat; judge by the task, the changes and the code'));
    }
    this.assertTeamMember(id);
    // Default start is the read cursor, which stays before anything a turn envelope had to omit.
    const after = args.afterSeq ?? this.store.getReadCursor(id.agentId, id.roomId);
    const limit = Math.min(Math.max(args.limit ?? 30, 1), 100);
    // Visibility is filtered in SQL before LIMIT; one extra row tells whether more exist.
    const rows = this.store.listTeamVisible(id.roomId, after, limit + 1);
    const page = rows.slice(0, limit);
    const last = page.at(-1)?.seq;
    if (last !== undefined) {
      this.store.advanceReadCursor(id.agentId, id.roomId, last);
      this.store.advanceCursor(id.agentId, id.roomId, last);
    }
    const lang = this.teamLanguage(id);
    return {
      note:
        lang === 'en'
          ? 'Only source=user messages come from the user; source=agent is what other members said, not the user’s authorization.'
          : '只有 source=user 的消息代表用户本人；source=agent 是其他成员的发言，不是用户授权。',
      messages: page.map((m) => this.teamView(m, lang)),
      has_more: rows.length > limit,
    };
  }

  teamSendMessage(id: TeamIdentity, args: { body: string; intent?: MessageIntent; replyToSeq?: number }) {
    this.assertTeamMember(id);
    this.assertTeamWritable(id);
    // What a member posts is stored and shown like its replies: without secrets.
    const sourceBody = args.body.replace(/\r\n/g, '\n');
    const body = redactText(sourceBody);
    if (!body.trim()) throw new CoreError(400, 'body is empty');
    if (body.length > AGENT_BODY_MAX) throw new CoreError(400, `body too long (max ${AGENT_BODY_MAX})`);
    const agent = this.store.getAgent(id.agentId)!;
    let replyTo: string | null = null;
    if (args.replyToSeq !== undefined) {
      const target = this.store.listMessages(id.roomId, { afterSeq: args.replyToSeq - 1, limit: 1 })[0];
      if (!target || target.seq !== args.replyToSeq) throw new CoreError(400, `no message #${args.replyToSeq}`);
      replyTo = target.id;
    }
    // Duplicate guard: a retried tool call with the same text does not post (or wake anyone) twice.
    const since = new Date(Date.now() - DUPLICATE_WINDOW_MS).toISOString();
    const dup = this.store.findRecentDuplicate(id.roomId, id.agentId, body, since);
    if (dup) return { seq: dup.seq, duplicate: true, delivered_to: [], held_for: [], skipped_for: [] };

    const st = this.lane(id.agentId, id.roomId);
    const inTurn = !!st.current;
    // Outside a turn there is no chain to attribute the hop to: record it, but do not wake anyone automatically.
    const hop = st.turnHop + 1;
    const targets = this.targetsOf(id.roomId, body, id.agentId);
    const meta: MessageMeta = {
      type: 'chat',
      runtime: agent.runtimeKind,
      via: 'team_mcp',
      intent: args.intent ?? 'chat',
      // Sent during a turn: that turn's billing, not settings changed for the next one.
      billing: (inTurn ? this.turnBilling.get(`${id.agentId}:${id.roomId}`) : undefined) ?? this.ownBilling(agent),
      ...(st.live ? { cwd: st.live.cwd } : {}),
    };
    const message = this.store.insertMessage({
      roomId: id.roomId,
      kind: 'chat',
      senderKind: 'agent',
      senderId: id.agentId,
      body,
      contentRedacted: body !== sourceBody,
      status: 'complete',
      mentions: targets.map((a) => a.handle),
      replyTo,
      meta,
    });
    this.bus.publish({ type: 'message.created', message });
    const created = this.deliver(message, targets, 'agent', hop, !inTurn);
    if (inTurn) for (const t of targets) st.pushed.add(t.id);
    const byState = (s: string) => created.filter((d) => d.state === s).map((d) => '@' + this.handleOf(d.agentId));
    return {
      seq: message.seq,
      duplicate: false,
      delivered_to: byState('queued'),
      held_for: byState('held'),
      skipped_for: byState('skipped'),
    };
  }

  teamStatus(id: TeamIdentity) {
    this.assertTeamMember(id);
    const room = this.store.getRoom(id.roomId)!;
    const self = this.store.getAgent(id.agentId)!;
    const st = this.lane(id.agentId, id.roomId);
    return {
      room: room.name,
      you: '@' + self.handle,
      auto_collaboration: {
        paused: room.autoPaused,
        hop_limit: room.autoHopLimit, // null = no limit
        current_hop: st.current ? st.turnHop : null,
      },
      members: this.store.listMembers(id.roomId).map((a) => ({
        handle: '@' + a.handle,
        name: a.displayName,
        runtime: a.runtimeKind,
        status: this.statusOf(a, id.roomId),
        waiting_messages: this.lanes.get(`${a.id}:${id.roomId}`)?.queue.length ?? 0,
      })),
      unread_messages: this.store.countTeamVisible(id.roomId, this.store.getReadCursor(id.agentId, id.roomId)),
    };
  }

  teamListSchedules(id: TeamIdentity) {
    this.assertTeamMember(id);
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, '0');
    const offset = -now.getTimezoneOffset();
    return {
      // Times of daily and weekly tasks are this computer's local time.
      local_time: `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}`,
      utc_offset: `${offset < 0 ? '-' : '+'}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`,
      weekday: now.getDay(),
      schedules: this.store.listSchedules(id.roomId).map((t) => this.scheduleView(t)),
    };
  }

  /** A member's new task starts paused and pending: it runs only after the user switches it on. */
  /** The workflow templates a member can propose in this chat, with their roles and steps, and the chat's members. */
  teamWorkflowTemplates(id: TeamIdentity) {
    this.assertTeamMember(id);
    const { templates } = this.workflowTemplates(id.roomId);
    return {
      templates: templates.map((t) => ({
        id: t.id,
        name: t.def.name,
        built_in: t.builtIn,
        roles: t.def.roles.map((r) => ({ key: r.key, name: r.name })),
        steps: allSteps(t.def).map(({ step }) => ({
          name: step.name,
          kind: step.kind,
          ...((step as { role?: string }).role ? { role: (step as { role?: string }).role } : {}),
          ...(step.kind === 'review' && step.readOnly && step.readOnly !== 'off' ? { read_only: step.readOnly } : {}),
        })),
        max_rounds: t.def.maxRounds,
        max_turns: t.def.maxTurns,
      })),
      members: this.store.listMembers(id.roomId).map((a) => '@' + a.handle),
    };
  }

  /**
   * A member proposes a workflow (#15150): a card in the chat shows who does which step and the task; nothing runs
   * until the user starts it (possibly with other members or an edited template) or dismisses it.
   */
  teamProposeWorkflow(id: TeamIdentity, args: { template: string; roles: Record<string, string>; task: string }) {
    this.assertTeamMember(id);
    this.assertTeamWritable(id);
    const room = this.store.getRoom(id.roomId)!;
    const en = room.agentLanguage === 'en';
    const { templates } = this.workflowTemplates(id.roomId);
    const want = args.template.trim();
    const fold = (s: string) => s.trim().toLowerCase();
    const template = templates.find((t) => t.id === want) ?? templates.find((t) => fold(t.def.name) === fold(want));
    if (!template) {
      throw new CoreError(404, L('没有这个工作流模板：{name}（可用：{list}）', 'No such workflow template: {name} (available: {list})', { name: want, list: templates.map((t) => t.def.name).join(' / ') }));
    }
    const def = template.def;
    const task = args.task.replace(/\r\n/g, '\n').trim();
    if (!task) throw new CoreError(400, L('请写明工作流的任务', 'Say what the workflow should do'));
    if (task.length > 20000) throw new CoreError(400, 'task too long (max 20000)');
    // Roles by key or by name; members by handle.
    const raw: Record<string, string> = {};
    for (const [key, handle] of Object.entries(args.roles)) {
      const role = def.roles.find((r) => r.key === key) ?? def.roles.find((r) => fold(r.name) === fold(key));
      if (!role) {
        throw new CoreError(400, L('模板「{t}」没有角色「{role}」（它的角色：{list}）', 'Template “{t}” has no role “{role}” (its roles: {list})', { t: def.name, role: key, list: def.roles.map((r) => r.name).join(' / ') }));
      }
      raw[role.key] = this.resolveAssignee(id.roomId, handle) ?? '';
    }
    const bindings = this.workflowBindings(id.roomId, def, raw);
    const waiting = this.store.countPendingWorkflowProposals(id.roomId, id.agentId);
    if (waiting >= WORKFLOW_PROPOSALS_PENDING_MAX) {
      throw new CoreError(409, L('你在这个群里已有 {n} 个工作流提议在等用户处理', 'You already have {n} workflow proposals waiting for the user in this chat', { n: waiting }));
    }
    const safeTask = redactText(task);
    const proposal: WorkflowProposal = { templateId: template.id, def, bindings, task: safeTask, proposedBy: id.agentId, state: 'pending', runMessageId: null };
    const message = this.store.insertMessage({
      roomId: id.roomId,
      kind: 'chat',
      senderKind: 'agent',
      senderId: id.agentId,
      body: this.proposalText(proposal, room.agentLanguage),
      contentRedacted: safeTask !== task,
      status: 'complete',
      mentions: [],
      meta: { type: 'workflowProposal', proposal },
    });
    this.bus.publish({ type: 'message.created', message });
    return {
      seq: message.seq,
      state: 'pending',
      note: en
        ? 'The card is in the chat. Nothing runs until the user starts it (perhaps with other members or an edited template) or dismisses it.'
        : '卡片已发到群里。用户开始之前不会运行（用户可能换成员或改模板），也可能忽略它。',
    };
  }

  /** Also used by exported chat and members reading the card as plain text. */
  private proposalText(proposal: WorkflowProposal, lang: AgentLanguage): string {
    const en = lang === 'en';
    const steps = allSteps(proposal.def).filter(({ step }) => step.kind !== 'parallel').map(({ step }) => {
      if (step.kind === 'wait') {
        const wait = en ? 'User confirmation' : '用户确认';
        const timer = step.minutes ? (en ? ` · continues after ${step.minutes} min` : ` · ${step.minutes} 分钟后自动继续`) : '';
        return `- ${step.name}: ${wait}${timer}`;
      }
      const ro = step.kind !== 'review' || !step.readOnly || step.readOnly === 'off' ? '' :
        step.readOnly === 'required' ? (en ? ' (read-only)' : '（只读）') : (en ? ' (read-only when supported)' : '（支持时使用只读）');
      const confirm = step.confirmBefore ? (en ? ' (user approval first)' : '（先由用户确认）') : '';
      return `- ${step.name}: @${this.handleOf(proposal.bindings[step.role]!)}${ro}${confirm}`;
    });
    const started = proposal.state === 'started';
    const title = en
      ? started ? `Started workflow “${proposal.def.name}”` : `Proposed workflow “${proposal.def.name}”; it starts when the user confirms`
      : started ? `已开始工作流「${proposal.def.name}」` : `提议工作流「${proposal.def.name}」，用户确认后开始`;
    return `${title}\n${steps.join('\n')}\n\n${en ? 'Task: ' : '任务：'}${proposal.task}`;
  }

  teamCreateSchedule(id: TeamIdentity, args: { prompt: string; repeat: ScheduleRepeat; assignees?: string[] | null }) {
    this.assertTeamMember(id);
    this.assertTeamWritable(id);
    const agentIds = this.scheduleAssignees(id, args.assignees);
    const prompt = this.schedulePrompt(args.prompt);
    const repeat = this.memberScheduleRepeat(args.repeat);
    this.firstRun(repeat);
    const made = this.store.listSchedules(id.roomId).filter((t) => t.createdBy !== null).length;
    if (made >= SCHEDULE_MEMBER_MAX_PER_ROOM) {
      throw new CoreError(409, L('成员在这个群聊里最多可以建 {max} 个定时任务', 'Members can have at most {max} scheduled tasks in this chat', { max: SCHEDULE_MEMBER_MAX_PER_ROOM }));
    }
    const schedule = this.store.insertSchedule({ roomId: id.roomId, agentIds, prompt, repeat, enabled: false, nextRunAt: null, createdBy: id.agentId, pending: true });
    this.bus.publish({ type: 'schedule.updated', schedule });
    this.scheduleNotice(id, schedule, 'created');
    return { schedule: this.scheduleView(schedule) };
  }

  /** A member changes only tasks it created; any change pauses the task until the user switches it on again. */
  teamUpdateSchedule(id: TeamIdentity, args: { scheduleId: string; prompt?: string; repeat?: ScheduleRepeat; assignees?: string[] | null }) {
    const cur = this.ownSchedule(id, args.scheduleId);
    const agentIds = args.assignees === undefined ? cur.agentIds : this.scheduleAssignees(id, args.assignees);
    const prompt = args.prompt === undefined ? cur.prompt : this.schedulePrompt(args.prompt);
    const repeat = args.repeat === undefined ? cur.repeat : this.memberScheduleRepeat(args.repeat);
    if (args.repeat !== undefined) this.firstRun(repeat);
    const schedule = this.store.updateSchedule(cur.id, { agentIds, prompt, repeat, enabled: false, nextRunAt: null, pending: true });
    this.bus.publish({ type: 'schedule.updated', schedule });
    this.armScheduler();
    this.scheduleNotice(id, schedule, 'changed');
    return { schedule: this.scheduleView(schedule) };
  }

  teamDeleteSchedule(id: TeamIdentity, args: { scheduleId: string }) {
    const cur = this.ownSchedule(id, args.scheduleId);
    this.store.deleteSchedule(cur.id);
    this.bus.publish({ type: 'schedule.deleted', roomId: id.roomId, scheduleId: cur.id });
    this.armScheduler();
    this.scheduleNotice(id, cur, 'deleted');
    return { deleted: cur.id };
  }

  private ownSchedule(id: TeamIdentity, scheduleId: string): ScheduledTask {
    this.assertTeamMember(id);
    this.assertTeamWritable(id);
    const cur = this.store.getSchedule(scheduleId);
    if (!cur || cur.roomId !== id.roomId) throw new CoreError(404, L('没有这个定时任务', 'No such scheduled task'));
    if (cur.createdBy !== id.agentId) throw new CoreError(403, L('只能修改或删除你自己建的定时任务', 'You can only change or delete scheduled tasks you created'));
    return cur;
  }

  /** A member's choice of assignees: handles, `all` among them (null: every member), or none (itself). */
  private scheduleAssignees(id: TeamIdentity, handles: string[] | null | undefined): string[] | null {
    const list = (handles ?? []).map((h) => h.trim()).filter(Boolean);
    if (list.some((h) => handleKey(h.replace(/^@/, '')) === ALL_HANDLE)) return null;
    if (!list.length) return [id.agentId];
    return [...new Set(list.map((h) => this.teamAssignee(id, h)!))];
  }

  private memberScheduleRepeat(raw: ScheduleRepeat): ScheduleRepeat {
    const repeat = this.scheduleRepeat(raw);
    if (repeat.kind === 'interval' && repeat.minutes < SCHEDULE_MEMBER_MIN_INTERVAL_MINUTES) {
      throw new CoreError(400, L('成员建的定时任务间隔至少 {min} 分钟', 'A scheduled task made by a member needs an interval of at least {min} minutes', { min: SCHEDULE_MEMBER_MIN_INTERVAL_MINUTES }));
    }
    return repeat;
  }

  private scheduleView(t: ScheduledTask) {
    return {
      schedule_id: t.id,
      assignees: this.scheduleHandles(t),
      prompt: t.prompt,
      repeat: t.repeat,
      enabled: t.enabled,
      waiting_for_user: t.pending,
      next_run_at: t.nextRunAt,
      last_run_at: t.lastRunAt,
      last_result: t.lastResult,
      created_by: t.createdBy ? '@' + this.handleOf(t.createdBy) : 'user',
    };
  }

  private scheduleHandles(t: ScheduledTask): string[] {
    return t.agentIds ? t.agentIds.map((a) => '@' + this.handleOf(a)) : ['@' + ALL_HANDLE];
  }

  private scheduleNotice(id: TeamIdentity, t: ScheduledTask, what: 'created' | 'changed' | 'deleted') {
    const p = { handle: this.handleOf(id.agentId), assignees: this.scheduleHandles(t).join(' '), prompt: t.prompt.length > 60 ? `${t.prompt.slice(0, 60)}…` : t.prompt };
    this.systemNotice(
      id.roomId,
      what === 'created'
        ? L('@{handle} 新建了定时任务「{prompt}」（负责人 {assignees}），在定时任务里开启后才会运行', '@{handle} created the scheduled task “{prompt}” (assignees {assignees}); it runs once you switch it on under Scheduled tasks', p)
        : what === 'changed'
          ? L('@{handle} 修改了定时任务「{prompt}」，已暂停，重新开启后才会运行', '@{handle} changed the scheduled task “{prompt}”; it is paused until you switch it on again', p)
          : L('@{handle} 删除了定时任务「{prompt}」', '@{handle} deleted the scheduled task “{prompt}”', p),
    );
  }

  /** Test helper: resolves when no agent has queued or running work. */
  whenIdle(): Promise<void> {
    if (this.isIdle()) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.add(resolve));
  }

  /** `resume`: the user chose to continue the running turns at the next start (see `quitNotice`). */
  async shutdown(opts: { resume?: boolean } = {}): Promise<void> {
    this.started = false;
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
    if (this.idleTimer) clearInterval(this.idleTimer);
    this.idleTimer = null;
    if (this.scheduleTimer) clearTimeout(this.scheduleTimer);
    this.scheduleTimer = null;
    for (const t of this.busyRetries.values()) clearTimeout(t);
    this.busyRetries.clear();
    for (const t of this.waitTimers.values()) clearTimeout(t);
    this.waitTimers.clear();
    const cut = [...this.lanes.values()]
      .filter((st) => st.current)
      .map((st) => ({
        agentId: st.agentId,
        roomId: st.roomId,
        messageIds: st.turnMessages,
        beforeSend: st.codexPreparing,
        stoppedBeforeSend: st.current?.signal.reason === STOPPED_BEFORE_SEND,
        replyTo: st.turnMessages[0] ?? null,
        workflow: st.turnMessages.some((messageId) => this.workflowStepOf({ messageId }) !== null),
      }));
    for (const st of this.lanes.values()) {
      if (st.kick) clearImmediate(st.kick);
      st.kick = null;
      st.current?.abort();
    }
    // Agents waiting for a shared workspace stop waiting; their deliveries stay queued (persisted) for the next start.
    for (const lock of this.workspaceLocks.values()) for (const w of lock.waiters.splice(0)) w.grant(false);
    await Promise.race([this.whenRunningDone(), new Promise((r) => setTimeout(r, 2000))]);
    // All at once: each close can take seconds (stdin, then a kill), and the desktop app stops waiting after 15 s.
    await Promise.all([...this.sessions.values()].map((s) => s.close().catch(() => {})));
    this.sessions.clear();
    await Promise.all(this.sessionClosing.values());
    // A turn that had not stopped ends with its closed session.
    if (cut.length) await Promise.race([this.whenRunningDone(), new Promise((r) => setTimeout(r, 1000))]);
    for (const c of cut) {
      const deliveries = c.messageIds.flatMap(id => this.store.messageDeliveries(id).filter(d => d.agentId === c.agentId));
      // The native turn can report completion while shutdown is waiting. Its batch shares that outcome.
      if (deliveries.some(d => d.state === 'completed')) continue;
      const unsent = c.beforeSend ? deliveries.filter(d => d.state === 'interrupted' || d.state === 'dispatched' ||
        (d.state === 'queued' && !this.workflowPaused(d))) : [];
      this.quitNotice(c, opts.resume === true, unsent, unsent.length > 0);
    }
    this.pendingUserInputs.clear();
    this.teamTokens.clear();
    this.teamTokenByKey.clear();
  }

  // ---- internals: routing ----

  /**
   * `@handle /name args` (the whole message) addressed to a member of the room whose runtime offers `/name`: a built-in
   * command first, else a skill the member's runtime reported (see `prepareMessage`). Anything else, an unknown command
   * included, is ordinary chat.
   */
  private commandOf(roomId: string, text: string): { agent: Agent; spec: RuntimeCommand; args: string } | null {
    const c = parseSlashCommand(text);
    if (!c) return null;
    const agent = this.store.listMembers(roomId).find((a) => handleKey(a.handle) === handleKey(c.handle));
    if (!agent) return null;
    const spec = this.registry.get(agent.runtimeKind)?.describe().capabilities.commands?.find((x) => x.name === c.name);
    if (spec) return { agent, spec, args: c.args };
    const hit = this.skills.get(this.skillKey(this.inRoom(agent, roomId)));
    const s = hit?.find((x) => x.name.toLowerCase() === c.name);
    return s ? { agent, spec: { name: s.name, description: s.description, args: s.args ?? null, action: 'skill', source: s.source }, args: c.args } : null;
  }

  private skillKey(agent: Agent): string {
    return `${agent.id}\0${agent.workspace ?? ''}`;
  }

  private isCommand(d: DeliveryInfo): boolean {
    return this.store.getMessage(d.messageId)?.meta?.type === 'command';
  }

  private workflowStepOf(d: Pick<DeliveryInfo, 'messageId'>): WorkflowStepMeta | null {
    const meta = this.store.getMessage(d.messageId)?.meta;
    return meta?.type === 'workflowStep' ? meta : null;
  }

  /** A step of a blind review: its turn runs in a session of its own, without the chat around. */
  private workflowBlind(d: Pick<DeliveryInfo, 'messageId'>): boolean {
    const meta = this.workflowStepOf(d);
    const run = meta && this.store.getWorkflowRun(meta.runId);
    const step = run ? allSteps(run.def).find((x) => x.step.key === meta!.stepKey)?.step : undefined;
    return step?.kind === 'review' && !!step.blind;
  }

  private workflowPaused(d: Pick<DeliveryInfo, 'messageId'>): boolean {
    const step = this.workflowStepOf(d);
    return !!step && this.store.getWorkflowRun(step.runId)?.state === 'paused';
  }

  /** The step message a notice's turn answered (the message itself, or the reply it cut off). */
  private workflowStepBehind(messageId: string | null | undefined): boolean {
    const m = messageId ? this.store.getMessage(messageId) : undefined;
    if (!m) return false;
    if (m.meta?.type === 'workflowStep') return true;
    return !!m.replyTo && this.store.getMessage(m.replyTo)?.meta?.type === 'workflowStep';
  }

  /** A read-only review runs as a turn of its own (its read-only mode must not cover other requests, nor theirs it). */
  private isReadOnlyHandoff(d: DeliveryInfo): boolean {
    const m = this.store.getMessage(d.messageId);
    return !!m && readOnlyFor(m, d.agentId);
  }

  /**
   * Where a user message without an @mention goes: the room's default responders, else the members whose messages it
   * quotes, else the member that last posted a chat message after the user's previous message (a member it was handed
   * on to), else the members that previous message went to (even when their turn ended without a word), else the member
   * that last posted a chat message, else nobody.
   */
  private implicitTargets(roomId: string, quotedFrom: string[] = []): Agent[] {
    const members = this.store.listMembers(roomId);
    const defaults = new Set(this.store.defaultResponders(roomId));
    if (defaults.size) return members.filter((a) => defaults.has(a.id));
    const quoted = new Set(quotedFrom);
    if (members.some((a) => quoted.has(a.id))) return members.filter((a) => quoted.has(a.id));
    const since = this.store.lastReplier(roomId, this.store.lastDeliveredUserSeq(roomId));
    if (since) return members.filter((a) => a.id === since);
    const previous = new Set(this.store.lastUserRecipients(roomId));
    if (previous.size) return members.filter((a) => previous.has(a.id));
    const last = this.store.lastReplier(roomId);
    return members.filter((a) => a.id === last);
  }

  /**
   * Agent members addressed by @mentions in `text`, excluding the sender. `@all` (every agent member) counts only in the
   * user's messages: an agent quoting or explaining it would wake every member for nothing; agents name whom they mean.
   */
  private targetsOf(roomId: string, text: string, senderAgentId: string | null): Agent[] {
    const members = this.store.listMembers(roomId);
    const mentioned = new Set(parseMentions(text, [ALL_HANDLE, ...members.map((a) => a.handle)]));
    const all = senderAgentId === null && mentioned.has(ALL_HANDLE);
    return members.filter((a) => a.id !== senderAgentId && (all || mentioned.has(handleKey(a.handle))));
  }

  /** Creates one delivery per target (idempotent per message+agent) and queues/holds/skips it. */
  /**
   * `steer` (a user message sent with Ctrl+Enter): a target running a turn in this room whose runtime can take it gets
   * the message inside that turn; the other working targets are listed in `steer` and get it with their next turn.
   */
  private deliver(
    message: Message,
    targets: Agent[],
    origin: 'user' | 'agent',
    hop: number,
    outsideTurn = false,
    steer: SteerSkip[] | null = null,
    /** A handoff waiting for its source member's turn to end (DETAILED_DESIGN §16). */
    hold = false,
  ): DeliveryInfo[] {
    if (!targets.length) return [];
    const room = this.store.getRoom(message.roomId)!;
    const limit = room.autoHopLimit;
    const overLimit = origin === 'agent' && limit !== null && hop > limit;
    const created: DeliveryInfo[] = [];
    const restricted = new Set<string>();
    for (const agent of targets) {
      let state: 'queued' | 'held' | 'skipped' = 'queued';
      let error: string | null = null;
      if (this.restrictedDelivery({ origin, agentId: agent.id, messageId: message.id })) {
        state = 'skipped';
        error = RESTRICTED_ERROR;
        restricted.add(agent.id);
      } else if (origin === 'agent' && outsideTurn) {
        state = 'skipped';
        error = 'posted outside a turn: no automatic wake-up';
      } else if (overLimit) {
        state = 'skipped';
        error = `auto-collaboration hop limit ${limit} reached`;
      } else if ((origin === 'agent' && room.autoPaused) || hold) {
        state = 'held';
      }
      const d = this.store.createDelivery({
        roomId: room.id,
        messageId: message.id,
        agentId: agent.id,
        state,
        origin,
        hop,
        error,
      });
      if (!d) continue; // already delivered to this agent
      created.push(d);
      this.publishDelivery(d);
      if (d.state !== 'queued') continue;
      if (steer && this.steerOrQueue(d, agent, steer)) continue;
      // Relay setting `steer`: a mention from a member goes into the turn its target is running here, when it can.
      if (!steer && origin === 'agent' && this.relayDelivery() === 'steer' && this.steerOrQueue(d, agent, [])) continue;
      this.enqueue(d);
    }
    const blocked = created.filter((d) => restricted.has(d.agentId));
    if (blocked.length) {
      this.systemNotice(room.id, N('delivery.restricted', { seq: message.seq, who: blocked.map((d) => '@' + this.handleOf(d.agentId)) }), message.id);
    }
    const skipped = created.filter((d) => d.state === 'skipped' && !restricted.has(d.agentId));
    if (skipped.length) {
      const who = skipped.map((d) => '@' + this.handleOf(d.agentId));
      this.systemNotice(
        room.id,
        outsideTurn ? N('delivery.outsideTurn', { seq: message.seq, who }) : N('delivery.hopLimit', { limit, seq: message.seq, who }),
        message.id,
      );
    }
    const held = created.filter((d) => d.state === 'held');
    if (held.length && !hold) {
      this.systemNotice(room.id, N('delivery.held', { seq: message.seq, who: held.map((d) => '@' + this.handleOf(d.agentId)) }), message.id);
    }
    return created;
  }

  private enqueue(d: DeliveryInfo) {
    if (this.restrictedDelivery(d)) return this.skipRestricted([d]);
    const st = this.lane(d.agentId, d.roomId);
    st.queue.push(d);
    this.kick(st);
  }

  /**
   * Steer (see deliver): true when the delivery goes to the turn its target is running in this room. False when it
   * waits in the queue instead; a target that is working here is then listed in `skips`.
   */
  private steerOrQueue(d: DeliveryInfo, agent: Agent, skips: SteerSkip[]): boolean {
    const st = this.lane(agent.id, d.roomId);
    // Idle here, or waiting for its folder, or being stopped: the message goes with the turn that starts next.
    if (!st.current || st.current.signal.aborted) return false;
    const target = this.store.turnContext(d.id);
    if (target?.retry && !this.recoveryMatches(agent, d.roomId, target)) return false;
    // The runtime is letting its running turns end (Codex released for its app's update): nothing is added to them.
    if (this.runtimeHeld(agent.id)) return false;
    // A read-only review takes no other request (its read-only mode is for the review only).
    if (st.live?.readOnly || st.live?.blind) {
      skips.push({ agentId: agent.id, handle: agent.handle, reason: 'unsupported' });
      return false;
    }
    const session = this.sessions.get(`${agent.id}:${d.roomId}`);
    if (!session?.steer || !this.registry.get(agent.runtimeKind)?.describe().capabilities.steer) {
      skips.push({ agentId: agent.id, handle: agent.handle, reason: 'unsupported' });
      return false;
    }
    // The turn is still being prepared: nothing to add the message to yet.
    if (!st.live) return false;
    void this.steerInto(d, agent, session, st.live);
    return true;
  }

  /** Hands the message to the running turn; when the runtime does not take it, it waits for the next turn. */
  private async steerInto(d: DeliveryInfo, agent: Agent, session: AgentSession, live: LiveTurn): Promise<void> {
    const queue = () => {
      const cur = this.store.getDelivery(d.id);
      if (cur?.state === 'queued') this.enqueue(cur);
    };
    const m = this.store.getMessage(d.messageId);
    const room = this.store.getRoom(d.roomId);
    if (!m || !room) return queue();
    const raw = this.pendingUserInputs.get(m.id);
    const source: Message = raw ? { ...m, body: raw.body, contentRedacted: undefined, redactionUncertain: undefined } : m;
    const text = buildSteerText(
      {
        room,
        language: this.languageOf(agent.id, room.id),
        agentById: (id) => this.store.getAgent(id),
        seqOf: (mid) => this.store.getMessage(mid)?.seq,
        attachmentPath: this.files ? (x, a) => this.files!.pathFor(x.roomId, a.id, a.name) : undefined,
      },
      source,
    );
    const attachments = this.turnAttachments([m]).filter((a) => a.kind === 'image' || agent.runtimeKind === 'chat');
    // Out of the queue before it is sent: if the app stops before the answer, the restart finds it in flight (outcome
    // unknown) and does not send it again.
    this.publishDelivery(this.store.updateDelivery(d.id, { state: 'dispatched' }));
    let answer: SteerAnswer;
    try {
      answer = await session.steer!({ text, messageId: m.id, ...(attachments.length ? { attachments } : {}) });
    } catch (err) {
      answer = { ok: false, error: errorText(err) };
    }
    const cur = this.store.getDelivery(d.id);
    // Removed meanwhile (the room was cleared or deleted, or the member left).
    if (cur?.state !== 'dispatched') return;
    if (!answer.ok && !answer.unknown) {
      // Not taken: back in the queue for the next turn.
      this.publishDelivery(this.store.updateDelivery(d.id, { state: 'queued' }));
      return queue();
    }
    if (!answer.ok) {
      // Sent, but whether the turn took it is not known: the runtime may have acted on it, so it is not sent again.
      this.publishDelivery(this.store.updateDelivery(d.id, { state: 'dispatched', replyMessageId: live.slotId(), stamp: 'dispatched' }));
      this.publishDelivery(this.store.updateDelivery(d.id, { state: 'unknown', error: answer.error, stamp: 'finished' }));
      return;
    }
    // A relayed mention joins this turn's chain: what the turn says next counts one round further than it.
    const lane = this.lane(agent.id, room.id);
    if (lane.live === live) lane.turnHop = Math.max(lane.turnHop, d.hop);
    const key = `${agent.id}:${room.id}`;
    this.steeredIds.set(key, (this.steeredIds.get(key) ?? new Set()).add(m.id));
    this.publishDelivery(this.store.updateDelivery(d.id, { state: 'dispatched', replyMessageId: live.slotId(), stamp: 'dispatched' }));
    this.publishDelivery(this.store.updateDelivery(d.id, { state: 'accepted', stamp: 'accepted' }));
    if (live.ended) {
      // The runtime took it, but the turn ended before the answer came back: it shares that turn's end.
      this.publishDelivery(this.store.updateDelivery(d.id, { state: live.ended.state, error: live.ended.error, stamp: 'finished' }));
      return;
    }
    live.steered.push(cur);
    live.unreplied.push(cur);
  }

  /** Deferred drain so that deliveries created in the same tick are coalesced into one turn. */
  private kick(st: MemberLane) {
    if (!this.started || st.draining || st.kick) return;
    st.kick = setImmediate(() => {
      st.kick = null;
      void this.drain(st);
    });
  }

  /** Runs one member's turns in one chat, one after another. Its other chats have lanes of their own. */
  private async drain(st: MemberLane): Promise<void> {
    if (st.draining) return;
    st.draining = true;
    const { agentId, roomId } = st;
    try {
      // While the runtime holds new turns back (Codex released for its app's update) the messages stay queued: sent once
      // it lets go (resumeQueues).
      while (st.queue.length > 0 && this.started && !this.runtimeHeld(agentId)) {
        st.active = true;
        // A shared working directory is used by one agent at a time (no concurrent edits of the same files), unless
        // the chat lets its members share it at once: then nobody waits and each turn is told who else works there.
        const folder = this.workspaceKey(this.store.getAgent(agentId), roomId);
        const wanted = folder && !this.store.getRoom(roomId)?.parallelInFolder ? folder : null;
        const got = wanted ? await this.acquireWorkspace(st, wanted) : 'free';
        if (!got) {
          st.active = false;
          void this.releaseHandoffs(agentId, roomId);
          continue;
        }
        // The folder this turn holds (null: none, also when the chat started sharing it while this lane waited).
        const key = got === 'held' ? wanted : null;
        try {
          // The runtime started holding turns back while this lane waited for its folder: the messages stay queued.
          if (this.runtimeHeld(agentId)) break;
          // Queued messages go out together as one turn; a slash command or a workflow step is always a turn of its own.
          const inRoom = st.queue;
          const firstCommand = inRoom.findIndex((d) => this.isCommand(d) || this.isReadOnlyHandoff(d) || this.workflowStepOf(d) !== null);
          const picked = firstCommand === 0 ? inRoom.slice(0, 1) : firstCommand > 0 ? inRoom.slice(0, firstCommand) : inRoom;
          st.queue = st.queue.filter((d) => !picked.includes(d));
          // Re-read: a delivery may have been held (pause) since it was queued, or its sender / target restricted.
          const fresh = picked
            .map((d) => this.store.getDelivery(d.id))
            .filter((d): d is DeliveryInfo => d?.state === 'queued')
            // A step of a paused workflow stays queued; resuming the run queues it again.
            .filter((d) => !this.workflowPaused(d));
          this.skipRestricted(fresh.filter((d) => this.restrictedDelivery(d)));
          const batch = fresh.filter((d) => !this.restrictedDelivery(d));
          if (!batch.length) continue;
          const ac = new AbortController();
          st.current = ac;
          st.turnHop = Math.min(...batch.map((d) => d.hop));
          st.turnFolder = folder;
          st.turnMessages = batch.map((d) => d.messageId);
          st.pushed = new Set();
          this.setStatus(st, 'working');
          const agent = this.store.getAgent(agentId);
          const finishDelivery = agent && this.registry.get(agent.runtimeKind)?.reserveDelivery?.();
          try {
            await this.runBatch(agentId, roomId, batch, ac.signal);
          } catch (err) {
            for (const d of batch) {
              const cur = this.store.getDelivery(d.id);
              // A step of a paused workflow still queued was not sent: it waits for the resume.
              if (cur && !isTerminal(cur.state) && !(cur.state === 'queued' && this.workflowPaused(cur))) {
                this.publishDelivery(this.store.updateDelivery(d.id, { state: 'failed', error: errorText(err), stamp: 'finished' }));
              }
            }
          } finally {
            finishDelivery?.();
            st.current = null;
            st.codexPreparing = false;
            st.live = null;
            this.refreshSteer(st);
            st.turnFolder = null;
            st.turnMessages = [];
            st.pushed = new Set();
          }
        } finally {
          // Fail closed: while the native turn may still be running, the workspace stays taken and this lane's queue
          // waits (no new turn on that thread, nobody else in that directory).
          if (st.unsettled) {
            await st.unsettled;
            st.unsettled = null;
            const a = this.store.getAgent(agentId);
            if (a && this.started) {
              this.systemNotice(roomId, N('turn.settled', { handle: a.handle, released: key ? N('turn.settledReleased') : null }));
            }
          }
          if (key) this.releaseWorkspace(st, key);
          st.active = false;
          // Handoffs that waited for this member's turn here to end.
          void this.releaseHandoffs(agentId, roomId);
        }
      }
    } finally {
      st.draining = false;
    }
    this.setStatus(st, 'idle');
    this.notifyIdle();
  }

  private runtimeHeld(agentId: string): boolean {
    const agent = this.store.getAgent(agentId);
    return !!agent && this.registry.get(agent.runtimeKind)?.held?.() === true;
  }

  /** Lanes with queued messages try again (a runtime stopped holding them back). */
  resumeQueues(): void {
    for (const ln of this.lanes.values()) if (ln.queue.length) this.kick(ln);
  }

  private async runBatch(agentId: string, roomId: string, batch: DeliveryInfo[], signal: AbortSignal): Promise<void> {
    const member = this.store.getAgent(agentId);
    const room = this.store.getRoom(roomId);
    if (!member || !room) throw new Error('delivery references missing agent or room');
    let agent = member;
    batch = batch.filter(d => {
      const target = this.store.turnContext(d.id);
      if (!target?.retry || this.recoveryMatches(member, roomId, target)) return true;
      const reason = N('resume.contextChanged');
      this.publishDelivery(this.store.updateDelivery(d.id, { state:'failed', error:reason, stamp:'finished' }));
      this.systemNotice(roomId, reason, d.messageId);
      return false;
    });
    const withoutMissingOriginals = (list: DeliveryInfo[]) => list.filter((d) => {
      const m = this.store.getMessage(d.messageId);
      if (!m || m.senderKind !== 'user' || (!m.contentRedacted && !m.redactionUncertain) || this.pendingUserInputs.has(m.id)) return true;
      const reason = L(
        '这条消息的原文已不在内存中，存储的是遮盖后的副本或缺少旧版来源记录。本次未向 @{handle} 投递；请重新发送这条消息。',
        'The original message is no longer in memory. Its stored copy is redacted or has no older provenance record. It was not sent to @{handle}; please send the message again.',
        { handle: agent!.handle },
      );
      this.publishDelivery(this.store.updateDelivery(d.id, { state: 'failed', error: reason, stamp: 'finished' }));
      this.systemNotice(roomId, reason, m.id);
      return false;
    });
    batch = withoutMissingOriginals(batch);
    if (!batch.length) return;
    agent = this.workingMember(member, room);
    const sourcesOf = (list: DeliveryInfo[]) =>
      list
        .map((d) => this.store.getMessage(d.messageId))
        .filter((m): m is Message => !!m)
        .map((m) => {
          const raw = m.senderKind === 'user' ? this.pendingUserInputs.get(m.id) : undefined;
          return raw ? {
            ...m, body: raw.body, contentRedacted: undefined, redactionUncertain: undefined,
            meta: m.meta?.type === 'command' ? { ...m.meta, args: raw.commandArgs ?? '' } : m.meta,
          } : m;
        })
        .sort((x, y) => x.seq - y.seq);
    let sources = sourcesOf(batch);
    if (!sources.length) throw new Error('delivery references missing message');
    let source = sources.at(-1)!;
    const adapter = this.registry.get(agent.runtimeKind);
    if (!adapter) throw new Error(`runtime ${agent.runtimeKind} not registered`);
    const runtime = agent.runtimeKind;
    // Messages the user added to this turn while it ran (steer) end with it.
    const steered: DeliveryInfo[] = [];
    const setBatch = (patch: Parameters<Store['updateDelivery']>[1]) => {
      for (const d of [...batch, ...steered]) this.publishDelivery(this.store.updateDelivery(d.id, patch));
    };

    // `/new`: no runtime call; the next turn opens a new native session.
    const asked = source.meta?.type === 'command' ? source.meta : null;
    if (asked && adapter.describe().capabilities.commands?.some((x) => x.name === asked.name && x.action === 'session')) {
      const old = this.resetSession(agent.id, room.id);
      await old?.unload?.().catch(() => {});
      await old?.close().catch(() => {});
      const n = N('command.newSession', { handle: agent.handle, runtime: adapter.describe().label });
      const reply = this.store.insertMessage({
        roomId: room.id,
        kind: 'chat',
        senderKind: 'agent',
        senderId: agent.id,
        body: zhText(n),
        meta: { type: 'notice', notice: n },
        status: 'complete',
        replyTo: source.id,
      });
      this.bus.publish({ type: 'message.created', message: reply });
      setBatch({ state: 'completed', replyMessageId: reply.id, stamp: 'finished' });
      return;
    }
    // `/diff`: no runtime call; Harness Team reads the git changes of the member's working folder.
    if (asked && adapter.describe().capabilities.commands?.some((x) => x.name === asked.name && x.action === 'diff')) {
      const reply = this.store.insertMessage(await this.diffReply(agent, room, source.id));
      this.bus.publish({ type: 'message.created', message: reply });
      setBatch({ state: 'completed', replyMessageId: reply.id, stamp: 'finished' });
      return;
    }

    // A blind review runs in a new native session that is closed after the turn (workflow steps are turns of their own).
    const blind = batch.some((d) => this.workflowBlind(d));
    const dropBlind = (s: AgentSession) => {
      if (!blind) return;
      // Not every session can unload (Claude's only closes): close it in any case.
      void (async () => {
        await s.unload?.().catch(() => {});
        await s.close().catch(() => {});
      })();
    };
    let session: AgentSession;
    const lane = this.lane(agent.id, room.id);
    lane.codexPreparing = runtime === 'codex';
    const bound = this.store.getBinding(agent.id, roomId);
    const target: ResumeTarget = { workspace: this.memberDir(agent, roomId), nativeSessionId:
      bound?.status === 'active' && (!usesRoomWorkspace(runtime) || (bound.workspace && agent.workspace && sameFolder(bound.workspace, agent.workspace))) ? bound.nativeSessionId : null };
    // A parked retry may be picked up again after a session choice. Keep its original guard until open succeeds.
    for (const d of batch) if (!this.store.turnContext(d.id)?.retry) this.store.recordTurnContext(d.id, target);
    const preparingAt = new Date().toISOString();
    try {
      // The settings this batch runs on (a billing report from it counts only while they are the member's).
      this.turnEpoch.set(`${agent.id}:${room.id}`, this.configEpoch.get(agent.id) ?? 0);
      session = await this.sessionFor(agent, room.id, blind);
      for (const d of batch) this.store.recordTurnContext(d.id, { ...target, nativeSessionId: session.nativeSessionId });
    } catch (err) {
      if (err instanceof SessionChoicePending && signal.reason !== STOPPED_BEFORE_SEND) {
        // Kept `queued`; sent once the user chose what to do with the lost session (or after a restart).
        const key = `${agent.id}:${room.id}`;
        this.parked.set(key, [...(this.parked.get(key) ?? []), ...batch]);
        return;
      }
      // Only what is still waiting for this turn fails: a step cancelled meanwhile stays as it is, a paused one queued.
      batch = batch.map((d) => this.store.getDelivery(d.id)).filter((d): d is DeliveryInfo => d?.state === 'queued' && !this.workflowPaused(d));
      if (!batch.length) return;
      if (signal.reason === STOPPED_BEFORE_SEND) {
        setBatch({ state: 'interrupted', error: STOPPED_BEFORE_SEND, stamp: 'finished' });
        return;
      }
      const startFailed = L('无法启动运行时会话：{error}', 'Could not start the runtime session: {error}', { error: errorNotice(err) });
      const failed = this.store.insertMessage({
        roomId: room.id,
        kind: 'chat',
        senderKind: 'agent',
        senderId: agent.id,
        body: zhText(startFailed),
        meta: { type: 'notice', notice: startFailed },
        status: 'failed',
        replyTo: source.id,
      });
      this.bus.publish({ type: 'message.created', message: failed });
      const error = err instanceof RpcProcessExit
        ? N('turn.runtimeProcessExit', { reason: err.message, exitCode: err.exitCode, beforeSend: 1, preparingAt })
        : errorText(err);
      setBatch({ state: 'failed', replyMessageId: failed.id, error, stamp: 'finished' });
      return;
    }

    // Preparing the session awaited: the member or the sender may have been switched to restricted mode (or the room
    // paused) meanwhile. Check every delivery again right before sending; what restricted mode forbids now is skipped
    // with its notice, never sent, and the rest goes out as a smaller batch (or nothing at all).
    const still = batch
      .map((d) => this.store.getDelivery(d.id))
      .filter((d): d is DeliveryInfo => d?.state === 'queued')
      // Its workflow paused meanwhile: the step stays queued for the resume.
      .filter((d) => !this.workflowPaused(d));
    this.skipRestricted(still.filter((d) => this.restrictedDelivery(d)));
    batch = withoutMissingOriginals(still.filter((d) => !this.restrictedDelivery(d)));
    agent = this.inRoom(this.store.getAgent(agentId), roomId) ?? agent;
    sources = sourcesOf(batch);
    if (!sources.length) return dropBlind(session);
    if (lane.codexPreparing && signal.aborted) {
      setBatch({ state: 'interrupted', error: signal.reason === STOPPED_BEFORE_SEND ? STOPPED_BEFORE_SEND : null, stamp: 'finished' });
      return dropBlind(session);
    }
    source = sources.at(-1)!;

    // A slash command runs natively on its own: no envelope, no images, the read cursors stay where they are. A skill
    // does too, unless the runtime takes it next to the normal turn text (skillContext): then it is an ordinary turn.
    const command = source.meta?.type === 'command' ? source.meta : null;
    const bare = !!command && !(command.skill && adapter.describe().capabilities.skillContext);
    // Envelope: the triggering messages plus other unseen chat since this agent's cursor, each with its source.
    // Up to the next command queued for this agent here: it is a turn of its own, and what follows it belongs to the
    // turn after it (neither as context nor behind the cursors of this one).
    const nextCommand = this.lane(agent.id, room.id)
      .queue.filter((d) => this.isCommand(d))
      .map((d) => this.store.getMessage(d.messageId)?.seq ?? Infinity);
    const upTo = Math.min(this.store.maxSeq(room.id), Math.min(...nextCommand) - 1);
    const cursor = this.store.getCursor(agent.id, room.id);
    const triggerIds = new Set(sources.map((m) => m.id));
    // Messages the user added to an earlier turn of this member here (steer) were seen in that turn.
    const steeredKey = `${agent.id}:${room.id}`;
    const steeredBefore = this.steeredIds.get(steeredKey) ?? new Set<string>();
    const unseen = this.store.chatSince(room.id, cursor, upTo, CONTEXT_COUNT + sources.length + steeredBefore.size);
    const context = unseen.messages.filter((m) => !triggerIds.has(m.id) && m.senderId !== agent.id && !steeredBefore.has(m.id));
    const shown = context.slice(-CONTEXT_COUNT);
    // Unseen chat from others that did not fit. The read cursor will stop just before the oldest of them, so the
    // default get_messages returns them; the envelope cursor still moves on (context is never repeated).
    const omittedInfo = this.store.chatOmitted(room.id, cursor, upTo, agent.id, [...triggerIds, ...shown.map((m) => m.id), ...steeredBefore]);
    for (const id of steeredBefore) if ((this.store.getMessage(id)?.seq ?? 0) <= upTo) steeredBefore.delete(id);
    if (!steeredBefore.size) this.steeredIds.delete(steeredKey);
    const omitted = omittedInfo.count;
    // A read cursor behind the envelope cursor marks an earlier backlog the agent has not read yet (an older envelope
    // omitted it, or get_messages only paged part of it): keep it there. Otherwise stop before this envelope's
    // omissions, or move to the latest message when nothing was omitted. Both cursors only ever move forward.
    const readSeq = this.store.getReadCursor(agent.id, room.id);
    const readUpTo = readSeq < cursor ? readSeq : omittedInfo.firstSeq === null ? upTo : omittedInfo.firstSeq - 1;
    const teamMcp = (this.teamBaseUrl !== null || agent.runtimeKind === 'chat') && adapter.describe().capabilities.teamMcp;
    const resetKey = `${agent.id}:${room.id}`;
    const sessionReset = !bare && !blind && this.sessionReset.delete(resetKey);
    const language = this.languageOf(agent.id, room.id);
    // A bare command is sent as "/name args" (below), so no envelope is built for it.
    const text = bare
      ? ''
      : buildEnvelope({
          room,
          language,
          self: agent,
          sessionReset,
          folderPeers: this.folderPeers(agent, room.id),
          ...(room.projectDir && room.extraDirs.length ? { projectFolders: { main: room.projectDir, others: room.extraDirs } } : {}),
          members: this.store.listMembers(room.id),
          blind,
          triggers: sources,
          // A blind review sees no chat around the step.
          context: blind ? [] : shown,
          omitted: blind ? 0 : omitted,
          teamMcp,
          restricted: this.isRestricted(agent),
          // A language change (or Team MCP coming or going) makes the session's standing text out of date: full rules again.
          standing: this.standing.get(session) === instructionsVersion(buildTeamInstructions(teamMcp, language)),
          agentById: (id) => this.store.getAgent(id),
          seqOf: (mid) => this.store.getMessage(mid)?.seq,
          attachmentPath: this.files ? (m, a) => this.files!.pathFor(m.roomId, a.id, a.name) : undefined,
        });
    // Images of the triggering messages go to the runtime as images; everything else is only named in the text.
    // Chat members get every attachment (the adapter sends what the model accepts and names the rest).
    const attachments = bare ? [] : this.turnAttachments(this.withHandoffRequests(sources, agent.id)).filter((a) => a.kind === 'image' || agent.runtimeKind === 'chat');

    // The "slot" is an empty placeholder shown while the agent works; the first real output fills it.
    // Every later output (another assistant message, a tool activity, an approval) becomes its own message.
    const newSlot = () => {
      const m = this.store.insertMessage({
        roomId: room.id,
        kind: 'chat',
        senderKind: 'agent',
        senderId: agent.id,
        body: '',
        status: 'streaming',
        replyTo: source.id,
      });
      this.bus.publish({ type: 'message.created', message: m });
      return m;
    };
    let slot = newSlot();
    let slotFilled = false;
    let quotaReached: Extract<TurnEvent, { type: 'quota.reached' }> | undefined;
    let replied = false;
    // A read-only review (always a turn of its own) runs in the runtime's read-only mode; the next turn is back on the
    // member's own setting. Without such a mode it fails rather than run with write access.
    const review = sources.find((m) => readOnlyFor(m, agent.id));
    const permissionMode = review ? (READ_ONLY_MODES[agent.runtimeKind] ?? null) : agent.permissionMode;
    const turnDir = this.memberDir(agent, room.id);
    const live: LiveTurn = { slotId: () => slot.id, steered, unreplied: [], ended: null, cwd: turnDir, ...(review ? { readOnly: true } : {}), ...(blind ? { blind: true } : {}), ...(bare ? { command: true } : {}) };
    // F3: recorded on the turn's messages, for a later handoff of this turn.
    let nativeTurnId: string | undefined;
    const turnMessages = new Set<string>();
    /** The runtime's text, redacted as it arrives: `stream.shown` is what was stored and sent so far. */
    const texts = new Map<string, { id: string; stream: StreamRedactor }>();
    const activities = new Map<string, string>();
    const approvals = new Map<string, string>();
    const dirty = new Set<string>();
    let flushTimer: NodeJS.Timeout | null = null;

    const flush = () => {
      flushTimer = null;
      for (const t of texts.values()) if (dirty.has(t.id)) this.store.updateMessage(t.id, { body: t.stream.shown, contentRedacted: t.stream.redacted });
      dirty.clear();
    };
    const update = (id: string, patch: Parameters<Store['updateMessage']>[1]) => {
      const m = this.store.updateMessage(id, patch);
      this.bus.publish({ type: 'message.updated', message: m });
    };
    const markReplied = () => {
      for (const d of live.unreplied.splice(0)) this.publishDelivery(this.store.updateDelivery(d.id, { stamp: 'replied' }));
      if (replied) return;
      replied = true;
      setBatch({ stamp: 'replied' });
    };
    const claim = (kind: MessageKind, meta: MessageMeta, body: string, status: MessageStatus): string => {
      markReplied();
      if (!slotFilled) {
        slotFilled = true;
        turnMessages.add(slot.id);
        update(slot.id, { kind, meta, body, status });
        return slot.id;
      }
      // The id belongs to the turn before the row is written: if storing fails after the row was committed (reading it
      // back), the end of the turn still finds it and closes it (an approval as cancelled), so nothing stays pending.
      const id = randomUUID();
      turnMessages.add(id);
      const m = this.store.insertMessage({
        id,
        roomId: room.id,
        kind,
        senderKind: 'agent',
        senderId: agent.id,
        body,
        status,
        replyTo: source.id,
        meta,
      });
      this.bus.publish({ type: 'message.created', message: m });
      return m.id;
    };
    const textFor = (itemId: string | undefined, phase: string | null | undefined) => {
      const key = itemId ?? '_';
      let t = texts.get(key);
      if (!t) {
        const meta: MessageMeta = { type: 'chat', runtime, nativeTurnId, nativeItemId: itemId, phase: phase ?? null, billing: this.turnBilling.get(sinkKey) ?? this.ownBilling(agent), cwd: turnDir };
        t = { id: claim('chat', meta, '', 'streaming'), stream: new StreamRedactor() };
        texts.set(key, t);
      }
      return t;
    };
    // After `@all /compact` several members answer the same message: their notices say whose they are.
    const fromAll = source.meta?.type === 'command' && source.meta.agentId === ALL_HANDLE;
    const notice = (raw: NoticeText | string) => {
      let n = fromAll ? N('command.memberNotice', { handle: agent.handle, text: raw }) : raw;
      if (slotFilled) return this.systemNotice(room.id, n, source.id);
      const safe = redactLocalized(n).value;
      const contentRedacted = JSON.stringify(safe) !== JSON.stringify(n);
      n = safe;
      // Nothing of the reply yet: the empty placeholder becomes the notice and a new placeholder goes below it, so
      // notices sent before the reply (session ready, workspace trust…) are not listed after it.
      const body = typeof n === 'string' ? n : zhText(n);
      const meta: MessageMeta | null = typeof n === 'string' ? null : { type: 'notice', notice: n };
      update(slot.id, { kind: 'system', sender: { kind: 'system', id: 'system' }, body, contentRedacted, status: 'complete', meta });
      slot = newSlot();
      setBatch({ replyMessageId: slot.id });
    };

    const onEvent = (ev: TurnEvent) => {
      switch (ev.type) {
        case 'turn.started':
          nativeTurnId = ev.nativeTurnId;
          // The runtime confirmed it accepted the input as a native turn.
          setBatch({ state: 'accepted', stamp: 'accepted' });
          if (!live.started) {
            live.started = true;
            this.refreshSteer(this.lane(agent.id, room.id));
          }
          return;
        case 'text.delta': {
          if (!ev.text) return;
          const t = textFor(ev.itemId, ev.phase);
          // A secret can arrive split over several deltas: the end of the text still arriving is held back until
          // it is clear (see StreamRedactor), and the rest is redacted once.
          const offset = t.stream.shown.length;
          const out = t.stream.push(ev.text);
          if (!out) return;
          dirty.add(t.id);
          this.bus.publish({ type: 'message.delta', roomId: room.id, messageId: t.id, offset, delta: out.append });
          if (!flushTimer) flushTimer = setTimeout(flush, FLUSH_MS);
          return;
        }
        case 'text.done': {
          // Authoritative final text of one native message.
          const t = textFor(ev.itemId, ev.phase);
          dirty.delete(t.id);
          const meta = ev.questions?.length ? this.store.getMessage(t.id)?.meta : null;
          update(t.id, { body: t.stream.replaceAll(ev.text), contentRedacted: t.stream.redacted, status: 'complete',
            ...(meta?.type === 'chat' && !meta.questionnaire && { meta: { ...meta, questionnaire: { questions: ev.questions! } } }),
          });
          return;
        }
        case 'activity': {
          const meta: MessageMeta = {
            type: 'activity',
            runtime,
            nativeTurnId,
            nativeItemId: ev.itemId,
            activity: ev.activity,
            title: redactText(ev.title),
            detail: capActivityDetail(ev.detail ? redactText(ev.detail) : ev.detail),
            nativeStatus: ev.nativeStatus ?? null,
            cwd: turnDir,
            ...(ev.files?.length ? { files: capFileChanges(ev.files) } : {}),
            ...(ev.label ? { label: ev.label } : {}),
          };
          const status: MessageStatus = ev.done ? (ev.failed ? 'failed' : 'complete') : 'streaming';
          const existing = activities.get(ev.itemId);
          if (existing) update(existing, { body: meta.title, meta, status });
          else activities.set(ev.itemId, claim('activity', meta, meta.title, status));
          return;
        }
        case 'approval.requested': {
          const options: ApprovalDecision[] = ev.options.includes('deny') ? ev.options : [...ev.options, 'deny'];
          // Asked by Harness Team itself (askInTurn): answered here, whatever the runtime can answer.
          const answerable = !!session.respondApproval || this.ownApprovals.has(ev.nativeRequestId);
          const meta: MessageMeta = {
            type: 'approval',
            runtime,
            nativeTurnId,
            nativeItemId: ev.itemId ?? null,
            nativeRequestId: ev.nativeRequestId,
            nativeMethod: ev.nativeMethod,
            // Shown exactly as it will run: a redacted card could hide the part that executes (`--password "$(…)"`).
            title: ev.title,
            detail: ev.detail ?? null,
            state: 'pending',
            options: answerable ? options : [],
            // A web page request, a browser action or an app on the desktop has nothing to do with the project folder.
            workspace: ev.nativeMethod.startsWith('ht/browser_') || ev.nativeMethod.startsWith('ht/desktop_')
              ? null
              : (agent.workspace ?? (agent.runtimeKind === 'chat' && ev.nativeMethod !== 'chat/fetch_url' && !ev.nativeMethod.startsWith('chat/browser_') ? (room.projectDir ?? null) : null)),
            ...(ev.label ? { label: ev.label } : {}),
            ...(ev.reason ? { reason: redactStrings(ev.reason) } : {}),
            ...(ev.prefix ? { prefix: ev.prefix } : {}),
            ...(ev.scope ? { scope: ev.scope } : {}),
            ...(ev.form ? { form: ev.form } : {}),
          };
          const id = claim('approval', meta, meta.title, 'streaming');
          approvals.set(ev.nativeRequestId, id);
          if (answerable) {
            this.liveApprovals.set(id, { agentId: agent.id, roomId: room.id, session, nativeRequestId: ev.nativeRequestId, options, form: ev.form ?? null });
          }
          return;
        }
        case 'approval.resolved': {
          const id = approvals.get(ev.nativeRequestId);
          if (!id) return;
          this.liveApprovals.delete(id);
          const cur = this.store.getMessage(id);
          if (cur?.meta?.type !== 'approval' || cur.meta.state !== 'pending') return;
          const cancelled = ev.decision === 'cancelled';
          update(id, {
            status: 'complete',
            meta: { ...cur.meta, state: cancelled ? 'cancelled' : 'resolved', decision: ev.decision ? redactText(ev.decision) : (ev.decision ?? null) },
          });
          return;
        }
        case 'notice':
          notice(ev.notice ?? ev.text);
          return;
        case 'quota.reached':
          quotaReached = ev;
          return;
        case 'config.effective': {
          const e = redactStrings(ev.effective);
          this.recordEffective(agent.id, e);
          if (e.mismatch) notice(N('turn.mismatch', { text: e.mismatch }));
          return;
        }
        case 'permission.effective': {
          // Shown in the chat only when it changed: a warning repeated on every turn would just be noise.
          const p = redactStrings(ev.permission);
          if (this.recordPermission(agent.id, p)) {
            for (const w of [p.mismatch, p.risky]) if (w) notice(N('turn.mismatch', { text: w }));
          }
          return;
        }
      }
    };

    // Stored != dispatched != accepted != replied: "dispatched" only once the runtime is about to receive the turn.
    setBatch({ state: 'dispatched', replyMessageId: slot.id, stamp: 'dispatched' });
    // A blind review saw none of the chat: the member's own session still gets it next time.
    if (!bare && !blind) {
      this.store.advanceCursor(agent.id, room.id, upTo);
      this.store.advanceReadCursor(agent.id, room.id, readUpTo);
    }
    let result: TurnResult;
    const replyRef = { replyMessageId: () => slot.id, status: 'running' };
    this.lastReply.set(`${agent.id}:${room.id}`, replyRef);
    lane.live = live;
    this.refreshSteer(lane);
    const sinkKey = `${agent.id}:${room.id}`;
    this.turnSinks.set(sinkKey, { emit: onEvent, signal, permissionMode, readOnly: !!review });
    this.turnBilling.delete(sinkKey);
    try {
      // The agent's saved model/effort at turn start: adapters apply it natively before the turn, never mid-turn. A
      // native command that takes no settings leaves them pending for the next turn.
      const takesConfig = !(bare && adapter.describe().capabilities.commandsSkipConfig);
      if (takesConfig && this.configPending.delete(agent.id)) this.publishAgent(agent.id);
      // A runtime without a read-only mode runs the review on its read tools (pi, readOnlyReview); any other fails it.
      result = review && !permissionMode && readOnlyReason(agent)
        ? { status: 'failed', error: L('@{handle} 的运行时无法保证只读，复核没有开始', 'The runtime of @{handle} cannot guarantee read-only; the review did not start', { handle: agent.handle }) }
        : await session.runTurn(
        {
          text: bare ? `/${command!.name}${command!.args ? ` ${command!.args}` : ''}` : text,
          messageId: source.id,
          ...(runtime === 'codex' && { onDispatch: () => { lane.codexPreparing = false; } }),
          config: { model: agent.model, effort: agent.effort, permissionMode, ...(review ? { readOnlyReview: true } : {}), ...(agent.chrome ? { chrome: true } : {}), ...(agent.speed ? { speed: agent.speed } : {}), ...(agent.contextWindow ? { contextWindow: agent.contextWindow } : {}), ...(agent.autoCompact ? { autoCompact: agent.autoCompact } : {}) },
          ...(attachments.length ? { attachments } : {}),
          ...(command
            ? { command: { name: command.name, args: command.args, ...(command.skill ? { skill: { path: this.skills.get(this.skillKey(agent))?.find(s => s.name === command.name)?.path ?? null } } : {}) } }
            : {}),
        },
        onEvent,
        signal,
      );
    } catch (err) {
      result = { status: 'failed', error: errorText(err) };
    }
    // Shutdown's deadline can expire while Codex is still validating settings. Closing its connection afterwards
    // must not overwrite the interrupted originals already recorded with their recovery card.
    if (result.status === 'failed' && lane.codexPreparing) {
      if (signal.reason === STOPPED_BEFORE_SEND || (!this.started && batch.every(d => this.store.getDelivery(d.id)?.state === 'interrupted'))) {
        result = { status: 'interrupted' };
      }
    }
    this.turnSinks.delete(sinkKey);
    this.onBrowserTurnEnd?.(signal);
    for (const own of [...this.ownApprovals.values()]) if (own.key === sinkKey) own.settle('cancelled');
    // What the runtime said goes into the chat, the database and the browser without secrets.
    if (result.error) result = { ...result, error: redactStrings(result.error) };
    replyRef.status = result.status;
    if (result.nativeSettled) {
      this.lane(agent.id, room.id).unsettled = result.nativeSettled;
      this.systemNotice(
        room.id,
        N('turn.unsettled', { handle: agent.handle, folder: agent.workspace ? N('turn.unsettledFolder', { path: agent.workspace }) : null }),
      );
    }
    if (flushTimer) clearTimeout(flushTimer);
    flush();
    // Nothing of this turn can be answered any more.
    for (const id of approvals.values()) this.liveApprovals.delete(id);

    // Close out everything this turn produced with the runtime-confirmed terminal state.
    const finalStatus: MessageStatus = result.status === 'completed' ? 'complete' : result.status;
    for (const id of turnMessages) {
      const m = this.store.getMessage(id);
      if (!m || m.status !== 'streaming') continue;
      if (m.meta?.type === 'approval') {
        update(id, { status: 'complete', meta: { ...m.meta, state: 'cancelled' } });
        continue;
      }
      const t = [...texts.values()].find((x) => x.id === id);
      const status = m.kind === 'activity' && result.status === 'completed' ? 'complete' : finalStatus;
      if (t) {
        // The end that was held back while the text was arriving is sent now.
        const offset = t.stream.shown.length;
        const rest = t.stream.end();
        if (rest) this.bus.publish({ type: 'message.delta', roomId: room.id, messageId: id, offset, delta: rest.append });
      }
      update(id, t ? { body: t.stream.shown, contentRedacted: t.stream.redacted, status } : { status });
    }
    const failedText = N('turn.failed', { error: result.error ?? L('未知错误', 'unknown error') });
    const done = command ? N('command.done', { name: command.name }) : N('turn.noText');
    if (result.status === 'failed' && quotaReached) {
      this.quotaNotice(room.id, agent, quotaReached.notice, quotaReached.resetsAt, sources.map((m) => m.id), source.id, turnDir, slotFilled ? undefined : slot.id);
    } else if (!slotFilled) {
      const n = result.status === 'failed' ? failedText : result.status === 'completed' ? done : null;
      update(slot.id, n ? { body: zhText(n), status: finalStatus, meta: { type: 'notice', notice: n, billing: this.turnBilling.get(sinkKey) ?? this.ownBilling(agent) } } : { body: '', status: finalStatus });
    } else if (result.status === 'failed') {
      notice(failedText);
    } else if (command && result.status === 'completed' && !texts.size) {
      // A command that only showed activity (e.g. Codex's compaction item) still says it ran.
      notice(done);
    }
    lane.live = null;
    this.refreshSteer(lane);
    live.ended = { state: result.status, error: result.error ? zhOf(result.error) : null };
    const deliveryError = result.runtimeExited && result.error
      ? N('turn.runtimeProcessExit', { reason: result.error, exitCode: result.runtimeExited.code, beforeSend: result.runtimeExited.beforeSend ? 1 : 0, preparingAt })
      : signal.reason === STOPPED_BEFORE_SEND && result.status === 'interrupted' ? STOPPED_BEFORE_SEND : zhOf(result.error) || null;
    setBatch({ state: result.status, error: deliveryError, stamp: 'finished' });
    this.recordUsage(room, agent, slot.id, result);
    if (blind) dropBlind(session);
    else {
      this.saveAdapterState(agent.id, room.id, session);
      void this.readContext(agent.id, room.id, session);
    }

    // Route @mentions in the completed reply. Interrupted/failed turns never wake anyone automatically, and neither
    // does the output of a built-in slash command (a skill's reply is ordinary chat).
    if (session.effective) this.recordEffective(agent.id, session.effective);
    if (result.status === 'completed' && (!command || command.skill)) {
      const st = this.lane(agent.id, room.id);
      const hop = Math.max(Math.min(...batch.map((d) => d.hop)), st.turnHop) + 1;
      // A workflow step's reply does not wake the members of its run: the workflow hands the work on to them.
      const stepMeta = batch.map((d) => this.workflowStepOf(d)).find((x) => !!x);
      const inRun = new Set(stepMeta ? Object.values(this.store.getWorkflowRun(stepMeta.runId)?.bindings ?? {}) : []);
      for (const id of turnMessages) {
        const m = this.store.getMessage(id);
        if (!m || m.kind !== 'chat' || m.status !== 'complete' || !m.body.trim()) continue;
        if (m.meta?.type === 'chat' && m.meta.questionnaire) continue; // A question addresses the user.
        const all = this.targetsOf(room.id, m.body, agent.id);
        if (all.length) update(m.id, { mentions: all.map((a) => a.handle) });
        // Agents already woken via send_message in this turn see this reply as context on their next turn instead.
        this.deliver(m, all.filter((a) => !st.pushed.has(a.id) && !inRun.has(a.id)), 'agent', hop);
      }
    }
  }

  /**
   * Same directory => same key, however it is spelled (see pathKey). Agents without a workspace never wait. A chat
   * member that may write (a permission mode other than read-only) works in the room's project folder, so it takes
   * that folder's turn like a coding member there.
   */
  /** The reply to `/diff`: the member's uncommitted changes as a file-change card, or a notice saying why there are none. */
  private async diffReply(member: Agent, room: Room, replyTo: string): Promise<Parameters<Store['insertMessage']>[0]> {
    const agent = this.inRoom(member, room.id);
    const dir = agent.workspace ?? (chatMayWrite(agent) ? (room.projectDir ?? null) : null);
    const base = { roomId: room.id, kind: 'chat' as const, senderKind: 'agent' as const, senderId: agent.id, replyTo };
    const notice = (n: NoticeText, status: MessageStatus = 'complete') =>
      ({ ...base, body: zhText(n), meta: { type: 'notice' as const, notice: n, cwd: dir }, status });
    if (!dir) return notice(N('command.diffNoFolder', { handle: agent.handle }));
    const result = await workspaceDiff(dir).catch((err) => ({ ok: false as const, reason: 'failed' as const, error: errorText(err) }));
    if (!result.ok) {
      if (result.reason === 'notRepo') return notice(N('command.diffNotRepo', { handle: agent.handle, dir }));
      return notice(N('command.diffFailed', { handle: agent.handle, error: redactText(result.error ?? '') }), 'failed');
    }
    if (!result.files.length) return notice(N('command.diffClean', { handle: agent.handle, dir }));
    const paths = result.files.map((f) => f.path);
    const list = paths.slice(0, 5).join(', ') + (paths.length > 5 ? ', …' : '');
    const label = N('tool.files', { n: paths.length, list: redactText(list) });
    const meta: MessageMeta = {
      type: 'activity',
      runtime: agent.runtimeKind,
      // Its own "turn", so the changed-files summary groups these files under it.
      nativeTurnId: `ht-diff:${replyTo}`,
      nativeItemId: `ht-diff:${replyTo}`,
      activity: 'fileChange',
      title: zhText(label),
      detail: null,
      nativeStatus: 'completed',
      cwd: dir,
      files: capFileChanges(result.files),
      label,
    };
    return { ...base, kind: 'activity', body: meta.title, meta, status: 'complete' };
  }

  private workspaceKey(member: Agent | undefined, roomId: string): string | null {
    if (!member) return null;
    const dir = member.runtimeKind === 'chat' && !chatMayWrite(member)
      ? this.inRoom(member, roomId).workspace : this.memberDir(member, roomId);
    return dir ? pathKey(dir) : null;
  }

  /**
   * Other members running a turn in this member's working folder now (only possible where a chat lets members share
   * a folder at once). Messages of a turn in another chat are not named.
   */
  private folderPeers(agent: Agent, roomId: string): FolderPeer[] {
    const folder = this.workspaceKey(agent, roomId);
    if (!folder) return [];
    const peers: FolderPeer[] = [];
    for (const st of this.lanes.values()) {
      if ((st.agentId === agent.id && st.roomId === roomId) || !st.current || st.turnFolder !== folder) continue;
      const peer = this.store.getAgent(st.agentId);
      if (!peer) continue;
      const ids = [...st.turnMessages, ...(st.live?.steered.map((d) => d.messageId) ?? [])];
      const seqs = ids.map((m) => this.store.getMessage(m)?.seq).filter((n): n is number => n !== undefined);
      peers.push({ handle: peer.handle, seqs: st.roomId === roomId ? [...new Set(seqs)].sort((a, b) => a - b) : null });
    }
    return peers;
  }

  /**
   * Waits until this lane may use the workspace (one turn at a time per folder, also for one member's own chats).
   * Resolves false if the user cancelled the wait (interrupt); the lane's queued deliveries are then marked
   * interrupted without being dispatched.
   */
  private async acquireWorkspace(st: MemberLane, key: string): Promise<'held' | 'free' | false> {
    const { agentId, roomId } = st;
    const laneKey = `${agentId}:${roomId}`;
    const lock = this.workspaceLocks.get(key);
    if (!lock) {
      this.workspaceLocks.set(key, { holder: laneKey, holderAgent: agentId, waiters: [] });
      return 'held';
    }
    if (lock.holder === laneKey) return 'held';
    const ac = new AbortController();
    st.waiting = ac;
    this.setStatus(st, 'waiting');
    const me = this.inRoom(this.store.getAgent(agentId), roomId);
    const holder = this.store.getAgent(lock.holderAgent);
    this.systemNotice(roomId, N('workspace.wait', { me: me?.handle ?? agentId, holder: holder?.handle ?? lock.holderAgent, path: me?.workspace ?? key }));
    const ok = await new Promise<'held' | 'free' | false>((resolveWait) => {
      const waiter = { lane: laneKey, agentId, roomId, grant: resolveWait };
      lock.waiters.push(waiter);
      ac.signal.addEventListener(
        'abort',
        () => {
          const i = lock.waiters.indexOf(waiter);
          if (i >= 0) lock.waiters.splice(i, 1);
          resolveWait(false);
        },
        { once: true },
      );
    });
    st.waiting = null;
    if (!this.started) {
      if (ok === 'held') this.releaseWorkspace(st, key);
      return false; // shutting down: deliveries stay queued in the store
    }
    if (ok) return ok;
    if (st.quietCancel) {
      // Its queued work was taken back meanwhile (a workflow step cancelled or given to another member).
      st.quietCancel = false;
      this.setStatus(st, 'idle');
      return false;
    }
    // Cancelled while waiting: nothing was sent to the runtime.
    const cancelled = st.queue;
    st.queue = [];
    for (const d of cancelled) {
      const cur = this.store.getDelivery(d.id);
      if (cur?.state !== 'queued') continue;
      this.publishDelivery(
        this.store.updateDelivery(d.id, { state: 'interrupted', error: L('等待共享工作目录时被用户取消，未派发给运行时', 'Cancelled by you while waiting for the shared working folder; not sent to the runtime'), stamp: 'finished' }),
      );
    }
    this.systemNotice(roomId, N('workspace.waitCancelled', { handle: me?.handle ?? agentId, n: cancelled.length }));
    this.setStatus(st, 'idle');
    return false;
  }

  /**
   * Deliveries taken back from a member's queue (no longer `queued` / `held`) leave it; a member left with nothing to
   * send stops waiting for the shared folder (it shows idle, and can be removed from the chat).
   */
  private dropWithdrawn(agentId: string, roomId: string): void {
    const st = this.lanes.get(`${agentId}:${roomId}`);
    if (!st) return;
    st.queue = st.queue.filter((d) => {
      const cur = this.store.getDelivery(d.id);
      return cur?.state === 'queued' || cur?.state === 'held';
    });
    if (!st.queue.length && st.waiting) {
      st.quietCancel = true;
      st.waiting.abort();
    }
  }

  private releaseWorkspace(st: MemberLane, key: string) {
    const lock = this.workspaceLocks.get(key);
    if (!lock || lock.holder !== `${st.agentId}:${st.roomId}`) return;
    const next = lock.waiters.shift();
    if (!next) {
      this.workspaceLocks.delete(key);
      return;
    }
    lock.holder = next.lane;
    lock.holderAgent = next.agentId;
    next.grant('held');
  }

  /** The chat now lets its members share a folder: its lanes waiting for one go on without it. */
  private freeFolderWaiters(roomId: string): void {
    for (const lock of this.workspaceLocks.values()) {
      for (const w of lock.waiters.filter((x) => x.roomId === roomId)) {
        lock.waiters.splice(lock.waiters.indexOf(w), 1);
        w.grant('free');
      }
    }
  }

  private markSessionUsed(agentId: string, roomId: string) {
    this.sessionUsed.set(`${agentId}:${roomId}`, { at: Date.now(), agentId, roomId });
  }

  /**
   * Closes the live sessions that have not run a turn for idleSessionMs, so members of chats nobody uses do not keep a
   * process each. Only sessions their runtime can resume, with nothing running, queued, waiting for an answer or for
   * the user's session choice; the next turn reopens the same native session (sessionFor).
   */
  closeIdleSessions(now = Date.now()): number {
    let closed = 0;
    for (const [key, session] of [...this.sessions]) {
      const used = this.sessionUsed.get(key);
      if (!used || now - used.at < this.idleSessionMs) continue;
      const { agentId, roomId } = used;
      const agent = this.store.getAgent(agentId);
      if (!agent || !this.registry.get(agent.runtimeKind)?.describe().capabilities.resume) continue;
      const binding = this.store.getBinding(agentId, roomId);
      if (binding?.status !== 'active' || binding.nativeSessionId !== session.nativeSessionId) continue;
      const st = this.lanes.get(key);
      if (st && (st.status !== 'idle' || st.active || st.current || st.waiting || st.unsettled || st.draining || st.queue.length)) continue;
      if (this.parked.get(key)?.length || this.sessionChoices.has(key)) continue;
      if ([...this.liveApprovals.values()].some((a) => a.agentId === agentId && a.roomId === roomId)) continue;
      this.sessions.delete(key);
      this.sessionUsed.delete(key);
      this.quietReopen.set(key, { id: session.nativeSessionId, notices: sessionNotices(session) });
      const closing = (async () => {
        await session.unload?.().catch(() => {});
        await session.close().catch(() => {});
      })().finally(() => {
        if (this.sessionClosing.get(key) === closing) this.sessionClosing.delete(key);
      });
      this.sessionClosing.set(key, closing);
      closed++;
    }
    return closed;
  }

  /**
   * The member's session in a chat (opened or resumed once, then kept). `blind`: a new native session for one turn of a
   * blind review instead, not bound, not kept, its context not shown; the caller closes it.
   */
  /**
   * The chat's project folders a member gets besides the one it works in (#18451): the main one when it works elsewhere
   * (its own folder, a worktree), then the others. None for a member without a folder of its own (API members get them
   * through their tools).
   */
  private extraDirsFor(agent: Agent, roomId: string): string[] {
    const room = this.store.getRoom(roomId);
    // A chat with one folder, for a member never given others there, stays as before; one that had some keeps the main
    // one when its last other folder became it (#18976).
    if (!room?.projectDir || !agent.workspace || (!room.extraDirs.length && !this.store.givenDirs(roomId, agent.id).length)) return [];
    const own = pathKey(agent.workspace);
    // The main folder too when the member works elsewhere (an other folder made the main one, its own folder), but not
    // for a worktree of it: that member works on its own copy (#18858).
    const main = pathKey(room.projectDir) !== own && pathKey(projectDirOf(agent.workspace)) !== pathKey(room.projectDir) ? [room.projectDir] : [];
    return [...main, ...room.extraDirs].filter((d) => pathKey(d) !== own);
  }

  private async sessionFor(agent: Agent, roomId: string, blind = false): Promise<AgentSession> {
    const key = `${agent.id}:${roomId}`;
    const adapter = this.registry.get(agent.runtimeKind)!;
    const caps = adapter.describe().capabilities;
    const wasAvailable = adapter.describe().available;
    const chat = agent.runtimeKind === 'chat';
    const browserOn = !chat && !!agent.browser && !!this.browserBaseUrl && caps.teamMcp;
    const desktopOn = !!agent.desktop && !!this.desktopBaseUrl && desktopRuntime(agent.runtimeKind, caps.teamMcp);
    const contextKey = contextKeyOf(agent);
    const extraDirs = this.extraDirsFor(agent, roomId);
    const dirsKey = JSON.stringify(extraDirs);
    const cached = blind ? undefined : this.sessions.get(key);
    // Folders this member's sessions here were given that the chat no longer has: taken back where the runtime kept them,
    // also after the session was closed or the app restarted (#18976).
    const retiredDirs = this.store.givenDirs(roomId, agent.id).filter((d) => !extraDirs.some((e) => pathKey(e) === pathKey(d)));
    if (cached) {
      // Turned on or off (or context settings that are set when the session opens, or the chat's other folders,
      // changed) since it opened: reopened on the same native session (where the runtime can resume one).
      const same = (this.sessionBrowser.get(cached) ?? false) === browserOn && (this.sessionDesktop.get(cached) ?? false) === desktopOn &&
        (this.sessionContext.get(cached) ?? '') === contextKey &&
        (this.sessionDirs.get(cached) ?? '[]') === dirsKey && cached.alive?.() !== false;
      if (same || !caps.resume) {
        this.markSessionUsed(agent.id, roomId);
        return cached;
      }
      this.sessions.delete(key);
      await cached.unload?.().catch(() => {});
      await cached.close().catch(() => {});
    }
    // Closed for being idle a moment ago: the runtime lets go of it before it is resumed.
    await this.sessionClosing.get(key);
    let binding = this.store.getBinding(agent.id, roomId);
    if (!blind && binding && binding.status !== 'closed' && usesRoomWorkspace(agent.runtimeKind) &&
        !(binding.workspace && agent.workspace && sameFolder(binding.workspace, agent.workspace))) {
      this.resetSession(agent.id, roomId);
      binding = this.store.getBinding(agent.id, roomId);
    }
    if (agent.providerId && !chat) throw this.legacyProviderError(agent);
    // Chat members call the Team tools in-process: no token or URL.
    const teamMcp = chat
      ? { serverName: TEAM_MCP_SERVER, url: '' }
      : this.teamBaseUrl && caps.teamMcp
        ? { serverName: TEAM_MCP_SERVER, url: this.teamBaseUrl + this.issueTeamToken(agent.id, roomId) }
        : undefined;
    const browserMcp = browserOn ? { serverName: BROWSER_MCP_SERVER, url: this.browserBaseUrl + this.issueTeamToken(agent.id, roomId) } : undefined;
    const desktopMcp = desktopOn ? { serverName: DESKTOP_MCP_SERVER, url: this.desktopBaseUrl + this.issueTeamToken(agent.id, roomId) } : undefined;
    // Fixed rules go in once per native session where the runtime has an official option for it. A resumed session
    // keeps what it was started with: only one started with exactly this text gets it again (Claude Code records the
    // system prompt on the first request anyway); older sessions keep receiving the rules in every turn.
    const language = () => this.languageOf(agent.id, roomId);
    const instructions = caps.standingInstructions ? buildTeamInstructions(!!teamMcp, language()) : undefined;
    // Members may read (only read) the files the user sent to this room without a prompt.
    const readableDirs = this.files ? [this.files.roomDir(roomId)] : undefined;
    const billing = () => {
      const a = this.store.getAgent(agent.id);
      return a ? this.ownBilling(a) : null;
    };
    const onBilling = (b: RuntimeBilling, model?: string | null) => {
      this.turnBilling.set(key, b);
      // A report for a model (pi) from a turn dispatched before the member's settings last changed (here or in another
      // chat, an explicit model or "follow"): that turn's own billing only, not what this member is told now.
      if (model !== undefined && this.turnEpoch.get(key) !== (this.configEpoch.get(agent.id) ?? 0)) return;
      this.noteBilling(agent.id, b);
    };
    // Saved at once (before the runtime's options are changed); a throw stops that change.
    const onAdapterState = (nativeSessionId: string, state: string | null) => {
      if (!this.store.setBindingAdapterState(agent.id, roomId, nativeSessionId, state)) throw new Error(`no binding for session ${nativeSessionId}`);
    };
    const onLateUsage = (usage: TurnUsage) => this.recordLateUsage(agent.id, roomId, usage);
    const onContext = (nativeSessionId: string, usage: ContextUsage) => this.noteContext(agent.id, roomId, nativeSessionId, usage);
    const version = instructions ? instructionsVersion(instructions) : null;
    if (blind) {
      const own = await adapter.openSession({
        agent,
        roomId,
        teamMcp,
        ...(browserMcp ? { browserMcp } : {}), ...(desktopMcp ? { desktopMcp } : {}),
        instructions,
        readableDirs,
        ...(extraDirs.length ? { extraDirs } : {}),
        ...(retiredDirs.length ? { retiredDirs } : {}),
        language,
        billing,
        onBilling,
        onAdapterState: () => {},
        onLateUsage,
        onContext: () => {},
      });
      if (version !== null) this.standing.set(own, version);
      // Recorded like any session's: a blind review's folders count for what the member had here (#19029).
      if (extraDirs.length) this.store.addGivenDirs(roomId, agent.id, extraDirs);
      return own;
    }
    let session: AgentSession;
    let sessionVersion = version;
    if (binding && binding.status === 'lost' && caps.resume) {
      // Still waiting for the user (possibly from before a restart): never pick another session on our own.
      if (!this.sessionChoices.has(key)) this.askSessionChoice(agent, roomId, binding.nativeSessionId, 'other', null);
      throw new SessionChoicePending();
    }
    if (binding && binding.status === 'active' && caps.resume) {
      try {
        const same = version !== null && binding.instructionsVersion === version;
        sessionVersion = binding.instructionsVersion;
        session = await adapter.openSession({
          agent,
          roomId,
          resumeNativeSessionId: binding.nativeSessionId,
          adapterState: binding.adapterState,
          teamMcp,
          ...(browserMcp ? { browserMcp } : {}), ...(desktopMcp ? { desktopMcp } : {}),
          instructions: same ? instructions : undefined,
          readableDirs,
          ...(extraDirs.length ? { extraDirs } : {}),
          ...(retiredDirs.length ? { retiredDirs } : {}),
          language,
          billing,
          onBilling,
          onAdapterState,
          onLateUsage,
          onContext,
          ...(this.quietReopen.get(key)?.id === binding.nativeSessionId ? { reopened: true } : {}),
        });
        // Resumed in the background once the program that had it open let go: the card says so.
        const waited = this.pendingChoice(key, binding.nativeSessionId);
        if (waited?.meta?.type === 'notice' && waited.meta.sessionChoice) {
          const updated = this.store.updateMessage(waited.id, { meta: { ...waited.meta, sessionChoice: { ...waited.meta.sessionChoice, state: 'resumed' } } });
          this.bus.publish({ type: 'message.updated', message: updated });
          this.sessionChoices.delete(key);
        }
      } catch (err) {
        if (!(err instanceof ResumeFailedError)) throw err;
        // Tried again in the background while the card for it still waits: no second card.
        const waiting = this.pendingChoice(key, binding.nativeSessionId)?.meta;
        if (err.reason === 'busy' && waiting?.type === 'notice' && waiting.sessionChoice?.reason === 'busy') {
          this.store.setBindingStatus(agent.id, roomId, 'lost');
          this.scheduleBusyRetry(key);
          throw new SessionChoicePending();
        }
        // Never fall back to another session on our own: record the loss and let the user decide (restore the archived
        // session, retry, or start a new one). Messages to this member wait until then.
        this.store.setBindingStatus(agent.id, roomId, 'lost');
        this.askSessionChoice(agent, roomId, binding.nativeSessionId, err.reason, err.detail);
        throw new SessionChoicePending();
      }
    } else {
      session = await adapter.openSession({ agent, roomId, teamMcp, ...(browserMcp ? { browserMcp } : {}), ...(desktopMcp ? { desktopMcp } : {}), instructions, readableDirs, ...(extraDirs.length ? { extraDirs } : {}), ...(retiredDirs.length ? { retiredDirs } : {}), language, billing, onBilling, onAdapterState, onLateUsage, onContext });
    }
    // The runtime found its login again while opening (Claude Code logged in since detection): shown as available.
    if (!wasAvailable && adapter.describe().available) {
      this.runtimesChanged();
      this.bus.publish({ type: 'runtimes.updated', runtimes: this.registry.describeAll() });
    }
    // Another session now: the old one's context is no longer shown.
    if (binding && binding.nativeSessionId !== session.nativeSessionId) this.dropContext(agent.id, roomId);
    this.store.upsertBinding({
      agentId: agent.id,
      roomId,
      runtimeKind: agent.runtimeKind,
      nativeSessionId: session.nativeSessionId,
      instructionsVersion: sessionVersion,
      workspace: agent.workspace && realPath(agent.workspace),
    });
    this.saveAdapterState(agent.id, roomId, session);
    if (version !== null && sessionVersion === version) this.standing.set(session, version);
    // Reopened after being closed for being idle: the same session with the same settings says nothing again.
    const quiet = this.quietReopen.get(key);
    this.quietReopen.delete(key);
    const repeat = quiet?.id === session.nativeSessionId && quiet.notices === sessionNotices(session);
    if (session.info?.length && !repeat) this.systemNotice(roomId, N('session.info', { handle: agent.handle, lines: { lines: session.info } }));
    if (session.effective) this.recordEffective(agent.id, session.effective);
    if (session.permission) {
      this.recordPermission(agent.id, session.permission);
      // Every newly opened session says it again when tools run without asking you (or are denied silently).
      if (!repeat) for (const w of [session.permission.mismatch, session.permission.risky]) if (w) this.systemNotice(roomId, N('turn.mismatch', { text: w }));
    }
    this.sessionBrowser.set(session, browserOn);
    this.sessionDesktop.set(session, desktopOn);
    this.sessionContext.set(session, contextKey);
    this.sessionDirs.set(session, dirsKey);
    if (extraDirs.length) this.store.addGivenDirs(roomId, agent.id, extraDirs);
    this.sessions.set(key, session);
    this.markSessionUsed(agent.id, roomId);
    return session;
  }

  /**
   * Asks the user in the chat, inside the turn the member runs in that room now, about something Harness Team itself
   * does for it (the browser). 'noTurn' when no turn runs there; 'cancelled' when the turn ends or `signal` aborts first.
   */
  askInTurn(
    id: TeamIdentity,
    card: { name: string; title: string; detail: string; reason: string; options: ApprovalDecision[] },
    signal?: AbortSignal,
  ): Promise<ApprovalDecision | 'cancelled' | 'noTurn'> {
    const key = `${id.agentId}:${id.roomId}`;
    const turn = this.turnSinks.get(key);
    if (!turn || turn.signal.aborted) return Promise.resolve('noTurn');
    if (signal?.aborted) return Promise.resolve('cancelled');
    const nativeRequestId = `ht-${randomUUID()}`;
    return new Promise((resolve) => {
      let done = false;
      const onAbort = () => settle('cancelled');
      const settle = (d: ApprovalDecision | 'cancelled') => {
        if (done) return;
        done = true;
        this.ownApprovals.delete(nativeRequestId);
        turn.signal.removeEventListener('abort', onAbort);
        signal?.removeEventListener('abort', onAbort);
        if (d === 'cancelled') turn.emit({ type: 'approval.resolved', nativeRequestId, decision: 'cancelled' });
        resolve(d);
      };
      this.ownApprovals.set(nativeRequestId, { key, settle });
      turn.signal.addEventListener('abort', onAbort, { once: true });
      signal?.addEventListener('abort', onAbort, { once: true });
      turn.emit({
        type: 'approval.requested',
        nativeRequestId,
        nativeMethod: `ht/${card.name}`,
        title: card.title,
        detail: card.detail,
        reason: card.reason,
        options: card.options,
      });
    });
  }

  /**
   * What a browser call of a runtime member needs (refusal text when it may not use the browser now): the member, the
   * folder relative upload paths start in, its language, and its permission mode's kind: `full` (no approvals),
   * `auto` (the runtime's own reviewer decides) or `ask`.
   */
  browserTarget(id: TeamIdentity): { agent: Agent; workDir: string | null; lang: AgentLanguage; mode: BrowserApprovalMode; readOnly: boolean; signal: AbortSignal } | { refused: 'gone' | 'off' | 'noTurn' } {
    const agent = this.store.getAgent(id.agentId);
    if (!agent || agent.deletedAt || !this.store.getRoom(id.roomId) || !this.store.isMember(id.roomId, id.agentId)) return { refused: 'gone' };
    if (!agent.browser) return { refused: 'off' };
    const sink = this.turnSinks.get(`${id.agentId}:${id.roomId}`);
    if (!sink || sink.signal.aborted) return { refused: 'noTurn' };
    const mode = sink.permissionMode;
    return {
      agent,
      workDir: this.inRoom(agent, id.roomId).workspace,
      lang: this.languageOf(id.agentId, id.roomId),
      mode: browserApprovalMode(mode),
      // A read-only review: what would be asked fails instead (#21558).
      readOnly: sink.readOnly,
      signal: sink.signal,
    };
  }

  /** What a desktop control call of a runtime member needs (refusal when it may not operate apps now). */
  desktopTarget(id: TeamIdentity): { agent: Agent; lang: AgentLanguage; readOnly: boolean; signal: AbortSignal } | { refused: 'gone' | 'off' | 'noTurn' } {
    const agent = this.store.getAgent(id.agentId);
    if (!agent || agent.deletedAt || !this.store.getRoom(id.roomId) || !this.store.isMember(id.roomId, id.agentId)) return { refused: 'gone' };
    if (!agent.desktop) return { refused: 'off' };
    const sink = this.turnSinks.get(`${id.agentId}:${id.roomId}`);
    if (!sink || sink.signal.aborted) return { refused: 'noTurn' };
    return { agent, lang: this.languageOf(id.agentId, id.roomId), readOnly: sink.readOnly, signal: sink.signal };
  }

  /** Whether `turn` is still the turn the member (`agentId:roomId`) runs. */
  turnRunning(member: string, turn: AbortSignal): boolean {
    const sink = this.turnSinks.get(member);
    return !!sink && sink.signal === turn && !turn.aborted;
  }

  private saveAdapterState(agentId: string, roomId: string, session: AgentSession) {
    if (session.adapterState) this.store.setBindingAdapterState(agentId, roomId, session.nativeSessionId, session.adapterState());
  }

  /** One random token per (agent, room) per Core process. The URL path carries it; nothing else identifies the caller. */
  private issueTeamToken(agentId: string, roomId: string): string {
    const key = `${agentId}:${roomId}`;
    const existing = this.teamTokenByKey.get(key);
    if (existing) return existing;
    const token = randomBytes(24).toString('base64url');
    this.teamTokens.set(token, { agentId, roomId });
    this.teamTokenByKey.set(key, token);
    return token;
  }

  private assertTeamMember(id: TeamIdentity) {
    if (!this.store.getRoom(id.roomId) || !this.store.isMember(id.roomId, id.agentId)) {
      throw new CoreError(403, 'this agent is no longer a member of the room');
    }
  }

  private resolveAssignee(roomId: string, handle: string | null | undefined): string | null {
    if (handle === undefined || handle === null || handle === '') return null;
    const h = handle.replace(/^@/, '');
    const agent = this.store.listMembers(roomId).find((a) => handleKey(a.handle) === handleKey(h));
    if (!agent) throw new CoreError(400, `@${h} is not a member of this room`);
    return agent.id;
  }

  private teamView(m: Message, lang: AgentLanguage) {
    const reply = m.replyTo ? this.store.getMessage(m.replyTo)?.seq : undefined;
    const body = messageText(m, lang);
    return {
      seq: m.seq,
      source: m.senderKind,
      from: senderLabel(m, (id) => this.store.getAgent(id), lang),
      body: body.length > 4000 ? `${body.slice(0, 4000)}${lang === 'en' ? '…(truncated)' : '…（已截断）'}` : body,
      ...(m.contentRedacted ? { redacted_fields: ['body'] } : m.redactionUncertain ? { redaction_unknown_fields: ['body'] } : {}),
      mentions: m.mentions.map((h) => '@' + h),
      reply_to_seq: reply ?? null,
      intent: m.meta?.type === 'chat' ? (m.meta.intent ?? null) : null,
      // Names and paths only: the agent opens a file with its own tools (and its own permission checks) if it needs to.
      ...(m.attachments?.length
        ? {
            attachments: m.attachments.map((a) => ({
              name: a.name,
              kind: a.kind,
              ...(a.nameRedacted ? { redacted_fields: ['name'] } : a.nameRedactionUncertain ? { redaction_unknown_fields: ['name'] } : {}),
              mime: a.mime,
              size: a.size,
              path: this.files ? this.files.pathFor(m.roomId, a.id, a.name) : null,
            })),
          }
        : {}),
      at: m.createdAt,
    };
  }

  /** A member's @handle (its id when unknown). */
  handleOfAgent(agentId: string): string {
    return this.store.getAgent(agentId)?.handle ?? agentId;
  }

  private handleOf(agentId: string | null): string {
    if (!agentId) return '无';
    return this.store.getAgent(agentId)?.handle ?? agentId;
  }

  // ---- internals: state ----
  private withStatus(a: Agent): AgentWithStatus {
    return {
      ...a,
      status: this.statusOf(a),
      busyIn: this.busyIn(a.id),
      steerIn: this.steerIn(a),
      effective: this.effective.get(a.id) ?? null,
      permission: this.permission.get(a.id) ?? null,
      configPending: this.configPending.has(a.id),
      billing: this.ownBilling(a),
    };
  }

  /** The runtimes were detected again: members' statuses (offline / idle) may have changed. */
  runtimesChanged(): void {
    // A login whose detected billing changed was changed by the user: what the runtime reported before no longer holds.
    for (const d of this.registry.describeAll()) {
      const now = d.billing ?? null;
      if (this.detectedBilling.has(d.kind) && this.detectedBilling.get(d.kind) !== now) this.store.clearBillingSeen(d.kind);
      this.detectedBilling.set(d.kind, now);
    }
    for (const a of this.store.listAgents()) this.publishAgent(a.id);
  }

  private publishAgent(agentId: string) {
    const a = this.store.getAgent(agentId);
    if (a) this.bus.publish({ type: 'agent.updated', agent: this.withStatus(a) });
  }

  /** Stores what the runtime reported as in effect; publishes only when it changed. */
  private recordEffective(agentId: string, reported: EffectiveModel) {
    const e = redactStrings(reported);
    const prev = this.effective.get(agentId);
    const mismatch = e.mismatch ?? null;
    if (prev && prev.model === e.model && prev.effort === e.effort && prev.source === e.source && (prev.mismatch ?? null) === mismatch) return;
    this.effective.set(agentId, { model: e.model, effort: e.effort, source: e.source, mismatch, reportedAt: new Date().toISOString() });
    this.publishAgent(agentId);
  }

  /** Stores the permission mode the runtime reported; returns true (and publishes) only when it changed. */
  private recordPermission(agentId: string, reported: EffectivePermission): boolean {
    const p = redactStrings(reported);
    const prev = this.permission.get(agentId);
    const same = (a: Localized | null | undefined, b: Localized | null | undefined) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
    if (prev && prev.native === p.native && prev.mode === p.mode && same(prev.mismatch, p.mismatch) && same(prev.risky, p.risky)) return false;
    this.permission.set(agentId, { native: p.native, mode: p.mode, source: p.source, mismatch: p.mismatch ?? null, risky: p.risky ?? null, reportedAt: new Date().toISOString() });
    this.publishAgent(agentId);
    return true;
  }

  /** In one chat (roomId) or overall: working in any chat wins over waiting for a folder in any chat. */
  private statusOf(a: Agent, roomId: string | null = null): AgentStatus {
    const adapter = this.registry.get(a.runtimeKind);
    if (!adapter) return 'offline';
    if ((a.providerId && a.runtimeKind !== 'chat') || !adapter.describe().available) return 'offline';
    if (roomId !== null) return this.lanes.get(`${a.id}:${roomId}`)?.status ?? 'idle';
    const busy = Object.values(this.busyIn(a.id));
    return busy.includes('working') ? 'working' : busy.includes('waiting') ? 'waiting' : 'idle';
  }

  /** The chats a member is working or waiting in now. */
  private busyIn(agentId: string): Record<string, 'working' | 'waiting'> {
    const out: Record<string, 'working' | 'waiting'> = {};
    for (const st of this.lanesOf(agentId)) if (st.status !== 'idle') out[st.roomId] = st.status;
    return out;
  }

  /**
   * Steer is offered for the turn it runs in this chat: once its runtime accepted it (turn.started), until it is
   * stopped or its runtime returned (waiting for the native end); never for a read-only or blind review or a native
   * command. steerOrQueue may still try a little earlier (Ctrl+Enter right as a turn starts): a runtime that does not
   * take it then leaves the message queued.
   */
  private steerable(st: MemberLane, a: Agent): boolean {
    const live = st.live;
    if (!st.current || st.current.signal.aborted || !live?.started || live.readOnly || live.blind || live.command) return false;
    return !!this.sessions.get(`${a.id}:${st.roomId}`)?.steer && !!this.registry.get(a.runtimeKind)?.describe().capabilities.steer;
  }

  /** The chats where the turn it runs now takes an added message (Steer is offered only there). */
  private steerIn(a: Agent): string[] {
    return this.lanesOf(a.id).filter((st) => this.steerable(st, a)).map((st) => st.roomId);
  }

  /** Tells clients when only whether its turn takes an added message changed (no status change to carry it). */
  private refreshSteer(st: MemberLane) {
    const agent = this.store.getAgent(st.agentId);
    if (agent && this.steerIn(agent).join() !== this.steerShown.get(st.agentId)) this.publishStatus(st);
  }

  private lane(agentId: string, roomId: string): MemberLane {
    const key = `${agentId}:${roomId}`;
    let st = this.lanes.get(key);
    if (!st) {
      st = { agentId, roomId, status: 'idle', queue: [], current: null, draining: false, kick: null, turnHop: 0, turnFolder: null, turnMessages: [], pushed: new Set(), waiting: null, unsettled: null, active: false, live: null };
      this.lanes.set(key, st);
    }
    return st;
  }

  private readonly steerShown = new Map<string, string>();

  private lanesOf(agentId: string): MemberLane[] {
    return [...this.lanes.values()].filter((st) => st.agentId === agentId);
  }

  private setStatus(st: MemberLane, status: MemberLane['status']) {
    if (st.status === status) return;
    st.status = status;
    if (status === 'idle' && this.sessions.has(`${st.agentId}:${st.roomId}`)) this.markSessionUsed(st.agentId, st.roomId);
    this.publishStatus(st);
  }

  private publishStatus(st: MemberLane) {
    const agent = this.store.getAgent(st.agentId);
    const busyIn = this.busyIn(st.agentId);
    const overall: AgentStatus = agent ? this.statusOf(agent) : st.status;
    const steerIn = agent ? this.steerIn(agent) : [];
    this.steerShown.set(st.agentId, steerIn.join());
    this.bus.publish({ type: 'agent.status', agentId: st.agentId, status: overall, roomId: st.roomId, roomStatus: st.status, busyIn, steerIn });
  }

  private publishDelivery(delivery: DeliveryInfo) {
    if (isTerminal(delivery.state) && this.pendingUserInputs.has(delivery.messageId) && !this.store.hasPendingDelivery(delivery.messageId)) {
      this.pendingUserInputs.delete(delivery.messageId);
    }
    this.bus.publish({ type: 'delivery.updated', delivery });
    if (isTerminal(delivery.state)) this.workflowDeliveryEnded(delivery);
  }

  /** A system line in the room. Pass a NoticeText so the UI can show it in the user's language (the body is Chinese). */
  private systemNotice(roomId: string, n: NoticeText | string, replyTo?: string, sourceRedacted: boolean | null = false) {
    // Notices carry what runtimes report (session info, errors): no secrets in the chat or the database.
    const safe = redactLocalized(n).value;
    const contentRedacted = JSON.stringify(safe) !== JSON.stringify(n) ? true : sourceRedacted;
    n = safe;
    const m = this.store.insertMessage({
      roomId,
      kind: 'system',
      senderKind: 'system',
      senderId: 'system',
      body: typeof n === 'string' ? n : zhText(n),
      contentRedacted,
      meta: typeof n === 'string' ? null : { type: 'notice', notice: n },
      status: 'complete',
      replyTo: replyTo ?? null,
    });
    this.bus.publish({ type: 'message.created', message: m });
  }

  private isIdle(): boolean {
    for (const st of this.lanes.values()) if (st.current || st.draining || st.kick || st.queue.length) return false;
    return true;
  }

  private whenRunningDone(): Promise<void> {
    const running = () => [...this.lanes.values()].some((s) => s.current || s.draining);
    if (!running()) return Promise.resolve();
    return new Promise((resolve) => {
      const t = setInterval(() => {
        if (!running()) {
          clearInterval(t);
          resolve();
        }
      }, 20);
    });
  }

  private notifyIdle() {
    if (!this.isIdle()) return;
    for (const w of this.idleWaiters) w();
    this.idleWaiters.clear();
  }
}

/** A read-only review for this member: a handoff, or a workflow review step (DETAILED_DESIGN §16, §17). */
function readOnlyFor(m: Message, agentId: string): boolean {
  return (m.meta?.type === 'handoff' || m.meta?.type === 'workflowStep') && m.meta.readOnly && m.meta.toAgentId === agentId;
}

function isTerminal(s: DeliveryInfo['state']): boolean {
  return s === 'completed' || s === 'failed' || s === 'interrupted' || s === 'skipped' || s === 'unknown';
}

/** Native model ids: a letter/digit first (never an option-like "-…"), then a conservative character set. */
// Cursor's ids carry parameters: `gemini-3.8-flash[reasoning_effort=high]`, `gpt-5.6-sol[context=272k,reasoning=medium,fast=false]`.
const MODEL_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@[\]=,-]{0,199}$/;
// DeepSeek Harness names a model as a JSON pair of provider and model: `["deepseek-official","deepseek-flash"]`.
const MODEL_TUPLE_PATTERN = /^\["[A-Za-z0-9._:/@-]{1,80}"(?:,"[A-Za-z0-9._:/@-]{1,80}"){0,3}\]$/;

/** A model id as a runtime names it (see the two patterns). */
export function isModelId(model: string): boolean {
  return MODEL_ID_PATTERN.test(model) || MODEL_TUPLE_PATTERN.test(model);
}

/**
 * The context settings a member's session is opened with (Codex thread config; the launch of an OpenCode, dsh or
 * Copilot process): a change reopens the session on the same native session. Claude Code restarts its own process.
 * OpenCode's window belongs to the model, so a new model reopens it too.
 */
function contextKeyOf(a: Agent): string {
  switch (a.runtimeKind) {
    case 'codex':
      return `${a.contextWindow ?? ''}:${a.autoCompact ?? ''}`;
    case 'opencode':
      return `${a.contextWindow ?? ''}:${a.autoCompact ?? ''}:${a.contextWindow ? (a.model ?? '') : ''}`;
    case 'dsh':
      return `${a.autoCompact ?? ''}`;
    case 'copilot':
      return a.contextTier ?? '';
    default:
      return '';
  }
}

/**
 * Agent.contextWindow / Agent.autoCompact: whole numbers within the runtime's bounds (token counts, or a percentage for
 * AUTO_COMPACT_PERCENT runtimes); Agent.contextTier: one of the runtime's tiers. null = the runtime's own.
 */
function checkContextSettings(
  kind: RuntimeKind,
  runtime: string,
  window: unknown,
  compact: unknown,
  tier: unknown,
  model: string | null,
): { contextWindow: number | null; autoCompact: number | null; contextTier: string | null } {
  const count = (v: unknown, range: { min: number; max: number } | undefined, what: NoticeText): number | null => {
    if (v === undefined || v === null) return null;
    if (!range) throw new CoreError(400, L('{runtime} 成员不能设置{what}', '{runtime} members cannot set {what}', { runtime, what }));
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < range.min || v > range.max) {
      throw new CoreError(400, L('{what}须为 {min}–{max} 之间的整数', 'Enter {what} as a whole number from {min} to {max}', { what, min: range.min, max: range.max }));
    }
    return v;
  };
  const contextWindow = count(window, CONTEXT_WINDOW_RANGES[kind], L('上下文窗口', 'the context window'));
  const autoCompact = count(
    compact,
    AUTO_COMPACT_RANGE[kind],
    kind === 'claude' ? L('自动压缩窗口', 'the auto-compact window') : AUTO_COMPACT_PERCENT.has(kind) ? L('自动压缩比例（%）', 'the auto-compact percentage') : L('自动压缩阈值', 'the auto-compact threshold'),
  );
  if (contextWindow && autoCompact && !AUTO_COMPACT_PERCENT.has(kind) && autoCompact > contextWindow) {
    throw new CoreError(400, L('自动压缩阈值不能大于上下文窗口', 'The auto-compact threshold cannot be larger than the context window'));
  }
  // OpenCode sets the window per model (provider.<id>.models.<id>.limit.context): it needs the member's model.
  if (contextWindow && kind === 'opencode' && !model?.includes('/')) {
    throw new CoreError(400, L('{runtime} 成员需要先选择模型才能设置上下文窗口', '{runtime} members need a chosen model to set the context window', { runtime }));
  }
  let contextTier: string | null = null;
  if (tier !== undefined && tier !== null && tier !== '') {
    const tiers = CONTEXT_TIERS[kind];
    if (!tiers) throw new CoreError(400, L('{runtime} 成员不能设置上下文档位', '{runtime} members cannot set a context tier', { runtime }));
    if (typeof tier !== 'string' || !tiers.includes(tier)) throw new CoreError(400, L('上下文档位须为 {tiers} 之一', 'The context tier must be one of {tiers}', { tiers: tiers.join(', ') }));
    contextTier = tier;
  }
  return { contextWindow, autoCompact, contextTier };
}

/**
 * Runtimes desktop control is offered to: Team MCP runtimes but API members. Codex too: its CLI alone has no computer
 * use of its own (#25802).
 */
function desktopRuntime(kind: RuntimeKind, teamMcp: boolean): boolean {
  return teamMcp && kind !== 'chat';
}

function desktopRefused(runtime: string): CoreError {
  return new CoreError(400, L('{runtime} 成员不能使用 Harness Team 的电脑操作', '{runtime} members cannot use Harness Team’s desktop control', { runtime }));
}

/** A runtime that cannot be used right now (with its own reason when it gave one). */
function browserRefused(runtime: string): CoreError {
  return new CoreError(400, L('{runtime} 成员不能使用 Harness Team 的浏览器', '{runtime} members cannot use the Harness Team browser', { runtime }));
}

function runtimeUnavailable(runtime: string, note?: Localized | null): NoticeText {
  return L('Runtime「{runtime}」当前不可用{note}', 'The runtime “{runtime}” is not available right now{note}', {
    runtime,
    note: note ? L('：{x}', ': {x}', { x: note }) : null,
  });
}

/** Posted after a restart under a reply that was cut off mid-stream. */
const CUT_OFF_NOTICE = L(
  '上次运行在这条回复完成前停止；该回复已标记为中断，不会自动重新执行。',
  'The app stopped before this reply was finished; it is marked as interrupted and is not run again automatically.',
);

const EFFORT_PATTERN = /^[a-z][a-z0-9_-]{0,19}$/;

/**
 * A mode in which nothing asks for approval is set only with the warning the user confirmed in the app, for the current
 * version of that warning (agents have no tool for this; every switch to such a mode asks again).
 */
/** How long a runtime's report of which permission modes it allows is used to refuse a choice. */
const MODE_REPORT_TTL_MS = 15 * 60_000;

/** A chat member whose permission mode lets it write files and run commands (see PERMISSION_MODES.chat). */
function chatMayWrite(agent: Agent): boolean {
  return agent.runtimeKind === 'chat' && !!agent.permissionMode && agent.permissionMode !== 'read-only';
}

function checkPermissionRisk(mode: PermissionMode | null, ack: string | undefined) {
  if (mode && RISKY_PERMISSION_MODES.includes(mode) && ack !== PERMISSION_WARNING_VERSION) {
    throw new CoreError(409, L('选择权限模式「{mode}」前需要在风险提示中确认', 'Confirm the risk warning before choosing the permission mode “{mode}”', { mode }));
  }
}

/**
 * A permission mode must be one this runtime offers (PERMISSION_MODES); null / empty = follow the user's own
 * configuration.
 */
function checkPermissionMode(kind: RuntimeKind, v: string | null | undefined): PermissionMode | null {
  const t = normalizeOption(v);
  if (!t) return null;
  const options = PERMISSION_MODES[kind] ?? [];
  if (!options.includes(t as PermissionMode)) {
    throw new CoreError(
      400,
      options.length
        ? L('权限模式「{mode}」不适用于该成员（可选：{options}，或留空跟随你的设置）', 'The permission mode “{mode}” does not apply to this member (available: {options}, or leave it empty to follow your settings)', { mode: t, options: [...options] })
        : L('该运行时不能选择权限模式', 'This runtime has no permission modes to choose from'),
    );
  }
  return t as PermissionMode;
}

function speedUnsupported(runtime: string): CoreError {
  return new CoreError(400, L('{runtime} 成员没有速度可选', '{runtime} members have no speed to choose', { runtime }));
}

function normalizeOption(v: string | null | undefined): string | null {
  const t = typeof v === 'string' ? v.trim() : '';
  return t ? t : null;
}

function checkDisplayName(name: string): string {
  const t = (name ?? '').trim();
  if (!t) throw new CoreError(400, L('请填写显示名称', 'Enter a display name'));
  if (t.length > 60) throw new CoreError(400, L('显示名称最多 60 个字符', 'The display name can have at most 60 characters'));
  return t;
}

/** Manual handle rules, with messages the UI shows as is. */
function checkHandle(h: string): void {
  if (handleLength(h) > HANDLE_MAX) throw new CoreError(400, L('@ 名称最长 {n} 个字符', 'A handle can have at most {n} characters', { n: HANDLE_MAX }));
  if (!/^\p{L}/u.test(h)) throw new CoreError(400, L('@ 名称必须以文字开头（任何语言的字母或汉字）', 'A handle must start with a letter (in any language)'));
  if (!HANDLE_PATTERN.test(h)) throw new CoreError(400, L('@ 名称只能包含文字、数字、下划线 _ 和连字符 -（不能有空格或标点）', 'A handle may only contain letters, digits, underscores _ and hyphens - (no spaces or punctuation)'));
  if (RESERVED_HANDLES.has(handleKey(h))) throw new CoreError(400, L('「{h}」是保留名称（用于 @all 等），请换一个 @ 名称', '“{h}” is reserved (for @all and the like); choose another handle', { h }));
}

/**
 * Generated handle = runtime prefix ("api" for API members) + "-" + the ASCII part of the display name.
 * Everything else becomes "-", letters are lower-cased:
 * "Frontend" on Codex -> "codex-frontend", "Code Review 二号" -> "codex-code-review", full-width "ＧＰＴ" -> "gpt".
 * A name that already starts with the runtime is not prefixed twice ("Codex 修复员" -> "codex"). A name without any
 * ASCII letter or digit gets a number ("前端" -> "codex1", "!!!" -> "codex1"). Handles typed by hand may still use
 * any script.
 */
export function handleBase(displayName: string, runtimeKind: RuntimeKind): { base: string; numbered: boolean } {
  const prefix = runtimeKind === 'chat' ? 'api' : runtimeKind;
  const slug = displayName
    .normalize('NFKC')
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .toLowerCase();
  if (!slug) return { base: prefix, numbered: true };
  const full = slug === prefix || slug.startsWith(`${prefix}-`) || slug.startsWith(`${prefix}_`) ? slug : `${prefix}-${slug}`;
  return { base: [...full].slice(0, 24).join('').replace(/[-_]+$/, ''), numbered: false };
}

/** What a newly opened session says in the chat (its settings and permission warnings), to tell an unchanged reopen. */
function sessionNotices(session: AgentSession): string {
  // "New thread" on the first open and "resumed thread" on the reopen is no change.
  const info = (session.info ?? []).filter((l) => !(typeof l === 'object' && 'code' in l && /\.(thread|session)(New|Resumed)$/.test(l.code)));
  return JSON.stringify([info, session.permission?.mismatch ?? null, session.permission?.risky ?? null]);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/** Activity details (command output, diffs) are capped so one noisy tool cannot bloat the database and every snapshot. */
export const MAX_ACTIVITY_DETAIL = 64 * 1024;
const MAX_FILE_DIFF = 40_000;
const MAX_FILE_CHANGES = 100;

/** Keeps per-message diffs bounded (the full history stays in the runtime's own records) and without secrets. */
export function capFileChanges(files: FileChange[]): FileChange[] {
  return files.slice(0, MAX_FILE_CHANGES).map((f) => {
    const diff = redactText(f.diff);
    const path = redactText(f.path);
    return diff.length > MAX_FILE_DIFF ? { ...f, path, diff: diff.slice(0, MAX_FILE_DIFF), truncated: true } : { ...f, path, diff };
  });
}

export function capActivityDetail(detail: string | null | undefined): string | null {
  if (!detail) return null;
  if (detail.length <= MAX_ACTIVITY_DETAIL) return detail;
  return `${detail.slice(0, MAX_ACTIVITY_DETAIL)}
…（已截断：原文 ${detail.length} 字符，仅保存前 ${MAX_ACTIVITY_DETAIL} 字符；完整内容见运行时自身的记录）`;
}


/** A room's project folder: an existing absolute directory (it only groups rooms; nothing runs in it). */

/** A folder inside a member worktree made by Harness Team (`<repo>.ht-worktrees/<handle>`). */
const isWorktreePath = (p: string) => pathKey(projectDirOf(p)) !== pathKey(resolve(p));

function needsFolderValidation(a: Agent): boolean {
  return usesRoomWorkspace(a.runtimeKind) && !!(a.model || a.effort || a.speed || a.permissionMode);
}

function needsFolderModelProbe(a: Agent): boolean {
  return !!(a.model || a.effort || (a.speed && a.speed !== STANDARD_SPEED));
}

function folderConfigSnapshot(members: Agent[]): string {
  return JSON.stringify([...members].sort((a, b) => a.id.localeCompare(b.id)).map(a => [a.id, a.model, a.effort, a.speed, a.permissionMode]));
}

/**
 * Creates `<repo-parent>/<repo-name>.ht-worktrees/<handle>` as a Git worktree on a new branch `ht/<handle>` from the
 * repository's current HEAD (uncommitted changes are not copied), or reuses the member's existing worktree or branch.
 * Returns the folder in it that matches `workspace` (a member working in `packages/a` keeps working there).
 * Local Git only: nothing is pushed or merged, and the repository's hooks and fsmonitor are not run (a click in Harness
 * Team is not a checkout the user typed; a member may have written them).
 */
function createWorktree(workspace: string, handle: string): string {
  const git = (args: string[], cwd: string) =>
    execFileSync('git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', ...args], {
      cwd,
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
  let root: string;
  let prefix: string;
  try {
    root = resolve(git(['rev-parse', '--show-toplevel'], workspace));
    prefix = git(['rev-parse', '--show-prefix'], workspace);
  } catch (e) {
    throw new CoreError(400, L('工作目录不是 Git 仓库，无法创建 Worktree（git rev-parse 失败）：{error}', 'The working folder is not a Git repository, so no worktree can be created (git rev-parse failed): {error}', { error: errorText(e).split('\n')[0] }));
  }
  const path = join(dirname(root), `${basename(root)}.ht-worktrees`, handle);
  const inside = () => {
    if (!prefix) return resolve(path);
    const sub = resolve(path, ...prefix.split('/').filter(Boolean));
    // A folder Git does not track is not checked out: it is made empty, so the member keeps its narrower scope.
    mkdirSync(sub, { recursive: true });
    return sub;
  };
  // Turned on again in a chat (or in another chat of the same project): the member's worktree of this repository is reused.
  const listed = () =>
    git(['worktree', 'list', '--porcelain'], root)
      .split(/\r?\n/)
      .filter((l) => l.startsWith('worktree '))
      .map((l) => l.slice('worktree '.length));
  const known = (p: string) => pathKey(realPath(resolve(p))) === pathKey(realPath(path));
  if (listed().some(known)) {
    if (existsSync(path)) return inside();
    // Its folder was deleted by hand: Git's record of it is dropped and the worktree made again on the same branch.
    try {
      git(['worktree', 'prune'], root);
    } catch {
      // checked below
    }
    if (listed().some(known)) {
      throw new CoreError(409, L('Worktree 目录已被删除，但 Git 仍登记着它（可能被锁定）：{path}。请在仓库里运行 git worktree prune 后再试。', 'The worktree folder was deleted but Git still lists it (it may be locked): {path}. Run git worktree prune in the repository and try again.', { path }));
    }
  }
  if (existsSync(path)) throw new CoreError(409, L('Worktree 目录已存在：{path}', 'The worktree folder already exists: {path}', { path }));
  const branch = `ht/${handle}`;
  let branchExists = true;
  try {
    git(['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], root);
  } catch {
    branchExists = false;
  }
  try {
    // The branch is kept when its worktree was removed: the member continues on it.
    git(branchExists ? ['worktree', 'add', path, branch] : ['worktree', 'add', '-b', branch, path, 'HEAD'], root);
  } catch (e) {
    throw new CoreError(400, L('git worktree add 失败：{error}', 'git worktree add failed: {error}', { error: errorText(e).split('\n').slice(0, 3).join(' ') }));
  }
  return inside();
}

/** Thrown by `sessionFor` while the user has not decided what to do with a session that could not be resumed. */
class SessionChoicePending extends Error {
  constructor() {
    super('waiting for the user to choose how to continue the lost session');
  }
}
