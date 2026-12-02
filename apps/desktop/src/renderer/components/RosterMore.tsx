import React, { useEffect, useRef } from 'react';
import { Button } from './ui.js';

/**
 * How many roster cards an inspector draws at once.
 *
 * Every selected item is listed, but not all at once: a card is about twenty-five elements with its
 * picture and marks, so a Select all of 900 put 22,000 elements into the window in one go and held
 * the press for a third of a second, measured 2026-11-04. A page is drawn, and the next as the
 * reader scrolls near its foot.
 */
export const ROSTER_PAGE = 50;

/** The scrolling box a node sits in, or null for the window. */
function scrollParent(node: HTMLElement): HTMLElement | null {
  for (let at = node.parentElement; at; at = at.parentElement) {
    const { overflowY } = getComputedStyle(at);
    if ((overflowY === 'auto' || overflowY === 'scroll') && at.scrollHeight > at.clientHeight) return at;
  }
  return null;
}

/**
 * The foot of a roster longer than what is drawn. Scrolling near it draws the next page; the button
 * is the same thing for a keyboard. Key it by how many are drawn, so each page observes afresh and a
 * foot still in sight after a page lands asks for the next one.
 */
export function RosterMore({ shown, total, onMore }: { shown: number; total: number; onMore: () => void }): React.JSX.Element {
  const foot = useRef<HTMLLIElement>(null);
  const more = useRef(onMore);
  more.current = onMore;
  useEffect(() => {
    const node = foot.current;
    if (!node || typeof IntersectionObserver === 'undefined') return undefined;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) more.current();
    }, { root: scrollParent(node), rootMargin: '0px 0px 400px 0px' });
    observer.observe(node);
    return () => observer.disconnect();
  }, []);
  return (
    <li className="roster-more" ref={foot}>
      <span className="quiet">{shown.toLocaleString()} of {total.toLocaleString()}</span>
      <Button size="sm" variant="ghost" onClick={onMore}>Show more</Button>
    </li>
  );
}
