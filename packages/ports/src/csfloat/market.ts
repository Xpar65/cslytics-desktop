import type { AccountId } from '../kernel.js';
import type { CsfloatCredentialRef, CsfloatReadResult } from './account.js';

/**
 * CSFloat's public market for one name, read with an account's own key: what the Items page shows
 * when CSFloat is the market chosen. Nothing here is the account's own state, and the engine keeps
 * none of it; the runtime passes each answer through to main, the way it passes an account's own
 * Steam book (`steam.orderBook`).
 *
 * Every amount is integer US cents: CSFloat names no currency on any of these routes, and its
 * prices are dollars (`CSFLOAT_CURRENCY`).
 */

/** One live listing on the public search, cheapest first. */
export type CsfloatMarketListing = {
  listingId: string;
  /** The buyer price. */
  priceCents: number;
  /** `buy_now` or `auction`; a word this app has not seen is kept as sent. */
  type: string;
  /** The item's float, exact as sent; null for an item that has none. */
  floatValue: number | null;
  paintSeed: number | null;
  createdAt: string | null;
};

/** One row of the buy orders CSFloat matches to a name, best price first. */
export type CsfloatMarketBid = {
  priceCents: number;
  quantity: number;
  /** True when the order carries any constraint (a float range, a seed, a sticker): it bids for some units of the name only. */
  constrained: boolean;
};

/** One UTC day of CSFloat sales. */
export type CsfloatSalesDay = {
  /** `YYYY-MM-DD`. */
  day: string;
  /** Sales that day. */
  count: number;
  /** The day's mean sale, in cents; a mean, not a median, as CSFloat computes it. */
  meanCents: number;
};

/**
 * What the runtime answers for one market read (`csfloat.market`): the venue's answer, `no-key` when
 * the account has no key in use (none saved, or disconnected), or `unsupported` when the host
 * composed no market port.
 */
export type CsfloatMarketAnswer<T> = CsfloatReadResult<T> | { kind: 'no-key' } | { kind: 'unsupported' };

export interface CsfloatMarketPort {
  /** `GET /listings?market_hash_name=…&sort_by=lowest_price`: the cheapest buy-now listings of one name. */
  listings(accountId: AccountId, credential: CsfloatCredentialRef, marketHashName: string): Promise<CsfloatReadResult<CsfloatMarketListing[]>>;
  /** `POST /buy-orders/similar-orders` for the name alone: the plain buy orders that would take any unit of it. */
  bids(accountId: AccountId, credential: CsfloatCredentialRef, marketHashName: string): Promise<CsfloatReadResult<CsfloatMarketBid[]>>;
  /**
   * `GET /history/{name}/graph`: daily sales, oldest first. A skin's wear is addressed by its paint
   * index as well as its name, which CSFloat requires; an item with no paint is addressed by name.
   */
  sales(accountId: AccountId, credential: CsfloatCredentialRef, marketHashName: string, paintIndex: number | null): Promise<CsfloatReadResult<CsfloatSalesDay[]>>;
}
