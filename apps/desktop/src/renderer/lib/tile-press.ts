/**
 * How a press on a tile changes a selection of keys, the way a file manager answers it.
 *
 * Inventory and Listings both select tiles by this rule, so a press means the same thing on both
 * pages. Each page holds its own selection, of its own rows, and hands this only the keys.
 */

/** How a tile was pressed. `toggle` is Ctrl, Cmd or the tile's own check; `range` is Shift. */
export type TilePress = { toggle: boolean; range: boolean };

/**
 * The keys selected after one press, in the order they joined.
 *
 * A plain press selects that tile and nothing else. A toggle adds or removes it and keeps the
 * rest. A range selects from the anchor (the last tile pressed without Shift) to this one, in
 * place of the selection or, with a toggle, added to it; the anchor stays where it was, so a second
 * Shift press redraws the range from the same tile.
 *
 * `order` is the order on screen. An anchor that is no longer in it (a new filter, a new sort)
 * leaves no range to mean, and the press is answered as though Shift were up.
 */
export function pressKeys(
  selected: readonly string[],
  order: readonly string[],
  key: string,
  anchor: string | null,
  press: TilePress
): { keys: string[]; anchor: string } {
  const from = press.range && anchor !== null ? order.indexOf(anchor) : -1;
  const to = order.indexOf(key);
  if (from >= 0 && to >= 0) {
    const [low, high] = from <= to ? [from, to] : [to, from];
    const next = new Set(press.toggle ? selected : []);
    for (const member of order.slice(low, high + 1)) next.add(member);
    return { keys: [...next], anchor: anchor! };
  }
  if (press.toggle) {
    return { keys: selected.includes(key) ? selected.filter((entry) => entry !== key) : [...selected, key], anchor: key };
  }
  return { keys: [key], anchor: key };
}
