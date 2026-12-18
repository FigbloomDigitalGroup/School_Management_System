/**
 * Invoice lines under their category heading (parent and student Fees, API build). The API sends each line with the heading it was billed
 * under (`category_name`, `category_order`: a snapshot, so a later rename does not rewrite an old invoice) and in heading order. Here they
 * are gathered into one group per heading, in heading order, lines with no heading ("Other") last, each group with its subtotal.
 *
 * Money is whole minor units added as integers; nothing is rounded and nothing is worked out beyond the sum of the lines shown.
 */

/** The least a line needs to be grouped: the screens' own line shapes satisfy it. */
export interface GroupableLine {
  amount_cents: number;
  /** The heading the line was billed under; null, blank or absent: no heading. */
  category_name?: string | null | undefined;
  /** The heading's sort order when billed; absent is read as 0. */
  category_order?: number | undefined;
}

export const OTHER_HEADING = "Other";

export interface FeeLineGroup<L extends GroupableLine = GroupableLine> {
  /** Stable across renders: the heading's order and name, or "other". */
  key: string;
  title: string;
  /** True for the group of lines that had no heading. */
  isOther: boolean;
  lines: L[];
  subtotalCents: number;
}

export interface FeeLinesView<L extends GroupableLine = GroupableLine> {
  /**
   * False when no line carries a heading (a school that has not used headings, a legacy invoice, an older server): the screen then shows
   * the plain list it always showed, not one lonely "Other" group.
   */
  grouped: boolean;
  groups: FeeLineGroup<L>[];
}

const headingOf = (line: GroupableLine): string | null => {
  const name = line.category_name?.trim();
  return name ? name : null;
};

/** Whether any of the lines sits under a heading. */
export function hasHeadings(lines: readonly GroupableLine[]): boolean {
  return lines.some((l) => headingOf(l) !== null);
}

/**
 * One group per heading (a heading is its order and its name together), ordered by the heading's order then its name; "Other" last. Lines
 * keep the order they came in within their group. Empty input gives no groups.
 */
export function groupFeeLines<L extends GroupableLine>(lines: readonly L[]): FeeLineGroup<L>[] {
  const named = new Map<string, FeeLineGroup<L> & { order: number }>();
  const other: L[] = [];
  for (const line of lines) {
    const title = headingOf(line);
    if (title === null) { other.push(line); continue; }
    const order = line.category_order ?? 0;
    const key = `${order}:${title}`;
    const group = named.get(key) ?? { key, title, isOther: false, lines: [], subtotalCents: 0, order };
    group.lines.push(line);
    group.subtotalCents += line.amount_cents;
    named.set(key, group);
  }
  const groups: FeeLineGroup<L>[] = [...named.values()]
    .sort((a, b) => a.order - b.order || a.title.localeCompare(b.title))
    .map((g) => ({ key: g.key, title: g.title, isOther: false, lines: g.lines, subtotalCents: g.subtotalCents }));
  if (other.length > 0) {
    groups.push({ key: "other", title: OTHER_HEADING, isOther: true, lines: other, subtotalCents: other.reduce((sum, l) => sum + l.amount_cents, 0) });
  }
  return groups;
}

/** What a Fees screen draws: the groups, or (no line has a heading) the plain list. */
export function feeLinesView<L extends GroupableLine>(lines: readonly L[]): FeeLinesView<L> {
  if (!hasHeadings(lines)) return { grouped: false, groups: [] };
  return { grouped: true, groups: groupFeeLines(lines) };
}
