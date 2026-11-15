import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { tmpdir } from 'node:os';
import { defaultKillTree } from './claude/process.ts';

/**
 * Short-lived harness processes that read a plan's usage (no model request). Each is started, asked once and stopped.
 * Nothing they print is logged or kept: Kimi's local server prints its own access token.
 */

function start(command: string, args: string[], env: NodeJS.ProcessEnv): ChildProcessWithoutNullStreams {
  const child = spawn(command, args, { cwd: tmpdir(), stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true, env, detached: process.platform !== 'win32' });
  child.stdin.on('error', () => {});
  return child;
}

function stop(child: ChildProcessWithoutNullStreams): void {
  if (child.exitCode !== null || child.signalCode !== null) return;
  try {
    child.stdin.end();
  } catch {
    // already closed
  }
  if (child.pid) defaultKillTree(child.pid);
}

/** One JSON-RPC request with Content-Length framing over stdio (the Copilot SDK's server mode). */
export async function contentLengthRequest(command: string, args: string[], env: NodeJS.ProcessEnv, method: string, params: unknown, timeoutMs: number): Promise<any> {
  const child = start(command, args, env);
  try {
    return await new Promise<any>((resolve, reject) => {
      let buf = Buffer.alloc(0);
      let stderr = '';
      const timer = setTimeout(() => reject(new Error(`${method} timed out after ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
      const done = (fn: () => void) => {
        clearTimeout(timer);
        fn();
      };
      const send = (msg: unknown) => {
        const body = Buffer.from(JSON.stringify(msg), 'utf8');
        child.stdin.write(`Content-Length: ${body.length}\r\n\r\n`);
        child.stdin.write(body);
      };
      child.stderr.setEncoding('utf8');
      child.stderr.on('data', (d: string) => (stderr = (stderr + d).slice(-2000)));
      child.stdout.on('data', (d: Buffer) => {
        buf = Buffer.concat([buf, d]);
        for (;;) {
          const head = buf.indexOf('\r\n\r\n');
          if (head < 0) return;
          const len = Number(/content-length:\s*(\d+)/i.exec(buf.subarray(0, head).toString('ascii'))?.[1]);
          if (!Number.isFinite(len)) return done(() => reject(new Error('unexpected output')));
          if (buf.length < head + 4 + len) return;
          let msg: any;
          try {
            msg = JSON.parse(buf.subarray(head + 4, head + 4 + len).toString('utf8'));
          } catch {
            msg = null;
          }
          buf = buf.subarray(head + 4 + len);
          if (!msg) continue;
          if (msg.method && msg.id !== undefined) {
            // A request from the server (none is expected for this one): declined.
            send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'not supported' } });
          } else if (msg.id === 1) {
            if (msg.error) done(() => reject(new Error(String(msg.error.message ?? 'error'))));
            else done(() => resolve(msg.result));
            return;
          }
        }
      });
      child.on('error', (e) => done(() => reject(new Error(`failed to start ${command}: ${e.message}`))));
      child.on('exit', (code) => done(() => reject(new Error(`exited (code ${code ?? 'null'})${stderr.trim() ? `: ${stderr.trim().split('\n').pop()}` : ''}`))));
      send({ jsonrpc: '2.0', id: 1, method, params });
    });
  } finally {
    stop(child);
  }
}

const KIMI_URL = /http:\/\/(127\.0\.0\.1|localhost):(\d+)\//;
const KIMI_TOKEN = /^\s*Token:\s*(\S+)/m;

/**
 * Kimi Code's `GET /api/v1/oauth/usage` from a local `kimi web` server started for this read: its address and access
 * token are taken from what it prints when it is ready (the token file is never read), and the server is stopped after
 * the one request. Returns the response body.
 */
export async function kimiWebUsage(command: string, argsPrefix: string[], env: NodeJS.ProcessEnv, timeoutMs: number): Promise<any> {
  const child = start(command, [...argsPrefix, 'web', '--no-open'], env);
  try {
    const { origin, token } = await new Promise<{ origin: string; token: string }>((resolve, reject) => {
      let out = '';
      const timer = setTimeout(() => reject(new Error(`kimi web did not start within ${Math.round(timeoutMs / 1000)} s`)), timeoutMs);
      const on = (d: Buffer) => {
        out = (out + d.toString('utf8')).slice(-8000);
        const url = KIMI_URL.exec(out);
        const tok = KIMI_TOKEN.exec(out);
        if (url && tok) {
          clearTimeout(timer);
          resolve({ origin: `http://127.0.0.1:${url[2]}`, token: tok[1]! });
        }
      };
      child.stdout.on('data', on);
      child.stderr.on('data', on);
      child.on('error', (e) => {
        clearTimeout(timer);
        reject(new Error(`failed to start ${command}: ${e.message}`));
      });
      // What it printed may hold the token: the error only says that it stopped.
      child.on('exit', (code) => {
        clearTimeout(timer);
        reject(new Error(`kimi web exited (code ${code ?? 'null'})`));
      });
    });
    const res = await fetch(`${origin}/api/v1/oauth/usage`, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(timeoutMs) });
    if (!res.ok) throw new Error(`kimi web: HTTP ${res.status}`);
    return await res.json();
  } finally {
    stop(child);
  }
}
