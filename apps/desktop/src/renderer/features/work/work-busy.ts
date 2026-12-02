/**
 * Whether an inventory handle is in flight.
 *
 * `work.open` is allowed to keep refused and recently confirmed members so the indicator can
 * still say what happened (N-QUEUE-02). Busy is a different question: a tile whose command
 * has already been refused is free, and a missing `localId` or `stackKey` must never become
 * the empty suffix that made every skin on one account match one refused row.
 */
import { HANDED_OVER_STATES } from '../../lib/labels.js';

// `REFUSED` is the outbox's word for a send the engine turned down (`outbox.ts`): the item never
// left, so it is as free as a rejected member's.
const TERMINAL: ReadonlySet<string> = new Set(['COMPLETE', 'DONE', 'REJECTED', 'FAILED', 'BLOCKED', 'STOPPED', 'REFUSED']);

/**
 * Member states in which the app has nothing to do but wait: for Steam to show a send, for a phone,
 * for the other account, for the marketplace to see a retrieve. The indicator shows the hourglass
 * for these, and the arrow only for a member it is moving. A CSFloat sale handed to its buyer is
 * not waiting but finished (`HANDED_OVER_STATES`), and is never the indicator's subject.
 */
export const WAITING_STATES: ReadonlySet<string> = new Set([
  'AWAITING_OBSERVATION', 'RETRYING', 'AWAITING_CONFIRMATION', 'AWAITING_VENUE', 'ACTIVE', 'ESCROW', 'AWAITING_DELIVERY'
]);

export type BusyWorkRow = {
  accountId: string;
  memberState: string;
  localId?: string | null;
  stackKey?: string | null;
};

/**
 * Member states with a hop not yet sent, which is all Stop can halt: queued, held on a reason, not
 * yet prepared, or retrieving ahead of a hop still queued. A member whose hops are all out (a
 * transfer waiting on the phone, a store waiting for its walk) has nothing for Stop to take back.
 */
export const UNSENT_STATES: ReadonlySet<string> = new Set(['PREPARED', 'QUEUED', 'BLOCKED', 'RETRIEVING']);

/**
 * Why a member waits (`retryCause`) when it is a Steam price change held for its listing's
 * cooldown: Steam takes one price change per listing every five minutes, and a change asked for
 * inside that time is held unsent until it ends.
 */
export const COOLDOWN_CAUSE = 'cooldown';

/**
 * Whether a member is a Steam price change held unsent for its listing's cooldown.
 *
 * The one test for it, read by everything that words the wait, counts it down or offers to remove
 * it. It is the cause that says so, on work still open, whatever state the member is reported in:
 * the work read reports a held change as waiting on its venue, and the state alone means something
 * else on other work (a CSFloat listing waiting for CSFloat's copy of the inventory).
 */
export function isHeldForCooldown(row: { memberState: string; retryCause?: string | null | undefined }): boolean {
  return row.retryCause === COOLDOWN_CAUSE && isOpenWork(row);
}

/**
 * Whether a member still has a hop Stop can halt.
 *
 * Its state says so for most work. A Steam price change held for the listing's cooldown is the
 * exception: it is reported in a waiting state, because it waits on Steam's clock, but nothing has
 * been sent, and a person who changes their mind inside those minutes can still take it back.
 */
export function isUnsent(row: { memberState: string; retryCause?: string | null | undefined }): boolean {
  return UNSENT_STATES.has(row.memberState) || isHeldForCooldown(row);
}

/**
 * Whether a member is a lower Steam price that was sent and waits for its confirmation. Stop
 * withdraws it: the engine sends Steam a discard, and the listing stays at the price it has.
 */
export function isWaitingPriceChange(row: { memberState: string; actionKind?: string | null | undefined }): boolean {
  return row.memberState === 'AWAITING_CONFIRMATION' && row.actionKind === 'UPDATE_SELL_LISTING_PRICE';
}

/**
 * Whether the engine is still carrying a row: anything not settled. An item in it is busy, and the
 * window keeps polling while one is open.
 */
export function isOpenWork(row: Pick<BusyWorkRow, 'memberState'>): boolean {
  return !TERMINAL.has(row.memberState);
}

/**
 * Whether a row is in progress as the panel and the indicator count it: open, and not handed over
 * to the other side. A CSFloat sale whose offer is with the buyer, or accepted and inside Steam's
 * reversal period, has nothing left for this app to do; counted as open work it read as in
 * progress for the week CSFloat takes to verify it.
 */
export function isInProgress(row: Pick<BusyWorkRow, 'memberState'>): boolean {
  return isOpenWork(row) && !HANDED_OVER_STATES.has(row.memberState);
}

export function busyKeysFromWork(work: readonly BusyWorkRow[]): Set<string> {
  const keys = new Set<string>();
  for (const row of work) {
    if (!isOpenWork(row)) continue;
    if (row.localId) keys.add(`${row.accountId}:${row.localId}`);
    if (row.stackKey) keys.add(`${row.accountId}:${row.stackKey}`);
  }
  return keys;
}

export function itemIsBusy(
  busyKeys: ReadonlySet<string>,
  item: { accountId: string; localId?: string | null; stackKey?: string | null }
): boolean {
  if (item.localId && busyKeys.has(`${item.accountId}:${item.localId}`)) return true;
  if (item.stackKey && busyKeys.has(`${item.accountId}:${item.stackKey}`)) return true;
  return false;
}
