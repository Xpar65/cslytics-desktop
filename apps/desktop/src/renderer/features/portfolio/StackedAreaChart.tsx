import React, { useEffect, useId, useMemo, useRef, useState } from 'react';
import { formatTimeTick, isHourly, nearestIndex, niceScale, timeTicks } from '../items/chart-math.js';
import { formatInZone } from '../../lib/time.js';
import { bandSlugs, readingAt, stackLayout, type BandReading, type StackBand } from './history-math.js';

/**
 * Parts of a whole over time: bands stacked on a zero baseline, drawn in SVG at the size it is
 * shown, with no library. It is the line chart's sibling (`PriceChart`): the same frame, gridlines,
 * crosshair, keys and tooltip, so the two read as one panel when one sits under the other.
 *
 * The y axis always starts at zero, because a stack's height is what it says. Each band is a wash of
 * its colour between its lower and upper edge, with a thin line along the upper edge wherever the
 * band has any thickness: a band that is empty for a stretch draws no line over its neighbour's. A
 * band marked `textured` is striped as well, so it reads apart from a neighbour of the same hue.
 *
 * The key under the plot is the chart's readable form: a row per band with its figure and its share
 * of the stack at the point under the pointer, or at the newest point when there is none. Pointing at
 * a band or its row dims the rest. The tooltip and the live line name the stack's total and then
 * every band at the pointer, largest first.
 *
 * Figures are in hundredths of one currency; `formatY` prints them with its code, and `formatTick`,
 * when given, prints the gridlines without it for a panel that names the code once.
 */

const HEIGHT = 240;
const PAD = { left: 8, right: 72, top: 12, bottom: 26 };

function pct(share: number | null): string {
  if (share === null) return '—';
  return `${share < 0.005 && share > 0 ? '<1' : Math.round(share * 100)}%`;
}

/** The band's colour as a swatch: a filled square, or a striped one for a textured band. */
function Swatch({ variable, textured }: { variable: string; textured: boolean }): React.JSX.Element {
  return (
    <span
      className="stack-chart-dot"
      aria-hidden="true"
      data-textured={textured || undefined}
      style={{ '--stack-hue': `var(${variable})` } as React.CSSProperties}
    />
  );
}

export function StackedAreaChart({ xs, bands, formatY, formatTick = formatY, ariaLabel, height = HEIGHT, testId }: {
  /** Epoch milliseconds, ascending, one per point. */
  xs: readonly number[];
  /** Bottom of the stack first; each band's `values` has one figure per point. */
  bands: readonly StackBand[];
  formatY: (cents: number) => string;
  formatTick?: ((cents: number) => string) | undefined;
  ariaLabel: string;
  height?: number | undefined;
  testId?: string | undefined;
}): React.JSX.Element {
  const frame = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(640);
  const [hover, setHover] = useState<number | null>(null);
  const [active, setActive] = useState<string | null>(null);
  const liveId = useId();
  const patternId = `stack-texture-${liveId.replace(/[^A-Za-z0-9_-]/g, '')}`;

  // Drawn at the pixel width it is shown at, so text and strokes are never stretched. The root is
  // always mounted, drawn or not, so a chart that starts empty is still measured once it has points.
  useEffect(() => {
    const element = frame.current;
    if (!element || typeof ResizeObserver === 'undefined') return undefined;
    const observer = new ResizeObserver((entries) => {
      const next = Math.round(entries[0]?.contentRect.width ?? 0);
      if (next > 0) setWidth(next);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  const count = xs.length;
  const drawable = count >= 2 && bands.length > 0;
  const layout = useMemo(() => stackLayout(bands), [bands]);
  // One slug per band for its test ids, unique whatever the categories are called.
  const slugs = useMemo(() => bandSlugs(bands), [bands]);

  const geometry = useMemo(() => {
    if (!drawable) return null;
    const plotWidth = Math.max(1, width - PAD.left - PAD.right);
    const plotHeight = Math.max(1, height - PAD.top - PAD.bottom);
    const xMin = xs[0]!;
    const xMax = xs[count - 1]!;
    const peak = Math.max(0, ...layout.totals.slice(0, count));
    // From zero always: a stack cut off above its foot would draw its lowest band as a sliver.
    const scale = niceScale(0, peak > 0 ? peak : 1, 4);
    const sx = (value: number): number => PAD.left + (xMax === xMin ? 0.5 : (value - xMin) / (xMax - xMin)) * plotWidth;
    const sy = (value: number): number => PAD.top + (1 - (value - scale.min) / (scale.max - scale.min)) * plotHeight;
    const invertX = (pixel: number): number => xMin + ((pixel - PAD.left) / plotWidth) * (xMax - xMin);
    return { xMin, xMax, scale, plotHeight, sx, sy, invertX };
  }, [drawable, width, height, xs, count, layout]);

  // New data is a new chart: a crosshair left over from the last one would point at nothing.
  // Keyed by what the data is, not by identity, so a parent's re-render does not clear it.
  const signature = `${count}:${xs[0] ?? ''}:${xs[count - 1] ?? ''}:${bands.map((band) => band.key).join('|')}`;
  useEffect(() => { setHover(null); }, [signature]);
  const lit = active !== null && bands.some((band) => band.key === active) ? active : null;
  const dim = (key: string): true | undefined => (lit !== null && lit !== key ? true : undefined);

  if (!geometry) {
    return (
      <div ref={frame} className="stack-chart" data-testid={testId} data-bands={bands.length}>
        <div className="price-chart-empty">Nothing to draw</div>
      </div>
    );
  }
  const { xMin, xMax, scale, plotHeight, sx, sy, invertX } = geometry;
  const xTicks = timeTicks(xMin, xMax, width < 480 ? 3 : 5);
  const base = PAD.top + plotHeight;
  const at = (series: readonly number[] | undefined, index: number): number => series?.[index] ?? 0;
  // The point under the pointer, until the effect above clears one left over from longer data.
  const shown = hover !== null && hover < count ? hover : null;

  const reading = readingAt(bands, shown ?? count - 1);
  const pointerLabel = shown === null ? '' : formatInZone(xs[shown]!, isHourly(xs, shown)
    ? { day: 'numeric', month: 'short', year: 'numeric', hour: '2-digit', minute: '2-digit' }
    : { day: 'numeric', month: 'short', year: 'numeric' });
  const describe = (row: BandReading): string => `${row.label} ${formatY(row.cents)}, ${pct(row.share)}`;
  const spoken = shown === null ? '' : `${pointerLabel}: total ${formatY(reading.total)}; ${reading.ranked.map(describe).join('; ')}`;

  const track = (event: React.PointerEvent<HTMLDivElement>): void => {
    const box = event.currentTarget.getBoundingClientRect();
    const index = nearestIndex(xs, invertX(event.clientX - box.left));
    setHover(index === -1 ? null : index);
  };

  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>): void => {
    const last = count - 1;
    if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
      event.preventDefault();
      const step = event.shiftKey ? 10 : 1;
      const from = shown ?? (event.key === 'ArrowLeft' ? last + 1 : -1);
      setHover(Math.max(0, Math.min(last, from + (event.key === 'ArrowLeft' ? -step : step))));
    } else if (event.key === 'Home') { event.preventDefault(); setHover(0); }
    else if (event.key === 'End') { event.preventDefault(); setHover(last); }
    else if (event.key === 'Escape' && shown !== null) { event.preventDefault(); event.stopPropagation(); setHover(null); }
  };

  const crossX = shown === null ? 0 : sx(xs[shown]!);
  // The tooltip sits beside the crosshair, and flips to its left near the right edge.
  const flip = crossX > width * 0.6;

  return (
    <div ref={frame} className="stack-chart" data-testid={testId} data-bands={bands.length} data-hover={shown ?? undefined} data-active={lit ?? undefined}>
      <div
        className="price-chart stack-chart-plot"
        data-testid={testId ? `${testId}-plot` : undefined}
        tabIndex={0}
        role="group"
        aria-label={`${ariaLabel}. Use the left and right arrow keys to read values.`}
        aria-describedby={liveId}
        onPointerMove={track}
        onPointerDown={track}
        onPointerLeave={(event) => { setActive(null); if (event.pointerType === 'mouse') setHover(null); }}
        onKeyDown={onKeyDown}
        onBlur={() => setHover(null)}
        style={{ height }}
      >
        <svg width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true">
          <defs>
            {bands.map((band, index) => (band.textured ? (
              <pattern key={band.key} id={`${patternId}-${index}`} patternUnits="userSpaceOnUse" width={6} height={6} patternTransform="rotate(45)">
                <rect x={0} y={0} width={2} height={6} style={{ fill: `var(${band.variable})` }} />
              </pattern>
            ) : null))}
          </defs>
          {scale.ticks.map((tick) => (
            <g key={`y${tick}`} className="price-chart-grid">
              <line x1={PAD.left} x2={width - PAD.right} y1={sy(tick)} y2={sy(tick)} />
              <text x={width - PAD.right + 8} y={sy(tick)} dominantBaseline="middle">{formatTick(tick)}</text>
            </g>
          ))}
          {xTicks.map((tick, index) => (
            <text
              key={`x${index}`}
              className="price-chart-tick"
              x={sx(tick)}
              y={height - 8}
              textAnchor={index === 0 ? 'start' : index === xTicks.length - 1 ? 'end' : 'middle'}
            >
              {formatTimeTick(tick, xMax - xMin)}
            </text>
          ))}
          {bands.map((band, index) => {
            const area = areaPath(xs, layout.lower[index], layout.upper[index], sx, sy);
            return (
              <g key={band.key} data-testid={testId ? `${testId}-area-${slugs[index]}` : undefined}>
                <path
                  className="stack-chart-band"
                  d={area}
                  style={{ fill: `var(${band.variable})` }}
                  data-textured={band.textured || undefined}
                  data-dim={dim(band.key)}
                  onPointerEnter={() => setActive(band.key)}
                  onPointerLeave={() => setActive(null)}
                />
                {band.textured ? <path className="stack-chart-texture" d={area} fill={`url(#${patternId}-${index})`} data-dim={dim(band.key)} /> : null}
              </g>
            );
          })}
          {bands.map((band, index) => (
            <path
              key={band.key}
              className="stack-chart-edge"
              d={edgePath(xs, layout.upper[index], band.values, sx, sy)}
              style={{ stroke: `var(${band.variable})` }}
              data-dim={dim(band.key)}
            />
          ))}
          {shown !== null ? (
            <g className="price-chart-cursor stack-chart-cursor">
              <line x1={crossX} x2={crossX} y1={PAD.top} y2={base} />
              {bands.map((band, index) => (at(band.values, shown) > 0 ? (
                <circle key={band.key} cx={crossX} cy={sy(at(layout.upper[index], shown))} r={4} style={{ fill: `var(${band.variable})` }} />
              ) : null))}
            </g>
          ) : null}
        </svg>
        {shown !== null ? (
          <div
            className="price-chart-tooltip stack-chart-tooltip"
            data-testid={testId ? `${testId}-tooltip` : undefined}
            data-flip={flip || undefined}
            style={{ left: flip ? undefined : crossX + 12, right: flip ? width - crossX + 12 : undefined }}
          >
            <div className="price-chart-tooltip-x">{pointerLabel}</div>
            <div className="stack-chart-tooltip-total">
              <span className="price-chart-tooltip-label">Total</span>
              <span className="num">{formatY(reading.total)}</span>
            </div>
            {reading.ranked.map((row) => (
              <div key={row.key} className="stack-chart-tooltip-row">
                <Swatch variable={row.variable} textured={row.textured} />
                <span className="price-chart-tooltip-label">{row.label}</span>
                <span className="num">{formatY(row.cents)}</span>
                <span className="stack-chart-share num">{pct(row.share)}</span>
              </div>
            ))}
          </div>
        ) : null}
      </div>
      <ul className="stack-chart-legend" aria-label={`${ariaLabel}: key`}>
        {reading.rows.map((row, index) => {
          const band = bands[index]!;
          return (
            <li
              key={band.key}
              className="stack-chart-row"
              data-testid={testId ? `${testId}-band-${slugs[index]}` : undefined}
              data-dim={dim(band.key)}
              title={band.members.length > 0 ? band.members.join(', ') : undefined}
              onPointerEnter={() => setActive(band.key)}
              onPointerLeave={() => setActive(null)}
            >
              <Swatch variable={band.variable} textured={row.textured} />
              <span className="stack-chart-row-label">{band.label}</span>
              <span className="num">{formatY(row.cents)}</span>
              <span className="stack-chart-share num">{pct(row.share)}</span>
            </li>
          );
        })}
      </ul>
      <div id={liveId} className="visually-hidden" aria-live="polite">{spoken}</div>
    </div>
  );
}

/** A band's outline: along its upper edge left to right, back along its lower edge, closed. */
function areaPath(
  xs: readonly number[],
  lower: readonly number[] | undefined,
  upper: readonly number[] | undefined,
  sx: (value: number) => number,
  sy: (value: number) => number
): string {
  const top = xs.map((x, index) => `${index === 0 ? 'M' : 'L'}${sx(x).toFixed(1)} ${sy(upper?.[index] ?? 0).toFixed(1)}`);
  const foot = xs.map((x, index) => `L${sx(x).toFixed(1)} ${sy(lower?.[index] ?? 0).toFixed(1)}`).reverse();
  return `${top.join(' ')} ${foot.join(' ')} Z`;
}

/**
 * The line along a band's upper edge, over the stretches where the band has thickness: a segment is
 * drawn when the band holds anything at either of its ends, so the line rises where a band appears
 * and falls where it ends, and is never laid over the edge of the band beneath while it is empty.
 */
function edgePath(
  xs: readonly number[],
  upper: readonly number[] | undefined,
  values: readonly number[],
  sx: (value: number) => number,
  sy: (value: number) => number
): string {
  const point = (index: number): string => `${sx(xs[index]!).toFixed(1)} ${sy(upper?.[index] ?? 0).toFixed(1)}`;
  const parts: string[] = [];
  let open = false;
  for (let index = 0; index < xs.length - 1; index += 1) {
    const drawn = (values[index] ?? 0) > 0 || (values[index + 1] ?? 0) > 0;
    if (drawn && !open) parts.push(`M${point(index)}`);
    if (drawn) parts.push(`L${point(index + 1)}`);
    open = drawn;
  }
  return parts.join(' ');
}
