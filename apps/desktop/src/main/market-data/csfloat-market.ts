import { convert, type FxRates } from '@cslytics/market-data';
import type { CsfloatMarketAnswer, CsfloatMarketBid, CsfloatMarketListing, CsfloatSalesDay } from '@cslytics/ports';
import type { EngineCommand } from '../../shared/api.js';
import type { CsfloatBookAnswer, CsfloatPart, CsfloatSalesAnswer } from '../../shared/market.js';

/**
 * CSFloat's public market for the Items page, read with the account's own CSFloat key (the
 * runtime's `csfloat.market`, which passes each answer through and keeps none).
 *
 * The market is the same whoever reads it, so an answer is kept per name, for whichever account
 * asked: a page opened again inside the freshness window costs CSFloat nothing. The windows are set
 * by the venue's budgets, which are per key and shared with the person's own use of the website
 * (corpus `csfloat.concept.rate-limits`): the listing search and the buy-order match are 200 an
 * hour each, so the book is read at most once a minute per name; the sales history is 500 a day
 * and changes once a day, so it is read at most every six hours. A throttle holds the name until
 * the venue's own wait; a failure, for half a minute. Either way the page keeps the newest answer it
 * had, with its age, and says why it is not newer.
 *
 * Nothing here is written to disk. It is a view of a market, and the trading record never sees it.
 */

/** A book read within this long is current: two requests a minute per name open, inside CSFloat's 200 an hour. */
export const CSFLOAT_BOOK_FRESH_MS = 60_000;
/** A sales history read within this long is current: CSFloat adds a day at a time, and allows 500 reads a day. */
export const CSFLOAT_SALES_FRESH_MS = 6 * 60 * 60_000;
/** After a read that failed, the name is left alone this long. */
export const CSFLOAT_RETRY_MS = 30_000;
/** A throttle the venue named no wait for is waited out this long, the transport's own default. */
export const CSFLOAT_THROTTLE_MS = 60_000;

type Part = 'listings' | 'bids' | 'sales';
type ValueOf<P extends Part> = P extends 'listings' ? CsfloatMarketListing[] : P extends 'bids' ? CsfloatMarketBid[] : CsfloatSalesDay[];

/** A journey's seeded market in place of the runtime's reads: a profile holding `market-seed.json` (`csfloat`). */
export type CsfloatMarketSeed = {
  listings?: Record<string, CsfloatMarketListing[]>;
  bids?: Record<string, CsfloatMarketBid[]>;
  sales?: Record<string, CsfloatSalesDay[]>;
};

export type CsfloatMarketDeps = {
  invoke: (command: EngineCommand) => Promise<unknown>;
  now: () => Date;
  /** The paint index CSFloat addresses a skin's sales by, from the catalogue; null for an item with none. */
  paintIndex: (name: string) => number | null;
  seeded?: CsfloatMarketSeed | null;
};

type Held<T> = { value: T | null; observedAt: string | null; askedAt: number; notBefore: number; last: CsfloatPart<T> };

export class CsfloatMarket {
  private readonly held = new Map<string, Held<unknown>>();
  private readonly inflight = new Map<string, Promise<CsfloatPart<unknown>>>();

  constructor(private readonly deps: CsfloatMarketDeps) {}

  /** Both sides of the book for a name: the cheapest listings and the plain buy orders, each its own read. */
  async book(accountId: string, name: string): Promise<CsfloatBookAnswer> {
    const [listings, bids] = await Promise.all([this.part(accountId, name, 'listings'), this.part(accountId, name, 'bids')]);
    return { name, listings, bids, converted: { ask: null, bid: null } };
  }

  /** The daily sales for a name. */
  async sales(accountId: string, name: string): Promise<CsfloatSalesAnswer> {
    return { name, sales: await this.part(accountId, name, 'sales') };
  }

  private part<P extends Part>(accountId: string, name: string, part: P): Promise<CsfloatPart<ValueOf<P>>> {
    const key = `${part}\0${name}`;
    const now = this.deps.now().getTime();
    const held = this.held.get(key) as Held<ValueOf<P>> | undefined;
    const fresh = part === 'sales' ? CSFLOAT_SALES_FRESH_MS : CSFLOAT_BOOK_FRESH_MS;
    if (held && held.last.state === 'ok' && now - held.askedAt < fresh) return Promise.resolve(held.last);
    if (held && held.notBefore > now) return Promise.resolve(held.last);
    const running = this.inflight.get(key) as Promise<CsfloatPart<ValueOf<P>>> | undefined;
    if (running) return running;
    const read = this.read(accountId, name, part, key, held, now).finally(() => this.inflight.delete(key));
    this.inflight.set(key, read as Promise<CsfloatPart<unknown>>);
    return read;
  }

  private async read<P extends Part>(accountId: string, name: string, part: P, key: string, held: Held<ValueOf<P>> | undefined, now: number): Promise<CsfloatPart<ValueOf<P>>> {
    let answer: CsfloatMarketAnswer<ValueOf<P>>;
    try {
      answer = this.deps.seeded ? seededAnswer(this.deps.seeded, name, part) : await this.deps.invoke({
        type: 'csfloat.market', accountId, name, part, ...(part === 'sales' ? { paintIndex: this.deps.paintIndex(name) } : {})
      }) as CsfloatMarketAnswer<ValueOf<P>>;
    } catch {
      answer = { kind: 'unavailable', cause: 'transport', raw: null };
    }
    const at = this.deps.now();
    const kept = { value: held?.value ?? null, observedAt: held?.observedAt ?? null };
    let last: CsfloatPart<ValueOf<P>>;
    let notBefore = now + CSFLOAT_RETRY_MS;
    switch (answer.kind) {
      case 'ok':
        last = { state: 'ok', value: answer.value, observedAt: at.toISOString(), until: null };
        notBefore = 0;
        break;
      case 'no-key':
      case 'unsupported':
        // Nothing to hold: the page says why and offers the way to a key.
        last = { state: answer.kind, value: null, observedAt: null, until: null };
        notBefore = 0;
        break;
      case 'throttled': {
        const wait = answer.retryAfterMs ?? CSFLOAT_THROTTLE_MS;
        notBefore = now + wait;
        last = { state: 'throttled', ...kept, until: new Date(now + wait).toISOString() };
        break;
      }
      case 'rejected':
        // A history CSFloat does not hold is an empty one, not a refusal of the key.
        last = part === 'sales' && answer.reason === 'not-found'
          ? { state: 'ok', value: [] as unknown as ValueOf<P>, observedAt: at.toISOString(), until: null }
          : { state: answer.reason === 'invalid-key' ? 'invalid-key' : 'refused', ...kept, until: null };
        if (last.state === 'ok') notBefore = 0;
        break;
      default:
        last = { state: 'unavailable', ...kept, until: null };
    }
    this.held.set(key, { value: last.value, observedAt: last.observedAt, askedAt: now, notBefore, last } as Held<unknown>);
    return last;
  }
}

/**
 * The book's lowest ask and best bid converted to the page's currency, as the Steam quote's are: a
 * display grade, never a price (AGENTS.md rule 9). CSFloat names every amount in US dollars.
 */
export function withConversions(answer: CsfloatBookAnswer, base: string, fx: FxRates | null): CsfloatBookAnswer {
  const at = (cents: number | undefined): CsfloatBookAnswer['converted']['ask'] =>
    cents === undefined || base === CSFLOAT_CODE ? null : convert(cents, CSFLOAT_CODE, base, fx);
  return { ...answer, converted: { ask: at(answer.listings.value?.[0]?.priceCents), bid: at(answer.bids.value?.[0]?.priceCents) } };
}

/** CSFloat's currency by code: US dollars, `CSFLOAT_CURRENCY` in the ports' numbering. */
const CSFLOAT_CODE = 'USD';

/**
 * The paint index CSFloat addresses a skin's sales by: the middle of the catalogue key (`def:paint:quality:kit`)
 * of the market name's own variant. Null for an item with no paint, which CSFloat addresses by name
 * alone, and for a name the catalogue does not hold. A Doppler's phases share a market name and not
 * a paint index; the page then shows the first phase the catalogue lists.
 */
export function paintIndexOf(variants: { variants: ReadonlyArray<{ name: string; keys: readonly string[] }> }, name: string): number | null {
  const own = variants.variants.find((variant) => variant.name === name) ?? (variants.variants.length === 1 ? variants.variants[0] : undefined);
  for (const key of own?.keys ?? []) {
    const paint = key.split(':')[1] ?? '';
    if (/^\d+$/.test(paint)) return Number(paint);
  }
  return null;
}

function seededAnswer<P extends Part>(seed: CsfloatMarketSeed, name: string, part: P): CsfloatMarketAnswer<ValueOf<P>> {
  const value = seed[part]?.[name];
  return { kind: 'ok', value: (value ?? []) as ValueOf<P> };
}
