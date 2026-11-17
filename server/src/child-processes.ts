import { execFile } from 'node:child_process';
import { existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { basename, extname, join } from 'node:path';
import { defaultKillTree } from './adapters/claude/process.ts';

/**
 * The long-lived runtime processes Harness Team starts (the Codex app-server), kept in `<dataDir>/child-processes.json`
 * while they run. A run that ended without stopping them (crash, forced end) leaves them behind holding the members'
 * threads open (Codex: "thread … already has an active writer"); the next start ends the ones still running.
 */
export interface ChildProcessTracker {
  add(pid: number, command: string): void;
  remove(pid: number): void;
}

interface Entry {
  pid: number;
  command: string;
  /** When it was started (ms since epoch). */
  startedAt: number;
}

export interface ProcessInfo {
  /** When the OS says it started (ms since epoch). */
  startedAt: number;
  /** Executable path or name. */
  exe: string;
}

/** A process counts as the one recorded only when its executable and start time match (pids are reused). */
const START_SLACK_MS = 10_000;

export class ChildProcessFile implements ChildProcessTracker {
  private readonly file: string;
  private entries: Entry[];

  constructor(dataDir: string) {
    this.file = join(dataDir, 'child-processes.json');
    this.entries = this.read();
  }

  private read(): Entry[] {
    try {
      const v = JSON.parse(readFileSync(this.file, 'utf8'));
      return Array.isArray(v) ? v.filter((e) => Number.isInteger(e?.pid) && typeof e.command === 'string' && typeof e.startedAt === 'number') : [];
    } catch {
      return [];
    }
  }

  private write() {
    try {
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.entries));
      renameSync(tmp, this.file);
    } catch {
      // best effort: the processes run either way
    }
  }

  add(pid: number, command: string): void {
    this.entries = [...this.entries.filter((e) => e.pid !== pid), { pid, command, startedAt: Date.now() }];
    this.write();
  }

  remove(pid: number): void {
    if (!this.entries.some((e) => e.pid === pid)) return;
    this.entries = this.entries.filter((e) => e.pid !== pid);
    this.write();
  }

  /**
   * At startup, before anything is started: ends the recorded processes a previous run left running. Returns how many
   * were ended. `probe` and `kill` are replaced by tests.
   */
  async cleanup(probe: (pids: number[]) => Promise<Map<number, ProcessInfo>> = processInfo, kill: (pid: number) => void = defaultKillTree): Promise<number> {
    const left = this.entries;
    if (!left.length) return 0;
    let ended = 0;
    const found = await probe(left.map((e) => e.pid)).catch(() => new Map<number, ProcessInfo>());
    for (const e of left) {
      const p = found.get(e.pid);
      if (!p || !sameExe(p.exe, e.command) || Math.abs(p.startedAt - e.startedAt) > START_SLACK_MS) continue;
      kill(e.pid);
      ended++;
    }
    this.entries = this.entries.filter((e) => !left.includes(e));
    if (existsSync(this.file) || this.entries.length) this.write();
    return ended;
  }
}

function sameExe(a: string, b: string): boolean {
  const name = (p: string) => basename(p.replace(/\\/g, '/'), extname(p)).toLowerCase();
  return name(a) === name(b);
}

/** Start time and executable of the given processes that are running. */
export function processInfo(pids: number[]): Promise<Map<number, ProcessInfo>> {
  const out = new Map<number, ProcessInfo>();
  const ids = pids.filter((p) => Number.isInteger(p) && p > 0);
  if (!ids.length) return Promise.resolve(out);
  if (process.platform === 'win32') {
    const filter = ids.map((p) => `ProcessId=${p}`).join(' or ');
    const script = `Get-CimInstance Win32_Process -Filter '${filter}' | ForEach-Object { '{0}|{1}|{2}' -f $_.ProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(), $(if ($_.ExecutablePath) { $_.ExecutablePath } else { $_.Name }) }`;
    return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]).then((text) => {
      for (const line of text.split(/\r?\n/)) {
        const [pid, at, exe] = line.trim().split('|');
        if (pid && at && exe) out.set(Number(pid), { startedAt: Number(at), exe });
      }
      return out;
    });
  }
  // etime: [[dd-]hh:]mm:ss since it started; comm: the executable.
  // ps exits 1 when some of them are not running; what it printed still counts.
  return run('ps', ['-o', 'pid=,etime=,comm=', '-p', ids.join(',')], true).then((text) => {
    const now = Date.now();
    for (const line of text.split('\n')) {
      const m = /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
      if (!m?.[1] || !m[2] || !m[3]) continue;
      const secs = elapsedSeconds(m[2]);
      if (secs !== null) out.set(Number(m[1]), { startedAt: now - secs * 1000, exe: m[3] });
    }
    return out;
  });
}

/** `ps` etime ([[dd-]hh:]mm:ss) in seconds. */
export function elapsedSeconds(etime: string): number | null {
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(etime);
  if (!m) return null;
  return Number(m[1] ?? 0) * 86400 + Number(m[2] ?? 0) * 3600 + Number(m[3]) * 60 + Number(m[4]);
}

function run(cmd: string, args: string[], exitCodeOk = false): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 15_000, windowsHide: true }, (err, stdout) => {
      if (err && !(exitCodeOk && typeof err.code === 'number')) reject(err);
      else resolve(String(stdout));
    });
  });
}
