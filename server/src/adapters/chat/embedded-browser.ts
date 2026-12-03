import { randomUUID } from 'node:crypto';
import type { BrowserResult, BrowserToolName } from './browser.ts';

interface ParentPort {
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
  postMessage(message: unknown): void;
}

export interface EmbeddedBrowserTarget {
  roomId: string;
  agentId: string;
  turnId: string;
}

export class EmbeddedBrowserBridge {
  private readonly port: ParentPort;
  private readonly turns = new WeakMap<AbortSignal, string>();
  private readonly pending = new Map<string, (reply: { value?: unknown; error?: string }) => void>();

  constructor(port: ParentPort) {
    this.port = port;
    port.on('message', ({ data }) => {
      const reply = data as { type?: string; id?: string; value?: unknown; error?: string } | null;
      if (reply?.type === 'embedded-browser-result' && typeof reply.id === 'string') this.pending.get(reply.id)?.(reply);
    });
  }

  target(roomId: string, agentId: string, signal: AbortSignal): EmbeddedBrowserTarget {
    signal.throwIfAborted();
    let turnId = this.turns.get(signal);
    if (!turnId) {
      turnId = randomUUID();
      this.turns.set(signal, turnId);
      signal.addEventListener('abort', () => this.release(signal), { once: true });
    }
    return { roomId, agentId, turnId };
  }

  release(signal: AbortSignal): void {
    const turnId = this.turns.get(signal);
    if (turnId) this.port.postMessage({ type: 'embedded-browser-release', turnId });
  }

  removeRoom(roomId: string): void {
    this.port.postMessage({ type: 'embedded-browser-remove-room', roomId });
  }

  async setBlockPrivate(blockPrivate: boolean): Promise<void> {
    await this.request({ action: 'network-policy', blockPrivate }, AbortSignal.timeout(15_000));
  }

  /**
   * readOnly (a read-only turn's read; host: the site this member was last shown): no tab is opened, and a tab that
   * shows another site once it is free is not taken. `refused` says which, and nothing was taken or loaded.
   */
  prepare(target: EmbeddedBrowserTarget, name: BrowserToolName, args: Record<string, unknown>, signal: AbortSignal, readOnly?: { host: string | null }) {
    return this.request<{ url: string | null; revision: string | null; refused?: 'empty' | 'shared' }>({ action: 'prepare', target, name, args, ...(readOnly ? { readOnly } : {}) }, signal);
  }

  /** The tab a read would use, without taking, opening or loading one; null: the chat has none open. */
  peek(target: EmbeddedBrowserTarget, signal: AbortSignal) {
    return this.request<{ url: string | null; held: boolean } | null>({ action: 'peek', target }, signal);
  }

  page(target: EmbeddedBrowserTarget, signal: AbortSignal) {
    return this.request<{ url: string | null; revision: string | null }>({ action: 'page', target }, signal);
  }

  call(target: EmbeddedBrowserTarget, name: BrowserToolName, args: Record<string, unknown>, revision: string | null, signal: AbortSignal) {
    return this.request<BrowserResult>({ action: 'call', target, name, args, revision }, signal);
  }

  private request<T>(message: object, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    const id = randomUUID();
    return new Promise((resolve, reject) => {
      const finish = (reply: { value?: unknown; error?: string }) => {
        this.pending.delete(id);
        signal.removeEventListener('abort', abort);
        clearTimeout(timer);
        if (reply.error) reject(new Error(reply.error));
        else resolve(reply.value as T);
      };
      const cancel = (error: string) => {
        this.port.postMessage({ type: 'embedded-browser-cancel', id });
        finish({ error });
      };
      const abort = () => cancel('Browser request cancelled');
      const timer = setTimeout(() => cancel('Timed out waiting for the embedded browser'), 120_000);
      signal.addEventListener('abort', abort, { once: true });
      this.pending.set(id, finish);
      this.port.postMessage({ type: 'embedded-browser-request', id, ...message });
    });
  }
}
