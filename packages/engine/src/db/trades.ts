import type { EngineDatabase } from './database.js';
import { OPEN_STEP_STATES_SQL } from './work.js';

/** A person's answer to an offer they received (requirements §3.7.2). */
export type OfferResponse = 'accept' | 'decline';
/** The command each answer is admitted as: what the work panel words it by, and what the trade entry reads it back by. */
export const OFFER_RESPONSE_COMMANDS: Readonly<Record<OfferResponse, string>> = { accept: 'TRADE_OFFER_ACCEPT', decline: 'TRADE_OFFER_DECLINE' };
/** The action that carries each answer's request: its kind names the route Steam is asked by. */
export const OFFER_RESPONSE_ACTIONS: Readonly<Record<OfferResponse, string>> = { accept: 'ACCEPT_TRADE_OFFER', decline: 'DECLINE_TRADE_OFFER' };

export type TradeOfferRow = {
  account_id: string; offer_id: string; trade_id: string | null; counterparty_steam_id64: string;
  direction: 'SENT' | 'RECEIVED'; state_code: number; status: string; confirmation_method: number | null;
  escrow_until: string | null; expires_at: string | null; created_at: string; updated_at: string;
  first_seen_obs: number; last_seen_obs: number;
  /** Steam's `settlement_date`: for a trade-protected trade, when its reversal period ends. */
  settlement_date: string | null;
};

export type ExecutedTradeRow = {
  account_id: string; trade_id: string; offer_id: string | null; counterparty_steam_id64: string;
  status_code: number; status: string; initiated_at: string; updated_at: string | null;
  settled_at: string | null; reverses_trade_id: string | null; first_seen_obs: number; last_seen_obs: number;
};

/**
 * What the record holds of an account's executed trades: one segment, contiguous from the newest
 * trade down to a boundary, kept in `surface_state` as the `steam-trade-history` cursor.
 *
 * `afterTimeSeconds` and `afterTradeId` name the newest trade, the shape the checkpoint has carried
 * since the surface was built, so `covered_through` is still that trade's time. `boundary*` name
 * the oldest, the keyset an older page is read after. `total` is Steam's own count when it named
 * one, `reachedEnd` whether a page past the boundary said there was nothing older, and `stopped`
 * why a backfill gave up when it did (history backfill plan D1).
 */
export type TradeHistoryCoverage = {
  afterTimeSeconds: number;
  afterTradeId: string;
  boundaryTimeSeconds: number;
  boundaryTradeId: string;
  coveredCount: number;
  total: number | null;
  reachedEnd: boolean;
  stopped?: string;
  /** The re-read of trades Steam may still change: when its latest pass began, and where it stopped when the walk's pages ran out first. */
  reread?: { startedAtSeconds: number; afterTimeSeconds?: number; afterTradeId?: string };
};

export type TradeLineRow = {
  account_id: string; line_key: string; trade_id: string | null; offer_id: string | null;
  side: 'GIVE' | 'RECEIVE'; app_id: number; context_id: string; asset_id: string; new_asset_id: string | null;
  class_id: string; instance_id: string; quantity: number; market_hash_name: string | null;
  attributes_json: string; local_id: string | null; candidates_json: string; observation_id: number;
};

/**
 * The comparisons a walk makes before it writes: an offer's own lines, a trade's lines, and the
 * offers a complete walk stopped showing. Each is registered in `tests/unit/query-plans.registry.ts`, word for word.
 */
const OFFER_LINES_SQL = "SELECT * FROM trade_line WHERE account_id=? AND offer_id=? AND line_key LIKE 'offer:%'";
const TRADE_LINES_SQL = 'SELECT * FROM trade_line WHERE account_id=? AND trade_id=?';
const OFFERS_LEFT_SQL = 'SELECT COUNT(*) AS n FROM trade_offer WHERE account_id=? AND last_seen_obs<>? AND last_seen_obs>=?';

/**
 * Whether a line as stored is the line a write would leave. An offer's lines are replaced whole, so every column counts;
 * a trade's are upserted, where a value the read left out keeps the stored one and the columns only an insert writes
 * never change. A line's `observation_id` is the read that wrote it and is never compared.
 */
function sameLine(stored: TradeLineRow, read: TradeLineRow, write: 'replace' | 'upsert'): boolean {
  const kept = <T>(next: T | null, held: T | null): boolean => (write === 'upsert' && next === null) || next === held;
  if (!kept(read.trade_id, stored.trade_id) || !kept(read.new_asset_id, stored.new_asset_id) || !kept(read.market_hash_name, stored.market_hash_name)
    || !kept(read.local_id, stored.local_id) || read.attributes_json !== stored.attributes_json || read.candidates_json !== stored.candidates_json) return false;
  return write === 'upsert' || (stored.line_key === read.line_key && stored.offer_id === read.offer_id && stored.side === read.side && stored.app_id === read.app_id
    && stored.context_id === read.context_id && stored.asset_id === read.asset_id && stored.class_id === read.class_id
    && stored.instance_id === read.instance_id && stored.quantity === read.quantity);
}

/**
 * The trade record: offers, executed trades, their lines and the status journal, over the one
 * writer. Every statement that decides what a trade row is lives here (holdings plan §10.1); the
 * trades surface decides when to write one, and the preflights read what is pledged.
 */
export class TradeStore {
  constructor(readonly db: EngineDatabase) {}

  /**
   * Writes one offer's current row and journals the transition when its state changed.
   *
   * Steam sends no transition feed: it sends the row as it is now. The journal key is
   * `(offer, raw state, updated_at)`, so re-reading the same page cannot append a second copy
   * (TRD-05, DATA-02) while a genuine change always gets one.
   */
  upsertTradeOffer(row: Omit<TradeOfferRow, 'first_seen_obs' | 'last_seen_obs' | 'settlement_date'> & { observation_id: number; settlement_date?: string | null }): { changed: boolean } {
    const previous = this.db.raw().prepare(`SELECT state_code, updated_at FROM trade_offer WHERE account_id=? AND offer_id=?`)
      .get(row.account_id, row.offer_id) as { state_code: number; updated_at: string } | undefined;
    this.db.raw().prepare(`
      INSERT INTO trade_offer(account_id, offer_id, trade_id, counterparty_steam_id64, direction, state_code, status,
        confirmation_method, escrow_until, expires_at, created_at, updated_at, first_seen_obs, last_seen_obs, settlement_date)
      VALUES (@account, @offer, @trade, @counterparty, @direction, @stateCode, @status,
        @confirmation, @escrow, @expires, @created, @updated, @obs, @obs, @settlement)
      ON CONFLICT(account_id, offer_id) DO UPDATE SET
        trade_id=COALESCE(excluded.trade_id, trade_offer.trade_id), counterparty_steam_id64=excluded.counterparty_steam_id64,
        direction=excluded.direction, state_code=excluded.state_code, status=excluded.status,
        confirmation_method=excluded.confirmation_method, escrow_until=excluded.escrow_until,
        expires_at=excluded.expires_at, updated_at=excluded.updated_at, last_seen_obs=excluded.last_seen_obs,
        settlement_date=COALESCE(excluded.settlement_date, trade_offer.settlement_date)
    `).run({
      account: row.account_id, offer: row.offer_id, trade: row.trade_id, counterparty: row.counterparty_steam_id64,
      direction: row.direction, stateCode: row.state_code, status: row.status,
      confirmation: row.confirmation_method, escrow: row.escrow_until, expires: row.expires_at,
      created: row.created_at, updated: row.updated_at, obs: row.observation_id, settlement: row.settlement_date ?? null
    });
    this.db.touch(row.account_id, 'trade_offer');
    const changed = !previous || previous.state_code !== row.state_code || previous.updated_at !== row.updated_at;
    if (changed) {
      this.db.raw().prepare(`
        INSERT INTO trade_status_event(account_id, event_key, offer_id, trade_id, state_code, status, occurred_at, observation_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(account_id, event_key) DO NOTHING
      `).run(row.account_id, `offer:${row.offer_id}:${row.state_code}:${row.updated_at}`, row.offer_id, row.trade_id,
        row.state_code, row.status, row.updated_at, row.observation_id);
    }
    return { changed };
  }

  /** Same shape for an executed trade: the row, plus one journal entry per observed status. */
  upsertExecutedTrade(row: Omit<ExecutedTradeRow, 'first_seen_obs' | 'last_seen_obs'> & { observation_id: number }): { changed: boolean } {
    const previous = this.db.raw().prepare(`SELECT status_code FROM executed_trade WHERE account_id=? AND trade_id=?`)
      .get(row.account_id, row.trade_id) as { status_code: number } | undefined;
    this.db.raw().prepare(`
      INSERT INTO executed_trade(account_id, trade_id, offer_id, counterparty_steam_id64, status_code, status,
        initiated_at, updated_at, settled_at, reverses_trade_id, first_seen_obs, last_seen_obs)
      VALUES (@account, @trade, @offer, @counterparty, @statusCode, @status, @initiated, @updated, @settled, @reverses, @obs, @obs)
      ON CONFLICT(account_id, trade_id) DO UPDATE SET
        offer_id=COALESCE(excluded.offer_id, executed_trade.offer_id), status_code=excluded.status_code,
        status=excluded.status, updated_at=COALESCE(excluded.updated_at, executed_trade.updated_at),
        settled_at=COALESCE(excluded.settled_at, executed_trade.settled_at),
        reverses_trade_id=COALESCE(excluded.reverses_trade_id, executed_trade.reverses_trade_id),
        last_seen_obs=excluded.last_seen_obs
    `).run({
      account: row.account_id, trade: row.trade_id, offer: row.offer_id, counterparty: row.counterparty_steam_id64,
      statusCode: row.status_code, status: row.status, initiated: row.initiated_at, updated: row.updated_at,
      settled: row.settled_at, reverses: row.reverses_trade_id, obs: row.observation_id
    });
    this.db.touch(row.account_id, 'executed_trade');
    const changed = !previous || previous.status_code !== row.status_code;
    if (changed) {
      this.db.raw().prepare(`
        INSERT INTO trade_status_event(account_id, event_key, offer_id, trade_id, state_code, status, occurred_at, observation_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(account_id, event_key) DO NOTHING
      `).run(row.account_id, `trade:${row.trade_id}:${row.status_code}`, row.offer_id, row.trade_id,
        row.status_code, row.status, row.updated_at ?? row.initiated_at, row.observation_id);
    }
    return { changed };
  }

  /**
   * Whether `upsertTradeOffer`, the message and the offer's lines would write nothing new for this read of an offer:
   * every column the upsert writes holds what was read (a trade id or settlement date the read left out keeps the
   * stored one, as the upsert does), and the offer's lines are exactly `lines`, which a write replaces whole. Never
   * the walk's own mark, `last_seen_obs`, which `sawTradeOffer` moves. `listedSince` is the newest complete offers walk
   * before this one: an offer it no longer showed reads as ended (`read/queries/trades.ts`, `listed`), so one this walk
   * shows again has changed.
   */
  offerUnchanged(row: Omit<TradeOfferRow, 'first_seen_obs' | 'last_seen_obs' | 'settlement_date'> & { settlement_date?: string | null },
    message: string | null, lines: readonly TradeLineRow[], listedSince: number | null): boolean {
    const stored = this.db.statement('SELECT * FROM trade_offer WHERE account_id=? AND offer_id=?').get(row.account_id, row.offer_id) as (TradeOfferRow & { message: string | null }) | undefined;
    if (!stored || (listedSince !== null && stored.last_seen_obs < listedSince)) return false;
    if ((row.trade_id !== null && row.trade_id !== stored.trade_id) || stored.counterparty_steam_id64 !== row.counterparty_steam_id64
      || stored.direction !== row.direction || stored.state_code !== row.state_code || stored.status !== row.status
      || stored.confirmation_method !== row.confirmation_method || stored.escrow_until !== row.escrow_until || stored.expires_at !== row.expires_at
      || stored.updated_at !== row.updated_at || ((row.settlement_date ?? null) !== null && row.settlement_date !== stored.settlement_date)
      || stored.message !== message) return false;
    // Both in key order, sorted here: an `ORDER BY` lets the planner walk every line of the account by its key instead.
    const byKey = (left: TradeLineRow, right: TradeLineRow): number => (left.line_key < right.line_key ? -1 : left.line_key > right.line_key ? 1 : 0);
    const held = (this.db.statement(OFFER_LINES_SQL).all(row.account_id, row.offer_id) as TradeLineRow[]).sort(byKey);
    const read = [...lines].sort(byKey);
    return held.length === read.length && held.every((line, index) => sameLine(line, read[index]!, 'replace'));
  }

  /**
   * Whether `upsertExecutedTrade` and the trade's line upserts would write nothing new for this read of an executed
   * trade, with the upserts' own rule that a value the read left out keeps the stored one. Never `last_seen_obs`, which
   * `sawExecutedTrade` moves; never a line's `observation_id`.
   */
  executedTradeUnchanged(row: Omit<ExecutedTradeRow, 'first_seen_obs' | 'last_seen_obs'>, lines: readonly TradeLineRow[]): boolean {
    const stored = this.executedTrade(row.account_id, row.trade_id);
    if (!stored || stored.status_code !== row.status_code || stored.status !== row.status
      || (row.offer_id !== null && row.offer_id !== stored.offer_id) || (row.updated_at !== null && row.updated_at !== stored.updated_at)
      || (row.settled_at !== null && row.settled_at !== stored.settled_at) || (row.reverses_trade_id !== null && row.reverses_trade_id !== stored.reverses_trade_id)) return false;
    const held = new Map((this.db.statement(TRADE_LINES_SQL).all(row.account_id, row.trade_id) as TradeLineRow[]).map((line) => [line.line_key, line]));
    return lines.every((line) => { const stored = held.get(line.line_key); return stored !== undefined && sameLine(stored, line, 'upsert'); });
  }

  /** A read showed an offer as the record states it: it names that walk, which every "seen by the latest walk" reader asks. */
  sawTradeOffer(accountId: string, offerId: string, observationId: number): void {
    this.db.statement('UPDATE trade_offer SET last_seen_obs=? WHERE account_id=? AND offer_id=?').run(observationId, accountId, offerId);
    this.db.saw(accountId, 'trade_offer');
  }

  /** A read showed an executed trade as the record states it: it names that walk (`readTradeEntry` `lastSeenAt`). */
  sawExecutedTrade(accountId: string, tradeId: string, observationId: number): void {
    this.db.statement('UPDATE executed_trade SET last_seen_obs=? WHERE account_id=? AND trade_id=?').run(observationId, accountId, tradeId);
    this.db.saw(accountId, 'executed_trade');
  }

  /**
   * How many offers a complete walk stopped showing that the newest complete walk before it showed, or that a walk
   * after that one showed: each reads as ended now (`listed`), so each is a change to the trade list. Asked once a
   * complete walk, after its sightings are written. Registered in `tests/unit/query-plans.registry.ts`.
   */
  offersLeftTheWalk(accountId: string, observationId: number, listedSince: number | null): number {
    return (this.db.statement(OFFERS_LEFT_SQL).get(accountId, observationId, listedSince ?? 0) as { n: number }).n;
  }

  upsertTradeLine(row: TradeLineRow): void {
    this.db.raw().prepare(`
      INSERT INTO trade_line(account_id, line_key, trade_id, offer_id, side, app_id, context_id, asset_id,
        new_asset_id, class_id, instance_id, quantity, market_hash_name, attributes_json, local_id, candidates_json, observation_id)
      VALUES (@account, @key, @trade, @offer, @side, @app, @context, @asset, @newAsset, @classId, @instance,
        @quantity, @hash, @attributes, @local, @candidates, @obs)
      ON CONFLICT(account_id, line_key) DO UPDATE SET
        trade_id=COALESCE(excluded.trade_id, trade_line.trade_id),
        new_asset_id=COALESCE(excluded.new_asset_id, trade_line.new_asset_id),
        market_hash_name=COALESCE(excluded.market_hash_name, trade_line.market_hash_name),
        attributes_json=excluded.attributes_json, local_id=COALESCE(excluded.local_id, trade_line.local_id),
        candidates_json=excluded.candidates_json, observation_id=excluded.observation_id
    `).run({
      account: row.account_id, key: row.line_key, trade: row.trade_id, offer: row.offer_id, side: row.side,
      app: row.app_id, context: row.context_id, asset: row.asset_id, newAsset: row.new_asset_id,
      classId: row.class_id, instance: row.instance_id, quantity: row.quantity, hash: row.market_hash_name,
      attributes: row.attributes_json, local: row.local_id, candidates: row.candidates_json, obs: row.observation_id
    });
  }

  tradeOffer(accountId: string, offerId: string): TradeOfferRow | undefined {
    return this.db.raw().prepare(`SELECT * FROM trade_offer WHERE account_id=? AND offer_id=?`)
      .get(accountId, offerId) as TradeOfferRow | undefined;
  }

  tradeOffers(accountId: string): TradeOfferRow[] {
    return this.db.raw().prepare(`SELECT * FROM trade_offer WHERE account_id=? ORDER BY updated_at, offer_id`)
      .all(accountId) as TradeOfferRow[];
  }

  /**
   * The committed coverage of the account's executed trades, or undefined before a walk committed
   * one. A checkpoint written before the backfill existed carried the newest trade alone, and moved
   * only on a walk that had read to the end of the log, so it is read as one segment holding every
   * trade the record has: the oldest row is its boundary and nothing is owed below it.
   */
  historyCoverage(accountId: string): TradeHistoryCoverage | undefined {
    const row = this.db.checkpoint(accountId, 'steam-trade-history');
    if (!row) return undefined;
    const cursor = JSON.parse(row.cursor_json) as Partial<TradeHistoryCoverage>;
    const integer = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value);
    if (typeof cursor.afterTradeId !== 'string' || !integer(cursor.afterTimeSeconds)) return undefined;
    if (typeof cursor.boundaryTradeId === 'string' && integer(cursor.boundaryTimeSeconds) && integer(cursor.coveredCount)) {
      const reread = cursor.reread;
      return {
        afterTimeSeconds: cursor.afterTimeSeconds, afterTradeId: cursor.afterTradeId,
        boundaryTimeSeconds: cursor.boundaryTimeSeconds, boundaryTradeId: cursor.boundaryTradeId,
        coveredCount: cursor.coveredCount, total: integer(cursor.total) ? cursor.total : null,
        reachedEnd: cursor.reachedEnd === true, ...(typeof cursor.stopped === 'string' ? { stopped: cursor.stopped } : {}),
        ...(reread && integer(reread.startedAtSeconds) ? { reread: { startedAtSeconds: reread.startedAtSeconds,
          ...(integer(reread.afterTimeSeconds) && typeof reread.afterTradeId === 'string' ? { afterTimeSeconds: reread.afterTimeSeconds, afterTradeId: reread.afterTradeId } : {}) } } : {})
      };
    }
    const oldest = this.db.raw().prepare(`SELECT trade_id, initiated_at FROM executed_trade WHERE account_id=? ORDER BY initiated_at, trade_id LIMIT 1`)
      .get(accountId) as { trade_id: string; initiated_at: string } | undefined;
    const held = (this.db.raw().prepare(`SELECT COUNT(*) AS n FROM executed_trade WHERE account_id=?`).get(accountId) as { n: number }).n;
    return {
      afterTimeSeconds: cursor.afterTimeSeconds, afterTradeId: cursor.afterTradeId,
      boundaryTimeSeconds: oldest ? Math.floor(Date.parse(oldest.initiated_at) / 1000) : 0, boundaryTradeId: oldest?.trade_id ?? '',
      coveredCount: held, total: held, reachedEnd: true
    };
  }

  executedTrade(accountId: string, tradeId: string): ExecutedTradeRow | undefined {
    return this.db.raw().prepare(`SELECT * FROM executed_trade WHERE account_id=? AND trade_id=?`)
      .get(accountId, tradeId) as ExecutedTradeRow | undefined;
  }

  executedTrades(accountId: string): ExecutedTradeRow[] {
    return this.db.raw().prepare(`SELECT * FROM executed_trade WHERE account_id=? ORDER BY initiated_at, trade_id`)
      .all(accountId) as ExecutedTradeRow[];
  }

  tradeLines(accountId: string, key: { tradeId?: string; offerId?: string }): TradeLineRow[] {
    if (key.tradeId !== undefined) {
      return this.db.raw().prepare(`SELECT * FROM trade_line WHERE account_id=? AND trade_id=? ORDER BY side, line_key`)
        .all(accountId, key.tradeId) as TradeLineRow[];
    }
    return this.db.raw().prepare(`SELECT * FROM trade_line WHERE account_id=? AND offer_id=? ORDER BY side, line_key`)
      .all(accountId, key.offerId ?? '') as TradeLineRow[];
  }

  tradeStatusEvents(accountId: string): Array<{ event_key: string; offer_id: string | null; trade_id: string | null; status: string; occurred_at: string }> {
    return this.db.raw().prepare(`SELECT event_key, offer_id, trade_id, status, occurred_at FROM trade_status_event
      WHERE account_id=? ORDER BY occurred_at, event_key`).all(accountId) as Array<{
        event_key: string; offer_id: string | null; trade_id: string | null; status: string; occurred_at: string;
      }>;
  }

  /**
   * Asset ids currently pledged by an offer this account has not seen end.
   *
   * The store/list preflight asks this (TRD-06). It reads `GIVE` lines only: an item this
   * account expects to *receive* is not yet ours to move. An accepted offer pledges its assets
   * until Steam's history says what became of them (delivery retries plan D8): complete, and they
   * moved; reversed or rolled back, and they came back by a trade of their own; failed, and they
   * never moved. Steam leaves the offer at `ACCEPTED` for ever in every one of those, so the offer
   * alone would keep an item that came back pledged to the trade that gave it away.
   */
  committedTradeAssets(accountId: string, openStatuses: readonly string[]): Array<{ asset_id: string; offer_id: string; status: string }> {
    if (!openStatuses.length) return [];
    const observed = this.db.raw().prepare(`
      SELECT line.asset_id, offer.offer_id, offer.status FROM trade_line line
      JOIN trade_offer offer ON offer.account_id=line.account_id AND offer.offer_id=line.offer_id
      WHERE line.account_id=? AND line.side='GIVE' AND offer.status IN (${openStatuses.map(() => '?').join(',')})
      AND NOT EXISTS (SELECT 1 FROM work_step s WHERE s.account_id=offer.account_id AND s.kind='SEND' AND s.offer_id=offer.offer_id AND s.state='DONE')
      AND NOT EXISTS (SELECT 1 FROM executed_trade t WHERE t.account_id=offer.account_id AND t.trade_id=offer.trade_id
        AND t.status IN ('COMPLETE','REVERSED','ROLLED_BACK','FAILED'))
    `).all(accountId, ...openStatuses) as Array<{ asset_id: string; offer_id: string; status: string }>;
    // Before Steam supplies an offer id, the durable command is the pledge. An ambiguous
    // send must still exclude these assets from every other mutation, including after restart.
    const pending = this.db.raw().prepare(`SELECT json_extract(m.input_json,'$.assetId') AS asset_id,
      'command:' || s.command_id AS offer_id, s.state AS status
      FROM work_step s JOIN command_member m ON m.command_id=s.command_id AND m.account_id=s.account_id
      WHERE s.account_id=? AND s.kind='SEND' AND s.state IN ${OPEN_STEP_STATES_SQL}`).all(accountId) as typeof observed;
    return [...observed,...pending];
  }
}
