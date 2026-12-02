import { useEffect, useState } from 'react';
import type { TradeSummary } from '@cslytics/engine';
import { TRADE_SURFACES, waitingCount } from './trade-state.js';

/**
 * How many offers in a scope wait for the person to accept or decline them: the count beside Trades
 * in the navigation (TRD-14).
 *
 * Read from the trades summary, the same pass that counts the page's filters over the same entries
 * the list pages, so the number and the rows the page tints cannot disagree. Read once per scope and
 * again on every notice from a walk a trade is made of; the count drops when a walk shows an offer
 * answered, never when a button is pressed (rule 1). A failed read leaves the last answer standing,
 * as `useWaiting` does: a failed round trip is not evidence that nothing waits.
 */
export function useTradesWaiting(accountIds: readonly string[]): number {
  const [count, setCount] = useState(0);
  const scope = accountIds.join('\0');
  useEffect(() => {
    if (!scope) {
      setCount(0);
      return undefined;
    }
    const ids = scope.split('\0');
    const inScope = new Set(ids);
    let live = true;
    // Only the newest read may land: an older answer arriving late would put back a count already passed.
    let sequence = 0;
    const read = (): void => {
      const mine = ++sequence;
      void window.trading.invoke({ type: 'trades.summary', accountIds: ids })
        .then((answer) => { if (live && mine === sequence) setCount(waitingCount(answer as TradeSummary)); })
        .catch(() => undefined);
    };
    read();
    const unsubscribe = window.trading.subscribe((notice) => {
      if (inScope.has(notice.accountId) && notice.surfaces.some((surface) => TRADE_SURFACES.includes(surface))) read();
    });
    return () => {
      live = false;
      unsubscribe();
    };
  }, [scope]);
  return count;
}
