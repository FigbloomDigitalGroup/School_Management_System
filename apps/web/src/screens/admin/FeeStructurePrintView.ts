import { yearLabel, yearMatches, type ApiFee, type ApiFeeCategory, type ClassLevel, type YearGroup } from "@figbloom/shared";
import { LEFT_OUT_LABEL, LEFT_OUT_ORDER, leftOutNote, leftOutReason, type LeftOutGroup } from "./FeeItemsCardView";
import { ACTIVITY_TOTAL_NOTE, PRICED_BY_BAND, TRANSPORT_TOTAL_NOTE, buildSheet, yearChoices, type SheetTerm } from "./FeeStructureView";

/**
 * The logic of "Print" on the Fee structure screen (FeeStructurePrint.tsx), kept free of React so it can be tested on its own: which fees a
 * year group pays, the page that is printed for it (a section per heading, a row per fee, an amount per term) and what it adds up to.
 *
 * It reads the same fees the sheet shows and decides nothing the API does not: a fee reaches a year group by the rule invoices are written
 * with (`yearMatches`), and the totals leave out the same fees the Fees page card leaves out (`leftOutReason`).
 */

/** The choice that prints every year group's fees together. */
export const ALL_YEAR_GROUPS = "all";

export interface PrintChoice { value: string; label: string }

/** What the Print window offers: every year group together, then the school's year groups, youngest first, each by its own name. */
export function printChoices(groups: readonly YearGroup[]): PrintChoice[] {
  return [{ value: ALL_YEAR_GROUPS, label: "All year groups" }, ...yearChoices(groups).map((c) => ({ value: c.value, label: c.label }))];
}

/** The choice if the school still has it, else every year group (a year group that went away between two reads is never printed as an empty page). */
export function validChoice(picked: string, groups: readonly YearGroup[]): string {
  return printChoices(groups).some((c) => c.value === picked) ? picked : ALL_YEAR_GROUPS;
}

/** The year group a choice names; null for "All year groups" (and for anything that is not one of the school's year groups). */
export function choiceGroup(choice: string, groups: readonly YearGroup[]): YearGroup | null {
  return groups.find((g) => g.key === choice) ?? null;
}

/**
 * Whether a learner of this year group is billed the fee, as far as who it is aimed at: a fee for every learner, for boarders or for day scholars
 * reaches every year group; a year-group fee reaches the year group it names (and, if it names no level, every class at that year number).
 * With no year group (print them all) every fee is on the page, except a fee for one learner (migration 206): that is never printed, the
 * sheet goes to parents and names no learner.
 */
export function feeReaches(fee: Pick<ApiFee, "applies_to" | "form_level" | "education_level">, group: { level: ClassLevel; year: number } | null): boolean {
  if (fee.applies_to === "learner") return false;
  if (group === null || fee.applies_to !== "form_level") return true;
  return fee.form_level != null && yearMatches({ level: fee.education_level, year: fee.form_level }, group);
}

export interface PrintRow {
  key: string;
  name: string;
  /** Small print under the name: "Optional", "Once a year", "Boarders only", "Transport", ... Empty for a plain fee. */
  notes: string[];
  /** One per term column: the amount as written for a person, "Priced by route band" for a transport fee, "—" where it is not billed. */
  cells: string[];
}

export interface PrintSection { key: string; title: string; rows: PrintRow[] }

export interface PrintTotal { label: string; cells: string[] }

export interface PrintDoc {
  /** "Grade 1", or "All year groups". */
  forLabel: string;
  terms: string[];
  sections: PrintSection[];
  totals: PrintTotal[];
  /** Said under the table: what the totals leave out. */
  notes: string[];
  /** Nothing to print: no fee of the year reaches this year group. */
  empty: boolean;
}

const NONE = "—";

/** Said under the every-learner total of the whole-school page. */
export const ALL_TOTAL_NOTE = "Left out of the total: once-a-year, new comers only and optional fees, and fees for boarders, day scholars or one year group.";

/** Whether a fee is one of the regular fees a total adds up: a fixed amount, every term, not optional, not for new comers only. */
const isRegular = (fee: ApiFee): boolean => leftOutReason(fee) === null;

const amountIn = (fee: ApiFee, termId: string): number | undefined => fee.items.find((i) => i.term_id === termId)?.amount_minor;

/** What the fees come to in one term, or null when none of them has an amount that term. */
function termSum(fees: readonly ApiFee[], termId: string): number | null {
  const amounts = fees.map((f) => amountIn(f, termId)).filter((a): a is number => a !== undefined);
  return amounts.length === 0 ? null : amounts.reduce((a, b) => a + b, 0);
}

/** What a learner pays in a term: the fees for everyone plus the ones for their own kind (day scholar or boarder). Null when there is nothing. */
function learnerSum(shared: readonly ApiFee[], own: readonly ApiFee[], termId: string): number | null {
  const a = termSum(shared, termId);
  const b = termSum(own, termId);
  return a === null && b === null ? null : (a ?? 0) + (b ?? 0);
}

/** The fees a total leaves out, by reason, as the Fees page card says it. */
function leftOutGroups(fees: readonly ApiFee[]): LeftOutGroup[] {
  const names = new Map<string, Set<string>>();
  for (const f of fees) {
    const reason = leftOutReason(f);
    if (reason === null) continue;
    names.set(reason, (names.get(reason) ?? new Set<string>()).add(f.name));
  }
  return LEFT_OUT_ORDER.filter((r) => names.has(r)).map((reason) => ({
    reason, label: LEFT_OUT_LABEL[reason], names: [...names.get(reason)!].sort((a, b) => a.localeCompare(b)),
  }));
}

export interface PrintInput {
  fees: readonly ApiFee[];
  categories: readonly ApiFeeCategory[];
  terms: readonly SheetTerm[];
  /** The school's year groups (what the Print window offers). */
  groups: readonly YearGroup[];
  /** `ALL_YEAR_GROUPS` or a year group's key. */
  choice: string;
  /** An amount in minor units as written for a person. */
  money: (minor: number) => string;
}

/**
 * The page to print. For one year group: only the fees that reach it, no "Grade 1 only" under each (the page is for Grade 1), what a learner of
 * it pays every term, and, where the school has fees for boarders or day scholars, what a day scholar and what a boarder each pay. For every
 * year group: the whole sheet, each year-group fee saying which year group it is for. Headings with nothing on the page are left out, and so is a
 * fee that has no amount in any term of the year (it is not billed this year).
 */
export function buildPrintDoc({ fees, categories, terms, groups, choice, money }: PrintInput): PrintDoc {
  const group = choiceGroup(choice, groups);
  const forLabel = group ? yearLabel(group.level, group.year) : "All year groups";
  const shown = fees.filter((f) => f.items.length > 0 && feeReaches(f, group));
  const sheet = buildSheet(shown, categories, terms, groups);

  const sections: PrintSection[] = sheet.sections
    .filter((s) => s.rows.length > 0)
    .map((s) => ({
      key: s.key,
      title: s.title,
      rows: s.rows.map((r) => ({
        key: r.fee.id,
        name: r.fee.name,
        notes: [
          ...r.tags,
          // a year-group fee on a page for that year group needs no "Grade 1 only"; "Boarders only" and "Day scholars only" always do
          ...(r.fee.applies_to === "all" || (group !== null && r.fee.applies_to === "form_level") ? [] : [r.audience]),
          ...(r.hint ? [r.hint] : []),
        ],
        cells: r.cells.map((c) => (c === null ? NONE : r.pricedByBand ? PRICED_BY_BAND : money(c))),
      })),
    }));

  const cellsOf = (sum: (termId: string) => number | null) => terms.map((t) => { const s = sum(t.id); return s === null ? NONE : money(s); });
  const has = (cells: string[]) => cells.some((c) => c !== NONE);
  const totals: PrintTotal[] = [];
  const notes: string[] = [];

  if (group === null) {
    const cells = sheet.everyLearner.map((s) => (s === null ? NONE : money(s)));
    if (has(cells)) totals.push({ label: "Compulsory every-term fees for every learner", cells });
    if (sections.length > 0) {
      notes.push([ALL_TOTAL_NOTE, sheet.transportFees > 0 ? TRANSPORT_TOTAL_NOTE : "", sheet.activityFees > 0 ? ACTIVITY_TOTAL_NOTE : ""].filter(Boolean).join(" "));
    }
  } else {
    const regular = shown.filter(isRegular);
    const everyone = regular.filter((f) => f.applies_to === "all" || f.applies_to === "form_level");
    const dayOnly = regular.filter((f) => f.applies_to === "day");
    const boardersOnly = regular.filter((f) => f.applies_to === "boarders");
    if (dayOnly.length === 0 && boardersOnly.length === 0) {
      const cells = cellsOf((id) => termSum(everyone, id));
      if (has(cells)) totals.push({ label: `Every-term total for ${forLabel}`, cells });
    } else {
      const day = cellsOf((id) => learnerSum(everyone, dayOnly, id));
      const boarder = cellsOf((id) => learnerSum(everyone, boardersOnly, id));
      if (has(day)) totals.push({ label: `Every-term total for ${forLabel}: day scholar`, cells: day });
      if (has(boarder)) totals.push({ label: `Every-term total for ${forLabel}: boarder`, cells: boarder });
    }
    const left = leftOutNote(leftOutGroups(shown));
    if (left !== "") notes.push(left);
  }

  return { forLabel, terms: terms.map((t) => t.label), sections, totals, notes, empty: sections.length === 0 };
}

/** The title the browser proposes as the file name when the page is saved as a PDF. */
export const printTitle = (schoolName: string, forLabel: string): string => `Fee structure - ${forLabel} - ${schoolName}`;
