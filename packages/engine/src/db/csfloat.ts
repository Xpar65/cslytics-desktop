import { CSFLOAT_CURRENCY, type CsfloatBuyOrder, type CsfloatListing, type CsfloatListingItem, type CsfloatStatedListing, type CsfloatTrade } from '@cslytics/ports';
import type { EngineDatabase, ObservationRow } from './database.js';
import { MarketplaceStore } from './marketplace.js';
import { isSettled, type WorkStepRow } from './work.js';
import type { OrderConfidence, OrderState } from './alphabets.js';
import type { VenueOrderRow } from './orders.js';
// The bound and the event a reprice's answer shares with Steam's price change in place.
import { CSFLOAT_ANSWER_GUARD_MS, PRICE_ANSWER_CONTRADICTED } from '../kernel/price-answer.js';

/**
 * CSFloat prices in US dollars, stored as Steam's `ECurrencyCode` (`CSFLOAT_CURRENCY`, from the one
 * currency table in `@cslytics/ports`) so one currency vocabulary covers both venues and the host
 * needs one formatter rather than one per venue.
 */
export { CSFLOAT_CURRENCY };

/** The surface one CSFloat listing is observed on, by its own read and by a reprice's answer alike. */
export const CSFLOAT_LISTING_SURFACE = 'csfloat-listing';

/**
 * Whether an observation of one listing is a reprice's answer and not a read of the listing
 * (reprice settles on its answer plan D2): it is on the listing's surface, complete, and walked
 * no page, because no read was made for it. A read of a listing walks one.
 */
export function isAnswerObservation(observation: Pick<ObservationRow, 'surface' | 'complete' | 'pages_walked'> | undefined): boolean {
  return observation !== undefined && observation.surface === CSFLOAT_LISTING_SURFACE && observation.complete === 1 && observation.pages_walked === 0;
}

/** The CSFloat words for a listing that is no longer an advertisement, and no longer commits its item. */
export const CSFLOAT_ENDED_WORDS = ['delisted', 'cancelled', 'refunded'] as const;
const CSFLOAT_ENDED_SQL = "('delisted', 'cancelled', 'refunded')";

/**
 * One of the account's own CSFloat buy orders as the last complete walk of the book showed it: the
 * `BUY` row of `venue_order` joined to `csfloat_order`. `bought` is `null` when the venue did not say.
 */
export type CsfloatBuyOrderRow = { account_id: string; order_id: string; hash_name: string; price_cents: number;
  quantity: number; bought: number | null; properties_json: string | null; created_at: string | null; first_seen_obs: number; last_seen_obs: number };
/**
 * One CSFloat advertisement as the record keeps it: the `SELL` row of `venue_order` joined to
 * `csfloat_order`. `state` is the venue's own word, `observation_id` the read that last stated it.
 */
export type CsfloatContract = { account_id: string; order_id: string; listing_id: string; asset_id: string; local_id: string | null;
  state: string; price_cents: number; item_json: string; type: string; observation_id: number;
  /** When the venue says the listing was created, else when the read that first stated it finished. */
  opened_at: string | null;
  /** The stall walk that first showed it, or null for a listing no stall walk has shown. */
  first_seen_obs: number | null };
export type CsfloatTradeRow = { account_id: string; trade_id: string; listing_id: string; asset_id: string; local_id: string | null;
  state_word: string; seller_steam_id: string; data_json: string; observation_id: number; offer_id: string | null };
export type StoredCsfloatTrade = Omit<CsfloatTrade, 'tradeToken'>;

/** The command kind of a delivery, and its hops: the steps a sale to a CSFloat buyer is made of. */
/**
 * A sale the venue shows past its buyer, as SQL over a `csfloat_trade` row (aliased or not): the
 * offer accepted on Steam (3) or the verification window open. Its unit left with the buyer.
 */
export function salePastItsBuyerSql(alias = ''): string {
  const column = `${alias ? `${alias}.` : ''}data_json`;
  return `(json_extract(${column},'$.offerState')=3 OR json_extract(${column},'$.verifySaleAt') IS NOT NULL)`;
}

export const CSFLOAT_DELIVER = 'CSFLOAT_DELIVER';
export const CSFLOAT_DELIVERY_HOPS = ['CSFLOAT_ACCEPT', 'CSFLOAT_SEND', 'CSFLOAT_NOTIFY', 'CSFLOAT_CANNOT_DELIVER'] as const;
export type CsfloatDeliveryHop = (typeof CSFLOAT_DELIVERY_HOPS)[number];

/** The frozen terms of a delivery, on every hop of it alike. */
export type CsfloatDeliveryStepParams = {
  operationId: string; tradeId: string; listingId: string; assetId: string; generation: number; policyVersion: number;
};

/**
 * A delivery as one thing, read from its hops and from the venue rows those hops are about.
 *
 * The record keeps a step per hop (consolidation plan D2); what the person asks is "where is this
 * sale", and that is answered here rather than stored: the trade's own state ends it, the hop
 * with the person's attention says what it waits on, and the Steam offer the send hop put up says
 * what Steam is waiting for. `state` is in the words the work panel speaks.
 */
export type CsfloatDeliveryView = {
  id: string; account_id: string; trade_id: string; listing_id: string; local_id: string | null; asset_id: string;
  offer_id: string | null; action_id: string | null; state: string; error: string | null; updated_at: string;
};

export function csfloatDeliveryView(db: EngineDatabase, commandId: string): CsfloatDeliveryView | undefined {
  const steps = db.raw().prepare(`SELECT s.* FROM work_step s JOIN command c ON c.id=s.command_id WHERE s.command_id=? AND c.kind=? ORDER BY s.ordinal`)
    .all(commandId, CSFLOAT_DELIVER) as WorkStepRow[];
  const first = steps[0];
  if (!first) return undefined;
  const params = JSON.parse(first.params_json ?? '{}') as CsfloatDeliveryStepParams;
  const trade = db.raw().prepare('SELECT state_word AS state FROM csfloat_trade WHERE account_id=? AND trade_id=?').get(first.account_id, params.tradeId) as { state: string } | undefined;
  const send = steps.find((step) => step.kind === 'CSFLOAT_SEND');
  const decision = steps.find((step) => step.kind === 'CSFLOAT_CANNOT_DELIVER');
  const failed = [...steps].reverse().find((step) => step.state === 'FAILED');
  // The hop with the person's attention: a decision they made, a hop that failed, the send while
  // the sale is open, else whatever happened last.
  const current = decision && (!isSettled(decision) || decision.state === 'FAILED') ? decision
    : failed ?? (send && !isSettled(send) ? send : steps[steps.length - 1]!);
  const base = {
    id: commandId, account_id: first.account_id, trade_id: params.tradeId, listing_id: params.listingId, local_id: first.local_id,
    asset_id: params.assetId, offer_id: send?.offer_id ?? null, action_id: current.action_id,
    updated_at: steps.map((step) => step.updated_at).sort().at(-1)!
  };
  if (trade?.state === 'verified') return { ...base, state: 'DONE', error: null };
  if (trade && ['failed', 'cancelled'].includes(trade.state)) {
    const row = new CsfloatStore(db).trade(first.account_id, params.tradeId);
    const reversed = row && new CsfloatStore(db).saleEnding(first.account_id, row) === 'reversed';
    return { ...base, state: 'CANCELLED', error: reversed ? 'Reversed: Steam returned the item and CSFloat refunded the buyer' : `CSFloat trade ${trade.state}` };
  }
  if (current.state === 'FAILED') return { ...base, state: 'BLOCKED', error: current.reason };
  if (current.state === 'QUEUED') return { ...base, state: current.reason ? 'BLOCKED' : 'QUEUED', error: current.reason };
  if (current.state === 'SENT') return { ...base, state: 'RUNNING', error: null };
  if (current.state === 'RETRYING') return { ...base, state: 'RETRYING', error: current.reason };
  if (current.state === 'AWAITING_OBSERVATION') {
    const offer = current.kind === 'CSFLOAT_SEND' && current.offer_id
      ? db.raw().prepare('SELECT state_code FROM trade_offer WHERE account_id=? AND offer_id=?').get(first.account_id, current.offer_id) as { state_code: number } | undefined
      : undefined;
    const state = !offer ? 'AWAITING_OBSERVATION' : offer.state_code === 9 ? 'AWAITING_CONFIRMATION' : offer.state_code === 3 ? 'AWAITING_VERIFICATION' : 'AWAITING_BUYER';
    return { ...base, state, error: current.reason };
  }
  // Every hop settled and the venue has not ended the sale: the next hop has not been reached.
  return { ...base, state: 'QUEUED', error: null };
}

const CONTRACT_SELECT = `SELECT v.account_id, v.order_id, v.venue_order_id AS listing_id, v.asset_id, v.local_id, s.state_word AS state,
    v.price_cents, s.item_json, s.type, s.observation_id, v.opened_at, v.first_seen_obs
  FROM venue_order v JOIN csfloat_order s ON s.account_id=v.account_id AND s.order_id=v.order_id`;
const BUY_ORDER_SELECT = `SELECT v.account_id, v.order_id, v.hash_name, v.price_cents, v.quantity, v.filled AS bought, s.properties_json, s.created_at,
    v.first_seen_obs, v.last_seen_obs
  FROM venue_order v JOIN csfloat_order s ON s.account_id=v.account_id AND s.order_id=v.order_id`;
/**
 * A CSFloat row the last complete walk of its book showed: the one book that confers authority over a listing (`inStall`,
 * edit admission). Over a `venue_order` aliased `v`; `csfloat.page` asks it of its listings book too.
 */
export const CSFLOAT_IN_BOOK_SQL = 'v.first_seen_obs IS NOT NULL AND v.gone_obs IS NULL';
const IN_BOOK = CSFLOAT_IN_BOOK_SQL;
/** A trade as `csfloat_trade.data_json` keeps it: the venue's fields, less the buyer's token and the listing's raw body. */
function storedTradeJson(trade: CsfloatTrade): string {
  const { tradeToken: _token, listing, ...fields } = trade;
  const safe: StoredCsfloatTrade = { ...fields, listing: { ...listing, raw: null } };
  return JSON.stringify(safe);
}
/**
 * What `tradeUnchanged` compares a read against, one primary-key lookup a trade: the stored trade and the listing it
 * carries as the record states it. Registered in `tests/unit/query-plans.registry.ts`, word for word.
 */
const STORED_TRADE_SQL = `SELECT t.state_word, t.offer_id, t.local_id, t.data_json, v.state AS contract_state, v.price_cents AS contract_price, x.state_word AS contract_word
  FROM csfloat_trade t LEFT JOIN venue_order v ON v.account_id=t.account_id AND v.order_id=t.listing_id AND v.venue='csfloat' AND v.side='SELL'
  LEFT JOIN csfloat_order x ON x.account_id=t.account_id AND x.order_id=t.listing_id
  WHERE t.account_id=? AND t.trade_id=?`;
type StoredTradeCheck = { state_word: string; offer_id: string | null; local_id: string | null; data_json: string;
  contract_state: string | null; contract_price: number | null; contract_word: string | null };
/**
 * What `contractUnchanged` compares a stall walk's read of a listing against, one primary-key lookup a listing: the
 * parent row, its book marks and its satellite. Registered in `tests/unit/query-plans.registry.ts`, word for word.
 */
const STORED_CONTRACT_SQL = `SELECT v.local_id, v.asset_id, v.hash_name, v.price_cents, v.state, v.confidence, v.ended_at, v.end_reason, v.end_evidence,
    v.first_seen_obs, v.gone_obs, x.type, x.state_word, x.item_json, x.created_at
  FROM venue_order v JOIN csfloat_order x ON x.account_id=v.account_id AND x.order_id=v.order_id
  WHERE v.account_id=? AND v.order_id=? AND v.venue='csfloat' AND v.side='SELL'`;
/** What `buyOrderUnchanged` compares a buy-order walk's read against, one primary-key lookup an order. Registered word for word. */
const STORED_BUY_ORDER_SQL = `SELECT v.hash_name, v.price_cents, v.quantity, v.filled, v.state, v.confidence, v.ended_at, v.end_reason, v.end_evidence,
    v.first_seen_obs, v.gone_obs, s.properties_json, s.created_at
  FROM venue_order v JOIN csfloat_order s ON s.account_id=v.account_id AND s.order_id=v.order_id
  WHERE v.account_id=? AND v.order_id=? AND v.venue='csfloat' AND v.side='BUY'`;
type StoredBuyOrder = { hash_name: string | null; price_cents: number | null; quantity: number; filled: number | null; state: string; confidence: string;
  ended_at: string | null; end_reason: string | null; end_evidence: number | null; first_seen_obs: number | null; gone_obs: number | null;
  properties_json: string | null; created_at: string | null };
type StoredContract = { local_id: string | null; asset_id: string | null; hash_name: string | null; price_cents: number | null; state: string; confidence: string;
  ended_at: string | null; end_reason: string | null; end_evidence: number | null; first_seen_obs: number | null; gone_obs: number | null;
  type: string; state_word: string; item_json: string; created_at: string | null };

/**
 * The CSFloat side of the one order table (consolidation plan D4): every advertisement and buy
 * order of the account as `venue_order` rows with `csfloat_order` beside them, written here and
 * nowhere else. A listing's row is written by whichever observation last stated it — the stall
 * walk, its own read, a trade that carries it, or the answer to a reprice of it (`recordAnswer`) —
 * and the venue's word is kept beside the parent's state; only the stall walk, the one complete
 * book, says what is still on the book (`first_seen_obs`, `last_seen_obs`, `gone_obs`). A buy
 * order's row is the walk's alone.
 */
/** A connection whose walks still count: connected, or throttled, which is the absence of an answer and never a verdict on the key (CSF-21). */
function walksStand(status: string | undefined): boolean {
  return status === 'CONNECTED' || status === 'THROTTLED';
}

export class CsfloatStore {
  constructor(readonly db: EngineDatabase) {}
  /** The duplicate-protection switch: this desktop's preference, held by the engine and persisted nowhere in the record (D13). */
  policy(): { preventDuplicates: boolean; version: number } { return this.db.marketplaceProtection(); }
  setPolicy(enabled: boolean): void { this.db.setMarketplaceProtection(enabled); }
  /**
   * The latest walk of a surface, if it is complete, of the current connection and inside its window.
   * A connection that reads THROTTLED keeps its walks: a refused status read says nothing about a
   * complete walk of the stall or the trades a minute old, and on 2026-11-12 it refused every
   * delivery "Refresh CSFloat listings before using this item" for an hour (CSF-SEND-20).
   */
  fresh(accountId: string, surface: string, now: string, maxAgeMs = 300_000): ObservationRow | undefined {
    const connection = new MarketplaceStore(this.db).connection(accountId,'csfloat');
    const obs = this.db.latestObservation(accountId,surface);
    const age = obs ? Date.parse(now)-Date.parse(obs.started_at) : NaN;
    return connection !== undefined && walksStand(connection.status) && obs?.complete && !obs.error && obs.generation === connection.generation
      && age >= 0 && age <= maxAgeMs ? obs : undefined;
  }
  /**
   * `fresh`, judged on the latest *complete* walk rather than the latest walk: a failed read after a
   * complete one leaves what the complete one said standing, inside its window.
   */
  freshComplete(accountId: string, surface: string, now: string, maxAgeMs: number): ObservationRow | undefined {
    const connection = new MarketplaceStore(this.db).connection(accountId,'csfloat');
    const obs = this.db.latestCompleteObservation(accountId,surface);
    const age = obs ? Date.parse(now)-Date.parse(obs.started_at) : NaN;
    return connection !== undefined && walksStand(connection.status) && obs && obs.generation === connection.generation && age >= 0 && age <= maxAgeMs ? obs : undefined;
  }
  /**
   * Exact attributes establish identity; an asset id alone never repairs a contradictory tuple.
   *
   * A unit with no paint tuple on either side — an agent, a sticker, a patch, a pin, a charm, a
   * music kit — has nothing an asset id could contradict, and the asset id names the holding
   * (rule 3), so it is the row under that id. Neither kind nor quality is compared for one: CSFloat
   * sends no `quality` on any of them, and files every music kit under its own def 58 — the Void kit,
   * def 1314 here, is `def_index` 58 there (the storage test account's read of 2026-09-22;
   * `fixtures/csfloat/INDEX.md`). Asking for either made every one of them unresolved, so none
   * could be listed.
   *
   * When the tuple matches several rows, the asset id picks among them (delivery retries plan D7):
   * a skin that left and came back under a new id is two holdings with one fingerprint, the old
   * row MISSING under the id it was seen under, and CSFloat's item names which. MISSING rows stay in
   * the match on purpose: a verified old sale legitimately names the holding that left.
   */
  associate(accountId: string, item: CsfloatListingItem): string | null {
    if (item.paintIndex !== undefined && item.floatValue !== undefined && item.paintSeed !== undefined && item.quality !== undefined) {
      const rows = this.db.statement(`SELECT local_id, asset_id FROM item WHERE account_id=? AND def_index=? AND paint_index=? AND paint_wear=? AND paint_seed=? AND quality=?`)
        .all(accountId,item.defIndex,item.paintIndex,item.floatValue,item.paintSeed,item.quality) as Array<{ local_id: string; asset_id: string | null }>;
      if (rows.length === 1) return rows[0]!.local_id;
      if (rows.length > 1) {
        const named = rows.filter((row) => row.asset_id === item.assetId);
        return named.length === 1 ? named[0]!.local_id : null;
      }
    }
    const unit = this.db.itemByAssetId(accountId,item.assetId);
    if (!unit) return null;
    if (unit.paint_index === null && item.paintIndex === undefined && item.floatValue === undefined) return unit.local_id;
    // A skin CSFloat sent without its whole tuple: the row under the asset id, if it is the same kind.
    return unit.def_index === item.defIndex && item.quality !== undefined && unit.quality === item.quality ? unit.local_id : null;
  }

  /**
   * What the venue's word for a listing means in the one alphabet. `listed` is open; `sold` is a
   * fill the venue itself reports; `delisted` and `cancelled` are a cancel, ours when a cancel hop
   * of ours was sent for it; `refunded` is a sale the venue voided. A word this app has never
   * seen ends nothing and is kept beside the row for a person to read.
   */
  private listingState(accountId: string, listingId: string, word: string): { state: OrderState; confidence: OrderConfidence } {
    if (word === 'listed') return { state: 'OPEN', confidence: 'proven' };
    if (word === 'sold') return { state: 'ENDED_FILLED', confidence: 'proven' };
    if (word === 'refunded') return { state: 'ENDED_VOIDED_BY_VENUE', confidence: 'proven' };
    if (word === 'delisted' || word === 'cancelled') {
      const ours = this.db.raw().prepare(`SELECT 1 FROM work_step WHERE account_id=? AND kind='CSFLOAT_CANCEL' AND target_id=? AND action_id IS NOT NULL LIMIT 1`).get(accountId, listingId);
      return { state: ours ? 'ENDED_CANCELLED_BY_US' : 'ENDED_CANCELLED_EXTERNALLY', confidence: 'proven' };
    }
    return { state: 'UNEXPLAINED', confidence: 'unknown' };
  }

  /**
   * The last answer that settled a reprice of this listing, and when it returned, whether or not it
   * is still the newest word on the listing: a read that began before that moment may have read the
   * listing before the change, whatever has been published since. Found from the listing's reprice
   * hops (`work_step_target`): a hop its answer settled, done or ended by a sale in the same call,
   * names the answer's observation. Undefined for a listing no answer has settled a reprice of.
   * Asked for every listing a read shows up.
   */
  private lastAnswer(accountId: string, listingId: string): { observation_id: number; returned_at: string } | undefined {
    return this.db.statement(`SELECT o.id AS observation_id, o.finished_at AS returned_at
      FROM work_step w INDEXED BY work_step_target JOIN observation o ON o.id=w.observation_id
      WHERE w.account_id=? AND w.kind='CSFLOAT_REPRICE' AND w.target_id=? AND o.surface='${CSFLOAT_LISTING_SURFACE}' AND o.complete=1 AND o.pages_walked=0
      ORDER BY o.id DESC LIMIT 1`).get(accountId, listingId) as { observation_id: number; returned_at: string } | undefined;
  }

  /**
   * What a reprice's answer last stated about a listing, while that answer is still the newest
   * word on it: the answer's observation, and the price and state it stated. Undefined once any
   * read has restated the listing, and for a listing no answer stated. One row by three primary
   * keys, asked only of a listing an answer has settled a reprice of.
   */
  private answerStanding(accountId: string, listingId: string): { observation_id: number; price_cents: number; state: string } | undefined {
    return this.db.statement(`SELECT o.id AS observation_id, v.price_cents, s.state_word AS state
      FROM csfloat_order s JOIN observation o ON o.id=s.observation_id JOIN venue_order v ON v.account_id=s.account_id AND v.order_id=s.order_id
      WHERE s.account_id=? AND s.order_id=? AND o.surface='${CSFLOAT_LISTING_SURFACE}' AND o.complete=1 AND o.pages_walked=0`)
      .get(accountId, listingId) as { observation_id: number; price_cents: number; state: string } | undefined;
  }

  /**
   * Whether a read's price is one a reprice of ours asked for after the answer was recorded: then
   * the read is that reprice's proof, this app's own change, and no contradiction of the answer.
   * The reprice is any of this listing's whose attempt began after the answer and was not refused:
   * one whose answer was lost, or is still out, may have landed, and a refused one changed nothing.
   * An attempt keeps the newest observation the record held when it began (`attemptWatermark`), so
   * "after the answer" is read from the record's own order and not from a clock. Asked only when a
   * read disagrees with a standing answer.
   */
  private repricedTo(accountId: string, listingId: string, priceCents: number, answerObservationId: number): boolean {
    return this.db.statement(`SELECT 1 FROM work_step w INDEXED BY work_step_target JOIN attempt t ON t.action_id=w.action_id
      WHERE w.account_id=? AND w.kind='CSFLOAT_REPRICE' AND w.target_id=? AND json_extract(w.params_json,'$.priceCents')=?
        AND (t.outcome IS NULL OR t.outcome<>'DEFINITIVELY_REJECTED') AND CAST(json_extract(t.request_ref,'$.observationWatermark') AS INTEGER)>=? LIMIT 1`)
      .get(accountId, listingId, priceCents, answerObservationId) !== undefined;
  }

  /**
   * A reprice's answer recorded as an observation of its listing, the way the listing's own read
   * is: an observation on the listing's surface and scope, and the listing published under it. It
   * began when the request went out and finished when the answer returned, which are the bounds of
   * the moment it describes, and it walked no page (`isAnswerObservation`).
   *
   * The answer states the listing's price and state. Its item, its type and when it was created
   * are restated as the record already holds them: none of them changes with a price, and the
   * record held them before the reprice was admitted. A listing the record does not hold is not
   * recorded, and `null` says so. The caller's transaction holds both writes.
   */
  recordAnswer(accountId: string, stated: CsfloatStatedListing, generation: number, sentAt: string, returnedAt: string): number | null {
    const held = this.contract(accountId, stated.listingId);
    if (!held) return null;
    const observationId = this.db.insertObservation({ accountId, surface: CSFLOAT_LISTING_SURFACE, scopeKind: 'item', scopeId: stated.listingId,
      generation, startedAt: sentAt, finishedAt: returnedAt, complete: true, pagesWalked: 0 });
    this.publishContract(accountId, { listingId: stated.listingId, createdAt: '', type: held.type, state: stated.state, priceCents: stated.priceCents,
      item: JSON.parse(held.item_json) as CsfloatListingItem, raw: null }, observationId);
    return observationId;
  }

  /**
   * One listing as a read stated it: the parent's binding re-derived from the venue's item, its
   * state from the venue's word, the venue's own body beside it. What is on the book is not this
   * read's to say unless it is the stall walk (`observeStall`).
   *
   * A reprice's answer states the listing too (`recordAnswer`), and two rules hold between it and
   * the reads around it.
   *
   * A read that began at or before the moment the last answer that settled a reprice of the listing
   * returned (`lastAnswer`) may have read the listing before the change, so when it shows the
   * listing up it does not restate it: a stall walk in flight during a reprice would otherwise put
   * the old price back, or show as up a listing the reprice sold. That moment counts whether or not
   * the answer is still the newest word on the listing: a read is no newer for being published
   * after a fresher one. A read that shows the listing sold, delisted or refunded is recorded
   * whenever it began, because a listing the venue ended must never be left looking up, and a
   * trade a walk brings back is recorded with it (`publishTrade`). The rule reaches back
   * `CSFLOAT_ANSWER_GUARD_MS` and no further.
   *
   * The first read begun after the answer restates the listing as any read does, and when it shows
   * the listing up at another price, or up at all after an answer that called it sold, it writes
   * one `price-answer-contradicted` event: the count of those is how trusting the answer is judged,
   * so it counts nothing this app did itself. A read that shows the price a later reprice of ours
   * asked for is that reprice's proof, and writes none (`repricedTo`); the answer to a later reprice
   * is neither stale nor a contradiction either: it is the newer word, and it replaces the earlier
   * answer. Returns whether the listing was restated.
   */
  publishContract(accountId: string, listing: CsfloatListing, observationId: number): boolean {
    const answer = listing.state === 'listed' ? this.lastAnswer(accountId, listing.listingId) : undefined;
    const read = answer ? this.db.observation(accountId, observationId) : undefined;
    if (answer && read && !isAnswerObservation(read)) {
      // At or before: a read begun the instant the answer returned may have been answered from before the change.
      const lead = Date.parse(answer.returned_at) - Date.parse(read.started_at);
      if (lead >= 0 && lead <= CSFLOAT_ANSWER_GUARD_MS) return false;
      const standing = this.answerStanding(accountId, listing.listingId);
      if (standing && (standing.state !== 'listed' || standing.price_cents !== listing.priceCents)
        && !this.repricedTo(accountId, listing.listingId, listing.priceCents, standing.observation_id)) {
        this.db.addEvent(accountId, PRICE_ANSWER_CONTRADICTED, { venue: 'csfloat', listingId: listing.listingId,
          statedCents: standing.price_cents, observedCents: listing.priceCents, statedState: standing.state, observedState: listing.state,
          answerObservationId: standing.observation_id, observationId }, read.finished_at);
      }
    }
    const { state, confidence } = this.listingState(accountId, listing.listingId, listing.state);
    const localId = this.associate(accountId, listing.item);
    const ended = state.startsWith('ENDED_');
    // A listing ends once: when a read first shows it ended, that read's time and that read. A later read of an
    // ended listing (every walk that writes its sale) moves neither, and one that states another ending (a sale
    // refunded) records its reason and evidence and keeps the time. Every such read used to stamp the end with its
    // own time, so a listing sold in October read as ended on the day of the latest walk (2026-11-20, CSF-80).
    this.db.statement(`INSERT INTO venue_order(account_id, order_id, venue, side, local_id, asset_id, hash_name, venue_order_id, price_cents, currency,
        state, confidence, opened_at, ended_at, end_reason, end_evidence)
      VALUES (?, ?, 'csfloat', 'SELL', ?, ?, ?, ?, ?, ${CSFLOAT_CURRENCY}, ?, ?, COALESCE(NULLIF(?, ''), (SELECT finished_at FROM observation WHERE id=?)), ?, ?, ?)
      ON CONFLICT(account_id, order_id) DO UPDATE SET local_id=COALESCE(excluded.local_id, venue_order.local_id), asset_id=excluded.asset_id,
        hash_name=excluded.hash_name, price_cents=excluded.price_cents, state=excluded.state, confidence=excluded.confidence,
        ended_at=CASE WHEN excluded.ended_at IS NULL THEN NULL
          WHEN venue_order.state LIKE 'ENDED_%' AND venue_order.ended_at IS NOT NULL THEN venue_order.ended_at ELSE excluded.ended_at END,
        end_reason=CASE WHEN excluded.ended_at IS NOT NULL AND venue_order.state=excluded.state AND venue_order.ended_at IS NOT NULL
          THEN venue_order.end_reason ELSE excluded.end_reason END,
        end_evidence=CASE WHEN excluded.ended_at IS NOT NULL AND venue_order.state=excluded.state AND venue_order.ended_at IS NOT NULL
          THEN venue_order.end_evidence ELSE excluded.end_evidence END`)
      .run(accountId, listing.listingId, localId, listing.item.assetId, listing.item.marketHashName, listing.listingId, listing.priceCents,
        state, confidence, listing.createdAt, observationId,
        ended ? this.db.observation(accountId, observationId)?.finished_at ?? null : null, ended ? `CSFloat reports the listing ${listing.state}` : null, ended ? observationId : null);
    this.db.statement(`INSERT INTO csfloat_order(account_id, order_id, type, state_word, item_json, created_at, observation_id) VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(account_id, order_id) DO UPDATE SET type=excluded.type, state_word=excluded.state_word, item_json=excluded.item_json,
        created_at=COALESCE(excluded.created_at, csfloat_order.created_at), observation_id=excluded.observation_id`)
      .run(accountId, listing.listingId, listing.type, listing.state, JSON.stringify(listing.item), listing.createdAt || null, observationId);
    this.db.touch(accountId, 'venue_order');
    return true;
  }
  /**
   * One complete stall walk: every listing it showed, stated and marked on the book, and every
   * listing it no longer shows marked gone, its state left to the read that explains it (rule 5).
   * A listing whose statement is held back, because the walk began before the answer to a reprice
   * of it returned (`publishContract`), keeps its marks on the book as they were: a walk that read
   * the listing before the reprice sold it must not mark it freshly seen there.
   */
  observeStall(accountId: string, observationId: number, listings: readonly CsfloatListing[]): void {
    const seen = new Set(listings.map((listing) => listing.listingId));
    let gone = 0;
    for (const row of this.db.raw().prepare(`SELECT order_id, venue_order_id FROM venue_order v WHERE v.account_id=? AND v.venue='csfloat' AND v.side='SELL' AND ${IN_BOOK}`)
      .all(accountId) as Array<{ order_id: string; venue_order_id: string }>) {
      if (seen.has(row.venue_order_id)) continue;
      this.db.raw().prepare('UPDATE venue_order SET gone_obs=? WHERE account_id=? AND order_id=?').run(observationId, accountId, row.order_id);
      gone += 1;
    }
    // A listing the record already states as the walk read it, on the book, is only seen again: it
    // names this walk and nothing else is written. On a stall of 600 listings every walk used to
    // rewrite all 600 and move the order book's revision (measured 2026-11-20).
    let changed = gone;
    for (const listing of listings) {
      // A walk an answer holds back never names itself on the listing, even where the two agree:
      // it goes on to `publishContract`, which states nothing for it.
      if (this.contractUnchanged(accountId, listing) && !this.heldByAnswer(accountId, listing, observationId)) {
        this.sawContract(accountId, listing.listingId, observationId);
        continue;
      }
      if (!this.publishContract(accountId, listing, observationId)) continue;
      this.db.raw().prepare(`UPDATE venue_order SET first_seen_obs=COALESCE(first_seen_obs, ?), last_seen_obs=?, gone_obs=NULL WHERE account_id=? AND order_id=?`)
        .run(observationId, observationId, accountId, listing.listingId);
      changed += 1;
    }
    if (gone > 0) this.db.touch(accountId, 'venue_order', gone);
    if (changed === 0) this.db.saw(accountId, 'venue_order');
  }

  /**
   * Whether a read is one the last answer to a reprice of the listing holds back: it shows the
   * listing up and began at or before the moment that answer returned, no more than
   * `CSFLOAT_ANSWER_GUARD_MS` before it, so it may have read the listing before the change
   * (`publishContract` holds the same rule for what it states). Such a read marks nothing seen.
   */
  private heldByAnswer(accountId: string, listing: CsfloatListing, observationId: number): boolean {
    if (listing.state !== 'listed') return false;
    const answer = this.lastAnswer(accountId, listing.listingId);
    const read = answer ? this.db.observation(accountId, observationId) : undefined;
    if (!answer || !read || isAnswerObservation(read)) return false;
    const lead = Date.parse(answer.returned_at) - Date.parse(read.started_at);
    return lead >= 0 && lead <= CSFLOAT_ANSWER_GUARD_MS;
  }

  /**
   * Whether a complete stall walk's read of a listing would change nothing the record holds: it is
   * on the book already, and `publishContract` would write every column as it stands, the holding it
   * names included (an association that finds none keeps the old one, as the write does). Never the
   * walk's own marks, `last_seen_obs` and the read that last stated it, which `sawContract` moves.
   */
  contractUnchanged(accountId: string, listing: CsfloatListing): boolean {
    const stored = this.db.statement(STORED_CONTRACT_SQL).get(accountId, listing.listingId) as StoredContract | undefined;
    if (!stored || stored.first_seen_obs === null || stored.gone_obs !== null) return false;
    const { state, confidence } = this.listingState(accountId, listing.listingId, listing.state);
    const ended = state.startsWith('ENDED_');
    if (stored.state !== state || stored.confidence !== confidence || stored.asset_id !== listing.item.assetId
      || stored.hash_name !== listing.item.marketHashName || stored.price_cents !== listing.priceCents) return false;
    if (ended ? stored.ended_at === null : stored.ended_at !== null || stored.end_reason !== null || stored.end_evidence !== null) return false;
    if (stored.type !== listing.type || stored.state_word !== listing.state || stored.item_json !== JSON.stringify(listing.item)) return false;
    if (listing.createdAt && stored.created_at !== listing.createdAt) return false;
    const localId = this.associate(accountId, listing.item);
    return localId === null || localId === stored.local_id;
  }

  /**
   * A complete stall walk showed a listing as the record states it: the listing names that walk as
   * the last that showed it (`last_seen_obs`) and as the read that last stated it (`csfloat_order`
   * `observation_id`), which an edit is admitted and proved on (CSF-57). No revision moves.
   */
  sawContract(accountId: string, listingId: string, observationId: number): void {
    this.db.statement('UPDATE venue_order SET last_seen_obs=? WHERE account_id=? AND order_id=?').run(observationId, accountId, listingId);
    this.db.statement('UPDATE csfloat_order SET observation_id=? WHERE account_id=? AND order_id=?').run(observationId, accountId, listingId);
  }
  /**
   * One complete walk of the buy-order book: every order it showed, and every order it no longer
   * shows ended on what the book said, because the book is the only oracle CSFloat gives one: our
   * cancel when a cancel hop of ours was sent for it, a fill when every unit was bought, else a
   * cancel at the venue, provisionally.
   */
  observeBuyOrders(accountId: string, observationId: number, orders: readonly CsfloatBuyOrder[], now: string): void {
    const seen = new Set(orders.map((order) => order.orderId));
    const open = this.db.raw().prepare(`SELECT * FROM venue_order v WHERE v.account_id=? AND v.venue='csfloat' AND v.side='BUY' AND ${IN_BOOK}`).all(accountId) as VenueOrderRow[];
    let changed = 0;
    for (const row of open) {
      if (seen.has(row.venue_order_id!)) continue;
      changed += 1;
      const ours = this.db.raw().prepare(`SELECT 1 FROM work_step WHERE account_id=? AND kind='CSFLOAT_BUY_ORDER_CANCEL' AND target_id=? AND action_id IS NOT NULL LIMIT 1`).get(accountId, row.venue_order_id);
      const filled = row.filled !== null && row.filled >= row.quantity;
      const [state, confidence, reason]: [OrderState, OrderConfidence, string] = ours ? ['ENDED_CANCELLED_BY_US', 'proven', 'Gone from the book after a cancel of ours']
        : filled ? ['ENDED_FILLED', 'proven', 'The book reports every unit bought']
          : ['ENDED_CANCELLED_EXTERNALLY', 'probable', 'Gone from the book with units left to buy; cancellation is provisional'];
      this.db.raw().prepare(`UPDATE venue_order SET gone_obs=?, state=?, confidence=?, end_reason=?, end_evidence=?, ended_at=? WHERE account_id=? AND order_id=?`)
        .run(observationId, state, confidence, reason, observationId, now, accountId, row.order_id);
    }
    const parent = this.db.raw().prepare(`INSERT INTO venue_order(account_id, order_id, venue, side, hash_name, venue_order_id, price_cents, currency, quantity, filled,
        state, confidence, opened_at, first_seen_obs, last_seen_obs)
      VALUES (?, ?, 'csfloat', 'BUY', ?, ?, ?, ${CSFLOAT_CURRENCY}, ?, ?, 'OPEN', 'proven', COALESCE(NULLIF(?, ''), ?), ?, ?)
      ON CONFLICT(account_id, order_id) DO UPDATE SET hash_name=excluded.hash_name, price_cents=excluded.price_cents, quantity=excluded.quantity, filled=excluded.filled,
        state='OPEN', confidence='proven', first_seen_obs=COALESCE(venue_order.first_seen_obs, excluded.first_seen_obs), last_seen_obs=excluded.last_seen_obs, gone_obs=NULL,
        ended_at=NULL, end_reason=NULL, end_evidence=NULL`);
    const satellite = this.db.raw().prepare(`INSERT INTO csfloat_order(account_id, order_id, properties_json, created_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(account_id, order_id) DO UPDATE SET properties_json=excluded.properties_json, created_at=excluded.created_at`);
    for (const order of orders) {
      // An order the record already states as the book showed it names this walk, which an edit's admission reads
      // (`csfloat-buying.ts`, `last_seen_obs`), and nothing else is written.
      if (this.buyOrderUnchanged(accountId, order)) {
        this.db.statement('UPDATE venue_order SET last_seen_obs=? WHERE account_id=? AND order_id=?').run(observationId, accountId, order.orderId);
        continue;
      }
      parent.run(accountId, order.orderId, order.marketHashName, order.orderId, order.priceCents, order.quantity, order.bought, order.createdAt, now, observationId, observationId);
      satellite.run(accountId, order.orderId, order.properties === null ? null : JSON.stringify(order.properties), order.createdAt || null);
      changed += 1;
    }
    if (changed > 0) this.db.touch(accountId, 'venue_order', changed);
    else this.db.saw(accountId, 'venue_order');
  }

  /**
   * Whether a complete walk's read of a buy order changes nothing the record holds: the order is on the book, open,
   * at these terms and this count, with these properties. Never `last_seen_obs`. Public so a saboteur's store can judge
   * every order changed.
   */
  buyOrderUnchanged(accountId: string, order: CsfloatBuyOrder): boolean {
    const stored = this.db.statement(STORED_BUY_ORDER_SQL).get(accountId, order.orderId) as StoredBuyOrder | undefined;
    return stored !== undefined && stored.first_seen_obs !== null && stored.gone_obs === null && stored.state === 'OPEN' && stored.confidence === 'proven'
      && stored.hash_name === order.marketHashName && stored.price_cents === order.priceCents && stored.quantity === order.quantity
      && stored.filled === order.bought && stored.ended_at === null && stored.end_reason === null && stored.end_evidence === null
      && stored.properties_json === (order.properties === null ? null : JSON.stringify(order.properties)) && stored.created_at === (order.createdAt || null);
  }
  /**
   * One trade as a read stated it, written whole, and its listing published beside it when the sale is ours. The sales
   * book's revision (`csfloat_trade`, which `csfloat.page` binds its `sales` cursor to) moves when the trade's own row
   * changed: a trade written again only to state its listing anew (`tradeUnchanged`) is a sighting of it.
   */
  publishTrade(accountId: string, trade: CsfloatTrade, observationId: number): void {
    const { listing } = trade;
    const stored = this.db.statement(STORED_TRADE_SQL).get(accountId, trade.tradeId) as StoredTradeCheck | undefined;
    const localId = this.associate(accountId, listing.item);
    const json = storedTradeJson(trade);
    this.db.statement(`INSERT INTO csfloat_trade(account_id,trade_id,listing_id,asset_id,local_id,state_word,seller_steam_id,data_json,observation_id,offer_id)
      VALUES (?,?,?,?,?,?,?,?,?,?) ON CONFLICT(account_id,trade_id) DO UPDATE SET local_id=COALESCE(excluded.local_id,csfloat_trade.local_id),
      state_word=excluded.state_word,data_json=excluded.data_json,observation_id=excluded.observation_id,offer_id=excluded.offer_id`)
      .run(accountId,trade.tradeId,trade.listingId,listing.item.assetId,localId,trade.state,trade.sellerSteamId,json,observationId,trade.offerId);
    const same = stored !== undefined && stored.state_word === trade.state && stored.offer_id === trade.offerId && stored.data_json === json
      && (localId === null || localId === stored.local_id);
    if (same) this.db.saw(accountId, 'csfloat_trade');
    else this.db.touch(accountId, 'csfloat_trade');
    if (this.db.account(accountId)?.steam_id64 === trade.sellerSteamId) this.publishContract(accountId,listing,observationId);
  }
  /**
   * Whether `publishTrade` would write nothing new for this read of a trade: its row already holds the venue's word,
   * the offer, every venue field as stored (`data_json`, which is the venue's own body less the buyer's token and the
   * listing's raw body, so nothing in it is a read's own clock) and the item it resolves to; and, for a sale of ours,
   * the record states its listing in the sale's word, at its price and in the state that word means. A listing a
   * later read stated otherwise (a stall read that raced the sale) is published again, as it always was.
   */
  tradeUnchanged(accountId: string, trade: CsfloatTrade): boolean {
    const stored = this.db.statement(STORED_TRADE_SQL).get(accountId, trade.tradeId) as StoredTradeCheck | undefined;
    if (!stored || stored.state_word !== trade.state || stored.offer_id !== trade.offerId || stored.data_json !== storedTradeJson(trade)) return false;
    const localId = this.associate(accountId, trade.listing.item);
    if (localId !== null && localId !== stored.local_id) return false;
    if (this.db.account(accountId)?.steam_id64 !== trade.sellerSteamId) return true;
    return stored.contract_word === trade.listing.state && stored.contract_price === trade.listing.priceCents
      && stored.contract_state === this.listingState(accountId, trade.listing.listingId, trade.listing.state).state;
  }
  /**
   * A read showed an unchanged trade: its row names that read and nothing else moves. A delivery is admitted and
   * proved on the read the row names (`csfloat-delivery.ts` `queue`, `step`), and a host reads it as when the venue
   * last showed the sale (`csfloat.page` `observedAt`), so it is the latest read even when nothing changed. No
   * revision: the read changed nothing a cursor walks, and the walk's own observation is what freshness reads.
   */
  sawTrade(accountId: string, tradeId: string, observationId: number): void {
    this.db.statement('UPDATE csfloat_trade SET observation_id=? WHERE account_id=? AND trade_id=?').run(observationId, accountId, tradeId);
    this.db.saw(accountId, 'csfloat_trade');
  }
  /**
   * Names the create of ours that made a buy order on its row (`action_id`), so the book reads the
   * command that placed it. Only a row no create has claimed; a later walk keeps the link. False when
   * the row was claimed already.
   */
  linkBuyOrder(accountId: string, orderId: string, actionId: string): boolean {
    const linked = this.db.raw().prepare(`UPDATE venue_order SET action_id=? WHERE account_id=? AND order_id=? AND venue='csfloat' AND side='BUY' AND action_id IS NULL`)
      .run(actionId, accountId, orderId);
    if (linked.changes !== 1) return false;
    this.db.touch(accountId, 'venue_order');
    return true;
  }
  /** A buy order the last complete walk of the book showed, by the venue's id. */
  buyOrder(accountId: string, orderId: string): CsfloatBuyOrderRow | undefined {
    return this.db.raw().prepare(`${BUY_ORDER_SELECT} WHERE v.account_id=? AND v.venue='csfloat' AND v.side='BUY' AND v.venue_order_id=? AND ${IN_BOOK}`)
      .get(accountId, orderId) as CsfloatBuyOrderRow | undefined;
  }
  /** Every buy order the last complete walk of the book showed. */
  buyOrders(accountId: string): CsfloatBuyOrderRow[] {
    return this.db.raw().prepare(`${BUY_ORDER_SELECT} WHERE v.account_id=? AND v.venue='csfloat' AND v.side='BUY' AND ${IN_BOOK} ORDER BY v.venue_order_id`)
      .all(accountId) as CsfloatBuyOrderRow[];
  }
  contract(accountId: string, listingId: string): CsfloatContract | undefined {
    return this.db.statement(`${CONTRACT_SELECT} WHERE v.account_id=? AND v.venue='csfloat' AND v.side='SELL' AND v.venue_order_id=?`)
      .get(accountId,listingId) as CsfloatContract | undefined;
  }
  /**
   * When this listing's price last changed on this app's word: the latest reprice of it that ended
   * done, on its own answer or on a read (`CSFLOAT_REPRICE` hop `DONE`, by `work_step_target`), or
   * `null` for a listing never repriced from here. Read by the price-change cadence
   * (`kernel/price-cadence.ts`) and by the listings page; the same statement has a registered
   * query plan.
   */
  lastPriceChangeAt(accountId: string, listingId: string): string | null {
    const row = this.db.raw().prepare(`SELECT MAX(w.updated_at) AS at FROM work_step w INDEXED BY work_step_target WHERE w.account_id=? AND w.kind='CSFLOAT_REPRICE' AND w.target_id=? AND w.state='DONE'`)
      .get(accountId,listingId) as { at: string | null } | undefined;
    return row?.at ?? null;
  }
  /**
   * The advertisements that name a holding, by its row or by its asset id, in any state. With a
   * `window`, only those that could be the product of an attempt begun then: created by the venue
   * at or after `createdAfter` (the attempt's start, less the venue's clock), and shown by no stall
   * walk at or before `knownBefore` (the attempt's observation watermark). A holding keeps every
   * contract it ever had, and a refunded or delisted one is not the relist's (delivery retries plan
   * D6). The window is applied here rather than in SQL: the venue's `created_at` carries
   * microseconds and the engine's instants milliseconds, so the comparison is on parsed times.
   */
  contractsFor(accountId: string, localId: string | null, assetId: string | null, window?: { createdAfter: string; knownBefore: number }): CsfloatContract[] {
    const rows = this.db.raw().prepare(`${CONTRACT_SELECT} WHERE v.account_id=? AND v.venue='csfloat' AND v.side='SELL' AND (v.local_id=? OR v.asset_id=?)`)
      .all(accountId, localId, assetId) as CsfloatContract[];
    if (!window) return rows;
    const since = Date.parse(window.createdAfter);
    return rows.filter((row) => !(row.first_seen_obs !== null && row.first_seen_obs <= window.knownBefore)
      && !(row.opened_at !== null && Number.isFinite(Date.parse(row.opened_at)) && Date.parse(row.opened_at) < since));
  }
  /**
   * The advertisements still standing against a holding, by its row or by its asset id, and, when
   * asked, those bound to no holding at all, which could be about any unit of the account.
   */
  standingContracts(accountId: string, localId: string, assetId: string, includeUnresolved: boolean): CsfloatContract[] {
    return this.db.raw().prepare(`${CONTRACT_SELECT} WHERE v.account_id=? AND v.venue='csfloat' AND v.side='SELL' AND s.state_word NOT IN ${CSFLOAT_ENDED_SQL}
      AND (v.local_id=? OR v.asset_id=?${includeUnresolved ? ' OR v.local_id IS NULL' : ''})`).all(accountId, localId, assetId) as CsfloatContract[];
  }
  /**
   * The contracts `standingContracts` returns less every sold one its sale has settled: a trade of
   * that listing the venue ended (verified, failed, cancelled), or, for a contract that names no
   * unit of the record, a pending sale the venue shows past its buyer (`salePastItsBuyerSql`). One
   * statement over `csfloat_trade_listing`. The claim check used to ask once per contract, a fresh
   * statement and a scan of every trade each time: at the 6,200 sales of an account that sold for
   * months before the record began, 38 million rows per CSFloat create, delivery and transfer it
   * judged, and 87 % of a pass's CPU (measured 2026-11-03).
   */
  unsettledContracts(accountId: string, localId: string, assetId: string, includeUnresolved: boolean): CsfloatContract[] {
    return this.db.statement(`${CONTRACT_SELECT} WHERE v.account_id=? AND v.venue='csfloat' AND v.side='SELL' AND s.state_word NOT IN ${CSFLOAT_ENDED_SQL}
      AND (v.local_id=? OR v.asset_id=?${includeUnresolved ? ' OR v.local_id IS NULL' : ''})
      AND NOT (s.state_word='sold' AND EXISTS (SELECT 1 FROM csfloat_trade t WHERE t.account_id=v.account_id AND t.listing_id=v.venue_order_id
        AND (t.state_word IN ('verified','failed','cancelled') OR (v.local_id IS NULL AND t.state_word='pending' AND ${salePastItsBuyerSql('t')}))))`)
      .all(accountId, localId, assetId) as CsfloatContract[];
  }
  /** Whether the last complete stall walk showed this listing: the one book that confers authority over it. */
  inStall(accountId: string, listingId: string): boolean {
    return Boolean(this.db.raw().prepare(`SELECT 1 FROM venue_order v WHERE v.account_id=? AND v.venue='csfloat' AND v.venue_order_id=? AND ${IN_BOOK}`).get(accountId, listingId));
  }
  /**
   * Listings the stall no longer shows, or never has, whose word is not yet an ending: each is owed
   * its own read. A listing the venue calls `sold` whose trade the sales book carries is explained
   * by that trade, which the trades walk keeps current, and is not among them: on a long-lived
   * account every past sale would otherwise be read one at a time at the endpoint's budget, and
   * again on the next refresh (CSF-48; a first run over a long history found thousands, 2026-10-20).
   */
  unexplainedListings(accountId: string, limit = 250): string[] {
    return (this.db.raw().prepare(`SELECT v.venue_order_id AS listing_id FROM venue_order v JOIN csfloat_order s ON s.account_id=v.account_id AND s.order_id=v.order_id
      WHERE v.account_id=? AND v.venue='csfloat' AND v.side='SELL' AND s.state_word NOT IN ${CSFLOAT_ENDED_SQL} AND NOT (${IN_BOOK})
        AND NOT (s.state_word='sold' AND EXISTS (SELECT 1 FROM csfloat_trade t WHERE t.account_id=v.account_id AND t.listing_id=v.venue_order_id)) LIMIT ?`)
      .all(accountId, limit) as Array<{ listing_id: string }>).map((row) => row.listing_id);
  }
  trade(accountId: string, tradeId: string): CsfloatTradeRow | undefined {
    return this.db.statement('SELECT * FROM csfloat_trade WHERE account_id=? AND trade_id=?').get(accountId,tradeId) as CsfloatTradeRow | undefined;
  }
  /**
   * How a sale ended, beyond the venue's word (delivery retries plan D10): `reversed` when CSFloat
   * calls the trade `failed` after the buyer had taken the item on Steam — the offer at `ACCEPTED`
   * on the offers walk, its trade `REVERSED` in the history, or CSFloat's own copy of the offer at
   * 3 — which is Steam's trade-protection rollback and CSFloat's refund of the buyer, about twenty
   * minutes apart (captured 2026-10-27). Null for every other sale: a refund before the buyer
   * accepted is a sale that failed, not one reversed.
   */
  saleEnding(accountId: string, trade: Pick<CsfloatTradeRow, 'state_word' | 'data_json' | 'offer_id'>): 'reversed' | null {
    if (trade.state_word !== 'failed') return null;
    let offerState: unknown;
    try { offerState = (JSON.parse(trade.data_json) as { offerState?: unknown }).offerState; } catch { offerState = null; }
    if (offerState === 3) return 'reversed';
    if (!trade.offer_id) return null;
    const steam = this.db.raw().prepare(`SELECT o.status AS offer_status, t.status AS trade_status FROM trade_offer o
        LEFT JOIN executed_trade t ON t.account_id=o.account_id AND t.trade_id=o.trade_id WHERE o.account_id=? AND o.offer_id=?`)
      .get(accountId,trade.offer_id) as { offer_status: string; trade_status: string | null } | undefined;
    return steam && (steam.offer_status === 'ACCEPTED' || steam.trade_status === 'REVERSED') ? 'reversed' : null;
  }
}
