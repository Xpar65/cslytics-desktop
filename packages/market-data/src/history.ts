import type { FxRates } from './types.js';
import { convert, sumInBase, type Valuation, type ValuationSeries } from './valuation.js';

/**
 * The valuation over time: what a point holds, when one may be written, and how points become the
 * series the Portfolio page draws.
 *
 * Pure, like the valuation it records, and free of `node:` imports so the window's entry can take
 * its types and constants: the store keeps the points and main decides when to ask, and everything
 * between is here, held to vectors in `tests/unit/valuation-history.test.ts`. The rules (valuation
 * history plan D2 to D4, D8 to D10):
 *
 *  - **One point per account per UTC hour**, keyed by the hour's first instant. It holds native
 *    subtotals only, by series, category and currency: nothing converted is stored, and no total,
 *    so a line and its breakdown are the same numbers added two ways.
 *  - **A point is written only over a whole figure.** A missing point is a gap the graph runs
 *    straight across; a point over half the books is a fall that never happened, and it is kept.
 *  - **The read carries forward.** An account that missed an hour stands at its last point rather
 *    than leaving the sum, so one account's gap is not everyone's dip.
 *  - **A figure the record does not hold is unknown**, never a number: no wallet before wallets
 *    were recorded, no float value in a point that holds items without one. An unknown is a gap the
 *    line runs straight across; a zero or a borrowed figure would be a move that never happened.
 *  - **Each currency is converted once, at the rate of the point's own day**, and a currency with
 *    no rate is left out and named: the figure is then a floor, and says so.
 */

/** How long points stay hourly; past it a day keeps only its last point (plan D5). */
export const HOURLY_WINDOW_DAYS = 7;

/**
 * The oldest a book read from this machine may be and still price a point. A snapshot outage leaves
 * the books the last word, and last week's book must not be recorded as this hour's price.
 */
export const BOOK_MAX_AGE_MS = 24 * 60 * 60_000;

const HOUR_MS = 60 * 60_000;
const DAY_MS = 24 * HOUR_MS;

/** What a point records: the valuation's three series, and each venue's wallet beside them. */
export type PointSeries = ValuationSeries | 'wallet';

/**
 * One native subtotal of a point. A wallet's category is its venue (`steam`, `csfloat`) and its
 * units are 0; a category of `''` is a row recorded before categories were kept.
 */
export type PointPart = { series: PointSeries; category: string; currency: string; cents: number; units: number };

/**
 * The category of every part copied from the daily rows kept before points were (plan D6). Those
 * rows held the items on two bases and nothing else: no category, no float figure and no wallet, so
 * a point with such a part says nothing about its account's wallets.
 */
const COPIED_CATEGORY = '';

/** One account's valuation for one UTC hour, as the store keeps it. */
export type ValuationPoint = {
  accountId: string;
  /** The first instant of the UTC hour: 2026-11-27T10:00:00.000Z. */
  at: string;
  /** When the point was last written. */
  recordedAt: string;
  kindsPriced: number;
  kindsUnpriced: number;
  unitsUnpriced: number;
  parts: PointPart[];
};

/** Why an account gets no point this hour. Each is tried again later; none is recorded. */
export type PointRefusal = 'walk-unsettled' | 'unread-names' | 'stale-books' | 'nothing-observed' | 'too-many-kinds';

/** A venue's balance, spendable and pending together, in its own currency. */
export type WalletPart = { category: 'steam' | 'csfloat'; currency: string; cents: number };

/** The first instant of the UTC hour `iso` falls in. Parsed and formatted, so an offset is honoured. */
export function hourOf(iso: string): string {
  const ms = Date.parse(iso);
  if (Number.isNaN(ms)) throw new RangeError(`not a time: ${iso}`);
  return new Date(Math.floor(ms / HOUR_MS) * HOUR_MS).toISOString();
}

/** `YYYY-MM-DD`, the UTC day of an instant: the key an FX snapshot is asked by. */
function dayOfMs(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/**
 * Whether an account's valuation may be recorded now, and if not why (plan §5.1). Both writers ask
 * this and nothing else decides. `too-many-kinds` is the caller's own answer, when the engine gave
 * no positions to value at all; this function never returns it.
 *
 *  - An unsettled inventory or market walk may be missing holdings or a wallet.
 *  - A held name with no book yet, or only a failed read, leaves the figure over part of the
 *    inventory. A name that is unpriced for a reason that is an answer (display-only, a storage
 *    unit, unresolved, absent, an empty book, no rate) is counted in the point instead.
 *  - A priced position on a book read here more than a day ago is a stale price. A snapshot row's
 *    age is not checked: the caller already leaves out a snapshot too old to cover anything.
 *  - Nothing held and no wallet observed is no figure at all.
 */
export function pointRefusal(input: { valuation: Valuation; settled: boolean; walletObserved: boolean; now: Date }): Exclude<PointRefusal, 'too-many-kinds'> | null {
  const { valuation, now } = input;
  if (!input.settled) return 'walk-unsettled';
  const reasons = valuation.unpricedUnitsByReason;
  if ((reasons['no-book'] ?? 0) > 0 || (reasons['read-failed'] ?? 0) > 0) return 'unread-names';
  const oldest = now.getTime() - BOOK_MAX_AGE_MS;
  // A read whose time cannot be parsed cannot be shown to be fresh, so it refuses with the old ones.
  const stale = valuation.positions.some((position) => position.priced && position.source === 'book' && !(Date.parse(position.observedAt) >= oldest));
  if (stale) return 'stale-books';
  if (valuation.units.total === 0 && !input.walletObserved) return 'nothing-observed';
  return null;
}

/**
 * The point an account's valuation makes at `now` (plan §5.2). The float series is left out unless
 * the caller says it is the float value (plan D9): until every held skin has its curve answered, the
 * float value still holds skins at the mid price, and recording it would draw the curve fill's
 * progress as a market move. A zero part says nothing and is not kept. Two wallets of one venue and
 * currency are added, so the store's key holds.
 */
export function pointOf(input: { accountId: string; now: Date; valuation: Valuation; wallets: readonly WalletPart[]; float: boolean }): ValuationPoint {
  const { valuation } = input;
  const parts: PointPart[] = [];
  for (const part of valuation.parts) {
    if (part.cents === 0) continue;
    if (part.series === 'float' && !input.float) continue;
    parts.push({ series: part.series, category: part.category, currency: part.currency, cents: part.cents, units: part.units });
  }
  const wallets = new Map<string, PointPart>();
  for (const wallet of input.wallets) {
    const key = `${wallet.category}\u0000${wallet.currency}`;
    const part: PointPart = wallets.get(key) ?? { series: 'wallet', category: wallet.category, currency: wallet.currency, cents: 0, units: 0 };
    part.cents += wallet.cents;
    wallets.set(key, part);
  }
  const walletParts = [...wallets.values()].filter((part) => part.cents !== 0)
    .sort((a, b) => byCodeUnits(a.category, b.category) || byCodeUnits(a.currency, b.currency));
  const recordedAt = input.now.toISOString();
  return {
    accountId: input.accountId,
    at: hourOf(recordedAt),
    recordedAt,
    kindsPriced: valuation.kinds.priced,
    kindsUnpriced: valuation.kinds.unpriced,
    unitsUnpriced: valuation.units.unpriced,
    parts: [...parts, ...walletParts]
  };
}

export type HistoryRange = '7d' | '30d' | '90d' | '1y' | 'all';
export const HISTORY_RANGES: readonly HistoryRange[] = ['7d', '30d', '90d', '1y', 'all'];

/** How far each bounded range reaches back. Seven days is the hourly window, so its read is never thinned. */
const RANGE_DAYS: Record<Exclude<HistoryRange, 'all'>, number> = { '7d': HOURLY_WINDOW_DAYS, '30d': 30, '90d': 90, '1y': 365 };

/** The grain a range is read at: hours for seven days, days beyond. */
export function grainOf(range: HistoryRange): 'hour' | 'day' {
  return range === '7d' ? 'hour' : 'day';
}

/** The first instant a range reaches back to from `now`, as ISO; `null` for `all`. */
export function rangeStart(range: HistoryRange, now: Date): string | null {
  if (range === 'all') return null;
  return new Date(now.getTime() - RANGE_DAYS[range] * DAY_MS).toISOString();
}

/** A figure on each of the valuation's three bases, in the base currency's cents; `null` is unknown. */
export type BasisFigures = { mid: number | null; float: number | null; liquidation: number | null };

export type ValuationHistoryPoint = {
  at: string;
  /**
   * The items alone on each basis, in the base: what the three cards show. `null` is unknown: the
   * float value while an account in the bucket holds items with no float figure recorded, or a
   * figure whose every currency had no rate. Accounts holding nothing make `0`.
   */
  items: BasisFigures;
  /** Every wallet, in the base. `null` when an account in the bucket stands at a point from before wallets were recorded. */
  wallets: number | null;
  /** The wallets plus the items on each basis. `null` wherever either part is. */
  total: BasisFigures;
  /** Items by category on each basis, in the base; `float` is `null` when the bucket's float value is unknown. */
  categories: Array<{ category: string; mid: number; float: number | null; liquidation: number }>;
  /** Currencies with no rate on the point's day: every figure here is then a floor. */
  missingCurrencies: string[];
  /** Accounts with a point in this bucket, and accounts standing at an earlier one. */
  accounts: { recorded: number; carried: number };
};

export type ValuationHistory = {
  base: string;
  range: HistoryRange;
  grain: 'hour' | 'day';
  /** Whether any point of the answer has a float figure; the float line is drawn only then. */
  floatRecorded: boolean;
  /** Oldest first. */
  points: ValuationHistoryPoint[];
};

/** A point as the read walks it, with its instant. */
type Entry = { point: ValuationPoint; ms: number };

/** Native cents by currency. */
type Natives = Map<string, number>;

/**
 * Points → the series a range draws (plan D10, §6).
 *
 * `points` are every point in the range, of any accounts and in any order; `before` is at most one
 * point per account, its newest before the range, so the left edge carries forward too. A bucket
 * exists wherever an account has a point: each hour for `hour`; each UTC day for `day`, where an
 * account is its last point of the day and the bucket sits at the newest of those. At each bucket
 * every account with a point so far stands at its newest one, and they are added natively, then
 * converted once per currency at the rate of the bucket's own day.
 *
 * Only the whole point carries. A figure a standing point does not hold is unknown for the bucket,
 * never borrowed from another point or another basis: the float value is unknown while any account
 * holding items stands at a point without float parts, and the wallets while any account stands at
 * a point copied from the daily rows, which never recorded one. Every total that needs an unknown is
 * unknown too. The panel leaves an unknown out of its line, which then runs straight across it.
 */
export function valuationSeries(input: {
  points: readonly ValuationPoint[];
  before: readonly ValuationPoint[];
  fxAt: (day: string) => FxRates | null;
  base: string;
  range: HistoryRange;
}): ValuationHistory {
  const { base, range } = input;
  const grain = grainOf(range);

  // Each account's points, put oldest first below. A point whose time cannot be read has no place
  // on a time axis and is passed over.
  const byAccount = new Map<string, Array<{ entry: Entry; inRange: boolean }>>();
  const push = (point: ValuationPoint, inRange: boolean): void => {
    const ms = Date.parse(point.at);
    if (Number.isNaN(ms)) return;
    const list = byAccount.get(point.accountId) ?? [];
    list.push({ entry: { point, ms }, inRange });
    byAccount.set(point.accountId, list);
  };
  for (const point of input.before) push(point, false);
  for (const point of input.points) push(point, true);

  const width = grain === 'hour' ? HOUR_MS : DAY_MS;
  const current = new Map<string, Entry>();
  const buckets = new Map<number, Map<string, Entry>>();
  for (const [accountId, list] of byAccount) {
    list.sort((a, b) => a.entry.ms - b.entry.ms);
    for (const { entry, inRange } of list) {
      if (!inRange) {
        current.set(accountId, entry);
        continue;
      }
      const key = Math.floor(entry.ms / width) * width;
      const bucket = buckets.get(key) ?? new Map<string, Entry>();
      // Oldest first, so the last one set is the account's last point of the bucket.
      bucket.set(accountId, entry);
      buckets.set(key, bucket);
    }
  }

  const rates = new Map<string, FxRates | null>();
  const fxOn = (day: string): FxRates | null => {
    if (!rates.has(day)) rates.set(day, input.fxAt(day));
    return rates.get(day) ?? null;
  };

  const points: ValuationHistoryPoint[] = [];
  for (const key of [...buckets.keys()].sort((a, b) => a - b)) {
    const bucket = buckets.get(key) ?? new Map<string, Entry>();
    let ms = key;
    for (const [accountId, entry] of bucket) {
      current.set(accountId, entry);
      if (grain === 'day' && entry.ms > ms) ms = entry.ms;
    }
    points.push(bucketPoint(ms, current, bucket.size, fxOn(dayOfMs(ms)), base));
  }
  const floatRecorded = points.some((point) => point.items.float !== null);
  return { base, range, grain, floatRecorded, points };
}

/**
 * One bucket: every standing account added natively, then each currency converted once.
 *
 * An account whose point holds no items adds nothing to them, so accounts holding nothing make `0`;
 * a figure is `null` only when it is not recorded, or when it had money and none of it could be
 * converted. The float value needs a float figure from every account whose point holds items at the
 * mid price, since its point is then the only word on what they are worth at their floats; an
 * account holding nothing needs none. The wallets need every point to be one that recorded wallets.
 */
function bucketPoint(ms: number, current: ReadonlyMap<string, Entry>, recorded: number, fx: FxRates | null, base: string): ValuationHistoryPoint {
  const items: Record<ValuationSeries, Map<string, Natives>> = { mid: new Map(), float: new Map(), liquidation: new Map() };
  const wallets: Natives = new Map();
  let floatKnown = true;
  let walletsKnown = true;
  for (const { point } of current.values()) {
    let holds = false;
    let floats = false;
    for (const part of point.parts) {
      if (part.category === COPIED_CATEGORY) walletsKnown = false;
      if (part.series === 'wallet') {
        put(wallets, part.currency, part.cents);
        continue;
      }
      if (part.series === 'mid') holds = true;
      else if (part.series === 'float') floats = true;
      const natives = items[part.series].get(part.category) ?? new Map<string, number>();
      put(natives, part.currency, part.cents);
      items[part.series].set(part.category, natives);
    }
    if (holds && !floats) floatKnown = false;
  }

  const missing = new Set<string>();
  // Nothing at all is nothing in every currency; money none of which converts is no figure.
  const inBase = (natives: Natives): number | null => {
    if (natives.size === 0) return 0;
    const sum = sumInBase([...natives].map(([currency, cents]) => ({ currency, cents, converted: currency === base ? null : convert(cents, currency, base, fx) })), base);
    for (const currency of sum.missingCurrencies) missing.add(currency);
    return sum.cents;
  };
  // One subtotal per currency across every category, with the wallets' when they are added.
  const natives = (series: ValuationSeries, withWallets: boolean): Natives => {
    const out: Natives = withWallets ? new Map(wallets) : new Map();
    for (const byCurrency of items[series].values()) for (const [currency, cents] of byCurrency) put(out, currency, cents);
    return out;
  };
  // A category's figure skips a currency with no rate; the figures above have already named it.
  const categoryInBase = (byCurrency: Natives | undefined): number => {
    let cents = 0;
    for (const [currency, native] of byCurrency ?? []) cents += currency === base ? native : convert(native, currency, base, fx)?.cents ?? 0;
    return cents;
  };

  const itemFigures: BasisFigures = {
    mid: inBase(natives('mid', false)),
    float: floatKnown ? inBase(natives('float', false)) : null,
    liquidation: inBase(natives('liquidation', false))
  };
  const walletCents = walletsKnown ? inBase(wallets) : null;
  // The two parts are added natively and converted once, not as two rounded figures.
  const totalOf = (series: ValuationSeries): number | null => (itemFigures[series] === null || walletCents === null ? null : inBase(natives(series, true)));
  const names = [...new Set([...items.mid.keys(), ...(floatKnown ? items.float.keys() : []), ...items.liquidation.keys()])].sort(byCodeUnits);
  return {
    at: new Date(ms).toISOString(),
    items: itemFigures,
    wallets: walletCents,
    total: { mid: totalOf('mid'), float: totalOf('float'), liquidation: totalOf('liquidation') },
    categories: names.map((category) => ({
      category,
      mid: categoryInBase(items.mid.get(category)),
      float: floatKnown ? categoryInBase(items.float.get(category)) : null,
      liquidation: categoryInBase(items.liquidation.get(category))
    })),
    missingCurrencies: [...missing].sort(byCodeUnits),
    accounts: { recorded, carried: current.size - recorded }
  };
}

function put(natives: Natives, currency: string, cents: number): void {
  natives.set(currency, (natives.get(currency) ?? 0) + cents);
}

/** An order that is the same on every machine, whatever its locale. */
function byCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}
