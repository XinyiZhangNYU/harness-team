import { parse, type TomlTable, type TomlValue } from 'smol-toml';
import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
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
        out.set(fullName.toLowerCase(), { fullName, version: m[3]!, root: m[1]! + fullName });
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
    const m = fullName ? /^OpenAI\.Codex_(\d+(?:\.\d+){1,3})_/i.exec(fullName) : null;
    if (!m) continue;
    out.push({ fullName: fullName!, version: m[1]!, at: /SystemTime=['"]([^'"]+)['"]/.exec(event)?.[1] ?? null });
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
