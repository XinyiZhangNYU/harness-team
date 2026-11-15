// Which rows of a chat are rendered. A long chat renders only its newest rows: scrolling back renders more of the
// loaded ones (then loads older pages), and going back to the newest message renders only the newest rows again.

/** Rows rendered at the newest message. */
export const WINDOW_ROWS = 150;
/** Rows added above each time the view nears the top. */
export const WINDOW_STEP = 100;

/** The seq of a row's first and last message (a row is one message or a folded run of activities). */
export interface SeqRange {
  first: number;
  last: number;
}

/** Index of the first rendered row: the row holding `fromSeq` (or the first row after it), or the newest `size` rows when it is null. */
export function windowStart(rows: SeqRange[], fromSeq: number | null, size = WINDOW_ROWS): number {
  if (fromSeq === null) return Math.max(0, rows.length - size);
  const i = rows.findIndex((r) => r.last >= fromSeq);
  return i === -1 ? Math.max(0, rows.length - size) : i;
}

/** The `fromSeq` that renders `step` more rows above the window starting at `start`. */
export function expandedFrom(rows: SeqRange[], start: number, step = WINDOW_STEP): number {
  return rows[Math.max(0, start - step)]?.first ?? 0;
}
