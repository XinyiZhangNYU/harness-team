import { loadComposerDraft, proposalDraftScope, type ComposerDraft } from './composer-logic.ts';
import { newClientMessageId } from './api.ts';

export type StartOutcome = 'unknown' | 'rejected' | 'accepted';
export interface ProposalStart {
  proposalId: string;
  requestId: string;
  state: 'sending' | 'unknown' | 'rejected';
  draft: ComposerDraft;
}

/** Restore the exact submitted edit, applying only later choices for roles that the edited template still has. */
export function proposalDraftForEdit(start: ProposalStart, changes: Record<string, string> = {}): ComposerDraft {
  const { draft } = start;
  const { workflow } = draft;
  if (start.state !== 'rejected' || !workflow) return draft;
  const changed = workflow.def.roles.filter(({ key }) => Object.hasOwn(changes, key) && changes[key] !== workflow.bindings[key]);
  if (!changed.length) return draft;
  const bindings = { ...workflow.bindings };
  for (const { key } of changed) bindings[key] = changes[key]!;
  return { ...draft, workflow: { ...workflow, bindings, clientMessageId: newClientMessageId() } };
}

// This window owns the submitted versions even when no editor for the room is mounted.
const rooms = new Map<string, ProposalStart[]>();
const listeners = new Set<() => void>();
const key = (roomId: string) => `ht.proposal-starts.${roomId}`;
export function subscribeStarts(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}
function save(roomId: string, entries: ProposalStart[]) {
  rooms.set(roomId, entries);
  try {
    if (entries.length) sessionStorage.setItem(key(roomId), JSON.stringify(entries));
    else sessionStorage.removeItem(key(roomId));
  } catch { /* Keep this window's live recovery copy if its storage is unavailable. */ }
  for (const listener of listeners) listener();
}
export function proposalStarts(roomId: string): readonly ProposalStart[] {
  const loaded = rooms.get(roomId);
  if (loaded) return loaded;
  let entries: ProposalStart[] = [];
  try {
    const stored = JSON.parse(sessionStorage.getItem(key(roomId)) ?? '[]');
    // On reload none of the old POST handlers are running. Their receipts must be checked.
    if (Array.isArray(stored)) entries = stored.filter((e) =>
      typeof e?.requestId === 'string' && typeof e.proposalId === 'string' &&
      typeof e.draft?.text === 'string' && e.draft.workflow?.proposalMessageId === e.proposalId &&
      ['sending', 'unknown', 'rejected'].includes(e.state)
    ).map((entry) => entry.state === 'sending' ? { ...entry, state: 'unknown' } : entry);
    const draft = loadComposerDraft(proposalDraftScope(roomId));
    const proposalId = draft.workflow?.proposalMessageId;
    if (proposalId && !entries.some((entry) => entry.proposalId === proposalId)) {
      const legacyKey = `ht.proposal-receipt.${proposalId}`;
      const requestId = sessionStorage.getItem(legacyKey);
      if (requestId) {
        entries.push({ proposalId, requestId, draft, state: 'unknown' });
        sessionStorage.setItem(key(roomId), JSON.stringify(entries));
        sessionStorage.removeItem(legacyKey);
      }
    }
  } catch { /* A new session can start with an empty list. */ }
  rooms.set(roomId, entries);
  return entries;
}

export function beginProposalStart(roomId: string, proposalId: string, requestId: string, draft: ComposerDraft) {
  const entries = proposalStarts(roomId);
  if (entries.some((e) => e.proposalId === proposalId && e.state !== 'rejected')) return false;
  save(roomId, [...entries.filter((e) => e.proposalId !== proposalId), { proposalId, requestId, draft, state: 'sending' }]);
  return true;
}

export function settleProposalStart(roomId: string, proposalId: string, requestId: string, outcome: StartOutcome | 'discarded') {
  const entries = proposalStarts(roomId);
  const entry = entries.find((e) => e.proposalId === proposalId && e.requestId === requestId);
  if (!entry || entry.state === outcome) return;
  save(roomId, outcome === 'accepted' || outcome === 'discarded' ? entries.filter((e) => e !== entry) :
    entries.map((e) => e === entry ? { ...e, state: outcome } : e));
}
