import { DatabaseSync } from 'node:sqlite';
import { HOURLY_WINDOW_DAYS, type PointPart, type PointSeries, type ValuationPoint } from './history.js';
import type { CurveDoc, FxRates, OrderBook, PriceHistory, PriceSnapshot, PriceSnapshotRow } from './types.js';

/**
 * `market.sqlite`: the desktop's cache of what the market said, and its journal of estimates.
 *
 * Desktop-owned, beside `settings.json`, with main as its only writer and the engine runtime never
 * opening it (portfolio and pricing plan D3). It is not the trading record: deleting it loses the
 * valuation history and the days of top of book, and no trading decision, ledger row or recovery
 * reads it. The valuation history is the one thing in it that cannot be fetched again.
 *
 * Every row that carries money carries its currency beside it, and a book in another currency is
 * another row, never an overwrite: an egress that changes mid-session (a VPN) must not make an
 * AUD figure read as USD. Nothing is ever stored converted.
 */

/**
 * 2 added the member price snapshot (portfolio prices plan D12); a file at 1 gains its two tables in
 * place. 3 replaced the daily `valuation_snapshot` with the hourly `valuation_point` and its
 * `valuation_part`s (valuation history plan D2, D3, D6); a file below it has its daily rows copied
 * across as points, and the old table dropped, as it opens.
 */
export const MARKET_SCHEMA_VERSION = 3;

export class MarketSchemaNewerError extends Error {
  constructor(readonly found: number) {
    super(`market.sqlite is schema ${found}; this build knows ${MARKET_SCHEMA_VERSION}`);
    this.name = 'MarketSchemaNewerError';
  }
}

export type StoredBook = OrderBook & { name: string; observedAt: string };
export type NameStatusKind = 'ok' | 'absent' | 'unknown';
export type NameStatus = {
  name: string;
  kind: NameStatusKind;
  lastAttempt: string;
  attempts: number;
  /** Not before this time may the name be read again; `null` means whenever it is due. */
  notBefore: string | null;
  detail: string | null;
};
export type DailyTop = {
  day: string;
  currency: number;
  highestBidCents: number | null;
  lowestAskCents: number | null;
  bidUnits: number;
  askUnits: number;
};
export type StoredHistory = PriceHistory & { name: string; fetchedAt: string };
export type StoredCurve = {
  venue: 'csfloat' | 'steam';
  name: string;
  fetchedAt: string;
  etag: string | null;
  /** `null` is a recorded absence: the CDN answered 404 at `fetchedAt`. */
  doc: CurveDoc | null;
};
export type StoredFx = FxRates & { fetchedAt: string };
type CurveRow = { venue: 'csfloat' | 'steam'; name: string; fetched_at: string; etag: string | null; doc_json: string | null };

function toStoredCurve(row: CurveRow): StoredCurve {
  return { venue: row.venue, name: row.name, fetchedAt: row.fetched_at, etag: row.etag, doc: row.doc_json === null ? null : JSON.parse(row.doc_json) as CurveDoc };
}
/** One row of the member snapshot as kept, with the venue it was fetched for. */
export type StoredPrice = PriceSnapshotRow & { venue: 'steam' };
/** The snapshot's head as kept: which generation, when it was fetched, and the ETag to revalidate it by. */
export type StoredPriceSnapshot = {
  venue: 'steam';
  schema: number;
  generatedAt: string;
  exportedAt: string;
  fxAsOf: string;
  count: number;
  etag: string | null;
  /** The last time the API answered for it, with a document or a 304. */
  fetchedAt: string;
};
const SCHEMA = `
CREATE TABLE IF NOT EXISTS schema_version(version INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS book(
  name TEXT NOT NULL, currency INTEGER NOT NULL, observed_at TEXT NOT NULL, etag TEXT,
  highest_bid_cents INTEGER, lowest_ask_cents INTEGER, bid_units INTEGER NOT NULL, ask_units INTEGER NOT NULL,
  bids_json TEXT NOT NULL, asks_json TEXT NOT NULL,
  PRIMARY KEY(name, currency));
CREATE INDEX IF NOT EXISTS book_observed ON book(observed_at);
CREATE TABLE IF NOT EXISTS book_daily(
  name TEXT NOT NULL, currency INTEGER NOT NULL, day TEXT NOT NULL,
  highest_bid_cents INTEGER, lowest_ask_cents INTEGER, bid_units INTEGER NOT NULL, ask_units INTEGER NOT NULL,
  PRIMARY KEY(name, currency, day));
CREATE TABLE IF NOT EXISTS name_status(
  name TEXT PRIMARY KEY, kind TEXT NOT NULL, last_attempt TEXT NOT NULL, attempts INTEGER NOT NULL, not_before TEXT, detail TEXT);
CREATE TABLE IF NOT EXISTS history(name TEXT PRIMARY KEY, currency INTEGER NOT NULL, fetched_at TEXT NOT NULL, points_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS curve(venue TEXT NOT NULL, name TEXT NOT NULL, fetched_at TEXT NOT NULL, etag TEXT, doc_json TEXT, PRIMARY KEY(venue, name));
CREATE TABLE IF NOT EXISTS fx_snapshot(as_of TEXT PRIMARY KEY, fetched_at TEXT NOT NULL, stale INTEGER NOT NULL, rates_json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS valuation_point(
  account_id TEXT NOT NULL, at TEXT NOT NULL, recorded_at TEXT NOT NULL,
  kinds_priced INTEGER NOT NULL, kinds_unpriced INTEGER NOT NULL, units_unpriced INTEGER NOT NULL,
  PRIMARY KEY(account_id, at));
CREATE TABLE IF NOT EXISTS valuation_part(
  account_id TEXT NOT NULL, at TEXT NOT NULL, series TEXT NOT NULL, category TEXT NOT NULL, currency TEXT NOT NULL,
  cents INTEGER NOT NULL, units INTEGER NOT NULL,
  PRIMARY KEY(account_id, at, series, category, currency));
CREATE TABLE IF NOT EXISTS price_snapshot(
  venue TEXT NOT NULL, name TEXT NOT NULL, lowest_ask_cents INTEGER, highest_bid_cents INTEGER,
  ask_units INTEGER NOT NULL, bid_units INTEGER NOT NULL, bids_json TEXT NOT NULL, as_of TEXT NOT NULL, absent INTEGER NOT NULL,
  median_7d_cents INTEGER, median_30d_cents INTEGER, volume_30d INTEGER,
  PRIMARY KEY(venue, name));
CREATE TABLE IF NOT EXISTS price_snapshot_meta(
  venue TEXT PRIMARY KEY, schema INTEGER NOT NULL, generated_at TEXT NOT NULL, exported_at TEXT NOT NULL, fx_as_of TEXT NOT NULL,
  count INTEGER NOT NULL, etag TEXT, fetched_at TEXT NOT NULL);
`;

/**
 * Schema 2's daily rows as schema 3's points (valuation history plan D6): one point per account and
 * day at the day's first instant, with the largest counts the day's rows carried, and one part per
 * row, its basis as the series, no category (none was kept then) and no units. Then the old table
 * goes, so the same figure is never kept in two places. The `fx_as_of` a row carried is not kept: a
 * point is converted by the rate of its own day, which `fx_snapshot` holds.
 */
const COPY_DAILY_ROWS = `
INSERT INTO valuation_point(account_id, at, recorded_at, kinds_priced, kinds_unpriced, units_unpriced)
  SELECT account_id, day || 'T00:00:00.000Z', day || 'T00:00:00.000Z', MAX(names_priced), MAX(names_unpriced), MAX(units_unpriced)
  FROM valuation_snapshot GROUP BY account_id, day;
INSERT INTO valuation_part(account_id, at, series, category, currency, cents, units)
  SELECT account_id, day || 'T00:00:00.000Z', basis, '', currency, cents, 0 FROM valuation_snapshot;
DROP TABLE valuation_snapshot;
`;

/** Account ids per statement: the most a query binds at once, as the name batches below. */
const ACCOUNT_CHUNK = 500;

type PointRow = { account_id: string; at: string; recorded_at: string; kinds_priced: number; kinds_unpriced: number; units_unpriced: number };
type PartRow = { account_id: string; at: string; series: PointSeries; category: string; currency: string; cents: number; units: number };

/** Heads and their parts as points, oldest first and by account within an instant. */
function toPoints(heads: readonly PointRow[], parts: readonly PartRow[]): ValuationPoint[] {
  const byKey = new Map<string, ValuationPoint>();
  const points = heads.map((row) => {
    const point: ValuationPoint = {
      accountId: row.account_id, at: row.at, recordedAt: row.recorded_at,
      kindsPriced: row.kinds_priced, kindsUnpriced: row.kinds_unpriced, unitsUnpriced: row.units_unpriced, parts: []
    };
    byKey.set(`${row.account_id}\u0000${row.at}`, point);
    return point;
  });
  for (const row of parts) {
    const part: PointPart = { series: row.series, category: row.category, currency: row.currency, cents: row.cents, units: row.units };
    byKey.get(`${row.account_id}\u0000${row.at}`)?.parts.push(part);
  }
  return points.sort((a, b) => byCodeUnits(a.at, b.at) || byCodeUnits(a.accountId, b.accountId));
}

function byCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** `YYYY-MM-DD` in UTC, the day a daily row and a snapshot are keyed by. */
export function dayOf(iso: string): string {
  return iso.slice(0, 10);
}

type BookRow = {
  name: string; currency: number; observed_at: string; etag: string | null;
  highest_bid_cents: number | null; lowest_ask_cents: number | null; bid_units: number; ask_units: number;
  bids_json: string; asks_json: string;
};

type PriceRow = {
  venue: 'steam'; name: string; lowest_ask_cents: number | null; highest_bid_cents: number | null; ask_units: number; bid_units: number;
  bids_json: string; as_of: string; absent: number; median_7d_cents: number | null; median_30d_cents: number | null; volume_30d: number | null;
};

type PriceMetaRow = {
  venue: 'steam'; schema: number; generated_at: string; exported_at: string; fx_as_of: string; count: number; etag: string | null; fetched_at: string;
};

export class MarketDataStore {
  private constructor(private readonly db: DatabaseSync) {}

  /**
   * Opens or creates the file. A file stamped above this build's version is refused before any
   * statement runs, for the reason the trading record refuses one: an older build would recreate
   * what a newer one changed. The caller decides what to do with a refused cache.
   */
  static open(path: string): MarketDataStore {
    const db = new DatabaseSync(path);
    const hasVersionTable = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='schema_version'").get() as { n: number };
    const version = hasVersionTable.n === 0 ? 0 : (db.prepare('SELECT COALESCE(MAX(version), 0) AS v FROM schema_version').get() as { v: number }).v;
    if (version > MARKET_SCHEMA_VERSION) {
      db.close();
      throw new MarketSchemaNewerError(version);
    }
    db.exec('PRAGMA journal_mode=WAL');
    // Every statement in the schema is additive, so a file at an older version gains what it lacks
    // in place and keeps its books; only the stamp moves. The one step that is not additive is the
    // copy of schema 2's daily rows into points, which drops the table it copied from. So the
    // schema, the copy and the stamp are one transaction: a file closed half-way through opens
    // again at its old version with its old table whole, and is copied then.
    db.exec('BEGIN');
    try {
      db.exec(SCHEMA);
      const daily = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type='table' AND name='valuation_snapshot'").get() as { n: number };
      if (version < 3 && daily.n > 0) db.exec(COPY_DAILY_ROWS);
      if (version === 0) db.prepare('INSERT INTO schema_version(version) VALUES (?)').run(MARKET_SCHEMA_VERSION);
      else if (version < MARKET_SCHEMA_VERSION) db.prepare('UPDATE schema_version SET version=?').run(MARKET_SCHEMA_VERSION);
      db.exec('COMMIT');
    } catch (error) {
      try { db.exec('ROLLBACK'); } catch { /* SQLite already rolled it back */ }
      db.close();
      throw error;
    }
    return new MarketDataStore(db);
  }

  /** An in-memory store, for tests and for a profile whose file could not be opened. */
  static memory(): MarketDataStore {
    return MarketDataStore.open(':memory:');
  }

  close(): void {
    this.db.close();
  }

  // ── books ──────────────────────────────────────────────────────────────────────────────────

  /**
   * Replaces the book for `(name, currency)` and, if this is the day's first observation of it,
   * writes the day's top of book. The name's status becomes `ok` with its attempt count reset:
   * a parsed 200 is the end of any backoff.
   */
  putBook(name: string, book: OrderBook, observedAt: string): void {
    const write = this.db.prepare(`INSERT INTO book(name, currency, observed_at, etag, highest_bid_cents, lowest_ask_cents, bid_units, ask_units, bids_json, asks_json)
      VALUES (?,?,?,?,?,?,?,?,?,?)
      ON CONFLICT(name, currency) DO UPDATE SET observed_at=excluded.observed_at, etag=excluded.etag,
        highest_bid_cents=excluded.highest_bid_cents, lowest_ask_cents=excluded.lowest_ask_cents,
        bid_units=excluded.bid_units, ask_units=excluded.ask_units, bids_json=excluded.bids_json, asks_json=excluded.asks_json`);
    const daily = this.db.prepare(`INSERT OR IGNORE INTO book_daily(name, currency, day, highest_bid_cents, lowest_ask_cents, bid_units, ask_units) VALUES (?,?,?,?,?,?,?)`);
    const status = this.db.prepare(`INSERT INTO name_status(name, kind, last_attempt, attempts, not_before, detail) VALUES (?,'ok',?,0,NULL,NULL)
      ON CONFLICT(name) DO UPDATE SET kind='ok', last_attempt=excluded.last_attempt, attempts=0, not_before=NULL, detail=NULL`);
    this.db.exec('BEGIN');
    try {
      write.run(name, book.currency, observedAt, book.etag, book.highestBidCents, book.lowestAskCents, book.bidUnits, book.askUnits,
        JSON.stringify(book.bids.map((level) => [level.priceCents, level.quantity])), JSON.stringify(book.asks.map((level) => [level.priceCents, level.quantity])));
      daily.run(name, book.currency, dayOf(observedAt), book.highestBidCents, book.lowestAskCents, book.bidUnits, book.askUnits);
      status.run(name, observedAt);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** The newest book for a name in any currency, or in one currency when asked. */
  book(name: string, currency?: number): StoredBook | undefined {
    const row = currency === undefined
      ? this.db.prepare('SELECT * FROM book WHERE name=? ORDER BY observed_at DESC LIMIT 1').get(name) as BookRow | undefined
      : this.db.prepare('SELECT * FROM book WHERE name=? AND currency=?').get(name, currency) as BookRow | undefined;
    return row ? toStoredBook(row) : undefined;
  }

  /** The newest book per name, for a batch, in one query per 500 names. */
  books(names: readonly string[]): Map<string, StoredBook> {
    const out = new Map<string, StoredBook>();
    for (let start = 0; start < names.length; start += 500) {
      const chunk = names.slice(start, start + 500);
      const rows = this.db.prepare(`SELECT * FROM book WHERE name IN (${chunk.map(() => '?').join(',')}) ORDER BY observed_at ASC`).all(...chunk) as BookRow[];
      for (const row of rows) out.set(row.name, toStoredBook(row));
    }
    return out;
  }

  markAbsent(name: string, at: string, notBefore: string): void {
    this.db.prepare(`INSERT INTO name_status(name, kind, last_attempt, attempts, not_before, detail) VALUES (?,'absent',?,1,?,NULL)
      ON CONFLICT(name) DO UPDATE SET kind='absent', last_attempt=excluded.last_attempt, attempts=attempts+1, not_before=excluded.not_before, detail=NULL`).run(name, at, notBefore);
  }

  markUnknown(name: string, at: string, detail: string, notBefore: string): void {
    this.db.prepare(`INSERT INTO name_status(name, kind, last_attempt, attempts, not_before, detail) VALUES (?,'unknown',?,1,?,?)
      ON CONFLICT(name) DO UPDATE SET kind='unknown', last_attempt=excluded.last_attempt, attempts=attempts+1, not_before=excluded.not_before, detail=excluded.detail`).run(name, at, notBefore, detail);
  }

  status(name: string): NameStatus | undefined {
    const row = this.db.prepare('SELECT * FROM name_status WHERE name=?').get(name) as { name: string; kind: NameStatusKind; last_attempt: string; attempts: number; not_before: string | null; detail: string | null } | undefined;
    return row ? { name: row.name, kind: row.kind, lastAttempt: row.last_attempt, attempts: row.attempts, notBefore: row.not_before, detail: row.detail } : undefined;
  }

  statuses(names: readonly string[]): Map<string, NameStatus> {
    const out = new Map<string, NameStatus>();
    for (let start = 0; start < names.length; start += 500) {
      const chunk = names.slice(start, start + 500);
      const rows = this.db.prepare(`SELECT * FROM name_status WHERE name IN (${chunk.map(() => '?').join(',')})`).all(...chunk) as Array<{ name: string; kind: NameStatusKind; last_attempt: string; attempts: number; not_before: string | null; detail: string | null }>;
      for (const row of rows) out.set(row.name, { name: row.name, kind: row.kind, lastAttempt: row.last_attempt, attempts: row.attempts, notBefore: row.not_before, detail: row.detail });
    }
    return out;
  }

  /** When each name's newest book was observed; a name with no book is left out. */
  observedAt(names: readonly string[]): Map<string, string> {
    const out = new Map<string, string>();
    for (let start = 0; start < names.length; start += 500) {
      const chunk = names.slice(start, start + 500);
      const rows = this.db.prepare(`SELECT name, MAX(observed_at) AS observed_at FROM book WHERE name IN (${chunk.map(() => '?').join(',')}) GROUP BY name`).all(...chunk) as Array<{ name: string; observed_at: string }>;
      for (const row of rows) out.set(row.name, row.observed_at);
    }
    return out;
  }

  /** The day-by-day top of book for one name and currency, oldest first. */
  bookDaily(name: string, currency: number, sinceDay?: string): DailyTop[] {
    const rows = (sinceDay === undefined
      ? this.db.prepare('SELECT * FROM book_daily WHERE name=? AND currency=? ORDER BY day').all(name, currency)
      : this.db.prepare('SELECT * FROM book_daily WHERE name=? AND currency=? AND day>=? ORDER BY day').all(name, currency, sinceDay)
    ) as Array<{ day: string; currency: number; highest_bid_cents: number | null; lowest_ask_cents: number | null; bid_units: number; ask_units: number }>;
    return rows.map((row) => ({ day: row.day, currency: row.currency, highestBidCents: row.highest_bid_cents, lowestAskCents: row.lowest_ask_cents, bidUnits: row.bid_units, askUnits: row.ask_units }));
  }

  // ── history ────────────────────────────────────────────────────────────────────────────────

  putHistory(name: string, history: PriceHistory, fetchedAt: string): void {
    this.db.prepare(`INSERT INTO history(name, currency, fetched_at, points_json) VALUES (?,?,?,?)
      ON CONFLICT(name) DO UPDATE SET currency=excluded.currency, fetched_at=excluded.fetched_at, points_json=excluded.points_json`)
      .run(name, history.currency, fetchedAt, JSON.stringify(history.points.map((point) => [point.time, point.medianCents, point.purchases])));
  }

  history(name: string): StoredHistory | undefined {
    const row = this.db.prepare('SELECT * FROM history WHERE name=?').get(name) as { name: string; currency: number; fetched_at: string; points_json: string } | undefined;
    if (!row) return undefined;
    const points = (JSON.parse(row.points_json) as Array<[number, number, number]>).map(([time, medianCents, purchases]) => ({ time, medianCents, purchases }));
    return { name: row.name, currency: row.currency, fetchedAt: row.fetched_at, points };
  }

  // ── curves ─────────────────────────────────────────────────────────────────────────────────

  putCurve(venue: 'csfloat' | 'steam', name: string, doc: CurveDoc | null, fetchedAt: string, etag: string | null): void {
    this.db.prepare(`INSERT INTO curve(venue, name, fetched_at, etag, doc_json) VALUES (?,?,?,?,?)
      ON CONFLICT(venue, name) DO UPDATE SET fetched_at=excluded.fetched_at, etag=excluded.etag, doc_json=excluded.doc_json`)
      .run(venue, name, fetchedAt, etag, doc === null ? null : JSON.stringify(doc));
  }

  curve(venue: 'csfloat' | 'steam', name: string): StoredCurve | undefined {
    const row = this.db.prepare('SELECT * FROM curve WHERE venue=? AND name=?').get(venue, name) as CurveRow | undefined;
    return row ? toStoredCurve(row) : undefined;
  }

  /** The copies held for many names on one venue, 500 a query; a name with no row is left out. */
  curves(venue: 'csfloat' | 'steam', names: readonly string[]): Map<string, StoredCurve> {
    const out = new Map<string, StoredCurve>();
    for (let start = 0; start < names.length; start += 500) {
      const chunk = names.slice(start, start + 500);
      const rows = this.db.prepare(`SELECT * FROM curve WHERE venue=? AND name IN (${chunk.map(() => '?').join(',')})`).all(venue, ...chunk) as CurveRow[];
      for (const row of rows) out.set(row.name, toStoredCurve(row));
    }
    return out;
  }

  /** A copy the API confirmed unchanged (304): it is as fresh as if it had been fetched now. */
  touchCurve(venue: 'csfloat' | 'steam', name: string, fetchedAt: string): void {
    this.db.prepare('UPDATE curve SET fetched_at=? WHERE venue=? AND name=?').run(fetchedAt, venue, name);
  }

  // ── fx ─────────────────────────────────────────────────────────────────────────────────────

  putFx(rates: FxRates, fetchedAt: string): void {
    this.db.prepare(`INSERT INTO fx_snapshot(as_of, fetched_at, stale, rates_json) VALUES (?,?,?,?)
      ON CONFLICT(as_of) DO UPDATE SET fetched_at=excluded.fetched_at, stale=excluded.stale, rates_json=excluded.rates_json`)
      .run(rates.asOf, fetchedAt, rates.stale ? 1 : 0, JSON.stringify(rates.rates));
  }

  latestFx(): StoredFx | undefined {
    const row = this.db.prepare('SELECT * FROM fx_snapshot ORDER BY as_of DESC LIMIT 1').get() as { as_of: string; fetched_at: string; stale: number; rates_json: string } | undefined;
    return row ? toStoredFx(row) : undefined;
  }

  /** The newest snapshot at or before `asOf`, so a past valuation converts at its own day's rate. */
  fxAt(asOf: string): StoredFx | undefined {
    const row = this.db.prepare('SELECT * FROM fx_snapshot WHERE as_of<=? ORDER BY as_of DESC LIMIT 1').get(asOf) as { as_of: string; fetched_at: string; stale: number; rates_json: string } | undefined;
    return row ? toStoredFx(row) : undefined;
  }

  // ── the member price snapshot ──────────────────────────────────────────────────────────────

  /**
   * Replaces the venue's rows and its head in one transaction (portfolio prices plan D12): a
   * document is one generation, and a reader must never see half of the last hour beside half of
   * this one. `fetchedAt` is when the API answered; the document's own times are kept beside it.
   */
  putPriceSnapshot(snapshot: PriceSnapshot, fetchedAt: string, etag: string | null): void {
    const insert = this.db.prepare(`INSERT INTO price_snapshot(venue, name, lowest_ask_cents, highest_bid_cents, ask_units, bid_units, bids_json, as_of, absent, median_7d_cents, median_30d_cents, volume_30d)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`);
    const meta = this.db.prepare(`INSERT INTO price_snapshot_meta(venue, schema, generated_at, exported_at, fx_as_of, count, etag, fetched_at) VALUES (?,?,?,?,?,?,?,?)
      ON CONFLICT(venue) DO UPDATE SET schema=excluded.schema, generated_at=excluded.generated_at, exported_at=excluded.exported_at, fx_as_of=excluded.fx_as_of,
        count=excluded.count, etag=excluded.etag, fetched_at=excluded.fetched_at`);
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM price_snapshot WHERE venue=?').run(snapshot.venue);
      for (const row of snapshot.rows) {
        insert.run(snapshot.venue, row.name, row.lowestAskCents, row.highestBidCents, row.askUnits, row.bidUnits,
          JSON.stringify(row.bids.map((level) => [level.priceCents, level.quantity])), row.asOf, row.absent ? 1 : 0, row.median7dCents, row.median30dCents, row.volume30d);
      }
      meta.run(snapshot.venue, snapshot.schema, snapshot.generatedAt, snapshot.exportedAt, snapshot.fxAsOf, snapshot.rows.length, etag, fetchedAt);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** The API answered 304: the copy held is this hour's, and only when it was last confirmed moves. */
  touchPriceSnapshot(venue: 'steam', fetchedAt: string): void {
    this.db.prepare('UPDATE price_snapshot_meta SET fetched_at=? WHERE venue=?').run(fetchedAt, venue);
  }

  priceSnapshot(venue: 'steam'): StoredPriceSnapshot | undefined {
    const row = this.db.prepare('SELECT * FROM price_snapshot_meta WHERE venue=?').get(venue) as PriceMetaRow | undefined;
    if (!row) return undefined;
    return { venue: row.venue, schema: row.schema, generatedAt: row.generated_at, exportedAt: row.exported_at, fxAsOf: row.fx_as_of, count: row.count, etag: row.etag, fetchedAt: row.fetched_at };
  }

  /** The snapshot's rows for a batch of names, in one query per 500; a name the snapshot lacks is left out. */
  prices(venue: 'steam', names: readonly string[]): Map<string, StoredPrice> {
    const out = new Map<string, StoredPrice>();
    for (let start = 0; start < names.length; start += 500) {
      const chunk = names.slice(start, start + 500);
      const rows = this.db.prepare(`SELECT * FROM price_snapshot WHERE venue=? AND name IN (${chunk.map(() => '?').join(',')})`).all(venue, ...chunk) as PriceRow[];
      for (const row of rows) out.set(row.name, toStoredPrice(row));
    }
    return out;
  }

  // ── valuation history ──────────────────────────────────────────────────────────────────────

  /**
   * Replaces the account's point for that hour, head and parts together, unless the one held priced
   * more kinds. False when the held point was kept.
   *
   * One point an hour, and a later write in the hour is the hour's figure only when it priced at
   * least as many kinds (valuation history plan D2): a thinner read must never overwrite a fuller
   * one and leave a dip that nothing explains. The point is replaced whole, so no part of the
   * figure it replaces survives beside it: a category the account has since sold out of is gone.
   */
  putValuationPoint(point: ValuationPoint): boolean {
    const held = this.db.prepare('SELECT kinds_priced FROM valuation_point WHERE account_id=? AND at=?');
    const head = this.db.prepare(`INSERT INTO valuation_point(account_id, at, recorded_at, kinds_priced, kinds_unpriced, units_unpriced) VALUES (?,?,?,?,?,?)
      ON CONFLICT(account_id, at) DO UPDATE SET recorded_at=excluded.recorded_at, kinds_priced=excluded.kinds_priced,
        kinds_unpriced=excluded.kinds_unpriced, units_unpriced=excluded.units_unpriced`);
    const part = this.db.prepare('INSERT INTO valuation_part(account_id, at, series, category, currency, cents, units) VALUES (?,?,?,?,?,?,?)');
    this.db.exec('BEGIN');
    try {
      const kept = held.get(point.accountId, point.at) as { kinds_priced: number } | undefined;
      if (kept !== undefined && kept.kinds_priced > point.kindsPriced) {
        this.db.exec('COMMIT');
        return false;
      }
      this.db.prepare('DELETE FROM valuation_part WHERE account_id=? AND at=?').run(point.accountId, point.at);
      head.run(point.accountId, point.at, point.recordedAt, point.kindsPriced, point.kindsUnpriced, point.unitsUnpriced);
      for (const row of point.parts) part.run(point.accountId, point.at, row.series, row.category, row.currency, row.cents, row.units);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Every point of these accounts at or after `sinceAt` (all of them when null), oldest first, each with its parts. */
  valuationPoints(accountIds: readonly string[], sinceAt: string | null): ValuationPoint[] {
    const heads: PointRow[] = [];
    const parts: PartRow[] = [];
    for (let start = 0; start < accountIds.length; start += ACCOUNT_CHUNK) {
      const chunk = accountIds.slice(start, start + ACCOUNT_CHUNK);
      const marks = chunk.map(() => '?').join(',');
      const since = sinceAt === null ? '' : ' AND at>=?';
      const params = sinceAt === null ? chunk : [...chunk, sinceAt];
      heads.push(...this.db.prepare(`SELECT * FROM valuation_point WHERE account_id IN (${marks})${since}`).all(...params) as PointRow[]);
      parts.push(...this.db.prepare(`SELECT * FROM valuation_part WHERE account_id IN (${marks})${since} ORDER BY series, category, currency`).all(...params) as PartRow[]);
    }
    return toPoints(heads, parts);
  }

  /** Each account's newest point before `at`, with its parts: what a read carries forward from at its left edge. */
  valuationPointsBefore(accountIds: readonly string[], at: string): ValuationPoint[] {
    const heads: PointRow[] = [];
    const parts: PartRow[] = [];
    for (let start = 0; start < accountIds.length; start += ACCOUNT_CHUNK) {
      const chunk = accountIds.slice(start, start + ACCOUNT_CHUNK);
      const newest = `SELECT account_id, MAX(at) AS at FROM valuation_point WHERE account_id IN (${chunk.map(() => '?').join(',')}) AND at<? GROUP BY account_id`;
      heads.push(...this.db.prepare(`SELECT p.* FROM valuation_point p JOIN (${newest}) n ON p.account_id=n.account_id AND p.at=n.at`).all(...chunk, at) as PointRow[]);
      parts.push(...this.db.prepare(`SELECT p.* FROM valuation_part p JOIN (${newest}) n ON p.account_id=n.account_id AND p.at=n.at ORDER BY p.series, p.category, p.currency`).all(...chunk, at) as PartRow[]);
    }
    return toPoints(heads, parts);
  }

  hasValuationPoint(accountId: string, at: string): boolean {
    return this.db.prepare('SELECT 1 AS found FROM valuation_point WHERE account_id=? AND at=?').get(accountId, at) !== undefined;
  }

  /**
   * Thins points from UTC days more than HOURLY_WINDOW_DAYS old to each account's last point of each
   * day; returns how many points went.
   *
   * A day is thinned only once all of it is older than the window, so the hourly read of the last
   * seven days never meets a thinned hour. Nothing is rewritten: the day keeps the point it ended
   * on, a day already down to one point is untouched, and a daily point is never deleted (valuation
   * history plan D5). The parts of every point that goes go with it, in the same transaction.
   */
  thinValuationPoints(now: Date): number {
    const edge = new Date(now.getTime() - HOURLY_WINDOW_DAYS * 24 * 60 * 60_000);
    if (Number.isNaN(edge.getTime())) throw new RangeError('thinValuationPoints: not a time');
    const cutoff = `${edge.toISOString().slice(0, 10)}T00:00:00.000Z`;
    // A point with a later point of the same account on the same UTC day. `date(day, '+1 day')` is
    // the next day's `YYYY-MM-DD`, which sorts after every instant of the day and before every one
    // of the next. Found on the heads, which are few, and deleted by key, so a pass with nothing to
    // thin reads no part at all.
    const doomed = this.db.prepare(`SELECT account_id, at FROM valuation_point p WHERE at<? AND EXISTS (
      SELECT 1 FROM valuation_point later WHERE later.account_id=p.account_id AND later.at>p.at AND later.at<date(substr(p.at, 1, 10), '+1 day'))`)
      .all(cutoff) as Array<{ account_id: string; at: string }>;
    if (doomed.length === 0) return 0;
    const parts = this.db.prepare('DELETE FROM valuation_part WHERE account_id=? AND at=?');
    const head = this.db.prepare('DELETE FROM valuation_point WHERE account_id=? AND at=?');
    this.db.exec('BEGIN');
    try {
      for (const row of doomed) {
        parts.run(row.account_id, row.at);
        head.run(row.account_id, row.at);
      }
      this.db.exec('COMMIT');
      return doomed.length;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Every point and part of one account: what removing the account takes with it. */
  forgetValuation(accountId: string): void {
    this.db.exec('BEGIN');
    try {
      this.db.prepare('DELETE FROM valuation_part WHERE account_id=?').run(accountId);
      this.db.prepare('DELETE FROM valuation_point WHERE account_id=?').run(accountId);
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  /** Row counts per table, for a status line and for tests. */
  counts(): Record<'book' | 'book_daily' | 'name_status' | 'history' | 'curve' | 'fx_snapshot' | 'valuation_point' | 'valuation_part' | 'price_snapshot', number> {
    const count = (table: string): number => (this.db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;
    return {
      book: count('book'), book_daily: count('book_daily'), name_status: count('name_status'), history: count('history'), curve: count('curve'),
      fx_snapshot: count('fx_snapshot'), valuation_point: count('valuation_point'), valuation_part: count('valuation_part'), price_snapshot: count('price_snapshot')
    };
  }
}

function toStoredPrice(row: PriceRow): StoredPrice {
  return {
    venue: row.venue,
    name: row.name,
    lowestAskCents: row.lowest_ask_cents,
    highestBidCents: row.highest_bid_cents,
    askUnits: row.ask_units,
    bidUnits: row.bid_units,
    bids: (JSON.parse(row.bids_json) as Array<[number, number]>).map(([priceCents, quantity]) => ({ priceCents, quantity })),
    asOf: row.as_of,
    absent: row.absent === 1,
    median7dCents: row.median_7d_cents,
    median30dCents: row.median_30d_cents,
    volume30d: row.volume_30d
  };
}

function toStoredBook(row: BookRow): StoredBook {
  const levels = (json: string): Array<{ priceCents: number; quantity: number }> =>
    (JSON.parse(json) as Array<[number, number]>).map(([priceCents, quantity]) => ({ priceCents, quantity }));
  return {
    name: row.name,
    currency: row.currency,
    observedAt: row.observed_at,
    etag: row.etag,
    highestBidCents: row.highest_bid_cents,
    lowestAskCents: row.lowest_ask_cents,
    bidUnits: row.bid_units,
    askUnits: row.ask_units,
    bids: levels(row.bids_json),
    asks: levels(row.asks_json)
  };
}

function toStoredFx(row: { as_of: string; fetched_at: string; stale: number; rates_json: string }): StoredFx {
  return { base: 'USD', asOf: row.as_of, fetchedAt: row.fetched_at, stale: row.stale === 1, rates: JSON.parse(row.rates_json) as Record<string, number> };
}
