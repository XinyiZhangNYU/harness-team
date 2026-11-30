import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { DEFAULT_TEAM_SETTINGS, RELAY_DELIVERIES, type RelayDelivery, type TeamSettings } from '../../shared/protocol.ts';

/** A stored or sent TeamSettings, or null when it is not one. */
export function parseTeamSettings(v: unknown): TeamSettings | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  if (!RELAY_DELIVERIES.includes(r.relayDelivery as RelayDelivery)) return null;
  return { relayDelivery: r.relayDelivery as RelayDelivery };
}

/** The team's settings: one file in the data folder; the defaults until they were first saved. */
export class TeamSettingsFile {
  private readonly file: string;
  private cached: TeamSettings | undefined;

  constructor(dataDir: string) {
    this.file = join(dataDir, 'team-settings.json');
  }

  get(): TeamSettings {
    if (this.cached !== undefined) return this.cached;
    try {
      this.cached = parseTeamSettings(JSON.parse(readFileSync(this.file, 'utf8'))) ?? { ...DEFAULT_TEAM_SETTINGS };
    } catch {
      this.cached = { ...DEFAULT_TEAM_SETTINGS };
    }
    return this.cached;
  }

  set(next: TeamSettings): TeamSettings {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(next));
    renameSync(tmp, this.file);
    this.cached = next;
    return next;
  }
}
