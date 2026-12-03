import { isNotice, type NoticeText } from '../../shared/notices.ts';
import { remoteHost } from './remote-host.ts';
import type { SidebarOrderChange } from '../../shared/sidebar-order.ts';
import { DEFAULT_ROOM_PARALLEL_IN_FOLDER, type BrowserSettingsUpdate, type BrowserSettingsResponse, type DesktopSettingsChange, type DesktopSettingsResponse, type KimiWebbridgeResponse, type SidebarOrder, type TeamSettings, type UiPrefs, type UiPrefsSnapshot } from '../../shared/protocol.ts';
import type {
  CreateScheduleRequest,
  ScheduledTask,
  UpdateScheduleRequest,
  SessionChoiceOption,
  ShareLink,
  PlanUsage,
  UsageFilter,
  UsageGroup,
  UsageSummary,
  AgentCommands,
  AgentDetailResponse,
  AgentWithStatus,
  ApprovalAnswers,
  ApprovalDecision,
  AvatarDefaultKey,
  AvatarDefaults,
  AttachmentInfo,
  ChatConnectionCheck,
  ChatModelTest,
  ChatProvider,
  ChatProvidersResponse,
  CreateAgentRequest,
  DirListing,
  HandoffPreview,
  HandoffPreviewRequest,
  HandoffRequest,
  SaveWorkflowTemplateRequest,
  WorkflowActionRequest,
  WorkflowDef,
  WorkflowRun,
  WorkflowStartRequest,
  WorkflowTemplate,
  WorkflowTemplateList,
  Message,
  RecentWorkspacesResponse,
  RemotePairing,
  RemoteState,
  AgentLanguage,
  Room,
  RoomPatch,
  RoomSnapshot,
  OlderMessages,
  RuntimeDescriptor,
  RuntimeKind,
  RuntimeModelCatalog,
  SaveChatModelRequest,
  SaveChatProviderRequest,
  ServerEvent,
  TerminalShellId,
  TerminalShellsResponse,
  TerminalSnapshot,
  TerminalTab,
  SteerSkip,
  SteerQueuedResponse,
  UpdateAgentRequest,
  UpdateAgentResponse,
  VoiceDictationStart,
  VoiceDictationState,
  VoiceState,
  VoiceTranscript,
  WithdrawMessageResponse,
} from '../../shared/protocol.ts';
import { authHeaders, wsProtocols } from './auth.ts';

export class ApiError extends Error {
  readonly status: number;
  /** The same message in both languages (when the server sent one); see `errorText`. */
  readonly notice: NoticeText | null;
  constructor(status: number, message: string, notice?: unknown) {
    super(message);
    this.status = status;
    this.notice = isNotice(notice) ? notice : null;
  }
}

async function request<T>(method: string, path: string, body?: unknown, signal?: AbortSignal): Promise<T> {
  const res = await fetch(path, {
    method,
    credentials: 'same-origin',
    headers: body !== undefined ? { ...authHeaders(), 'content-type': 'application/json' } : authHeaders(),
    body: body !== undefined ? JSON.stringify(body) : undefined,
    signal,
  });
  const text = await res.text();
  const json = text ? JSON.parse(text) : {};
  if (!res.ok) throw new ApiError(res.status, json.error ?? res.statusText, json.notice);
  return json as T;
}

/** A file a message links to, read from the computer (GET /api/files): its bytes with the type the server chose. */
async function workspaceFile(path: string): Promise<Blob> {
  const res = await fetch(`/api/files?path=${encodeURIComponent(path)}`, { credentials: 'same-origin', headers: authHeaders() });
  if (!res.ok) {
    const json = await res.json().catch(() => ({}));
    throw new ApiError(res.status, json.error ?? res.statusText, json.notice);
  }
  return res.blob();
}

/** Messages per page: the latest when a chat opens, and each page loaded when scrolling back. */
export const ROOM_PAGE = 500;

const terminalPath = (roomId: string, tabId?: string) =>
  `/api/rooms/${encodeURIComponent(roomId)}/terminals${tabId ? `/${encodeURIComponent(tabId)}` : ''}`;

export const api = {
  terminalShells: (signal?: AbortSignal) => request<TerminalShellsResponse>('GET', '/api/terminal/shells', undefined, signal),
  setTerminalShell: (shell: TerminalShellId) => request<{ selected: TerminalShellId }>('PUT', '/api/terminal/settings', { shell }),
  terminals: (roomId: string, signal?: AbortSignal) => request<{ tabs: TerminalTab[] }>('GET', terminalPath(roomId), undefined, signal),
  openTerminal: (roomId: string, cwd?: string) => request<{ tab: TerminalTab }>('POST', terminalPath(roomId), { cwd }),
  terminalSnapshot: (roomId: string, tabId: string, signal: AbortSignal) =>
    request<TerminalSnapshot>('GET', `${terminalPath(roomId, tabId)}/snapshot`, undefined, signal),
  terminalInput: (roomId: string, tabId: string, data: string, signal: AbortSignal) =>
    request('POST', `${terminalPath(roomId, tabId)}/input`, { data }, signal),
  resizeTerminal: (roomId: string, tabId: string, cols: number, rows: number, signal: AbortSignal) =>
    request('POST', `${terminalPath(roomId, tabId)}/resize`, { cols, rows }, signal),
  closeTerminal: (roomId: string, tabId: string) => request('DELETE', terminalPath(roomId, tabId), {}),
  browserSettings: () => request<BrowserSettingsResponse>('GET', '/api/browser-settings'),
  /** Harness Team's desktop control: the settings and the Cua Driver found (refresh: look for it again). */
  desktopSettings: (refresh = false) => request<DesktopSettingsResponse>('GET', `/api/desktop-settings${refresh ? '?refresh=1' : ''}`),
  setDesktopSettings: (change: DesktopSettingsChange) => request<DesktopSettingsResponse>('PUT', '/api/desktop-settings', { change }),
  /** Ends every desktop control step under way now. */
  stopDesktop: () => request<{ stopped: number }>('POST', '/api/desktop/stop', {}),
  kimiWebbridge: () => request<KimiWebbridgeResponse>('GET', '/api/kimi-webbridge'),
  setBrowserSettings: (s: BrowserSettingsUpdate) => request<BrowserSettingsResponse>('PUT', '/api/browser-settings', s),
  /** Opens the Web Store page of Playwright's extension in that profile of the user's Chrome / Edge. */
  installBrowserExtension: (browser: 'chrome' | 'msedge', dir: string) => request<{ ok: true }>('POST', '/api/browser-extension/install', { browser, dir }),
  /** Saves (null: removes) the token of Playwright's extension in that profile; the answer never includes it. */
  setBrowserExtensionToken: (browser: 'chrome' | 'msedge', dir: string, token: string | null) =>
    request<BrowserSettingsResponse>('PUT', '/api/browser-extension/token', { browser, dir, token }),
  session: () => request<{ ok: boolean; serverVersion: string }>('GET', '/api/session'),
  workspaceFile,
  remote: () => request<RemoteState>('GET', '/api/remote'),
  /** Opens pairing (a new code and QR link; a code already open is replaced). */
  currentPairing: () => request<{ pairing: RemotePairing | null }>('GET', '/api/remote/pairing'),
  startPairing: () => request<RemotePairing>('POST', '/api/remote/pairing', {}),
  cancelPairing: () => request<RemoteState>('DELETE', '/api/remote/pairing', {}),
  decidePairing: (allow: boolean, requestId: string) => request<RemoteState>('POST', '/api/remote/pairing/decision', { allow, request: requestId }),
  renameDevice: (id: string, name: string) => request<RemoteState>('PATCH', `/api/remote/devices/${encodeURIComponent(id)}`, { name }),
  /** Share links made on this computer for a chat (`available`: this build has a relay to put them on). */
  shareLinks: (roomId: string, signal?: AbortSignal) =>
    request<{ available: boolean; links: ShareLink[] }>('GET', `/api/shares?roomId=${encodeURIComponent(roomId)}`, undefined, signal),
  /** Puts a chat's sealed page on the relay (share-export.tsx); `key` stays in the link's fragment. */
  createShare: async (input: { roomId: string; days: number; key: string; messages: number; skipped: number; bytes: Uint8Array }, signal?: AbortSignal) => {
    const q = new URLSearchParams({ roomId: input.roomId, days: String(input.days), messages: String(input.messages), skipped: String(input.skipped) });
    const res = await fetch(`/api/shares?${q}`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { ...authHeaders(), 'content-type': 'application/octet-stream' },
      // The key, then the page: a paired device's requests carry the body but no headers of their own.
      body: new Blob([input.key, input.bytes as BlobPart]),
      signal,
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, json.error ?? res.statusText, json.notice);
    return (json as { link: ShareLink }).link;
  },
  deleteShare: (id: string) => request<{ ok: true }>('DELETE', `/api/shares/${encodeURIComponent(id)}`, {}),
  removeDevice: (id: string) => request<RemoteState>('DELETE', `/api/remote/devices/${encodeURIComponent(id)}`, {}),
  /** Connects this computer to another by the code it shows; `joining` / `joinError` in the state follow it. */
  joinComputer: (code: string) => request<RemoteState>('POST', '/api/remote/computers', { code }),
  cancelJoin: () => request<RemoteState>('DELETE', '/api/remote/computers/join', {}),
  /** Keeps the other computers connected for a while so their online state shows (call again while shown). */
  watchComputers: () => request<RemoteState>('POST', '/api/remote/computers/watch', {}),
  /** The page for a new window that shows that computer. */
  openComputer: (id: string) => request<{ url: string }>('POST', `/api/remote/computers/${encodeURIComponent(id)}/open`, {}).then((r) => r.url),
  forgetComputer: (id: string) => request<RemoteState>('DELETE', `/api/remote/computers/${encodeURIComponent(id)}`, {}),
  planUsage: () => request<{ usage: PlanUsage[] }>('GET', '/api/plan-usage').then((r) => r.usage),
  refreshPlanUsage: () => request<{ usage: PlanUsage[] }>('POST', '/api/plan-usage/refresh', {}).then((r) => r.usage),
  usage: (from: string | null) =>
    request<UsageSummary>('GET', `/api/usage${from ? `?from=${encodeURIComponent(from)}` : ''}`),
  usageDays: (from: string | null, to: string | null, filter: UsageFilter) => {
    const query = new URLSearchParams({ group: filter.group });
    if (from !== null) query.set('from', from);
    if (to !== null) query.set('to', to);
    if (filter.key !== null) query.set('key', filter.key);
    if (filter.runtimeKind) query.set('runtimeKind', filter.runtimeKind);
    return request<{ days: UsageGroup[] }>('GET', `/api/usage/days?${query}`);
  },
  runtimes: () => request<{ runtimes: RuntimeDescriptor[] }>('GET', '/api/runtimes').then((r) => r.runtimes),
  /** Looks for the harness CLIs again (no model request); the result also arrives as `runtimes.updated`. */
  detectRuntimes: () => request<{ runtimes: RuntimeDescriptor[] }>('POST', '/api/runtimes/detect', {}).then((r) => r.runtimes),
  /** The Codex app's update Harness Team keeps from installing: release it, keep using Codex without it, close the notice. */
  codexDesktopUpdate: (action: 'release' | 'resume' | 'dismiss') =>
    request<{ runtimes: RuntimeDescriptor[] }>('POST', '/api/runtimes/codex/desktop-update', { action }).then((r) => r.runtimes),
  rooms: () => request<{ rooms: Room[] }>('GET', '/api/rooms').then((r) => r.rooms),
  createRoom: (name: string, projectDir: string | null = null, agentLanguage: AgentLanguage = 'zh', parallelInFolder = DEFAULT_ROOM_PARALLEL_IN_FOLDER, extraDirs: string[] = []) =>
    request<{ room: Room }>('POST', '/api/rooms', { name, projectDir, agentLanguage, parallelInFolder, ...(extraDirs.length ? { extraDirs } : {}) }).then((r) => r.room),
  room: (id: string) => request<RoomSnapshot>('GET', `/api/rooms/${id}?limit=${ROOM_PAGE}`),
  /** Messages after `afterSeq`, oldest first (a whole chat, page by page). */
  messagesAfter: (id: string, afterSeq: number, limit: number, signal?: AbortSignal) =>
    request<{ messages: Message[] }>('GET', `/api/rooms/${id}/messages?afterSeq=${afterSeq}&limit=${limit}`, undefined, signal).then((r) => r.messages),
  /** The page of messages before `beforeSeq` (scrolling back). */
  olderMessages: (id: string, beforeSeq: number) =>
    request<OlderMessages>('GET', `/api/rooms/${id}/messages?beforeSeq=${beforeSeq}&limit=${ROOM_PAGE}`),
  deleteRoom: (id: string) => request<{ ok: boolean }>('DELETE', `/api/rooms/${id}`, {}),
  agents: () => request<{ agents: AgentWithStatus[] }>('GET', '/api/agents').then((r) => r.agents),
  /** The members, with the last event published before they were read (see RoomSnapshot.eventSeq). */
  agentList: () => request<{ agents: AgentWithStatus[]; eventSeq?: number }>('GET', '/api/agents'),
  createAgent: (req: CreateAgentRequest) =>
    request<{ agent: AgentWithStatus }>('POST', '/api/agents', req).then((r) => r.agent),
  agentDetail: (id: string) => request<AgentDetailResponse>('GET', `/api/agents/${id}`),
  agentCommands: (id: string, refresh = false, roomId?: string) => request<AgentCommands>('GET', `/api/agents/${id}/commands?${new URLSearchParams({ ...(refresh && { refresh: '1' }), ...(roomId && { roomId }) })}`),
  updateAgent: (id: string, patch: UpdateAgentRequest) => request<UpdateAgentResponse>('PATCH', `/api/agents/${id}`, patch),
  handleSuggestion: (displayName: string, runtimeKind: RuntimeKind) =>
    request<{ handle: string }>(
      'GET',
      `/api/agents/handle-suggestion?displayName=${encodeURIComponent(displayName)}&runtimeKind=${runtimeKind}`,
    ).then((r) => r.handle),
  modelCatalog: (kind: RuntimeKind, opts: { refresh?: boolean; cwd?: string } = {}) => {
    const body = { refresh: opts.refresh === true, cwd: opts.cwd || null };
    return request<{ catalog: RuntimeModelCatalog }>('POST', `/api/runtimes/${kind}/models`, body).then((r) => r.catalog);
  },
  chatProviders: () => request<ChatProvidersResponse>('GET', '/api/chat-providers'),
  createChatProvider: (req: SaveChatProviderRequest) =>
    request<{ provider: ChatProvider }>('POST', '/api/chat-providers', req).then((r) => r.provider),
  updateChatProvider: (id: string, req: SaveChatProviderRequest) =>
    request<{ provider: ChatProvider }>('PATCH', `/api/chat-providers/${encodeURIComponent(id)}`, req).then((r) => r.provider),
  deleteChatProvider: (id: string) => request<{ ok: boolean }>('DELETE', `/api/chat-providers/${encodeURIComponent(id)}`, {}),
  addChatModel: (id: string, modelId: string) =>
    request<{ provider: ChatProvider }>('POST', `/api/chat-providers/${encodeURIComponent(id)}/models`, { id: modelId }).then((r) => r.provider),
  updateChatModel: (id: string, modelId: string, req: SaveChatModelRequest) =>
    request<{ provider: ChatProvider }>('PATCH', `/api/chat-providers/${encodeURIComponent(id)}/models/${encodeURIComponent(modelId)}`, req).then((r) => r.provider),
  removeChatModel: (id: string, modelId: string) =>
    request<{ provider: ChatProvider }>('DELETE', `/api/chat-providers/${encodeURIComponent(id)}/models/${encodeURIComponent(modelId)}`, {}).then((r) => r.provider),
  /** Free: reads the provider's model list (no message is sent). */
  checkChatProvider: (id: string) => request<ChatConnectionCheck>('POST', `/api/chat-providers/${encodeURIComponent(id)}/check`, {}),
  /** Billed: one short test message. Only after the user confirmed it. */
  testChatModel: (id: string, modelId: string, speed: string | null = null) =>
    request<ChatModelTest>('POST', `/api/chat-providers/${encodeURIComponent(id)}/models/${encodeURIComponent(modelId)}/test`, { confirm: true, ...(speed ? { speed } : {}) }),
  teamSettings: () => request<{ settings: TeamSettings }>('GET', '/api/team-settings').then((r) => r.settings),
  setTeamSettings: (settings: TeamSettings) =>
    request<{ settings: TeamSettings }>('PUT', '/api/team-settings', settings).then((r) => r.settings),
  uiPrefs: () => request<UiPrefsSnapshot>('GET', '/api/ui-prefs'),
  /** The order the chat list was dragged into; the result of a change also arrives as `sidebar-order.updated`. */
  sidebarOrder: () => request<{ order: SidebarOrder }>('GET', '/api/sidebar-order').then((r) => r.order),
  /** One drag (the groups, or one group's chats): merged over the saved order there. */
  changeSidebarOrder: (change: SidebarOrderChange) => request<{ order: SidebarOrder }>('PATCH', '/api/sidebar-order', change).then((r) => r.order),
  /** The result also arrives as `ui-prefs.updated` (in every window and on paired devices). */
  setUiPrefs: (prefs: UiPrefs) => request<{ prefs: UiPrefs }>('PUT', '/api/ui-prefs', prefs).then((r) => r.prefs),
  /** Only the fields changed here (the others stay as saved, also by another window). */
  patchUiPrefs: (change: Partial<UiPrefs>) => request<{ prefs: UiPrefs; eventSeq?: number }>('PATCH', '/api/ui-prefs', change),
  avatarDefaults: () => request<{ defaults: AvatarDefaults }>('GET', '/api/avatar-defaults').then((r) => r.defaults),
  /** null removes the runtime's (or model provider's) default; the result also arrives as `avatar-defaults.updated`. */
  setAvatarDefault: (key: AvatarDefaultKey, avatar: string | null) =>
    request<{ defaults: AvatarDefaults }>('PUT', `/api/avatar-defaults/${encodeURIComponent(key)}`, { avatar }).then((r) => r.defaults),
  recentWorkspaces: (history = true) =>
    request<RecentWorkspacesResponse>('GET', `/api/workspaces/recent${history ? '' : '?history=0'}`),
  listDirs: (path: string | null) =>
    request<DirListing>('GET', `/api/fs/dirs${path ? `?path=${encodeURIComponent(path)}` : ''}`),
  /** worktree: in this chat the member works in its own Git worktree of the folder it would use here. */
  addMember: (roomId: string, agentId: string, defaultReply = false, inRoomFolder = false, worktree = false) =>
    request('POST', `/api/rooms/${roomId}/members`, {
      agentId,
      ...(defaultReply ? { defaultReply } : {}),
      ...(inRoomFolder ? { inRoomFolder } : {}),
      ...(worktree ? { worktree } : {}),
    }),
  setDefaultReply: (roomId: string, agentId: string, defaultReply: boolean) =>
    request<{ room: Room }>('PATCH', `/api/rooms/${roomId}/members/${agentId}`, { defaultReply }),
  /** The member's working folder in this chat; null = its own. */
  setMemberWorkspace: (roomId: string, agentId: string, workspace: string | null) =>
    request<{ room: Room }>('PATCH', `/api/rooms/${roomId}/members/${agentId}`, { workspace }),
  /** The member's own Git worktree in this chat on or off (off: back to the repository). */
  setMemberWorktree: (roomId: string, agentId: string, worktree: boolean) =>
    request<{ room: Room }>('PATCH', `/api/rooms/${roomId}/members/${agentId}`, { worktree }),
  /** Every current member of the room, in the new order; the result also arrives as `members.reordered`. */
  reorderMembers: (roomId: string, agentIds: string[]) =>
    request<{ ok: true }>('PUT', `/api/rooms/${encodeURIComponent(roomId)}/members/order`, { agentIds }),
  removeMember: (roomId: string, agentId: string) =>
    request<{ ok: boolean }>('DELETE', `/api/rooms/${roomId}/members/${agentId}`, {}),
  deleteAgent: (id: string) => request<{ ok: boolean }>('DELETE', `/api/agents/${id}`, {}),
  /** `steer` (Ctrl+Enter): into the running turn of each addressed member that can take it; `queued` lists the others. */
  answerMemberQuestion: (messageId: string, answers: string[]) =>
    request<{ message: Message }>('POST', `/api/messages/${encodeURIComponent(messageId)}/answer`, { answers }),
  messageReceipt: (roomId: string, clientMessageId: string) =>
    request<{ message: Message | null }>('GET', `/api/rooms/${encodeURIComponent(roomId)}/messages/receipt?${new URLSearchParams({ clientMessageId })}`, undefined, AbortSignal.timeout(5_000)),
  postMessage: (roomId: string, body: string, clientMessageId: string, attachmentIds: string[] = [], steer = false, quotedFrom: string[] = [], handoff?: HandoffRequest, workflow?: WorkflowStartRequest, attachmentSources?: Record<string, string[]>) =>
    request<{ message: Message; queued?: SteerSkip[] }>('POST', `/api/rooms/${roomId}/messages`, {
      body,
      clientMessageId,
      ...(attachmentIds.length ? { attachmentIds } : {}),
      ...(attachmentSources && { attachmentSources }),
      ...(steer ? { steer } : {}),
      ...(quotedFrom.length ? { quotedFrom } : {}),
      ...(handoff ? { handoff } : {}),
      ...(workflow ? { workflow } : {}),
    }),
  workflowTemplates: (roomId: string) => request<WorkflowTemplateList>('GET', `/api/rooms/${roomId}/workflows/templates`),
  globalWorkflowTemplates: (lang: AgentLanguage) => request<{ templates: WorkflowTemplate[] }>('GET', `/api/workflows/templates?lang=${lang}`),
  saveGlobalWorkflowTemplate: (body: SaveWorkflowTemplateRequest) => request<{ template: WorkflowTemplate }>('POST', '/api/workflows/templates', body),
  deleteWorkflowTemplate: (id: string) => request<{ ok: boolean }>('DELETE', `/api/workflows/templates/${encodeURIComponent(id)}`, {}),
  /** An edited built-in template back as shipped. */
  restoreWorkflowTemplate: (id: string, lang: AgentLanguage, revision: number) =>
    request<{ template: WorkflowTemplate }>('POST', `/api/workflows/templates/${encodeURIComponent(id)}/restore?lang=${lang}`, { revision }),
  /** Only the chats a template is offered in (its content stays as it is). */
  setWorkflowTemplateRooms: (id: string, lang: AgentLanguage, rooms: string[] | null, revision: number) =>
    request<{ template: WorkflowTemplate }>('POST', `/api/workflows/templates/${encodeURIComponent(id)}/rooms?lang=${lang}`, { rooms, revision }),
  checkWorkflowTemplate: (def: unknown) => request<{ def: WorkflowDef }>('POST', '/api/workflows/check', { def }),
  /** Dismisses a member's workflow proposal (its card then says so; nothing runs). */
  dismissWorkflowProposal: (roomId: string, messageId: string) =>
    request<{ message: Message }>('POST', `/api/rooms/${encodeURIComponent(roomId)}/workflow-proposals/${encodeURIComponent(messageId)}/dismiss`, {}),
  saveWorkflowTemplate: (roomId: string, body: SaveWorkflowTemplateRequest) =>
    request<{ template: WorkflowTemplate }>('POST', `/api/rooms/${roomId}/workflows/templates`, body),
  workflowAction: (runId: string, body: WorkflowActionRequest) =>
    request<{ run: WorkflowRun }>('POST', `/api/workflows/${runId}/actions`, body),
  previewHandoff: (input: HandoffPreviewRequest) => request<HandoffPreview>('POST', '/api/handoff/preview', input),
  releaseHandoff: (messageId: string) => request<{ message: Message }>('POST', `/api/handoff/${messageId}/release`, {}),
  /** Raw file bytes; the server decides the type from the bytes themselves. */
  uploadAttachment: async (roomId: string, file: Blob & { name?: string }): Promise<AttachmentInfo> => {
    const res = await fetch(`/api/rooms/${roomId}/attachments`, {
      method: 'POST',
      credentials: 'same-origin',
      headers: { ...authHeaders(), 'content-type': 'application/octet-stream', 'x-filename': encodeURIComponent(file.name ?? '') },
      // WebKit can send a disk-backed File as an empty body on a service-worker-controlled page.
      body: remoteHost() ? await file.arrayBuffer() : file,
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : {};
    if (!res.ok) throw new ApiError(res.status, json.error ?? res.statusText, json.notice);
    return (json as { attachment: AttachmentInfo }).attachment;
  },
  attachmentDraftState: (roomId: string, id: string) => request<{ unboundSince: string | null }>('GET', `/api/rooms/${roomId}/attachments/${id}/draft`),
  deleteAttachment: (id: string, unboundSince?: string | null) => request<{ ok: boolean }>('DELETE', `/api/attachments/${id}`, { unboundSince }),
  /** The computer's voice input component (an older computer has none: 404). */
  voice: () => request<VoiceState>('GET', '/api/voice'),
  /** Install or retry (this computer only); progress arrives as `voice.updated`. */
  downloadVoice: () => request<VoiceState>('POST', '/api/voice/download', {}),
  removeVoice: () => request<VoiceState>('DELETE', '/api/voice', {}),
  /** Dictation (docs/VOICE_INPUT_DESIGN.md §12): opens one on the computer. */
  startDictation: (signal?: AbortSignal) => request<VoiceDictationStart>('POST', '/api/voice/dictations', {}, signal),
  /** Audio recorded since the last call (16 kHz mono 16-bit PCM) from sample `offset` on → the words so far. */
  dictationAudio: async (id: string, offset: number, pcm: Int16Array, signal?: AbortSignal): Promise<VoiceDictationState> => {
    const res = await fetch(`/api/voice/dictations/${encodeURIComponent(id)}/audio?offset=${offset}`, {
      method: 'POST',
      signal,
      credentials: 'same-origin',
      headers: { ...authHeaders(), 'content-type': 'application/octet-stream' },
      body: new Blob([pcm.slice().buffer as ArrayBuffer]),
    });
    const text = await res.text();
    const json = text ? JSON.parse(text) : {};
    if (!res.ok) throw new ApiError(res.status, json.error ?? res.statusText, json.notice);
    return json as VoiceDictationState;
  },
  /** No more audio: waits for the last words and returns the whole text. */
  endDictation: (id: string, signal?: AbortSignal) => request<VoiceTranscript>('POST', `/api/voice/dictations/${encodeURIComponent(id)}/end`, {}, signal),
  cancelDictation: (id: string) => request<{ ok: boolean }>('DELETE', `/api/voice/dictations/${encodeURIComponent(id)}`, {}),
  updateRoom: (roomId: string, patch: RoomPatch) =>
    request<{ room: Room }>('POST', `/api/rooms/${roomId}/settings`, patch).then((r) => r.room),
  createSchedule: (roomId: string, body: CreateScheduleRequest) =>
    request<{ schedule: ScheduledTask }>('POST', `/api/rooms/${roomId}/schedules`, body).then((r) => r.schedule),
  updateSchedule: (roomId: string, id: string, patch: UpdateScheduleRequest) =>
    request<{ schedule: ScheduledTask }>('POST', `/api/rooms/${roomId}/schedules/${id}`, patch).then((r) => r.schedule),
  deleteSchedule: (roomId: string, id: string) => request<{ ok: boolean }>('DELETE', `/api/rooms/${roomId}/schedules/${id}`, {}),
  runSchedule: (roomId: string, id: string, revision: number) =>
    request<{ schedule: ScheduledTask }>('POST', `/api/rooms/${roomId}/schedules/${id}/run`, { revision }).then((r) => r.schedule),
  /** With a chat: only the member's turn there; without: in every chat. */
  interrupt: (agentId: string, roomId?: string) => request<{ requested: boolean }>('POST', `/api/agents/${agentId}/interrupt`, roomId ? { roomId } : {}),
  interruptRoom: (roomId: string) => request<{ requested: number }>('POST', `/api/rooms/${roomId}/interrupt`, {}),
  decideApproval: (messageId: string, decision: ApprovalDecision, answers?: ApprovalAnswers) =>
    request<{ message: Message }>('POST', `/api/approvals/${messageId}`, { decision, ...(answers ? { answers } : {}) }).then((r) => r.message),
  withdrawMessage: (messageId: string) => request<WithdrawMessageResponse>('POST', `/api/messages/${messageId}/withdraw`, {}),
  /** A queued message of the user's into the running turn (as Ctrl+Enter); `queued` lists the members it still waits for. */
  steerQueuedMessage: (messageId: string) => request<SteerQueuedResponse>('POST', `/api/messages/${messageId}/steer`, {}),
  resumeTurn: (messageId: string) => request<{ message: Message }>('POST', `/api/resume/${messageId}`, {}).then((r) => r.message),
  ignoreResume: (messageId: string) => request<{ message: Message }>('POST', `/api/resume/${messageId}/ignore`, {}).then((r) => r.message),
  quotaResend: (messageId: string) => request<{ message: Message }>('POST', `/api/quota/${messageId}/resend`, {}).then((r) => r.message),
  quotaHandoff: (messageId: string, agentId: string) =>
    request<{ message: Message }>('POST', `/api/quota/${messageId}/handoff`, { agentId }).then((r) => r.message),
  chooseSession: (messageId: string, choice: SessionChoiceOption) =>
    request<{ message: Message }>('POST', `/api/session-choices/${messageId}`, { choice }).then((r) => r.message),
};

export type ConnectionState = 'connecting' | 'open' | 'closed';

/** Event stream with automatic reconnect. `onOpen` fires on every (re)connect so the UI can resync. */
export function connectEvents(handlers: {
  onEvent: (e: ServerEvent) => void;
  onState: (s: ConnectionState) => void;
  onOpen: () => void;
}): () => void {
  const remote = remoteHost();
  if (remote) {
    handlers.onState('connecting');
    return remote.subscribe(
      (e) => {
        if (e.type === 'hello') {
          handlers.onState('open');
          handlers.onOpen();
        }
        handlers.onEvent(e);
      },
      (online) => {
        if (!online) handlers.onState('closed');
      },
    );
  }
  let ws: WebSocket | null = null;
  let stopped = false;
  let attempt = 0;
  let timer: number | undefined;

  const open = () => {
    if (stopped) return;
    handlers.onState('connecting');
    const proto = location.protocol === 'https:' ? 'wss' : 'ws';
    ws = new WebSocket(`${proto}://${location.host}/ws`, wsProtocols());
    ws.onopen = () => {
      attempt = 0;
      handlers.onState('open');
      handlers.onOpen();
    };
    ws.onmessage = (msg) => {
      try {
        handlers.onEvent(JSON.parse(String(msg.data)) as ServerEvent);
      } catch {
        /* ignore malformed */
      }
    };
    ws.onclose = () => {
      handlers.onState('closed');
      if (stopped) return;
      const delay = Math.min(10000, 500 * 2 ** attempt++);
      timer = window.setTimeout(open, delay);
    };
  };
  open();
  return () => {
    stopped = true;
    if (timer) clearTimeout(timer);
    ws?.close();
  };
}

export function newClientMessageId(): string {
  return crypto.randomUUID();
}
