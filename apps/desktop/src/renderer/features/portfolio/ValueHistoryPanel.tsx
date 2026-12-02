import React, { useId, useMemo, useState } from 'react';
import { HISTORY_RANGES } from '@cslytics/market-data';
import type { HistoryRange } from '../../../shared/market.js';
import { Icon } from '../../components/Icon.js';
import { Tip } from '../../components/Tip.js';
import { Button, Panel, PanelHeader, Spinner } from '../../components/ui.js';
import { currencyCodeOf, formatAmount, formatTick } from '../../lib/money.js';
import { PriceChart, type ChartSeries } from '../items/PriceChart.js';
import { bandsOf, breakdownPoints, type Basis } from './history-math.js';
import { StackedAreaChart } from './StackedAreaChart.js';
import { useHistory } from './use-history.js';

/**
 * What the holdings in view were worth over time (valuation history plan D12, §7): three lines named
 * as the cards are, over a range chosen beside the title. At open each line is every wallet plus the
 * items on that card's basis; *Wallets* takes the wallets out, which leaves the items as the cards
 * value them. Behind one control, the same span as stacked bands by category, on a basis chosen
 * there, with the wallets as a band of their own while the lines include them.
 *
 * Every figure is main's record, already added and converted; the panel picks the series and
 * formats them and computes none (the stack's shares are the chart's own). A figure the record does
 * not hold is `null`, and a point with one is left out of that line and of the breakdown, so each
 * runs straight across it: the wallets before they were recorded, the float value while a skin's
 * curve was missing. It waits for the record and is absent until it arrives. It is absent too when
 * the answer is not one (an engine host that answers an older shape) or the read failed: the panels
 * around it already say when prices cannot be had. With fewer than two points on the first line in
 * view there is no line to draw, and the panel says only that, which is true whether recording has
 * just begun, the range is short and older points lie outside it, or the wallets were not yet
 * recorded; the bar stays, so the view can be changed. What the lines mean and how often a point is
 * taken is in the header's tip; a point that is a floor, for want of an exchange rate, is a chip,
 * because a reader must not have to go looking for that.
 */

const RANGE_LABEL: Record<HistoryRange, string> = { '7d': '7D', '30d': '30D', '90d': '90D', '1y': '1Y', all: 'All' };
const RANGE_SPOKEN: Record<HistoryRange, string> = {
  '7d': 'the last 7 days', '30d': 'the last 30 days', '90d': 'the last 90 days', '1y': 'the last year', all: 'everything recorded'
};

/**
 * The three lines, named as the cards are. Each colour is a theme token named in full, so the theme
 * guard sees it read: blue, sand and brick, the three of the eight series hues that stay furthest
 * apart in every theme, for colour-blind readers as well.
 */
const LINES: ReadonlyArray<{ id: Basis; label: string; variable: string }> = [
  { id: 'mid', label: 'Market value', variable: '--cs-series-1' },
  { id: 'float', label: 'Float value', variable: '--cs-series-5' },
  { id: 'liquidation', label: 'If sold now', variable: '--cs-series-6' }
];

const INFO = {
  label: 'How the value over time is recorded',
  content: (
    <>
      Each line is every wallet plus the items, on that line&apos;s basis: the midpoint of the lowest ask and the highest bid,
      each skin at its own float, or a sale into the bids.
      Turning off Wallets takes the wallets out, which leaves the items as the cards below value them, and shows the days from before wallets were recorded.
      A point is recorded each hour the app is running, from the same prices as the figures on this page; after a week, one point a day is kept.
      Where a figure was not recorded there is no point, and the line runs straight across: the hours the app was closed,
      the wallets before they were recorded, and the float value while a skin&apos;s curve was missing.
      Figures in another currency are converted at that day&apos;s rate.
    </>
  )
};

export function ValueHistoryPanel({ accountIds, valuationStamp }: {
  accountIds: readonly string[];
  /** Changes whenever the page's valuation answer does: that read writes the current hour's point. */
  valuationStamp: unknown;
}): React.JSX.Element | null {
  const [range, setRange] = useState<HistoryRange>('7d');
  const [open, setOpen] = useState(false);
  const [basis, setBasis] = useState<Basis>('mid');
  // On at open: the lines are what the holdings were worth with the money beside them.
  const [wallets, setWallets] = useState(true);
  const { history } = useHistory(accountIds, range, valuationStamp);
  const breakdownId = useId();

  const xs = useMemo(() => history?.points.map((point) => Date.parse(point.at)) ?? [], [history]);
  const lines = useMemo<ChartSeries[]>(() => {
    if (!history) return [];
    return LINES.filter((line) => line.id !== 'float' || history.floatRecorded).map((line) => ({
      id: line.id,
      label: line.label,
      variable: line.variable,
      // A point whose figure is unknown in this view is left out of this line only.
      points: history.points.flatMap((point, index) => {
        const cents = (wallets ? point.total : point.items)[line.id];
        return typeof cents === 'number' && Number.isFinite(cents) ? [{ x: xs[index]!, y: cents }] : [];
      })
    }));
  }, [history, xs, wallets]);
  // The float basis is offered only while the record has a float figure; without one it reads as the market value.
  const shownBasis: Basis = basis === 'float' && !history?.floatRecorded ? 'mid' : basis;
  const breakdown = useMemo(() => {
    if (!history || !open) return { xs: [], bands: [] };
    const views = history.points.map((point, index) => ({ x: xs[index]!, items: point.items, wallets: point.wallets, categories: point.categories }));
    const points = breakdownPoints(views, shownBasis, wallets);
    return { xs: points.map((point) => point.x), bands: bandsOf(points, shownBasis) };
  }, [history, xs, open, shownBasis, wallets]);

  if (history === null) return null;

  const { base, points } = history;
  const code = currencyCodeOf(base);
  const formatY = (cents: number): string => `≈ ${formatAmount(Math.round(cents), base)}`;
  const formatAxis = (cents: number): string => formatTick(Math.round(cents), base);
  // The answer has a span to change the view of; the first line in this view has one to draw.
  const recorded = points.length >= 2;
  const enough = (lines[0]?.points.length ?? 0) >= 2;
  const missing = enough ? points[points.length - 1]!.missingCurrencies : [];
  // The answer drawn is for another range until the one pressed lands.
  const switching = history.range !== range;
  const offered = LINES.filter((line) => line.id !== 'float' || history.floatRecorded);
  const basisLabel = LINES.find((line) => line.id === shownBasis)!.label;

  return (
    <Panel className="enter enter-1">
      <div
        className="value-history"
        data-testid="portfolio-history"
        data-range={history.range}
        data-grain={history.grain}
        data-points={points.length}
        data-float={history.floatRecorded ? 'true' : 'false'}
        data-wallets={wallets ? 'true' : 'false'}
      >
        <PanelHeader
          title="Value over time"
          icon="history"
          subtitle={code ? `${code} · ${history.grain === 'hour' ? 'hourly' : 'daily'}` : undefined}
          info={INFO}
          actions={(
            <>
              {switching ? <Spinner size={14} label="Reading" /> : null}
              <span className="items-span" role="group" aria-label="Range">
                {HISTORY_RANGES.map((option) => (
                  <button
                    key={option}
                    type="button"
                    className="btn btn-ghost btn-sm"
                    aria-pressed={range === option}
                    data-testid={`portfolio-history-range-${option}`}
                    onClick={() => setRange(option)}
                  >
                    {RANGE_LABEL[option]}
                  </button>
                ))}
              </span>
            </>
          )}
        />
        <div className="panel-body">
          {!enough ? (
            <div className="value-history-empty" data-testid="portfolio-history-empty">
              Too few points in this range to draw a line.
            </div>
          ) : (
            <>
              {missing.length > 0 ? (
                <div className="value-history-chips">
                  <span className="holdings-chip" data-tone="warn" data-testid="portfolio-history-floor">
                    <Tip content={`There is no exchange rate for ${missing.join(', ')} on the newest point's day. That money is left out of the lines there, so each figure is a floor, not a total.`}>
                      <Icon name="alert-circle" size={12} /> Floor · no rate for {missing.join(', ')}
                    </Tip>
                  </span>
                </div>
              ) : null}
              <PriceChart
                testId="portfolio-history-chart"
                series={lines}
                formatY={formatY}
                formatTick={formatAxis}
                exact
                ariaLabel={`Value of the ${wallets ? 'wallets and items' : 'items'} over ${RANGE_SPOKEN[history.range]}: ${lines.map((line) => line.label).join(', ')}`}
              />
            </>
          )}
          {/* Kept while the line is too short in this view, so the view can be changed back. */}
          {recorded ? (
            <>
              <div className="value-history-bar">
                <span className="value-history-view">
                  <Button
                    variant="ghost"
                    size="sm"
                    iconRight={open ? 'chevron-up' : 'chevron-down'}
                    aria-expanded={open}
                    aria-controls={breakdownId}
                    data-testid="portfolio-history-expand"
                    onClick={() => setOpen(!open)}
                  >
                    By category
                  </Button>
                  <span className="items-span">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      aria-pressed={wallets}
                      data-testid="portfolio-history-wallets"
                      onClick={() => setWallets(!wallets)}
                    >
                      Wallets
                    </button>
                  </span>
                </span>
                {open ? (
                  <span className="items-span" role="group" aria-label="Basis">
                    {offered.map((line) => (
                      <button
                        key={line.id}
                        type="button"
                        className="btn btn-ghost btn-sm"
                        aria-pressed={shownBasis === line.id}
                        data-testid={`portfolio-history-basis-${line.id}`}
                        onClick={() => setBasis(line.id)}
                      >
                        {line.label}
                      </button>
                    ))}
                  </span>
                ) : null}
              </div>
              <div id={breakdownId} className="value-history-breakdown" hidden={!open}>
                {open ? (
                  <StackedAreaChart
                    testId="portfolio-history-breakdown"
                    xs={breakdown.xs}
                    bands={breakdown.bands}
                    formatY={formatY}
                    formatTick={formatAxis}
                    ariaLabel={`${basisLabel} by category${wallets ? ', with the wallets,' : ''} over ${RANGE_SPOKEN[history.range]}`}
                  />
                ) : null}
              </div>
            </>
          ) : null}
        </div>
      </div>
    </Panel>
  );
}
