import {
  addSums, convert, currencyById, hourOf, pointOf, pointRefusal, rangeStart, sumInBase, unitPrice, valuationSeries, valuePositions,
  type Converted, type FillEntry, type FxRates, type HistoryRange, type PointRefusal, type Position, type StoredPrice, type Valuation,
  type ValuationHistory, type ValuationInput, type ValuedPosition, type WalletPart
} from '@cslytics/market-data';
import type { AccountHoldings, InventoryPositionRow, PositionsEnvelope } from '@cslytics/engine';
import { CSFLOAT_CURRENCY, kindKey } from '@cslytics/ports';
import { baseCurrencyOf, type DesktopSettings, type EngineCommand } from '../../shared/api.js';
import type {
  AccountFigures, BaseSum, BookConverted, CurvesSource, ItemBook, ItemCurve, ItemHistory, ItemHolding, ItemPage, ItemVariants, ObservedByCurrency, ObservedFigure,
  ObservedKey, PortfolioValuation, PricesSource
} from '../../shared/market.js';
import type { CatalogueMediator, EnrichedRow } from '../catalogue/mediator.js';
import type { MarketDataHost } from './host.js';
import type { AccountBooks } from './account-books.js';

/**
 * The portfolio's figures, assembled in main (portfolio and pricing plan §3): identity and counts
 * from the engine, names from the catalogue, books and rates from the cache, the base from the
 * settings. The window formats what comes back and computes nothing.
 */

export type PortfolioDeps = {
  host: MarketDataHost;
  catalogue: CatalogueMediator;
  settings: () => DesktopSettings;
  /**
   * A read against the engine runtime. Typed to the command schema on purpose: `inventory.positions`
   * once went out as `unknown`, reached a dispatch table with no row for it, and came back as
   * `undefined`, so the valuation crashed reading `.kind` of nothing. A command the schema does
   * not name now fails the typecheck instead.
   */
  invoke: (command: EngineCommand) => Promise<unknown>;
  /** An account's own read of a book, for a wallet the anonymous book is not priced for (plan D17). */
  accountBooks: AccountBooks;
  now?: () => Date;
  /** Where a valuation point that could not be written is reported; the read it was part of still answers. */
  log?: (message: string, detail?: unknown) => void;
};

/** The catalogue's def index for a storage unit: held, never priced. */
const STORAGE_UNIT_DEF_INDEX = 1201;

/** An engine positions row with its name attached: what the valuation prices. */
export function toPosition(row: InventoryPositionRow & EnrichedRow): Position {
  const unpriced = row.catalogueMarketable === false ? 'display-only'
    : row.defIndex === STORAGE_UNIT_DEF_INDEX ? 'storage-unit'
      : row.marketHashName === null ? 'unresolved'
        : null;
  return {
    accountId: row.accountId,
    matchKey: row.matchKey,
    wearBand: row.wearBand,
    name: row.marketHashName,
    category: row.category,
    quantity: row.quantity,
    floats: row.floats,
    main: row.main,
    storage: row.storage,
    listed: row.listed,
    unpriced
  };
}

function figure(cents: number, currency: string, base: string, fx: FxRates | null): ObservedFigure {
  return { cents, currency, converted: currency === base ? null : convert(cents, currency, base, fx) };
}

type ObservedCents = {
  steam: number; steamPending: number; csfloat: number; csfloatPending: number;
  reserved: number; listed: number; onHold: number; buyOrders: number; csfloatListings: number; csfloatBuyOrders: number;
};

const NO_CENTS: ObservedCents = {
  steam: 0, steamPending: 0, csfloat: 0, csfloatPending: 0, reserved: 0, listed: 0, onHold: 0, buyOrders: 0, csfloatListings: 0, csfloatBuyOrders: 0
};

const OBSERVED_KEYS: readonly ObservedKey[] = [
  'steam', 'steamPending', 'csfloat', 'csfloatPending', 'wallets', 'reserved', 'listed', 'onHold', 'listings', 'buyOrders', 'csfloatListings', 'csfloatBuyOrders'
];

/**
 * Observed money grouped by currency, each figure converted to the base when a rate exists.
 *
 * Every Steam figure is in the Steam wallet's currency, and an account whose wallet has never been
 * observed has no currency for them, so they are left out. The CSFloat balance is in its own
 * currency whatever the Steam wallet's, so one account can put money into two groups, and so are
 * its listings and buy orders: CSFloat names both in US dollars.
 */
export function observedByCurrency(holdings: readonly AccountHoldings[], base: string, fx: FxRates | null): ObservedByCurrency[] {
  const groups = new Map<string, { accounts: Set<string>; cents: ObservedCents }>();
  const groupOf = (currency: number | null, accountId: string): ObservedCents | null => {
    const code = currencyById(currency)?.code;
    if (code === undefined) return null;
    const group = groups.get(code) ?? { accounts: new Set<string>(), cents: { ...NO_CENTS } };
    group.accounts.add(accountId);
    groups.set(code, group);
    return group.cents;
  };
  for (const row of holdings) {
    const steam = groupOf(row.currency, row.accountId);
    if (steam) {
      steam.steam += row.wallet?.balanceCents ?? 0;
      steam.steamPending += row.wallet?.delayedBalanceCents ?? 0;
      steam.reserved += row.reservedCents;
      steam.listed += row.listedReceiveCents;
      steam.onHold += row.onHoldReceiveCents;
      steam.buyOrders += row.buyOrderOpenCents;
    }
    const csfloat = row.csfloatWallet ? groupOf(row.csfloatWallet.currency, row.accountId) : null;
    if (csfloat && row.csfloatWallet) {
      csfloat.csfloat += row.csfloatWallet.availableCents;
      csfloat.csfloatPending += row.csfloatWallet.pendingCents;
    }
    // The book's money stands whether or not the balance was read: a key whose /me failed still has
    // the listings its last stall walk showed. An engine host on an older build sends no book.
    const book = row.csfloatMarket;
    if (book && (book.listedCents > 0 || book.buyOrderOpenCents > 0)) {
      const group = groupOf(CSFLOAT_CURRENCY, row.accountId)!;
      group.csfloatListings += book.listedCents;
      group.csfloatBuyOrders += book.buyOrderOpenCents;
    }
  }
  return [...groups.entries()].sort(([a], [b]) => a.localeCompare(b)).map(([currency, { accounts, cents }]) => {
    const at = (value: number): ObservedFigure => figure(value, currency, base, fx);
    return {
      currency,
      accounts: accounts.size,
      steam: at(cents.steam),
      steamPending: at(cents.steamPending),
      csfloat: at(cents.csfloat),
      csfloatPending: at(cents.csfloatPending),
      // What the headline adds to the inventory. Never the listings, whose units the inventory
      // values already, and never buy orders, which are inside the Steam wallet.
      wallets: at(cents.steam + cents.steamPending + cents.csfloat + cents.csfloatPending),
      reserved: at(cents.reserved),
      listed: at(cents.listed),
      onHold: at(cents.onHold),
      listings: at(cents.listed + cents.onHold),
      buyOrders: at(cents.buyOrders),
      csfloatListings: at(cents.csfloatListings),
      csfloatBuyOrders: at(cents.csfloatBuyOrders)
    };
  });
}

/** Each observed quantity, every currency converted once and added in the base. */
export function observedInBase(observed: readonly ObservedByCurrency[], base: string): Record<ObservedKey, BaseSum> {
  return Object.fromEntries(OBSERVED_KEYS.map((key) => [key, sumInBase(observed.map((group) => group[key]), base)])) as Record<ObservedKey, BaseSum>;
}

/**
 * Each account's wallets and inventory in the base, and the two added: what the per-account table
 * shows beside the headline. Every subtotal is converted once per currency, as the headline's are.
 */
export function accountFigures(holdings: readonly AccountHoldings[], valuation: Valuation | null, base: string, fx: FxRates | null): AccountFigures[] {
  return holdings.map((row) => {
    const wallets = observedInBase(observedByCurrency([row], base, fx), base).wallets;
    const inventory = valuation === null ? null : inventoryInBase(valuation.positions.filter((position) => position.accountId === row.accountId), base, fx);
    return { accountId: row.accountId, wallets, inventory, total: addSums(wallets, inventory) };
  });
}

/** Priced positions at their market value, one subtotal per native currency, each converted once. Nothing priced is nothing. */
function inventoryInBase(positions: readonly ValuedPosition[], base: string, fx: FxRates | null): BaseSum {
  const natives = new Map<string, number>();
  for (const row of positions) {
    if (!row.priced) continue;
    natives.set(row.marketValue.native.currency, (natives.get(row.marketValue.native.currency) ?? 0) + row.marketValue.native.cents);
  }
  if (natives.size === 0) return { cents: 0, complete: true, missingCurrencies: [] };
  return sumInBase([...natives].map(([currency, cents]) => figure(cents, currency, base, fx)), base);
}

export async function portfolioValuation(deps: PortfolioDeps, accountIds: readonly string[]): Promise<PortfolioValuation> {
  const settings = deps.settings();
  const base = baseCurrencyOf(settings);
  const fx = deps.host.store.latestFx() ?? null;
  const [positions, holdings] = await Promise.all([
    deps.invoke({ type: 'inventory.positions', accountIds: [...accountIds] }) as Promise<PositionsEnvelope>,
    deps.invoke({ type: 'portfolio.read', accountIds: [...accountIds] }) as Promise<AccountHoldings[]>
  ]);
  const observed = observedByCurrency(holdings, base, fx);
  const inBase = observedInBase(observed, base);
  const wallet = inBase.wallets;

  if (positions.kind !== 'positions') {
    // Nothing is held for pricing, so there is nothing to wait for: the page shows the observed
    // money and says the scope is too large to appraise, rather than "pricing" for ever. Nothing is
    // recorded either: the recorder asks for each account alone, and an account under the cap gets
    // its point there.
    return {
      base, settings: settings.currency, valuation: null, needsFilter: { groups: positions.groups, cap: positions.cap }, observed, observedInBase: inBase, wallet,
      total: { cents: null, complete: false, missingCurrencies: wallet.missingCurrencies }, accounts: accountFigures(holdings, null, base, fx),
      status: deps.host.status(), fill: deps.host.fill(), valued: true, floatValued: true, observedIn: null, prices: null, curves: null
    };
  }

  const rows = deps.catalogue.enrich(positions.rows).map(toPosition);
  const { names, snapshotHeld, covered, snapshot, books, statuses } = pricesFor(deps, rows);
  // CSlytics's Steam float curve for every skin, which the float value prices each unit by (plan D7);
  // the market value never reads one. Only the copies already held are read here; the curve fill
  // asks for the rest.
  const skins = skinNames(rows);
  const curves = deps.host.store.curves('steam', skins);
  const valuation = valuePositions({ positions: rows, books, statuses, fx, base, curves, ...(snapshot ? { snapshot } : {}) });

  // What the scheduler should keep fresh, heaviest first: a stack's value, as far as it is known.
  const weights = new Map<string, number>();
  for (const row of valuation.positions) {
    if (row.name === null) continue;
    const cents = row.priced ? row.marketValue.native.cents : 0;
    weights.set(row.name, (weights.get(row.name) ?? 0) + cents);
  }
  const held: FillEntry[] = names.map((name) => ({ name, weightCents: weights.get(name) ?? 0 }));
  deps.host.hold(held, new Set(covered.keys()));
  deps.host.curves.hold([...skins].sort((a, b) => (weights.get(b) ?? 0) - (weights.get(a) ?? 0)));
  // Read after `hold`, so the progress and the gates describe the fills these figures are part of.
  const status = deps.host.status();
  const valued = deps.host.valued();
  const floatValued = deps.host.curves.settled();

  const total = totalInBase(wallet, valuation, base);
  const observedIn = newestBookCurrency(valuation);

  // This hour's point for every account in view, through the same writer and the same gate the
  // recorder uses (valuation history plan D7, D8): an open Portfolio keeps the hour's point current,
  // and a figure over half the books is refused by the figure itself, whatever the fill is doing. A
  // point that cannot be written is reported and costs the page nothing.
  const now = (deps.now ?? (() => new Date()))();
  for (const row of holdings) {
    try {
      recordAccountPoint(deps, { row, positions: rows, prices: { books, statuses, ...(snapshot ? { snapshot } : {}) }, fx, base, now });
    } catch (error) {
      (deps.log ?? defaultLog)(`valuation point for ${row.accountId} not written`, error);
    }
  }

  const prices: PricesSource | null = snapshotHeld === null || valuation.snapshot === null ? null : {
    generatedAt: snapshotHeld.generatedAt, fetchedAt: snapshotHeld.fetchedAt, fxAsOf: snapshotHeld.fxAsOf,
    coveredKinds: valuation.snapshot.kinds, bookKinds: valuation.snapshot.bookKinds
  };

  const curvesSource: CurvesSource = { ...valuation.curves, skins: skins.length, fill: deps.host.curves.status() };

  return {
    base, settings: settings.currency, valuation, needsFilter: null, observed, observedInBase: inBase, wallet, total,
    accounts: accountFigures(holdings, valuation, base, fx), status, fill: deps.host.fill(), valued, floatValued, observedIn, prices, curves: curvesSource
  };
}

function defaultLog(message: string, detail?: unknown): void {
  console.warn(message, detail ?? '');
}

/** The skins among positions: a name the float curve could price, held with a float. */
function skinNames(rows: readonly Position[]): string[] {
  return [...new Set(rows.filter((row) => row.name !== null && row.unpriced === null && row.floats.length > 0).map((row) => row.name!))];
}

/**
 * What one account's point came to. `written: false` with no refusal is an hour that already holds
 * a point at least as full: kept, or not asked again.
 */
export type RecordOutcome = { accountId: string; written: boolean; refusal: PointRefusal | null };

/** The prices a set of positions was read with: CSlytics's snapshot, the books cached here, and each name's last answer. */
export type PointPrices = Pick<ValuationInput, 'books' | 'statuses' | 'snapshot'>;

/**
 * Each venue's balance, spendable and pending together, in its own currency (valuation history plan
 * §5.2). A Steam wallet whose currency has never been observed has no code to keep its cents under,
 * so it is left out, as `observedByCurrency` leaves it out of the page.
 */
function walletParts(row: AccountHoldings): WalletPart[] {
  const parts: WalletPart[] = [];
  const steam = currencyById(row.currency)?.code;
  if (row.wallet && steam !== undefined) parts.push({ category: 'steam', currency: steam, cents: row.wallet.balanceCents + row.wallet.delayedBalanceCents });
  const csfloat = row.csfloatWallet ? currencyById(row.csfloatWallet.currency)?.code : undefined;
  if (row.csfloatWallet && csfloat !== undefined) parts.push({ category: 'csfloat', currency: csfloat, cents: row.csfloatWallet.availableCents + row.csfloatWallet.pendingCents });
  return parts;
}

/**
 * The one writer of valuation points (valuation history plan D7, D8). It values one account alone,
 * from the prices it is handed and the curves already held here, asks `pointRefusal`, and writes the
 * point the valuation makes. It reads nothing from a network and replaces no held set, so the page
 * and the recorder can both call it.
 *
 * The float series is kept only when it is the float value (plan D9): the grant holds the curves
 * feature and every held skin has a curve record, a copy or a recorded absence. Without the feature
 * no curve is read at all, since a cached copy of one is still what the feature gates.
 */
export function recordAccountPoint(
  deps: Pick<PortfolioDeps, 'host'>,
  input: { row: AccountHoldings; positions: readonly Position[]; prices: PointPrices; fx: FxRates | null; base: string; now: Date }
): RecordOutcome {
  const { row, prices, fx, base, now } = input;
  const accountId = row.accountId;
  const own = input.positions.filter((position) => position.accountId === accountId);
  const granted = deps.host.curves.status().state !== 'no-feature';
  const curves = granted ? deps.host.store.curves('steam', skinNames(own)) : undefined;
  const valuation = valuePositions({
    positions: own, books: prices.books, fx, base,
    ...(prices.statuses ? { statuses: prices.statuses } : {}),
    ...(prices.snapshot ? { snapshot: prices.snapshot } : {}),
    ...(curves ? { curves } : {})
  });
  const wallets = walletParts(row);
  const refusal = pointRefusal({
    valuation,
    settled: row.inventory.settled && row.market.settled,
    walletObserved: row.wallet !== null || row.csfloatWallet !== null,
    now
  });
  if (refusal !== null) return { accountId, written: false, refusal };
  const point = pointOf({ accountId, now, valuation, wallets, float: granted && valuation.curves.notAsked.units === 0 });
  return { accountId, written: deps.host.store.putValuationPoint(point), refusal: null };
}

/** The most accounts one `portfolio.read` names (the command's own bound). */
const PORTFOLIO_READ_MAX = 32;

/**
 * The recorder's pass (valuation history plan D7, §5.3): every account the engine knows gets this
 * hour's point, unless it has one already, and old hours are thinned.
 *
 * From what main already holds and nothing else. It sends the engine three reads of its record
 * (`accounts.list`, `portfolio.read`, `inventory.positions`), none of which starts a walk or signs
 * an account in, and prices from the cache as the page does. It never asks Steam or CSlytics for a
 * price and never replaces the scheduler's or the curve fill's held set: a background writer that
 * read Steam would spend the machine's order-book budget on a page nobody has open, and one that
 * held names would rewrite the open page's fill under it. An account the engine summarises no
 * positions for is `too-many-kinds`. One outcome per account, in the order the engine lists them.
 */
export async function recordValuation(deps: PortfolioDeps, now: Date): Promise<RecordOutcome[]> {
  const listed = await deps.invoke({ type: 'accounts.list' }) as Array<{ id: string }>;
  const hour = hourOf(now.toISOString());
  const outcomes = new Map<string, RecordOutcome>();
  const due: string[] = [];
  for (const { id } of listed) {
    if (deps.host.store.hasValuationPoint(id, hour)) outcomes.set(id, { accountId: id, written: false, refusal: null });
    else due.push(id);
  }
  if (due.length > 0) {
    const base = baseCurrencyOf(deps.settings());
    const fx = deps.host.store.latestFx() ?? null;
    const holdings: AccountHoldings[] = [];
    for (let start = 0; start < due.length; start += PORTFOLIO_READ_MAX) {
      holdings.push(...await deps.invoke({ type: 'portfolio.read', accountIds: due.slice(start, start + PORTFOLIO_READ_MAX) }) as AccountHoldings[]);
    }
    for (const row of holdings) {
      const positions = await deps.invoke({ type: 'inventory.positions', accountIds: [row.accountId] }) as PositionsEnvelope;
      if (positions.kind !== 'positions') {
        outcomes.set(row.accountId, { accountId: row.accountId, written: false, refusal: 'too-many-kinds' });
        continue;
      }
      const named = deps.catalogue.enrich(positions.rows).map(toPosition);
      const { snapshot, books, statuses } = pricesFor(deps, named);
      outcomes.set(row.accountId, recordAccountPoint(deps, { row, positions: named, prices: { books, statuses, ...(snapshot ? { snapshot } : {}) }, fx, base, now }));
    }
  }
  deps.host.store.thinValuationPoints(now);
  return listed.flatMap(({ id }) => {
    const outcome = outcomes.get(id);
    return outcome ? [outcome] : [];
  });
}

/**
 * `portfolio.history`: the points of a range, each account carried forward from its newest point
 * before it, converted at each point's own day's rate into the base the valuation is shown in
 * (valuation history plan D10, D11). The window draws what comes back and computes nothing.
 */
export function portfolioHistory(deps: Pick<PortfolioDeps, 'host' | 'settings' | 'now'>, accountIds: readonly string[], range: HistoryRange): ValuationHistory {
  const now = (deps.now ?? (() => new Date()))();
  const store = deps.host.store;
  const since = rangeStart(range, now);
  const points = store.valuationPoints(accountIds, since);
  const before = since === null ? [] : store.valuationPointsBefore(accountIds, since);
  return valuationSeries({ points, before, fxAt: (day) => store.fxAt(day) ?? null, base: baseCurrencyOf(deps.settings()), range });
}

/**
 * What a set of positions is priced from: CSlytics's snapshot first, for every name it covers
 * (portfolio prices plan D9), and Steam's own books cached here for the rest, which are the only
 * names the fill is then given. Read from the cache alone; nothing is fetched.
 */
function pricesFor(deps: PortfolioDeps, rows: readonly Position[]) {
  const names = [...new Set(rows.map((row) => row.name).filter((name): name is string => name !== null))];
  const snapshotHeld = deps.host.usableSnapshot();
  const covered = snapshotHeld === null ? new Map<string, StoredPrice>() : deps.host.store.prices('steam', names);
  const snapshot = snapshotHeld === null ? undefined : { rows: covered, generatedAt: snapshotHeld.generatedAt };
  const books = deps.host.store.books(names.filter((name) => !covered.has(name)));
  const statuses = deps.host.store.statuses(names);
  return { names, snapshotHeld, covered, snapshot, books, statuses };
}

/**
 * Market kinds (`kindKey`) in price order, cheapest first, for the Inventory tiles' *Price* sort.
 *
 * The price is the one the Portfolio's market value gives the kind: the mid of its book, from the
 * snapshot or from Steam's book cached here, per unit. Books come in more than one currency (the
 * snapshot is in dollars, an account's own book in its wallet's), so each is converted to the base
 * at the day's rate for the comparison alone; nothing converted is shown or sent. A kind with no
 * price, or none that can be converted, is left out, and the engine pages what an order leaves out
 * last whichever way it runs, so an unpriced item never reads as the cheapest. Equal prices fall
 * back to the market name, so a tie reads as a list.
 */
export function priceOrder(positions: readonly ValuedPosition[], base: string, fx: FxRates | null): string[] {
  const priced = new Map<string, { cents: number; name: string }>();
  for (const row of positions) {
    if (!row.priced) continue;
    const kind = kindKey(row.matchKey, row.wearBand);
    if (priced.has(kind)) continue;
    const code = row.marketValue.native.currency;
    const cents = code === base ? row.unitCents : convert(row.unitCents, code, base, fx)?.cents;
    if (cents === undefined) continue;
    priced.set(kind, { cents, name: row.name ?? '' });
  }
  return [...priced.entries()]
    .sort(([leftKind, left], [rightKind, right]) => left.cents - right.cents || left.name.localeCompare(right.name) || leftKind.localeCompare(rightKind))
    .map(([kind]) => kind);
}

/**
 * The price order for an inventory scope and filter (`priceOrder`), over the same positions read
 * the Portfolio values. A scope past the summary's cap has no positions to price and says so,
 * rather than falling back to another order under a price heading.
 */
export async function inventoryPriceOrder(deps: PortfolioDeps, accountIds: readonly string[], filter: Record<string, unknown> | undefined): Promise<string[]> {
  const positions = await deps.invoke({
    type: 'inventory.positions', accountIds: [...accountIds], ...(filter === undefined ? {} : { filter })
  } as EngineCommand) as PositionsEnvelope;
  if (positions.kind !== 'positions') {
    throw new Error(`${positions.groups.toLocaleString()} item types in this view, above the ${positions.cap.toLocaleString()} that can be put in price order at once. Narrow it with a search, a category or a location, or sort by float or by when it was detected.`);
  }
  const rows = deps.catalogue.enrich(positions.rows).map(toPosition);
  const { snapshot, books, statuses } = pricesFor(deps, rows);
  const base = baseCurrencyOf(deps.settings());
  const fx = deps.host.store.latestFx() ?? null;
  return priceOrder(valuePositions({ positions: rows, books, statuses, fx, base, ...(snapshot ? { snapshot } : {}) }).positions, base, fx);
}

/** The wallets and the market value added; a valuation made in another base is a floor until it is made again. */
function totalInBase(wallet: PortfolioValuation['wallet'], valuation: Valuation, base: string): PortfolioValuation['total'] {
  const total = addSums(wallet, valuation.marketValue);
  return { ...total, complete: total.complete && valuation.base === base };
}

/** The currency of the newest book read from this connection; a snapshot-priced row says nothing about the connection. */
function newestBookCurrency(valuation: Valuation): string | null {
  let newest: { at: string; currency: number } | null = null;
  for (const row of valuation.positions) {
    if (!row.priced || row.source !== 'book') continue;
    if (newest === null || row.observedAt > newest.at) newest = { at: row.observedAt, currency: row.bookCurrency };
  }
  return newest === null ? null : currencyById(newest.currency)?.code ?? null;
}

export async function itemPage(deps: PortfolioDeps, name: string, accountIds: readonly string[]): Promise<ItemPage> {
  const settings = deps.settings();
  const base = baseCurrencyOf(settings);
  const fx = deps.host.store.latestFx() ?? null;
  const book = deps.host.ask(name);
  const positions = await deps.invoke({ type: 'inventory.positions', accountIds: [...accountIds] }) as PositionsEnvelope;
  const holdings: ItemHolding[] = positions.kind === 'positions'
    ? deps.catalogue.enrich(positions.rows).filter((row) => row.marketHashName === name)
      .map((row) => ({ accountId: row.accountId, quantity: row.quantity, main: row.main, storage: row.storage, listed: row.listed, minWear: row.minWear }))
    : [];
  // The series and the curve are not awaited here: either may be a network fetch, and the book,
  // the holding and the kept days are already in the cache. Each has its own command.
  const status = deps.host.store.status(name) ?? null;
  const daily = book ? deps.host.store.bookDaily(name, book.currency) : [];
  return { name, holdings, book, status, daily, base, converted: convertedOf(book, base, fx) };
}

/**
 * The open Items page's live read (`item.watch`): the book once the read it asked for has landed,
 * with its figures converted afresh, so the header's conversions move with the book rather than
 * keeping the first book's. Asked for an account, as the listing workspace asks, a wallet whose
 * currency the anonymous book is not in gets the account's own read instead (`AccountBooks`,
 * portfolio and pricing plan D17): a figure the venue named in the wallet's currency, which a
 * price may be pressed from, where a converted one may not.
 */
export async function itemWatch(deps: PortfolioDeps, name: string, accountId?: string): Promise<ItemBook> {
  const anonymous = await deps.host.watch(name);
  const own = accountId === undefined ? null : await deps.accountBooks.read(accountId, name, anonymous);
  const book = own ?? anonymous;
  const status = deps.host.store.status(name) ?? null;
  return { book, status, own: own !== null, converted: convertedOf(book, baseCurrencyOf(deps.settings()), deps.host.store.latestFx() ?? null) };
}

function convertedOf(book: import('@cslytics/market-data').StoredBook | null, base: string, fx: FxRates | null): BookConverted {
  const code = book ? currencyById(book.currency)?.code ?? null : null;
  const convertTo = (cents: number | null): Converted | null => (cents === null || code === null || code === base ? null : convert(cents, code, base, fx));
  const mid = book ? unitPrice(book) : null;
  return { mid: convertTo(mid?.cents ?? null), ask: convertTo(book?.lowestAskCents ?? null), bid: convertTo(book?.highestBidCents ?? null) };
}

/** The Steam series for a name: from the cache, or fetched once when it is missing or a day old. */
export function itemHistory(deps: PortfolioDeps, name: string): Promise<ItemHistory> {
  return deps.host.ensureHistory(name);
}

/** The published float curve for a name on a venue, with a recorded absence when there is none. */
export function itemCurve(deps: PortfolioDeps, name: string, venue: 'steam' | 'csfloat'): Promise<ItemCurve> {
  return deps.host.ensureCurve(venue, name);
}

/**
 * The market names an item is sold under, each with the units the scope holds of it: the
 * catalogue's tiers, counted over the same positions read the valuation makes, by catalogue key
 * and wear band. A scope too large to summarise answers `held: null`, never zero.
 */
export async function itemVariants(deps: PortfolioDeps, name: string, accountIds: readonly string[]): Promise<ItemVariants> {
  const answer = deps.catalogue.variantsOf(name);
  const positions = accountIds.length === 0 ? null : await deps.invoke({ type: 'inventory.positions', accountIds: [...accountIds] }) as PositionsEnvelope;
  const rows = positions?.kind === 'positions' ? positions.rows : null;
  return {
    ...answer,
    variants: answer.variants.map(({ keys, band, ...variant }) => {
      if (rows === null) return { ...variant, held: null };
      const wanted = new Set(keys);
      const held = rows.reduce((sum, row) => (wanted.has(row.matchKey) && (band === null || row.wearBand === band) ? sum + row.quantity : sum), 0);
      return { ...variant, held };
    })
  };
}
