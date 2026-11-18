import type { ServerEvent } from '../../shared/protocol.ts';

/**
 * Set by the remote page when this UI runs on another device: the computer's events come through its encrypted
 * connection instead of this origin's /ws (requests go through the page's service worker).
 */
export interface RemoteHost {
  /** Server events (a 'hello' each time the connection is up again) and whether the computer can be reached. */
  subscribe(onEvent: (e: ServerEvent) => void, onOnline: (online: boolean) => void): () => void;
  desktopName: string;
  /** Back to the list of computers (closes the window when `ownWindow`). */
  leave(): void;
  /** A window the desktop app opened for this computer only. */
  ownWindow?: boolean;
}

export function remoteHost(): RemoteHost | null {
  return (globalThis as { __htRemote?: RemoteHost }).__htRemote ?? null;
}
