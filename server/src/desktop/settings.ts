import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { type AlwaysAllowedApp, DEFAULT_DESKTOP_SETTINGS, type DesktopSettings, type DesktopSettingsChange } from '../../../shared/protocol.ts';

/** App-wide desktop control settings: `<dataDir>/desktop/settings.json`. */
export class DesktopSettingsFile {
  private readonly file: string;
  private cached: DesktopSettings | null = null;

  constructor(dataDir: string) {
    this.file = join(dataDir, 'desktop', 'settings.json');
  }

  get(): DesktopSettings {
    if (this.cached) return this.cached;
    let raw: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(readFileSync(this.file, 'utf8'));
      if (parsed && typeof parsed === 'object') raw = parsed;
    } catch {
      // missing or unreadable: the defaults
    }
    this.cached = {
      allowForeground: typeof raw.allowForeground === 'boolean' ? raw.allowForeground : DEFAULT_DESKTOP_SETTINGS.allowForeground,
      guardFullscreen: typeof raw.guardFullscreen === 'boolean' ? raw.guardFullscreen : DEFAULT_DESKTOP_SETTINGS.guardFullscreen,
      alwaysApps: Array.isArray(raw.alwaysApps)
        ? raw.alwaysApps
            .filter((a): a is AlwaysAllowedApp => !!a && typeof a === 'object' && typeof a.key === 'string' && !!a.key && typeof a.label === 'string')
            .map((a) => ({ key: a.key, label: a.label }))
        : [],
    };
    return this.cached;
  }

  allowsApp(key: string): boolean {
    return this.get().alwaysApps.some((a) => a.key === key);
  }

  allowApp(key: string, label: string): void {
    const s = this.get();
    if (!s.alwaysApps.some((a) => a.key === key)) this.save({ ...s, alwaysApps: [...s.alwaysApps, { key, label }] });
  }

  /** One switch changed in a window: the others stay as saved. */
  set(change: DesktopSettingsChange): DesktopSettings {
    const s = this.get();
    this.save({
      ...s,
      ...(typeof change.allowForeground === 'boolean' ? { allowForeground: change.allowForeground } : {}),
      ...(typeof change.guardFullscreen === 'boolean' ? { guardFullscreen: change.guardFullscreen } : {}),
      ...(change.removeAlwaysApp ? { alwaysApps: s.alwaysApps.filter((a) => a.key !== change.removeAlwaysApp) } : {}),
    });
    return this.get();
  }

  private save(next: DesktopSettings): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(tmp, JSON.stringify(next, null, 2));
    renameSync(tmp, this.file);
    this.cached = next;
  }
}
