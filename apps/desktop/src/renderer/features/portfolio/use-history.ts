import { useCallback, useEffect, useRef, useState } from 'react';
import type { HistoryRange, ValuationHistory } from '../../../shared/market.js';
import { engine } from '../../lib/engine.js';

/**
 * What the accounts in view were worth over a range, as main's record draws it (valuation history
 * plan §6). Read when the scope or the range changes, and again a moment after each valuation the
 * page reads lands: that read is what writes the current hour's point, so the line's right end
 * follows the figures above it. A burst of valuations is one read, and reads never overlap.
 *
 * An answer that is not a valuation history (an engine host that answers the older daily rows, or
 * anything else) is no history, not an error: the panel draws nothing rather than a line it cannot
 * read (plan D14). A failure is no history too. The page's other panels already say when prices
 * cannot be had, and a second box saying it again would only repeat them.
 */
export type HistoryState = {
  /** The answer for the accounts in view, or `null` while there is none to draw. */
  history: ValuationHistory | null;
  loading: boolean;
  /** Why the last read failed, for a reader of the state; the panel shows nothing for it. */
  error: string | null;
};

/** Long enough that a burst of valuations while the books fill is one read. */
const SETTLE_MS = 1_000;

type Request = { scope: string; range: HistoryRange };

function isObject(value: unknown): boolean {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * The shape the panel draws from, checked as far as it reads it; anything else is no history. Each
 * point has its items and its totals apart: an answer of an earlier shape, totals alone, is not one.
 */
function isHistory(reply: unknown): reply is ValuationHistory {
  if (typeof reply !== 'object' || reply === null || Array.isArray(reply)) return false;
  const { base, range, grain, floatRecorded, points } = reply as Record<string, unknown>;
  if (typeof base !== 'string' || typeof range !== 'string' || typeof grain !== 'string' || typeof floatRecorded !== 'boolean') return false;
  return Array.isArray(points) && points.every((point: unknown) => {
    if (typeof point !== 'object' || point === null) return false;
    const { at, items, total, categories, missingCurrencies } = point as Record<string, unknown>;
    return typeof at === 'string' && isObject(items) && isObject(total) && Array.isArray(categories) && Array.isArray(missingCurrencies);
  });
}

function reason(failure: unknown): string {
  // Electron's wrapper names the IPC channel, which says nothing to a reader; the cause follows it.
  return (failure instanceof Error ? failure.message : String(failure))
    .replace(/^Error invoking remote method ['"][^'"]+['"]:\s*(?:Error:\s*)?/i, '').trim();
}

/**
 * `valuationStamp` is anything that changes when a new valuation answer lands (the answer object
 * itself is enough); `null` before the first.
 */
export function useHistory(accountIds: readonly string[], range: HistoryRange, valuationStamp: unknown): HistoryState {
  const scope = accountIds.join('\0');
  const [answer, setAnswer] = useState<{ scope: string; history: ValuationHistory | null } | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // What is wanted now. A read takes it when it starts and keeps its answer only if it is still
  // what is wanted when it lands, so a range pressed twice quickly never draws the first one last.
  const wanted = useRef<Request>({ scope, range });
  const inFlight = useRef(false);
  const again = useRef(false);
  const alive = useRef(true);

  const read = useCallback(async (): Promise<void> => {
    if (!alive.current) return;
    const asked = wanted.current;
    const ids = asked.scope === '' ? [] : asked.scope.split('\0');
    if (ids.length === 0) { setAnswer(null); setError(null); setLoading(false); return; }
    if (inFlight.current) { again.current = true; return; }
    inFlight.current = true;
    setLoading(true);
    try {
      const reply: unknown = await engine.readHistory(ids, asked.range);
      if (wanted.current === asked) {
        setAnswer({ scope: asked.scope, history: isHistory(reply) ? reply : null });
        setError(null);
      } else again.current = true;
    } catch (failure) {
      if (wanted.current === asked) {
        setAnswer({ scope: asked.scope, history: null });
        setError(reason(failure));
      } else again.current = true;
    } finally {
      inFlight.current = false;
      if (again.current && alive.current) { again.current = false; void read(); } else setLoading(false);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    return () => { alive.current = false; };
  }, []);

  useEffect(() => {
    wanted.current = { scope, range };
    void read();
  }, [scope, range, read]);

  useEffect(() => {
    if (valuationStamp === null || valuationStamp === undefined) return undefined;
    const timer = setTimeout(() => { void read(); }, SETTLE_MS);
    return () => clearTimeout(timer);
  }, [valuationStamp, read]);

  // Another scope's line is never drawn as this one's; another range's is, until this one lands.
  return { history: answer !== null && answer.scope === scope ? answer.history : null, loading, error };
}
