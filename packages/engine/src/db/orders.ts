import { LISTING_PRICE_COOLDOWN_MS, type BuyOrderStatus, type MarketBuyOrder, type MarketListing } from '@cslytics/ports';
import type { OrderConfidence, OrderSide, OrderState, OrderVenue, SteamListingBucket } from './alphabets.js';
import type { ActionRow, EngineDatabase } from './database.js';
import { PRICE_ANSWER_GUARD_MS } from '../kernel/price-answer.js';
import { COMMITTED_SQL, STEAM_LISTED_SQL } from './commitment.js';
import { LedgerStore } from './ledger.js';

/**
 * The orders of an account on every venue and either side, and the only writer of a binding
 * between a holding and a venue object (consolidation plan D4).
 *
 * One row of `venue_order` per order, ours or the account owner's: a sell listing or a buy order,
 * from the request that opened it (`SUBMITTED`, with the attempt in `action_id`) to the
 * observation that explained its end. What only one venue has sits beside it in a satellite,
 * keyed like the parent: `steam_order` carries the buyer price Steam shows and the bucket of
 * `mylistings` the listing was last seen in.
 *
 * The walk is the truth about what is on the book (rule 1). It binds a listing it sees to the
 * holding by asset id, re-deriving `local_id` every time so a listing walked before its item was
 * is bound as soon as the inventory knows the asset; it adopts a listing it has never seen as the
 * account owner's; and it marks a listing it no longer shows with `gone_obs`, the first complete
 * walk that did not show it, while the order keeps its state until `OrderService` explains the
 * ending. "Is this holding committed?" and "is it listed?" are `db/commitment.ts`.
 */
export type VenueOrderRow = {
  account_id: string;
  order_id: string;
  venue: OrderVenue;
  side: OrderSide;
  local_id: string | null;
  asset_id: string | null;
  hash_name: string | null;
  venue_order_id: string | null;
  /** The price the order was placed at, in the venue's terms: Steam a seller-receives figure (rule 4), CSFloat the listing price. */
  price_cents: number | null;
  /** The currency the venue states for the order. A Steam listing states none it can be held to: it is priced in the account's wallet currency, which the reads take from the wallet (XLIST-21). */
  currency: number | null;
  quantity: number;
  filled: number;
  state: OrderState;
  confidence: OrderConfidence;
  transactable_after: string | null;
  opened_at: string;
  first_seen_obs: number | null;
  last_seen_obs: number | null;
  /** The first complete walk that no longer showed the order, once one has; the order's state is decided after it. */
  gone_obs: number | null;
  ended_at: string | null;
  end_reason: string | null;
  end_evidence: number | null;
  /** The attempt that created it, when it is ours; a hop's or a goal's action, so the hop or goal is read through it. */
  action_id: string | null;
};

export type SteamOrderRow = {
  buyer_price_cents: number | null;
  raw_bucket: SteamListingBucket | null;
  /**
   * When Steam's cooldown on the listing's price ends, as far as the record can say: from an
   * answer the engine timed, from the wait Steam named in a refusal, or from two walks close
   * enough together to bound an event neither timed. `null` is not known to be cooling down.
   */
  reprice_ready_at: string | null;
  /**
   * When a venue answer last set this row's price. A walk begun at or before it, and no more than
   * `PRICE_ANSWER_GUARD_MS` before it, cannot have seen that answer and leaves the price alone.
   * It is kept for as long as the row is, whatever later walks have written, so a walk that was
   * already under way at the answer is refused however late it lands. `null` for a row no answer
   * ever priced.
   */
  price_stated_at: string | null;
  /**
   * The seller price that answer stated, until a walk begun after the answer has looked at the
   * listing: that walk compares the two, reports a difference once, and clears this. `null` once
   * one has looked, and for a row no answer priced.
   */
  price_stated_cents: number | null;
};

/**
 * When a walk of the book began and finished, and when the complete walk before it began; `null`
 * when the record holds none before it. A walk that has not finished is stamped as finishing now.
 */
export type SteamWalkTimes = { startedAt: string; finishedAt: string; previousStartedAt: string | null };

/**
 * A listing whose price a venue answer stated and the first walk begun after that answer shows at
 * another. Both prices are what the seller receives, in the listing's own currency; `statedAt` is
 * when the answer stated it, which is what a later change of ours on the listing is dated against.
 */
export type PriceContradiction = { listingId: string; statedCents: number; observedCents: number; statedAt: string };

/**
 * Whether a walk cannot have seen an answer that set a listing's price: it began at or before the
 * answer, so any of its pages may have been read before the price changed. Both moments are the
 * engine's own clock, so a clock set back after the answer makes every later walk look as if it
 * began before it, and `guardMs` is what ends that. It is measured from when the walk was written
 * (`finishedAt`), not from when it began: on a clock that only moves forward a walk is written after
 * every answer the record holds when it is written, however long it was open, and a walk stays open
 * long after its pages when it reads, at the read budget's pace, each buy order that left the book
 * (in-place reprice plan D25). Only a clock set back writes a walk more than `guardMs` before an
 * answer it is compared with; such a walk writes what it shows like any other (`PRICE_ANSWER_GUARD_MS`).
 */
export function begunBeforeAnswer(walk: Pick<SteamWalkTimes, 'startedAt' | 'finishedAt'>, statedAt: string, guardMs: number = PRICE_ANSWER_GUARD_MS): boolean {
  if (walk.startedAt > statedAt) return false;
  return Date.parse(statedAt) - Date.parse(walk.finishedAt) <= guardMs;
}

/** A Steam sell listing: the parent joined to its satellite. */
export type SteamListingRow = VenueOrderRow & SteamOrderRow;

/** Steam's three buckets of `mylistings`, each the venue's word for one open state. */
export const STEAM_BUCKET_STATE: Readonly<Record<SteamListingBucket, OrderState>> = {
  ACTIVE: 'OPEN',
  ON_HOLD: 'OPEN_UNTRANSACTABLE',
  PENDING_CONFIRMATION: 'PENDING_EXTERNAL'
};

export type SeenSteamListing = { listing: MarketListing; bucket: SteamListingBucket };

/** How an order ended, as the order service graded it. */
export type OrderEnding = { orderId: string; state: OrderState; confidence: OrderConfidence; reason: string; evidence: number };

const STEAM_LISTING_SELECT = `SELECT v.*, s.buyer_price_cents, s.raw_bucket, s.reprice_ready_at, s.price_stated_at, s.price_stated_cents FROM venue_order v
    JOIN steam_order s ON s.account_id=v.account_id AND s.order_id=v.order_id`;

/** Provenance for a fill posting from `getbuyorderstatus`, deliberately outside `FRESHNESS`: a per-order read, not a schedulable walk. */
export const BUY_ORDER_STATUS_SURFACE = 'steam-buy-order-status';

/**
 * How long a buy order the book stopped showing may stay unexplained while Steam's own counter
 * cannot be read. After it, the order is ended on the book alone, provisionally, so its money is
 * not held for ever by a read that never answers (standing buy orders plan D8).
 */
export const UNEXPLAINED_BUY_ORDER_MS = 24 * 60 * 60_000;

/**
 * What Steam's per-order counter said about an order the book no longer shows, by Steam's id:
 * its status, or `null` when the read failed. An order not in the map was not asked about.
 */
export type VanishedStatuses = ReadonlyMap<string, BuyOrderStatus | null>;

export class OrderStore {
  constructor(private readonly db: EngineDatabase) {}

  private get sqlite() {
    return this.db.raw();
  }

  order(accountId: string, orderId: string): VenueOrderRow | undefined {
    return this.sqlite.prepare(`SELECT * FROM venue_order WHERE account_id=? AND order_id=?`).get(accountId, orderId) as VenueOrderRow | undefined;
  }

  /** The order a venue knows by its own id, through `order_venue_id`. */
  byVenueId(accountId: string, venue: OrderVenue, venueOrderId: string): VenueOrderRow | undefined {
    return this.sqlite.prepare(`SELECT * FROM venue_order WHERE account_id=? AND venue=? AND venue_order_id=?`)
      .get(accountId, venue, venueOrderId) as VenueOrderRow | undefined;
  }

  /** A Steam listing by Steam's listing id, with its satellite. */
  steamListing(accountId: string, listingId: string): SteamListingRow | undefined {
    return this.sqlite.prepare(`${STEAM_LISTING_SELECT} WHERE v.account_id=? AND v.venue='steam' AND v.venue_order_id=?`)
      .get(accountId, listingId) as SteamListingRow | undefined;
  }

  /** Every listing the last complete market walk showed, in any bucket. */
  openSteamListings(accountId: string): SteamListingRow[] {
    return this.sqlite.prepare(`${STEAM_LISTING_SELECT} WHERE v.account_id=? AND v.venue='steam' AND v.side='SELL'
      AND v.first_seen_obs IS NOT NULL AND v.gone_obs IS NULL ORDER BY v.venue_order_id`).all(accountId) as SteamListingRow[];
  }

  /** The open Steam listing bound to a holding's row, if one is. */
  openSteamListingFor(accountId: string, localId: string): SteamListingRow | undefined {
    return this.sqlite.prepare(`${STEAM_LISTING_SELECT} WHERE v.account_id=? AND v.local_id=? AND v.venue='steam' AND v.side='SELL'
      AND v.first_seen_obs IS NOT NULL AND v.gone_obs IS NULL LIMIT 1`).get(accountId, localId) as SteamListingRow | undefined;
  }

  /** The open Steam listing of a holding at a price, as a create's settle looks its own listing up. */
  openSteamListingAt(accountId: string, localId: string, priceCents: number): SteamListingRow | undefined {
    return this.sqlite.prepare(`${STEAM_LISTING_SELECT} WHERE v.account_id=? AND v.local_id=? AND v.price_cents=? AND v.venue='steam' AND v.side='SELL'
      AND v.first_seen_obs IS NOT NULL AND v.gone_obs IS NULL LIMIT 1`).get(accountId, localId, priceCents) as SteamListingRow | undefined;
  }

  /** Orders on a venue that no observation has closed out: open, submitted and unseen, or unexplained. */
  standingOrders(accountId: string, venue: OrderVenue): VenueOrderRow[] {
    return this.sqlite.prepare(`SELECT * FROM venue_order WHERE account_id=? AND venue=? AND state NOT LIKE 'ENDED_%' ORDER BY opened_at, order_id`)
      .all(accountId, venue) as VenueOrderRow[];
  }

  /**
   * Sell orders of a holding that a complete walk stopped showing and nothing has graded yet, each
   * with the walk that first missed it. Still in an open word, so no reconciler has said why it went.
   */
  goneUngraded(accountId: string, venue: OrderVenue): Array<{ order_id: string; gone_started_at: string; gone_finished_at: string }> {
    return this.sqlite.prepare(`SELECT v.order_id, o.started_at AS gone_started_at, o.finished_at AS gone_finished_at
      FROM venue_order v INDEXED BY order_state_page CROSS JOIN observation o ON o.id=v.gone_obs
      WHERE v.account_id=? AND v.state IN ('OPEN','OPEN_UNTRANSACTABLE','PENDING_EXTERNAL') AND v.venue=? AND v.side='SELL' AND v.local_id IS NOT NULL`)
      .all(accountId, venue) as Array<{ order_id: string; gone_started_at: string; gone_finished_at: string }>;
  }

  /**
   * The sell order that commits a holding, by its row or by its asset id, on any venue
   * (`committedSql` for a caller that has the holding rather than an `item` row to join). An open
   * listing is preferred to an unseen or unexplained order, so a refusal can name the listing.
   */
  commitment(accountId: string, localId: string, assetId: string | null, venue?: OrderVenue): VenueOrderRow | undefined {
    const on = venue ? `o.venue='${venue}' AND ` : '';
    return this.sqlite.prepare(`SELECT * FROM (
        SELECT o.* FROM venue_order o WHERE o.account_id=? AND o.local_id=? AND ${on}${COMMITTED_SQL}
        UNION SELECT o.* FROM venue_order o WHERE o.account_id=? AND o.asset_id=? AND ${on}${COMMITTED_SQL})
      ORDER BY (first_seen_obs IS NOT NULL AND gone_obs IS NULL) DESC, opened_at LIMIT 1`)
      .get(accountId, localId, accountId, assetId ?? '') as VenueOrderRow | undefined;
  }

  /** Asset ids this account has committed to a sell order on any venue: on the book, or sent there and not yet placed by a walk. */
  committedAssets(accountId: string): Set<string> {
    const rows = this.sqlite.prepare(`SELECT asset_id FROM venue_order WHERE account_id=? AND side='SELL' AND state NOT LIKE 'ENDED_%' AND asset_id IS NOT NULL`)
      .all(accountId) as Array<{ asset_id: string }>;
    return new Set(rows.map((row) => row.asset_id));
  }

  /**
   * Our own order, written as the create attempt starts: `SUBMITTED` until a walk shows it, naming
   * the holding by row and by the asset id the request sends so the walk can bind the listing it
   * creates (rule 3). A second attempt of the same action reopens its row; a second order for a
   * holding that already has one standing on this venue is refused. Another venue's claim is the
   * cross-venue policy's, applied before the attempt starts (`kernel/marketplace-commitments.ts`).
   */
  open(action: ActionRow, venue: OrderVenue, now: string): string {
    const existing = this.sqlite.prepare(`SELECT order_id FROM venue_order WHERE account_id=? AND action_id=?`).get(action.account_id, action.id) as { order_id: string } | undefined;
    const conflict = this.sqlite.prepare(`SELECT 1 FROM venue_order WHERE account_id=? AND local_id=? AND venue=? AND side='SELL'
          AND state NOT LIKE 'ENDED_%' AND order_id<>?`).get(action.account_id, action.target_id, venue, existing?.order_id ?? '');
    if (conflict) throw new Error('Item already has an open or unexplained order');
    if (existing) {
      this.sqlite.prepare(`UPDATE venue_order SET state='SUBMITTED', ended_at=NULL, end_reason=NULL, end_evidence=NULL WHERE account_id=? AND order_id=?`).run(action.account_id, existing.order_id);
      this.db.touch(action.account_id, 'venue_order');
      return existing.order_id;
    }
    const orderId = action.id;
    const item = this.db.itemByLocalId(action.account_id, action.target_id);
    this.sqlite.prepare(`INSERT INTO venue_order(account_id, order_id, venue, side, local_id, asset_id, hash_name, price_cents, opened_at, action_id, state, confidence)
      VALUES (?, ?, ?, 'SELL', ?, ?, NULL, ?, ?, ?, 'SUBMITTED', 'unknown')`)
      .run(action.account_id, orderId, venue, action.target_id, item?.asset_id ?? null,
        (this.db.actionParams(action) as { priceReceiveCents?: number }).priceReceiveCents ?? null, now, action.id);
    this.db.touch(action.account_id, 'venue_order');
    return orderId;
  }

  /**
   * Sell requests of ours the book has never shown, by the asset each sent: a request still waiting,
   * and one a walk once proved absent. The history walk reads them to bind a sale it names for that
   * asset, because a listing that sells before the first walk after it leaves the book nothing to
   * show and the inventory without the item.
   */
  unseenSellRequests(accountId: string, venue: OrderVenue): VenueOrderRow[] {
    return this.sqlite.prepare(`SELECT * FROM venue_order INDEXED BY order_state_page WHERE account_id=? AND state IN ('SUBMITTED','ENDED_NOT_APPLIED')
      AND venue=? AND side='SELL' AND first_seen_obs IS NULL AND asset_id IS NOT NULL AND action_id IS NOT NULL`)
      .all(accountId, venue) as VenueOrderRow[];
  }

  /** When the account's earliest order on a venue opened: how far back a first history walk must cover. */
  earliestOpenedAt(accountId: string, venue: OrderVenue): string | undefined {
    const row = this.sqlite.prepare(`SELECT MIN(opened_at) AS at FROM venue_order WHERE account_id=? AND venue=?`).get(accountId, venue) as { at: string | null };
    return row.at ?? undefined;
  }

  /**
   * Binds a request the book never showed to the listing the history names for its asset. The row
   * takes the venue's listing id, and one a walk had ended as never applied is reopened, so the
   * order service grades the sale with everything else it grades and nothing here decides an end.
   */
  bindUnseenSale(accountId: string, orderId: string, listingId: string, hashName: string | null): void {
    this.sqlite.prepare(`UPDATE venue_order SET venue_order_id=?, hash_name=COALESCE(?, hash_name),
      state=CASE WHEN state='ENDED_NOT_APPLIED' THEN 'SUBMITTED' ELSE state END, ended_at=NULL, end_reason=NULL, end_evidence=NULL
      WHERE account_id=? AND order_id=? AND first_seen_obs IS NULL`).run(listingId, hashName, accountId, orderId);
    this.db.touch(accountId, 'venue_order');
  }

  /** A request a complete walk proved absent never made an order: its row ends `ENDED_NOT_APPLIED` if no walk ever showed it. */
  endNotApplied(action: ActionRow, observationId: number, now: string): void {
    this.sqlite.prepare(`UPDATE venue_order SET state='ENDED_NOT_APPLIED', ended_at=?, end_evidence=?, confidence='proven',
      end_reason='Complete observation proved request absent' WHERE account_id=? AND action_id=? AND first_seen_obs IS NULL`)
      .run(now, observationId, action.account_id, action.id);
    this.db.touch(action.account_id, 'venue_order');
  }

  /**
   * A person's exit from `UNEXPLAINED` (consolidation plan D7): the order ends as they say, with
   * confidence `asserted`, and nothing the record observed is rewritten. The ledger row that says
   * so is `OrderService.close`'s. Never a timeout (order lifecycle D6).
   */
  close(accountId: string, orderId: string, as: 'cancelled' | 'sold', now: string): VenueOrderRow {
    const order = this.order(accountId, orderId);
    if (!order) throw new Error(`Unknown order ${orderId}`);
    if (order.state !== 'UNEXPLAINED') throw new Error(`Only an unexplained order can be closed by hand; this one is ${order.state}`);
    const state: OrderState = as === 'sold' ? 'ENDED_FILLED' : 'ENDED_CANCELLED_EXTERNALLY';
    this.sqlite.prepare(`UPDATE venue_order SET state=?, confidence='asserted', end_reason=?, ended_at=? WHERE account_id=? AND order_id=?`)
      .run(state, `Closed by a person as ${as}`, now, accountId, orderId);
    this.db.touch(accountId, 'venue_order');
    return this.order(accountId, orderId)!;
  }

  /** The order service's verdict on how an order ended, or that it cannot yet say. */
  end(accountId: string, ending: OrderEnding, now: string): void {
    this.sqlite.prepare(`UPDATE venue_order SET state=?, confidence=?, end_reason=?, end_evidence=?, ended_at=? WHERE account_id=? AND order_id=?`)
      .run(ending.state, ending.confidence, ending.reason, ending.evidence, ending.state.startsWith('ENDED_') ? now : null, accountId, ending.orderId);
    this.db.touch(accountId, 'venue_order');
  }

  /**
   * One complete market walk's listings, in Steam's three buckets, written in the caller's
   * transaction. Only this writes a Steam binding.
   *
   * A listing not shown is gone (`gone_obs`), and where its item is stays the Game Coordinator's
   * to say: a cancelled listing's item never left the inventory and a sold one's leaves it, so
   * this walk moves no item (rule 5). A listing seen is bound by its id, else to the one unseen
   * order of ours that sent its asset, else adopted as the account owner's own, with the listing
   * id for its order id. The holding is re-derived from the asset id every walk. Two open
   * listings naming one holding is the world contradicting itself: both are quarantined and the
   * holding's goal suspended until a person looks. The phone-confirmation event is emitted on
   * the transition only, so an unconfirmed listing does not append one per walk.
   *
   * **A price a venue answer stated** (`price_stated_at`, `price_stated_cents`). A walk that began
   * at or before the answer cannot have seen it, and leaves the row's two price figures alone:
   * without that, a walk already under way when a raise was answered would put the old price back.
   * The time is never cleared, so this holds for every such walk however late it lands and however
   * many walks begun after the answer have written the row meanwhile. It holds for a walk however
   * long it was open, and not for one written more than `PRICE_ANSWER_GUARD_MS` before the answer:
   * the two moments are read off one clock, and only a clock set back writes a walk before an answer
   * it is compared with (`begunBeforeAnswer`); that walk writes what it shows like any other.
   *
   * The first walk the guard lets through is the first to have looked since the answer. It writes
   * what it shows, as every walk does, and clears the stated price it was compared with; when it
   * shows another price, the listing is returned as a contradiction, and the caller decides whether
   * a later change of its own explains it (`priceChangeSentSince`, at the price the walk shows).
   * Cleared with that walk, the comparison is made once.
   *
   * **The cooldown of an event nobody timed** (`reprice_ready_at`). Steam holds a listing's price
   * for `LISTING_PRICE_COOLDOWN_MS` after it goes live and after every change, and the book does
   * not say when either happened. A listing this walk is the first to show active, or shows at a
   * price the row did not have, did so between the previous complete walk and the moment this one
   * read the listing's page, which may be well after this walk began. When the two walks began no
   * more than the cooldown apart, the cooldown ends no later than this walk's finish plus its
   * length, and that is written: the finish, because a stamp from the start can end before Steam's
   * own cooldown does, and the send it times is then refused. Further apart, or on the first walk of a book, nothing
   * bounds it and the column is left as it was: unknown costs one refused call, and a countdown on
   * every listing of a first walk would be a guess.
   */
  observeSteamListings(accountId: string, observationId: number, seen: readonly SeenSteamListing[], now: string,
    walk: SteamWalkTimes = this.steamWalkTimes(accountId, observationId), guardMs: number = PRICE_ANSWER_GUARD_MS): PriceContradiction[] {
    const contradicted: PriceContradiction[] = [];
    const bounded = walk.previousStartedAt !== null && Date.parse(walk.startedAt) - Date.parse(walk.previousStartedAt) <= LISTING_PRICE_COOLDOWN_MS;
    const boundedEnd = bounded ? new Date(Date.parse(walk.finishedAt) + LISTING_PRICE_COOLDOWN_MS).toISOString() : null;
    const seenIds = new Set(seen.map((row) => row.listing.listingId));
    let changed = 0;
    /** The listings this walk wrote, each with the row as it stood before (none for one the walk adopted or bound). */
    const written = new Map<string, SteamListingRow | undefined>();
    for (const row of this.openSteamListings(accountId)) {
      if (!seenIds.has(row.venue_order_id!)) {
        this.sqlite.prepare(`UPDATE venue_order SET gone_obs=? WHERE account_id=? AND order_id=?`).run(observationId, accountId, row.order_id);
        changed += 1;
      }
    }
    const satellite = this.sqlite.prepare(`INSERT INTO steam_order(account_id, order_id, buyer_price_cents, raw_bucket, reprice_ready_at, price_stated_at, price_stated_cents) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, order_id) DO UPDATE SET buyer_price_cents=excluded.buyer_price_cents, raw_bucket=excluded.raw_bucket,
        reprice_ready_at=excluded.reprice_ready_at, price_stated_at=excluded.price_stated_at, price_stated_cents=excluded.price_stated_cents`);
    for (const { listing, bucket } of seen) {
      const assetId = listing.asset.assetId;
      const state = STEAM_BUCKET_STATE[bucket];
      const existing = this.steamListing(accountId, listing.listingId);
      const own = existing ?? this.unseenOwnOrder(accountId, 'steam', assetId);
      const item = this.db.itemByAssetId(accountId, assetId) ?? (own?.local_id ? this.db.itemByLocalId(accountId, own.local_id) : undefined);
      const localId = item?.local_id ?? null;
      const wasPending = existing !== undefined && existing.gone_obs === null && existing.raw_bucket === 'PENDING_CONFIRMATION';
      // A price an answer stated stands against a walk that cannot have seen the answer.
      const stated = existing?.price_stated_at ?? null;
      const unseen = existing !== undefined && stated !== null && begunBeforeAnswer(walk, stated, guardMs);
      const receiveCents = unseen ? existing.price_cents ?? listing.priceReceiveCents : listing.priceReceiveCents;
      const buyerCents = unseen ? existing.buyer_price_cents ?? listing.buyerPriceCents : listing.buyerPriceCents;
      // The first walk to have looked since the answer: what it shows is compared with what the answer stated, once.
      const owedComparison = unseen ? null : existing?.price_stated_cents ?? null;
      if (stated !== null && owedComparison !== null && owedComparison !== listing.priceReceiveCents) {
        contradicted.push({ listingId: listing.listingId, statedCents: owedComparison, observedCents: listing.priceReceiveCents, statedAt: stated });
      }
      // Live for the first time in this walk, or at a price the row did not have: an event between two walks.
      const wasActive = existing !== undefined && existing.gone_obs === null && existing.first_seen_obs !== null && existing.raw_bucket === 'ACTIVE';
      const untimed = bucket === 'ACTIVE' && (!wasActive || existing.price_cents !== receiveCents);
      const readyAt = untimed && boundedEnd !== null ? boundedEnd : existing?.reprice_ready_at ?? null;
      // The time of the answer stays; the price it stated stays only until a walk has been let through to compare it.
      const statedCents = unseen ? existing?.price_stated_cents ?? null : null;
      // A listing the record already states as this walk would write it, bound to the same holding and on the book, is
      // only seen again: it names this walk, which a create's and a delist's proof read (`surfaces/market.ts` `reconcile`).
      // What the walk would write is what it shows, less a price an answer holds against it and with the cooldown and
      // the owed comparison as this walk leaves them, so the walk that clears a stated price is a change.
      if (existing && this.steamListingUnchanged(existing, { listing, bucket, localId, receiveCents, buyerCents, readyAt, statedCents })) {
        this.sawOrder(accountId, existing.order_id, observationId);
        continue;
      }
      let orderId: string;
      if (own) {
        orderId = own.order_id;
        this.sqlite.prepare(`UPDATE venue_order SET venue_order_id=?, local_id=?, asset_id=?, hash_name=?, price_cents=?, state=?, confidence='proven',
            first_seen_obs=COALESCE(first_seen_obs, ?), last_seen_obs=?, gone_obs=NULL, transactable_after=?, ended_at=NULL, end_reason=NULL, end_evidence=NULL
          WHERE account_id=? AND order_id=?`)
          .run(listing.listingId, localId, assetId, listing.asset.marketHashName, receiveCents, state,
            observationId, observationId, listing.holdUntil ?? null, accountId, orderId);
      } else {
        orderId = listing.listingId;
        this.sqlite.prepare(`INSERT INTO venue_order(account_id, order_id, venue, side, local_id, asset_id, hash_name, venue_order_id, price_cents,
            state, confidence, transactable_after, opened_at, first_seen_obs, last_seen_obs)
          VALUES (?, ?, 'steam', 'SELL', ?, ?, ?, ?, ?, ?, 'proven', ?, ?, ?, ?)`)
          .run(accountId, orderId, localId, assetId, listing.asset.marketHashName, listing.listingId, listing.priceReceiveCents,
            state, listing.holdUntil ?? null, now, observationId, observationId);
      }
      satellite.run(accountId, orderId, buyerCents, bucket, readyAt, stated, statedCents);
      written.set(orderId, existing);
      if (bucket === 'PENDING_CONFIRMATION' && !wasPending) {
        this.db.addEvent(accountId, 'listing-awaiting-phone-confirmation', { listingId: listing.listingId, localId, hashName: listing.asset.marketHashName }, now);
      }
    }
    const duplicates = this.sqlite.prepare(`SELECT local_id FROM venue_order o WHERE o.account_id=? AND o.local_id IS NOT NULL AND ${STEAM_LISTED_SQL}
      GROUP BY local_id HAVING COUNT(*)>1`).all(accountId) as Array<{ local_id: string }>;
    for (const duplicate of duplicates) {
      // An order this walk did not write changes here only if it was not quarantined already; one it wrote is judged below.
      for (const row of this.sqlite.prepare(`SELECT order_id, state, confidence FROM venue_order WHERE account_id=? AND local_id=? AND state NOT LIKE 'ENDED_%'`)
        .all(accountId, duplicate.local_id) as Array<{ order_id: string; state: string; confidence: string }>) {
        if (!written.has(row.order_id) && !(row.state === 'QUARANTINED' && row.confidence === 'unknown')) changed += 1;
      }
      this.sqlite.prepare(`UPDATE venue_order SET state='QUARANTINED', confidence='unknown' WHERE account_id=? AND local_id=? AND state NOT LIKE 'ENDED_%'`)
        .run(accountId, duplicate.local_id);
      const goal = this.db.currentDesiredState(accountId, 'sell-listing', duplicate.local_id);
      if (goal) this.db.suspendGoal(accountId, goal.id, 'Conflicting open listings require review', now);
    }
    // A listing this walk wrote is a change when it ends the walk other than it began: a quarantined pair the walk found
    // still on one holding is written open and quarantined again, and stands as it stood (2026-11-20 review).
    for (const [orderId, before] of written) {
      if (!before || !this.sameSteamListing(before, this.steamListingByOrder(accountId, orderId))) changed += 1;
    }
    if (changed > 0) this.db.touch(accountId, 'venue_order', changed);
    else this.db.saw(accountId, 'venue_order');
    return contradicted;
  }

  /**
   * Whether a listing the walk wrote stands as it stood before: every column `steamListingUnchanged` reads, and the
   * venue's id. Public so a saboteur's store can count every rewrite.
   */
  sameSteamListing(before: SteamListingRow, after: SteamListingRow | undefined): boolean {
    return after !== undefined && after.venue_order_id === before.venue_order_id && after.local_id === before.local_id && after.asset_id === before.asset_id
      && after.hash_name === before.hash_name && after.price_cents === before.price_cents && after.state === before.state
      && after.confidence === before.confidence && after.transactable_after === before.transactable_after
      && (after.first_seen_obs === null) === (before.first_seen_obs === null) && after.gone_obs === before.gone_obs
      && after.ended_at === before.ended_at && after.end_reason === before.end_reason && after.end_evidence === before.end_evidence
      && after.buyer_price_cents === before.buyer_price_cents && after.raw_bucket === before.raw_bucket
      && after.reprice_ready_at === before.reprice_ready_at && after.price_stated_at === before.price_stated_at
      && after.price_stated_cents === before.price_stated_cents;
  }

  /** A Steam listing by its order id, with its satellite. */
  private steamListingByOrder(accountId: string, orderId: string): SteamListingRow | undefined {
    return this.sqlite.prepare(`${STEAM_LISTING_SELECT} WHERE v.account_id=? AND v.order_id=?`).get(accountId, orderId) as SteamListingRow | undefined;
  }

  /**
   * Whether a complete market walk's read of a listing the record already binds by Steam's id changes nothing it holds:
   * the holding it re-derives, the price, the bucket and its state, the hold, the book marks (on the book, nothing
   * ended), the cooldown and the stated price still owed a comparison. The two prices, the cooldown and the stated
   * price are the ones the walk would write (`observeSteamListings`), which are not always the ones it shows: a walk
   * an answer holds back keeps the row's prices. Never the walk's own mark, `last_seen_obs`. Public so a saboteur's
   * store can judge every listing changed.
   */
  steamListingUnchanged(existing: SteamListingRow, read: {
    listing: MarketListing; bucket: SteamListingBucket; localId: string | null;
    receiveCents: number; buyerCents: number; readyAt: string | null; statedCents: number | null;
  }): boolean {
    const { listing, bucket, localId } = read;
    return existing.first_seen_obs !== null && existing.gone_obs === null && existing.local_id === localId
      && existing.asset_id === listing.asset.assetId && existing.hash_name === listing.asset.marketHashName
      && existing.price_cents === read.receiveCents && existing.state === STEAM_BUCKET_STATE[bucket] && existing.confidence === 'proven'
      && existing.transactable_after === (listing.holdUntil ?? null) && existing.ended_at === null && existing.end_reason === null
      && existing.end_evidence === null && existing.buyer_price_cents === read.buyerCents && existing.raw_bucket === bucket
      && existing.reprice_ready_at === read.readyAt && existing.price_stated_cents === read.statedCents;
  }

  /**
   * Whether this app sent a price change for the listing after `since` that asked for this very
   * price: an attempt of a price change in place on it, begun after that moment and not definitely
   * refused, whose hop asks for `priceCents`. Such a send may have landed whatever its answer said,
   * so a walk that shows that price, other than the one an earlier answer stated, is showing ours.
   * A walk at a price no later change of ours asked for is not explained by one (in-place reprice
   * plan D26; CSFloat's `repricedTo` holds the same rule). Asked only when a walk shows such a price.
   */
  priceChangeSentSince(accountId: string, listingId: string, since: string, priceCents: number): boolean {
    return this.sqlite.prepare(`SELECT 1 FROM work_step w INDEXED BY work_step_target JOIN attempt t ON t.action_id=w.action_id
      WHERE w.account_id=? AND w.kind='EDIT_PRICE' AND w.target_id=? AND json_extract(w.params_json,'$.priceReceiveCents')=?
        AND t.started_at>? AND IFNULL(t.outcome,'')<>'DEFINITIVELY_REJECTED' LIMIT 1`)
      .get(accountId, listingId, priceCents, since) !== undefined;
  }

  /** When a walk of the book began and when the complete walk before it did, read from the record. */
  steamWalkTimes(accountId: string, observationId: number): SteamWalkTimes {
    const walk = this.db.observation(accountId, observationId);
    const previous = this.db.previousCompleteObservation(accountId, 'steam-market', observationId);
    return { startedAt: walk?.started_at ?? '', finishedAt: walk?.finished_at ?? walk?.started_at ?? '', previousStartedAt: previous?.started_at ?? null };
  }

  /**
   * The price a venue answer stated for a listing, with when it said so and the cooldown that
   * answer starts: the row's seller price, a buyer price by the fee rule until the next walk
   * reads Steam's own, the time that keeps a walk begun before the answer from undoing it, and
   * the stated price the first walk begun after it is compared with. In the caller's transaction,
   * with the action it settles.
   */
  stateSteamPrice(accountId: string, listingId: string, price: { receiveCents: number; buyerCents: number }, statedAt: string, readyAt: string): void {
    const row = this.steamListing(accountId, listingId);
    if (!row) return;
    this.sqlite.prepare(`UPDATE venue_order SET price_cents=? WHERE account_id=? AND order_id=?`).run(price.receiveCents, accountId, row.order_id);
    this.sqlite.prepare(`UPDATE steam_order SET buyer_price_cents=?, price_stated_at=?, price_stated_cents=?, reprice_ready_at=? WHERE account_id=? AND order_id=?`)
      .run(price.buyerCents, statedAt, price.receiveCents, readyAt, accountId, row.order_id);
    this.db.touch(accountId, 'venue_order');
  }

  /** When Steam's cooldown on a listing's price ends, from a change the engine timed or the wait Steam named: it replaces whatever is held. */
  setRepriceReadyAt(accountId: string, listingId: string, readyAt: string): void {
    const row = this.steamListing(accountId, listingId);
    if (!row) return;
    this.sqlite.prepare(`UPDATE steam_order SET reprice_ready_at=? WHERE account_id=? AND order_id=?`).run(readyAt, accountId, row.order_id);
    this.db.touch(accountId, 'venue_order');
  }

  /** The order an attempt of ours created, through `order_attempt`. */
  byAction(accountId: string, actionId: string): VenueOrderRow | undefined {
    return this.sqlite.prepare(`SELECT * FROM venue_order WHERE account_id=? AND action_id=?`).get(accountId, actionId) as VenueOrderRow | undefined;
  }

  /** A Steam buy order by Steam's id. */
  steamBuyOrder(accountId: string, buyOrderId: string): VenueOrderRow | undefined {
    return this.sqlite.prepare(`SELECT * FROM venue_order WHERE account_id=? AND venue='steam' AND side='BUY' AND venue_order_id=?`)
      .get(accountId, buyOrderId) as VenueOrderRow | undefined;
  }

  /** Every Steam buy order a walk has shown, open or ended, oldest first. */
  steamBuyOrders(accountId: string): VenueOrderRow[] {
    return this.sqlite.prepare(`SELECT * FROM venue_order WHERE account_id=? AND venue='steam' AND side='BUY' AND venue_order_id IS NOT NULL ORDER BY opened_at, order_id`)
      .all(accountId) as VenueOrderRow[];
  }

  /**
   * How many Steam buy orders stand on the account: every order a walk showed and nothing has
   * ended, ours and anyone else's, and every create of ours still in flight. What an open-order
   * cap counts (BUY-11): Steam counts the person's own orders too.
   */
  countStandingSteamBuyOrders(accountId: string): number {
    return (this.sqlite.prepare(`SELECT COUNT(*) AS n FROM venue_order WHERE account_id=? AND venue='steam' AND side='BUY' AND state NOT LIKE 'ENDED_%'`)
      .get(accountId) as { n: number }).n;
  }

  /**
   * The dearest unit price of a Steam buy order standing on the account, ours or anyone else's
   * (every order a walk showed that nothing has ended, and every create of ours still in flight),
   * above `aboveCents` and at most `atMostCents`, with units left to buy; null when there is none.
   */
  dearestStandingSteamBuyUnitCents(accountId: string, aboveCents: number, atMostCents: number): number | null {
    return (this.sqlite.prepare(`SELECT MAX(price_cents) AS unit FROM venue_order WHERE account_id=? AND venue='steam' AND side='BUY' AND state NOT LIKE 'ENDED_%'
      AND price_cents > ? AND price_cents <= ? AND quantity - COALESCE(filled, 0) > 0`)
      .get(accountId, aboveCents, atMostCents) as { unit: number | null }).unit;
  }

  /** The Steam buy orders still open: shown by a walk and not ended by a walk or a status read. */
  openSteamBuyOrders(accountId: string): VenueOrderRow[] {
    return this.sqlite.prepare(`SELECT * FROM venue_order WHERE account_id=? AND venue='steam' AND side='BUY' AND first_seen_obs IS NOT NULL
      AND state NOT LIKE 'ENDED_%' ORDER BY opened_at, order_id`).all(accountId) as VenueOrderRow[];
  }

  /**
   * Our own buy order, written as the request is admitted: `SUBMITTED` until a walk shows an
   * order with its terms and binds it. The price is the limit for one unit, which is what the book
   * reports and what a fill is attributed against.
   */
  openBuy(action: ActionRow, request: { marketHashName: string; priceTotalCents: number; quantity: number }, now: string): string {
    const existing = this.byAction(action.account_id, action.id);
    if (existing) return existing.order_id;
    this.sqlite.prepare(`INSERT INTO venue_order(account_id, order_id, venue, side, hash_name, price_cents, quantity, filled, opened_at, action_id, state, confidence)
      VALUES (?, ?, 'steam', 'BUY', ?, ?, ?, 0, ?, ?, 'SUBMITTED', 'unknown')`)
      .run(action.account_id, action.id, request.marketHashName, Math.floor(request.priceTotalCents / request.quantity), request.quantity, now, action.id);
    this.db.touch(action.account_id, 'venue_order');
    return action.id;
  }

  /**
   * The open Steam buy orders a walk that saw `seenIds` no longer shows and whose book count left
   * units to buy: the ones only Steam's per-order counter can explain. An order that fills its last
   * unit leaves the book, so its absence looks exactly like a cancellation (standing buy orders
   * plan D8). Asked before the walk's transaction, never inside it (rule 6).
   */
  buyOrdersMissingFrom(accountId: string, seenIds: ReadonlySet<string>): VenueOrderRow[] {
    return this.openSteamBuyOrders(accountId).filter((row) => !seenIds.has(row.venue_order_id!) && row.filled < row.quantity);
  }

  /**
   * One complete market walk's buy orders, written in the caller's transaction. An order seen is
   * bound by Steam's id, else to the one unseen request of ours with its terms when no other
   * unknown order on the book shares them, else adopted as the account owner's own, with Steam's
   * id for its order id.
   *
   * An order no longer shown is gone (`gone_obs`, the first walk that did not show it) and is
   * explained by Steam's own counter when the walk could read it (`statuses`): bought out is
   * filled, closed with units left is cancelled — by us when a cancel of ours names it, else at the
   * venue — and still active keeps it open, because the counter outranks a book that left it out.
   * Unread, it is `UNEXPLAINED`, its money still held, and the next walk asks again; after
   * `UNEXPLAINED_BUY_ORDER_MS` it is ended on the book alone, provisionally. An order whose book
   * count already reached its quantity needs no read: it is filled.
   */
  observeSteamBuyOrders(accountId: string, observationId: number, seen: readonly MarketBuyOrder[], now: string, statuses: VanishedStatuses = new Map()): void {
    const seenIds = new Set(seen.map((order) => order.buyOrderId));
    // Rows this walk changed (an ending is counted by `end`, which counts itself).
    let changed = 0;
    for (const row of this.openSteamBuyOrders(accountId)) {
      if (seenIds.has(row.venue_order_id!)) continue;
      const status = statuses.get(row.venue_order_id!);
      if (row.filled < row.quantity && status?.active === true) {
        this.sqlite.prepare(`UPDATE venue_order SET filled=MAX(filled, ?) WHERE account_id=? AND order_id=?`).run(status.purchased, accountId, row.order_id);
        if (status.purchased > row.filled) changed += 1;
        continue;
      }
      const goneObs = row.gone_obs ?? observationId;
      this.sqlite.prepare(`UPDATE venue_order SET gone_obs=? WHERE account_id=? AND order_id=?`).run(goneObs, accountId, row.order_id);
      if (row.gone_obs === null) changed += 1;
      const gone = { ...row, gone_obs: goneObs };
      if (row.filled >= row.quantity) {
        this.endSteamBuyOrder(accountId, gone, row.filled, observationId, now, 'book');
        continue;
      }
      if (status) {
        const filled = Math.max(row.filled, status.purchased);
        this.sqlite.prepare(`UPDATE venue_order SET filled=? WHERE account_id=? AND order_id=?`).run(filled, accountId, row.order_id);
        this.endSteamBuyOrder(accountId, gone, filled, observationId, now, 'counter');
        continue;
      }
      const since = this.db.observation(accountId, goneObs)?.finished_at ?? now;
      if (Date.parse(now) - Date.parse(since) >= UNEXPLAINED_BUY_ORDER_MS) {
        this.endSteamBuyOrder(accountId, gone, row.filled, observationId, now, 'book');
      } else if (row.state !== 'UNEXPLAINED') {
        this.sqlite.prepare(`UPDATE venue_order SET state='UNEXPLAINED', confidence='unknown' WHERE account_id=? AND order_id=?`).run(accountId, row.order_id);
        changed += 1;
      }
    }
    const unknown = seen.filter((order) => !this.byVenueId(accountId, 'steam', order.buyOrderId));
    const terms = (order: MarketBuyOrder): string => `${order.hashName}\u0000${order.priceCents}\u0000${order.quantity}`;
    const sharedTerms = new Set([...unknown].map(terms).filter((key, index, keys) => keys.indexOf(key) !== index));
    for (const order of seen) {
      const filled = order.quantity - order.quantityRemaining;
      const existing = this.byVenueId(accountId, 'steam', order.buyOrderId);
      // An order the record already states as the book showed it is only seen again: it names this walk.
      if (existing && this.steamBuyOrderUnchanged(existing, order)) {
        this.sawOrder(accountId, existing.order_id, observationId);
        continue;
      }
      changed += 1;
      const own = existing ?? (sharedTerms.has(terms(order)) ? undefined : this.unseenOwnBuy(accountId, order));
      if (own) {
        this.sqlite.prepare(`UPDATE venue_order SET venue_order_id=?, hash_name=?, price_cents=?, quantity=?, filled=?, state='OPEN', confidence='proven',
            first_seen_obs=COALESCE(first_seen_obs, ?), last_seen_obs=?, gone_obs=NULL, ended_at=NULL, end_reason=NULL, end_evidence=NULL
          WHERE account_id=? AND order_id=?`)
          .run(order.buyOrderId, order.hashName, order.priceCents, order.quantity, filled, observationId, observationId, accountId, own.order_id);
      } else {
        this.sqlite.prepare(`INSERT INTO venue_order(account_id, order_id, venue, side, hash_name, venue_order_id, price_cents, quantity, filled,
            state, confidence, opened_at, first_seen_obs, last_seen_obs)
          VALUES (?, ?, 'steam', 'BUY', ?, ?, ?, ?, ?, 'OPEN', 'proven', ?, ?, ?)`)
          .run(accountId, order.buyOrderId, order.hashName, order.buyOrderId, order.priceCents, order.quantity, filled, now, observationId, observationId);
      }
    }
    if (changed > 0) this.db.touch(accountId, 'venue_order', changed);
    else this.db.saw(accountId, 'venue_order');
  }

  /**
   * A complete market walk showed an order as the record states it: it names the walk (`last_seen_obs`), which a
   * create's proof, a delist's and a confirmation's read as "the latest walk showed it" (`surfaces/market.ts`
   * `reconcile`, `db/confirmations.ts`), and the listings page shows as `observedAt`. No revision moves.
   */
  sawOrder(accountId: string, orderId: string, observationId: number): void {
    this.sqlite.prepare('UPDATE venue_order SET last_seen_obs=? WHERE account_id=? AND order_id=?').run(observationId, accountId, orderId);
  }

  /**
   * Whether a complete market walk's read of a buy order the record already knows by Steam's id changes nothing it
   * holds: its terms, its count, and an open order on the book. Never `last_seen_obs`. Public beside
   * `steamListingUnchanged`.
   */
  steamBuyOrderUnchanged(existing: VenueOrderRow, order: MarketBuyOrder): boolean {
    return existing.first_seen_obs !== null && existing.gone_obs === null && existing.state === 'OPEN' && existing.confidence === 'proven'
      && existing.hash_name === order.hashName && existing.price_cents === order.priceCents && existing.quantity === order.quantity
      && existing.filled === order.quantity - order.quantityRemaining && existing.ended_at === null && existing.end_reason === null && existing.end_evidence === null;
  }

  /** What `getbuyorderstatus` said about one order: its count so far, and whether Steam still holds it open. */
  recordSteamBuyOrderStatus(accountId: string, order: VenueOrderRow, status: { active: boolean; purchased: number }, observationId: number, now: string): void {
    this.sqlite.prepare(`UPDATE venue_order SET filled=? WHERE account_id=? AND order_id=?`).run(status.purchased, accountId, order.order_id);
    if (!status.active && !order.state.startsWith('ENDED_')) this.endSteamBuyOrder(accountId, order, status.purchased, observationId, now, 'counter');
    this.db.touch(accountId, 'venue_order');
  }

  /**
   * How a buy order ended, graded by what said so: Steam's per-order counter (`counter`) proves a
   * fill or a close, while the book alone (`book`) proves a fill only when its own count said every
   * unit was bought, and a close only provisionally.
   */
  private endSteamBuyOrder(accountId: string, order: VenueOrderRow, filled: number, evidence: number, now: string, basis: 'counter' | 'book'): void {
    const cancelled = this.sqlite.prepare(`SELECT 1 FROM action a JOIN attempt t ON t.action_id=a.id
      WHERE a.account_id=? AND a.kind='CANCEL_BUY_ORDER' AND json_extract(a.params_json,'$.buyOrderId')=? LIMIT 1`).get(accountId, order.venue_order_id);
    const told = basis === 'counter';
    const ending: OrderEnding = filled >= order.quantity
      ? { orderId: order.order_id, state: 'ENDED_FILLED', confidence: 'proven', reason: told ? 'Steam reports every unit bought' : 'The book reports every unit bought', evidence }
      : cancelled
        ? { orderId: order.order_id, state: 'ENDED_CANCELLED_BY_US', confidence: told ? 'proven' : 'probable',
          reason: told ? 'Steam reports it closed after a cancel of ours' : 'Gone from the book after a cancel of ours; Steam never said how it ended', evidence }
        : { orderId: order.order_id, state: 'ENDED_CANCELLED_EXTERNALLY', confidence: 'probable',
          reason: told ? 'Steam reports it closed with units left to buy, and no cancel of ours names it' : 'Gone from the book with units left to buy; cancellation is provisional', evidence };
    this.end(accountId, ending, now);
    // An order no longer open commits nothing more: what a fill spent is gone, the rest returns.
    // A fill this walk or poll saw was posted before this ending, so the remainder is current.
    if (order.venue_order_id) new LedgerStore(this.db).settleBuyOrderReservation(accountId, order.venue_order_id);
  }

  /** The one unseen request of ours with these terms, or none when there is not exactly one. */
  private unseenOwnBuy(accountId: string, order: MarketBuyOrder): VenueOrderRow | undefined {
    const candidates = this.sqlite.prepare(`SELECT * FROM venue_order WHERE account_id=? AND venue='steam' AND side='BUY' AND venue_order_id IS NULL
      AND state='SUBMITTED' AND hash_name=? AND price_cents=? AND quantity=?`).all(accountId, order.hashName, order.priceCents, order.quantity) as VenueOrderRow[];
    return candidates.length === 1 ? candidates[0] : undefined;
  }

  /** The one order of ours on a venue that sent this asset and no walk has yet placed; none when there is not exactly one. */
  private unseenOwnOrder(accountId: string, venue: OrderVenue, assetId: string): VenueOrderRow | undefined {
    const candidates = this.sqlite.prepare(`SELECT * FROM venue_order WHERE account_id=? AND venue=? AND side='SELL' AND venue_order_id IS NULL AND asset_id=?`)
      .all(accountId, venue, assetId) as VenueOrderRow[];
    return candidates.length === 1 ? candidates[0] : undefined;
  }
}
