import { readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { RuntimeKind, RuntimeUpdate } from '../../shared/protocol.ts';
import { parseVersion } from './adapters/cli-path.ts';

/**
 * Whether a newer release of the CLI Harness Team runs exists (shown, never installed). Only npm installs are compared:
 * their package.json names the package and its version, and npm's `latest` tag is what `npm i -g` installs. The Codex
 * app's own CLI follows the app (see the Codex adapter's desktop update), the official installers update themselves,
 * and winget / Homebrew releases do not follow npm's, so none of these is compared.
 */

/** The official npm package of each CLI that is compared. No other package name is ever sent. */
export const NPM_PACKAGES: Partial<Record<RuntimeKind, string>> = {
  claude: '@anthropic-ai/claude-code',
  codex: '@openai/codex',
};

/** Checked again this long after the last answer. */
export const CHECK_EVERY_MS = 24 * 60 * 60_000;
/** How often the age of the answers and the installed versions are looked at. */
const TICK_MS = 60 * 60_000;
const TIMEOUT_MS = 10_000;

export interface CliLaunchInfo {
  command: string;
  argsPrefix: string[];
}

export interface NpmInstall {
  name: string;
  version: string;
  manager: 'npm' | 'pnpm' | 'yarn' | 'bun';
}

const slash = (p: string) => p.replace(/\\/g, '/');

/** The folder of package `name` that `file` lies in (…/node_modules/<name>/…), or null. */
function packageDir(file: string, name: string): string | null {
  const f = slash(file);
  const mark = `/node_modules/${name}/`;
  const i = (process.platform === 'win32' ? f.toLowerCase() : f).lastIndexOf(process.platform === 'win32' ? mark.toLowerCase() : mark);
  return i < 0 ? null : f.slice(0, i + mark.length - 1);
}

function managerOf(file: string): NpmInstall['manager'] {
  const f = slash(file).toLowerCase();
  if (f.includes('/.pnpm/') || f.includes('/pnpm/global/')) return 'pnpm';
  if (f.includes('/.bun/install/global/')) return 'bun';
  if (f.includes('/yarn/global/')) return 'yarn';
  return 'npm';
}

/**
 * The npm package a CLI is started from: the script (an npm .cmd shim runs `node <script>`) or the program itself lying
 * in node_modules/<package>, with that package's package.json naming the official package of `kind`. null otherwise.
 */
export function npmInstall(kind: RuntimeKind, launch: CliLaunchInfo): NpmInstall | null {
  const name = NPM_PACKAGES[kind];
  if (!name) return null;
  for (const p of [...launch.argsPrefix.slice(0, 1), launch.command]) {
    let real: string;
    try {
      real = realpathSync(p);
    } catch {
      continue;
    }
    const dir = packageDir(real, name);
    if (!dir) continue;
    const manager = managerOf(real);
    // A project's own copy (node_modules of a folder with a package.json) is not what `npm i -g` updates. Global npm
    // folders have no package.json; pnpm, yarn and bun keep their global packages in a project of their own.
    const owner = dirname(dirname(name.includes('/') ? dirname(dir) : dir));
    if (manager === 'npm' && existsSync(join(owner, 'package.json'))) continue;
    // In a virtual store, the owner above is the package slot inside .pnpm, not the project itself.
    if (manager === 'pnpm' && !/\/global\/\d+(?:\/(?:node_modules\/)?\.pnpm(?:\/[^/]+)?)?$/i.test(slash(owner))) continue;
    let pkg: any;
    try {
      pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    } catch {
      continue;
    }
    if (pkg?.name !== name || typeof pkg.version !== 'string' || !parseVersion(pkg.version)) continue;
    return { name, version: pkg.version, manager };
  }
  return null;
}

/** True when `latest` is newer in x.y.z than `current`; a pre-release of the same x.y.z is not older. */
export function newer(latest: string, current: string): boolean {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  if (!a || !b) return false;
  for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i]! > b[i]!;
  return false;
}

export function updateCommand(install: NpmInstall): string {
  const spec = `${install.name}@latest`;
  switch (install.manager) {
    case 'pnpm':
      return `pnpm add -g ${spec}`;
    case 'yarn':
      return `yarn global add ${spec}`;
    case 'bun':
      return `bun add -g ${spec}`;
    default:
      return `npm i -g ${spec}`;
  }
}

/**
 * npm's `latest` version of `name`. The request carries the package name only. null when it could not be read (offline,
 * no answer within `timeoutMs`, an error). `registry`: tests only.
 */
export async function npmLatest(name: string, timeoutMs = TIMEOUT_MS, registry = 'https://registry.npmjs.org'): Promise<string | null> {
  try {
    const res = await fetch(`${registry}/${name}/latest`, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
    if (!res.ok) return null;
    const body: any = await res.json();
    return typeof body?.version === 'string' && parseVersion(body.version) ? body.version : null;
  } catch {
    return null;
  }
}

interface Answer {
  version: string;
  checkedAt: number;
}

export interface CliUpdatesOptions {
  dataDir: string;
  /** Replaced by tests. */
  latest?: (name: string) => Promise<string | null>;
  now?: () => number;
  /** Something shown changed (an answer came, an installed version changed). */
  onChange?: () => void;
  /** The installed package of `kind` has another version now (updated outside Harness Team): detect it again. */
  onInstalled?: (kind: RuntimeKind) => void;
}

/** npm's newest versions of the CLIs in use, asked at start and every 24 hours, kept with the time of the answer. */
export class CliUpdates {
  private readonly file: string;
  private readonly latest: (name: string) => Promise<string | null>;
  private readonly now: () => number;
  private readonly onChange: () => void;
  private readonly onInstalled: (kind: RuntimeKind) => void;
  private readonly launches = new Map<RuntimeKind, CliLaunchInfo>();
  private readonly installs = new Map<RuntimeKind, NpmInstall>();
  /** Version changes still awaiting a successful CLI detection. */
  private readonly awaitingDetection = new Set<RuntimeKind>();
  /** Package -> npm's answer. A package whose last request failed has none: nothing is shown for it. */
  private answers: Record<string, Answer>;
  private readonly asking = new Map<string, Promise<void>>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(opts: CliUpdatesOptions) {
    this.file = join(opts.dataDir, 'cli-latest.json');
    this.latest = opts.latest ?? ((name) => npmLatest(name));
    this.now = opts.now ?? Date.now;
    this.onChange = opts.onChange ?? (() => {});
    this.onInstalled = opts.onInstalled ?? (() => {});
    this.answers = this.read();
  }

  private read(): Record<string, Answer> {
    try {
      const v = JSON.parse(readFileSync(this.file, 'utf8'));
      const out: Record<string, Answer> = {};
      for (const name of Object.values(NPM_PACKAGES)) {
        const a = v?.[name!];
        if (typeof a?.version === 'string' && parseVersion(a.version) && typeof a.checkedAt === 'number') out[name!] = { version: a.version, checkedAt: a.checkedAt };
      }
      return out;
    } catch {
      return {};
    }
  }

  private write(): void {
    try {
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.answers));
      renameSync(tmp, this.file);
    } catch {
      // Asked again at the next start.
    }
  }

  /** The CLI found for `kind` (null: none). Called at start and after each detection. */
  setLaunch(kind: RuntimeKind, launch: CliLaunchInfo | null): void {
    if (!NPM_PACKAGES[kind]) return;
    if (launch) {
      this.launches.set(kind, launch);
      this.awaitingDetection.delete(kind);
    } else this.launches.delete(kind);
    if (this.readInstall(kind)) this.onChange();
    void this.checkDue();
  }

  /** Reads the installed version again; true when what is shown changed. */
  private readInstall(kind: RuntimeKind): boolean {
    const launch = this.launches.get(kind);
    const now = launch ? npmInstall(kind, launch) : null;
    const before = this.installs.get(kind);
    if (now) this.installs.set(kind, now);
    else this.installs.delete(kind);
    return JSON.stringify(before ?? null) !== JSON.stringify(now);
  }

  start(): void {
    if (this.timer) return;
    void this.checkDue();
    this.timer = setInterval(() => {
      this.refresh();
      void this.checkDue();
    }, TICK_MS);
    this.timer.unref?.();
  }

  /** Reads the installed versions again (hourly): one updated outside Harness Team is detected again. */
  refresh(): void {
    let changed = false;
    for (const kind of this.launches.keys()) {
      const before = this.installs.get(kind)?.version;
      changed = this.readInstall(kind) || changed;
      const now = this.installs.get(kind)?.version;
      // Disappearing mid-upgrade also invalidates the detected version. Wait for a readable manifest before probing.
      if (before !== now) this.awaitingDetection.add(kind);
    }
    for (const kind of this.awaitingDetection) {
      if (this.installs.has(kind) || !this.launches.has(kind)) this.onInstalled(kind);
    }
    if (changed) this.onChange();
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Asks npm for each package in use whose answer is missing or 24 hours old. */
  checkDue(): Promise<void> {
    const names = new Set([...this.installs.values()].map((i) => i.name));
    return Promise.all(
      [...names].map((name) => {
        const a = this.answers[name];
        if (a && this.now() - a.checkedAt < CHECK_EVERY_MS && a.checkedAt <= this.now()) return undefined;
        return this.ask(name);
      }),
    ).then(() => {});
  }

  private ask(name: string): Promise<void> {
    let p = this.asking.get(name);
    if (p) return p;
    p = (async () => {
      const before = this.answers[name]?.version ?? null;
      const version = await this.latest(name).catch(() => null);
      if (version) this.answers[name] = { version, checkedAt: this.now() };
      else delete this.answers[name];
      this.write();
      if ((this.answers[name]?.version ?? null) !== before) this.onChange();
    })().finally(() => this.asking.delete(name));
    this.asking.set(name, p);
    return p;
  }

  /** The update shown for `kind`, or null. */
  update(kind: RuntimeKind): RuntimeUpdate | null {
    const install = this.installs.get(kind);
    const answer = install ? this.answers[install.name] : undefined;
    if (!install || !answer || !newer(answer.version, install.version)) return null;
    return { current: install.version, latest: answer.version, command: updateCommand(install) };
  }
}
