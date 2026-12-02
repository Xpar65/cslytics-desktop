import React, { useEffect, useMemo, useState } from 'react';
import { CSFLOAT_CURRENCY, type CsfloatMarketBid, type CsfloatMarketListing } from '@cslytics/ports';
import type { CsfloatBookAnswer, CsfloatPart, CsfloatSalesAnswer } from '../../../shared/market.js';
import { Tip } from '../../components/Tip.js';
import { Button, Empty, Notice, Panel, PanelHeader, Skeleton } from '../../components/ui.js';
import { VenueMark } from '../../components/VenueMark.js';
import { engine } from '../../lib/engine.js';
import { currencyCodeOf, formatAmount, formatTick } from '../../lib/money.js';
import { ChartSkeleton, Figure, SPANS, since, type Loaded, type Span } from './ItemPanels.js';
import { ageLabel } from './live-book.js';
import { PriceChart, type ChartSeries } from './PriceChart.js';

/**
 * The Items page with CSFloat chosen: CSFloat's own book and sales for the name, read with the
 * account's CSFloat key through main (`item.csfloat`), never Steam's.
 *
 * The book is CSFloat's cheapest fifty buy-now listings, each a single item at its own float, and
 * the plain buy orders it matches to the name: the ones that would take any unit of it. It is read
 * when the page opens and once a minute while it stays open on CSFloat, because the key's budget is
 * two hundred of each an hour and the person's own use of the website draws on it too. The sales
 * are CSFloat's mean sale per day, read at most every six hours. Every amount is US dollars, as
 * CSFloat names it; the quote converts its two figures to the page's currency the way Steam's are.
 */

/** How often the open page asks for CSFloat's book again; main answers from what it holds inside a minute. */
export const CSFLOAT_BOOK_MS = 60_000;
const BOOK_ROWS = 10;
const LISTING_PAGE = 50;

/** Who reads CSFloat for the page: the account whose key is used, or the account to add one to. */
export type CsfloatReach =
  | { state: 'ready'; accountId: string; accountName: string }
  | { state: 'add'; accountId: string; accountName: string }
  | { state: 'unknown' };

/** The book, while the page is open on CSFloat: read now, then once a minute while the window is visible. */
export function useCsfloatBook(name: string, accountId: string | null): Loaded<CsfloatBookAnswer> {
  const [book, setBook] = useState<Loaded<CsfloatBookAnswer>>({ state: 'loading' });
  useEffect(() => {
    if (accountId === null) return undefined;
    let live = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = async (): Promise<void> => {
      if (document.visibilityState !== 'hidden') {
        try {
          const answer = await engine.itemCsfloatBook(name, accountId);
          if (live) setBook({ state: 'ready', value: answer });
        } catch (failure) {
          // A failed ask keeps the book on screen; only a page that has none says it failed.
          if (live) setBook((current) => (current.state === 'ready' ? current : { state: 'failed', error: message(failure) }));
        }
      }
      if (live) timer = setTimeout(() => { void tick(); }, CSFLOAT_BOOK_MS);
    };
    void tick();
    return () => { live = false; clearTimeout(timer); };
  }, [name, accountId]);
  return book;
}

/** The sales, once per name and account; main keeps them for six hours. */
export function useCsfloatSales(name: string, accountId: string | null): Loaded<CsfloatSalesAnswer> {
  const [sales, setSales] = useState<Loaded<CsfloatSalesAnswer>>({ state: 'loading' });
  useEffect(() => {
    if (accountId === null) return undefined;
    let live = true;
    engine.itemCsfloatSales(name, accountId)
      .then((value) => { if (live) setSales({ state: 'ready', value }); })
      .catch((failure: unknown) => { if (live) setSales({ state: 'failed', error: message(failure) }); });
    return () => { live = false; };
  }, [name, accountId]);
  return sales;
}

/** CSFloat's quote: its cheapest listing, its best plain buy order, and how many listings were read. */
export function CsfloatQuote({ book }: { book: Loaded<CsfloatBookAnswer> }): React.JSX.Element | null {
  if (book.state === 'failed') return null;
  const answer = book.state === 'ready' ? book.value : null;
  const listings = answer?.listings.value ?? null;
  const bids = answer?.bids.value ?? null;
  if (answer === null || (listings === null && bids === null)) {
    if (answer !== null) return null;
    return (
      <div className="items-quote" aria-hidden="true">
        {[0, 1, 2].map((n) => <div key={n} className="items-figure"><Skeleton width={36} height={10} /><Skeleton width={96} height={22} /></div>)}
      </div>
    );
  }
  const read = answer.listings.observedAt ?? answer.bids.observedAt ?? '';
  const count = listings?.length ?? 0;
  return (
    <div className="items-quote" data-testid="item-quote" data-venue="csfloat">
      <Figure label="Ask" tone="ask" testId="item-book-ask" cents={listings?.[0]?.priceCents ?? null} currency={CSFLOAT_CURRENCY} converted={answer.converted.ask} move={null} read={read} />
      <Figure label="Bid" tone="bid" testId="item-book-bid" cents={bids?.[0]?.priceCents ?? null} currency={CSFLOAT_CURRENCY} converted={answer.converted.bid} move={null} read={read} />
      <div className="items-figure" data-minor="true" data-testid="item-book-listed">
        <div className="holdings-label">Listed</div>
        <div className="items-amount num">{count >= LISTING_PAGE ? `${LISTING_PAGE}+` : count.toLocaleString()}</div>
      </div>
    </div>
  );
}

/** When a CSFloat part was read, and whose key read it, in a few words with the rest in a tip. */
function ReadMark({ observedAt, reach, what }: { observedAt: string | null; reach: CsfloatReach; what: string }): React.JSX.Element | null {
  const now = useNow();
  if (observedAt === null) return null;
  const age = ageLabel(Math.max(0, now - Date.parse(observedAt)));
  const whose = reach.state === 'ready' ? ` with ${reach.accountName}'s CSFloat key` : '';
  return (
    <span className="items-live" data-testid="item-csfloat-read">
      <Tip label={`About ${what}`} content={`${what}, read from CSFloat${whose} ${age} (${new Date(observedAt).toLocaleString()}), in USD.`}>
        Read {age}
      </Tip>
      <span className="items-live-code">{currencyCodeOf(CSFLOAT_CURRENCY)}</span>
    </span>
  );
}

/**
 * Why a part is not current, said once above what it still shows: CSFloat refused the key, spent
 * its budget, or did not answer. A part with nothing to show says it in the panel's body instead.
 */
function PartNotice({ part, onSettings, testId }: { part: CsfloatPart<unknown>; onSettings: () => void; testId: string }): React.JSX.Element | null {
  const settings = <Button size="sm" variant="ghost" icon="settings" onClick={onSettings}>CSFloat settings</Button>;
  const held = part.observedAt !== null;
  switch (part.state) {
    case 'ok': return null;
    case 'no-key':
      return <Notice tone="warn" role="status" title="No CSFloat key in use" action={settings}>Connect the key again in Settings to read CSFloat&apos;s market.</Notice>;
    case 'unsupported':
      return <Notice tone="info" role="status">This engine host does not read CSFloat&apos;s market.</Notice>;
    case 'invalid-key':
      return <Notice tone="error" role="status" title="CSFloat refused the saved key" action={settings}>{held ? 'Showing the last read. ' : ''}Replace the key in Settings.</Notice>;
    case 'refused':
      return <Notice tone="warn" role="status">CSFloat refused this read for the saved key{held ? '; showing the last one' : ''}.</Notice>;
    case 'throttled':
      return (
        <Notice tone="warn" role="status">
          <span data-testid={`${testId}-throttled`}>
            CSFloat&apos;s limit for this key is spent{part.until ? ` until ${new Date(part.until).toLocaleTimeString()}` : ''}{held ? '; showing the last read' : ''}.
          </span>
        </Notice>
      );
    default:
      return <Notice tone="warn" role="status">CSFloat did not answer{held ? '; showing the last read' : ''}. The page asks again in a minute.</Notice>;
  }
}

export function CsfloatBookPanel({ book, reach, onSettings }: {
  book: Loaded<CsfloatBookAnswer>;
  reach: CsfloatReach;
  onSettings: () => void;
}): React.JSX.Element {
  const answer = book.state === 'ready' ? book.value : null;
  const listings = answer?.listings.value ?? null;
  const bids = answer?.bids.value ?? null;
  const shown = listings !== null || bids !== null;
  const state = book.state !== 'ready' ? book.state : shown ? 'book' : answer?.listings.state ?? 'waiting';
  return (
    <Panel className="items-panel items-book">
      <PanelHeader
        title="CSFloat order book"
        mark={<VenueMark venue="csfloat" size={16} decorative />}
        subtitle={book.state === 'loading' ? <Skeleton width={90} height={12} /> : <ReadMark observedAt={answer?.listings.observedAt ?? answer?.bids.observedAt ?? null} reach={reach} what="CSFloat's cheapest 50 listings and the plain buy orders it matches to this name" />}
      />
      <div className="panel-body" data-testid="item-book" data-venue="csfloat" data-state={state} data-currency="USD">
        {book.state === 'loading' ? <BookSkeleton /> : null}
        {book.state === 'failed' ? <Notice tone="error" role="status">{book.error}</Notice> : null}
        {answer ? <PartNotice part={answer.listings.state !== 'ok' ? answer.listings : answer.bids} onSettings={onSettings} testId="item-book" /> : null}
        {shown ? (
          <div className="items-sides">
            <BidSide bids={bids} />
            <ListingSide listings={listings} />
          </div>
        ) : null}
      </div>
    </Panel>
  );
}

function BookSkeleton(): React.JSX.Element {
  return (
    <div className="items-sides" aria-hidden="true" data-testid="item-book-skeleton">
      {[0, 1].map((side) => (
        <div key={side} className="items-side">
          <Skeleton width={48} height={10} />
          {Array.from({ length: 8 }, (_, n) => <Skeleton key={n} height={12} width={`${92 - n * 8}%`} />)}
        </div>
      ))}
    </div>
  );
}

/** The plain buy orders, best first, each with its quantity drawn against the deepest shown. */
function BidSide({ bids }: { bids: readonly CsfloatMarketBid[] | null }): React.JSX.Element {
  const shown = (bids ?? []).slice(0, BOOK_ROWS);
  const most = Math.max(1, ...shown.map((bid) => bid.quantity));
  const total = (bids ?? []).reduce((sum, bid) => sum + bid.quantity, 0);
  return (
    <div className="items-side" data-tone="bid" data-testid="item-csfloat-bids">
      <div className="items-side-head">
        <Tip content="Buy orders for this name with no float range, seed or sticker asked for: the ones that would take any unit of it. CSFloat answers at most 23.">
          <span className="holdings-label">Buy orders</span>
        </Tip>
        <span className="items-side-total cell-sub num">{bids === null ? '—' : total.toLocaleString()}</span>
      </div>
      {bids === null ? <div className="cell-sub">not read</div> : shown.length === 0 ? <div className="cell-sub">none</div> : shown.map((bid, at) => (
        <div key={`${bid.priceCents}:${at}`} className="items-level" data-price={bid.priceCents} title={`${bid.quantity.toLocaleString()} wanted at ${formatAmount(bid.priceCents, CSFLOAT_CURRENCY)}${bid.constrained ? ', for some units only' : ''}`}>
          <span className="items-level-bar" aria-hidden="true"><span style={{ transform: `scaleX(${bid.quantity / most})` }} /></span>
          <span className="num">{formatTick(bid.priceCents, CSFLOAT_CURRENCY)}{bid.constrained ? <span className="items-constrained" aria-label="for some units only">*</span> : null}</span>
          <span className="cell-sub num">{bid.quantity.toLocaleString()}</span>
        </div>
      ))}
    </div>
  );
}

/** The cheapest listings, each one item at its own float. */
function ListingSide({ listings }: { listings: readonly CsfloatMarketListing[] | null }): React.JSX.Element {
  const shown = (listings ?? []).slice(0, BOOK_ROWS);
  const count = listings?.length ?? 0;
  return (
    <div className="items-side" data-tone="ask" data-testid="item-csfloat-listings">
      <div className="items-side-head">
        <Tip content="CSFloat's cheapest buy-now listings of this name, each a single item at its own float. One page of 50 is read.">
          <span className="holdings-label">Listings</span>
        </Tip>
        <span className="items-side-total cell-sub num">{listings === null ? '—' : count >= LISTING_PAGE ? `${LISTING_PAGE}+` : count.toLocaleString()}</span>
      </div>
      {listings === null ? <div className="cell-sub">not read</div> : shown.length === 0 ? <div className="cell-sub">none</div> : shown.map((listing) => (
        <div key={listing.listingId} className="items-level items-listing" data-price={listing.priceCents} title={`${formatAmount(listing.priceCents, CSFLOAT_CURRENCY)}${listing.floatValue !== null ? ` at float ${listing.floatValue}` : ''}${listing.paintSeed !== null ? `, seed ${listing.paintSeed}` : ''}`}>
          <span className="cell-sub num items-listing-float">{listing.floatValue !== null ? listing.floatValue.toFixed(5) : '—'}</span>
          <span className="num">{formatTick(listing.priceCents, CSFLOAT_CURRENCY)}</span>
        </div>
      ))}
    </div>
  );
}

/** CSFloat's mean sale per day, with the day's sales as bars behind it. */
export function CsfloatHistoryPanel({ sales, reach, onSettings }: {
  sales: Loaded<CsfloatSalesAnswer>;
  reach: CsfloatReach;
  onSettings: () => void;
}): React.JSX.Element {
  const [span, setSpan] = useState<Span>('90d');
  const part = sales.state === 'ready' ? sales.value.sales : null;
  const days = part?.value ?? null;
  const inSpan = useMemo(() => {
    if (days === null || days.length === 0) return [];
    const at = (day: string): number => Date.parse(`${day}T00:00:00Z`);
    const from = since(at(days[days.length - 1]!.day) / 1000, span) * 1000;
    return days.filter((row) => at(row.day) >= from);
  }, [days, span]);
  const chart = useMemo<ChartSeries[]>(() => [{
    id: 'mean', label: 'Mean CSFloat sale', variable: '--cs-accent',
    points: inSpan.map((row) => ({ x: Date.parse(`${row.day}T00:00:00Z`), y: row.meanCents, volume: row.count }))
  }], [inSpan]);
  const sold = inSpan.reduce((sum, row) => sum + row.count, 0);
  const enough = inSpan.length >= 2;
  const state = sales.state !== 'ready' ? sales.state : days === null ? part!.state : 'ready';
  return (
    <Panel className="items-panel items-history">
      <PanelHeader
        title="CSFloat price history"
        mark={<VenueMark venue="csfloat" size={16} decorative />}
        subtitle={sales.state === 'loading'
          ? <Skeleton width={120} height={12} />
          : days !== null ? (
            <Tip label="About CSFloat's sales" content={`CSFloat's mean sale per day, as CSFloat computes it, with the day's sales as bars${reach.state === 'ready' ? `; read with ${reach.accountName}'s CSFloat key` : ''}${part?.observedAt ? ` ${ageLabel(Date.now() - Date.parse(part.observedAt))}` : ''}.`}>
              USD · {sold.toLocaleString()} sold
            </Tip>
          ) : null}
        actions={(
          <span className="items-span" role="group" aria-label="Span">
            {SPANS.map((option) => (
              <button key={option.id} type="button" className="btn btn-ghost btn-sm" aria-pressed={span === option.id} disabled={days === null} onClick={() => setSpan(option.id)}>{option.id}</button>
            ))}
          </span>
        )}
      />
      <div className="panel-body" data-testid="item-history" data-venue="csfloat" data-state={state} data-points={days?.length}>
        {sales.state === 'loading' ? <ChartSkeleton testId="item-history-skeleton" /> : null}
        {sales.state === 'failed' ? <Notice tone="error" role="status">{sales.error}</Notice> : null}
        {part ? <PartNotice part={part} onSettings={onSettings} testId="item-history" /> : null}
        {days !== null && !enough ? <Empty icon="trending-up" title={days.length === 0 ? 'No CSFloat sales yet' : 'Not enough sales in this span'} /> : null}
        {enough ? (
          <PriceChart
            testId="item-history-chart"
            series={chart}
            formatY={(cents) => formatAmount(Math.round(cents), CSFLOAT_CURRENCY)}
            formatTick={(cents) => formatTick(Math.round(cents), CSFLOAT_CURRENCY)}
            ariaLabel={`Mean CSFloat sale price by day over ${span}`}
          />
        ) : null}
      </div>
    </Panel>
  );
}

/** The wall clock, re-read every five seconds, so an age moves while the page sits open. */
function useNow(): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 5_000);
    return () => clearInterval(timer);
  }, []);
  return now;
}

function message(failure: unknown): string {
  return (failure instanceof Error ? failure.message : String(failure))
    .replace(/^Error invoking remote method ['"][^'"]+['"]:\s*(?:Error:\s*)?/i, '').trim();
}
