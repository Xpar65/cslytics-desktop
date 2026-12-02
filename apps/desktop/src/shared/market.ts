import type {
  BaseSum, Converted, CurvesPriced, DailyTop, NameStatus, SchedulerStatus, StoredBook, StoredCurve, StoredHistory, Valuation
} from '@cslytics/market-data';
import type { CurrencySettings } from './api.js';

/** What `portfolio.history` answers: the series, already added and converted (valuation history plan D11). */
export type { HistoryRange, ValuationHistory, ValuationHistoryPoint } from '@cslytics/market-data';

/**
 * What main answers about prices (portfolio and pricing plan §3). Types only: the window formats
 * these and computes nothing; main assembles them from the engine's reads, the catalogue and the
 * market-data cache. Every amount is integer hundredths beside its ISO code.
 */

/** One figure a venue named, in its own currency, and its conversion to the base when one exists. */
export type ObservedFigure = { cents: number; currency: string; converted: Converted | null };

/**
 * Observed money in one currency. A figure lands in the group of its own currency, not its
 * account's: an AUD account's CSFloat balance is US dollars, so it is in the USD group.
 */
export type ObservedByCurrency = {
  currency: string;
  /** Accounts with a figure in this currency: a Steam wallet in it, or a CSFloat balance. */
  accounts: number;
  /** Steam wallet, spendable. */
  steam: ObservedFigure;
  /** Steam wallet, pending: Steam's delayed balance. */
  steamPending: ObservedFigure;
  /** CSFloat balance, spendable. */
  csfloat: ObservedFigure;
  /** CSFloat balance, pending. */
  csfloatPending: ObservedFigure;
  /** Every wallet, spendable and pending: the money the headline adds to the inventory. */
  wallets: ObservedFigure;
  /** Held back out of the Steam wallet by this app's own pending buys. */
  reserved: ObservedFigure;
  /** Seller-receives on live listings. */
  listed: ObservedFigure;
  /** Seller-receives on listings Steam is holding. */
  onHold: ObservedFigure;
  /** Seller-receives across live and on-hold Steam listings. Never added to a total: the units are valued in inventory. */
  listings: ObservedFigure;
  /** Inside the Steam wallet already: never added to it. */
  buyOrders: ObservedFigure;
  /**
   * What the CSFloat stall's listings ask: the buyer price CSFloat named, before its fee. Never
   * added to a total, for the reason `listings` is not.
   */
  csfloatListings: ObservedFigure;
  /** What open CSFloat buy orders would still spend. Never added to anything. */
  csfloatBuyOrders: ObservedFigure;
};

/** The observed quantities a page shows, each one per currency above. */
export type ObservedKey = Exclude<keyof ObservedByCurrency, 'currency' | 'accounts'>;

/** One account's holdings in the base: its wallets, its inventory at market value, and the two added. */
export type AccountFigures = {
  accountId: string;
  wallets: BaseSum;
  /** `null` when the scope was too large to value. */
  inventory: BaseSum | null;
  total: BaseSum;
};

/** Figures in several currencies, each converted once and added in the base (`sumInBase` in `@cslytics/market-data`). */
export type { BaseSum };

/**
 * What the price fill is doing: `slowed` is the latency governor holding the queues for a minute,
 * `paused` the window hidden past its grace, `stopped` a 429 or a run of failures.
 */
export type FillState = 'idle' | 'filling' | 'complete' | 'stopped' | 'slowed' | 'paused';

/**
 * CSlytics's hourly price snapshot, when it priced this valuation (portfolio prices plan D13):
 * which generation, when this desktop last confirmed it, the FX snapshot it was converted by, and
 * how many held kinds it covered against how many Steam's own book priced.
 */
export type PricesSource = { generatedAt: string; fetchedAt: string; fxAsOf: string; coveredKinds: number; bookKinds: number };

/**
 * How the float value priced the skins (portfolio and pricing plan D7, D18): how many kinds and
 * units the Steam float curves priced, how many skins stayed at the mid price for want of a curve
 * and why, how many distinct skin names are held, and what the curve fill is doing.
 */
export type CurvesSource = CurvesPriced & { skins: number; fill: CurveFillStatus };

export type CurveFillState = 'idle' | 'filling' | 'complete' | 'deferred' | 'no-feature';

/** What the curve fill is doing (main's `CurveFill`). */
export type CurveFillStatus = {
  state: CurveFillState;
  /** Held skins that have a current copy or were asked this run, of every held skin. */
  done: number;
  total: number;
  /** When a deferred fill asks again. */
  resumesAt: string | null;
  /** Why it is deferred: the hourly budget, the server's own wait, or the sign-in. */
  deferredBy: 'budget' | 'server' | 'sign-in' | null;
};

export type PortfolioValuation = {
  base: string;
  settings: CurrencySettings;
  /** `null` when the engine asked for a filter first: the scope holds more kinds than it will summarise. */
  valuation: Valuation | null;
  needsFilter: { groups: number; cap: number } | null;
  observed: ObservedByCurrency[];
  /**
   * Each observed quantity across every currency, converted to the base and added: what the
   * portfolio page shows when its accounts hold different wallet currencies (money and currency page §3).
   */
  observedInBase: Record<ObservedKey, BaseSum>;
  /** Every wallet, Steam and CSFloat, spendable and pending, converted to the base and added. */
  wallet: BaseSum;
  /** Wallets plus inventory market value, in the base. A floor when either part is incomplete. */
  total: BaseSum;
  /** The same figures for each account in the scope, in the order the scope named them. */
  accounts: AccountFigures[];
  status: SchedulerStatus;
  fill: FillState;
  /**
   * Every held name has been asked this fill, whatever it answered. Until then no total is shown:
   * a figure over half the books is a floor, and a floor shown as a total is the one that moves.
   * The float curves are not part of it (`floatValued`).
   */
  valued: boolean;
  /**
   * Every held skin has a Steam float curve or has been asked for one this run, or the curve fill
   * cannot ask now (plan D18). Until then the float value is not shown; the market value and the
   * headline never wait for it.
   */
  floatValued: boolean;
  /** Where the order book's prices were observed from: the currency of the newest book, by code. */
  observedIn: string | null;
  /** `null` while no snapshot prices anything: signed out, no feature, none fetched, or one too old. */
  prices: PricesSource | null;
  /** `null` when the scope was too large to value. */
  curves: CurvesSource | null;
};

export type ItemHolding = {
  accountId: string;
  quantity: number;
  main: number;
  storage: number;
  listed: number;
  minWear: number | null;
};

/**
 * What `item.page` answers at once, from the cache: the holding, the newest book and the days this
 * desktop kept. The series and the curve may need the network, so each is its own command
 * (`item.history`, `item.curve`) and its panel waits for it alone.
 */
export type ItemPage = {
  name: string;
  holdings: ItemHolding[];
  book: StoredBook | null;
  status: NameStatus | null;
  daily: DailyTop[];
  base: string;
  converted: BookConverted;
};

/** A book's top figures converted to the page's currency; each is `null` when the book is already in it or no rate exists. */
export type BookConverted = { mid: Converted | null; ask: Converted | null; bid: Converted | null };

/**
 * What `item.watch` answers, once the read it asked for has landed: the book with its figures
 * converted, and the name's status, which is how the open page learns of an absence.
 */
export type ItemBook = {
  book: StoredBook | null;
  status: NameStatus | null;
  /** True when `book` is the account's own read, in its wallet's currency; false for the anonymous book, in the egress's (plan D17). */
  own: boolean;
  converted: BookConverted;
};

export type ItemHistory = StoredHistory | null;
export type ItemCurve = StoredCurve | null;

/**
 * One part of CSFloat's market for the Items page (`item.csfloat`), read with an account's own key:
 * how the last ask went, and the newest answer main holds, which a failed or throttled ask leaves
 * in place with its age. `no-key` is an account with no key in use; `unsupported`, an engine host
 * that composed no CSFloat market; `invalid-key`, a key CSFloat refused; `refused`, a route it
 * refused for this key; `throttled`, a budget spent until `until`.
 */
export type CsfloatPartState = 'ok' | 'no-key' | 'unsupported' | 'invalid-key' | 'refused' | 'throttled' | 'unavailable';
export type CsfloatPart<T> = { state: CsfloatPartState; value: T | null; observedAt: string | null; until: string | null };

/** CSFloat's book for a name: its cheapest listings and its plain buy orders, in US cents. */
export type CsfloatBookAnswer = {
  name: string;
  listings: CsfloatPart<import('@cslytics/ports').CsfloatMarketListing[]>;
  bids: CsfloatPart<import('@cslytics/ports').CsfloatMarketBid[]>;
  /** The lowest ask and the best bid in the page's currency, at the day's rate; null when already in it or no rate exists. */
  converted: { ask: Converted | null; bid: Converted | null };
};

/** CSFloat's sales for a name, a day at a time, oldest first, in US cents. */
export type CsfloatSalesAnswer = { name: string; sales: CsfloatPart<import('@cslytics/ports').CsfloatSalesDay[]> };

/** One market name an item is sold under, with how many units of it the scope holds. */
export type ItemVariant = {
  name: string;
  /** `FN` … `BS`, or `null` for an item with no wear. */
  tier: string | null;
  label: string | null;
  /** Units held across the scope; `null` when the scope is too large to count without a filter. */
  held: number | null;
};

/** The Items page's header: the item's kind and picture, and every market name it is sold under. */
export type ItemVariants = {
  base: string;
  known: boolean;
  category: string | null;
  rarity: { id: string; name: string; colour: string } | null;
  imageUrl: string | null;
  marketable: boolean | null;
  minFloat: number | null;
  maxFloat: number | null;
  variants: ItemVariant[];
  /**
   * The qualities the skin is sold in, when it is sold in more than one: each with the market name
   * that opens it at the wear this page is on. Empty for an item sold one way.
   */
  qualities: ItemQuality[];
  /** The name its tile carries on a grid: the skin, whatever quality and wear this page is of. */
  skin: string;
  /** The collection it is part of, or `null` for an item in none. */
  collection: CollectionRef | null;
};

/** A collection as a page names it: enough to draw its emblem and to ask for what is in it. */
export type CollectionRef = {
  id: string;
  name: string;
  /** A `cs-image:` handle main resolves, never a URL. */
  imageUrl: string | null;
};

/**
 * What a collection holds, as the catalogue reads it from the collection's own entries: weapon
 * finishes a case or a terminal is opened for (`case`), weapon finishes that come any other way
 * (`collection`), or the one type of item it is a set of.
 */
export type CollectionKind = 'case' | 'collection' | 'sticker' | 'charm' | 'agent' | 'other';

/** One collection on the Items page before anything is asked for: its emblem, its size, its day and its kind. */
export type CollectionTile = CollectionRef & {
  /** How many tiles its chip shows. */
  skins: number;
  /** `YYYY-MM-DD`, or `null` where the catalogue names no release. */
  releaseDate: string | null;
  kind: CollectionKind;
};

/** One quality a skin is sold in: Normal, StatTrak™ or Souvenir. */
export type ItemQuality = { id: 'normal' | 'stattrak' | 'souvenir'; label: string; name: string; current: boolean };

/** One skin on the Items page's browse grid: a base name, never one wear of it. */
export type SkinTile = {
  name: string;
  category: string;
  rarity: { id: string; name: string; colour: string } | null;
  /** A `cs-image:` handle main resolves, never a URL. */
  imageUrl: string | null;
};

/** One page of the skins the Items page's chips name; `next` is where the following page starts, or `null` at the end. */
export type SkinPage = { total: number; skins: SkinTile[]; next: number | null };
