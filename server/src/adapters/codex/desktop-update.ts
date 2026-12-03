import { parse, type TomlTable, type TomlValue } from 'smol-toml';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

/**
 * Windows: the Codex app (an MSIX package in C:\Program Files\WindowsApps) cannot install an update while a program of
 * the old version runs. Codex's computer-use plugin is started from the app's package (its path is written into
 * config.toml by the app), so a Harness Team Codex member keeps the old version in use for as long as the shared
 * app-server runs. These read what Codex's settings point to and what Windows logged when it could not install.
 */

/** A version of the Codex app that Codex's settings point into. */
export interface AppPackage {
  /** e.g. OpenAI.Codex_26.1103.7773.0_x64__2p2nqsd0c76g0 */
  fullName: string;
  version: string;
  /** The package folder (C:\Program Files\WindowsApps\<fullName>). */
  root: string;
}

export function codexHome(env: NodeJS.ProcessEnv = process.env): string {
  return env.CODEX_HOME || join(homedir(), '.codex');
}

/** Numeric comparison of dotted versions (26.1120.6357.0 > 26.1103.7773.0). */
export function compareVersions(a: string, b: string): number {
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d) return d;
  }
  return 0;
}

const PACKAGE_PATH = /((?:[A-Za-z]:)?[\\/][^'"\r\n]*?WindowsApps[\\/])(OpenAI\.Codex_(\d+(?:\.\d+){1,3})_[A-Za-z0-9_]+)/gi;

/** Read decoded paths from active configuration, including quoted and inline MCP tables. */
export function configPackages(home: string): AppPackage[] {
  let config: TomlTable;
  try {
    config = parse(readFileSync(join(home, 'config.toml'), 'utf8'));
  } catch {
    return [];
  }
  const out = new Map<string, AppPackage>();
  function visit(value: TomlValue) {
    if (typeof value === 'string') {
      for (const m of value.matchAll(PACKAGE_PATH)) {
        const fullName = m[2]!;
        if (officialPackageVersion(fullName)) out.set(fullName.toLowerCase(), { fullName, version: m[3]!, root: m[1]! + fullName });
      }
    } else if (typeof value === 'object' && value !== null) {
      for (const child of Object.values(value)) visit(child);
    }
  }
  const { mcp_servers, ...other } = config;
  visit(other);
  if (mcp_servers && typeof mcp_servers === 'object') {
    for (const server of Object.values(mcp_servers)) {
      if (server && typeof server === 'object' && 'enabled' in server && server.enabled === false) continue;
      visit(server);
    }
  }
  return [...out.values()];
}

/**
 * The Codex app's publisher id: the end of its package full name (Name_Version_Arch_ResourceId_PublisherId), from
 * OpenAI's signing certificate. A package with the same name from another publisher is not the Codex app (#21162 R01).
 */
export const CODEX_PUBLISHER_ID = '2p2nqsd0c76g0';
const OFFICIAL_PACKAGE = new RegExp(`^OpenAI\\.Codex_(\\d+(?:\\.\\d+){1,3})_[A-Za-z0-9]+_[A-Za-z0-9]*_${CODEX_PUBLISHER_ID}$`, 'i');

/** The version of the official Codex app package with this full name, or null (another app or publisher). */
export function officialPackageVersion(fullName: string): string | null {
  return OFFICIAL_PACKAGE.exec(fullName)?.[1] ?? null;
}

/** Where Windows records the app packages installed for this user (one key per package, with its folder). */
const PACKAGES_KEY = 'HKCU\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\CurrentVersion\\AppModel\\Repository\\Packages';

function reg(args: string[], timeoutMs = 10_000): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile('reg.exe', args, { timeout: timeoutMs, windowsHide: true, maxBuffer: 8 * 1024 * 1024 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
  });
}

/** The Codex app's package full names among `reg query <Packages>` output (not its runtime or other packages). */
export function codexPackageKeys(text: string): string[] {
  return text
    .split(/\r?\n/)
    .map((l) => l.trim().split('\\').pop() ?? '')
    .filter((n) => officialPackageVersion(n) !== null);
}

/** `PackageRootFolder` of a `reg query <key> /v PackageRootFolder` answer. */
export function packageRootOf(text: string): string | null {
  return /PackageRootFolder\s+REG_SZ\s+(.+?)\s*$/m.exec(text)?.[1] ?? null;
}

/**
 * Windows: the Codex app packages installed for this user, from the registry Windows keeps of them (read with the
 * system's reg.exe; no PowerShell). Empty when they cannot be read.
 */
export async function installedAppPackages(): Promise<AppPackage[]> {
  if (process.platform !== 'win32') return [];
  let names: string[];
  try {
    names = codexPackageKeys(await reg(['query', PACKAGES_KEY]));
  } catch {
    return [];
  }
  const out: AppPackage[] = [];
  for (const fullName of names) {
    const root = packageRootOf(await reg(['query', `${PACKAGES_KEY}\\${fullName}`, '/v', 'PackageRootFolder']).catch(() => ''));
    const version = officialPackageVersion(fullName);
    if (root && version) out.push({ fullName, version, root });
  }
  return out;
}

/**
 * The Codex CLI inside the Codex app's packages Windows has installed for this user (`app\resources\codex.exe`), those
 * that exist. Only Windows' own records count: a path in config.toml is no reason to run a program (#21039 T02).
 */
export async function packagedCodexClis(installed: () => Promise<AppPackage[]> = installedAppPackages): Promise<string[]> {
  const out: string[] = [];
  for (const p of await installed()) {
    const exe = join(p.root, 'app', 'resources', 'codex.exe');
    if (!out.some((o) => o.toLowerCase() === exe.toLowerCase()) && existsSync(exe)) out.push(exe);
  }
  return out;
}

const IN_PATH = /^(.*?[\\/]WindowsApps[\\/]+)(OpenAI\.Codex_(\d+(?:\.\d+){1,3})_[A-Za-z0-9_]+)[\\/]/i;

/** The Codex app package a program runs from (its path lies in one), or null. */
export function packageOfPath(path: string): AppPackage | null {
  const m = IN_PATH.exec(path);
  return m && officialPackageVersion(m[2]!) ? { fullName: m[2]!, version: m[3]!, root: `${m[1]!.replace(/[\\/]+$/, '')}${m[1]!.at(-1)}${m[2]!}` } : null;
}

/** Whether `file` lies in folder `root` (Windows paths: any separator, any case). */
export function inFolder(file: string, root: string): boolean {
  const norm = (p: string) => p.replace(/\//g, '\\').toLowerCase();
  return norm(file).startsWith(`${norm(root).replace(/\\+$/, '')}\\`);
}

/** The newest version among `pkgs`, or null. */
export function newestPackage(pkgs: AppPackage[]): AppPackage | null {
  return pkgs.reduce<AppPackage | null>((a, p) => (!a || compareVersions(p.version, a.version) > 0 ? p : a), null);
}

/** ERROR_PACKAGES_IN_USE: "Unable to install because the following apps need to be closed". */
const IN_USE = '0x80073d02';

const dataOf = (event: string, name: string) => new RegExp(`<Data Name=['"]${name}['"]>([^<]*)</Data>`).exec(event)?.[1]?.trim() ?? null;

/**
 * Versions of the Codex app that Windows could not install because an old version was in use, from the
 * AppXDeploymentServer log as XML (`wevtutil /f:xml`): the error code and package name are the same in every language.
 */
export function blockedInstalls(xml: string): { fullName: string; version: string; at: string | null }[] {
  const out: { fullName: string; version: string; at: string | null }[] = [];
  for (const event of xml.split('</Event>')) {
    if ((dataOf(event, 'ErrorCode') ?? '').toLowerCase() !== IN_USE) continue;
    const fullName = dataOf(event, 'PackageFullName') ?? dataOf(event, 'MainPackageFullName');
    const version = fullName ? officialPackageVersion(fullName) : null;
    if (!version) continue;
    out.push({ fullName: fullName!, version, at: /SystemTime=['"]([^'"]+)['"]/.exec(event)?.[1] ?? null });
  }
  return out;
}

/**
 * The last day of the AppXDeploymentServer log's install failures (events 404 and 821), as XML, read with the
 * system's own wevtutil.exe (not PowerShell 7, itself a Store app that cannot start when Store apps cannot).
 */
export function readDeploymentLog(timeoutMs = 15_000): Promise<string> {
  const query = '*[System[(EventID=404 or EventID=821) and TimeCreated[timediff(@SystemTime) <= 86400000]]]';
  return new Promise((resolve, reject) => {
    execFile(
      'wevtutil.exe',
      ['qe', 'Microsoft-Windows-AppXDeploymentServer/Operational', `/q:${query}`, '/f:xml', '/rd:true', '/c:200'],
      { timeout: timeoutMs, windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout) => (err ? reject(err) : resolve(String(stdout))),
    );
  });
}
