import type { RuntimeDescriptor, RuntimeUpdate } from '../../../shared/protocol.ts';
import { CopyButton } from './CopyButton.tsx';

const xyz = (v: string) => /\d+\.\d+\.\d+/.exec(v)?.[0] ?? v;

/** "0.167.0 → 0.172.0" with a button that copies the update command (R1: shown only, never installed). */
export function UpdateArrow({ update }: { update: RuntimeUpdate }) {
  return (
    <span className="runtime-update">
      {xyz(update.current)} → {update.latest}
      <CopyButton text={() => update.command} className="icon-btn runtime-update-copy" label="update.copy" />
    </span>
  );
}

/** The detected version of a runtime's CLI, or what it is and the newer release when there is one. */
export function RuntimeVersion({ r }: { r: RuntimeDescriptor }) {
  return r.update ? <UpdateArrow update={r.update} /> : <>{r.version ?? ''}</>;
}
