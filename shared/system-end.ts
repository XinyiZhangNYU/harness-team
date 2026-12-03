import { readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** Raw Windows process status seen when the OS terminates the runtime during session end. */
export const WINDOWS_TERMINATE_PROCESS = 0x40010004;

/** A confirmed OS session end. A Windows shutdown query alone may be cancelled. */
export interface SystemEnd {
  queryAt: string;
  confirmedAt: string;
}

// Each confirmation has its own marker. Its name contains the complete record: a half-written payload
// cannot lose a turn, and consuming an old marker cannot delete a newer shutdown notification.
const marker = (dir: string, query: number, confirmed: number) => join(dir, `system-session-end-${query}-${confirmed}.mark`);

export function recordSystemEnd(dataDir: string, queryAt: number | null, confirmedAt = Date.now()): void {
  writeFileSync(marker(dataDir, Math.min(queryAt ?? confirmedAt, confirmedAt), confirmedAt), '', { flush: true });
}

export function readSystemEnds(dataDir: string): SystemEnd[] {
  const ends: SystemEnd[] = [];
  for (const file of readdirSync(dataDir)) {
    const match = /^system-session-end-(\d{1,14})-(\d{1,14})\.mark$/.exec(file);
    if (!match) continue;
    const query = Number(match[1]), confirmed = Number(match[2]);
    if (query <= confirmed) ends.push({ queryAt: new Date(query).toISOString(), confirmedAt: new Date(confirmed).toISOString() });
  }
  return ends;
}

export function clearSystemEnd(dataDir: string, end: SystemEnd): void {
  try {
    rmSync(marker(dataDir, Date.parse(end.queryAt), Date.parse(end.confirmedAt)), { force: true });
  } catch (e) {
    // Recovery is idempotent if the same marker is read at the next start.
    console.warn('Could not remove system session end marker:', (e as NodeJS.ErrnoException).code);
  }
}
