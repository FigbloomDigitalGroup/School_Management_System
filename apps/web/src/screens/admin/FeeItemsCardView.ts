import { groupFeeItems, targetYearLabel, totalCents, yearGroupKey, yearLabel, yearSortKey, type ApiFee, type ClassLevel, type FeeBand, type FeeItem, type YearGroup } from "@figbloom/shared";
import { yearNumberLabel } from "./FeeStructureView";

/**
 * The Fees page's "fee items" card, on the API build: which of the term's fee items count towards what a learner pays EVERY TERM.
 *
 * The card used to add up every item of the term. With the fee structure that is no longer a learner's bill: a once-a-year fee is billed in one
 * term only, a new-comers-only fee once to a learner marked as a new admission, an optional fee only to the learners who chose it, an activity fee
 * only to the members of its activity and a transport fee at the price of the rider's fare band (its item carries 0). So the card sums the regular
 * fees only (a fixed amount, every term, to everyone it is aimed at: the same rule as the Fee structure sheet's "every learner" row) and names
 * what it leaves out, so the figure cannot be mistaken for an invoice. The Bill learners preview is the place for what a term will really bill.
 */

/** Why a fee is not in the regular totals. When more than one applies, the first of these is named. */
export type LeftOutReason = "transport" | "activity" | "optional" | "new_comers" | "yearly";

export const LEFT_OUT_ORDER: readonly LeftOutReason[] = ["new_comers", "yearly", "optional", "activity", "transport"];

const LEFT_OUT_LABEL: Record<LeftOutReason, string> = {
  new_comers: "new comers only",
  yearly: "once a year",
  optional: "optional",
  activity: "billed to the members of its activity",
  transport: "priced by route band",
};

/** Null for a regular fee: a fixed amount, billed every term, not optional, not for new comers only. */
export function leftOutReason(fee: Pick<ApiFee, "source" | "frequency" | "optional" | "new_learners_only">): LeftOutReason | null {
  if (fee.source === "transport") return "transport";
  if (fee.source === "activity") return "activity";
  if (fee.optional) return "optional";
  if (fee.new_learners_only) return "new_comers";
  if (fee.frequency === "year") return "yearly";
  return null;
}

export interface LeftOutGroup {
  reason: LeftOutReason;
  label: string;
  /** Item names, once each, in alphabetical order. */
  names: string[];
}

export interface TermItemSplit {
  /** The items a learner pays every term, to be added up. */
  regular: FeeItem[];
  /** What the totals leave out, in a fixed order; empty when every item is regular. */
  leftOut: LeftOutGroup[];
}

/**
 * Splits the term's items by the fee each belongs to (the fee's item ids are the term's item ids). An item whose fee is not in `fees` cannot be
 * told apart, so it stays regular: every item has a fee, so that is only a fee list read between two changes.
 */
export function splitTermItems(items: readonly FeeItem[], fees: readonly ApiFee[]): TermItemSplit {
  const feeOfItem = new Map<string, ApiFee>();
  for (const fee of fees) for (const it of fee.items) feeOfItem.set(it.id, fee);

  const regular: FeeItem[] = [];
  const names = new Map<LeftOutReason, Set<string>>();
  for (const item of items) {
    const fee = feeOfItem.get(item.id);
    const reason = fee ? leftOutReason(fee) : null;
    if (reason === null) { regular.push(item); continue; }
    const set = names.get(reason) ?? new Set<string>();
    set.add(item.name);
    names.set(reason, set);
  }
  const leftOut = LEFT_OUT_ORDER.filter((r) => names.has(r)).map((reason) => ({
    reason, label: LEFT_OUT_LABEL[reason], names: [...names.get(reason)!].sort((a, b) => a.localeCompare(b)),
  }));
  return { regular, leftOut };
}

/** "Not in these totals: Admission, Interview (new comers only); Diary, Maintenance (once a year)." Empty when nothing is left out. */
export function leftOutNote(groups: readonly LeftOutGroup[]): string {
  if (groups.length === 0) return "";
  return `Not in these totals: ${groups.map((g) => `${g.names.join(", ")} (${g.label})`).join("; ")}.`;
}

// ---------------------------------------------------------------- year groups in the school's own words

/**
 * The API names the year a fee is aimed at by its NUMBER alone (`form_level`, 1 to 12): the item has no level, so the web maps it with `level: null`,
 * and the label code writes a null level as "Form 3". A school with PP2 and Grade 3 to 10 and no Form class at all was shown "Form 2 / 3 / 5 / 8 / 9 / 10".
 * The card therefore names a number from the school's year groups (`yearNumberLabel`, as the Fee structure sheet does): "Grade 3", "PP2", or
 * "PP1 / Grade 1" where one number is two levels.
 *
 * And it groups by what the years pay: neighbouring years whose fees are the same (same names, same amounts) share one group named for the span
 * ("Grade 8–9"); a year whose fees differ is its own group ("Grade 7"). A group's total is what ONE year in it pays, never a sum across years.
 * Years that do not sit next to each other (3 and 5) are not joined, so a group never names a year between them that the fees do not cover.
 *
 * For DISPLAY only: the card's totals keep reading the items as the API sent them, so who a fee applies to (any class at that number, as the server
 * bills it) is not touched.
 */
const feeKey = (i: FeeItem): string => `${i.name.trim().toLowerCase()}\u0000${i.amount_cents}`;

/** Whether two years are charged the same fees: the same names and amounts, the same number of each. */
const sameFees = (a: readonly FeeItem[], b: readonly FeeItem[]): boolean => a.length === b.length && a.map(feeKey).sort().join("\u0001") === b.map(feeKey).sort().join("\u0001");

const NUMBERED = /^(Grade|Form|Year) \d+$/;
const PRE_PRIMARY = /^PP\d+$/;

/** The name of a run of years that pay the same: "Grade 8–9", "PP1–PP2", "PP2 to Grade 3". One year is just its own name. */
function spanLabel(from: number, to: number, groups: readonly YearGroup[]): string {
  const a = yearNumberLabel(from, groups);
  if (from === to) return a;
  return joinSpan(a, yearNumberLabel(to, groups), from, to);
}

/** The first and last names of a run, as one name: "Grade 8–9", "PP1–PP2", otherwise "PP2 to Grade 3". */
function joinSpan(a: string, b: string, from: number, to: number): string {
  const word = NUMBERED.exec(a) && NUMBERED.exec(b) ? a.split(" ")[0]! : null;
  if (word && word === b.split(" ")[0]) return `${word} ${from}–${to}`;
  if (PRE_PRIMARY.test(a) && PRE_PRIMARY.test(b)) return `${a}–${b}`;
  return `${a} to ${b}`;
}

/**
 * A group on the card. `byBoarding` is set on the school-wide group when some of its items are for boarders only or day scholars only: those go to
 * different learners, so no one pays them all and the group has no single total. It then says what a day scholar and what a boarder each pay from
 * the group, the way the year-group table below the card does, and `totalCents` is only what every learner pays.
 */
export interface CardBand extends FeeBand {
  byBoarding?: { day: number; boarder: number };
}

/**
 * The school-wide group: the items that are not aimed at a year. Boarders-only and day-scholars-only items are never added to each other (a learner is
 * one or the other), so a group holding either reports a day figure and a boarder figure instead of one sum; the same rule as `itemsForStudent`.
 */
function schoolWideBands(items: readonly FeeItem[]): CardBand[] {
  const [band] = groupFeeItems([...items]);
  if (!band) return [];
  const boardersOnly = items.filter((i) => i.applies_to === "boarders");
  const dayOnly = items.filter((i) => i.applies_to === "day");
  if (boardersOnly.length === 0 && dayOnly.length === 0) return [band];
  const everyone = totalCents(items.filter((i) => i.applies_to !== "boarders" && i.applies_to !== "day"));
  return [{ ...band, totalCents: everyone, byBoarding: { day: everyone + totalCents(dayOnly), boarder: everyone + totalCents(boardersOnly) } }];
}

/**
 * The card's groups, youngest first. The school-wide items (every learner, boarders, day scholars) come first as one group. Year-group items form one
 * group per run of neighbouring years that pay the same, each listing one year's fees and totalling one year's amount.
 *
 * `groups` is the school's year groups on the API build (empty when they could not be read: the labels are then "Form N"), and null on the Supabase
 * build, whose items carry a level and keep the shared grouping in threes ("Grade 1–3") exactly as before.
 */
export function cardBands(items: readonly FeeItem[], groups: readonly YearGroup[] | null): CardBand[] {
  if (groups === null) return groupFeeItems([...items]);
  // a fee that names a level (migration 187) is for one year group alone: Grade 1 and PP1 are then two groups, not one "PP1 / Grade 1"
  if (items.some((i) => i.applies_to === "form_level" && i.form_level != null && i.level)) return levelAwareBands(items, groups);

  const byYear = new Map<number, FeeItem[]>();
  const schoolWide: FeeItem[] = [];
  for (const item of items) {
    if (item.applies_to !== "form_level" || item.form_level == null) { schoolWide.push(item); continue; }
    byYear.set(item.form_level, [...(byYear.get(item.form_level) ?? []), item]);
  }

  const runs: { from: number; to: number; items: FeeItem[] }[] = [];
  for (const year of [...byYear.keys()].sort((a, b) => a - b)) {
    const list = byYear.get(year)!;
    const last = runs[runs.length - 1];
    if (last && last.to === year - 1 && sameFees(last.items, list)) last.to = year;
    else runs.push({ from: year, to: year, items: list });
  }

  return [
    ...schoolWideBands(schoolWide),
    ...runs.map((r) => ({ key: `years-${r.from}-${r.to}`, label: spanLabel(r.from, r.to, groups), items: r.items, totalCents: totalCents(r.items) })),
  ];
}

/** One year group on the card: a level and year, or (a fee that names no level, in a school with no class at that number) a bare number. */
interface YearSlot { key: string; level: ClassLevel | null; year: number; order: number; items: FeeItem[] }

/**
 * The card's groups once some fees name a level. A fee that names one belongs to that year group; a fee that names none reaches every class at
 * its number, so it is listed under each of the school's year groups at that number (Playgroup, PP1 and Grade 1 all list a "Year 1" fee). Each
 * group's total is then what ONE learner of that year group pays. Neighbouring year groups (in the school's own order, across levels) whose fees
 * are the same share a group named for the span, as before; a gap or a different fee ends the run.
 */
function levelAwareBands(items: readonly FeeItem[], groups: readonly YearGroup[]): CardBand[] {
  const schoolWide: FeeItem[] = [];
  const slots = new Map<string, YearSlot>();
  const slotOf = (level: ClassLevel | null, year: number): YearSlot => {
    const key = level ? yearGroupKey(level, year) : `year-${year}`;
    const hit = slots.get(key);
    if (hit) return hit;
    const made: YearSlot = { key, level, year, order: level ? yearSortKey(level, year) : 1000 + year, items: [] };
    slots.set(key, made);
    return made;
  };
  for (const item of items) {
    if (item.applies_to !== "form_level" || item.form_level == null) { schoolWide.push(item); continue; }
    if (item.level) { slotOf(item.level, item.form_level).items.push(item); continue; }
    const here = groups.filter((g) => g.year === item.form_level);
    if (here.length === 0) slotOf(null, item.form_level).items.push(item);
    else for (const g of here) slotOf(g.level, g.year).items.push(item);
  }

  const runs: { from: YearSlot; to: YearSlot; items: FeeItem[] }[] = [];
  for (const slot of [...slots.values()].sort((a, b) => a.order - b.order)) {
    const last = runs[runs.length - 1];
    if (last && last.to.level && slot.level && slot.order === last.to.order + 1 && sameFees(last.items, slot.items)) last.to = slot;
    else runs.push({ from: slot, to: slot, items: slot.items });
  }
  const nameOf = (s: YearSlot) => (s.level ? yearLabel(s.level, s.year) : yearNumberLabel(s.year, groups));
  return [
    ...schoolWideBands(schoolWide),
    ...runs.map((r) => ({
      key: `years-${r.from.key}-${r.to.key}`,
      label: r.from === r.to ? nameOf(r.from) : joinSpan(nameOf(r.from), nameOf(r.to), r.from.year, r.to.year),
      items: r.items,
      totalCents: totalCents(r.items),
    })),
  ];
}

/**
 * Who pays an item, said under its name when its group is opened: "Every learner", "Boarders only", "Grade 8–9 only". A year-group item on the API
 * build takes its group's name; on the Supabase build (`groups` null) its group is a third of the grades, so it names its own year.
 */
export function audienceLine(item: FeeItem, band: Pick<FeeBand, "label">, groups: readonly YearGroup[] | null): string {
  switch (item.applies_to) {
    case "all": return "Every learner";
    case "boarders": return "Boarders only";
    case "day": return "Day scholars only";
    default: {
      if (groups === null) return `${targetYearLabel(item.level, item.form_level ?? 0)} only`;
      // a fee that names no level reaches every class at its number: said as all of them, whichever year group's list it is shown in
      const sameNumber = item.level || item.form_level == null ? [] : groups.filter((g) => g.year === item.form_level);
      return sameNumber.length > 1 ? `${yearNumberLabel(item.form_level!, groups)} only` : `${band.label} only`;
    }
  }
}

/** The title over the year-group table: plain when the table adds up every item, "regular fees" when some are left out. */
export const totalsHeading = (leftOutAny: boolean): string => (leftOutAny ? "What each year group pays each term, regular fees" : "What each year group pays in total");

/** Said under the card when the fee details could not be read: the items are listed, but nothing is added up that might be wrong. */
export const TOTALS_UNKNOWN_NOTE = "Could not read which fees are optional, once a year or for new comers, so no totals are shown. Open Fee structure for the full sheet.";

/** Said in place of "no fee items" when the term has items but none of them is a regular fee. */
export const NO_REGULAR_FEES_NOTE = "Every fee this term is optional, once a year, for new comers only or priced separately, so there is no every-term total.";
