import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { L, type Localized, type NoticeText, zhOf } from '../../../../shared/notices.ts';
import { redactForLog } from '../../redact.ts';
import { defaultKillTree, OWN_GROUP } from '../claude/process.ts';

/**
 * One `pi --mode rpc` process: commands as JSON lines on stdin, responses (`type: "response"`, matched by `id`) and
 * events on stdout. Records are split on LF only (pi's RPC framing): Node's readline would also split on U+2028/U+2029
 * inside JSON strings.
 */
export interface PiRpcHandlers {
  /** Every stdout record that is not the response to one of our commands. */
  onEvent(msg: any): void;
  onExit(reason: Localized, code: number | null): void;
}

export interface PiRpcOptions {
  cwd: string;
  env: NodeJS.ProcessEnv;
  protocolLog?: string;
  killTree?: (pid: number) => void;
}

export class PiRpcError extends Error {
  readonly notice: NoticeText | null;
  constructor(message: Localized) {
    super(zhOf(message));
    this.name = 'PiRpcError';
    this.notice = typeof message === 'string' ? null : message;
  }
}

export class PiRpcProcess {
  private child: ChildProcessWithoutNullStreams | null = null;
  private exited = false;
  private seq = 0;
  private buf = '';
  private readonly pending = new Map<string, { resolve: (v: any) => void; reject: (e: Error) => void; timer?: NodeJS.Timeout }>();
  stderrTail = '';
  exitReason: Localized | null = null;
  readonly closed: Promise<void>;
  private markClosed!: () => void;
  private readonly command: string;
  private readonly args: string[];
  private readonly opts: PiRpcOptions;
  private readonly handlers: PiRpcHandlers;

  constructor(command: string, args: string[], opts: PiRpcOptions, handlers: PiRpcHandlers) {
    this.command = command;
    this.args = args;
    this.opts = opts;
    this.handlers = handlers;
    this.closed = new Promise((r) => (this.markClosed = r));
  }

  get running(): boolean {
    return !!this.child && !this.exited;
  }

  get pid(): number | undefined {
    return this.child?.pid;
  }

  start(): void {
    this.log('spawn', { command: this.command, args: this.args, cwd: this.opts.cwd });
    const child = spawn(this.command, this.args, { cwd: this.opts.cwd, env: this.opts.env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, detached: OWN_GROUP });
    this.child = child;
    child.stdin.on('error', () => {}); // surfaced through 'close'
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (d: string) => {
      this.stderrTail = (this.stderrTail + d).slice(-4000);
      this.log('stderr', d);
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      this.buf += d;
      let i: number;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i).replace(/\r$/, '');
        this.buf = this.buf.slice(i + 1);
        if (line.trim()) this.onLine(line);
      }
    });
    const gone = (reason: NoticeText, code: number | null = null) => {
      if (this.exited) return;
      this.exited = true;
      const tail = this.stderrTail.trim();
      this.exitReason = tail ? L('{reason}：{tail}', '{reason}: {tail}', { reason, tail: tail.slice(-500) }) : reason;
      this.log('exit', zhOf(this.exitReason));
      for (const [, p] of this.pending) {
        if (p.timer) clearTimeout(p.timer);
        p.reject(new PiRpcError(this.exitReason));
      }
      this.pending.clear();
      this.markClosed();
      this.handlers.onExit(this.exitReason, code);
    };
    child.on('error', (e) => gone(L('无法启动 pi：{error}', 'Could not start pi: {error}', { error: e.message })));
    // 'close', so every stdout record has been delivered before the exit is reported.
    child.on('close', (code, signal) =>
      gone(L('pi 进程已退出（code {code}{signal}）', 'The pi process exited (code {code}{signal})', { code: String(code ?? 'null'), signal: signal ? `, ${signal}` : null }), code),
    );
  }

  /** Sends a command and resolves with pi's response record (`success`, `data`, `error`). */
  request(cmd: Record<string, unknown>, timeoutMs = 30_000): Promise<{ success: boolean; data?: any; error?: string }> {
    if (!this.running) return Promise.reject(new PiRpcError(this.exitReason ?? L('pi 进程未运行', 'The pi process is not running')));
    const id = `ht-${++this.seq}`;
    return new Promise((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              this.pending.delete(id);
              reject(new PiRpcError(L('pi 的 {cmd} 在 {s} 秒内没有回应', 'pi did not answer {cmd} within {s} s', { cmd: String(cmd.type), s: Math.round(timeoutMs / 1000) })));
            }, timeoutMs)
          : undefined;
      this.pending.set(id, { resolve, reject, timer });
      this.write({ ...cmd, id });
    });
  }

  /** A record that gets no response (extension_ui_response). */
  write(msg: unknown): void {
    if (!this.running) return;
    this.log('out', msg);
    this.child!.stdin.write(JSON.stringify(msg) + '\n');
  }

  /** Closes stdin (pi shuts down in order), then kills the process tree if it lingers. */
  async close(graceMs = 3000): Promise<void> {
    const child = this.child;
    if (!child || this.exited) return;
    child.stdin.end();
    const done = await Promise.race([this.closed.then(() => true), sleep(graceMs).then(() => false)]);
    if (!done) {
      this.kill();
      await Promise.race([this.closed, sleep(2000)]);
    }
  }

  kill(): void {
    const child = this.child;
    if (!child || this.exited || !child.pid) return;
    (this.opts.killTree ?? defaultKillTree)(child.pid);
  }

  private onLine(line: string) {
    let msg: any;
    try {
      msg = JSON.parse(line);
    } catch {
      this.log('in-raw', line);
      return;
    }
    this.log('in', msg);
    if (msg?.type === 'response' && typeof msg.id === 'string') {
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        if (p.timer) clearTimeout(p.timer);
        p.resolve(msg);
        return;
      }
    }
    this.handlers.onEvent(msg);
  }

  private log(dir: string, msg: unknown) {
    if (!this.opts.protocolLog) return;
    try {
      appendFileSync(this.opts.protocolLog, JSON.stringify({ t: new Date().toISOString(), pid: this.child?.pid, dir, msg: redactForLog(withoutImages(msg)) }) + '\n');
    } catch {
      // logging must never break the protocol
    }
  }
}

/** Image data is logged by size only. */
function withoutImages(msg: unknown): unknown {
  if (!msg || typeof msg !== 'object' || !Array.isArray((msg as any).images)) return msg;
  return { ...(msg as object), images: (msg as any).images.map((i: any) => ({ mimeType: i?.mimeType, bytes: typeof i?.data === 'string' ? i.data.length : 0 })) };
}

export function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
