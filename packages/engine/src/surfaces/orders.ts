import { historyEventKey, type MarketHistoryAction } from '@cslytics/ports';
import type { EngineContext } from '../kernel/context.js';
import { ACCOUNT_HISTORY, ACCOUNT_INVENTORY, ACCOUNT_MARKET, freshness, locationEvidence, postAttempt, surfaceEvidence, type Evidence } from '../kernel/evidence.js';
import type { ItemRow } from '../db/database.js';
import type { OrderConfidence, OrderState, OrderVenue } from '../db/alphabets.js';
import { OrderStore, type VenueOrderRow } from '../db/orders.js';
import { historyCoverageOf, type HistoryCoverage } from '../db/market-history.js';
import { errorMessage } from '../kernel/support.js';
import { LedgerStore } from '../db/ledger.js';
import type { ProofDemand } from '../policy/proof.js';
import { PRICE_CHANGE, type PriceChangeRule } from '../kernel/price-cadence.js';

export type { OrderState } from '../db/alphabets.js';
export type { VenueOrderRow } from '../db/orders.js';
export type { HistoryCoverage } from '../db/market-history.js';

export type VenueProfile = {
  venue: OrderVenue; supportsPriceEdit: boolean; ordersExpire: boolean;
  pendingKind: 'phone-confirm' | 'trade-offer' | 'escrow' | 'none';
  identityModel: 'asset-reissue' | 'stable-asset';
  whyOracle: 'per-order-history' | 'aggregate-only' | 'none'; settlementDelayDays: number;
  /** How often one listing's price may change on this venue (`kernel/price-cadence.ts`). */
  priceChange: PriceChangeRule;
};
/**
 * `identityModel` is measured, not assumed: a Steam list → cancel round-trip keeps the asset id
 * (nine of nine on the trading record, 2026-09-08 → 09-22; `M-04` 2026-09-15;
 * `steam/market-listings.md`), and the item never leaves the inventory while it is listed
 * (`db/commitment.ts`). A *trade* reissues it, and that is the trades surface's concern, not this one's.
 * The bucket-to-state map of `mylistings` is `STEAM_BUCKET_STATE` in `db/orders.ts`, the walk's own.
 */
export const STEAM_PROFILE: VenueProfile = {
  venue: 'steam', supportsPriceEdit: true, ordersExpire: false, pendingKind: 'phone-confirm',
  identityModel: 'stable-asset', whyOracle: 'per-order-history', settlementDelayDays: 0,
  priceChange: PRICE_CHANGE.steam
};
export type OrderClassification = {
  orderId: string; state: OrderState; evidence: number; confidence: OrderConfidence; reason: string;
  /**
   * Present only when per-order history actually named a sale. The history read names no purchase
   * id, so a sale it proves carries none; `purchaseId` is kept for a venue that does. Amounts stay optional.
   */
  sale?: { listingId: string; purchaseId?: string; occurredAt: string };
};

/**
 * The first page of the history, and the size of every page after it. `QueryMyHistory` answers
 * pages of fifty at a multiple of fifty, `[0, 50]`, `[50, 50]`, …, and refuses every count of
 * twenty-five (corpus `steamcommunity.market.query-my-history`, since 2026-12-07; until then it
 * answered `[0, 50]` and then `[start + count, 25]`).
 */
export const HISTORY_TOP_PAGE = 50;
export const HISTORY_PAGE = 50;

/**
 * The pages one history walk may read: the top of the log, then as many older pages as are left.
 *
 * The log is offset-paged from the newest event, and a walk that read the whole log from offset
 * zero on every pass never finished on a log of 25,566 events: twenty-one walks between 2026-10-14
 * and 2026-10-19 each ended in a 429 at the same depth, and the account's sales never reached the
 * record. A walk reads what is new and extends its coverage by a few pages, and each page past the
 * first takes the endpoint's own token (`admitPage`), so eight pages cost what eight requests cost
 * rather than one. Eight pages are 400 events at fifty a page (225 while the pages after the first
 * were twenty-five, until 2026-12-07).
 */
export const HISTORY_PAGES_PER_WALK = 8;

/**
 * The pages the top of one history walk may read before it gives up joining the coverage: twenty,
 * which is 1,000 events at fifty a page (525 while the pages after the first were twenty-five).
 *
 * The top must join what the record holds. One that outruns its pages restarts the coverage at what
 * it read, and the whole log below is read again, `HISTORY_PAGES_PER_WALK` pages a walk; until it
 * is, a sale in the part not yet read is missing from the record, and an order whose listing left
 * the book can end with no sale to explain it. An account that goes days without a read meets more
 * than a backfill's eight pages at the top: one live account gained some 200 to 290 events in the
 * three days the old route was gone, and about forty a day after. So the top has a budget of its
 * own, larger than the backfill's, and the backfill keeps `HISTORY_PAGES_PER_WALK` for the whole
 * walk: a walk whose top read eight pages or more reads no older page. Each page past the first
 * still takes the endpoint's token (`admitPage`), four at once and then one every five seconds for
 * the process, so twenty pages take some eighty seconds, slower than the 22 reads in 72 seconds
 * (16 in 30) one account made of the route on 2026-12-05 with no 429 (corpus
 * `steamcommunity.market.query-my-history`). The top never hands its lane back, so a person waits
 * behind it while it reads.
 */
export const HISTORY_TOP_PAGES_PER_WALK = 20;

/** Where a page of the history begins and how many events it asks for. */
export type HistoryPageAddress = { start: number; count: number };

/**
 * The page of the history that holds `offset`: the first fifty are the top page, and from fifty on
 * the pages are the `HISTORY_PAGE`-aligned ones the venue answers, counted from fifty. Never a page
 * that overlaps the top.
 */
export function historyPageAt(offset: number): HistoryPageAddress {
  if (!Number.isSafeInteger(offset) || offset < 0) throw new Error('A history offset is a whole number');
  if (offset < HISTORY_TOP_PAGE) return { start: 0, count: HISTORY_TOP_PAGE };
  return { start: offset - ((offset - HISTORY_TOP_PAGE) % HISTORY_PAGE), count: HISTORY_PAGE };
}

/** One event of a page under the key it is held by (`historyEventKey`). */
export type KeyedHistoryEvent = { key: string; event: MarketHistoryAction };

/**
 * The events of one page under their keys, a repeat of a key within the page left out: `slots` is
 * where on the page each kept event stood and `repeats` where each one left out did, so a walk can
 * still count the venue's offsets.
 */
export type KeyedHistoryPage = { events: KeyedHistoryEvent[]; slots: number[]; repeats: number[] };

/** A page as one walk read it: its address, the venue's word on whether the log goes on, and its events under their keys. */
type HistoryPageRead = HistoryPageAddress & KeyedHistoryPage & { more: boolean; ended: boolean };

/**
 * What Steam said an event was worth, if anything.
 *
 * `QueryMyHistory` carries the money on the event's `purchase` (corpus
 * `steamcommunity.market.query-my-history`): a sale's `received_amount` in `received_currencyid`,
 * and a purchase's `paid_amount` and `paid_fee` in `currencyid`, each a string of integer minor
 * units, the currency the wallet's code plus 2000. A sale names no fee, so its fee is `null`. A
 * field that is absent or not an integer yields `null`, and `null` reaches the ledger as `UNKNOWN`
 * rather than as zero (DATA-04, BUY-06).
 */
export type HistoryMoney = { amountCents: number | null; feeCents: number | null; currency: number | null };

export function historyMoney(raw: unknown, side: 'sale' | 'purchase'): HistoryMoney {
  const purchase = ((raw ?? {}) as { purchase?: Record<string, unknown> | null }).purchase ?? {};
  const code = minorUnits(side === 'sale' ? purchase['received_currencyid'] : purchase['currencyid']);
  return {
    amountCents: minorUnits(side === 'sale' ? purchase['received_amount'] : purchase['paid_amount']),
    feeCents: side === 'sale' ? null : minorUnits(purchase['paid_fee']),
    // Steam's wallet currency appears as a bare code (21) on the wallet and as 2000 + code (2021)
    // on the history. One number reaches the ledger, so the offset is removed here.
    currency: code === null ? null : code >= 2000 ? code - 2000 : code
  };
}

/** A whole number of minor units, given as a number or a string of digits; anything else is `null`. */
function minorUnits(value: unknown): number | null {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  return /^\d+$/.test(text) && Number.isSafeInteger(Number(text)) ? Number(text) : null;
}

/**
 * The venue describes facts; the walk writes them (`OrderStore.observeSteamListings`). This
 * service assigns meaning to an order that is no longer shown, then separately applies policy.
 */
export class OrderService {
  constructor(protected readonly context: EngineContext, readonly profile: VenueProfile = STEAM_PROFILE) {}

  /** The committed coverage of the account's history, or undefined before its first walk that committed one. */
  coverage(accountId: string): HistoryCoverage | undefined {
    return historyCoverageOf(this.context.database.checkpoint(accountId, ACCOUNT_HISTORY.surface)?.cursor_json);
  }

  /** Whether older pages of the history remain to be read, which hurries the surface's cadence (`policy/cadence.ts`). */
  backfillPending(accountId: string): boolean {
    const coverage = this.coverage(accountId);
    return coverage !== undefined && !coverage.reachedEnd && !coverage.stopped;
  }

  /** The pages one walk may read, the top's included: what bounds its backfill. Isolated so a saboteur can read without end. */
  protected pagesPerWalk(): number {
    return HISTORY_PAGES_PER_WALK;
  }

  /** The pages the top of one walk may read before it gives up joining the coverage. Isolated so a saboteur can give the top the backfill's budget. */
  protected topPagesPerWalk(): number {
    return HISTORY_TOP_PAGES_PER_WALK;
  }

  /**
   * Takes the endpoint's token for one more page of a walk already admitted. The broker charges a
   * walk one token; a walk of several pages is several requests to the venue, and is paced as such.
   * A walk that may stop short waits for it only while nobody wants the lane, and answers `false`
   * when it handed the lane back instead. Isolated so a saboteur can page for free.
   */
  protected async admitPage(accountId: string, handBack?: () => boolean): Promise<boolean> {
    if (handBack) return this.context.governors.admitReadUnless(accountId, 'steam-web', ACCOUNT_HISTORY.surface, handBack);
    await this.context.governors.admitRead(accountId, 'steam-web', ACCOUNT_HISTORY.surface);
    return true;
  }

  /**
   * The key the record already holds an event under, or undefined when it holds none. An event is
   * held under its own key, or under the other form of it: a row of the same listing and type at
   * the same millisecond keyed by the pair alone or by the pair and the moment, which is how a
   * record re-keyed by migration 37 holds an event of a listing of several units, and how this read
   * holds one a later read names with another unit count. Isolated so a saboteur can look by the
   * key alone.
   */
  protected heldKey(accountId: string, item: KeyedHistoryEvent): string | undefined {
    const raw = this.context.database.raw();
    const byKey = raw.prepare('SELECT event_id FROM market_history WHERE account_id=? AND event_id=?').get(accountId, item.key) as { event_id: string } | undefined;
    if (byKey) return byKey.event_id;
    const byMoment = raw.prepare('SELECT event_id FROM market_history WHERE account_id=? AND listing_id=? AND +event_type=? AND occurred_at=? LIMIT 1')
      .get(accountId, item.event.listingId, item.event.eventType, item.event.occurredAt) as { event_id: string } | undefined;
    return byMoment?.event_id;
  }

  /**
   * Whether a top read proves the head of the log: it joined the coverage, reached the end of the
   * log, or, on a first walk, passed the account's earliest order. A top that outran its pages
   * proves nothing about the events between what it read and the old boundary. Isolated so a
   * saboteur can call such a walk complete.
   */
  protected topIsWhole(top: { joined: boolean; ended: boolean; passedNeed: boolean }): boolean {
    return top.joined || top.ended || top.passedNeed;
  }

  /**
   * Whether a page ends the log: it says no `more`, or it is empty. The page that ends a log is the
   * short one with no `more`, and an aligned page past the end is an ordinary empty answer with no
   * `more`, never a refusal; a log whose last page is full may say `more` on it, and then the empty
   * page after it is the end (corpus `steamcommunity.market.query-my-history`). Isolated so a
   * saboteur can miss the end.
   */
  protected endsTheLog(page: { more: boolean; events: readonly unknown[] }): boolean {
    return !page.more || page.events.length === 0;
  }

  /**
   * How many pages a backfill looks at for its boundary: the page that holds the boundary's offset,
   * and the one after it, for a log that grew at the top since the offset was counted. A boundary on
   * neither stops the backfill rather than searching down a log whose offsets lie. Isolated so a
   * saboteur can give up sooner or search on.
   */
  protected anchorPages(): number {
    return 2;
  }

  /**
   * The events of one page under their keys. Two events of one page under one key are two units of
   * a listing in the same millisecond, or the venue repeating itself; either way the record can
   * hold one of them, so the first is kept and the rest are counted, and the walk goes on. Isolated
   * so a saboteur can key the wrong way.
   */
  protected keyPage(events: readonly MarketHistoryAction[]): KeyedHistoryPage {
    const page: KeyedHistoryPage = { events: [], slots: [], repeats: [] };
    const keys = new Set<string>();
    events.forEach((event, slot) => {
      const key = historyEventKey(event);
      if (keys.has(key)) { page.repeats.push(slot); return; }
      keys.add(key);
      page.events.push({ key, event });
      page.slots.push(slot);
    });
    return page;
  }

  /**
   * One walk of the account's history (`QueryMyHistory`): the newest pages down to what the record
   * already holds, then, while the walk's pages last, older pages below its boundary.
   *
   * The venue answers `[0, 50]` and then `[start + count, 50]`, newest first; `more` is the port's
   * word on whether the log goes on (the adapter reads it from the log's length since 2026-12-07,
   * from the venue's `bMore` before). An offset says nothing stable about an event, so a
   * page is judged by the events on it, each under its key (`historyEventKey`). The top is read
   * until a page holds an event the record already has, which joins what was read to the coverage;
   * it also stops on an empty page, on `more` false, on a first walk once a page's oldest event is
   * older than the account's earliest order, as far back as any order's grading can ask, and at the
   * top's own pages (`HISTORY_TOP_PAGES_PER_WALK`), more than a backfill's, so an account back after
   * days without a read still joins. A top that outran its pages restarts the coverage at what was read, contiguous
   * from the newest event, and what lay under the old boundary is backfilled again
   * (`history-coverage-rebased`).
   *
   * A backfill begins at the page that holds the boundary's offset (`historyPageAt`), and the
   * boundary must be on it; the log grows at the top between two reads, which pushes the boundary
   * down, so a page without it is followed by the next page once, and a boundary on neither stops
   * the backfill with `history-anchor-mismatch`, since offsets that lie are not a thing to reason
   * past. Each page after one that ended on the boundary goes on from it; an event read twice
   * because the log grew between two pages is read once. The end of the log is `more` false or an
   * empty page, and nothing below the boundary is then owed.
   *
   * The walk is complete when every page was well formed and the top joined the coverage, reached
   * the end of the log, or, on a first walk, passed the earliest order. A top that outran its pages
   * is incomplete: an event between what it read and the old boundary is unread, and absence proves
   * nothing (rule 5). Its rows and its rebased coverage are still kept, since every event it read is
   * a fact. A page that fails commits nothing. A row is written only when it joins the coverage, so
   * a row's presence is also its membership of the covered segment, which is what lets the next
   * walk's top page recognise it.
   */
  async syncHistory(accountId: string, options: { yield?: () => boolean } = {}): Promise<number> {
    const { database } = this.context;
    const startedAt = this.context.now();
    const previous = this.coverage(accountId);
    const needBefore = previous ? undefined : new OrderStore(database).earliestOpenedAt(accountId, this.profile.venue) ?? startedAt;
    const seen = new Set<string>();
    const fresh: KeyedHistoryEvent[] = [];
    const read: HistoryPageRead[] = [];
    let pages = 0;
    let repeated = 0;
    let failure: string | undefined;
    let incomplete: string | undefined;
    let coverage: HistoryCoverage | undefined;
    let rebased = false;
    // A page past the first waits for its token; `null` when the walk's pages, counted from its
    // first, have reached `budget`, or when it handed its lane back instead.
    const page = async (at: HistoryPageAddress, budget: number, handBack?: () => boolean): Promise<HistoryPageRead | null> => {
      const kept = read.find((candidate) => candidate.start === at.start && candidate.count === at.count);
      if (kept) return kept;
      if (pages >= budget) return null;
      if (pages > 0 && !(await this.admitPage(accountId, handBack))) return null;
      const answer = await this.context.ports.market.getMyHistoryActionsPage(accountId, at.start, at.count);
      pages += 1;
      if (answer.start !== at.start || answer.count !== at.count || typeof answer.more !== 'boolean' || answer.events.length > at.count) {
        throw new Error('history-pagination-mismatch');
      }
      const keyed = this.keyPage(answer.events);
      const result: HistoryPageRead = { ...at, ...keyed, more: answer.more, ended: this.endsTheLog(answer) };
      read.push(result);
      return result;
    };
    const next = (from: HistoryPageAddress): HistoryPageAddress => ({ start: from.start + from.count, count: HISTORY_PAGE });
    try {
      // 1. The top of the log, down to the covered segment.
      let newer = 0;
      let oldestFresh: KeyedHistoryEvent | undefined;
      let joined = false;
      let ended = false;
      let passedNeed = false;
      let at: HistoryPageAddress = { start: 0, count: HISTORY_TOP_PAGE };
      for (;;) {
        // The top must join the coverage, so it never hands the lane back, and has pages of its own.
        const top = await page(at, this.topPagesPerWalk());
        if (!top) break;
        let joinSlot = Number.POSITIVE_INFINITY;
        for (const [index, item] of top.events.entries()) {
          // An event a page before this one already showed: the log grew between the two reads.
          if (seen.has(item.key)) continue;
          if (previous && this.heldKey(accountId, item) !== undefined) { joined = true; joinSlot = top.slots[index]!; break; }
          seen.add(item.key);
          fresh.push(item);
          newer += 1;
          oldestFresh = item;
        }
        // A repeat left out above the join still stands at an offset of its own, and the count is the boundary's offset.
        const left = top.repeats.filter((slot) => slot < joinSlot).length;
        newer += left;
        repeated += left;
        if (joined) break;
        if (top.ended) { ended = true; break; }
        if (needBefore !== undefined && top.events[top.events.length - 1]!.event.occurredAt < needBefore) { passedNeed = true; break; }
        at = next(top);
      }
      if (read[0]?.start === 0 && read[0].events.length === 0 && database.raw().prepare('SELECT 1 FROM market_history WHERE account_id=? LIMIT 1').get(accountId)) {
        throw new Error('suspicious-empty-history');
      }
      if (joined && previous) {
        coverage = { ...previous, coveredCount: previous.coveredCount + newer };
      } else if (oldestFresh) {
        rebased = previous !== undefined;
        coverage = { coveredCount: newer, boundaryEventId: oldestFresh.key, boundaryAt: oldestFresh.event.occurredAt, remaining: ended ? 0 : null, reachedEnd: ended };
      }
      if (!this.topIsWhole({ joined, ended, passedNeed })) incomplete = 'history-top-did-not-join';
      // 2. Older pages, each anchored on the boundary, while the walk's pages last, the top's counted
      // among them, and nobody waits for the lane: a page the walk does not read is read next time
      // (history backfill plan D4).
      let follows: HistoryPageRead | undefined;
      while (coverage && !coverage.reachedEnd && !coverage.stopped) {
        const boundary = coverage.boundaryEventId;
        let below: HistoryPageRead | null;
        let at: number;
        if (follows) {
          below = await page(next(follows), this.pagesPerWalk(), options.yield);
          if (!below) break;
          // The page goes on from the one before it; the boundary shows on it only when the log grew between the two.
          at = below.events.findIndex((item) => item.key === boundary);
        } else {
          below = await page(historyPageAt(coverage.coveredCount - 1), this.pagesPerWalk(), options.yield);
          if (!below) break;
          at = below.events.findIndex((item) => item.key === boundary);
          for (let looked = 1; at === -1 && !below.ended && looked < this.anchorPages(); looked += 1) {
            below = await page(next(below), this.pagesPerWalk(), options.yield);
            if (!below) break;
            at = below.events.findIndex((item) => item.key === boundary);
          }
          if (!below) break;
          if (at === -1) { coverage = { ...coverage, stopped: 'history-anchor-mismatch' }; break; }
        }
        const older = below.events.slice(at + 1).filter((item) => !seen.has(item.key));
        for (const item of older) { seen.add(item.key); fresh.push(item); }
        const oldest = older[older.length - 1];
        const boundarySlot = at === -1 ? -1 : below.slots[at]!;
        const left = below.repeats.filter((slot) => slot > boundarySlot).length;
        repeated += left;
        const slots = older.length + left;
        coverage = {
          ...coverage,
          coveredCount: coverage.coveredCount + slots,
          remaining: below.ended ? 0 : coverage.remaining === null ? null : Math.max(0, coverage.remaining - slots),
          reachedEnd: below.ended,
          ...(oldest ? { boundaryEventId: oldest.key, boundaryAt: oldest.event.occurredAt } : {})
        };
        if (below.ended) break;
        // The next page goes on from this one only if this one ends on the boundary.
        if (below.events[below.events.length - 1]?.key !== coverage.boundaryEventId) { coverage = { ...coverage, stopped: 'history-anchor-mismatch' }; break; }
        follows = below;
      }
    } catch (caught) { failure = errorMessage(caught); }
    const complete = failure === undefined && incomplete === undefined;
    const reason = failure ?? incomplete;
    const observationId = database.transaction(() => {
      const now = this.context.now();
      const obs = database.insertObservation({ accountId, surface: ACCOUNT_HISTORY.surface, startedAt, finishedAt: now,
        complete, pagesWalked: pages, ...(reason === undefined ? {} : { error: reason }) });
      if (failure === undefined) {
        const written: KeyedHistoryEvent[] = [];
        for (const item of fresh) {
          // An event held under the other form of its key is the same event: it is neither written
          // again nor posted again.
          const held = this.heldKey(accountId, item);
          if (held !== undefined && held !== item.key) continue;
          // What a read asks of an event, and no body (D15): the money it named is the ledger's
          // row, keyed by the event, and the name is what the venue called the item, when it said.
          database.raw().prepare(`INSERT INTO market_history
            (account_id,event_id,listing_id,purchase_id,event_type,occurred_at,observation_id,hash_name) VALUES (?,?,?,NULL,?,?,?,?)
            ON CONFLICT(account_id,event_id) DO UPDATE SET observation_id=excluded.observation_id, hash_name=COALESCE(excluded.hash_name, market_history.hash_name)`)
            .run(accountId, item.key, item.event.listingId, item.event.eventType, item.event.occurredAt, obs, item.event.hashName ?? null);
          this.postHistoryLedger(accountId, item, obs);
          written.push(item);
        }
        if (written.length) database.touch(accountId, 'market_history');
        // Two events of one page under one key: the record holds the first. On record once, by the
        // walk that first covered them, so a person can see that a listing sold twice in one millisecond.
        if (repeated) database.addEvent(accountId, 'history-repeated-keys', { repeated, observationId: obs }, now);
        // The rows, the ledger postings, the bindings and the coverage commit in one transaction,
        // so a restart cannot keep half the accounting effect (DATA-06), and the coverage moves
        // only with the rows that join it, which is what stops a failed page from making the next
        // walk skip the events it never saw.
        if (coverage) {
          database.advanceCheckpoint({ accountId, surface: ACCOUNT_HISTORY.surface, cursor: coverage, coveredThrough: coverage.boundaryAt, observationId: obs, now });
          if (rebased) database.addEvent(accountId, 'history-coverage-rebased', { coveredCount: coverage.coveredCount, remaining: coverage.remaining }, now);
          if (coverage.stopped && coverage.stopped !== previous?.stopped) database.addEvent(accountId, 'history-backfill-stopped', { reason: coverage.stopped, coveredCount: coverage.coveredCount }, now);
        }
        this.bindSales(accountId, written, obs);
      }
      return obs;
    });
    this.context.signals.emit({ kind: 'observed', accountId, surface: ACCOUNT_HISTORY.surface, complete, observationId });
    return observationId;
  }

  /**
   * Binds a sale the walk read to the request of ours that sent its asset, when no market walk
   * ever showed the listing: it sold before the first walk after it, so the book had nothing to
   * show and the inventory walk no item (order lifecycle A1). A sale is a type-3 event that names
   * the asset its listing held (`listing.asset.id`); the history read names no purchase id, and
   * none is asked for. The order takes the listing id and the attempt is resolved as applied; the
   * grading is `classifyOrders`'s, with every other order's.
   */
  protected bindSales(accountId: string, events: readonly KeyedHistoryEvent[], observationId: number): void {
    const { database } = this.context;
    const sales = events.map((item) => item.event).filter((event) => event.eventType === 3 && event.assetId);
    if (!sales.length) return;
    const store = new OrderStore(database);
    for (const order of store.unseenSellRequests(accountId, this.profile.venue)) {
      const action = order.action_id ? database.action(order.action_id) : undefined;
      const attempt = action ? database.latestAttempt(action.id) : undefined;
      if (!action || !attempt) continue;
      const sale = sales.find((event) => event.assetId === order.asset_id && event.occurredAt >= attempt.started_at);
      if (!sale || store.byVenueId(accountId, this.profile.venue, sale.listingId)) continue;
      store.bindUnseenSale(accountId, order.order_id, sale.listingId, sale.hashName ?? null);
      database.resolveAction(action, observationId, true, this.context.now());
    }
  }

  /** The history's events about one listing since a moment. A sale once walked stays walked: the log only grows. */
  private historyFacts(accountId: string, listingId: string, since: string): Array<{ event_type: number; occurred_at: string }> {
    return this.context.database.raw().prepare(`SELECT event_type, occurred_at FROM market_history WHERE account_id=? AND listing_id=?
          AND occurred_at>=? ORDER BY occurred_at DESC`).all(accountId, listingId, since) as Array<{ event_type: number; occurred_at: string }>;
  }

  /** Pure read: no policy, database writes, ports, or ambient clock. */
  classifyOrders(accountId: string, observationId: number): OrderClassification[] {
    const { database } = this.context;
    const now = this.context.ports.clock.now();
    const market = surfaceEvidence(database, accountId, ACCOUNT_MARKET, now, true);
    if (market.grade !== 'SATISFIED' || market.observationId !== observationId) return [];
    const history = surfaceEvidence(database, accountId, { surface: 'steam-market-history', scope: { kind: 'account' } }, now, true);
    const orders = new OrderStore(database).standingOrders(accountId, this.profile.venue);
    const result: OrderClassification[] = [];
    for (const order of orders) {
      if (order.state === 'QUARANTINED') continue;
      if (!order.first_seen_obs) {
        const rejected = order.action_id ? database.action(order.action_id) : undefined;
        if (rejected?.state === 'FAILED' && postAttempt(database, rejected, market.value, true)) result.push({ orderId: order.order_id, state: 'ENDED_NOT_APPLIED', evidence: observationId, confidence: 'proven', reason: 'Rejected request is absent from a later complete observation' });
        // A request the book never showed but the history did (`bindSales`): the sale that bound it ends it.
        else if (order.venue_order_id && order.side === 'SELL' && history.grade === 'SATISFIED' && this.profile.whyOracle === 'per-order-history') {
          const sold = this.historyFacts(accountId, order.venue_order_id, order.opened_at).find((event) => event.event_type === 3);
          if (sold) result.push({ orderId: order.order_id, state: 'ENDED_FILLED', evidence: history.observationId, confidence: 'proven',
            reason: 'Per-order history records a sale of the asset the request sent', sale: { listingId: order.venue_order_id, occurredAt: sold.occurred_at } });
        }
        continue;
      }
      // A buy order's ending is the book's to say and the walk writes it (`OrderStore.observeSteamBuyOrders`); only a request it never showed is graded here.
      if (order.side === 'BUY' || order.gone_obs === null) continue;
      const first = database.observation(accountId, order.first_seen_obs);
      if (!first || market.value.started_at <= first.finished_at) continue;
      const action = order.action_id ? database.action(order.action_id) : undefined;
      if (action && !postAttempt(database, action, market.value, true)) continue;
      let state: OrderState = 'UNEXPLAINED';
      let saleFact: OrderClassification['sale'];
      let confidence: OrderConfidence = 'unknown';
      let evidence = observationId;
      let reason = 'No fresh per-order evidence explains the disappearance';
      const facts = history.grade === 'SATISFIED' && this.profile.whyOracle === 'per-order-history'
        ? this.historyFacts(accountId, order.venue_order_id!, order.opened_at) : [];
      // A sale is a type-3 event of the listing (§9.5); the history read names no purchase id, and
      // the ledger row is keyed by the event (`historyEventKey`). The read names no cancellation
      // either: only sales and purchases appear, so a type 2 is only ever a row an older record holds,
      // and an unsold listing that left the book is ended by its item, below.
      const sale = facts.find((event) => event.event_type === 3);
      const cancel = facts.find((event) => event.event_type === 2);
      const returned = order.local_id ? this.heldAfterEnding(accountId, order, now) : undefined;
      // A cancel of ours that reached Steam, by hand (a goal's action) or as a chain's hop (a step's): both carry the listing id in the action's own params.
      const cancelAction = database.raw().prepare(`SELECT 1 FROM action a JOIN attempt t ON t.action_id=a.id
        WHERE a.account_id=? AND a.kind='REMOVE_SELL_LISTING' AND json_extract(a.params_json,'$.listingId')=? LIMIT 1`).get(accountId, order.venue_order_id);
      if (sale && (cancel || returned?.grade === 'SATISFIED')) { state = 'QUARANTINED'; reason = 'History and item evidence contradict each other'; }
      else if (sale && history.grade === 'SATISFIED') {
        state = 'ENDED_FILLED'; confidence = 'proven'; evidence = history.observationId; reason = 'Per-order history records a sale';
        saleFact = { listingId: order.venue_order_id!, occurredAt: sale.occurred_at };
      }
      else if (cancel && history.grade === 'SATISFIED') { state = cancelAction ? 'ENDED_CANCELLED_BY_US' : 'ENDED_CANCELLED_EXTERNALLY'; confidence = 'proven'; evidence = history.observationId; reason = 'Per-order history records cancellation'; }
      else if (returned?.grade === 'SATISFIED') {
        state = cancelAction ? 'ENDED_CANCELLED_BY_US' : order.state === 'PENDING_EXTERNAL' ? 'ENDED_LAPSED' : 'ENDED_CANCELLED_EXTERNALLY';
        confidence = 'probable'; evidence = returned.observationId; reason = 'Item still held under its asset id after the listing ended; cancellation is provisional';
      }
      // Nothing explains it yet, and no inventory walk since the ending has said whether the item
      // stayed. That walk is the one thing that can, so the order waits for it rather than being
      // posted as an ending nobody can explain.
      else if (returned?.grade === 'UNKNOWN') continue;
      result.push({ orderId: order.order_id, state, confidence, evidence, reason, ...(saleFact ? { sale: saleFact } : {}) });
    }
    return result;
  }

  /**
   * The walks the orders a walk stopped showing are waiting on (settling and read path plan D5).
   * Nothing of ours waits on a listing cancelled on the website, so no action asked for the
   * inventory walk that ends it (`heldAfterEnding`) and it waited out the surface's own cadence:
   * L-04's outside cancel read pending three minutes after the book let it go (2026-10-15), and
   * would have for twenty in the background. Each asks from the walk that first missed it, for
   * the inventory and for the history, which is what says *sold*; the convergence tick used to
   * ask for the history itself, as a fresh need every heartbeat, which read through the hold a
   * 429 had earned (2026-10-19). A proof demand asks on the proof intervals and waits a hold out.
   */
  standingNeeds(accountId: string): ProofDemand[] {
    return new OrderStore(this.context.database).goneUngraded(accountId, this.profile.venue)
      .flatMap((order) => [ACCOUNT_INVENTORY, ACCOUNT_HISTORY].map((ref) => ({ ref, startedAfter: order.gone_started_at, since: order.gone_finished_at })));
  }

  /**
   * Whether the item an ended listing named is still held: `SATISFIED` held, `UNSATISFIED` gone,
   * `UNKNOWN` not yet said. `undefined` when the listing is not known to have ended.
   *
   * The Game Coordinator keeps a listed item in main inventory and drops it when it sells
   * (`db/commitment.ts`), and a cancel keeps the asset id while a sale retires it (rule 3), so the
   * same id held afterwards is the proof for a holding of either kind (consolidation plan D6): a
   * case walked back under its id is the case that was listed, not an identical one, which is what
   * made the fingerprint-era rule say "never for fungibles". The two answers need different walks. *Held* counts only from an
   * inventory walk begun after the market walk that first showed the listing gone: one from while
   * it was listed holds the item either way, and reading that as "returned" turns a sale into a
   * cancel. *Gone* counts from any walk after the listing was last seen open, because a live
   * listing's item is never missing from the GC.
   */
  private heldAfterEnding(accountId: string, order: VenueOrderRow, now: Date): Evidence<ItemRow> | undefined {
    const { database } = this.context;
    const endedBy = order.gone_obs === null ? undefined : database.observation(accountId, order.gone_obs);
    if (!endedBy || !order.local_id) return undefined;
    const held = locationEvidence(database, accountId, order.local_id, 'MAIN', now);
    if (held.grade === 'UNKNOWN') return held;
    const proof = database.observation(accountId, held.observationId);
    const since = held.grade === 'SATISFIED' ? endedBy : database.observation(accountId, order.last_seen_obs);
    return proof && since && proof.id > since.id && proof.started_at >= since.started_at
      ? held
      : { grade: 'UNKNOWN', want: ACCOUNT_INVENTORY, freshness: 'INCOMPLETE' };
  }

  /**
   * A person closes an order nothing could explain (consolidation plan D7): cancelled or sold, on
   * their word. The record keeps what it observed and adds a `CORRECTION` naming the order, the
   * choice and the unexplained posting it answers; the order ends with confidence `asserted`.
   * Never a timeout (order lifecycle D6), and never a rewrite of a posting (DATA-03).
   */
  close(accountId: string, orderId: string, as: 'cancelled' | 'sold'): VenueOrderRow {
    const { database } = this.context;
    const now = this.context.now();
    const closed = database.transaction(() => {
      const store = new OrderStore(database);
      const before = store.order(accountId, orderId);
      if (!before) throw new Error(`Unknown order ${orderId}`);
      const evidence = before.end_evidence ?? before.gone_obs ?? before.last_seen_obs;
      if (evidence === null) throw new Error('An order no observation has shown cannot be closed by hand');
      const order = store.close(accountId, orderId, as, now);
      // The posting that said nobody could explain it, when one was made: the correction answers that row.
      const corrects = (database.raw().prepare(`SELECT source_key FROM economic_event WHERE account_id=? AND order_id=? AND kind='UNEXPLAINED_MOVEMENT'
        ORDER BY recorded_at DESC, source_key DESC LIMIT 1`).get(accountId, orderId) as { source_key: string } | undefined)?.source_key ?? null;
      new LedgerStore(database).postEconomicEvent({
        accountId, sourceKey: `order:${orderId}:closed:${as}`, kind: 'CORRECTION', occurredAt: now, quantity: 1, observationId: evidence,
        orderId, ...(order.venue_order_id ? { listingId: order.venue_order_id } : {}),
        ...(corrects ? { correctsSourceKey: corrects } : {})
      }, now);
      return order;
    });
    this.context.signals.emit({ kind: 'order-changed', accountId, side: closed.side, state: closed.state });
    return closed;
  }

  decideOrders(accountId: string, classifications: OrderClassification[]): void {
    const { database } = this.context;
    const store = new OrderStore(database);
    for (const fact of classifications) {
      const order = store.order(accountId, fact.orderId);
      if (!order) continue;
      store.end(accountId, fact, this.context.now());
      // An order of ours is one an attempt of ours created; the goal behind that attempt, when
      // it had one, is parked until a person looks, unless the ending is the cancel it asked for.
      const goalId = order.action_id ? database.action(order.action_id)?.desired_id ?? null : null;
      if (goalId && fact.state !== 'ENDED_CANCELLED_BY_US') database.suspendGoal(accountId, goalId, fact.reason, this.context.now());
      // Why an order ended is also *what happened to the money and the item*. A sale is posted
      // once, with whatever Steam actually named; an ending nobody can explain is posted as
      // exactly that, so the two never blur into one another (DATA-04).
      if (order.state !== fact.state && fact.state === 'UNEXPLAINED') {
        new LedgerStore(database).postEconomicEvent({
          accountId, sourceKey: `order:${fact.orderId}:unexplained:${fact.evidence}`, kind: 'UNEXPLAINED_MOVEMENT',
          occurredAt: this.context.now(), quantity: 1, observationId: fact.evidence,
          orderId: fact.orderId, ...(order.venue_order_id ? { listingId: order.venue_order_id } : {})
        }, this.context.now());
      }
      // An order that just ended is the app's only hint that money moved. The signal schedules a
      // wallet read; it never adjusts a balance, because the only number this app may show is one
      // Steam itself named (steam/wallet.md).
      if (order.state !== fact.state) {
        this.context.signals.emit({ kind: 'order-changed', accountId, side: order.side, state: fact.state });
      }
    }
  }

  /**
   * The ledger effect of one market-history event, posted under `market-history:<key>`.
   *
   * Type 3 is a sale and type 4 a purchase; the history read carries only those two (§9.5), and
   * nothing here posts money for any other: a listing being created moves no money, and
   * cancellation is established by `removelisting` plus the item coming back, not here. A sale's
   * amount is what the seller received, and its fee is unknown, never zero: the read names none.
   */
  protected postHistoryLedger(accountId: string, item: KeyedHistoryEvent, observationId: number): void {
    const { event } = item;
    if (event.eventType !== 3 && event.eventType !== 4) return;
    const sold = event.eventType === 3;
    const money = historyMoney(event.raw, sold ? 'sale' : 'purchase');
    const sourceKey = `market-history:${item.key}`;
    new LedgerStore(this.context.database).postEconomicEvent({
      accountId,
      sourceKey,
      kind: sold ? 'MARKET_SALE' : 'EXTERNAL_PURCHASE',
      occurredAt: event.occurredAt,
      quantity: 1,
      amountCents: money.amountCents,
      feeCents: money.feeCents,
      currency: money.currency,
      listingId: event.listingId,
      observationId
    }, this.context.now());
    // A body that arrives later with the figure the first one lacked resolves an unknown; it
    // does not rewrite a known amount, because `evidenceEconomicAmount` only ever moves a row
    // out of UNKNOWN (DATA-03).
    if (money.amountCents !== null) {
      new LedgerStore(this.context.database).evidenceEconomicAmount({
        accountId, sourceKey, amountCents: money.amountCents,
        feeCents: money.feeCents, currency: money.currency, observationId
      });
    }
  }

  historyExplainsEmpty(accountId: string, listingId: string): boolean {
    const obs = this.context.database.latestObservation(accountId, 'steam-market-history');
    return freshness(obs, 'steam-market-history', this.context.ports.clock.now()) === 'FRESH' && Boolean(this.context.database.raw()
      .prepare(`SELECT 1 FROM market_history WHERE account_id=? AND listing_id=? AND event_type IN (2,3)`)
      .get(accountId, listingId));
  }
}
