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
  if (r.expandApiReasoning !== undefined && typeof r.expandApiReasoning !== 'boolean') return null;
  if (r.showWorkflowShortcut !== undefined && typeof r.showWorkflowShortcut !== 'boolean') return null;
  return { lang: r.lang, theme: r.theme, palette: r.palette, userName: r.userName, userAvatar: r.userAvatar,
    ...(r.expandApiReasoning !== undefined && { expandApiReasoning: r.expandApiReasoning }),
    ...(r.showWorkflowShortcut !== undefined && { showWorkflowShortcut: r.showWorkflowShortcut }) };
}

const DEFAULTS: UiPrefs = { lang: 'en', theme: 'system', palette: 'default', userName: '', userAvatar: null };

/**
 * Some preferences changed in one window (#17244): applied over the saved ones (or the defaults), so another window's
 * change to another one stays. null when a field sent is not valid.
 */
export function mergeUiPrefs(saved: UiPrefs | null, change: unknown): UiPrefs | null {
  if (!change || typeof change !== 'object' || Array.isArray(change)) return null;
  const known = ['lang', 'theme', 'palette', 'userName', 'userAvatar', 'expandApiReasoning', 'showWorkflowShortcut'];
  const fields = Object.fromEntries(Object.entries(change as Record<string, unknown>).filter(([k]) => known.includes(k)));
  return parseUiPrefs({ ...(saved ?? DEFAULTS), ...fields });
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
    // A whole set from an older window leaves out the newer fields: those stay as saved.
    const expandApiReasoning = next.expandApiReasoning ?? this.get()?.expandApiReasoning;
    const showWorkflowShortcut = next.showWorkflowShortcut ?? this.get()?.showWorkflowShortcut;
    const saved = { ...next, ...(expandApiReasoning !== undefined && { expandApiReasoning }), ...(showWorkflowShortcut !== undefined && { showWorkflowShortcut }) };
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(saved));
    renameSync(tmp, this.file);
    this.cached = saved;
    return saved;
  }
}
