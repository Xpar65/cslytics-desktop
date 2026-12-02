import type {
  AccountId, CredentialVault, CsfloatCredentialRef, CsfloatMarketBid, CsfloatMarketListing, CsfloatMarketPort, CsfloatReadResult, CsfloatSalesDay
} from '@cslytics/ports';
import { CsfloatTransport, requireKey } from './transport.js';
import { id, readResult, record, timestamp } from './outcome.js';

/**
 * CSFloat's public market for one name, read with the account's own key (the Items page's CSFloat
 * view). Three routes, each its own bucket at the venue, and each spent through the one transport,
 * so the headroom it keeps for the account's own use of the website holds here too.
 *
 * - `GET /listings` is 200 requests per key per hour; one page of the cheapest fifty is the ask side.
 * - `POST /buy-orders/similar-orders` is 200 per hour and answers at most 23 rows whatever the
 *   limit says. Asked for the name alone, it is the plain orders: the ones that take any unit.
 * - `GET /history/{name}/graph` is 500 per day; a skin's wear needs its paint index.
 *
 * Contracts: corpus `csfloat.listings.search`, `csfloat.buy-orders.similar-orders` and
 * `csfloat.history.graph`. Every amount is US cents.
 */

/** One page of the cheapest listings: the venue's own page size, and the depth the search walk was measured at. */
export const CSFLOAT_MARKET_LISTINGS = 50;
/** The most rows the similar-orders route answers, whatever `limit` asks. */
export const CSFLOAT_MARKET_BIDS = 23;

export class CsfloatMarketAdapter implements CsfloatMarketPort {
  constructor(
    private readonly vault: CredentialVault,
    private readonly transport: CsfloatTransport = new CsfloatTransport()
  ) {}

  async listings(accountId: AccountId, credential: CsfloatCredentialRef, marketHashName: string): Promise<CsfloatReadResult<CsfloatMarketListing[]>> {
    const query = new URLSearchParams({ market_hash_name: marketHashName, sort_by: 'lowest_price', type: 'buy_now', limit: String(CSFLOAT_MARKET_LISTINGS) });
    return readResult(await this.transport.send({ accountId, method: 'GET', path: `/listings?${query.toString()}`,
      key: await requireKey(this.vault, credential) }), readMarketListings);
  }

  async bids(accountId: AccountId, credential: CsfloatCredentialRef, marketHashName: string): Promise<CsfloatReadResult<CsfloatMarketBid[]>> {
    return readResult(await this.transport.send({ accountId, method: 'POST', path: `/buy-orders/similar-orders?limit=${CSFLOAT_MARKET_BIDS}`,
      key: await requireKey(this.vault, credential), body: { market_hash_name: marketHashName }, siteOrigin: true }), readMarketBids);
  }

  async sales(accountId: AccountId, credential: CsfloatCredentialRef, marketHashName: string, paintIndex: number | null): Promise<CsfloatReadResult<CsfloatSalesDay[]>> {
    const query = paintIndex === null ? '' : `?paint_index=${paintIndex}`;
    return readResult(await this.transport.send({ accountId, method: 'GET', path: `/history/${encodeURIComponent(marketHashName)}/graph${query}`,
      key: await requireKey(this.vault, credential) }), readSalesDays);
  }
}

/**
 * The search's `{data, cursor}` envelope, cheapest first as asked. A row without an id or a price is
 * left out rather than failing the page: the book is a picture of the market, and one malformed row
 * should not blank it. An envelope without `data` is not a page at all.
 */
export function readMarketListings(body: unknown): CsfloatMarketListing[] | null {
  const rows = record(body)?.['data'];
  if (!Array.isArray(rows)) return null;
  return rows.flatMap((value): CsfloatMarketListing[] => {
    const row = record(value);
    const listingId = id(row?.['id']);
    const price = cents(row?.['price']);
    if (!row || !listingId || price === null) return [];
    const item = record(row['item']);
    const float = item?.['float_value'];
    const seed = item?.['paint_seed'];
    return [{
      listingId,
      priceCents: price,
      type: typeof row['type'] === 'string' ? row['type'] : '',
      floatValue: typeof float === 'number' && Number.isFinite(float) && float >= 0 && float <= 1 ? float : null,
      paintSeed: typeof seed === 'number' && Number.isSafeInteger(seed) && seed >= 0 ? seed : null,
      createdAt: timestamp(row['created_at'])
    }];
  }).sort((a, b) => a.priceCents - b.priceCents);
}

/** `{data: [{qty, price, hybrid_properties}]}`, best price first; an order with any constraint is marked so. */
export function readMarketBids(body: unknown): CsfloatMarketBid[] | null {
  const rows = record(body)?.['data'];
  if (!Array.isArray(rows)) return null;
  return rows.flatMap((value): CsfloatMarketBid[] => {
    const row = record(value);
    const price = cents(row?.['price']);
    const quantity = cents(row?.['qty']);
    if (!row || price === null || quantity === null || quantity === 0) return [];
    const properties = record(row['hybrid_properties']);
    const constrained = properties !== null && Object.values(properties).some((entry) => entry !== null && !(Array.isArray(entry) && entry.length === 0));
    return [{ priceCents: price, quantity, constrained }];
  }).sort((a, b) => b.priceCents - a.priceCents);
}

/** A bare array of `{day, count, avg_price}`, newest first at the venue, answered oldest first. */
export function readSalesDays(body: unknown): CsfloatSalesDay[] | null {
  if (!Array.isArray(body)) return null;
  const days = body.flatMap((value): CsfloatSalesDay[] => {
    const row = record(value);
    const day = typeof row?.['day'] === 'string' && /^\d{4}-\d{2}-\d{2}/.test(row['day']) ? row['day'].slice(0, 10) : null;
    const count = cents(row?.['count']);
    const mean = row?.['avg_price'];
    if (!day || count === null || typeof mean !== 'number' || !Number.isFinite(mean) || mean < 0) return [];
    return [{ day, count, meanCents: Math.round(mean) }];
  });
  return days.sort((a, b) => a.day.localeCompare(b.day));
}

function cents(value: unknown): number | null {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : null;
}
