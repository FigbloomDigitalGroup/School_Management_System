import {
  parseShillings, targetYearLabel, yearLabel, yearSortKey,
  type ApiFee, type ApiFeeCategory, type FeeAudienceValue, type FeeFrequencyValue, type FeeUnitPeriodValue, type NewStructuredFee, type YearGroup,
  type apiUpdateFee,
} from "@figbloom/shared";

/**
 * The logic of the Fee structure screen (FeeStructure.tsx), kept free of React so it can be tested on its own: the sheet's rows and
 * columns, the form's validation, what a save sends, and how headings reorder. Amounts are minor units (cents) throughout; what a person
 * types is whole shillings (`parseShillings`). The rules here are the API's (docs/handoffs/FEE-STRUCTURE-DESIGN.md, slice 1): nothing is
 * decided in the browser that the server does not also check.
 */

/** A term of the academic year the sheet shows: one column. */
export interface SheetTerm { id: string; label: string }

export const FREQUENCY_OPTIONS: { value: FeeFrequencyValue; label: string }[] = [
  { value: "term", label: "Every term" },
  { value: "year", label: "Once a year" },
];

export const AUDIENCE_OPTIONS: { value: FeeAudienceValue; label: string }[] = [
  { value: "all", label: "Every learner" },
  { value: "boarders", label: "Boarders only" },
  { value: "day", label: "Day scholars only" },
  { value: "form_level", label: "One year group" },
];

/** Said under the sheet: the figures are what invoices are written with, so no total here is a paid figure. */
export const PAID_NOTE = "These are amounts billed on invoices. A payment settles an invoice, not a single fee line, so there is no paid figure for a fee.";

/** The largest amount the API takes (in minor units). */
export const MAX_AMOUNT_MINOR = 100_000_000_000;

// ---------------------------------------------------------------- who pays, how often

/**
 * The year groups a fee can be aimed at: one per year NUMBER, because the API's year-group rule is the number alone (Grade 4 and Form 4
 * are both 4). Where a school runs two levels with the same number, the option names both so nobody is surprised.
 */
export function yearOptions(groups: readonly YearGroup[]): { value: string; label: string; year: number }[] {
  const byYear = new Map<number, YearGroup[]>();
  for (const g of [...groups].sort((a, b) => yearSortKey(a.level, a.year) - yearSortKey(b.level, b.year))) {
    byYear.set(g.year, [...(byYear.get(g.year) ?? []), g]);
  }
  return [...byYear.entries()].map(([year, list]) => ({ value: String(year), year, label: list.map((g) => yearLabel(g.level, g.year)).join(" / ") }));
}

/** A year number in words, from the school's year groups; "Year 4" when the school has no class at that number. */
export function yearNumberLabel(year: number, groups: readonly YearGroup[]): string {
  const hit = yearOptions(groups).find((o) => o.year === year);
  return hit ? hit.label : groups.length === 0 ? targetYearLabel(null, year) : `Year ${year}`;
}

export function audienceLabel(fee: Pick<ApiFee, "applies_to" | "form_level">, groups: readonly YearGroup[]): string {
  switch (fee.applies_to) {
    case "all": return "Every learner";
    case "boarders": return "Boarders only";
    case "day": return "Day scholars only";
    case "form_level": return fee.form_level == null ? "One year group" : `${yearNumberLabel(fee.form_level, groups)} only`;
  }
}

/** The short tags beside a fee's name: only what is not the plain case (a fee billed every term, to every learner, is untagged). */
export function feeTags(fee: Pick<ApiFee, "frequency" | "optional" | "new_learners_only">): string[] {
  return [
    ...(fee.frequency === "year" ? ["Once a year"] : []),
    ...(fee.new_learners_only ? ["New comers only"] : []),
    ...(fee.optional ? ["Optional"] : []),
  ];
}

/** What the sheet shows in place of an amount for a transport fee. */
export const PRICED_BY_BAND = "Priced by route band";

/** Said under the sheet's total when there is a transport fee: it is left out of that total because it has no single amount. */
export const TRANSPORT_TOTAL_NOTE = "Transport is priced by route band for each rider's stop, so it is not in this total.";

/** The tags of a transport fee: that it is one, and what one bill covers (a term, or a number of months). */
export function transportTags(fee: Pick<ApiFee, "unit_period" | "unit_count">): string[] {
  const unit = fee.unit_period === "month" ? (fee.unit_count > 1 ? `${fee.unit_count} months` : "Per month") : "Per term";
  return ["Transport", unit];
}

/** The tag of an activity fee: it is billed to the members of the activities linked to it (Activities page), not to every learner. */
export const ACTIVITY_TAG = "Activity";

/** Said under an activity fee's name on the sheet. */
export const ACTIVITY_ROW_HINT = "Billed to members of its activities";

/** Said under the sheet's total when there is an activity fee: it is left out of that total because only members are billed it. */
export const ACTIVITY_TOTAL_NOTE = "Activity fees are billed only to the members of their activities, so they are not in this total.";

/** Said in the fee form for an activity fee: what its amount is, and where the activities are linked to it. */
export const ACTIVITY_FORM_NOTE = "Members of an activity linked to this fee are billed the activity's own price, or this amount if the activity has none. Link activities on the Activities page.";

// ---------------------------------------------------------------- the sheet

export interface SheetRow {
  fee: ApiFee;
  audience: string;
  tags: string[];
  /** A transport fee: its amount is not a number on the sheet (each rider pays their stop's fare band price); a cell with an amount only says the fee is billed that term. */
  pricedByBand: boolean;
  /** An activity fee: a line saying it is billed to the members of its activities (its amounts are the default price per member); null for every other fee. */
  hint: string | null;
  /** One per term column, in minor units; null where the fee is not billed that term. */
  cells: (number | null)[];
}

export interface SheetSection {
  /** The category's id, or "other" for fees with no heading. */
  key: string;
  title: string;
  /** The heading is switched off: its fees stay on the sheet and keep being billed, but no new fee can be put under it. */
  inactive: boolean;
  rows: SheetRow[];
}

export interface Sheet {
  terms: SheetTerm[];
  sections: SheetSection[];
  feeCount: number;
  /**
   * Per term: what every learner pays in compulsory fees billed every term (not once a year, not one-off for new comers, not optional, not
   * aimed at boarders, day scholars or one year group). Null where nothing is set. Never a paid figure.
   */
  everyLearner: (number | null)[];
  /** Transport fees on the sheet: they are priced by route band, so `everyLearner` leaves them out. */
  transportFees: number;
  /** Activity fees on the sheet: only members of their activities are billed them, so `everyLearner` leaves them out. */
  activityFees: number;
}

const byName = (a: { name: string; id: string }, b: { name: string; id: string }) =>
  a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id);

/**
 * The fee sheet: a section per heading (the school's own order, headings with no fee included while they are in use; "Other" for fees with
 * no heading, last, only when it has any) and a row per fee, with its amount for each term.
 */
export function buildSheet(fees: readonly ApiFee[], categories: readonly ApiFeeCategory[], terms: readonly SheetTerm[], groups: readonly YearGroup[]): Sheet {
  const rowOf = (fee: ApiFee): SheetRow => {
    const amountByTerm = new Map(fee.items.map((i) => [i.term_id, i.amount_minor]));
    const transport = fee.source === "transport";
    const activity = fee.source === "activity";
    return {
      fee, audience: audienceLabel(fee, groups),
      tags: [...(transport ? transportTags(fee) : []), ...(activity ? [ACTIVITY_TAG] : []), ...feeTags(fee)],
      pricedByBand: transport, hint: activity ? ACTIVITY_ROW_HINT : null,
      cells: terms.map((t) => amountByTerm.get(t.id) ?? null),
    };
  };
  const ordered = [...categories].sort((a, b) => a.sort_order - b.sort_order || byName(a, b));
  const feesOf = (categoryId: string | null) => fees.filter((f) => f.category_id === categoryId).sort(byName).map(rowOf);

  const sections: SheetSection[] = [];
  const known = new Set<string>();
  for (const c of ordered) {
    known.add(c.id);
    const rows = feesOf(c.id);
    if (c.active || rows.length > 0) sections.push({ key: c.id, title: c.name, inactive: !c.active, rows });
  }
  // a fee under a heading the school's list does not have (read between two calls): kept visible rather than dropped
  const strays = fees.filter((f) => f.category_id !== null && !known.has(f.category_id));
  for (const id of [...new Set(strays.map((f) => f.category_id!))]) {
    const first = strays.find((f) => f.category_id === id)!;
    sections.push({ key: id, title: first.category_name ?? "Other", inactive: false, rows: feesOf(id) });
  }
  const other = feesOf(null);
  if (other.length > 0) sections.push({ key: "other", title: "Other", inactive: false, rows: other });

  // only a fixed fee is billed to every learner at its own amount: transport is priced by band and an activity fee is billed to its members
  const plain = fees.filter((f) => f.source === "fixed" && f.frequency === "term" && !f.optional && !f.new_learners_only && f.applies_to === "all");
  const everyLearner = terms.map((t) => {
    const amounts = plain.map((f) => f.items.find((i) => i.term_id === t.id)?.amount_minor).filter((a): a is number => a !== undefined);
    return amounts.length === 0 ? null : amounts.reduce((a, b) => a + b, 0);
  });
  return {
    terms: [...terms], sections, feeCount: fees.length, everyLearner,
    transportFees: fees.filter((f) => f.source === "transport").length, activityFees: fees.filter((f) => f.source === "activity").length,
  };
}

// ---------------------------------------------------------------- the fee form

export interface FeeForm {
  name: string;
  /** The heading's id; "" for none (Other). */
  categoryId: string;
  frequency: FeeFrequencyValue;
  appliesTo: FeeAudienceValue;
  /** The year number as typed in the select ("4"), used when appliesTo is form_level. */
  year: string;
  optional: boolean;
  newLearnersOnly: boolean;
  /** What was typed per term id, whole shillings; blank means the fee is not billed that term. */
  amounts: Record<string, string>;
  /**
   * What kind of fee this is; absent means a fixed fee (the amounts above). `transport`: no amount is typed, the fee is billed to every rider at
   * the price of their stop's fare band. `activity`: the amounts above are the default price each member of a linked activity pays (the
   * activity's own price wins). Set when adding (the API takes the kind at creation and never changes it), and read back when editing.
   */
  kind?: FeeKind;
  /** Transport only: what the band's price covers, one term or one month. */
  unitPeriod?: FeeUnitPeriodValue;
  /** Transport only: how many months one bill covers, as typed ("3"); used when `unitPeriod` is month. */
  unitCount?: string;
  /** Transport only: the terms of the year the fee is billed in. */
  billedTerms?: Record<string, boolean>;
}

/** The kinds of fee the form can add: the API's `source` (a fee's source never changes after it is created). */
export type FeeKind = "fixed" | "transport" | "activity";

export const KIND_OPTIONS: { value: FeeKind; label: string }[] = [
  { value: "fixed", label: "A fee with an amount" },
  { value: "transport", label: "Transport (priced by route band)" },
  { value: "activity", label: "Activity (billed to its members)" },
];

export const UNIT_OPTIONS: { value: FeeUnitPeriodValue; label: string }[] = [
  { value: "term", label: "One term" },
  { value: "month", label: "A number of months" },
];

export const isTransportForm = (form: Pick<FeeForm, "kind">): boolean => form.kind === "transport";

export const isActivityForm = (form: Pick<FeeForm, "kind">): boolean => form.kind === "activity";

/**
 * The form with the kind of fee changed (adding a fee). Transport is never optional and starts billed in every term of the year at the
 * band's price for one term; an activity fee is never optional either and keeps the amounts typed (its default price per term); going back
 * to a fixed fee leaves what was typed in the amount boxes as it was.
 */
export function withKind(form: FeeForm, kind: FeeKind, terms: readonly SheetTerm[]): FeeForm {
  if (kind === "fixed") return { ...form, kind: "fixed" };
  if (kind === "activity") return { ...form, kind: "activity", optional: false };
  return {
    ...form, kind: "transport", optional: false, unitPeriod: form.unitPeriod ?? "term", unitCount: form.unitCount ?? "1",
    billedTerms: form.billedTerms ?? Object.fromEntries(terms.map((t) => [t.id, true])),
  };
}

export function emptyFeeForm(terms: readonly SheetTerm[]): FeeForm {
  return {
    name: "", categoryId: "", frequency: "term", appliesTo: "all", year: "", optional: false, newLearnersOnly: false,
    amounts: Object.fromEntries(terms.map((t) => [t.id, ""])),
  };
}

export function formFromFee(fee: ApiFee, terms: readonly SheetTerm[]): FeeForm {
  const amountByTerm = new Map(fee.items.map((i) => [i.term_id, i.amount_minor]));
  const base = {
    name: fee.name,
    categoryId: fee.category_id ?? "",
    frequency: fee.frequency,
    appliesTo: fee.applies_to,
    year: fee.form_level == null ? "" : String(fee.form_level),
    optional: fee.optional,
    newLearnersOnly: fee.new_learners_only,
    amounts: Object.fromEntries(terms.map((t) => {
      const minor = amountByTerm.get(t.id);
      return [t.id, minor === undefined ? "" : String(minor / 100)];
    })),
  };
  if (fee.source === "activity") return { ...base, kind: "activity" };
  if (fee.source !== "transport") return base;
  return {
    ...base,
    amounts: Object.fromEntries(terms.map((t) => [t.id, ""])),
    kind: "transport",
    unitPeriod: fee.unit_period,
    unitCount: String(fee.unit_count),
    billedTerms: Object.fromEntries(terms.map((t) => [t.id, amountByTerm.has(t.id)])),
  };
}

export type FeeFormField = "name" | "year" | "amounts" | "unitCount";
export type FeeFormErrors = Partial<Record<FeeFormField, string>>;

/** What the form's amounts say: a term's amount in cents, or null (blank: not billed that term). Per-term problems are reported together. */
export function readAmounts(form: Pick<FeeForm, "amounts">, terms: readonly SheetTerm[]):
  { ok: true; amounts: { termId: string; amountCents: number | null }[] } | { ok: false; message: string } {
  const amounts: { termId: string; amountCents: number | null }[] = [];
  for (const t of terms) {
    const text = (form.amounts[t.id] ?? "").trim();
    if (text === "") { amounts.push({ termId: t.id, amountCents: null }); continue; }
    const parsed = parseShillings(text);
    if (!parsed.ok) return { ok: false, message: `${t.label}: ${parsed.message}` };
    if (parsed.cents <= 0) return { ok: false, message: `${t.label}: the amount must be more than 0. Leave it blank if the fee is not billed that term.` };
    if (parsed.cents > MAX_AMOUNT_MINOR) return { ok: false, message: `${t.label}: that amount is too large.` };
    amounts.push({ termId: t.id, amountCents: parsed.cents });
  }
  return { ok: true, amounts };
}

/** The fee's identity as the API takes it, or what is wrong. Shared by creating and changing. */
function readIdentity(form: FeeForm): { ok: true; name: string; formLevel: number | null } | { ok: false; errors: FeeFormErrors } {
  const errors: FeeFormErrors = {};
  const name = form.name.trim();
  if (name.length === 0) errors.name = "Give the fee a name.";
  else if (name.length > 120) errors.name = "Keep the name to 120 characters.";
  let formLevel: number | null = null;
  if (form.appliesTo === "form_level") {
    const year = Number(form.year);
    if (!Number.isInteger(year) || year < 1 || year > 12) errors.year = "Pick which year group pays this fee.";
    else formLevel = year;
  }
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, name, formLevel };
}

/** What one transport bill covers, as the API takes it: a term (one), or 1 to 12 months. */
export function readUnit(form: Pick<FeeForm, "unitPeriod" | "unitCount">): { ok: true; unitPeriod: FeeUnitPeriodValue; unitCount: number } | { ok: false; message: string } {
  if ((form.unitPeriod ?? "term") === "term") return { ok: true, unitPeriod: "term", unitCount: 1 };
  const text = (form.unitCount ?? "").trim();
  const n = Number(text);
  if (!/^\d+$/.test(text) || n < 1 || n > 12) return { ok: false, message: "Enter how many months one bill covers, from 1 to 12." };
  return { ok: true, unitPeriod: "month", unitCount: n };
}

/** The terms a transport form is billed in, in the year's order. */
function billedTermsOf(form: Pick<FeeForm, "billedTerms">, terms: readonly SheetTerm[]): SheetTerm[] {
  return terms.filter((t) => form.billedTerms?.[t.id] === true);
}

export type NewFeeResult = { ok: true; input: NewStructuredFee } | { ok: false; errors: FeeFormErrors };

/** A new transport fee: no amount is typed; every term it is billed in carries 0 (the price comes from the fare bands). */
function newTransportInput(form: FeeForm, terms: readonly SheetTerm[]): NewFeeResult {
  const identity = readIdentity(form);
  const errors: FeeFormErrors = identity.ok ? {} : { ...identity.errors };
  const unit = readUnit(form);
  if (!unit.ok) errors.unitCount = unit.message;
  const billed = billedTermsOf(form, terms);
  if (billed.length === 0) errors.amounts = "Tick at least one term the fee is billed in.";
  if (!identity.ok || !unit.ok || Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    input: {
      name: identity.name,
      categoryId: form.categoryId || null,
      frequency: form.frequency,
      newLearnersOnly: form.newLearnersOnly,
      optional: false,
      appliesTo: form.appliesTo,
      formLevel: identity.formLevel,
      source: "transport",
      unitPeriod: unit.unitPeriod,
      unitCount: unit.unitCount,
      amounts: billed.map((t) => ({ termId: t.id, amountCents: 0 })),
    },
  };
}

/**
 * A new fee, ready to send (`apiCreateFee`): at least one term has an amount. An activity fee is typed like a fixed fee (its amounts are the
 * default price per member, above zero) but is sent with source `activity` and never optional; its unit stays one term (not sent).
 */
export function newFeeInput(form: FeeForm, terms: readonly SheetTerm[]): NewFeeResult {
  if (isTransportForm(form)) return newTransportInput(form, terms);
  const activity = isActivityForm(form);
  const identity = readIdentity(form);
  const errors: FeeFormErrors = identity.ok ? {} : { ...identity.errors };
  const read = readAmounts(form, terms);
  let amounts: { termId: string; amountCents: number }[] = [];
  if (!read.ok) errors.amounts = read.message;
  else {
    amounts = read.amounts.filter((a): a is { termId: string; amountCents: number } => a.amountCents !== null);
    if (amounts.length === 0) errors.amounts = "Enter an amount for at least one term.";
  }
  if (!identity.ok || Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    input: {
      name: identity.name,
      categoryId: form.categoryId || null,
      frequency: form.frequency,
      newLearnersOnly: form.newLearnersOnly,
      optional: activity ? false : form.optional,
      appliesTo: form.appliesTo,
      formLevel: identity.formLevel,
      ...(activity ? { source: "activity" as const } : {}),
      amounts,
    },
  };
}

type FeeChange = Parameters<typeof apiUpdateFee>[1];

export type FeeChangeResult = { ok: true; change: FeeChange | null } | { ok: false; errors: FeeFormErrors };

/**
 * What to send to change a fee: only what differs from the fee as it is (`change: null` when nothing does, so no call is made).
 * A term's amount that was set and is now blank is sent as null: the API archives that term's amount (the fee is no longer billed that
 * term). Terms of other academic years are not on the form and are never touched. Who pays always travels with its year group number
 * (or null), because the API checks the pair together.
 */
export function feeChange(original: ApiFee, form: FeeForm, terms: readonly SheetTerm[]): FeeChangeResult {
  if (original.source === "transport") return transportChange(original, form, terms);
  const identity = readIdentity(form);
  const errors: FeeFormErrors = identity.ok ? {} : { ...identity.errors };
  const read = readAmounts(form, terms);
  if (!read.ok) errors.amounts = read.message;
  if (!identity.ok || !read.ok || Object.keys(errors).length > 0) return { ok: false, errors };

  const change: FeeChange = {};
  if (identity.name !== original.name) change.name = identity.name;
  const categoryId = form.categoryId || null;
  if (categoryId !== original.category_id) change.categoryId = categoryId;
  if (form.frequency !== original.frequency) change.frequency = form.frequency;
  if (form.newLearnersOnly !== original.new_learners_only) change.newLearnersOnly = form.newLearnersOnly;
  // an activity fee cannot be optional, so the flag is never sent for one (nor is `source`: it never changes after creation)
  if (original.source === "fixed" && form.optional !== original.optional) change.optional = form.optional;
  if (form.appliesTo !== original.applies_to || identity.formLevel !== original.form_level) {
    change.appliesTo = form.appliesTo;
    change.formLevel = identity.formLevel;
  }
  const before = new Map(original.items.map((i) => [i.term_id, i.amount_minor]));
  const amounts = read.amounts.filter((a) => (before.get(a.termId) ?? null) !== a.amountCents);
  if (amounts.length > 0) change.amounts = amounts;

  return { ok: true, change: Object.keys(change).length === 0 ? null : change };
}

/**
 * What to send to change a transport fee: the same fields as a fixed fee (never `optional`: a transport fee cannot be), the unit, and which
 * terms it is billed in (a term newly ticked is sent with amount 0, one unticked with null, which archives that term's item).
 */
function transportChange(original: ApiFee, form: FeeForm, terms: readonly SheetTerm[]): FeeChangeResult {
  const identity = readIdentity(form);
  const errors: FeeFormErrors = identity.ok ? {} : { ...identity.errors };
  const unit = readUnit(form);
  if (!unit.ok) errors.unitCount = unit.message;
  if (!identity.ok || !unit.ok || Object.keys(errors).length > 0) return { ok: false, errors };

  const change: FeeChange = {};
  if (identity.name !== original.name) change.name = identity.name;
  const categoryId = form.categoryId || null;
  if (categoryId !== original.category_id) change.categoryId = categoryId;
  if (form.frequency !== original.frequency) change.frequency = form.frequency;
  if (form.newLearnersOnly !== original.new_learners_only) change.newLearnersOnly = form.newLearnersOnly;
  if (form.appliesTo !== original.applies_to || identity.formLevel !== original.form_level) {
    change.appliesTo = form.appliesTo;
    change.formLevel = identity.formLevel;
  }
  if (unit.unitPeriod !== original.unit_period) change.unitPeriod = unit.unitPeriod;
  if (unit.unitCount !== original.unit_count) change.unitCount = unit.unitCount;
  const before = new Set(original.items.map((i) => i.term_id));
  const billed = new Set(billedTermsOf(form, terms).map((t) => t.id));
  const amounts = terms.flatMap((t) => (billed.has(t.id) === before.has(t.id) ? [] : [{ termId: t.id, amountCents: billed.has(t.id) ? 0 : null }]));
  if (amounts.length > 0) change.amounts = amounts;
  return { ok: true, change: Object.keys(change).length === 0 ? null : change };
}

/** Whether the fee is left with no amount in any term of the year shown (a change that blanks every term). It is then not billed this year. */
export function blanksEveryTerm(original: ApiFee, form: FeeForm, terms: readonly SheetTerm[]): boolean {
  if (original.source === "transport") return original.items.length > 0 && billedTermsOf(form, terms).length === 0;
  const read = readAmounts(form, terms);
  return read.ok && original.items.length > 0 && read.amounts.every((a) => a.amountCents === null);
}

/** A form's amounts with every term set to the same text: the "same in every term" shortcut. */
export function sameInEveryTerm(form: FeeForm, terms: readonly SheetTerm[], text: string): FeeForm {
  return { ...form, amounts: Object.fromEntries(terms.map((t) => [t.id, text])) };
}

/** The headings a fee can be put under: those in use, and the fee's own even when it has been switched off (so editing never moves it silently). */
export function categoryChoices(categories: readonly ApiFeeCategory[], currentId: string): { value: string; label: string }[] {
  return [
    { value: "", label: "No heading (Other)" },
    ...[...categories]
      .sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name))
      .filter((c) => c.active || c.id === currentId)
      .map((c) => ({ value: c.id, label: c.active ? c.name : `${c.name} (not in use)` })),
  ];
}

// ---------------------------------------------------------------- headings

/** The room between two headings' sort orders: they are renumbered in tens, so one can always be moved past another. */
const SORT_STEP = 10;

/**
 * Moving one heading one place up or down: the new order of the whole list, numbered 10, 20, 30, ..., and only the headings whose number
 * changes (what to send). Nothing when the heading is already first or last, or is not in the list.
 */
export function moveCategory(categories: readonly ApiFeeCategory[], id: string, direction: "up" | "down"): { id: string; sortOrder: number }[] {
  const list = [...categories].sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name));
  const from = list.findIndex((c) => c.id === id);
  const to = direction === "up" ? from - 1 : from + 1;
  if (from < 0 || to < 0 || to >= list.length) return [];
  const moved = list.splice(from, 1)[0]!;
  list.splice(to, 0, moved);
  return list.flatMap((c, i) => (c.sort_order === (i + 1) * SORT_STEP ? [] : [{ id: c.id, sortOrder: (i + 1) * SORT_STEP }]));
}

/** A heading's name as it can be saved, or why not (the API also refuses two headings with the same name, ignoring case). */
export function checkCategoryName(name: string, categories: readonly Pick<ApiFeeCategory, "id" | "name">[], ownId?: string): { ok: true; name: string } | { ok: false; message: string } {
  const trimmed = name.trim();
  if (trimmed.length === 0) return { ok: false, message: "Give the heading a name." };
  if (trimmed.length > 80) return { ok: false, message: "Keep the name to 80 characters." };
  if (categories.some((c) => c.id !== ownId && c.name.trim().toLowerCase() === trimmed.toLowerCase())) return { ok: false, message: "There is already a heading with that name." };
  return { ok: true, name: trimmed };
}
