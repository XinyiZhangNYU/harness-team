import type {
  AgentWithStatus,
  AvatarDefaults,
  DeliveryInfo,
  Message,
  ContextUsage,
  PlanUsage,
  RemoteState,
  Room,
  RoomSnapshot,
  RuntimeDescriptor,
  ScheduledTask,
  ServerEvent,
  Task,
} from '../../shared/protocol.ts';
import { applyDelta } from '../../shared/protocol.ts';
import type { ConnectionState } from './api.ts';

export interface State {
  rooms: Room[];
  agents: Record<string, AgentWithStatus>;
  runtimes: RuntimeDescriptor[];
  currentRoomId: string | null;
  /** Loaded room contents; only rooms that were opened are present. */
  messages: Record<string, Message[]>;
  members: Record<string, string[]>;
  /** Delivery records per loaded room (push queue stages). */
  deliveries: Record<string, DeliveryInfo[]>;
  /** Scheduled tasks per loaded room. */
  schedules: Record<string, ScheduledTask[]>;
  connection: ConnectionState;
  /** Default member avatar per runtime (for members without their own picture). */
  avatarDefaults: AvatarDefaults;
  /** The plan usage each harness last reported (Claude Code, Codex). */
  planUsage: Partial<Record<PlanUsage['runtime'], PlanUsage>>;
  /** How full each member's context window is, per loaded room and agent id. */
  context: Record<string, Record<string, ContextUsage>>;
  /** Remote access: paired devices and pairing (null until loaded). */
  remote: RemoteState | null;
}

export const initialState: State = {
  rooms: [],
  agents: {},
  runtimes: [],
  currentRoomId: null,
  messages: {},
  members: {},
  deliveries: {},
  schedules: {},
  connection: 'connecting',
  avatarDefaults: {},
  planUsage: {},
  context: {},
  remote: null,
};

export type Action =
  | { type: 'bootstrap'; rooms: Room[]; agents: AgentWithStatus[]; runtimes: RuntimeDescriptor[] }
  | { type: 'select'; roomId: string | null }
  | { type: 'snapshot'; snapshot: RoomSnapshot }
  | { type: 'older'; roomId: string; messages: Message[]; deliveries: DeliveryInfo[] }
  | { type: 'connection'; state: ConnectionState }
  | { type: 'avatarDefaults'; defaults: AvatarDefaults }
  | { type: 'planUsage'; usage: PlanUsage[] }
  | { type: 'remote'; remote: RemoteState }
  | { type: 'event'; event: ServerEvent };

function upsertById<T extends { id: string | number }>(list: T[], item: T): T[] {
  const i = list.findIndex((x) => x.id === item.id);
  if (i < 0) return [...list, item];
  const next = list.slice();
  next[i] = item;
  return next;
}

function upsertMessage(list: Message[], m: Message): Message[] {
  const i = list.findIndex((x) => x.id === m.id);
  if (i >= 0) {
    const next = list.slice();
    next[i] = m;
    return next;
  }
  const next = [...list, m];
  next.sort((a, b) => a.seq - b.seq);
  return next;
}

export function reducer(state: State, action: Action): State {
  switch (action.type) {
    case 'bootstrap': {
      const agents = Object.fromEntries(action.agents.map((a) => [a.id, a]));
      const currentRoomId =
        state.currentRoomId && action.rooms.some((r) => r.id === state.currentRoomId)
          ? state.currentRoomId
          : (action.rooms[0]?.id ?? null);
      return { ...state, rooms: action.rooms, agents, runtimes: action.runtimes, currentRoomId };
    }
    case 'select':
      return { ...state, currentRoomId: action.roomId };
    case 'older': {
      // Older messages go in front of the loaded ones (a room that was not loaded, or was left, is not filled in).
      const list = state.messages[action.roomId];
      if (!list) return state;
      const have = new Set(list.map((m) => m.id));
      const older = action.messages.filter((m) => !have.has(m.id));
      if (!older.length) return state;
      const ds = state.deliveries[action.roomId] ?? [];
      const haveD = new Set(ds.map((d) => d.id));
      return {
        ...state,
        messages: { ...state.messages, [action.roomId]: [...older, ...list].sort((a, b) => a.seq - b.seq) },
        deliveries: { ...state.deliveries, [action.roomId]: [...action.deliveries.filter((d) => !haveD.has(d.id)), ...ds] },
      };
    }
    case 'snapshot': {
      const { room, members, messages, deliveries, schedules, context } = action.snapshot;
      const agents = { ...state.agents };
      for (const m of members) agents[m.id] = m;
      // A fresh snapshot (reconnect, reopening the chat) has the latest page only: older pages scrolled back to stay.
      const first = messages[0]?.seq;
      const kept = first === undefined ? [] : (state.messages[room.id] ?? []).filter((m) => m.seq < first);
      const keptIds = new Set(kept.map((m) => m.id));
      const keptDeliveries = kept.length ? (state.deliveries[room.id] ?? []).filter((d) => keptIds.has(d.messageId)) : [];
      return {
        ...state,
        agents,
        messages: { ...state.messages, [room.id]: [...kept, ...messages] },
        members: { ...state.members, [room.id]: members.map((m) => m.id) },
        deliveries: { ...state.deliveries, [room.id]: [...keptDeliveries, ...deliveries] },
        schedules: { ...state.schedules, [room.id]: schedules ?? [] },
        context: { ...state.context, [room.id]: context ?? {} },
        rooms: state.rooms.map((r) => (r.id === room.id ? room : r)),
      };
    }
    case 'connection':
      return { ...state, connection: action.state };
    case 'avatarDefaults':
      return { ...state, avatarDefaults: action.defaults };
    case 'planUsage':
      return { ...state, planUsage: Object.fromEntries(action.usage.map((u) => [u.runtime, u])) };
    case 'remote':
      return { ...state, remote: action.remote };
    case 'event':
      return applyEvent(state, action.event);
  }
}

function applyEvent(state: State, e: ServerEvent): State {
  switch (e.type) {
    case 'hello':
      return state;
    case 'runtimes.updated':
      return { ...state, runtimes: e.runtimes };
    case 'remote.updated':
      return { ...state, remote: e.remote };
    case 'ui-prefs.updated':
      return state; // applied by PrefsProvider
    case 'avatar-defaults.updated':
      return { ...state, avatarDefaults: e.defaults };
    case 'plan-usage.updated':
      return { ...state, planUsage: { ...state.planUsage, [e.usage.runtime]: e.usage } };
    case 'context.updated': {
      const cur = { ...state.context[e.roomId] };
      if (e.usage) cur[e.agentId] = e.usage;
      else delete cur[e.agentId];
      return { ...state, context: { ...state.context, [e.roomId]: cur } };
    }
    case 'room.created':
      if (state.rooms.some((r) => r.id === e.room.id)) return state;
      return { ...state, rooms: [...state.rooms, e.room] };
    case 'room.updated':
      return { ...state, rooms: state.rooms.map((r) => (r.id === e.room.id ? e.room : r)) };
    case 'room.deleted': {
      const i = state.rooms.findIndex((r) => r.id === e.roomId);
      if (i < 0) return state;
      const rooms = state.rooms.filter((r) => r.id !== e.roomId);
      // The deleted room was open: move to its neighbour in the list.
      const currentRoomId =
        state.currentRoomId === e.roomId ? (rooms[Math.min(i, rooms.length - 1)]?.id ?? null) : state.currentRoomId;
      return {
        ...state,
        rooms,
        currentRoomId,
        messages: without(state.messages, e.roomId),
        members: without(state.members, e.roomId),
        deliveries: without(state.deliveries, e.roomId),
        schedules: without(state.schedules, e.roomId),
      };
    }
    case 'delivery.updated': {
      const list = state.deliveries[e.delivery.roomId];
      if (!list) return state;
      return { ...state, deliveries: { ...state.deliveries, [e.delivery.roomId]: upsertById(list, e.delivery) } };
    }
    case 'schedule.updated': {
      const list = state.schedules[e.schedule.roomId];
      if (!list) return state;
      return { ...state, schedules: { ...state.schedules, [e.schedule.roomId]: upsertById(list, e.schedule) } };
    }
    case 'schedule.deleted': {
      const list = state.schedules[e.roomId];
      if (!list) return state;
      return { ...state, schedules: { ...state.schedules, [e.roomId]: list.filter((x) => x.id !== e.scheduleId) } };
    }
    case 'agent.created':
    case 'agent.updated':
      return { ...state, agents: { ...state.agents, [e.agent.id]: e.agent } };
    case 'agent.status': {
      const a = state.agents[e.agentId];
      if (!a) return state;
      return { ...state, agents: { ...state.agents, [a.id]: { ...a, status: e.status, busyIn: e.busyIn ?? {} } } };
    }
    case 'member.added': {
      const cur = state.members[e.roomId];
      if (!cur || cur.includes(e.agentId)) return state;
      return { ...state, members: { ...state.members, [e.roomId]: [...cur, e.agentId] } };
    }
    case 'members.reordered': {
      if (!state.members[e.roomId]) return state;
      return { ...state, members: { ...state.members, [e.roomId]: e.agentIds } };
    }
    case 'member.removed': {
      const cur = state.members[e.roomId];
      if (!cur || !cur.includes(e.agentId)) return state;
      return { ...state, members: { ...state.members, [e.roomId]: cur.filter((id) => id !== e.agentId) } };
    }
    case 'message.created':
    case 'message.updated': {
      const list = state.messages[e.message.roomId];
      if (!list) return state;
      const next = { ...state, messages: { ...state.messages, [e.message.roomId]: upsertMessage(list, e.message) } };
      // A withdrawn message has no deliveries any more (the server removed them).
      const ds = state.deliveries[e.message.roomId];
      if (e.message.meta?.type !== 'withdrawn' || !ds?.some((d) => d.messageId === e.message.id)) return next;
      return { ...next, deliveries: { ...state.deliveries, [e.message.roomId]: ds.filter((d) => d.messageId !== e.message.id) } };
    }
    case 'message.delta': {
      const list = state.messages[e.roomId];
      if (!list) return state;
      const i = list.findIndex((m) => m.id === e.messageId);
      if (i < 0) return state;
      const cur = list[i]!;
      const body = applyDelta(cur.body, e.offset, e.delta);
      if (body === null || body === cur.body) return state;
      const next = list.slice();
      next[i] = { ...cur, body };
      return { ...state, messages: { ...state.messages, [e.roomId]: next } };
    }
  }
}

function without<T>(rec: Record<string, T>, key: string): Record<string, T> {
  if (!(key in rec)) return rec;
  const next = { ...rec };
  delete next[key];
  return next;
}
