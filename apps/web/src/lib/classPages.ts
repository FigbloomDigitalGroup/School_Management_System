/**
 * Lists of learners a class at a time: the classes a list holds, in the order a school reads them, each with how many rows it has, so a
 * screen can show one class per page (ClassPages) instead of every learner of the school in one long list. Pure, so it is tested
 * (classPages.test.ts).
 */

/** The class name the lists carry for a learner with no class ("—" from the fee reads; blank elsewhere). */
export const NO_CLASS_KEY = "—";
export const NO_CLASS_LABEL = "No class";

export interface ClassPage {
  /** What the list's rows are matched on (a class id, or a class name as the rows hold it). */
  key: string;
  /** What the page is called on screen. */
  label: string;
  /** How many rows of the list are in this class. */
  count: number;
}

/** A class name as a list holds it, made a page key: blank and "—" both mean no class. */
export function classKeyOf(name: string | null | undefined): string {
  const t = (name ?? "").trim();
  return t === "" || t === NO_CLASS_KEY ? NO_CLASS_KEY : t;
}

/** "Grade 2" before "Grade 10", "No class" last. */
function byLabel(a: ClassPage, b: ClassPage): number {
  if (a.label === b.label) return 0;
  if (a.label === NO_CLASS_LABEL) return 1;
  if (b.label === NO_CLASS_LABEL) return -1;
  return a.label.localeCompare(b.label, "en", { numeric: true, sensitivity: "base" });
}

/**
 * The class pages of a list. Without `classes`, a page per class the rows are in, by name ("Grade 2" before "Grade 10"), "No class" last.
 * With `classes` (the school's classes, in the school's order), a page for each of them even when it has no row yet, in that order; a class
 * a row names that is not among them comes after, by name, and "No class" last. `keyOf` gives a row's class key (a class name: use
 * classKeyOf; a class id: "" or NO_CLASS_KEY when none); a key that is NO_CLASS_KEY or "" is the "No class" page.
 */
export function classPagesOf<T>(
  rows: readonly T[],
  keyOf: (row: T) => string,
  classes?: readonly { key: string; label: string }[],
): ClassPage[] {
  const counts = new Map<string, number>();
  for (const r of rows) {
    const k = keyOf(r);
    const key = k === "" ? NO_CLASS_KEY : k;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const known = new Map((classes ?? []).map((c) => [c.key, c.label]));
  const first: ClassPage[] = (classes ?? []).map((c) => ({ key: c.key, label: c.label, count: counts.get(c.key) ?? 0 }));
  const rest: ClassPage[] = [...counts.entries()]
    .filter(([key]) => !known.has(key))
    .map(([key, count]) => ({ key, label: key === NO_CLASS_KEY ? NO_CLASS_LABEL : key, count }))
    .sort(byLabel);
  return classes ? [...first, ...rest] : rest;
}

/** The class page asked for, if the list has it; otherwise null ("All classes"), so a class kept from another term or search never shows an empty page. */
export function pickedClass(pages: readonly ClassPage[], wanted: string | null): string | null {
  return wanted !== null && pages.some((p) => p.key === wanted) ? wanted : null;
}

/** The pages before and after `key`, for the "previous class" and "next class" buttons under a list. */
export function classNeighbours(pages: readonly ClassPage[], key: string | null): { at: number; previous: ClassPage | null; next: ClassPage | null } {
  const at = key === null ? -1 : pages.findIndex((p) => p.key === key);
  if (at < 0) return { at: -1, previous: null, next: null };
  return { at, previous: pages[at - 1] ?? null, next: pages[at + 1] ?? null };
}

/** The label of a page key ("No class" for none), or the key itself when the list has no such page. */
export function classLabelOf(pages: readonly ClassPage[], key: string): string {
  return pages.find((p) => p.key === key)?.label ?? (key === NO_CLASS_KEY || key === "" ? NO_CLASS_LABEL : key);
}
