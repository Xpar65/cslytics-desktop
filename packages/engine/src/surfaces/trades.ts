import { steamId64FromAccountId, type AccountId, type ExecutedTrade, type MutationOutcome, type TradeLine, type TradeOffer } from '@cslytics/ports';
import type { EngineContext } from '../kernel/context.js';
import { executeMutation } from '../kernel/context.js';
import type { ActionRow, EngineDatabase } from '../db/database.js';
import { ACCOUNT_TRANSFER, TransferStore } from '../db/transfers.js';
import { OPEN_STEP_STATES_SQL, WorkStore, isSettled as isSettledStep } from '../db/work.js';
import { AssetEvidenceStore } from '../db/asset-evidence.js';
import { HoldingsStore } from '../db/holdings.js';
import type { TradeInventoryItem, SendOfferRequest, TradeHistoryPage } from '@cslytics/ports';
import { errorMessage, required } from '../kernel/support.js';
import { settleNotApplied } from '../kernel/not-applied.js';
import { COMMITTING_STATUSES, offerStatus, reversesDelivery, settlesDelivery, tradeStatus } from '../policy/trade-status.js';
import { OFFER_RESPONSE_ACTIONS, OFFER_RESPONSE_COMMANDS, TradeStore, type OfferResponse, type TradeHistoryCoverage, type TradeLineRow, type TradeOfferRow } from '../db/trades.js';
import { LedgerStore } from '../db/ledger.js';
import { FRESHNESS, attemptReturned, postAttempt, type ProofNeed } from '../kernel/evidence.js';

export const TRADE_OFFERS_SURFACE = 'steam-trade-offers';
export const TRADE_HISTORY_SURFACE = 'steam-trade-history';

/**
 * How far back a history walk re-reads across its own committed boundary.
 *
 * A trade that lands while a walk is in flight can be written on Steam's side with a timestamp
 * just inside the coverage the previous walk claimed. Re-reading a window means the next walk
 * still sees it; deduplication by `tradeid` is what makes the overlap free (TRD-05).
 */
export const HISTORY_OVERLAP_MS = 10 * 60_000;

/** How far back a history walk still re-reads a trade Steam has not settled: escrow is at most 15 days, protection 7. */
export const UNSETTLED_REREAD_MS = 31 * 86_400_000;

/**
 * How often a pass of that re-read begins: the history's freshness window, which is how often it is
 * read when nobody waits on it. A backfill reads it every two minutes and a proof more often, and a
 * pass on each of those spent the walk's pages on trades read minutes before.
 */
export const UNSETTLED_REREAD_EVERY_MS = FRESHNESS['steam-trade-history'].maxAgeMs;

/** Bounds one offers walk. A pathological account cannot make a single walk unbounded. */
export const MAX_OFFER_PAGES = 100;
/**
 * The newest complete walk of a surface, as the trade list asks it (`read/queries/trades.ts`, its `walk`): an offer that
 * walk did not show reads as ended. Asked once a walk of the offers.
 */
const NEWEST_COMPLETE_OFFERS_SQL = 'SELECT MAX(id) AS id FROM observation WHERE account_id=? AND surface=? AND complete=1 AND error IS NULL';
export const HISTORY_PAGE_SIZE = 50;

/**
 * The pages one history walk may read: the top of the log, then as many older pages as are left.
 *
 * `GetTradeHistory` refuses a burst. At the desktop's own pace a walk of consecutive pages drew
 * HTTP 429 after twenty to thirty pages every time (corpus `steam-webapi.ieconservice.get-trade-history`),
 * and a walk that began again at the newest page after each refusal never reached the end: by
 * 2026-10-28 one record held 477 such walks for one account and 91 for another, and neither account held a trade
 * older than the pages a walk read before Steam refused it (history backfill plan §1). A walk now
 * reads what is new and extends its coverage by a few older pages, each page past the first on the
 * endpoint's own token (`admitPage`), and the cadence asks again every `HISTORY_BACKFILL_EVERY_MS`
 * while older pages remain (`policy/cadence.ts`). The pages a refusal interrupted stay read: an
 * older page is contiguous with the boundary it was read after, so the boundary moves to the last
 * page that answered, and the next walk reads on from there rather than from the top.
 */
export const TRADE_HISTORY_PAGES_PER_WALK = 5;

export type TradeSyncResult = {
  observationId: number;
  complete: boolean;
  pagesWalked: number;
  /** Rows this walk read, before deduplication. */
  observed: number;
  /** Rows this walk was the first to record. */
  recorded: number;
  checkpointAdvanced: boolean;
  /** The coverage this walk committed, when it committed one. */
  coverage?: TradeHistoryCoverage;
  /** The walk handed the lane back before its pages were spent, because somebody was waiting for it. */
  yielded?: boolean;
  error?: string;
};

/** How a history walk asks its host whether to stop short: a page it does not read is read next time. */
export type HistoryWalkOptions = { yield?: () => boolean };

type HistoryCursor = { afterTimeSeconds: number; afterTradeId: string };

export { OFFER_RESPONSE_ACTIONS, OFFER_RESPONSE_COMMANDS, type OfferResponse };
type OfferResponseParams = { offerId: string; partnerSteamId64: string; response: OfferResponse };
/** What one walk of the offers says about an answer: it landed, the offer ended otherwise, it proved not to have landed, or nothing yet. */
export type ResponseVerdict =
  | { kind: 'done' }
  | { kind: 'failed'; reason: string }
  | { kind: 'not-applied'; what: string }
  | { kind: 'wait'; reason: string | null };
/** An accept that gives items waits for the person's confirmation, which this app never makes (rule 2). */
export const CONFIRM_ON_PHONE = 'Waiting for you to confirm the trade in the Steam mobile app';

/**
 * Trade observation: the offer book and the executed-trade log.
 *
 * Mutations use the common attempt journal. The owned-account orchestrator admits and
 * correlates them; this surface also owns the judgements the observed records force:
 *
 * - **An offer is not a delivery.** An `ACCEPTED` or escrowed offer moves nothing in the ledger;
 *   only an executed trade whose status is `COMPLETE` posts an item movement (TRD-04, N-TRD-01).
 * - **A checkpoint is a promise about coverage.** It advances only inside the transaction that
 *   committed the rows it covers, and only when the walk actually reached its boundary. A failed
 *   page of the top leaves it where it was, so the next sync re-reads rather than skipping
 *   (TRD-05, N-TRD-03); a failed page of the backfill keeps the boundary the pages before it
 *   reached, because each was read after the one above (OBS-HIST-03).
 *
 * Money is never invented here. Steam does not price a trade, so every trade posting carries an
 * `UNKNOWN` amount basis rather than a zero (DATA-04).
 */
export class TradeService {
  constructor(protected readonly context: EngineContext) {}

  /** The Community trade inventory: a broker scope (`steam-trade-inventory`), walked when the broker says, under its budget. */
  async syncEligibility(accountId: string): Promise<number> {
    {
      const evidence = new AssetEvidenceStore(this.context.database);
      const startedAt = this.context.now();
      const items: TradeInventoryItem[] = [];
      let cursor: string | undefined, total: number | undefined, error: string | undefined, pages = 0;
      const cursors = new Set<string>();
      try {
        do {
          const page = await this.context.ports.trade.getTradeInventoryPage(accountId, cursor);
          pages += 1;
          if (total !== undefined && total !== page.total) throw new Error('Trade inventory changed during the walk');
          total = page.total; items.push(...page.items);
          if (page.nextCursor === null) break;
          if (pages >= 100 || cursors.has(page.nextCursor)) throw new Error('Trade inventory cursor did not advance');
          cursors.add(page.nextCursor); cursor = page.nextCursor;
        } while (true);
        if (items.length !== total || new Set(items.map(item => item.assetId)).size !== items.length) throw new Error('Trade inventory walk is incomplete');
        if (!items.length && this.context.database.countMainItems(accountId) > 0) throw new Error('Suspicious empty trade inventory');
      } catch { error = 'Trade eligibility could not be completely refreshed'; }
      const obs = this.context.database.transaction(() => {
        const id = this.context.database.insertObservation({ accountId, surface: 'steam-trade-inventory', startedAt,
          finishedAt: this.context.now(), complete: !error, pagesWalked: pages, ...(error ? { error } : {}) });
        if (!error) evidence.observeCommunity(accountId, items, id);
        return id;
      });
      this.context.signals.emit({ kind: 'observed', accountId, surface: 'steam-trade-inventory', complete: !error, observationId: obs });
      return obs;
    }
  }

  /**
   * The account's own trade link, and below it the hold a send to one owned account would meet.
   * Neither is a surface the evidence table grades, so neither is a broker scope: a transfer reads
   * them for itself, under the venue's budget (read broker plan D12).
   */
  async syncTradeLink(accountId: string): Promise<void> {
    const startedAt = this.context.now();
    await this.context.governors.admitRead(accountId, 'steam-web', 'steam-trade-link');
    const link = await this.context.ports.trade.getMyTradeUrl(accountId);
    if (this.context.database.listAccounts().find(a => a.id === accountId)?.steam_id64 !== link.steamId64) throw new Error('Trade link belongs to another account');
    this.context.database.transaction(() => {
      const id = this.context.database.insertObservation({ accountId, surface: 'steam-trade-link', startedAt, finishedAt: this.context.now(), complete: true });
      this.context.database.raw().prepare('UPDATE account SET trade_token=?, trade_token_obs=? WHERE id=?').run(link.token, id, accountId);
    });
  }

  async syncHold(accountId: string, destination: string): Promise<void> {
    const store = new TransferStore(this.context.database);
    const link = store.link(destination);
    const partner = this.context.database.listAccounts().find(a => a.id === destination);
    if (!link || !partner) throw new Error('Destination trade link is unknown');
    const startedAt = this.context.now();
    await this.context.governors.admitRead(accountId, 'steam-web', `steam-trade-hold:${destination}`);
    // A failed replacement cannot leave an old zero-hold claim authorising a send.
    this.context.database.raw().prepare('DELETE FROM transfer_hold WHERE account_id=? AND destination_account_id=?').run(accountId,destination);
    const hold = await this.context.ports.trade.getHoldDurations(accountId, partner.steam_id64, link.token);
    this.context.database.transaction(() => {
      const obs = this.context.database.insertObservation({ accountId, surface: `steam-trade-hold:${destination}`, startedAt, finishedAt: this.context.now(), complete: true });
      this.context.database.raw().prepare('INSERT OR REPLACE INTO transfer_hold VALUES (?,?,?,?,?)').run(accountId,destination,hold.mySeconds,hold.theirSeconds,obs);
    });
  }

  async sendOffer(action: ActionRow, validate: () => void) {
    const params = this.context.database.actionParams(action) as { destinationAccountId: string; message: string; give: SendOfferRequest['give'] };
    const partner = this.context.database.listAccounts().find(a => a.id === params.destinationAccountId);
    const link = new TransferStore(this.context.database).link(params.destinationAccountId);
    if (!partner || !link) throw new Error('Destination trade link is unknown');
    return executeMutation(this.context, action, () => this.context.ports.trade.sendOffer(action.account_id,
      { give: params.give, message: params.message, partnerSteamId64: partner.steam_id64, token: link.token }), validate);
  }

  async acceptOffer(action: ActionRow, validate: () => void) {
    const params = this.context.database.actionParams(action) as { offerId: string; partnerSteamId64: string };
    return executeMutation(this.context, action, () => this.context.ports.trade.acceptOffer(action.account_id, params.offerId, params.partnerSteamId64), validate);
  }

  async cancelOffer(action: ActionRow, validate: () => void) {
    const params = this.context.database.actionParams(action) as { offerId: string };
    return executeMutation(this.context, action, () => this.context.ports.trade.cancelOffer(action.account_id, params.offerId), validate);
  }

  // --- a person's answer to an offer they received (requirements §3.7.2) --------

  /**
   * Admits a person's accept or decline of an offer they received: a command of one hop, named by
   * the offer, as a buy-order cancel is named by its order. Refused, with the reason, unless the
   * latest complete walk of the offers showed it active and received, no transfer between owned
   * accounts drives it, and nothing is answering it already (TRD-RESP-02).
   *
   * The hop is `ACCEPT` or `CANCEL`, the two kinds a transfer's offer already has: a decline is the
   * recipient's way of ending an offer, and the action's kind says which route Steam is asked by.
   */
  queueOfferResponse(accountId: AccountId, offerId: string, response: OfferResponse): ActionRow {
    const { database } = this.context;
    const work = new WorkStore(database);
    return database.transaction(() => {
      const offer = this.answerable(accountId, offerId);
      const now = this.context.now();
      // Named in the work panel by the first item that would arrive, or else the first that would go.
      const named = database.raw().prepare(`SELECT market_hash_name AS hashName FROM trade_line WHERE account_id=? AND offer_id=? AND line_key LIKE 'offer:%'
        AND market_hash_name IS NOT NULL ORDER BY side DESC, line_key LIMIT 1`).get(accountId, offerId) as { hashName: string } | undefined;
      const hop = work.lone(OFFER_RESPONSE_COMMANDS[response], { accountId, kind: response === 'accept' ? 'ACCEPT' : 'CANCEL', targetId: offerId, offerId,
        params: { offerId, response, hashName: named?.hashName ?? `Trade offer ${offerId}` }, now });
      const action = database.enqueueAction({ accountId, stepId: hop.id, actionKind: OFFER_RESPONSE_ACTIONS[response], targetId: offerId,
        resourceKey: `trade-offer:${offerId}`, params: { offerId, partnerSteamId64: offer.counterparty_steam_id64, response } satisfies OfferResponseParams, now });
      work.attachAction(hop.id, action.id, now);
      return action;
    });
  }

  /**
   * Sends an admitted answer, once. The offer is checked again just before the request: a walk
   * between the press and the send may have shown it ended. An accept that gives items is answered
   * with a confirmation Steam wants on the phone; the hop says so and waits for a person.
   */
  async executeOfferResponse(actionId: string): Promise<MutationOutcome> {
    const { database } = this.context;
    const action = required(database.action(actionId), `Unknown action ${actionId}`);
    const params = database.actionParams(action) as OfferResponseParams;
    const work = new WorkStore(database);
    const outcome = await work.send(action.id, () => executeMutation(this.context, action, () => params.response === 'accept'
      ? this.context.ports.trade.acceptOffer(action.account_id, params.offerId, params.partnerSteamId64)
      : this.context.ports.trade.declineOffer(action.account_id, params.offerId), () => {
      const offer = new TradeStore(database).tradeOffer(action.account_id, params.offerId);
      if (!offer || offer.status !== 'ACTIVE') throw new Error(`Steam shows the offer ${offerEnding(offer?.status ?? 'UNKNOWN')}`);
    }), () => this.context.now());
    const hop = work.byAction(action.id);
    if (hop && hop.state === 'AWAITING_OBSERVATION' && awaitsConfirmation(database, action)) work.setState(hop.id, 'AWAITING_OBSERVATION', this.context.now(), CONFIRM_ON_PHONE);
    return outcome;
  }

  /**
   * What an answer waiting for proof needs walked: the offers, begun after the request returned. An
   * accept Steam answered with a phone confirmation waits on a person instead, whom no walk hurries.
   */
  needs(action: ActionRow): ProofNeed {
    if (awaitsConfirmation(this.context.database, action)) return { kind: 'person', reason: CONFIRM_ON_PHONE };
    return { kind: 'walks', walks: [{ ref: { surface: TRADE_OFFERS_SURFACE, scope: { kind: 'account' } }, startedAfter: attemptReturned(this.context.database, action) }] };
  }

  /**
   * Settles the answers waiting for proof on the latest complete walk of the offers. Steam's reply
   * to the request settles nothing (rule 1): only a walk begun after the request showing the offer
   * accepted, or declined, does. The same walk showing it still open, begun after the request
   * returned, proves the answer did not land, and it fails with that reason so the person can
   * answer again; an accept waiting on the phone is not that, and keeps waiting. An offer the walk
   * no longer lists proves nothing either way.
   */
  reconcileOfferResponses(accountId: AccountId): void {
    const { database } = this.context;
    const awaiting = database.awaitingActionsOfKinds(accountId, Object.values(OFFER_RESPONSE_ACTIONS));
    if (!awaiting.length) return;
    const walk = database.latestCompleteObservationForScope(accountId, 'account', null, TRADE_OFFERS_SURFACE);
    if (!walk) return;
    const work = new WorkStore(database), store = new TradeStore(database);
    for (const action of awaiting) {
      if (!postAttempt(database, action, walk, false)) continue;
      const params = database.actionParams(action) as OfferResponseParams;
      const offer = store.tradeOffer(accountId, params.offerId);
      if (!offer || offer.last_seen_obs !== walk.id) continue;
      const verdict = this.judgeResponse(params.response, offer, { awaitsConfirmation: awaitsConfirmation(database, action), provedAbsent: postAttempt(database, action, walk, true) });
      const now = this.context.now();
      if (verdict.kind === 'done') database.resolveAction(action, walk.id, true, now);
      else if (verdict.kind === 'failed') database.setActionState(action.id, 'FAILED', now, verdict.reason);
      else if (verdict.kind === 'not-applied') settleNotApplied(this.context, action, walk.id, verdict.what);
      else {
        const hop = work.byAction(action.id);
        if (hop && !isSettledStep(hop) && hop.reason !== verdict.reason) work.setState(hop.id, hop.state, now, verdict.reason);
        continue;
      }
      work.mirror(action.id, now);
    }
  }

  /**
   * What one walk says about one answer. Isolated so a saboteur can take Steam's reply for the
   * outcome, or a phone confirmation for a request that never landed.
   */
  protected judgeResponse(response: OfferResponse, offer: TradeOfferRow, seen: { awaitsConfirmation: boolean; provedAbsent: boolean }): ResponseVerdict {
    if (offer.status === 'ACTIVE') {
      if (response === 'accept' && seen.awaitsConfirmation) return { kind: 'wait', reason: CONFIRM_ON_PHONE };
      return seen.provedAbsent ? { kind: 'not-applied', what: 'Steam still shows the offer open' } : { kind: 'wait', reason: null };
    }
    if (response === 'accept' ? offer.status === 'ACCEPTED' || offer.status === 'ESCROW' : offer.status === 'DECLINED') return { kind: 'done' };
    // A state this app cannot read yet is not an ending.
    if (offer.status === 'UNKNOWN') return { kind: 'wait', reason: null };
    return { kind: 'failed', reason: `Steam shows the offer ${offerEnding(offer.status)}` };
  }

  /** The received offer a person may answer, or the reason they may not, thrown. Isolated so a saboteur can answer any offer. */
  protected answerable(accountId: string, offerId: string): TradeOfferRow {
    const { database } = this.context;
    const offer = new TradeStore(database).tradeOffer(accountId, offerId);
    if (!offer) throw new Error('This offer has not been read from Steam');
    if (offer.direction !== 'RECEIVED') throw new Error('Only an offer you received can be accepted or declined');
    const walk = database.latestCompleteObservationForScope(accountId, 'account', null, TRADE_OFFERS_SURFACE);
    if (!walk || offer.last_seen_obs !== walk.id) throw new Error('Steam no longer lists this offer; refresh the trades and try again');
    if (offer.status !== 'ACTIVE') throw new Error(`Steam shows the offer ${offerEnding(offer.status)}; only an open offer can be answered`);
    // The sender's send hop names the offer once Steam named it; while it is open, the transfer is the one that answers.
    const sender = database.listAccounts().find((account) => account.steam_id64 === offer.counterparty_steam_id64);
    const transfer = sender ? database.raw().prepare(`SELECT 1 FROM work_step s JOIN command c ON c.id=s.command_id
      WHERE s.account_id=? AND s.offer_id=? AND s.kind='SEND' AND c.kind=? AND s.state NOT IN ('DONE','FAILED','STOPPED') LIMIT 1`).get(sender.id, offerId, ACCOUNT_TRANSFER) : undefined;
    if (transfer) throw new Error('This offer is a transfer between your accounts, which the app accepts itself');
    const open = database.raw().prepare(`SELECT 1 FROM work_step WHERE account_id=? AND offer_id=? AND state IN ${OPEN_STEP_STATES_SQL} LIMIT 1`).get(accountId, offerId);
    if (open) throw new Error('This offer is already being answered');
    return offer;
  }

  syncOffers(accountId: AccountId): Promise<TradeSyncResult> {
    return this.walkOffers(accountId);
  }

  syncHistory(accountId: AccountId, pageSize = HISTORY_PAGE_SIZE, options: HistoryWalkOptions = {}): Promise<TradeSyncResult> {
    return this.walkHistory(accountId, pageSize, options);
  }

  /** The committed coverage of the account's executed trades, or undefined before a walk committed one. */
  coverage(accountId: string): TradeHistoryCoverage | undefined {
    return new TradeStore(this.context.database).historyCoverage(accountId);
  }

  /** Whether older pages of the history remain to be read, which hurries the surface's cadence (`policy/cadence.ts`). */
  backfillPending(accountId: string): boolean {
    const coverage = this.coverage(accountId);
    return coverage !== undefined && !coverage.reachedEnd && !coverage.stopped;
  }

  /** The pages one walk may read. Isolated so a saboteur can read without end. */
  protected pagesPerWalk(): number {
    return TRADE_HISTORY_PAGES_PER_WALK;
  }

  /**
   * Whether a walk re-reads the trades Steam may still change: a pass the last walk's pages did not
   * finish, or a new one once `UNSETTLED_REREAD_EVERY_MS` has passed since the last began. Isolated so
   * a saboteur can begin one on every walk.
   */
  protected rereadDue(pass: TradeHistoryCoverage['reread'], nowMs: number): boolean {
    return pass === undefined || pass.afterTradeId !== undefined || nowMs - pass.startedAtSeconds * 1000 >= UNSETTLED_REREAD_EVERY_MS;
  }

  /**
   * Takes the endpoint's token for one more page of a walk already admitted. The broker charges a
   * walk one token; a walk of several pages is several requests to the venue, and is paced as such.
   * The token is fifteen seconds away, so a walk that may stop short waits for it only while nobody
   * wants the lane, and answers `false` when it handed the lane back instead (`N-READ-18`). Isolated
   * so a saboteur can page for free.
   */
  protected async admitPage(accountId: string, handBack?: () => boolean): Promise<boolean> {
    if (handBack) return this.context.governors.admitReadUnless(accountId, 'steam-web', TRADE_HISTORY_SURFACE, handBack);
    await this.context.governors.admitRead(accountId, 'steam-web', TRADE_HISTORY_SURFACE);
    return true;
  }

  // --- offers --------------------------------------------------------------

  protected async walkOffers(accountId: AccountId): Promise<TradeSyncResult> {
    const { database } = this.context;
    const startedAt = this.context.now();
    const offers: TradeOffer[] = [];
    let pagesWalked = 0;
    let cursor: number | undefined;
    let error: string | undefined;
    try {
      for (;;) {
        const page = await this.context.ports.trade.getTradeOffersPage(accountId, cursor);
        pagesWalked += 1;
        offers.push(...page.sent, ...page.received);
        if (page.nextCursor === null) break;
        if (pagesWalked >= MAX_OFFER_PAGES) throw new Error('offer-walk-page-limit');
        if (cursor !== undefined && page.nextCursor <= cursor) throw new Error('offer-cursor-did-not-advance');
        cursor = page.nextCursor;
      }
      const ids = new Set(offers.map((offer) => offer.offerId));
      if (ids.size !== offers.length) throw new Error('offer-walk-duplicate-ids');
      if (!offers.length && new TradeStore(database).committedTradeAssets(accountId, COMMITTING_STATUSES).length) throw new Error('offer-walk-suspicious-empty');
    } catch (caught) {
      error = errorMessage(caught);
    }

    const complete = error === undefined;
    let recorded = 0;
    const observationId = database.transaction(() => {
      // The newest complete walk before this one: the trade list reads an offer it did not show as ended.
      const listedSince = (database.statement(NEWEST_COMPLETE_OFFERS_SQL).get(accountId, TRADE_OFFERS_SURFACE) as { id: number | null }).id;
      const obs = database.insertObservation({
        accountId,
        surface: TRADE_OFFERS_SURFACE,
        startedAt,
        finishedAt: this.context.now(),
        complete,
        pagesWalked,
        totalExpected: offers.length,
        ...(error === undefined ? {} : { error })
      });
      // Offer rows are point facts: one that was read is true whether or not later pages
      // failed. Only the *set* claim — "these are all the offers" — needs a complete walk, and
      // that claim lives on the observation row, not on the rows themselves.
      this.offersListedSince = { observationId: obs, since: listedSince };
      try {
        for (const offer of offers) if (this.persistOffer(accountId, offer, obs)) recorded += 1;
      } finally {
        this.offersListedSince = undefined;
      }
      // An offer the previous complete walk showed and this one does not now reads as ended: a change to the trade
      // list as real as a written row, though nothing is written for it.
      const left = complete ? this.offersLeft(accountId, obs, listedSince) : 0;
      if (left > 0) database.touch(accountId, 'trade_offer', left);
      if (complete) {
        database.advanceCheckpoint({
          accountId,
          surface: TRADE_OFFERS_SURFACE,
          cursor: { walkedPages: pagesWalked },
          coveredThrough: this.context.now(),
          observationId: obs,
          now: this.context.now()
        });
      }
      return obs;
    });

    this.context.signals.emit({ kind: 'observed', accountId, surface: TRADE_OFFERS_SURFACE, complete, observationId });
    return { observationId, complete, pagesWalked, observed: offers.length, recorded, checkpointAdvanced: complete, ...(error ? { error } : {}) };
  }

  /**
   * Whether a page followed the cursor it was read after: every row new to this walk, none newer
   * than the cursor, and rows at all when Steam says there are more. A page that fails this is a
   * cursor that did not advance, which is what `navigating_back` produced for six weeks, and what
   * a walk must never read as progress (OBS-HIST-04). Isolated so a saboteur can believe the page.
   */
  protected follows(page: TradeHistoryPage, after: HistoryCursor, seen: ReadonlySet<string>): boolean {
    if (page.trades.some((trade) => seen.has(trade.tradeId))) return false;
    if (!page.trades.length && page.more) return false;
    const first = page.trades[0];
    return !(first && after.afterTradeId !== '' && Date.parse(first.initiatedAt) > after.afterTimeSeconds * 1000 + 999);
  }

  /**
   * Whether this walk's coverage joins up with what was already committed.
   *
   * Contiguity, not "the request returned". Reaching Steam's end covers everything; crossing the
   * previous committed boundary covers the gap between then and now. Anything else leaves a
   * hole, and a checkpoint moved over a hole is how the next sync skips history nobody ever saw
   * (TRD-05, N-TRD-03). It is a method rather than an expression so a wrong version of this one
   * judgement can be composed in and caught.
   */
  protected historyCoverageIsContiguous(walk: { failed: boolean; reachedEnd: boolean; crossedBoundary: boolean }): boolean {
    return !walk.failed && (walk.reachedEnd || walk.crossedBoundary);
  }

  /**
   * Where the top of the log joins the committed coverage: its newest trade, pulled back by the
   * overlap window. Only that: a top that had to reach the oldest trade Steam may still change as well
   * outran its pages on an account that trades often, and threw its coverage away on every walk
   * (`rereadFloorMs`, `N-TRD-21`).
   */
  protected historyBoundaryMs(accountId: AccountId): number {
    const previous = this.context.database.checkpoint(accountId, TRADE_HISTORY_SURFACE);
    return previous?.covered_through ? Date.parse(previous.covered_through) - HISTORY_OVERLAP_MS : Number.NEGATIVE_INFINITY;
  }

  /**
   * How far below the top a walk re-reads the trades Steam may still change, or `undefined` when
   * there are none.
   *
   * A trade-protected trade is listed at once, `status` 3, with `time_settlement` at the end of its
   * reversal period and no new asset ids until then; a reversal turns it to 12 inside that period
   * (csgomarketv3 trade-offer-state-endpoints.md, findings 2026-10-02). A walk that stopped at its
   * checkpoint would never read either change for a trade older than the checkpoint, so every trade
   * that no complete walk has seen past its settlement is read again, as is an accepted offer whose
   * trade the history has not shown yet. Bounded to a month, since escrow is at most fifteen days and
   * protection seven, and to the covered segment: below its boundary the backfill reads every trade
   * for the first time anyway. An accepted offer older than the segment pulled the re-read a month
   * down a log the backfill had barely begun.
   */
  protected rereadFloorMs(accountId: AccountId, coverage: TradeHistoryCoverage): number | undefined {
    const { database } = this.context;
    if (coverage.boundaryTradeId === '') return undefined;
    const lastWalk = database.raw().prepare(`SELECT MAX(started_at) AS at FROM observation WHERE account_id=? AND surface=? AND complete=1 AND error IS NULL`)
      .get(accountId, TRADE_HISTORY_SURFACE) as { at: string | null };
    const since = new Date(Math.max(Date.parse(this.context.now()) - UNSETTLED_REREAD_MS, coverage.boundaryTimeSeconds * 1000)).toISOString();
    const oldest = database.raw().prepare(`SELECT MIN(at) AS at FROM (
        SELECT initiated_at AS at FROM executed_trade WHERE account_id=? AND initiated_at>=?
          AND (status IN ('PENDING','ESCROW','UNKNOWN') OR (settled_at IS NOT NULL AND settled_at>=?))
        UNION ALL
        SELECT o.updated_at FROM trade_offer o WHERE o.account_id=? AND o.status='ACCEPTED' AND o.trade_id IS NOT NULL AND o.updated_at>=?
          AND NOT EXISTS (SELECT 1 FROM executed_trade t WHERE t.account_id=o.account_id AND t.trade_id=o.trade_id))`)
      .get(accountId, since, lastWalk.at ?? '', accountId, since) as { at: string | null };
    return oldest.at ? Date.parse(oldest.at) - HISTORY_OVERLAP_MS : undefined;
  }

  /**
   * One offer a walk read: written, with its message and its lines, only when something about it changed (every walk
   * rewrote every offer, historical ones included, and every line of each, measured 2026-11-20). An unchanged
   * one names the walk (`last_seen_obs`), which the trade list's `listed`, a delivery's offer match and a confirmation's
   * proof all read as "the latest walk showed it". Returns whether the read was the first at this state and time.
   */
  protected persistOffer(accountId: string, offer: TradeOffer, observationId: number): boolean {
    const { database } = this.context;
    const store = this.tradeStore();
    const status = offerStatus(offer.state);
    const row = {
      account_id: accountId,
      offer_id: offer.offerId,
      trade_id: offer.tradeId ?? null,
      // Steam's API speaks the other party's account32; the record keeps a SteamID64 (D14).
      counterparty_steam_id64: steamId64FromAccountId(offer.counterpartyId) ?? offer.counterpartyId,
      direction: offer.direction === 'sent' ? 'SENT' as const : 'RECEIVED' as const,
      state_code: offer.state,
      status,
      confirmation_method: offer.confirmationMethod ?? null,
      escrow_until: offer.escrowUntil ?? null,
      expires_at: offer.expiresAt ?? null,
      settlement_date: offer.settlementDate ?? null,
      created_at: offer.createdAt,
      updated_at: offer.updatedAt,
      observation_id: observationId
    };
    const lines = ([['GIVE', offer.give], ['RECEIVE', offer.receive]] as const)
      .flatMap(([side, sideLines]) => sideLines.map((line) => this.lineRow(accountId, { side, line, offerId: offer.offerId, tradeId: null, observationId })));
    const since = this.offersListedSince?.observationId === observationId ? this.offersListedSince.since : this.listedBefore(accountId, observationId);
    if (this.offerUnchanged(store, row, offer.message ?? null, lines, since)) {
      store.sawTradeOffer(accountId, offer.offerId, observationId);
      // A receipt links whichever of its two holdings is recorded second; a line read again may be the second.
      for (const line of lines) if (line.new_asset_id) this.linkReceipt(line.asset_id, line.new_asset_id, observationId);
      return false;
    }
    const { changed } = store.upsertTradeOffer(row);
    database.raw().prepare('UPDATE trade_offer SET message=? WHERE account_id=? AND offer_id=?').run(offer.message ?? null,accountId,offer.offerId);
    database.raw().prepare("DELETE FROM trade_line WHERE account_id=? AND offer_id=? AND line_key LIKE 'offer:%'").run(accountId,offer.offerId);
    for (const line of lines) this.writeLine(line);
    return changed;
  }

  /** The newest complete offers walk before this one, for an offer persisted outside a walk of the offers. */
  private listedBefore(accountId: string, observationId: number): number | null {
    return (this.context.database.statement(`${NEWEST_COMPLETE_OFFERS_SQL} AND id<?`).get(accountId, TRADE_OFFERS_SURFACE, observationId) as { id: number | null }).id;
  }

  /** The store the walks write offers and trades through. Isolated so a saboteur's store can forget a sighting. */
  protected tradeStore(): TradeStore {
    return new TradeStore(this.context.database);
  }

  /**
   * How many offers a complete walk stopped showing that the trade list read as listed (`TradeStore.offersLeftTheWalk`).
   * Isolated so a saboteur can count none.
   */
  protected offersLeft(accountId: string, observationId: number, listedSince: number | null): number {
    return this.tradeStore().offersLeftTheWalk(accountId, observationId, listedSince);
  }

  /** The walk of the offers being written, and the newest complete walk before it (`walkOffers`). */
  private offersListedSince: { observationId: number; since: number | null } | undefined;

  /**
   * Whether a read of an offer changes nothing the record holds of it (`TradeStore.offerUnchanged`). Isolated so a
   * saboteur can write every offer of every walk.
   */
  protected offerUnchanged(store: TradeStore, row: Parameters<TradeStore['offerUnchanged']>[0], message: string | null, lines: readonly TradeLineRow[], listedSince: number | null): boolean {
    return store.offerUnchanged(row, message, lines, listedSince);
  }

  /**
   * Whether a read of an executed trade changes nothing the record holds of it (`TradeStore.executedTradeUnchanged`).
   * Isolated beside `offerUnchanged`.
   */
  protected executedTradeUnchanged(store: TradeStore, row: Parameters<TradeStore['executedTradeUnchanged']>[0], lines: readonly TradeLineRow[]): boolean {
    return store.executedTradeUnchanged(row, lines);
  }

  // --- executed history ----------------------------------------------------

  /**
   * One walk of the account's executed trades: the newest pages down to what the record already
   * holds, then, while the walk's pages last, the trades Steam may still change, then older pages
   * below its boundary.
   *
   * The log is keyset-paged, newest first: an older page is read after the last row of the one
   * above it, so a boundary is a stable place to resume from, which an offset into the market
   * history is not. The top is read until a page's oldest trade is older than the committed
   * coverage (`historyBoundaryMs`: its newest trade less the overlap), which joins what was read to
   * the coverage. A first walk has nothing to join and reads at most its pages from the top; what it
   * read is the coverage, and the rest of the log is the backfill's, a few pages a walk until the
   * end. A later top that outran the walk's pages restarts the coverage at what was read, contiguous
   * from the newest trade, and what lay below is backfilled again (`history-coverage-rebased`), as
   * the market history does. Below a top that joined, the walk re-reads the covered trades Steam may
   * still change (`rereadFloorMs`) in passes of their own, and only then backfills. A page whose rows
   * the walk already holds, or that claims more rows while carrying none, is a cursor that did not
   * advance: it fails the top, and it stops the backfill with a reason, since a cursor that lies is
   * not a thing to reason past.
   *
   * A failed page of the top commits no coverage (rule 5), though every trade read is a fact worth
   * keeping (N-TRD-03). A failed page below it keeps what the pages before it reached: they were read
   * after one another in turn, so the segment is still contiguous and a pass resumes where it
   * stopped, and a refusal costs one page rather than the walk. The walk is incomplete either way, so
   * the broker holds the scope and answers no need from it.
   */
  protected async walkHistory(accountId: AccountId, pageSize: number, options: HistoryWalkOptions): Promise<TradeSyncResult> {
    const { database } = this.context;
    const startedAt = this.context.now();
    const previous = this.coverage(accountId);
    const boundaryMs = this.historyBoundaryMs(accountId);
    const heldRow = database.raw().prepare(`SELECT 1 FROM executed_trade WHERE account_id=? AND trade_id=?`);
    const seen = new Set<string>();
    const trades: ExecutedTrade[] = [];
    let pagesWalked = 0;
    let total: number | null = null;
    let error: string | undefined;
    let coverage: TradeHistoryCoverage | undefined;
    let coveredThrough: string | null = previous ? database.checkpoint(accountId, TRADE_HISTORY_SURFACE)?.covered_through ?? null : null;
    let rebased = false;
    let yielded = false;

    // A page past the first waits for its token; `null` when the walk handed its lane back instead.
    const read = async (after: HistoryCursor, handBack?: () => boolean): Promise<TradeHistoryPage | null> => {
      if (pagesWalked > 0 && !(await this.admitPage(accountId, handBack))) return null;
      const page = await this.context.ports.trade.getTradeHistoryPage(accountId, { ...after, maxTrades: pageSize });
      pagesWalked += 1;
      if (page.totalTrades !== null) total = page.totalTrades;
      if (!this.follows(page, after, seen)) throw new Error('history-cursor-did-not-advance');
      for (const trade of page.trades) seen.add(trade.tradeId);
      return page;
    };
    const oldestOf = (page: TradeHistoryPage): ExecutedTrade | undefined => page.trades[page.trades.length - 1];

    // 1. The top of the log, down to the covered segment.
    let newest: ExecutedTrade | undefined;
    let oldest: ExecutedTrade | undefined;
    let reachedEnd = false;
    let crossedBoundary = false;
    let outran = false;
    try {
      let cursor: HistoryCursor = { afterTimeSeconds: 0, afterTradeId: '' };
      for (;;) {
        // A first walk has nothing to join, so it may stop for a person as the backfill does.
        const page = await read(cursor, previous ? undefined : options.yield);
        if (!page) { outran = true; yielded = true; break; }
        trades.push(...page.trades);
        newest ??= page.trades[0];
        oldest = oldestOf(page) ?? oldest;
        if (!page.more) { reachedEnd = true; break; }
        if (oldest && Date.parse(oldest.initiatedAt) < boundaryMs) { crossedBoundary = true; break; }
        if (pagesWalked >= this.pagesPerWalk()) { outran = true; break; }
        cursor = cursorOf(oldest!);
      }
    } catch (caught) {
      error = errorMessage(caught);
    }
    const joined = this.historyCoverageIsContiguous({ failed: error !== undefined, reachedEnd, crossedBoundary });
    if (previous && joined) {
      const fresh = trades.filter((trade) => heldRow.get(accountId, trade.tradeId) === undefined).length;
      const deeper = oldest !== undefined && Date.parse(oldest.initiatedAt) < previous.boundaryTimeSeconds * 1000;
      coverage = {
        ...previous,
        ...(newest ? cursorOf(newest) : {}),
        ...(deeper ? { boundaryTimeSeconds: seconds(oldest!.initiatedAt), boundaryTradeId: oldest!.tradeId } : {}),
        coveredCount: previous.coveredCount + fresh,
        total: total ?? previous.total,
        reachedEnd: previous.reachedEnd || reachedEnd
      };
      if (newest) coveredThrough = newest.initiatedAt;
    } else if (joined || (error === undefined && outran)) {
      // The first segment, or a top that outran the walk's pages: the coverage is what was read, all of it just now.
      rebased = previous !== undefined;
      const reread = { startedAtSeconds: seconds(startedAt) };
      coverage = newest && oldest
        ? { ...cursorOf(newest), boundaryTimeSeconds: seconds(oldest.initiatedAt), boundaryTradeId: oldest.tradeId, coveredCount: trades.length, total, reachedEnd, reread }
        : { afterTimeSeconds: 0, afterTradeId: '', boundaryTimeSeconds: 0, boundaryTradeId: '', coveredCount: 0, total, reachedEnd, reread };
      coveredThrough = newest?.initiatedAt ?? null;
    }

    // 2. The trades Steam may still change, below the top and inside the coverage (`rereadFloorMs`). A
    // pass begins at most every `UNSETTLED_REREAD_EVERY_MS`, and one the walk's pages did not finish
    // resumes where they ran out, so a reversal period longer than a walk's pages is read over two.
    const pass = previous?.reread;
    const unfinished = pass?.afterTradeId !== undefined;
    if (previous && joined && coverage && oldest && this.rereadDue(pass, Date.parse(startedAt))) {
      // A pass resumes below the top, never over rows this walk has read.
      const resumes = unfinished && pass.afterTimeSeconds! < seconds(oldest.initiatedAt);
      let cursor: HistoryCursor = resumes ? { afterTimeSeconds: pass.afterTimeSeconds!, afterTradeId: pass.afterTradeId! } : cursorOf(oldest);
      const floorMs = this.rereadFloorMs(accountId, previous);
      let done = floorMs === undefined || (!resumes && Date.parse(oldest.initiatedAt) < floorMs);
      try {
        while (!done && pagesWalked < this.pagesPerWalk()) {
          const page = await read(cursor, options.yield);
          if (!page) { yielded = true; break; }
          trades.push(...page.trades);
          const last = oldestOf(page);
          // A page that reaches below the boundary has read into the backfill's ground, contiguous with the coverage.
          const at = page.trades.findIndex((trade) => trade.tradeId === coverage!.boundaryTradeId);
          const below = at >= 0 ? page.trades.length - at - 1 : page.trades.filter((trade) => seconds(trade.initiatedAt) < coverage!.boundaryTimeSeconds).length;
          if (below > 0) {
            coverage = { ...coverage, boundaryTimeSeconds: seconds(last!.initiatedAt), boundaryTradeId: last!.tradeId,
              coveredCount: coverage.coveredCount + below, total: total ?? coverage.total, reachedEnd: !page.more };
          }
          done = below > 0 || !page.more || !last || Date.parse(last.initiatedAt) < floorMs!;
          if (!done) cursor = cursorOf(last!);
        }
      } catch (caught) {
        if (errorMessage(caught) === 'history-cursor-did-not-advance') { coverage = { ...coverage, stopped: 'history-cursor-did-not-advance' }; done = true; }
        else error = errorMessage(caught);
      }
      coverage = { ...coverage, reread: { startedAtSeconds: unfinished ? pass.startedAtSeconds : seconds(startedAt), ...(done ? {} : cursor) } };
    }

    // 3. Older pages below the boundary, while the walk's pages last and nobody waits for the lane.
    try {
      while (error === undefined && coverage && !coverage.reachedEnd && !coverage.stopped && coverage.boundaryTradeId !== '' && pagesWalked < this.pagesPerWalk()) {
        let page: TradeHistoryPage | null;
        try {
          page = await read({ afterTimeSeconds: coverage.boundaryTimeSeconds, afterTradeId: coverage.boundaryTradeId }, options.yield);
        } catch (caught) {
          if (errorMessage(caught) === 'history-cursor-did-not-advance') { coverage = { ...coverage, stopped: 'history-cursor-did-not-advance' }; break; }
          throw caught;
        }
        if (!page) { yielded = true; break; }
        trades.push(...page.trades);
        const last = oldestOf(page);
        coverage = {
          ...coverage,
          coveredCount: coverage.coveredCount + page.trades.length,
          total: total ?? coverage.total,
          reachedEnd: !page.more,
          ...(last ? { boundaryTimeSeconds: seconds(last.initiatedAt), boundaryTradeId: last.tradeId } : {})
        };
      }
    } catch (caught) {
      error = errorMessage(caught);
    }

    const complete = error === undefined;
    let recorded = 0;
    const observationId = database.transaction(() => {
      const obs = database.insertObservation({
        accountId,
        surface: TRADE_HISTORY_SURFACE,
        startedAt,
        finishedAt: this.context.now(),
        complete,
        pagesWalked,
        totalExpected: total ?? trades.length,
        ...(error === undefined ? {} : { error })
      });
      // Trade rows are point facts: one that was read is true whether or not a later page failed.
      for (const trade of trades) if (this.persistTrade(accountId, trade, obs)) recorded += 1;
      // The coverage moves only with the rows that join it, in the transaction that writes them,
      // so a restart cannot keep the one without the other and a failed top cannot make the next
      // walk skip the trades it never saw.
      if (coverage) {
        database.advanceCheckpoint({ accountId, surface: TRADE_HISTORY_SURFACE, cursor: coverage, coveredThrough, observationId: obs, now: this.context.now() });
        if (rebased) database.addEvent(accountId, 'history-coverage-rebased', { surface: TRADE_HISTORY_SURFACE, coveredCount: coverage.coveredCount, total: coverage.total }, this.context.now());
        if (coverage.stopped && coverage.stopped !== previous?.stopped) database.addEvent(accountId, 'history-backfill-stopped', { surface: TRADE_HISTORY_SURFACE, reason: coverage.stopped, coveredCount: coverage.coveredCount }, this.context.now());
      }
      return obs;
    });

    this.context.signals.emit({ kind: 'observed', accountId, surface: TRADE_HISTORY_SURFACE, complete, observationId });
    return { observationId, complete, pagesWalked, observed: trades.length, recorded, checkpointAdvanced: coverage !== undefined,
      ...(coverage ? { coverage } : {}), ...(yielded ? { yielded } : {}), ...(error ? { error } : {}) };
  }

  /**
   * Writes one executed trade, its lines and — only if it settled — its ledger effect.
   *
   * Returns whether this call was the first to see the trade at this status, which is what a
   * replay assertion reads: the second walk of the same page records nothing new.
   */
  protected persistTrade(accountId: string, trade: ExecutedTrade, observationId: number): boolean {
    const { database } = this.context;
    const store = this.tradeStore();
    const status = tradeStatus(trade.status);
    const offerId = this.offerIdFor(accountId, trade.tradeId);
    const row = {
      account_id: accountId,
      trade_id: trade.tradeId,
      offer_id: offerId,
      counterparty_steam_id64: trade.counterpartySteamId64,
      status_code: trade.status,
      status,
      initiated_at: trade.initiatedAt,
      updated_at: trade.updatedAt ?? null,
      settled_at: trade.settledAt ?? null,
      reverses_trade_id: trade.rollbackOf ?? null,
      observation_id: observationId
    };
    const sides = [['GIVE', trade.given], ['RECEIVE', trade.received]] as const;
    const lines = sides.flatMap(([side, sideLines]) => sideLines.map((line) => this.lineRow(accountId, { side, line, offerId, tradeId: trade.tradeId, observationId })));
    // A trade read again as the record states it (every walk re-reads those still in their reversal period) names the
    // walk and writes nothing else. Its receipts and its ledger postings are asked again below, as on every read: both
    // are no-ops once made, and a posting deferred while a transfer was open is made on the first read after it closed.
    const unchanged = this.executedTradeUnchanged(store, row, lines);
    let changed = false;
    if (unchanged) {
      store.sawExecutedTrade(accountId, trade.tradeId, observationId);
      for (const line of lines) if (line.new_asset_id) this.linkReceipt(line.asset_id, line.new_asset_id, observationId);
    } else {
      changed = store.upsertExecutedTrade(row).changed;
      for (const line of lines) this.writeLine(line);
    }
    // The first read of a reversal is the fact a person is told of (delivery retries plan D11): once per
    // trade, however many walks read the 12 again. The return trade posts the items' way back itself.
    // The event is stamped when it was read; `reversedAt` is when Steam reversed it, the 12's `time_mod`
    // (the return's `time_init` is the same instant, capture 2026-10-27), so a reader can tell a reversal
    // the backfill only now reached from one that just happened.
    if (changed && status === 'REVERSED') {
      database.addEventOnce(accountId, 'trade-reversed', { tradeId: trade.tradeId, offerId, counterpartySteamId64: trade.counterpartySteamId64,
        assetIds: trade.given.map((line) => line.assetId), reversedAt: trade.updatedAt ?? trade.initiatedAt }, this.context.now());
    }

    if (settlesDelivery(status)) {
      for (const [side, lines] of sides) {
        for (const line of lines) this.postTradeEffect(accountId, trade, side, line, observationId);
      }
    } else if (reversesDelivery(status)) {
      // The original postings stay exactly as they were; a rollback is a *new linked* event
      // (DATA-03, TRD-07). Deleting them would erase the only record that the items ever moved.
      for (const [side, lines] of sides) {
        for (const line of lines) this.postRollback(accountId, trade, side, line, observationId);
      }
    }
    return changed;
  }

  /** Finish deferred postings from stored history, even after its overlap window has passed. */
  postObservedDelivery(accountId: string, tradeId: string): void {
    const row=new TradeStore(this.context.database).executedTrade(accountId,tradeId);
    if(!row || !settlesDelivery(tradeStatus(row.status_code))) return;
    const trade:ExecutedTrade={tradeId,counterpartySteamId64:row.counterparty_steam_id64,status:row.status_code,
      initiatedAt:row.initiated_at,...(row.updated_at?{updatedAt:row.updated_at}:{}),...(row.settled_at?{settledAt:row.settled_at}:{}),given:[],received:[],raw:{}};
    for(const line of new TradeStore(this.context.database).tradeLines(accountId,{tradeId})) {
      this.postTradeEffect(accountId,trade,line.side,{appId:line.app_id,contextId:line.context_id,assetId:line.asset_id,
        classId:line.class_id,instanceId:line.instance_id,quantity:line.quantity,...(line.new_asset_id?{newAssetId:line.new_asset_id}:{})},line.observation_id);
    }
  }

  protected postTradeEffect(accountId: string, trade: ExecutedTrade, side: 'GIVE' | 'RECEIVE', line: TradeLine, observationId: number): void {
    const pending = new TransferStore(this.context.database).batches().some(batch => !['DONE','ENDED','FAILED'].includes(batch.state)
      && (batch.account_id === accountId || batch.destination_account_id === accountId)
      && (JSON.parse(batch.assets_json) as Array<{assetId:string}>).some(asset => asset.assetId === line.assetId));
    if (pending) return; // Our transfers settle only after both complete GC inventories agree.
    new LedgerStore(this.context.database).postEconomicEvent({
      accountId,
      sourceKey: sourceKey(trade.tradeId, side, line),
      kind: side === 'RECEIVE' ? 'TRADE_RECEIPT' : 'TRADE_DISPOSAL',
      occurredAt: trade.settledAt ?? trade.updatedAt ?? trade.initiatedAt,
      quantity: line.quantity,
      // Steam names no price for a trade, and a trade is not a sale. Unknown stays unknown.
      amountCents: null,
      tradeId: trade.tradeId,
      observationId
    }, this.context.now());
  }

  protected postRollback(accountId: string, trade: ExecutedTrade, side: 'GIVE' | 'RECEIVE', line: TradeLine, observationId: number): void {
    const original = sourceKey(trade.tradeId, side, line);
    if (!new LedgerStore(this.context.database).economicEvent(accountId, original)) return;
    new LedgerStore(this.context.database).postEconomicEvent({
      accountId,
      sourceKey: `${original}:rollback:${trade.status}`,
      kind: 'CORRECTION',
      occurredAt: trade.updatedAt ?? trade.settledAt ?? trade.initiatedAt,
      quantity: line.quantity,
      amountCents: null,
      correctsSourceKey: original,
      tradeId: trade.tradeId,
      observationId
    }, this.context.now());
  }

  protected persistLine(accountId: string, input: {
    side: 'GIVE' | 'RECEIVE'; line: TradeLine; offerId: string | null; tradeId: string | null; observationId: number;
  }): void {
    this.writeLine(this.lineRow(accountId, input));
  }

  /** A line as the record keeps it, and the receipt it names. */
  private writeLine(row: TradeLineRow): void {
    new TradeStore(this.context.database).upsertTradeLine(row);
    if (row.new_asset_id) this.linkReceipt(row.asset_id, row.new_asset_id, row.observation_id);
  }

  /** One line as a write would leave it: what the read said, and the holdings its asset id may name. */
  private lineRow(accountId: string, input: {
    side: 'GIVE' | 'RECEIVE'; line: TradeLine; offerId: string | null; tradeId: string | null; observationId: number;
  }): TradeLineRow {
    const { line } = input;
    const candidates = this.candidatesFor(accountId, line);
    return {
      account_id: accountId,
      line_key: lineKey(input.tradeId, input.offerId, input.side, line),
      trade_id: input.tradeId,
      offer_id: input.offerId,
      side: input.side,
      app_id: line.appId,
      context_id: line.contextId,
      asset_id: line.assetId,
      new_asset_id: line.newAssetId ?? null,
      class_id: line.classId,
      instance_id: line.instanceId,
      quantity: line.quantity,
      market_hash_name: line.marketHashName ?? null,
      attributes_json: JSON.stringify({
        ...(line.type === undefined ? {} : { type: line.type }),
        ...(line.tradable === undefined ? {} : { tradable: line.tradable }),
        ...(line.marketable === undefined ? {} : { marketable: line.marketable }),
        ...(line.missing === undefined ? {} : { missing: line.missing })
      }),
      // A candidate is a candidate. One match is recorded as the local identity; zero or several
      // stay unresolved rather than becoming an invented lineage (ITEM-05, N-QTY-04).
      local_id: candidates.length === 1 ? candidates[0]! : null,
      candidates_json: JSON.stringify(candidates),
      observation_id: input.observationId
    };
  }

  /**
   * The receipt as lineage (holdings plan D5). A walk that inserts the receiving row links it from
   * a line already stored; a line read after that row exists has to link it here, or a trade read
   * second leaves the two holdings unconnected.
   */
  protected linkReceipt(assetId: string, newAssetId: string, observationId: number): void {
    new HoldingsStore(this.context.database).linkTradeLine(assetId, newAssetId, observationId, this.context.now());
  }

  /**
   * Local rows this line might be, by asset id only.
   *
   * A trade reissues asset ids, so the *old* id is the only thing a give line can be matched on
   * and a receive line's `newAssetId` the only thing its result can. Each names a holding, never
   * the object across the trade: that link is `item_lineage`, written from the receipt.
   */
  protected candidatesFor(accountId: string, line: TradeLine): string[] {
    const { database } = this.context;
    const found = new Set<string>();
    for (const assetId of [line.assetId, line.newAssetId].filter((id): id is string => Boolean(id))) {
      const item = database.itemByAssetId(accountId, assetId);
      if (item) found.add(item.local_id);
    }
    return [...found].sort();
  }

  /** The offer that produced this trade, when one was observed. Never the other way round. */
  protected offerIdFor(accountId: string, tradeId: string): string | null {
    const row = this.context.database.raw()
      .prepare(`SELECT offer_id FROM trade_offer WHERE account_id=? AND trade_id=?`)
      .get(accountId, tradeId) as { offer_id: string } | undefined;
    return row?.offer_id ?? null;
  }

  /**
   * Offers that still pledge items, for the store/list preflight (TRD-06).
   *
   * Reads persisted rows only: a precondition that reached for the network would make every
   * batch admission wait on Steam.
   */
  committedAssets(accountId: string): Map<string, { offerId: string; status: string }> {
    const map = new Map<string, { offerId: string; status: string }>();
    for (const row of new TradeStore(this.context.database).committedTradeAssets(accountId, COMMITTING_STATUSES)) {
      map.set(row.asset_id, { offerId: row.offer_id, status: row.status });
    }
    return map;
  }
}

/** Whether Steam answered the action's latest request by asking for a confirmation, which only a person gives. */
function awaitsConfirmation(database: EngineDatabase, action: ActionRow): boolean {
  try {
    const raw = JSON.parse(database.latestAttempt(action.id)?.response_ref ?? 'null') as Record<string, unknown> | null;
    return raw !== null && typeof raw === 'object'
      && (raw['needs_mobile_confirmation'] === true || raw['needs_mobile_app_confirmation'] === true || raw['needs_email_confirmation'] === true);
  } catch {
    return false;
  }
}

/** How an offer that is not open reads in a reason: "Steam shows the offer …". */
const OFFER_ENDINGS: Readonly<Record<string, string>> = {
  ACCEPTED: 'accepted', ESCROW: 'accepted, with the items on hold', DECLINED: 'declined', CANCELLED: 'cancelled by the other party',
  EXPIRED: 'expired', INVALID_ITEMS: 'ended because an item in it is no longer available', COUNTERED: 'countered',
  CANCELLED_BY_SECOND_FACTOR: 'cancelled because its confirmation was declined or timed out', INVALID: 'invalid',
  PENDING_CONFIRMATION: 'waiting for the other party to confirm it', UNKNOWN: 'in a state this app does not recognise', ACTIVE: 'open'
};
function offerEnding(status: string): string {
  return OFFER_ENDINGS[status] ?? status.toLowerCase().replaceAll('_', ' ');
}

/** `(trade, side, asset)` — stable across replays and independent of page position. */
function sourceKey(tradeId: string, side: 'GIVE' | 'RECEIVE', line: TradeLine): string {
  return `trade:${tradeId}:${side}:${line.assetId}`;
}

function lineKey(tradeId: string | null, offerId: string | null, side: 'GIVE' | 'RECEIVE', line: TradeLine): string {
  return `${tradeId ? `trade:${tradeId}` : `offer:${offerId ?? ''}`}:${side}:${line.assetId}`;
}

/** The keyset a page after this trade is read with: Steam's own `time_init` and `tradeid`. */
function cursorOf(trade: ExecutedTrade): HistoryCursor {
  return { afterTimeSeconds: seconds(trade.initiatedAt), afterTradeId: trade.tradeId };
}

function seconds(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}
