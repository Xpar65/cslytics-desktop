import { DEFAULT_NAMED_SLICES, SERIES_TOKENS } from './pie-math.js';

/**
 * The arithmetic under the value-over-time breakdown, kept apart from the component so it can be
 * tested without a DOM: which points are drawn, which categories become bands, their order and
 * colours, where each band's edges lie in the stack, and what the stack holds at one point.
 *
 * The bands follow the category ring (`pie-math.ts`): largest first, the tail past `named` folded
 * into one "Other" band unless that tail is a single category, and colours from the series tokens
 * by rank. Rank is read at the newest point, the moment the ring shows, so a category has the same
 * colour in both whenever their order agrees. When the view adds the wallets, they are a band of
 * their own, at the foot of the stack, in the wallet's hue.
 *
 * Two categories are not ranked like the rest. History recorded before categories were kept has the
 * category `''`; it is one band, *Items*, directly above the wallets, whatever its size, and takes no
 * place among the named: folded into "Other" it would vanish from exactly the stretch it is the
 * whole of. And a position with no category is valued under a category named `Other`, which is the
 * fold's own name: while there is a fold, that category is always one of its members, so the stack
 * never shows two bands that both say "Other".
 *
 * Every figure is in hundredths of one currency, already converted by whoever made the points.
 */

/** One moment of the breakdown. */
export type BreakdownPoint = {
  /** Epoch milliseconds. */
  x: number;
  /** Every wallet, in the base currency's cents; null when there is no Wallets band to draw. */
  wallets: number | null;
  /**
   * Items by category on each basis, in the base currency's cents. A `null` float is unknown; a point
   * with one is left out before it gets here (`breakdownPoints`), and one that arrives counts zero.
   */
  categories: ReadonlyArray<{ category: string; mid: number; float: number | null; liquidation: number }>;
};

/** Which of the item figures the bands are drawn on. */
export type Basis = 'mid' | 'float' | 'liquidation';

/** One point of the history as the breakdown reads it: its time, its items' figures, its wallets and its categories. */
export type HistoryView = {
  x: number;
  items: Readonly<Record<Basis, number | null>>;
  wallets: number | null;
  categories: BreakdownPoint['categories'];
};

/**
 * The points the breakdown draws for the view the lines show: on `basis`, with the wallets added or
 * not. A point whose figure is unknown in that view is left out, as its line leaves it out, so the
 * stack runs straight across it rather than standing it at zero: one with no item figure on the
 * basis, and with the wallets added, one whose wallets are unknown. Without the wallets no point
 * carries them, so there is no Wallets band.
 */
export function breakdownPoints(points: readonly HistoryView[], basis: Basis, wallets: boolean): BreakdownPoint[] {
  return points.flatMap((point) => {
    if (point.items[basis] === null) return [];
    if (wallets && point.wallets === null) return [];
    return [{ x: point.x, wallets: wallets ? point.wallets : null, categories: point.categories }];
  });
}

export type StackBand = {
  /**
   * `wallets`, `other` for the fold, or the category. Unique among the bands: a category whose name
   * is already a band's key carries a `#2` (or the next free number) after it.
   */
  key: string;
  /** The category's name; `Other (n)`; `Wallets`; `Items` for the category `''`. */
  label: string;
  /** The CSS custom property holding its colour. */
  variable: string;
  /** The names of the categories an "Other" band folds, in value order; empty for any other band. */
  members: string[];
  /** One per point, in cents, never negative. */
  values: number[];
  /**
   * Drawn striped as well as filled. The wallets are: their hue is the first series' hue in every
   * theme, and the largest category, which takes the first series token, sits directly on them.
   * *Items* is too: it takes the last series token, which the fold or an eighth category may also
   * hold, and the stripes say it is not a category of its own.
   */
  textured?: boolean | undefined;
};

/** Named in full so the theme guard sees each token read. */
const WALLET_TOKEN = '--cs-hold-wallet';
const UNCATEGORISED_TOKEN = '--cs-series-8';

/** What the history names a category recorded before categories were kept. */
const UNCATEGORISED = 'Items';

/** The fold's own name, which a category may also have; matched in any case, so no two bands read "Other". */
function isOther(category: string): boolean {
  return category.toLowerCase() === 'other';
}

/** `wanted`, or, when a band already has it, `wanted` with the first free number after `join`; recorded as taken. */
function claim(wanted: string, taken: Set<string>, join: string): string {
  let candidate = wanted;
  for (let n = 2; taken.has(candidate); n += 1) candidate = `${wanted}${join}${n}`;
  taken.add(candidate);
  return candidate;
}

/** A figure as a band holds it: finite and at or above zero, so a stack never folds back on itself. */
function cents(value: number | null | undefined): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

/** The index of the newest point: the latest `x`, and of equal ones the last given. */
function newestIndex(points: readonly BreakdownPoint[]): number {
  let newest = 0;
  points.forEach((point, index) => { if (point.x >= points[newest]!.x) newest = index; });
  return newest;
}

/**
 * The bands for `points` on `basis`, bottom of the stack first: the wallets whenever any point has
 * money in one, then *Items* (the category `''`) whenever it has money at any point, then the other
 * categories largest first at the newest point (ties by name), then "Other".
 *
 * A category absent from a point is zero there, and one that is zero at every point is no band. Of
 * the categories other than `''`, the `named` largest keep their own band and the rest fold into
 * one, unless the rest is a single category: "Other (1)" would hide a name to save nothing. When
 * there is a fold, a category named "Other" is one of its members wherever it ranks, and the next
 * largest takes its place among the named.
 */
export function bandsOf(points: readonly BreakdownPoint[], basis: Basis, named = DEFAULT_NAMED_SLICES): StackBand[] {
  const count = points.length;
  if (count === 0) return [];
  const bands: StackBand[] = [];
  const keys = new Set<string>();

  const wallets = points.map((point) => cents(point.wallets));
  const hasWallets = wallets.some((value) => value > 0);

  const byCategory = new Map<string, number[]>();
  points.forEach((point, index) => {
    for (const row of point.categories) {
      let values = byCategory.get(row.category);
      if (!values) {
        values = new Array<number>(count).fill(0);
        byCategory.set(row.category, values);
      }
      values[index] = values[index]! + cents(row[basis]);
    }
  });

  const newest = newestIndex(points);
  const ranked = [...byCategory]
    .filter(([, values]) => values.some((value) => value > 0))
    .map(([category, values]) => ({ category, values, now: values[newest]! }))
    .sort((a, b) => b.now - a.now || a.category.localeCompare(b.category));
  const uncategorised = ranked.find((row) => row.category === '') ?? null;
  const rest = ranked.filter((row) => row.category !== '');
  const folds = rest.length > named + 1;
  const head = folds ? rest.filter((row) => !isOther(row.category)).slice(0, Math.max(0, named)) : rest;
  const tail = folds ? rest.filter((row) => !head.includes(row)) : [];

  // The fixed bands' keys first, so a category of the same name is the one that gives way.
  if (hasWallets) keys.add('wallets');
  if (tail.length > 0) keys.add('other');

  if (hasWallets) {
    bands.push({ key: 'wallets', label: 'Wallets', variable: WALLET_TOKEN, members: [], values: wallets, textured: true });
  }
  if (uncategorised) {
    bands.push({ key: claim('', keys, '#'), label: UNCATEGORISED, variable: UNCATEGORISED_TOKEN, members: [], values: uncategorised.values, textured: true });
  }
  head.forEach((row, index) => {
    bands.push({ key: claim(row.category, keys, '#'), label: row.category, variable: SERIES_TOKENS[index % SERIES_TOKENS.length]!, members: [], values: row.values });
  });
  if (tail.length > 0) {
    bands.push({
      key: 'other',
      label: `Other (${tail.length})`,
      variable: SERIES_TOKENS[head.length % SERIES_TOKENS.length]!,
      members: tail.map((row) => row.category),
      values: Array.from({ length: count }, (_, index) => tail.reduce((sum, row) => sum + row.values[index]!, 0))
    });
  }
  return bands;
}

/** As the category ring slugs a key: lower case, every run of anything but a letter or digit one hyphen. */
function slug(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
}

/**
 * A slug per band, for its test ids, unique among `bands` whatever the categories are called: the
 * slug of its key, else of its label (*Items* for `''`), else `band`. The bands keyed `wallets` and
 * `other` choose first, so theirs are always `wallets` and `other`; any later band whose slug is
 * taken carries the first free number after it (`other-2`).
 */
export function bandSlugs(bands: readonly StackBand[]): string[] {
  const taken = new Set<string>();
  const slugs = new Array<string>(bands.length);
  const fixed = (band: StackBand): boolean => band.key === 'wallets' || band.key === 'other';
  bands.forEach((band, index) => { if (fixed(band)) slugs[index] = claim(band.key, taken, '-'); });
  bands.forEach((band, index) => {
    if (!fixed(band)) slugs[index] = claim(slug(band.key) || slug(band.label) || 'band', taken, '-');
  });
  return slugs;
}

/**
 * Where each band lies in the stack: per band, its lower and upper edge at every point, which are
 * the sums of the bands under it without and with its own value; and the stack's total at every
 * point. A band shorter than the longest counts zero where it has no value.
 */
export function stackLayout(bands: readonly StackBand[]): { lower: number[][]; upper: number[][]; totals: number[] } {
  const count = Math.max(0, ...bands.map((band) => band.values.length));
  const running = new Array<number>(count).fill(0);
  const lower: number[][] = [];
  const upper: number[][] = [];
  for (const band of bands) {
    lower.push(running.slice());
    for (let index = 0; index < count; index += 1) running[index] = running[index]! + cents(band.values[index]);
    upper.push(running.slice());
  }
  return { lower, upper, totals: running };
}

export type BandReading = { key: string; label: string; variable: string; textured: boolean; cents: number; share: number | null };

/**
 * What the stack holds at point `index`: its total, each band's figure and its share of that total
 * in band order (`rows`, for the key), and the same rows largest first (`ranked`, for the tooltip),
 * equal figures kept in band order. A share is `null` where the stack is empty.
 */
export function readingAt(bands: readonly StackBand[], index: number): { total: number; rows: BandReading[]; ranked: BandReading[] } {
  const total = bands.reduce((sum, band) => sum + cents(band.values[index]), 0);
  const rows = bands.map((band): BandReading => {
    const value = cents(band.values[index]);
    return { key: band.key, label: band.label, variable: band.variable, textured: band.textured === true, cents: value, share: total > 0 ? value / total : null };
  });
  return { total, rows, ranked: [...rows].sort((a, b) => b.cents - a.cents) };
}
