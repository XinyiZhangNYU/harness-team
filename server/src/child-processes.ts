import { execFile } from 'node:child_process';
import { existsSync, readFileSync, readlinkSync, renameSync, writeFileSync } from 'node:fs';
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
  /** What the OS reported for it right after it started, when it could be asked: matched exactly later. */
  os?: ProcessInfo;
}

export interface ProcessInfo {
  /** When the OS says it started (ms since epoch). */
  startedAt: number;
  /** Executable path or name. */
  exe: string;
  /** The start time is to the millisecond (Windows), not whole seconds (`ps`). */
  exact?: boolean;
  /** Linux: other names it goes by (the script it runs, its process name), to match the command it was started as. */
  names?: string[];
}

/** A process counts as the one recorded only when its executable and start time match (pids are reused). */
const START_SLACK_MS = 10_000;
/** The same, against the start time the OS reported for it (`ps` gives whole seconds; Windows, milliseconds). */
const OS_START_SLACK_MS = 2_000;
const OS_START_SLACK_EXACT_MS = 1;

export class ChildProcessFile implements ChildProcessTracker {
  private readonly file: string;
  private entries: Entry[];

  private readonly probe: (pids: number[]) => Promise<Map<number, ProcessInfo>>;

  /** `probe` is replaced by tests. */
  constructor(dataDir: string, probe: (pids: number[]) => Promise<Map<number, ProcessInfo>> = processInfo) {
    this.file = join(dataDir, 'child-processes.json');
    this.probe = probe;
    this.entries = this.read();
  }

  private read(): Entry[] {
    try {
      const v = JSON.parse(readFileSync(this.file, 'utf8'));
      return Array.isArray(v)
        ? v
            .filter((e) => Number.isInteger(e?.pid) && typeof e.command === 'string' && typeof e.startedAt === 'number')
            .map((e): Entry => {
              const os = e.os && typeof e.os.exe === 'string' && typeof e.os.startedAt === 'number' ? { exe: e.os.exe, startedAt: e.os.startedAt, ...(e.os.exact === true ? { exact: true } : {}) } : undefined;
              return { pid: e.pid, command: e.command, startedAt: e.startedAt, ...(os ? { os } : {}) };
            })
        : [];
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
    const entry: Entry = { pid, command, startedAt: Date.now() };
    this.entries = [...this.entries.filter((e) => e.pid !== pid), entry];
    this.write();
    // The OS's own start time and executable for it, so a later run tells it apart from a process given the same pid.
    void this.probe([pid])
      .then((found) => {
        const p = found.get(pid);
        if (!p || !this.entries.includes(entry) || !runs(p, command)) return;
        // A launcher found only by its command line (`node <script>`) may still become the program itself (Codex's npm
        // launcher does on macOS and Linux, keeping the pid); its executable then changes, so only the start time
        // counts. On Windows a match is always by the executable, so nothing changes there.
        if (!sameExe(p.exe, command)) return;
        entry.os = p;
        this.write();
      })
      .catch(() => {});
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
  async cleanup(probe: (pids: number[]) => Promise<Map<number, ProcessInfo>> = this.probe, kill: (pid: number) => void = defaultKillTree): Promise<number> {
    const left = this.entries;
    if (!left.length) return 0;
    let ended = 0;
    let found: Map<number, ProcessInfo>;
    try {
      found = await probe(left.map((e) => e.pid));
    } catch {
      // Could not look: they stay recorded for the next start.
      return 0;
    }
    for (const e of left) {
      const p = found.get(e.pid);
      if (!p || !runs(p, e.command)) continue;
      const slack = e.os ? (p.exact && e.os.exact ? OS_START_SLACK_EXACT_MS : OS_START_SLACK_MS) : START_SLACK_MS;
      if (e.os ? p.exe !== e.os.exe || Math.abs(p.startedAt - e.os.startedAt) > slack : Math.abs(p.startedAt - e.startedAt) > slack) continue;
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

/** Whether the process found is one started as `command` (its executable, or on Linux the script it runs). */
function runs(p: ProcessInfo, command: string): boolean {
  return [p.exe, ...(p.names ?? [])].some((n) => sameExe(n, command));
}

/** Linux's clock ticks per second for /proc start times (USER_HZ, 100 on every common architecture). */
const LINUX_TICKS_PER_SECOND = 100;

/**
 * Linux, from /proc: the executable's path, the start time (boot time + ticks since boot) and the command line's first
 * two words (an interpreter's script). The process name alone is not enough: a program can rename it (Node does).
 */
function linuxProcessInfo(ids: number[]): Map<number, ProcessInfo> {
  const out = new Map<number, ProcessInfo>();
  const btime = /^btime (\d+)$/m.exec(readFileSync('/proc/stat', 'utf8'))?.[1];
  if (!btime) throw new Error('no boot time in /proc/stat');
  for (const pid of ids) {
    let stat: string;
    try {
      stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
    } catch {
      continue; // not running
    }
    const close = stat.lastIndexOf(')');
    const comm = stat.slice(stat.indexOf('(') + 1, close);
    // After "pid (comm) " the state is field 3, so the start time (field 22) is the 20th.
    const ticks = Number(stat.slice(close + 2).split(' ')[19]);
    if (!Number.isFinite(ticks)) continue;
    let exe = comm;
    try {
      exe = readlinkSync(`/proc/${pid}/exe`).replace(/ \(deleted\)$/, '');
    } catch {
      // Not ours to read: the process name stands in.
    }
    let args: string[] = [];
    try {
      args = readFileSync(`/proc/${pid}/cmdline`, 'utf8').split('\0').slice(0, 2).filter(Boolean);
    } catch {
      // Gone, or not ours to read.
    }
    out.set(pid, { startedAt: Number(btime) * 1000 + (ticks * 1000) / LINUX_TICKS_PER_SECOND, exe, names: [...args, comm] });
  }
  return out;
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
        if (pid && at && exe) out.set(Number(pid), { startedAt: Number(at), exe, exact: true });
      }
      return out;
    });
  }
  if (process.platform === 'linux') {
    try {
      return Promise.resolve(linuxProcessInfo(ids));
    } catch (e) {
      return Promise.reject(e instanceof Error ? e : new Error(String(e)));
    }
  }
  // etime: [[dd-]hh:]mm:ss since it started; comm: the executable.
  // ps exits 1 when some of them are not running; what it printed still counts. Anything else is a failed lookup.
  return run('ps', ['-o', 'pid=,etime=,comm=', '-p', ids.join(',')], true).then(async (text) => {
    const now = Date.now();
    for (const line of text.split('\n')) {
      const m = /^\s*(\d+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
      if (!m?.[1] || !m[2] || !m[3]) continue;
      const secs = elapsedSeconds(m[2]);
      if (secs !== null) out.set(Number(m[1]), { startedAt: now - secs * 1000, exe: m[3] });
    }
    // macOS: comm is the name the process was started as (`node` for a `#!/usr/bin/env node` script, which is what an
    // npm-installed CLI is), so the command line is kept too, as on Linux. ps does not quote it: the script's path may
    // have spaces, so each prefix of the rest up to a space is a candidate.
    if (process.platform === 'darwin' && out.size) {
      const args = await run('ps', ['-o', 'pid=,args=', '-p', [...out.keys()].join(',')], true);
      for (const line of args.split('\n')) {
        const m = /^\s*(\d+)\s+(\S+)(?:\s+(.+?))?\s*$/.exec(line);
        const p = m?.[1] && m[2] ? out.get(Number(m[1])) : undefined;
        if (!p) continue;
        const rest = (m![3] ?? '').split(' ').filter(Boolean);
        p.names = [m![2]!, ...rest.slice(0, 8).map((_, i) => rest.slice(0, i + 1).join(' '))];
      }
    }
    return out;
  });
}

/**
 * Windows: the processes below `root` (its children, theirs, …) from one snapshot, with start time and program. A
 * process counts as a child only when it started after its parent, so a parent id that was reused is not followed.
 * Elsewhere: an empty map (a process group ends the whole tree there).
 */
export function descendantsOf(root: number): Promise<Map<number, ProcessInfo>> {
  const out = new Map<number, ProcessInfo>();
  if (process.platform !== 'win32' || !Number.isInteger(root) || root <= 0) return Promise.resolve(out);
  const script = "Get-CimInstance Win32_Process | Where-Object { $_.CreationDate } | ForEach-Object { '{0}|{1}|{2}|{3}' -f $_.ProcessId, $_.ParentProcessId, ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds(), $(if ($_.ExecutablePath) { $_.ExecutablePath } else { $_.Name }) }";
  return run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]).then((text) => {
    const all = new Map<number, { parent: number; info: ProcessInfo }>();
    for (const line of text.split(/\r?\n/)) {
      const [pid, parent, at, ...exe] = line.trim().split('|');
      if (pid && parent && at && exe.length) all.set(Number(pid), { parent: Number(parent), info: { startedAt: Number(at), exe: exe.join('|'), exact: true } });
    }
    const children = new Map<number, number[]>();
    for (const [pid, p] of all) children.set(p.parent, [...(children.get(p.parent) ?? []), pid]);
    const todo = [root];
    while (todo.length) {
      const parent = todo.pop()!;
      const since = all.get(parent)?.info.startedAt ?? 0;
      for (const pid of children.get(parent) ?? []) {
        const p = all.get(pid)!;
        if (pid === root || out.has(pid) || p.info.startedAt < since) continue;
        out.set(pid, p.info);
        todo.push(pid);
      }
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

/** `notFoundOk`: exit status 1 with nothing on stderr (none of the processes asked about is running) is an answer. */
function run(cmd: string, args: string[], notFoundOk = false): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: 15_000, windowsHide: true }, (err, stdout, stderr) => {
      if (err && !(notFoundOk && err.code === 1 && !String(stderr).trim())) reject(err);
      else resolve(String(stdout));
    });
  });
}
