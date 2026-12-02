import type { InventoryPageRow, SelectionSnapshot } from '@cslytics/engine';
import { pressKeys, type TilePress } from '../../lib/tile-press.js';

/**
 * What is selected, in one shape both views agree on.
 *
 * Selection stays at the handle level whichever view made it: a tile and a list row select the
 * same thing, so switching between Grouped and Tiles keeps the selection rather than quietly
 * dropping it. That is only true because this type lives outside both views.
 *
 * `manifest` is a **frozen** selection captured by the engine — "everything matching these
 * filters", resolved once, at a revision. It is not a superset of `rows` and not a cache of it:
 * when it is present it *is* the selection, and a later inventory change cannot silently add to
 * it. `selectionQuantity` reads it first for that reason.
 */
export type InventorySelection = { rows: Record<string, { row: InventoryPageRow; quantity: number }>; manifest?: SelectionSnapshot };

export const emptyInventorySelection = (): InventorySelection => ({ rows: {} });

export function selectionQuantity(selection: InventorySelection): number {
  return selection.manifest?.counts.quantity ?? Object.values(selection.rows).reduce((n, row) => n + row.quantity, 0);
}

/** The key a row is held under. Account-scoped, because two accounts can hold the same handle id. */
export function selectionKey(row: Pick<InventoryPageRow, 'accountId' | 'rowKey'>): string {
  return `${row.accountId}:${row.rowKey}`;
}

/** The rows themselves, or `[]` for a frozen selection — whose members only the engine holds. */
export function selectedRows(selection: InventorySelection): InventoryPageRow[] {
  return Object.values(selection.rows).map((entry) => entry.row);
}

/**
 * Add, replace or remove one row.
 *
 * Quantity 0 removes. A quantity outside `[0, row.quantity]` is refused rather than clamped: it
 * means the caller computed something wrong, and clamping would hide that behind a plausible
 * number.
 */
export function withRow(selection: InventorySelection, row: InventoryPageRow, quantity: number): InventorySelection {
  if (!Number.isInteger(quantity) || quantity < 0 || quantity > row.quantity) return selection;
  const rows = { ...selection.rows };
  const key = selectionKey(row);
  if (quantity) rows[key] = { row, quantity };
  else delete rows[key];
  return { rows };
}

/**
 * Tick these handles so they highlight. There is no frozen manifest: a later inventory change can
 * still add to what the filter would match.
 */
export function withPage(rows: readonly InventoryPageRow[]): InventorySelection {
  const next: InventorySelection['rows'] = {};
  for (const row of rows) next[selectionKey(row)] = { row, quantity: row.quantity };
  return { rows: next };
}

export function isSelected(selection: InventorySelection, row: Pick<InventoryPageRow, 'accountId' | 'rowKey'>): boolean {
  return (selection.rows[selectionKey(row)]?.quantity ?? 0) > 0;
}

export type { TilePress };

/**
 * What one press on a tile does to the selection: `pressKeys`, the rule Listings selects by too.
 *
 * `rows` is the order on screen. A handle the press keeps keeps its own entry; one it adds is
 * selected whole. A press always replaces a frozen selection, because the set it would add to is
 * one only the engine holds.
 */
export function pressTile(
  selection: InventorySelection,
  rows: readonly InventoryPageRow[],
  row: InventoryPageRow,
  anchor: string | null,
  press: TilePress
): { selection: InventorySelection; anchor: string } {
  const pressed = pressKeys(Object.keys(selection.rows), rows.map(selectionKey), selectionKey(row), anchor, press);
  const onScreen = new Map(rows.map((entry) => [selectionKey(entry), entry]));
  let next = emptyInventorySelection();
  for (const key of pressed.keys) {
    const kept = selection.rows[key];
    // A key the press added is the pressed row's, or one in the range, which is on screen.
    next = kept ? { rows: { ...next.rows, [key]: kept } } : withRow(next, onScreen.get(key) ?? row, 1);
  }
  return { selection: next, anchor: pressed.anchor };
}
