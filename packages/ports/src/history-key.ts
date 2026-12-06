/** What a market-history key is made from: the fields of a `MarketHistoryAction` that name its event. */
export type HistoryEventKeyInput = {
  listingId: string;
  eventType: number;
  /** When the event happened, as an ISO time to the millisecond. */
  occurredAt: string;
  /** How many units the listing was created with, when the venue said. */
  listingUnits?: number | undefined;
};

/**
 * The identity of one market-history event, per account.
 *
 * - `<listingId>:<eventType>` when the listing was created with one unit, or the venue did not say
 *   how many. Such a listing is sold once and bought once, so its listing and the type name one event.
 * - `<listingId>:<eventType>:<ms>` when it was created with more, `<ms>` the event's time in unix
 *   milliseconds. A listing of several units can be sold, or bought, a unit at a time under the same
 *   listing and type, and the venue names no purchase, so only the moment tells two of them apart.
 *
 * The history walk stores events under this key and the ledger posts each under
 * `market-history:<key>`. Two events of one listing and type in one millisecond have one key; the walk
 * keeps the first and counts the rest.
 */
export function historyEventKey(event: HistoryEventKeyInput): string {
  const { listingId, eventType, listingUnits } = event;
  if (!/^\S+$/.test(listingId) || listingId.includes(':')) throw new Error('A market-history key needs a listing id with no space or colon');
  if (!Number.isInteger(eventType) || eventType < 0) throw new Error('A market-history key needs an integer event type');
  if (listingUnits !== undefined && (!Number.isSafeInteger(listingUnits) || listingUnits < 1)) throw new Error('A market-history key needs a whole number of units of at least one');
  const pair = `${listingId}:${eventType}`;
  if (listingUnits === undefined || listingUnits === 1) return pair;
  const ms = Date.parse(event.occurredAt);
  if (!Number.isSafeInteger(ms) || ms < 0) throw new Error('A market-history key of a listing of several units needs the event\'s time');
  return `${pair}:${ms}`;
}
