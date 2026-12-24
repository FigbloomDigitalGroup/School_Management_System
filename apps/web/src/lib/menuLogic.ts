/**
 * The arithmetic behind the console's drop-down menus (components/ui/MenuButton.tsx), kept free of React and the DOM so it can be tested
 * on its own: which item the arrow keys, Home, End or a typed letter move to, and where the menu opens so it stays on screen.
 */

/** A key that moves within an open menu, and the item focused before it (-1 when none is). */
export type MenuMoveKey = "ArrowDown" | "ArrowUp" | "Home" | "End";

/** The item a key moves to among `count` items, wrapping round at either end; -1 when there are no items. */
export function nextMenuIndex(count: number, current: number, key: MenuMoveKey): number {
  if (count <= 0) return -1;
  switch (key) {
    case "Home": return 0;
    case "End": return count - 1;
    case "ArrowDown": return current < 0 ? 0 : (current + 1) % count;
    case "ArrowUp": return current < 0 ? count - 1 : (current - 1 + count) % count;
  }
}

/**
 * The next item, after `current`, whose label starts with the letter typed (case ignored), going round to the top; `current` again when no
 * other item does, -1 when none at all does. Lets someone who knows the menu type "P" for Print.
 */
export function typeAheadIndex(labels: readonly string[], current: number, typed: string): number {
  const ch = typed.trim().toLowerCase();
  if (ch.length !== 1 || labels.length === 0) return -1;
  for (let step = 1; step <= labels.length; step++) {
    const i = (Math.max(current, -1) + step + labels.length) % labels.length;
    if (labels[i]!.trim().toLowerCase().startsWith(ch)) return i;
  }
  return -1;
}

export interface Rect { top: number; bottom: number; left: number; right: number }
export interface Size { width: number; height: number }
export interface MenuPlacement { top: number; left: number; maxHeight: number | null }

/** Space kept between the menu and the window's edge, and between the menu and its button. */
const EDGE = 8;
const GAP = 4;

/**
 * Where a menu of `menu` size opens for a button at `button` in a window of `view` size: under the button, lined up with its right edge
 * (`end`) or its left edge (`start`), moved in so it never runs off either side; above the button when there is no room below and there is
 * room above; when there is room on neither side it is pinned to the window and given a height it scrolls within.
 */
export function menuPlacement(button: Rect, menu: Size, view: Size, align: "start" | "end"): MenuPlacement {
  const wanted = align === "end" ? button.right - menu.width : button.left;
  const left = Math.max(EDGE, Math.min(wanted, view.width - menu.width - EDGE));
  const below = button.bottom + GAP;
  const above = button.top - GAP - menu.height;
  if (below + menu.height <= view.height - EDGE) return { top: below, left, maxHeight: null };
  if (above >= EDGE) return { top: above, left, maxHeight: null };
  // neither fits: the side with more room, scrolled
  const roomBelow = view.height - EDGE - below;
  const roomAbove = button.top - GAP - EDGE;
  return roomBelow >= roomAbove
    ? { top: below, left, maxHeight: Math.max(roomBelow, 120) }
    : { top: EDGE, left, maxHeight: Math.max(roomAbove, 120) };
}
