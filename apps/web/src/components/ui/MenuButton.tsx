import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { menuPlacement, nextMenuIndex, typeAheadIndex, type MenuPlacement } from "../../lib/menuLogic";

export interface MenuItem {
  key: string;
  label: string;
  /** A second, quieter line: what the item does, or why it cannot be used now. */
  hint?: string;
  /** Shown greyed out and does nothing when chosen; it can still be reached with the arrow keys, so its hint is read out. */
  disabled?: boolean;
  onSelect: () => void;
}

export interface MenuGroup {
  /** A small heading over the group's items. Groups are divided by a line. */
  label?: string;
  items: MenuItem[];
}

interface Props {
  /** What the button says. */
  label: ReactNode;
  /** The button's name for a screen reader when its words are not enough on their own ("More for Akinyi Waweru"). */
  ariaLabel?: string;
  groups: MenuGroup[];
  /** "primary" is the dark button; the default is the white one every console page uses. */
  variant?: "secondary" | "primary";
  /** Which edge of the button the menu lines up with. */
  align?: "start" | "end";
  /** The menu's width in pixels. */
  width?: number;
  /** A smaller button, for a row in a table. */
  small?: boolean;
}

const BUTTON = {
  secondary: "border-[#D3DAD5] bg-white text-ink hover:bg-page",
  primary: "border-forest bg-forest font-semibold text-white hover:bg-forest-deep",
};

/**
 * A button that opens a short menu of choices: the page header's groups of actions, or the extra actions of a row in a table. The menu is
 * drawn over the page (not inside the table that holds the button, which would cut it off) and closes when something is chosen, on Escape,
 * on a click elsewhere, or when the page scrolls. Keyboard: Enter, Space or the down arrow opens it on the first item, the up arrow on the
 * last; the arrows, Home, End and a typed letter move; Escape or Tab closes it and puts focus back on the button.
 */
export function MenuButton({ label, ariaLabel, groups, variant = "secondary", align = "end", width = 288, small }: Props) {
  const [open, setOpen] = useState(false);
  const [place, setPlace] = useState<MenuPlacement | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  // which item to focus once the menu is on screen: the first or the last
  const startAt = useRef<"first" | "last">("first");
  const buttonId = useId();
  const menuId = useId();
  const visible = groups.filter((g) => g.items.length > 0);

  const items = (): HTMLElement[] => (menu.current ? Array.from(menu.current.querySelectorAll<HTMLElement>("[role=menuitem]")) : []);
  const focusAt = (i: number) => items()[i]?.focus();

  function show(at: "first" | "last") {
    startAt.current = at;
    setPlace(null);
    setOpen(true);
  }

  function close(refocus: boolean) {
    setOpen(false);
    if (refocus) button.current?.focus();
  }

  // Measure the menu before it is painted, then put it where it fits and focus its first (or last) item.
  useLayoutEffect(() => {
    if (!open || !button.current || !menu.current) return;
    const r = button.current.getBoundingClientRect();
    const size = { width: menu.current.offsetWidth, height: menu.current.scrollHeight };
    setPlace(menuPlacement(r, size, { width: window.innerWidth, height: window.innerHeight }, align));
  }, [open, align]);

  useEffect(() => {
    if (!open || !place || !menu.current) return;
    const list = menu.current.querySelectorAll<HTMLElement>("[role=menuitem]");
    list[startAt.current === "first" ? 0 : list.length - 1]?.focus();
  }, [open, place]);

  // A click elsewhere, a scroll of the page or a change of the window's size closes it.
  useEffect(() => {
    if (!open) return;
    const outside = (e: MouseEvent) => {
      const t = e.target as Node;
      if (!menu.current?.contains(t) && !button.current?.contains(t)) close(false);
    };
    const scrolled = (e: Event) => { if (!menu.current?.contains(e.target as Node)) close(false); };
    const resized = () => close(false);
    document.addEventListener("mousedown", outside, true);
    window.addEventListener("scroll", scrolled, true);
    window.addEventListener("resize", resized);
    return () => {
      document.removeEventListener("mousedown", outside, true);
      window.removeEventListener("scroll", scrolled, true);
      window.removeEventListener("resize", resized);
    };
  }, [open]);

  function onButtonKey(e: ReactKeyboardEvent<HTMLButtonElement>) {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      show(e.key === "ArrowDown" ? "first" : "last");
    }
  }

  function onMenuKey(e: ReactKeyboardEvent<HTMLDivElement>) {
    const list = items();
    const current = list.indexOf(document.activeElement as HTMLElement);
    if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
      e.preventDefault();
      focusAt(nextMenuIndex(list.length, current, e.key));
    } else if (e.key === "Escape" || e.key === "Tab") {
      e.preventDefault();
      e.stopPropagation();
      close(true);
    } else if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey && e.key !== " ") {
      const i = typeAheadIndex(list.map((el) => el.dataset.label ?? ""), current, e.key);
      if (i >= 0) { e.preventDefault(); focusAt(i); }
    }
  }

  function choose(item: MenuItem) {
    if (item.disabled) return;
    close(true);
    item.onSelect();
  }

  if (visible.length === 0) return null;

  return (
    <>
      <button
        ref={button}
        id={buttonId}
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-controls={open ? menuId : undefined}
        aria-label={ariaLabel}
        onClick={() => (open ? close(false) : show("first"))}
        onKeyDown={onButtonKey}
        className={`inline-flex items-center gap-1.5 whitespace-nowrap rounded-md border font-sans transition ${small ? "px-2.5 py-1.5 text-[12px]" : "px-3.5 py-2 text-[12.5px]"} ${BUTTON[variant]} ${open ? "ring-1 ring-[#17402A]/30" : ""}`}
      >
        {label}
        <span aria-hidden className={`text-[9px] ${variant === "primary" ? "text-white/80" : "text-ink-faint"}`}>▼</span>
      </button>
      {open && createPortal(
        <div
          ref={menu}
          id={menuId}
          role="menu"
          aria-labelledby={buttonId}
          onKeyDown={onMenuKey}
          className="animate-rise fixed z-[60] overflow-y-auto rounded-lg border border-line bg-white py-1 shadow-lg"
          style={{
            width, maxWidth: "calc(100vw - 16px)",
            top: place?.top ?? 0, left: place?.left ?? 0,
            maxHeight: place?.maxHeight ?? undefined,
            // measured first, shown once it is in place
            visibility: place ? "visible" : "hidden",
          }}
        >
          {visible.map((g, gi) => (
            <div key={g.label ?? gi} role="group" aria-label={g.label}>
              {gi > 0 && <div role="separator" className="my-1 border-t border-line-soft" />}
              {g.label && <div aria-hidden className="px-3.5 pb-0.5 pt-2 font-mono text-[10px] tracking-[0.1em] text-ink-faint">{g.label.toUpperCase()}</div>}
              {g.items.map((item) => (
                <button
                  key={item.key}
                  type="button"
                  role="menuitem"
                  tabIndex={-1}
                  data-label={item.label}
                  aria-disabled={item.disabled || undefined}
                  onClick={() => choose(item)}
                  className={`flex w-full flex-col items-start gap-0.5 px-3.5 py-2 text-left focus:outline-none ${item.disabled ? "cursor-not-allowed" : "hover:bg-page focus:bg-page"} focus-visible:bg-page`}
                >
                  <span className={`text-[13px] ${item.disabled ? "text-ink-faint" : "text-ink"}`}>{item.label}</span>
                  {item.hint && <span className="text-[11.5px] leading-snug text-ink-faint">{item.hint}</span>}
                </button>
              ))}
            </div>
          ))}
        </div>,
        document.body,
      )}
    </>
  );
}
