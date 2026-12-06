/**
 * What the record holds of an account's market history: one segment, contiguous from the newest
 * event down to `boundaryEventId`, kept in `surface_state` as the `steam-market-history` cursor.
 *
 * `coveredCount` is also the boundary's offset plus one while the log only grows at the top, which
 * is how a backfill page is addressed; the page is then searched for the boundary rather than
 * trusted. `remaining` is how many events lie below the boundary when that is known, and `null` when
 * it is not: the history read names no total, so only a cursor carried over from a read that did
 * knows it, and the walk takes each event it reads below the boundary off it. `reachedEnd` says the
 * boundary is the log's oldest event, and `stopped` why the backfill gave up short of the end.
 */
export type HistoryCoverage = {
  coveredCount: number;
  boundaryEventId: string;
  boundaryAt: string;
  remaining: number | null;
  reachedEnd: boolean;
  stopped?: string;
};

/**
 * The coverage a `steam-market-history` cursor holds, or undefined when it holds none. A cursor
 * written before the history read lost its total names how much lay below the boundary and not
 * whether the end was reached: nothing below it is the end.
 */
export function historyCoverageOf(cursorJson: string | null | undefined): HistoryCoverage | undefined {
  if (!cursorJson) return undefined;
  const cursor = JSON.parse(cursorJson) as { coveredCount?: unknown; boundaryEventId?: unknown; boundaryAt?: unknown; remaining?: unknown; reachedEnd?: unknown; stopped?: unknown };
  if (typeof cursor.boundaryEventId !== 'string' || typeof cursor.boundaryAt !== 'string' || !Number.isSafeInteger(cursor.coveredCount)) return undefined;
  const counted = typeof cursor.remaining === 'number' && Number.isSafeInteger(cursor.remaining) && cursor.remaining >= 0 ? cursor.remaining : null;
  const reachedEnd = typeof cursor.reachedEnd === 'boolean' ? cursor.reachedEnd : counted === 0;
  return {
    coveredCount: cursor.coveredCount as number,
    boundaryEventId: cursor.boundaryEventId,
    boundaryAt: cursor.boundaryAt,
    remaining: reachedEnd ? 0 : counted,
    reachedEnd,
    ...(typeof cursor.stopped === 'string' ? { stopped: cursor.stopped } : {})
  };
}
