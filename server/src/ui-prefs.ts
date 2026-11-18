import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { isAgentAvatar, UI_USER_NAME_MAX, type UiPrefs } from '../../shared/protocol.ts';

const PALETTE_RE = /^[a-z0-9-]{1,40}$/;

/** A stored or sent UiPrefs, or null when it is not one. */
export function parseUiPrefs(v: unknown): UiPrefs | null {
  if (!v || typeof v !== 'object') return null;
  const r = v as Record<string, unknown>;
  if (r.lang !== 'zh' && r.lang !== 'en') return null;
  if (r.theme !== 'system' && r.theme !== 'light' && r.theme !== 'dark') return null;
  if (typeof r.palette !== 'string' || !PALETTE_RE.test(r.palette)) return null;
  if (typeof r.userName !== 'string' || r.userName.length > UI_USER_NAME_MAX) return null;
  if (r.userAvatar !== null && !isAgentAvatar(r.userAvatar)) return null;
  return { lang: r.lang, theme: r.theme, palette: r.palette, userName: r.userName, userAvatar: r.userAvatar };
}

/** The user's UiPrefs: one file in the data folder; null until a window first saved them. */
export class UiPrefsFile {
  private readonly file: string;
  private cached: UiPrefs | null | undefined;

  constructor(dataDir: string) {
    this.file = join(dataDir, 'ui-prefs.json');
  }

  get(): UiPrefs | null {
    if (this.cached !== undefined) return this.cached;
    try {
      this.cached = parseUiPrefs(JSON.parse(readFileSync(this.file, 'utf8')));
    } catch {
      this.cached = null;
    }
    return this.cached;
  }

  set(next: UiPrefs): UiPrefs {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(next));
    renameSync(tmp, this.file);
    this.cached = next;
    return next;
  }
}
