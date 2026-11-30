import type { ServerEvent } from '../../shared/protocol.ts';

type TerminalEvent = Extract<ServerEvent, { type: `terminal.${string}` }>;
const listeners = new Set<(event: TerminalEvent) => void>();

export function subscribeTerminalEvents(listener: (event: TerminalEvent) => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** High-frequency terminal output goes directly to the mounted panel, outside chat state. */
export function forwardTerminalEvent(event: ServerEvent): boolean {
  switch (event.type) {
    case 'terminal.data':
    case 'terminal.tab':
    case 'terminal.closed':
    case 'terminal.settings':
      for (const listener of listeners) listener(event);
      return true;
    default:
      return false;
  }
}
