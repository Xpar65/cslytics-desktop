import { buyerPaysFor } from '@cslytics/ports';
import { feeTermsNow, latestWalletStatement } from '../../kernel/wallet-terms.js';
import type { EngineDatabase } from '../../db/database.js';
import { appliedPredicates, type AppliedRequirement, type WearBand } from '../../db/inventory-query.js';
import { MarketplaceStore } from '../../db/marketplace.js';
import { CSFLOAT_CURRENCY } from '../../db/csfloat.js';
import { PRICE_CHANGE, nextPriceChangeAt } from '../../kernel/price-cadence.js';
import { AuthorityStore } from '../../db/authority.js';
import type { CommandAuthority } from '../../db/alphabets.js';
import { OPEN_STEP_STATES_SQL } from '../../db/work.js';
import { priceChangeConfirmer } from '../../kernel/listing-price.js';
import { PAGE_READS, assertAccountScope, queryPage, type PageEnvelope } from './paging.js';

/**
 * Every advertisement an account has standing, on every venue, in one list.
 *
 * The per-venue screens answer "what is on Steam for this account" and "what is on CSFloat for
 * this account". Neither answers the question a seller with three accounts and two venues
 * actually asks, which is "what have I got listed" — and answering it by reading two screens per
 * account is how a listing is forgotten.
 *
 * Three things this read refuses to do, each because the alternative is a plausible lie:
 *
 *  - **It never converts.** Steam prices in the seller's wallet currency and CSFloat in US
 *    dollars. There is no FX source in this app (`cslytics-app-docs/steam/wallet.md`: the engine
 *    never values an item), so `summariseListings` groups money by venue *and* currency and the
 *    caller shows the groups. A single headline figure would be a number nobody can act on.
 *  - **It never guesses a currency.** A Steam listing is priced in the wallet currency of the
 *    account that holds it, so it is read from that account's last wallet snapshot; an account
 *    whose wallet has never been observed gets `null`, which renders as an amount without a
 *    symbol rather than as dollars.
 *  - **It never claims proceeds it was not told.** `receiveCents` is Steam's seller-receives
 *    figure. CSFloat reports the buyer price and keeps fees to itself, so its rows carry `null`
 *    — not the buyer price again, and not zero.
 *
 * Names are the venues' own (`hash_name`), which is observed evidence about the listing and is
 * already in both tables — the same standing `trade_line.market_hash_name` has in DATA-INDEX.
 * Identity keys travel beside them so the host can attach a picture; the engine attaches none.
 */
export type ListingVenue = 'STEAM' | 'CSFLOAT';
/** `seen` is `firstSeenAt`: the one date both venues' rows carry, and never a stand-in for `createdAt`. */
export type ListingSort = 'name' | 'price' | 'float' | 'seen';
export type ListingSortDirection = 'asc' | 'desc';
/**
 * What the Listings page narrows by: the inventory's filter, less what only an item in hand has.
 *
 * Two kinds of name, kept apart for the same reason `InventoryFilter` keeps them apart. `search`
 * is the venue's own `hash_name`, or a listing number — observed evidence already on both listing
 * tables, so the engine answers it. `matchKeys` and `wearBands` are the catalogue's answer to an
 * item, collection, rarity, quality or normalised-float chip, resolved by the host into identity
 * keys and ranges before the command arrives. The empty-versus-absent rule is `InventoryFilter`'s:
 * `matchKeys: []` is "a name filter matched nothing", never "no filter".
 *
 * Location, storage unit, lock and tradability are absent on purpose. A listed item is at the
 * venue by definition, and none of those questions has an answer for it.
 */
export type ListingFilter = {
  venue?: ListingVenue | undefined;
  state?: string | undefined;
  /** Substrings of the venue's name for the item, or listing numbers. Any one term qualifies a row. */
  search?: readonly string[] | undefined;
  matchKeys?: readonly string[] | undefined;
  minWear?: number | undefined;
  maxWear?: number | undefined;
  paintSeed?: number | undefined;
  wearBands?: readonly WearBand[] | undefined;
  /** What must be applied to the listed item, asked of the holding the listing names; one that names none has nothing applied that this app saw. */
  applied?: readonly AppliedRequirement[] | undefined;
  /**
   * Only the listings that name one of these holdings. A listing names its holding by the row a
   * walk bound it to or by the asset id a list → cancel keeps (rule 3), and either answers, as
   * `db/commitment.ts` asks whether a holding is listed: an item's `steamListed` or
   * `csfloatListed` and the listings this finds for it are one question. The item inspector asks
   * it of the items it shows. `[]` matches nothing.
   */
  holdings?: readonly ListingHolding[] | undefined;
};
/** A holding as a listing may name it. */
export type ListingHolding = { accountId: string; localId: string; assetId?: string | null | undefined };
export type ListingPageRequest = {
  accountIds: readonly string[];
  pageSize?: number | undefined;
  cursor?: string | undefined;
  sort?: ListingSort | undefined;
  direction?: ListingSortDirection | undefined;
  filter?: ListingFilter | undefined;
};

export type ListingPageRow = {
  accountId: string;
  venue: ListingVenue;
  listingId: string;
  /** What the venue itself calls the item. Never a catalogue name; the engine holds none. */
  hashName: string;
  /** The venue's own state word, unmapped. `labels.ts` in the host turns it into English. */
  state: string;
  /** What a buyer pays. The one money figure both venues report, so the only comparable one. */
  buyerPriceCents: number;
  /** What the seller receives. Steam names it; CSFloat does not, and `null` says exactly that. */
  receiveCents: number | null;
  /** Steam `ECurrencyCode`. `null` is a wallet this app has not observed, never a default. */
  currency: number | null;
  localId: string | null;
  assetId: string;
  matchKey: string;
  defIndex: number | null;
  paintIndex: number | null;
  quality: number | null;
  paintWear: number | null;
  paintSeed: number | null;
  holdUntil: string | null;
  /** 0/1 as SQLite stores it: a Steam listing waiting on a phone tap this app never makes. */
  awaitingConfirmation: number;
  /** When the venue says it was listed. CSFloat names it; Steam's walk does not, and `null` says so. */
  createdAt: string | null;
  /**
   * When the walk that first saw this row finished: the earliest this app can vouch for the
   * listing. Never a stand-in for `createdAt` — a listing made elsewhere is older than this.
   */
  firstSeenAt: string | null;
  /** When the walk that last saw this row finished, and whether that walk completed (rule 5). */
  observedAt: string | null;
  observationComplete: number;
  /**
   * When this app last changed the listing's price: for a Steam listing the later of its last
   * settled price change in place and its create attempt when that was a relist's; the last CSFloat
   * reprice that ended done, on its answer or on a read. `null` is a listing never repriced from here.
   */
  lastPriceChangeAt: string | null;
  /**
   * The earliest the venue's price-change cadence admits another change (`kernel/price-cadence.ts`);
   * `null` is now. On Steam it binds a strategy's change and a relist; a person's change in place
   * is bound by `repriceReadyAt` alone.
   */
  nextPriceChangeAt: string | null;
  /**
   * When Steam's cooldown on this listing's price ends, as an ISO-8601 instant like every time on
   * this row: Steam takes one price change per listing every five minutes, counted from when it
   * went live and from every change it accepted. `null` is not known to be in cooldown, which is
   * every CSFloat row and a Steam listing nothing has timed. A change asked for before it is
   * admitted and sent when it ends.
   */
  repriceReadyAt: string | null;
  /**
   * A lower price Steam has accepted for this listing and holds until it is confirmed: what the
   * seller would receive and a buyer pay, when Steam answered that it holds it (an ISO-8601
   * instant), and who confirms it. The listing is still on the market at the prices this row
   * carries. `null` when none waits, and on every CSFloat row. `awaitingConfirmation` is a
   * different wait: the listing itself is not live yet.
   */
  pendingPriceChange: { receiveCents: number; buyerCents: number; askedAt: string; confirmBy: 'phone' | 'email' } | null;
  /**
   * Who may act on the listing's holding (strategy authority plan D5): `HUMAN` a person holds it and
   * a strategy's change is refused, `STRATEGY` a strategy may act, `null` nobody has said, or the
   * listing names no holding this app knows.
   */
  authority: CommandAuthority | null;
};

/** Money for one venue in one currency. Two currencies are two rows, never one sum (BUY-09). */
export type ListingMoneyBucket = {
  venue: ListingVenue;
  currency: number | null;
  listings: number;
  buyerPriceCents: number;
  receiveCents: number | null;
};
/** The states actually present in the scope, so the caller can offer no dead filter option. */
export type ListingStateBucket = { venue: ListingVenue; state: string; listings: number };
/**
 * What the figures rest on, per account and venue.
 *
 * A listings page built on a walk that did not finish is a floor, not a book, and the only way
 * for the caller to say so is to be told. `observedAt: null` is "never walked", which is not the
 * same claim as "walked and empty" — rule 5 in the read model, the way `SurfaceEvidence` carries
 * it for the portfolio.
 */
export type ListingCoverageRow = { accountId: string; venue: ListingVenue; observedAt: string | null; complete: number };
export type ListingsSummary = {
  accountIds: string[];
  money: ListingMoneyBucket[];
  states: ListingStateBucket[];
  coverage: ListingCoverageRow[];
};

export { CSFLOAT_CURRENCY } from '../../db/csfloat.js';

const STEAM_SURFACE = 'steam-market';
const CSFLOAT_SURFACE = 'csfloat-stall';

/**
 * Steam's identity expression, spelled for an aliased `item`.
 *
 * It must stay identical to `IDENTITY_MATCH_SQL` in `db/inventory-query.ts` — the catalogue
 * resolves a key or it does not, and two spellings of the same key resolve differently.
 */
const ITEM_MATCH_SQL = "i.def_index || ':' || IFNULL(i.paint_index,'') || ':' || i.quality || ':' || IFNULL(i.kit,'')";

type Param = string | number | null;
type Branch = { sql: string; params: Param[] };

/**
 * Open listings for a scope, newest walk's view of them, across both venues.
 *
 * `ABSENT` Steam rows are excluded: that status is written only by a *complete* walk that no
 * longer saw the listing, so leaving them in would fill a page called Listings with things that
 * are not listed. What happened to them is the Orders and History books, which keep the record.
 */
export function pageListings(database: EngineDatabase, request: ListingPageRequest): PageEnvelope<ListingPageRow> {
  const accounts = assertAccountScope(database, request.accountIds);
  const sort: ListingSort = request.sort ?? 'name';
  const direction: ListingSortDirection = request.direction ?? 'asc';
  const { sql, params } = union(accounts, request.filter ?? {});
  const page = queryPage<ListingPageRow & { sortValue?: unknown }>(
    database,
    { ...request, sort, direction },
    'listings',
    PAGE_READS.listings,
    `SELECT *, ${sortValue(sort, direction)} AS sortValue FROM (${sql})`,
    params,
    ['sortValue', 'accountId', 'venue', 'listingId']
  );
  if (page.kind === 'page') {
    for (const row of page.rows) {
      // The sort column is the cursor's business, not the row's.
      delete row.sortValue;
      // The plain interval: a read does not know the price to come, so it cannot say whether the
      // drift exception would apply (`priceChangeRefusal` does, at admission). On Steam it is when
      // a relist may follow; a change in place waits for `repriceReadyAt` alone.
      row.nextPriceChangeAt = row.lastPriceChangeAt ? nextPriceChangeAt(row.lastPriceChangeAt, PRICE_CHANGE[row.venue === 'STEAM' ? 'steam' : 'csfloat']) : null;
      row.authority = null;
      row.pendingPriceChange = null;
    }
    // Whose each holding is, and which lower prices wait for a confirmation, each asked once per account for the whole page.
    const store = new AuthorityStore(database);
    for (const accountId of new Set(page.rows.map((row) => row.accountId))) {
      const rows = page.rows.filter((row) => row.accountId === accountId && row.localId);
      const say = new Map(store.say(accountId, rows.map((row) => row.localId!)).map((entry) => [entry.localId, entry.authority]));
      for (const row of rows) row.authority = say.get(row.localId!) ?? null;
      const pending = pendingPriceChanges(database, accountId);
      for (const row of page.rows) {
        if (row.accountId === accountId && row.venue === 'STEAM') row.pendingPriceChange = pending.get(row.listingId) ?? null;
      }
    }
  }
  return page;
}

/**
 * The account's lower prices Steam holds until they are confirmed, by listing: each an open price
 * change whose own answer said so (`MarketService.recordPriceAnswer`). The seller price is the
 * change's frozen one, the buyer price follows from it by the fee rule at the time it was asked,
 * and who confirms is read from the stored answer.
 */
function pendingPriceChanges(database: EngineDatabase, accountId: string): Map<string, NonNullable<ListingPageRow['pendingPriceChange']>> {
  const rows = database.raw().prepare(`SELECT s.target_id AS listingId, s.params_json AS params, t.finished_at AS askedAt, t.response_ref AS response
    FROM work_step s INDEXED BY work_step_account_state
    JOIN action a ON a.id=s.action_id
    JOIN attempt t ON t.id=(SELECT p.id FROM attempt p WHERE p.action_id=a.id ORDER BY p.rowid DESC LIMIT 1)
    WHERE s.account_id=? AND s.state IN ${OPEN_STEP_STATES_SQL} AND s.kind='EDIT_PRICE'
      AND a.state='AWAITING_OBSERVATION' AND a.resolution='AWAITING_CONFIRMATION'`).all(accountId) as
    Array<{ listingId: string | null; params: string | null; askedAt: string | null; response: string | null }>;
  const pending = new Map<string, NonNullable<ListingPageRow['pendingPriceChange']>>();
  // The wallet's own stated minimum when it has stated one; the fee table as it stood when Steam answered otherwise.
  const wallet = rows.length > 0 ? latestWalletStatement(database, accountId) : null;
  for (const row of rows) {
    const terms = JSON.parse(row.params ?? 'null') as { priceReceiveCents?: number; currency?: number } | null;
    if (!row.listingId || !row.askedAt || !terms?.priceReceiveCents) continue;
    pending.set(row.listingId, {
      receiveCents: terms.priceReceiveCents,
      buyerCents: buyerPaysFor('steam', terms.priceReceiveCents, feeTermsNow(wallet, row.askedAt, terms.currency ?? null)),
      askedAt: row.askedAt,
      confirmBy: priceChangeConfirmer(row.response) ?? 'phone'
    });
  }
  return pending;
}

/**
 * The value a page is ordered by, never null.
 *
 * A keyset cursor compares row values, and a comparison with NULL is neither before nor after, so
 * a null in the first key strands every row behind it. A listing with no float (a case, a sticker)
 * or a row whose first sighting is unknown is given a stand-in that sorts it **last** whichever
 * way the page runs, rather than first on the way up and last on the way down.
 */
function sortValue(sort: ListingSort, direction: ListingSortDirection): string {
  const descending = direction === 'desc';
  if (sort === 'price') return 'buyerPriceCents';
  if (sort === 'float') return `IFNULL(paintWear, ${descending ? -1 : 2})`;
  if (sort === 'seen') return `IFNULL(firstSeenAt, '${descending ? '' : '~'}')`;
  return 'hashName';
}

/**
 * The figures above the list, and the evidence under them.
 *
 * `states` deliberately ignores both `venue` and `state`: it is the set of options the caller
 * offers, and an option list narrowed by the option already chosen leaves exactly one of itself.
 * It honours every item filter — names, identity, float, pattern — because those are what the
 * user is looking *through*. `money` honours the whole filter, so the figures describe the rows on
 * screen rather than a different set.
 */
export function summariseListings(database: EngineDatabase, request: ListingPageRequest): ListingsSummary {
  const accounts = assertAccountScope(database, request.accountIds);
  const filter = request.filter ?? {};
  const raw = database.raw();

  const full = union(accounts, filter);
  const money = raw.prepare(`SELECT venue, currency, COUNT(*) AS listings,
      COALESCE(SUM(buyerPriceCents),0) AS buyerPriceCents, SUM(receiveCents) AS receiveCents
    FROM (${full.sql}) GROUP BY venue, currency ORDER BY venue, currency`).all(...full.params) as ListingMoneyBucket[];

  const options = union(accounts, { ...filter, venue: undefined, state: undefined });
  const states = raw.prepare(`SELECT venue, state, COUNT(*) AS listings
    FROM (${options.sql}) GROUP BY venue, state ORDER BY venue, state`).all(...options.params) as ListingStateBucket[];

  const marketplace = new MarketplaceStore(database);
  const coverage: ListingCoverageRow[] = [];
  for (const accountId of accounts) {
    // Steam is every account's venue, so an account with no walk still gets a row saying so.
    // CSFloat is an account's venue once a key has been attached *or* once the stall has been
    // walked — a key that was later removed does not make the book that was read stop mattering.
    // An account that has never done either gets no line, because reporting the coverage of a
    // venue it does not use would be answering a question nobody asked.
    coverage.push(evidence(database, accountId, 'STEAM', STEAM_SURFACE));
    const stall = database.latestObservation(accountId, CSFLOAT_SURFACE);
    if (stall || marketplace.connection(accountId, 'csfloat')) {
      coverage.push({
        accountId,
        venue: 'CSFLOAT',
        observedAt: stall?.finished_at ?? null,
        complete: stall?.complete === 1 ? 1 : 0
      });
    }
  }
  return { accountIds: accounts, money, states, coverage };
}

function evidence(database: EngineDatabase, accountId: string, venue: ListingVenue, surface: string): ListingCoverageRow {
  const observation = database.latestObservation(accountId, surface);
  return {
    accountId,
    venue,
    observedAt: observation?.finished_at ?? null,
    complete: observation?.complete === 1 ? 1 : 0
  };
}

function union(accounts: readonly string[], filter: ListingFilter): Branch {
  const branches: Branch[] = [];
  if (filter.venue !== 'CSFLOAT') branches.push(steamBranch(accounts, filter));
  if (filter.venue !== 'STEAM') branches.push(csfloatBranch(accounts, filter));
  // A venue filter naming neither venue cannot happen through the schema, but an empty union is
  // not valid SQL, so say "no rows" explicitly rather than building something that throws.
  if (branches.length === 0) return { sql: 'SELECT NULL AS accountId WHERE 0', params: [] };
  const inner = {
    sql: branches.map((branch) => branch.sql).join('\nUNION ALL\n'),
    params: branches.flatMap((branch) => branch.params)
  };
  const item = itemPredicate(filter);
  if (!item.sql) return inner;
  // The CTEs come first in the text, so their parameters come first in the list.
  const lists = item.lists.length ? `WITH ${item.lists.join(', ')} ` : '';
  return { sql: `${lists}SELECT * FROM (${inner.sql}) WHERE ${item.sql}`, params: [...item.listParams, ...inner.params, ...item.params] };
}

/**
 * The questions about the *item* a listing advertises, asked once over both venues.
 *
 * They are asked of the projected columns rather than inside each branch, because by then a
 * CSFloat row's identity has already been taken from its associated local item where one exists
 * (`csfloatBranch`), and the two venues answer them identically. A listing whose identity is not
 * known — a Steam row with no local item — has an empty key and no float, so it fails an identity
 * or float question rather than passing it: nothing is concluded about an item nobody identified.
 *
 * Each predicate is `InventoryFilter`'s, spelled over these columns; `inventoryQuery` in
 * `db/inventory-query.ts` is the one to keep this in step with. Its key lists travel the same way,
 * as one JSON value each read by a CTE, so a list's length never reaches SQLite's parameter limit.
 */
function itemPredicate(filter: ListingFilter): Branch & { lists: string[]; listParams: Param[] } {
  const clauses: string[] = [];
  const params: Param[] = [];
  const lists: string[] = [];
  const listParams: Param[] = [];
  const terms = (filter.search ?? []).map((term) => term.trim()).filter(Boolean);
  if (terms.length) {
    clauses.push(`(${terms.map(() => `hashName LIKE ? ESCAPE '\\' OR listingId=?`).join(' OR ')})`);
    for (const term of terms) params.push(like(term), term);
  }
  if (filter.matchKeys) {
    if (filter.matchKeys.length === 0) clauses.push('0');
    else {
      lists.push('named(key) AS MATERIALIZED (SELECT value FROM json_each(?))');
      listParams.push(JSON.stringify(filter.matchKeys));
      clauses.push('matchKey IN (SELECT key FROM named)');
    }
  }
  if (filter.minWear !== undefined) { clauses.push('paintWear IS NOT NULL AND paintWear>=?'); params.push(filter.minWear); }
  if (filter.maxWear !== undefined) { clauses.push('paintWear IS NOT NULL AND paintWear<=?'); params.push(filter.maxWear); }
  if (filter.paintSeed !== undefined) { clauses.push('paintSeed=?'); params.push(filter.paintSeed); }
  if (filter.holdings) {
    if (filter.holdings.length === 0) clauses.push('0');
    else {
      lists.push(`held(account, local, asset) AS MATERIALIZED (SELECT json_extract(value, '$.accountId'), json_extract(value, '$.localId'), json_extract(value, '$.assetId') FROM json_each(?))`);
      listParams.push(JSON.stringify(filter.holdings.map((holding) => ({ accountId: holding.accountId, localId: holding.localId, assetId: holding.assetId ?? null }))));
      clauses.push('EXISTS (SELECT 1 FROM held h WHERE h.account=accountId AND (h.local=localId OR h.asset=assetId))');
    }
  }
  if (filter.wearBands) {
    // Each band is its own key set with its own absolute bounds, exactly as in inventory: the same
    // normalised position is a different float in a 0–0.4 skin than in a 0–1 one.
    const bands = filter.wearBands.filter((band) => band.matchKeys.length > 0);
    if (bands.length === 0) clauses.push('0');
    else {
      lists.push(`band(key, low, high) AS MATERIALIZED (SELECT k.value, json_extract(b.value, '$.minWear'), json_extract(b.value, '$.maxWear')
        FROM json_each(?) b, json_each(b.value, '$.matchKeys') k)`);
      listParams.push(JSON.stringify(bands));
      clauses.push('paintWear IS NOT NULL AND EXISTS (SELECT 1 FROM band b WHERE b.key=matchKey AND paintWear BETWEEN b.low AND b.high)');
    }
  }
  // Asked of the holding the row names, as the inventory asks it of its own rows.
  const applied = appliedPredicates(filter.applied ?? [], { account: 'accountId', local: 'localId' });
  lists.push(...applied.lists);
  listParams.push(...applied.listParams);
  clauses.push(...applied.clauses);
  return { sql: clauses.join(' AND '), params, lists, listParams };
}

/** Steam's book: the listings the last complete walk showed, in Steam's own bucket words. */
function steamBranch(accounts: readonly string[], filter: ListingFilter): Branch {
  const params: Param[] = [];
  let where = `m.account_id IN (${accounts.map(() => '?').join(',')}) AND m.venue='steam' AND m.side='SELL' AND m.first_seen_obs IS NOT NULL AND m.gone_obs IS NULL`;
  params.push(...accounts);
  if (filter.state) { where += ' AND s.raw_bucket=?'; params.push(filter.state); }
  return {
    sql: `SELECT m.account_id AS accountId, 'STEAM' AS venue, m.venue_order_id AS listingId,
        m.hash_name AS hashName, s.raw_bucket AS state,
        s.buyer_price_cents AS buyerPriceCents, m.price_cents AS receiveCents,
        COALESCE(m.currency, (SELECT w.currency FROM wallet_snapshot w WHERE w.account_id=m.account_id ORDER BY w.id DESC LIMIT 1)) AS currency,
        m.local_id AS localId, m.asset_id AS assetId,
        IFNULL(${ITEM_MATCH_SQL}, '') AS matchKey,
        i.def_index AS defIndex, i.paint_index AS paintIndex, i.quality AS quality,
        i.paint_wear AS paintWear, i.paint_seed AS paintSeed,
        m.transactable_after AS holdUntil, CASE WHEN s.raw_bucket='PENDING_CONFIRMATION' THEN 1 ELSE 0 END AS awaitingConfirmation,
        NULL AS createdAt, f.finished_at AS firstSeenAt,
        o.finished_at AS observedAt, IFNULL(o.complete,0) AS observationComplete,
        (SELECT MAX(changed.at) FROM (
          SELECT a.created_at AS at FROM action a JOIN work_step w ON w.id=a.step_id JOIN command c ON c.id=w.command_id
            WHERE a.id=m.action_id AND c.kind='RELIST'
          UNION ALL
          SELECT MAX(w.updated_at) FROM work_step w INDEXED BY work_step_target
            WHERE w.account_id=m.account_id AND w.kind='EDIT_PRICE' AND w.target_id=m.venue_order_id AND w.state='DONE') changed) AS lastPriceChangeAt,
        NULL AS nextPriceChangeAt, s.reprice_ready_at AS repriceReadyAt
      FROM venue_order m
      JOIN steam_order s ON s.account_id=m.account_id AND s.order_id=m.order_id
      LEFT JOIN item i ON i.local_id=m.local_id AND i.account_id=m.account_id
      LEFT JOIN observation f ON f.id=m.first_seen_obs
      LEFT JOIN observation o ON o.id=m.last_seen_obs
      WHERE ${where}`,
    params
  };
}

/**
 * CSFloat's book: the listings the last complete stall walk showed, with identity taken from the
 * local item where the association exists.
 *
 * The venue's item body carries its own tuple but no `kit`, and a key spelled with an empty kit
 * is a different key from one spelled with the item's. So the row's binding — which is where
 * `CsfloatStore.associate` recorded the identity association, by float tuple and never by asset
 * id alone (rule 3) — is joined through to the local item, and the venue's tuple is only the
 * fallback for a listing this app has not managed to associate.
 */
function csfloatBranch(accounts: readonly string[], filter: ListingFilter): Branch {
  const params: Param[] = [];
  let where = `c.account_id IN (${accounts.map(() => '?').join(',')}) AND c.venue='csfloat' AND c.side='SELL' AND c.first_seen_obs IS NOT NULL AND c.gone_obs IS NULL`;
  params.push(...accounts);
  if (filter.state) { where += ' AND k.state_word=?'; params.push(filter.state); }
  const venue = (field: string): string => `json_extract(k.item_json, '$.${field}')`;
  return {
    sql: `SELECT c.account_id AS accountId, 'CSFLOAT' AS venue, c.venue_order_id AS listingId,
        c.hash_name AS hashName, k.state_word AS state,
        c.price_cents AS buyerPriceCents, NULL AS receiveCents,
        ${CSFLOAT_CURRENCY} AS currency,
        c.local_id AS localId, c.asset_id AS assetId,
        IFNULL(${ITEM_MATCH_SQL},
          ${venue('defIndex')} || ':' || IFNULL(${venue('paintIndex')},'') || ':' || IFNULL(${venue('quality')},'') || ':') AS matchKey,
        IFNULL(i.def_index, ${venue('defIndex')}) AS defIndex, IFNULL(i.paint_index, ${venue('paintIndex')}) AS paintIndex, IFNULL(i.quality, ${venue('quality')}) AS quality,
        IFNULL(i.paint_wear, ${venue('floatValue')}) AS paintWear, IFNULL(i.paint_seed, ${venue('paintSeed')}) AS paintSeed,
        NULL AS holdUntil, 0 AS awaitingConfirmation,
        k.created_at AS createdAt, f.finished_at AS firstSeenAt,
        o.finished_at AS observedAt, IFNULL(o.complete,0) AS observationComplete,
        (SELECT MAX(w.updated_at) FROM work_step w INDEXED BY work_step_target WHERE w.account_id=c.account_id AND w.kind='CSFLOAT_REPRICE' AND w.target_id=c.venue_order_id AND w.state='DONE') AS lastPriceChangeAt,
        NULL AS nextPriceChangeAt, NULL AS repriceReadyAt
      FROM venue_order c
      JOIN csfloat_order k ON k.account_id=c.account_id AND k.order_id=c.order_id
      LEFT JOIN item i ON i.local_id=c.local_id AND i.account_id=c.account_id
      LEFT JOIN observation f ON f.id=c.first_seen_obs
      LEFT JOIN observation o ON o.id=c.last_seen_obs
      WHERE ${where}`,
    params
  };
}

/**
 * A substring search over the venue's own name for the item.
 *
 * `%` and `_` are wildcards and `\` is the escape this query declares, so a user typing any of
 * them must get a literal. Without this, searching for `_` matches every listing, which looks
 * like the filter being ignored.
 */
function like(text: string): string {
  return `%${text.replace(/[\\%_]/g, (character) => `\\${character}`)}%`;
}
