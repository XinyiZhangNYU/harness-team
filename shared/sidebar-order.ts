import type { SidebarOrder } from './protocol.ts';

/** One drag in the chat list: the new order of the project groups, or of the chats of one group. */
export interface SidebarOrderChange {
  groups?: string[];
  rooms?: string[];
}

/**
 * A drag applied over the saved order (#17309): the groups replace the saved group order; the chats of one group take
 * the places those chats had among all of them, so the other groups' chats and the group order stay as saved (also when
 * an older window sends it).
 */
export function mergeSidebarOrder(saved: SidebarOrder, change: SidebarOrderChange): SidebarOrder {
  const groups = change.groups ? [...new Set(change.groups)] : saved.groups;
  if (!change.rooms) return { groups, rooms: saved.rooms };
  const moved = [...new Set(change.rooms)];
  const set = new Set(moved);
  const first = saved.rooms.findIndex((id) => set.has(id));
  const rest = saved.rooms.filter((id) => !set.has(id));
  const at = first < 0 ? rest.length : saved.rooms.slice(0, first).filter((id) => !set.has(id)).length;
  return { groups, rooms: [...rest.slice(0, at), ...moved, ...rest.slice(at)] };
}
