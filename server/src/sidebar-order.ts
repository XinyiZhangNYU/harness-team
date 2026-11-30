import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { SIDEBAR_ORDER_LIMITS, type SidebarOrder } from '../../shared/protocol.ts';
import type { SidebarOrderChange } from '../../shared/sidebar-order.ts';

const EMPTY: SidebarOrder = { groups: [], rooms: [] };

const list = (x: unknown, max: number, len: number): string[] | null => {
  if (!Array.isArray(x) || x.length > max) return null;
  if (!x.every((s) => typeof s === 'string' && s.length <= len)) return null;
  return [...new Set(x as string[])];
};

/** A stored SidebarOrder (each entry once, in the limits), or null when it is not one. */
export function parseSidebarOrder(v: unknown): SidebarOrder | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  const groups = list(r.groups, SIDEBAR_ORDER_LIMITS.groups, SIDEBAR_ORDER_LIMITS.groupKey);
  const rooms = list(r.rooms, SIDEBAR_ORDER_LIMITS.rooms, SIDEBAR_ORDER_LIMITS.roomId);
  return groups && rooms ? { groups, rooms } : null;
}

/** One drag sent by a window: the groups' order and / or one group's chats (at least one), or null. */
export function parseSidebarOrderChange(v: unknown): SidebarOrderChange | null {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  const groups = r.groups === undefined ? undefined : list(r.groups, SIDEBAR_ORDER_LIMITS.groups, SIDEBAR_ORDER_LIMITS.groupKey);
  const rooms = r.rooms === undefined ? undefined : list(r.rooms, SIDEBAR_ORDER_LIMITS.rooms, SIDEBAR_ORDER_LIMITS.roomId);
  if (groups === null || rooms === null || (!groups && !rooms)) return null;
  return { ...(groups && { groups }), ...(rooms && { rooms }) };
}

/** The order the user dragged the chat list into: one file in the data folder (empty until first dragged). */
export class SidebarOrderFile {
  private readonly file: string;
  private cached: SidebarOrder | undefined;

  constructor(dataDir: string) {
    this.file = join(dataDir, 'sidebar-order.json');
  }

  get(): SidebarOrder {
    if (this.cached) return this.cached;
    try {
      this.cached = parseSidebarOrder(JSON.parse(readFileSync(this.file, 'utf8'))) ?? EMPTY;
    } catch {
      this.cached = EMPTY;
    }
    return this.cached;
  }

  set(next: SidebarOrder): SidebarOrder {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(next));
    renameSync(tmp, this.file);
    this.cached = next;
    return next;
  }
}
