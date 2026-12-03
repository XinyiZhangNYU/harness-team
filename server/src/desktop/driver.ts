import { type ChildProcess, spawn } from 'node:child_process';
import { join } from 'node:path';
import { L, type Localized } from '../../../shared/notices.ts';
import { type CliLaunch, cliFromPath, cliVersion, findCli, olderThan } from '../adapters/cli-path.ts';

/**
 * Cua Driver (trycua/cua, MIT): the program members operate Windows apps through. Harness Team does not bundle or
 * install it; it is found on this computer (HT_CUA_DRIVER_PATH, PATH, or the official installer's folder) and run as
 * `cua-driver mcp` (MCP over stdio) only while members use it.
 */

/** The first release Harness Team was checked against (tool names and arguments change between releases). */
export const MIN_CUA_DRIVER_VERSION = '0.72.0';

export interface CuaDriverLaunch {
  command: string;
  argsPrefix: string[];
  path: string;
  version: string;
}

export type CuaDriverDetection = { launch: CuaDriverLaunch; problem: null } | { launch: null; problem: Localized };

/**
 * How Harness Team runs the driver: its files under Harness Team's data folder, no usage reports to Cua, no update
 * checks against GitHub, and no scripts (run_script) whatever its own config says.
 */
export function cuaDriverEnv(base: NodeJS.ProcessEnv, home: string): NodeJS.ProcessEnv {
  return {
    ...base,
    CUA_DRIVER_RS_HOME: home,
    CUA_DRIVER_HOME: home,
    CUA_HOME: home,
    CUA_DRIVER_RS_TELEMETRY_ENABLED: 'false',
    CUA_TELEMETRY_ENABLED: 'false',
    CUA_TELEMETRY: 'off',
    CUA_DRIVER_RS_UPDATE_CHECK: 'false',
    CUA_DRIVER_DISABLE_RUN_SCRIPT: '1',
  };
}

/** Finds the driver and checks its version. Windows only for now (#25063). */
export async function detectCuaDriver(env: NodeJS.ProcessEnv, home: string, platform: NodeJS.Platform = process.platform): Promise<CuaDriverDetection> {
  if (platform !== 'win32') return { launch: null, problem: L('电脑操作目前只支持 Windows', 'Desktop control works on Windows only for now') };
  const installed = env.LOCALAPPDATA ? [join(env.LOCALAPPDATA, 'Programs', 'Cua', 'cua-driver', 'bin')] : [];
  const found: CliLaunch | null = env.HT_CUA_DRIVER_PATH ? cliFromPath(env.HT_CUA_DRIVER_PATH, env) : findCli('cua-driver', env, installed);
  if (!found) {
    return {
      launch: null,
      problem: env.HT_CUA_DRIVER_PATH
        ? L('HT_CUA_DRIVER_PATH 指向的文件不可执行', 'HT_CUA_DRIVER_PATH does not point to an executable')
        : L('未找到 Cua Driver（cua-driver）', 'Cua Driver (cua-driver) was not found'),
    };
  }
  const r = await cliVersion(found, cuaDriverEnv(env, home));
  if (r.failure !== null) return { launch: null, problem: L('无法运行 Cua Driver：{error}', 'Could not run Cua Driver: {error}', { error: r.failure }) };
  const m = /cua-driver\s+v?(\d+\.\d+\.\d+)/i.exec(r.output);
  if (!m) return { launch: null, problem: L('找到的 cua-driver 不是 Cua Driver（版本输出：{out}）', 'The cua-driver found is not Cua Driver (version output: {out})', { out: r.output.trim().slice(0, 80) }) };
  const version = m[1]!;
  if (olderThan(version, MIN_CUA_DRIVER_VERSION)) {
    return { launch: null, problem: L('Cua Driver {v} 版本过旧，需要 {min} 或更高版本', 'Cua Driver {v} is too old; {min} or later is needed', { v: version, min: MIN_CUA_DRIVER_VERSION }) };
  }
  return { launch: { command: found.command, argsPrefix: found.argsPrefix, path: found.path, version }, problem: null };
}

export interface CuaToolResult {
  content?: { type: string; text?: string; data?: string; mimeType?: string }[];
  structuredContent?: any;
  isError?: boolean;
}

/** One `cua-driver mcp` process: JSON-RPC over stdio, one line per message. */
export class CuaDriverClient {
  private readonly child: ChildProcess;
  private buf = '';
  private next = 1;
  private readonly waiting = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private exited = false;
  readonly ready: Promise<void>;
  /** Settles once the process has really exited (ending it is not instant on Windows). */
  readonly gone: Promise<void>;

  constructor(launch: Pick<CuaDriverLaunch, 'command' | 'argsPrefix'>, env: NodeJS.ProcessEnv, onExit?: () => void) {
    this.child = spawn(launch.command, [...launch.argsPrefix, 'mcp'], { env, stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
    this.child.stdout!.setEncoding('utf8');
    this.child.stdout!.on('data', (d: string) => this.onData(d));
    let ended: () => void = () => {};
    this.gone = new Promise<void>((r) => (ended = r));
    const gone = (why: string) => {
      if (this.exited) return;
      this.exited = true;
      for (const w of this.waiting.values()) w.reject(new Error(why));
      this.waiting.clear();
      ended();
      onExit?.();
    };
    this.child.on('exit', (code) => gone(`Cua Driver exited (${code ?? 'signal'})`));
    // Only a process that never started is gone: a refused kill (EPERM) leaves it running, and it is ended again (#26767).
    this.child.on('error', (e: NodeJS.ErrnoException) => {
      if (!this.child.pid || String(e.syscall ?? '').startsWith('spawn')) gone(`Cua Driver could not start: ${e.message}`);
    });
    this.child.stdin!.on('error', () => {});
    this.ready = this.request('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'harness-team', version: '1' },
    }, 30_000).then(() => this.notify('notifications/initialized'));
  }

  get alive(): boolean {
    return !this.exited;
  }

  private onData(d: string) {
    this.buf += d;
    let i: number;
    while ((i = this.buf.indexOf('\n')) >= 0) {
      const line = this.buf.slice(0, i).trim();
      this.buf = this.buf.slice(i + 1);
      if (!line) continue;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (typeof msg?.id !== 'number') continue;
      const w = this.waiting.get(msg.id);
      if (!w) continue;
      this.waiting.delete(msg.id);
      if (msg.error) w.reject(new Error(String(msg.error.message ?? 'Cua Driver error')));
      else w.resolve(msg.result);
    }
  }

  private notify(method: string) {
    if (!this.exited) this.child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', method }) + '\n');
  }

  request(method: string, params: object, timeoutMs: number, signal?: AbortSignal): Promise<any> {
    if (this.exited) return Promise.reject(new Error('Cua Driver is not running'));
    if (signal?.aborted) return Promise.reject(new Error('aborted'));
    const id = this.next++;
    return new Promise((resolve, reject) => {
      const done = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.waiting.delete(id);
      };
      const onAbort = () => {
        done();
        reject(new Error('aborted'));
      };
      const timer = setTimeout(() => {
        done();
        reject(new Error(`Cua Driver did not answer ${method} within ${Math.round(timeoutMs / 1000)} s`));
      }, timeoutMs);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiting.set(id, {
        resolve: (v) => {
          done();
          resolve(v);
        },
        reject: (e) => {
          done();
          reject(e);
        },
      });
      this.child.stdin!.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    });
  }

  callTool(name: string, args: object, timeoutMs: number, signal?: AbortSignal): Promise<CuaToolResult> {
    return this.request('tools/call', { name, arguments: args }, timeoutMs, signal);
  }

  /** Ended at once (the user stopped desktop control): an action in progress ends now. */
  kill(killTree?: (pid: number) => void): void {
    if (this.exited || !this.child.pid) return;
    if (!killTree) return void this.child.kill();
    killTree(this.child.pid);
    // Ending the tree may fail (taskkill refused): the driver itself is then ended directly (#26713).
    setTimeout(() => {
      if (!this.exited) this.child.kill();
    }, 1500).unref?.();
  }

  /** Ends stdin (the driver stops its own runtime then); killed if it is still there after a few seconds. */
  close(killTree?: (pid: number) => void): Promise<void> {
    if (this.exited) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        if (!this.exited && this.child.pid) {
          if (killTree) killTree(this.child.pid);
          else this.child.kill();
        }
        resolve();
      }, 3000);
      this.child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      try {
        this.child.stdin!.end();
      } catch {
        // already closed
      }
    });
  }
}
