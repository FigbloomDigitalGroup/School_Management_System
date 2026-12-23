import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ApiFee, ApiFeeCategory, YearGroup } from "@figbloom/shared";
import { FeeSheet } from "./FeeStructureSheet";
import {
  ACTIVITY_ROW_HINT, ACTIVITY_TOTAL_NOTE, AUDIENCE_OPTIONS, FREQUENCY_OPTIONS, KIND_OPTIONS, PAID_NOTE, PRICED_BY_BAND, TRANSPORT_TOTAL_NOTE, addedMessage, audienceLabel, audienceOptions, blanksEveryTerm, buildSheet, categoryChoices, checkCategoryName, createFees, emptyFeeForm, feeChange,
  feeTags, formFromFee, isActivityForm, isCustomLearnerForm, isTransportForm, moveCategory, newFeeInput, newFeeInputs, partlyAddedMessage, readAmounts, readUnit, readYearChoice, sameInEveryTerm, transportTags, withKind, yearChoices,
  yearNumberLabel, yearOptions, yearSelectOptions, yearValueOf, type SheetTerm,
} from "./FeeStructureView";

const T1 = "t1", T2 = "t2", T3 = "t3";
const terms: SheetTerm[] = [{ id: T1, label: "Term 1" }, { id: T2, label: "Term 2" }, { id: T3, label: "Term 3" }];
const shillings = (n: number) => n * 100;

let seq = 0;
function fee(over: Partial<ApiFee> & { amounts?: Record<string, number> } = {}): ApiFee {
  const { amounts = { [T1]: 1000 }, ...rest } = over;
  seq += 1;
  return {
    id: `fee-${seq}`, name: `Fee ${seq}`, category_id: null, category_name: null, category_order: null, frequency: "term", new_learners_only: false, optional: false,
    source: "fixed", unit_period: "term", unit_count: 1, applies_to: "all", form_level: null, active: true, archived_at: null, choices_count: 0,
    items: Object.entries(amounts).map(([term_id, shillingsAmount]) => ({ id: `item-${seq}-${term_id}`, term_id, amount_minor: shillings(shillingsAmount) })),
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
    ...rest,
  };
}
const heading = (id: string, name: string, sort_order: number, active = true, fee_count = 0): ApiFeeCategory => ({
  id, name, sort_order, active, fee_count, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
});
const groups: YearGroup[] = [
  { key: "primary:4", level: "primary", year: 4 }, { key: "primary:5", level: "primary", year: 5 }, { key: "junior_secondary:7", level: "junior_secondary", year: 7 },
];
const money = (cents: number) => `KSh ${(cents / 100).toLocaleString("en-KE")}`;
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");

describe("who pays and how often", () => {
  it("offers one option per year number, naming both levels where a school runs two with the same number", () => {
    expect(yearOptions(groups).map((o) => [o.value, o.label])).toEqual([["4", "Grade 4"], ["5", "Grade 5"], ["7", "Grade 7"]]);
    const both = yearOptions([{ key: "a", level: "primary", year: 4 }, { key: "b", level: "secondary", year: 4 }]);
    expect(both).toHaveLength(1);
    expect(both[0]!.label).toBe("Grade 4 / Form 4");
  });

  it("says a year group in the school's words, and 'Year n' for a number the school has no class at", () => {
    expect(yearNumberLabel(5, groups)).toBe("Grade 5");
    expect(yearNumberLabel(9, groups)).toBe("Year 9");
    expect(yearNumberLabel(3, [])).toBe("Form 3");
  });

  it("labels the audience", () => {
    expect(audienceLabel({ applies_to: "all", form_level: null }, groups)).toBe("Every learner");
    expect(audienceLabel({ applies_to: "boarders", form_level: null }, groups)).toBe("Boarders only");
    expect(audienceLabel({ applies_to: "day", form_level: null }, groups)).toBe("Day scholars only");
    expect(audienceLabel({ applies_to: "form_level", form_level: 5 }, groups)).toBe("Grade 5 only");
  });

  it("tags only what is not the plain case", () => {
    expect(feeTags({ frequency: "term", optional: false, new_learners_only: false })).toEqual([]);
    expect(feeTags({ frequency: "year", optional: false, new_learners_only: false })).toEqual(["Once a year"]);
    expect(feeTags({ frequency: "year", optional: true, new_learners_only: true })).toEqual(["Once a year", "New comers only", "Optional"]);
  });
});

/** The Lite View sheet of the design doc (Term 1; the yearly fees are billed in the first term only). */
function liteView() {
  const compulsory = heading("cat-c", "Compulsory", 10, true, 7);
  const optional = heading("cat-o", "Optional", 20, true, 2);
  const fees = [
    fee({ name: "School fees", category_id: compulsory.id, category_name: "Compulsory", category_order: 10, amounts: { [T1]: 12500, [T2]: 12500, [T3]: 12500 } }),
    fee({ name: "Coding and robotics", category_id: compulsory.id, category_name: "Compulsory", category_order: 10, amounts: { [T1]: 1500, [T2]: 1500, [T3]: 1500 } }),
    fee({ name: "French", category_id: compulsory.id, category_name: "Compulsory", category_order: 10, amounts: { [T1]: 500, [T2]: 500, [T3]: 500 } }),
    fee({ name: "Exam", category_id: compulsory.id, category_name: "Compulsory", category_order: 10, amounts: { [T1]: 500, [T2]: 500, [T3]: 500 } }),
    fee({ name: "Maintenance", category_id: compulsory.id, category_name: "Compulsory", category_order: 10, frequency: "year", amounts: { [T1]: 500 } }),
    fee({ name: "Admission", category_id: compulsory.id, category_name: "Compulsory", category_order: 10, frequency: "year", new_learners_only: true, amounts: { [T1]: 1000 } }),
    fee({ name: "Remedial", category_id: optional.id, category_name: "Optional", category_order: 20, optional: true, amounts: { [T1]: 1000 } }),
  ];
  return { fees, categories: [optional, compulsory] };
}

describe("the sheet", () => {
  it("has a section per heading in the school's order, a row per fee by name, and an amount (or null) in each term's column", () => {
    const { fees, categories } = liteView();
    const sheet = buildSheet([...fees].reverse(), categories, terms, groups);
    expect(sheet.sections.map((s) => s.title)).toEqual(["Compulsory", "Optional"]);
    expect(sheet.sections[0]!.rows.map((r) => r.fee.name)).toEqual(["Admission", "Coding and robotics", "Exam", "French", "Maintenance", "School fees"]);
    const maintenance = sheet.sections[0]!.rows.find((r) => r.fee.name === "Maintenance")!;
    expect(maintenance.cells).toEqual([shillings(500), null, null]);
    expect(maintenance.tags).toEqual(["Once a year"]);
    expect(sheet.sections[0]!.rows.find((r) => r.fee.name === "School fees")!.cells).toEqual([1250000, 1250000, 1250000]);
    expect(sheet.feeCount).toBe(7);
  });

  it("totals what every learner pays in compulsory every-term fees, leaving out once-a-year, new comers, optional and audience fees (15,000 here, the design's Term 2 figure)", () => {
    const { fees, categories } = liteView();
    const withBoarders = [...fees, fee({ name: "Boarding", applies_to: "boarders", category_id: "cat-c", amounts: { [T1]: 9000 } })];
    const sheet = buildSheet(withBoarders, categories, terms, groups);
    expect(sheet.everyLearner).toEqual([shillings(15000), shillings(15000), shillings(15000)]);
  });

  it("has no total for a term nothing plain is priced in", () => {
    const sheet = buildSheet([fee({ amounts: { [T1]: 100 } })], [], terms, groups);
    expect(sheet.everyLearner).toEqual([10000, null, null]);
  });

  it("puts fees with no heading under 'Other', last, and only when there are any", () => {
    const c = heading("c", "Compulsory", 10);
    const loose = fee({ name: "Loose", amounts: { [T2]: 300 } });
    const withLoose = buildSheet([loose], [c], terms, groups);
    expect(withLoose.sections.map((s) => s.title)).toEqual(["Compulsory", "Other"]);
    expect(withLoose.sections[0]!.rows).toEqual([]);
    expect(buildSheet([], [c], terms, groups).sections.map((s) => s.title)).toEqual(["Compulsory"]);
  });

  it("shows a heading that is not in use only while fees are still under it", () => {
    const gone = heading("gone", "Old", 10, false);
    expect(buildSheet([], [gone], terms, groups).sections).toEqual([]);
    const kept = buildSheet([fee({ category_id: "gone", category_name: "Old", amounts: { [T1]: 100 } })], [gone], terms, groups);
    expect(kept.sections).toHaveLength(1);
    expect(kept.sections[0]).toMatchObject({ title: "Old", inactive: true });
  });

  it("keeps a fee whose heading the list does not have, under that heading's own name", () => {
    const sheet = buildSheet([fee({ category_id: "unknown", category_name: "Late heading", amounts: { [T1]: 100 } })], [], terms, groups);
    expect(sheet.sections.map((s) => s.title)).toEqual(["Late heading"]);
  });

  it("orders headings with equal sort numbers by name", () => {
    const sheet = buildSheet([], [heading("b", "Beta", 10), heading("a", "Alpha", 10)], terms, groups);
    expect(sheet.sections.map((s) => s.title)).toEqual(["Alpha", "Beta"]);
  });
});

describe("a new fee", () => {
  const filled = (patch: Partial<ReturnType<typeof emptyFeeForm>> = {}) => ({ ...emptyFeeForm(terms), name: "School fees", amounts: { [T1]: "12,500", [T2]: "12500", [T3]: "" }, ...patch });

  it("starts empty: every term blank, billed every term, to every learner", () => {
    expect(emptyFeeForm(terms)).toEqual({
      name: "", categoryId: "", frequency: "term", appliesTo: "all", year: "", optional: false, newLearnersOnly: false, amounts: { [T1]: "", [T2]: "", [T3]: "" },
    });
  });

  it("becomes the API's input in cents, with a blank term left out", () => {
    const r = newFeeInput(filled({ categoryId: "cat-c", frequency: "year", newLearnersOnly: true }), terms);
    expect(r).toEqual({
      ok: true,
      input: {
        name: "School fees", categoryId: "cat-c", frequency: "year", newLearnersOnly: true, optional: false, appliesTo: "all", formLevel: null,
        amounts: [{ termId: T1, amountCents: 1250000 }, { termId: T2, amountCents: 1250000 }],
      },
    });
  });

  it("sends no heading as null and trims the name", () => {
    const r = newFeeInput(filled({ name: "  Diary  " }), terms);
    expect(r.ok && r.input).toMatchObject({ name: "Diary", categoryId: null });
  });

  it("aims at one year group by its number", () => {
    expect(newFeeInput(filled({ appliesTo: "form_level", year: "5" }), terms)).toMatchObject({ ok: true, input: { appliesTo: "form_level", formLevel: 5 } });
    expect(newFeeInput(filled({ appliesTo: "form_level", year: "" }), terms)).toEqual({ ok: false, errors: { year: "Pick which year group pays this fee." } });
    // a year group left behind from an earlier choice is not sent for a fee that is not aimed at one
    expect(newFeeInput(filled({ appliesTo: "boarders", year: "5" }), terms)).toMatchObject({ ok: true, input: { appliesTo: "boarders", formLevel: null } });
  });

  it("is refused, saying what to fix, without a name or without any amount", () => {
    expect(newFeeInput(filled({ name: "   " }), terms)).toEqual({ ok: false, errors: { name: "Give the fee a name." } });
    expect(newFeeInput(filled({ name: "x".repeat(121) }), terms)).toMatchObject({ ok: false, errors: { name: "Keep the name to 120 characters." } });
    expect(newFeeInput(filled({ amounts: { [T1]: "", [T2]: " ", [T3]: "" } }), terms)).toEqual({ ok: false, errors: { amounts: "Enter an amount for at least one term." } });
  });

  it("refuses cents, words, zero and amounts the API would refuse, naming the term", () => {
    expect(readAmounts({ amounts: { [T1]: "500.50" } }, terms)).toEqual({ ok: false, message: "Term 1: Enter whole shillings: cents can't be paid or recorded." });
    expect(readAmounts({ amounts: { [T1]: "", [T2]: "five" } }, terms)).toEqual({ ok: false, message: "Term 2: Enter the amount in shillings, using digits only." });
    expect(readAmounts({ amounts: { [T3]: "0" } }, terms)).toMatchObject({ ok: false, message: expect.stringContaining("Term 3: the amount must be more than 0") });
    expect(readAmounts({ amounts: { [T1]: "2000000000" } }, terms)).toEqual({ ok: false, message: "Term 1: that amount is too large." });
    expect(newFeeInput(filled({ amounts: { [T1]: "500.50" } }), terms)).toMatchObject({ ok: false, errors: { amounts: expect.stringContaining("whole shillings") } });
  });

  it("reports the name and the amounts together", () => {
    const r = newFeeInput(filled({ name: "", amounts: { [T1]: "", [T2]: "", [T3]: "" } }), terms);
    expect(r).toEqual({ ok: false, errors: { name: "Give the fee a name.", amounts: "Enter an amount for at least one term." } });
  });

  it("can fill every term with one amount", () => {
    const f = sameInEveryTerm(filled(), terms, "500");
    expect(f.amounts).toEqual({ [T1]: "500", [T2]: "500", [T3]: "500" });
    expect(f.name).toBe("School fees");
  });
});

describe("changing a fee", () => {
  const original = fee({
    name: "Exam", category_id: "cat-c", frequency: "term", amounts: { [T1]: 500, [T2]: 500 },
  });

  it("reads the fee into the form, amounts in shillings", () => {
    expect(formFromFee(original, terms)).toEqual({
      name: "Exam", categoryId: "cat-c", frequency: "term", appliesTo: "all", year: "", optional: false, newLearnersOnly: false, amounts: { [T1]: "500", [T2]: "500", [T3]: "" },
    });
    expect(formFromFee(fee({ applies_to: "form_level", form_level: 5 }), terms).year).toBe("5");
  });

  it("sends nothing when nothing changed", () => {
    expect(feeChange(original, formFromFee(original, terms), terms)).toEqual({ ok: true, change: null });
  });

  it("sends only what differs: a new name and one term's amount", () => {
    const form = { ...formFromFee(original, terms), name: " Examinations ", amounts: { [T1]: "600", [T2]: "500", [T3]: "" } };
    expect(feeChange(original, form, terms)).toEqual({ ok: true, change: { name: "Examinations", amounts: [{ termId: T1, amountCents: 60000 }] } });
  });

  it("adds an amount for a term it had none in, and archives a term that is cleared (null)", () => {
    const form = { ...formFromFee(original, terms), amounts: { [T1]: "500", [T2]: "", [T3]: "450" } };
    expect(feeChange(original, form, terms)).toEqual({
      ok: true,
      change: { amounts: [{ termId: T2, amountCents: null }, { termId: T3, amountCents: 45000 }] },
    });
  });

  it("moves a fee to another heading, or to none (null)", () => {
    expect(feeChange(original, { ...formFromFee(original, terms), categoryId: "cat-o" }, terms)).toEqual({ ok: true, change: { categoryId: "cat-o" } });
    expect(feeChange(original, { ...formFromFee(original, terms), categoryId: "" }, terms)).toEqual({ ok: true, change: { categoryId: null } });
  });

  it("changes how often it is billed, optional and new comers only", () => {
    const form = { ...formFromFee(original, terms), frequency: "year" as const, optional: true, newLearnersOnly: true };
    expect(feeChange(original, form, terms)).toEqual({ ok: true, change: { frequency: "year", optional: true, newLearnersOnly: true } });
  });

  it("sends who pays together with its year group number, or null when it stops being aimed at one year group", () => {
    const toYear = { ...formFromFee(original, terms), appliesTo: "form_level" as const, year: "5" };
    expect(feeChange(original, toYear, terms)).toEqual({ ok: true, change: { appliesTo: "form_level", formLevel: 5, educationLevel: null } });
    const aimed = fee({ applies_to: "form_level", form_level: 5, amounts: { [T1]: 100 } });
    const toAll = { ...formFromFee(aimed, terms), appliesTo: "all" as const };
    expect(feeChange(aimed, toAll, terms)).toEqual({ ok: true, change: { appliesTo: "all", formLevel: null, educationLevel: null } });
    const otherYear = { ...formFromFee(aimed, terms), year: "7" };
    expect(feeChange(aimed, otherYear, terms)).toEqual({ ok: true, change: { appliesTo: "form_level", formLevel: 7, educationLevel: null } });
  });

  it("is refused for a bad name, year group or amount, and says which", () => {
    expect(feeChange(original, { ...formFromFee(original, terms), name: "" }, terms)).toEqual({ ok: false, errors: { name: "Give the fee a name." } });
    expect(feeChange(original, { ...formFromFee(original, terms), appliesTo: "form_level", year: "" }, terms)).toEqual({ ok: false, errors: { year: "Pick which year group pays this fee." } });
    expect(feeChange(original, { ...formFromFee(original, terms), amounts: { [T1]: "1.5" } }, terms)).toMatchObject({ ok: false, errors: { amounts: expect.stringContaining("whole shillings") } });
  });

  it("notices when every term is blanked, so the screen can ask first", () => {
    const blank = { ...formFromFee(original, terms), amounts: { [T1]: "", [T2]: "", [T3]: "" } };
    expect(blanksEveryTerm(original, blank, terms)).toBe(true);
    expect(feeChange(original, blank, terms)).toEqual({ ok: true, change: { amounts: [{ termId: T1, amountCents: null }, { termId: T2, amountCents: null }] } });
    expect(blanksEveryTerm(original, formFromFee(original, terms), terms)).toBe(false);
    expect(blanksEveryTerm(fee({ amounts: {} }), blank, terms)).toBe(false);
  });
});

describe("headings", () => {
  const list = [heading("a", "Compulsory", 10), heading("b", "Optional", 20), heading("c", "Transport", 30, false), heading("d", "Uniform", 40)];

  it("offers the headings in use, 'No heading' first, and a fee's own heading even when it is not in use", () => {
    expect(categoryChoices(list, "").map((c) => c.label)).toEqual(["No heading (Other)", "Compulsory", "Optional", "Uniform"]);
    expect(categoryChoices(list, "c").map((c) => c.label)).toEqual(["No heading (Other)", "Compulsory", "Optional", "Transport (not in use)", "Uniform"]);
  });

  it("moves a heading one place and gives only the changed numbers, in tens", () => {
    expect(moveCategory(list, "b", "up")).toEqual([{ id: "b", sortOrder: 10 }, { id: "a", sortOrder: 20 }]);
    expect(moveCategory(list, "b", "down")).toEqual([{ id: "c", sortOrder: 20 }, { id: "b", sortOrder: 30 }]);
  });

  it("does nothing past either end, or for a heading that is not there", () => {
    expect(moveCategory(list, "a", "up")).toEqual([]);
    expect(moveCategory(list, "d", "down")).toEqual([]);
    expect(moveCategory(list, "zzz", "up")).toEqual([]);
  });

  it("renumbers when two headings share a number, so one can always move past the other", () => {
    const tied = [heading("a", "Alpha", 10), heading("b", "Beta", 10), heading("c", "Gamma", 10)];
    expect(moveCategory(tied, "c", "up")).toEqual([{ id: "c", sortOrder: 20 }, { id: "b", sortOrder: 30 }]);
  });

  it("checks a heading's name: needed, not too long, and not another heading's (ignoring case and spaces)", () => {
    expect(checkCategoryName("  Optional  ", [])).toEqual({ ok: true, name: "Optional" });
    expect(checkCategoryName("   ", [])).toEqual({ ok: false, message: "Give the heading a name." });
    expect(checkCategoryName("x".repeat(81), [])).toEqual({ ok: false, message: "Keep the name to 80 characters." });
    expect(checkCategoryName(" compulsory ", list)).toEqual({ ok: false, message: "There is already a heading with that name." });
    // renaming a heading to its own name (or its own name in another case) is not a clash with itself
    expect(checkCategoryName("COMPULSORY", list, "a")).toEqual({ ok: true, name: "COMPULSORY" });
  });
});

describe("the sheet on screen", () => {
  const draw = (fees: ApiFee[], categories: ApiFeeCategory[]) =>
    renderToStaticMarkup(createElement(FeeSheet, {
      sheet: buildSheet(fees, categories, terms, groups), money, onEdit: () => {}, onArchive: () => {}, onAdd: () => {},
    }));

  it("has a column per term, a heading row per section, and each fee's amounts, 'not billed' and tags", () => {
    const { fees, categories } = liteView();
    const out = draw(fees, categories);
    for (const t of ["Term 1", "Term 2", "Term 3"]) expect(out).toContain(`>${t}</th>`);
    const body = text(out);
    expect(body).toContain("Compulsory");
    expect(body).toContain("Optional");
    expect(body).toContain("School fees");
    expect(body).toContain("KSh 12,500");
    expect(body).toContain("Once a year");
    expect(body).toContain("New comers only");
    expect(out).toContain('aria-label="Not billed"');
    // headings come in order: Compulsory before Optional, and a fee sits under its own heading
    expect(out.indexOf('aria-label="Compulsory"')).toBeLessThan(out.indexOf('aria-label="Optional"'));
    expect(out.indexOf("Remedial")).toBeGreaterThan(out.indexOf('aria-label="Optional"'));
  });

  it("totals the every-term compulsory fees and says a payment settles an invoice, not a line", () => {
    const { fees, categories } = liteView();
    const body = text(draw(fees, categories));
    expect(body).toContain("Compulsory every-term fees for every learner");
    expect(body).toContain("KSh 15,000");
    expect(body).toContain(PAID_NOTE);
    expect(PAID_NOTE).toMatch(/payment settles an invoice, not a single fee line/);
  });

  it("has an Edit, an Archive and an Add fee for each, named for the fee or heading", () => {
    const out = draw([fee({ name: "Diary", category_id: "c", category_name: "Compulsory", amounts: { [T1]: 500 } })], [heading("c", "Compulsory", 10)]);
    expect(out).toContain('aria-label="Edit Diary"');
    expect(out).toContain('aria-label="Archive Diary"');
    expect(out).toContain('aria-label="Add a fee under Compulsory"');
  });

  it("offers no Add fee under a heading that is not in use, and marks it", () => {
    const out = draw([fee({ name: "Old fee", category_id: "gone", category_name: "Old", amounts: { [T1]: 100 } })], [heading("gone", "Old", 10, false)]);
    expect(out).not.toContain("Add a fee under Old");
    expect(text(out)).toContain("(not in use)");
  });

  it("says a heading has no fees yet, and shows neither totals nor the note when there is no fee at all", () => {
    const out = draw([], [heading("c", "Compulsory", 10)]);
    expect(text(out)).toContain("No fees under this heading yet.");
    expect(text(out)).not.toContain(PAID_NOTE);
    expect(text(out)).not.toContain("every-term fees for every learner");
  });
});

describe("transport fees", () => {
  const transport = (over: Partial<ApiFee> & { amounts?: Record<string, number> } = {}) =>
    fee({ name: "Transport", source: "transport", unit_period: "term", unit_count: 1, amounts: { [T1]: 0, [T2]: 0, [T3]: 0 }, ...over });

  it("tags a transport fee with what one bill covers, and leaves every other fee's tags alone", () => {
    expect(transportTags({ unit_period: "term", unit_count: 1 })).toEqual(["Transport", "Per term"]);
    expect(transportTags({ unit_period: "month", unit_count: 1 })).toEqual(["Transport", "Per month"]);
    expect(transportTags({ unit_period: "month", unit_count: 3 })).toEqual(["Transport", "3 months"]);
    const sheet = buildSheet([transport({ unit_period: "month", unit_count: 3, frequency: "year" })], [], terms, groups);
    expect(sheet.sections[0]!.rows[0]!.tags).toEqual(["Transport", "3 months", "Once a year"]);
    expect(buildSheet([fee({ name: "Exam" })], [], terms, groups).sections[0]!.rows[0]!.tags).toEqual([]);
  });

  it("marks the row as priced by band and keeps it out of the every-learner total, which then stays blank when it is all there is", () => {
    const sheet = buildSheet([fee({ name: "School fees", amounts: { [T1]: 15000 } }), transport()], [], terms, groups);
    expect(sheet.sections[0]!.rows.map((r) => [r.fee.name, r.pricedByBand])).toEqual([["School fees", false], ["Transport", true]]);
    expect(sheet.everyLearner).toEqual([shillings(15000), null, null]);
    expect(sheet.transportFees).toBe(1);
    expect(buildSheet([transport()], [], terms, groups).everyLearner).toEqual([null, null, null]);
    expect(buildSheet([fee()], [], terms, groups).transportFees).toBe(0);
  });

  it("draws 'Priced by route band' in the cells where it is billed, a dash where it is not, and never a zero amount", () => {
    const sheet = buildSheet([transport({ amounts: { [T1]: 0, [T3]: 0 } })], [], terms, groups);
    const out = renderToStaticMarkup(createElement(FeeSheet, { sheet, money: (c: number) => `KES ${c / 100}`, onEdit: () => {}, onArchive: () => {}, onAdd: () => {} }));
    expect(out.match(new RegExp(PRICED_BY_BAND, "g"))).toHaveLength(2);
    expect(out).not.toContain("KES 0");
    expect(out).toContain('aria-label="Not billed"');
    // the markup writes an apostrophe as &#x27;
    const escaped = TRANSPORT_TOTAL_NOTE.replace(/'/g, "&#x27;");
    expect(out).toContain(escaped);
    expect(renderToStaticMarkup(createElement(FeeSheet, { sheet: buildSheet([fee()], [], terms, groups), money: () => "x", onEdit: () => {}, onArchive: () => {}, onAdd: () => {} }))).not.toContain(escaped);
  });

  it("starts a transport fee billed in every term, per term, and never optional", () => {
    const form = withKind({ ...emptyFeeForm(terms), name: "Bus", optional: true }, "transport", terms);
    expect(isTransportForm(form)).toBe(true);
    expect(form).toMatchObject({ kind: "transport", optional: false, unitPeriod: "term", unitCount: "1", billedTerms: { [T1]: true, [T2]: true, [T3]: true } });
    expect(isTransportForm(withKind(form, "fixed", terms))).toBe(false);
  });

  it("becomes the API's input: source transport, amount 0 in each term ticked, the unit as chosen", () => {
    const form = { ...withKind({ ...emptyFeeForm(terms), name: " Bus ", categoryId: "cat-t" }, "transport", terms), billedTerms: { [T1]: true, [T2]: false, [T3]: true } };
    expect(newFeeInput(form, terms)).toEqual({
      ok: true,
      input: {
        name: "Bus", categoryId: "cat-t", frequency: "term", newLearnersOnly: false, optional: false, appliesTo: "all", formLevel: null,
        source: "transport", unitPeriod: "term", unitCount: 1, amounts: [{ termId: T1, amountCents: 0 }, { termId: T3, amountCents: 0 }],
      },
    });
    const monthly = { ...form, unitPeriod: "month" as const, unitCount: " 3 " };
    expect(newFeeInput(monthly, terms)).toMatchObject({ ok: true, input: { unitPeriod: "month", unitCount: 3 } });
  });

  it("sends one unit for a per-term fee whatever the months box says, and checks months 1 to 12", () => {
    expect(readUnit({ unitPeriod: "term", unitCount: "9" })).toEqual({ ok: true, unitPeriod: "term", unitCount: 1 });
    expect(readUnit({ unitPeriod: "month", unitCount: "12" })).toEqual({ ok: true, unitPeriod: "month", unitCount: 12 });
    for (const bad of ["", "0", "13", "2.5", "x", "-1"]) {
      expect(readUnit({ unitPeriod: "month", unitCount: bad })).toEqual({ ok: false, message: "Enter how many months one bill covers, from 1 to 12." });
    }
    const form = { ...withKind({ ...emptyFeeForm(terms), name: "Bus" }, "transport", terms), unitPeriod: "month" as const, unitCount: "13" };
    expect(newFeeInput(form, terms)).toEqual({ ok: false, errors: { unitCount: "Enter how many months one bill covers, from 1 to 12." } });
  });

  it("needs a name and at least one term, and types no amount", () => {
    const none = { ...withKind({ ...emptyFeeForm(terms), name: "Bus" }, "transport", terms), billedTerms: { [T1]: false, [T2]: false, [T3]: false } };
    expect(newFeeInput(none, terms)).toEqual({ ok: false, errors: { amounts: "Tick at least one term the fee is billed in." } });
    expect(newFeeInput(withKind(emptyFeeForm(terms), "transport", terms), terms)).toEqual({ ok: false, errors: { name: "Give the fee a name." } });
  });

  it("leaves a fixed fee exactly as it was: no kind, no unit, no source in what is sent", () => {
    const form = { ...emptyFeeForm(terms), name: "School fees", amounts: { [T1]: "12,500", [T2]: "", [T3]: "" } };
    const made = newFeeInput(form, terms);
    expect(made.ok && Object.keys(made.input).sort()).toEqual(["amounts", "appliesTo", "categoryId", "formLevel", "frequency", "name", "newLearnersOnly", "optional"]);
  });

  describe("changing one", () => {
    const original = transport({ amounts: { [T1]: 0, [T2]: 0 } });

    it("reads it into the form with its unit and terms, and sends nothing when nothing changed", () => {
      const form = formFromFee(original, terms);
      expect(form).toMatchObject({ kind: "transport", unitPeriod: "term", unitCount: "1", billedTerms: { [T1]: true, [T2]: true, [T3]: false } });
      expect(feeChange(original, form, terms)).toEqual({ ok: true, change: null });
    });

    it("sends the unit when it changes, never the optional flag, and nothing about the amounts", () => {
      const form = { ...formFromFee(original, terms), unitPeriod: "month" as const, unitCount: "3" };
      expect(feeChange(original, form, terms)).toEqual({ ok: true, change: { unitPeriod: "month", unitCount: 3 } });
      const monthly = transport({ unit_period: "month", unit_count: 3, amounts: { [T1]: 0 } });
      expect(feeChange(monthly, { ...formFromFee(monthly, terms), unitPeriod: "term" }, terms)).toEqual({ ok: true, change: { unitPeriod: "term", unitCount: 1 } });
    });

    it("sends a term newly ticked as 0 and a term unticked as null, which archives it", () => {
      const form = { ...formFromFee(original, terms), billedTerms: { [T1]: true, [T2]: false, [T3]: true } };
      expect(feeChange(original, form, terms)).toEqual({ ok: true, change: { amounts: [{ termId: T2, amountCents: null }, { termId: T3, amountCents: 0 }] } });
    });

    it("warns when every term is unticked", () => {
      const none = { ...formFromFee(original, terms), billedTerms: { [T1]: false, [T2]: false, [T3]: false } };
      expect(blanksEveryTerm(original, none, terms)).toBe(true);
      expect(blanksEveryTerm(original, formFromFee(original, terms), terms)).toBe(false);
    });

    it("still checks the name, and the months", () => {
      expect(feeChange(original, { ...formFromFee(original, terms), name: "" }, terms)).toEqual({ ok: false, errors: { name: "Give the fee a name." } });
      expect(feeChange(original, { ...formFromFee(original, terms), unitPeriod: "month", unitCount: "0" }, terms)).toEqual({
        ok: false, errors: { unitCount: "Enter how many months one bill covers, from 1 to 12." },
      });
    });
  });
});

describe("activity fees", () => {
  const activity = (over: Partial<ApiFee> & { amounts?: Record<string, number> } = {}) =>
    fee({ name: "Activity fee", source: "activity", amounts: { [T1]: 1500, [T2]: 1500, [T3]: 1500 }, ...over });
  const draw = (fees: ApiFee[]) =>
    renderToStaticMarkup(createElement(FeeSheet, { sheet: buildSheet(fees, [], terms, groups), money: (c: number) => `KES ${c / 100}`, onEdit: () => {}, onArchive: () => {}, onAdd: () => {} }));

  it("tags an activity fee 'Activity' and says it is billed to members of its activities, and leaves every other fee's tags and hint alone", () => {
    const sheet = buildSheet([fee({ name: "Exam" }), activity(), activity({ name: "Clubs", frequency: "year" })], [], terms, groups);
    const [act, clubs, exam] = sheet.sections[0]!.rows;
    expect(act!.fee.name).toBe("Activity fee");
    expect(act!.tags).toEqual(["Activity"]);
    expect(act!.hint).toBe(ACTIVITY_ROW_HINT);
    expect(ACTIVITY_ROW_HINT.toLowerCase()).toBe("billed to members of its activities");
    // its amounts are real (the default price), shown as money: it is not priced by band
    expect(act!.pricedByBand).toBe(false);
    expect(act!.cells).toEqual([shillings(1500), shillings(1500), shillings(1500)]);
    expect(clubs!.tags).toEqual(["Activity", "Once a year"]);
    expect(exam!.tags).toEqual([]);
    expect(exam!.hint).toBeNull();
  });

  it("keeps an activity fee out of the every-learner total, which stays blank when it is all there is", () => {
    const sheet = buildSheet([fee({ name: "School fees", amounts: { [T1]: 15000 } }), activity()], [], terms, groups);
    expect(sheet.everyLearner).toEqual([shillings(15000), null, null]);
    expect(sheet.activityFees).toBe(1);
    expect(sheet.transportFees).toBe(0);
    expect(buildSheet([activity()], [], terms, groups).everyLearner).toEqual([null, null, null]);
    expect(buildSheet([fee()], [], terms, groups).activityFees).toBe(0);
  });

  it("draws the tag, the hint under the name, the amounts as money, and the total's note only when there is an activity fee", () => {
    const out = draw([activity({ amounts: { [T1]: 1500 } })]);
    expect(text(out)).toContain("Activity fee Activity Every learner Billed to members of its activities");
    expect(out).toContain("KES 1500");
    expect(out).not.toContain(PRICED_BY_BAND);
    expect(text(out)).toContain(ACTIVITY_TOTAL_NOTE);
    expect(text(draw([fee()]))).not.toContain(ACTIVITY_TOTAL_NOTE);
    expect(text(draw([fee()]))).not.toContain(ACTIVITY_ROW_HINT);
  });

  it("starts an activity fee never optional, keeps the amounts typed, and going back to a fixed fee leaves them", () => {
    const typed = { ...emptyFeeForm(terms), name: "Activity fee", optional: true, amounts: { [T1]: "1,500", [T2]: "", [T3]: "" } };
    const form = withKind(typed, "activity", terms);
    expect(isActivityForm(form)).toBe(true);
    expect(isTransportForm(form)).toBe(false);
    expect(form).toMatchObject({ kind: "activity", optional: false, amounts: typed.amounts });
    // no transport ticks or unit are added to an activity form
    expect(form.billedTerms).toBeUndefined();
    expect(form.unitPeriod).toBeUndefined();
    const back = withKind(form, "fixed", terms);
    expect(isActivityForm(back)).toBe(false);
    expect(back.amounts).toEqual(typed.amounts);
  });

  it("becomes the API's input: source activity, never optional, the amounts typed per term as the default price, one term (no unit sent)", () => {
    const form = withKind({ ...emptyFeeForm(terms), name: " Activity fee ", categoryId: "cat-a", amounts: { [T1]: "1,500", [T2]: "1500", [T3]: "" } }, "activity", terms);
    const input = {
      name: "Activity fee", categoryId: "cat-a", frequency: "term", newLearnersOnly: false, optional: false, appliesTo: "all", formLevel: null,
      source: "activity", amounts: [{ termId: T1, amountCents: 150000 }, { termId: T2, amountCents: 150000 }],
    };
    expect(newFeeInput(form, terms)).toEqual({ ok: true, input });
    const made = newFeeInput(form, terms);
    expect(made.ok && Object.keys(made.input).sort()).toEqual(["amounts", "appliesTo", "categoryId", "formLevel", "frequency", "name", "newLearnersOnly", "optional", "source"]);
    // a ticked Optional left over on the form is never sent for an activity fee
    expect(newFeeInput({ ...form, optional: true }, terms)).toMatchObject({ ok: true, input: { optional: false, source: "activity" } });
    // aimed at one year group like any fee
    expect(newFeeInput({ ...form, appliesTo: "form_level", year: "5" }, terms)).toMatchObject({ ok: true, input: { appliesTo: "form_level", formLevel: 5, source: "activity" } });
  });

  it("needs a name and a real amount (above zero, whole shillings) in at least one term, as a fixed fee does", () => {
    const base = withKind({ ...emptyFeeForm(terms), name: "Clubs" }, "activity", terms);
    expect(newFeeInput(base, terms)).toEqual({ ok: false, errors: { amounts: "Enter an amount for at least one term." } });
    expect(newFeeInput({ ...base, amounts: { [T1]: "0" } }, terms)).toMatchObject({ ok: false, errors: { amounts: expect.stringContaining("Term 1: the amount must be more than 0") } });
    expect(newFeeInput({ ...base, amounts: { [T2]: "1500.50" } }, terms)).toMatchObject({ ok: false, errors: { amounts: expect.stringContaining("whole shillings") } });
    expect(newFeeInput({ ...withKind(emptyFeeForm(terms), "activity", terms), amounts: { [T1]: "1500" } }, terms)).toEqual({ ok: false, errors: { name: "Give the fee a name." } });
  });

  it("leaves a fixed fee exactly as it was after the kind has been switched to Activity and back", () => {
    const form = withKind(withKind({ ...emptyFeeForm(terms), name: "School fees", amounts: { [T1]: "12,500", [T2]: "", [T3]: "" } }, "activity", terms), "fixed", terms);
    const made = newFeeInput(form, terms);
    expect(made.ok && Object.keys(made.input).sort()).toEqual(["amounts", "appliesTo", "categoryId", "formLevel", "frequency", "name", "newLearnersOnly", "optional"]);
  });

  describe("changing one", () => {
    const original = activity({ amounts: { [T1]: 1500, [T2]: 1500 } });

    it("reads it into the form as an activity fee with its amounts in shillings, and sends nothing when nothing changed", () => {
      const form = formFromFee(original, terms);
      expect(form).toMatchObject({ kind: "activity", optional: false, amounts: { [T1]: "1500", [T2]: "1500", [T3]: "" } });
      expect(isActivityForm(form)).toBe(true);
      expect(feeChange(original, form, terms)).toEqual({ ok: true, change: null });
    });

    it("sends only what differs, like a fixed fee, and never the source or the optional flag", () => {
      const form = { ...formFromFee(original, terms), name: " Clubs ", optional: true, amounts: { [T1]: "2000", [T2]: "1500", [T3]: "" } };
      expect(feeChange(original, form, terms)).toEqual({ ok: true, change: { name: "Clubs", amounts: [{ termId: T1, amountCents: 200000 }] } });
      expect(feeChange(original, { ...formFromFee(original, terms), optional: true }, terms)).toEqual({ ok: true, change: null });
    });

    it("archives a term that is cleared (null), adds a term that is filled, and warns when every term is blank", () => {
      const form = { ...formFromFee(original, terms), amounts: { [T1]: "1500", [T2]: "", [T3]: "1800" } };
      expect(feeChange(original, form, terms)).toEqual({ ok: true, change: { amounts: [{ termId: T2, amountCents: null }, { termId: T3, amountCents: 180000 }] } });
      const blank = { ...formFromFee(original, terms), amounts: { [T1]: "", [T2]: "", [T3]: "" } };
      expect(blanksEveryTerm(original, blank, terms)).toBe(true);
      expect(blanksEveryTerm(original, formFromFee(original, terms), terms)).toBe(false);
    });

    it("still refuses a zero or cents amount, and a missing name", () => {
      expect(feeChange(original, { ...formFromFee(original, terms), amounts: { [T1]: "0" } }, terms)).toMatchObject({ ok: false, errors: { amounts: expect.stringContaining("more than 0") } });
      expect(feeChange(original, { ...formFromFee(original, terms), amounts: { [T1]: "1.5" } }, terms)).toMatchObject({ ok: false, errors: { amounts: expect.stringContaining("whole shillings") } });
      expect(feeChange(original, { ...formFromFee(original, terms), name: "" }, terms)).toEqual({ ok: false, errors: { name: "Give the fee a name." } });
    });
  });
});

// ---------------------------------------------------------------- a fee names a level as well as a year number (migration 187)

/** The year groups of a school with Playgroup, PP1 and Grade 1 (all year 1) and a Form 1 class, as the Add fee form offers them. */
const NURSERY_AND_FORMS: YearGroup[] = [
  { key: "primary:1", level: "primary", year: 1 }, { key: "secondary:1", level: "secondary", year: 1 }, { key: "playgroup:1", level: "playgroup", year: 1 },
  { key: "pre_primary:1", level: "pre_primary", year: 1 }, { key: "pre_primary:2", level: "pre_primary", year: 2 },
];

describe("year groups by level", () => {
  it("offers every year group by its own name, youngest first, even where several share a number", () => {
    expect(yearChoices(NURSERY_AND_FORMS).map((c) => [c.value, c.label])).toEqual([
      ["playgroup:1", "Playgroup"], ["pre_primary:1", "PP1"], ["pre_primary:2", "PP2"], ["primary:1", "Grade 1"], ["secondary:1", "Form 1"],
    ]);
  });

  it("reads a year group value: a level and year, or a bare number for every class at that year number; anything else is nothing", () => {
    expect(readYearChoice("primary:1")).toEqual({ formLevel: 1, educationLevel: "primary" });
    expect(readYearChoice("senior_school:12")).toEqual({ formLevel: 12, educationLevel: "senior_school" });
    expect(readYearChoice("4")).toEqual({ formLevel: 4, educationLevel: null });
    for (const bad of ["", "0", "13", "primary:7", "playgroup:2", "pre_primary:3", "secondary:5", "kindergarten:1", "primary:", ":1", "1.5", "x"]) expect(readYearChoice(bad), bad).toBeNull();
    expect(yearValueOf(1, "primary")).toBe("primary:1");
    expect(yearValueOf(1, null)).toBe("1");
    expect(yearValueOf(1, undefined)).toBe("1");
  });

  it("says who a fee is for by year group when it names a level, and by number (every level) when it does not", () => {
    expect(audienceLabel({ applies_to: "form_level", form_level: 1, education_level: "primary" }, NURSERY_AND_FORMS)).toBe("Grade 1 only");
    expect(audienceLabel({ applies_to: "form_level", form_level: 1, education_level: "playgroup" }, NURSERY_AND_FORMS)).toBe("Playgroup only");
    expect(audienceLabel({ applies_to: "form_level", form_level: 1, education_level: null }, NURSERY_AND_FORMS)).toBe("Playgroup / PP1 / Grade 1 / Form 1 only");
    expect(audienceLabel({ applies_to: "form_level", form_level: 1 }, NURSERY_AND_FORMS)).toBe("Playgroup / PP1 / Grade 1 / Form 1 only");
    // a level the school has no class at any more is still named
    expect(audienceLabel({ applies_to: "form_level", form_level: 3, education_level: "primary" }, [])).toBe("Grade 3 only");
  });

  it("changing a fee: the select offers the school's year groups, and a fee with no level keeps 'every class at that year number' as its own choice", () => {
    expect(yearSelectOptions(NURSERY_AND_FORMS, "primary:1").map((o) => o.value)).toEqual(["playgroup:1", "pre_primary:1", "pre_primary:2", "primary:1", "secondary:1"]);
    const legacy = yearSelectOptions(NURSERY_AND_FORMS, "1");
    expect(legacy[0]).toEqual({ value: "1", label: "Every class at year 1 (Playgroup / PP1 / Grade 1 / Form 1)" });
    expect(legacy).toHaveLength(6);
    // a number the school has no class at, and a year group it has no class at: kept so nothing moves silently
    expect(yearSelectOptions(NURSERY_AND_FORMS, "9")[0]).toEqual({ value: "9", label: "Every class at year 9" });
    expect(yearSelectOptions(NURSERY_AND_FORMS, "primary:3").at(-1)).toEqual({ value: "primary:3", label: "Grade 3" });
    expect(yearSelectOptions(NURSERY_AND_FORMS, "")).toHaveLength(5);
  });
});

describe("a new fee for several year groups", () => {
  const filled = (patch: Partial<ReturnType<typeof emptyFeeForm>> = {}) => ({ ...emptyFeeForm(terms), name: "Levy", appliesTo: "form_level" as const, amounts: { [T1]: "1,000", [T2]: "1000", [T3]: "" }, ...patch });

  it("makes one fee per ticked year group, youngest first, each naming its own level and year and the same name and amounts", () => {
    const r = newFeeInputs(filled({ categoryId: "cat-c" }), ["secondary:1", "primary:1", "playgroup:1", "pre_primary:2"], terms);
    expect(r.ok && r.inputs.map((i) => [i.educationLevel, i.formLevel])).toEqual([["playgroup", 1], ["pre_primary", 2], ["primary", 1], ["secondary", 1]]);
    if (!r.ok) throw new Error("expected inputs");
    for (const i of r.inputs) {
      expect(i).toMatchObject({ name: "Levy", categoryId: "cat-c", appliesTo: "form_level", amounts: [{ termId: T1, amountCents: 100000 }, { termId: T2, amountCents: 100000 }] });
    }
  });

  it("counts a year group once however often it is ticked", () => {
    const r = newFeeInputs(filled(), ["primary:1", "primary:1"], terms);
    expect(r.ok && r.inputs).toHaveLength(1);
  });

  it("is one fee, sent as it always was, when it is not aimed at year groups; the ticks are left behind", () => {
    const r = newFeeInputs(filled({ appliesTo: "all" }), ["primary:1", "primary:2"], terms);
    expect(r).toEqual({ ok: true, inputs: [expect.objectContaining({ appliesTo: "all", formLevel: null })] });
    expect(r.ok && "educationLevel" in r.inputs[0]!).toBe(false);
  });

  it("sends a bare year number with no level (every class at that number), as a fee made before levels", () => {
    const r = newFeeInputs(filled(), ["4"], terms);
    expect(r.ok && r.inputs[0]).toMatchObject({ appliesTo: "form_level", formLevel: 4 });
    expect(r.ok && "educationLevel" in r.inputs[0]!).toBe(false);
  });

  it("asks for a year group when none is ticked, and says what else is wrong in the same breath", () => {
    expect(newFeeInputs(filled(), [], terms)).toEqual({ ok: false, errors: { year: "Pick which year group pays this fee." } });
    expect(newFeeInputs(filled({ name: "", amounts: { [T1]: "" } }), [], terms)).toEqual({
      ok: false, errors: { name: "Give the fee a name.", amounts: "Enter an amount for at least one term.", year: "Pick which year group pays this fee." },
    });
    expect(newFeeInputs(filled(), ["primary:9"], terms)).toMatchObject({ ok: false, errors: { year: "Pick which year group pays this fee." } });
  });

  it("is refused once, whatever the number of year groups, when the name or the amounts are wrong", () => {
    expect(newFeeInputs(filled({ name: "  " }), ["primary:1", "primary:2"], terms)).toEqual({ ok: false, errors: { name: "Give the fee a name." } });
    expect(newFeeInputs(filled({ amounts: { [T1]: "", [T2]: "", [T3]: "" } }), ["primary:1", "primary:2"], terms)).toEqual({ ok: false, errors: { amounts: "Enter an amount for at least one term." } });
  });

  it("makes a transport or activity fee per year group too, keeping its kind", () => {
    const bus = { ...withKind({ ...emptyFeeForm(terms), name: "Bus", appliesTo: "form_level" as const }, "transport", terms) };
    const r = newFeeInputs(bus, ["primary:1", "primary:2"], terms);
    expect(r.ok && r.inputs.map((i) => [i.source, i.educationLevel, i.formLevel])).toEqual([["transport", "primary", 1], ["transport", "primary", 2]]);
  });
});

describe("adding the fees one after another", () => {
  const inputs = [
    { name: "Levy", appliesTo: "form_level" as const, formLevel: 1, educationLevel: "playgroup" as const, amounts: [] },
    { name: "Levy", appliesTo: "form_level" as const, formLevel: 1, educationLevel: "primary" as const, amounts: [] },
    { name: "Levy", appliesTo: "form_level" as const, formLevel: 2, educationLevel: "primary" as const, amounts: [] },
  ];

  it("adds every fee and says so by year group", async () => {
    const made: string[] = [];
    const outcome = await createFees(inputs, async (i) => { made.push(`${i.educationLevel}:${i.formLevel}`); }, () => "never");
    expect(made).toEqual(["playgroup:1", "primary:1", "primary:2"]);
    expect(outcome.failed).toEqual([]);
    expect(addedMessage(outcome.added, NURSERY_AND_FORMS)).toBe("Levy added for Playgroup, Grade 1 and Grade 2.");
    expect(addedMessage([inputs[1]!], NURSERY_AND_FORMS)).toBe("Levy added.");
    expect(addedMessage([{ name: "Diary", appliesTo: "all", amounts: [] }], [])).toBe("Diary added.");
  });

  it("goes on past a fee the API refuses, and hands back exactly the ones that did not go in, with the API's words", async () => {
    const outcome = await createFees(inputs, async (i) => { if (i.educationLevel === "primary" && i.formLevel === 1) throw new Error("A fee with that name already exists"); }, (e) => (e as Error).message);
    expect(outcome.added.map((i) => i.educationLevel)).toEqual(["playgroup", "primary"]);
    expect(outcome.failed.map((f) => [f.input.educationLevel, f.input.formLevel, f.message])).toEqual([["primary", 1, "A fee with that name already exists"]]);
    expect(partlyAddedMessage(outcome, NURSERY_AND_FORMS)).toBe(
      "Added for Playgroup and Grade 2. Could not add it for Grade 1: A fee with that name already exists Those are still ticked: fix the problem and add again.",
    );
  });

  it("names the year groups when none went in, and keeps to the API's own words for a fee that is not aimed at a year group", async () => {
    const none = await createFees(inputs.slice(0, 2), async () => { throw new Error("Not allowed"); }, (e) => (e as Error).message);
    expect(none.added).toEqual([]);
    expect(partlyAddedMessage(none, NURSERY_AND_FORMS)).toBe("Could not add the fee for Playgroup and Grade 1: Not allowed");
    const plain = await createFees([{ name: "Diary", appliesTo: "all", amounts: [] }], async () => { throw new Error("Not allowed"); }, (e) => (e as Error).message);
    expect(partlyAddedMessage(plain, [])).toBe("Not allowed");
  });
});

describe("changing a fee that names a level", () => {
  const grade1 = () => fee({ name: "Levy", applies_to: "form_level", form_level: 1, education_level: "primary", amounts: { [T1]: 100 } });

  it("reads the fee's year group into the form, and a fee with no level as a bare number", () => {
    expect(formFromFee(grade1(), terms).year).toBe("primary:1");
    expect(formFromFee(fee({ applies_to: "form_level", form_level: 1, education_level: null }), terms).year).toBe("1");
    expect(formFromFee(fee({ applies_to: "form_level", form_level: 1 }), terms).year).toBe("1");
  });

  it("sends nothing when the form is saved as it was, with or without a level", () => {
    const named = grade1();
    expect(feeChange(named, formFromFee(named, terms), terms)).toEqual({ ok: true, change: null });
    const bare = fee({ applies_to: "form_level", form_level: 1, amounts: { [T1]: 100 } });
    expect(feeChange(bare, formFromFee(bare, terms), terms)).toEqual({ ok: true, change: null });
  });

  it("sends the level with the year when another year group is picked, null when the fee stops being for one", () => {
    const named = grade1();
    expect(feeChange(named, { ...formFromFee(named, terms), year: "pre_primary:2" }, terms)).toEqual({ ok: true, change: { appliesTo: "form_level", formLevel: 2, educationLevel: "pre_primary" } });
    expect(feeChange(named, { ...formFromFee(named, terms), appliesTo: "boarders" }, terms)).toEqual({ ok: true, change: { appliesTo: "boarders", formLevel: null, educationLevel: null } });
  });

  it("narrows a fee that reached every class at a year number to one year group, and widens it back, only when asked", () => {
    const bare = fee({ applies_to: "form_level", form_level: 1, amounts: { [T1]: 100 } });
    expect(feeChange(bare, { ...formFromFee(bare, terms), year: "primary:1" }, terms)).toEqual({ ok: true, change: { appliesTo: "form_level", formLevel: 1, educationLevel: "primary" } });
    const named = grade1();
    expect(feeChange(named, { ...formFromFee(named, terms), year: "1" }, terms)).toEqual({ ok: true, change: { appliesTo: "form_level", formLevel: 1, educationLevel: null } });
  });

  it("a rename or an amount does not touch who pays", () => {
    const named = grade1();
    const r = feeChange(named, { ...formFromFee(named, terms), name: "Grade 1 levy", amounts: { [T1]: "150" } }, terms);
    expect(r).toEqual({ ok: true, change: { name: "Grade 1 levy", amounts: [{ termId: T1, amountCents: 15000 }] } });
  });

  it("refuses a year group value it cannot read", () => {
    const named = grade1();
    expect(feeChange(named, { ...formFromFee(named, terms), year: "primary:9" }, terms)).toEqual({ ok: false, errors: { year: "Pick which year group pays this fee." } });
  });
});

describe("the sheet with a fee per year group", () => {
  it("shows each fee's year group by name and lists fees of one name youngest year group first", () => {
    const levy = (level: ApiFee["education_level"], year: number, id: string) => fee({ id, name: "Levy", applies_to: "form_level", form_level: year, education_level: level, amounts: { [T1]: 100 } });
    const fees = [levy("primary", 2, "z"), levy("primary", 1, "y"), levy("playgroup", 1, "x"), levy(null, 1, "w"), fee({ id: "v", name: "Levy", amounts: { [T1]: 5 } })];
    const sheet = buildSheet(fees, [], terms, NURSERY_AND_FORMS);
    expect(sheet.sections[0]!.rows.map((r) => r.audience)).toEqual(["Every learner", "Playgroup only", "Grade 1 only", "Grade 2 only", "Playgroup / PP1 / Grade 1 / Form 1 only"]);
  });
});

describe("a fee for one learner, and one-off fees", () => {
  const AMINA = "10000001-1111-4111-8111-111111111111", BRIAN = "10000002-1111-4111-8111-111111111111";
  const filled = (patch: Partial<ReturnType<typeof emptyFeeForm>> = {}) => ({ ...emptyFeeForm(terms), name: "Remedial maths", amounts: { [T1]: "3,000", [T2]: "", [T3]: "" }, ...patch });
  const forAmina = (over: Partial<ApiFee> & { amounts?: Record<string, number> } = {}) =>
    fee({ name: "Remedial maths", applies_to: "learner", learner_id: AMINA, learner_name: "Amina Otieno", learner_admission_no: "1042", frequency: "one_off", amounts: { [T1]: 3_000 }, ...over });

  it("offers One-off beside every term and once a year, and a custom fee for one learner", () => {
    expect(FREQUENCY_OPTIONS.map((o) => [o.value, o.label])).toEqual([["term", "Every term"], ["year", "Once a year"], ["one_off", "One-off"]]);
    expect(AUDIENCE_OPTIONS.map((o) => o.value)).toContain("learner");
    expect(KIND_OPTIONS.map((o) => [o.value, o.label])).toContainEqual(["custom", "Custom fee (one learner)"]);
  });

  it("offers One learner only for a fee with an amount: never for transport or an activity, new or existing", () => {
    const values = (o: { value: string }[]) => o.map((x) => x.value);
    expect(values(audienceOptions({}, null))).toContain("learner");
    expect(values(audienceOptions({ kind: "fixed" }, null))).toContain("learner");
    expect(values(audienceOptions({ kind: "custom" }, null))).toContain("learner");
    expect(values(audienceOptions({ kind: "transport" }, null))).not.toContain("learner");
    expect(values(audienceOptions({ kind: "activity" }, null))).not.toContain("learner");
    expect(values(audienceOptions({}, fee()))).toContain("learner");
    expect(values(audienceOptions({}, fee({ source: "activity" })))).not.toContain("learner");
    expect(values(audienceOptions({ kind: "transport" }, fee({ source: "transport" })))).toEqual(["all", "boarders", "day", "form_level"]);
  });

  it("aims a custom fee at one learner and never makes it optional; another kind of fee goes back to every learner", () => {
    const custom = withKind({ ...filled(), optional: true }, "custom", terms);
    expect(custom).toMatchObject({ kind: "custom", appliesTo: "learner", optional: false });
    expect(isCustomLearnerForm(custom)).toBe(true);
    expect(withKind(custom, "fixed", terms)).toMatchObject({ kind: "fixed", appliesTo: "all" });
    expect(withKind(custom, "activity", terms)).toMatchObject({ kind: "activity", appliesTo: "all" });
    expect(withKind(custom, "transport", terms)).toMatchObject({ kind: "transport", appliesTo: "all" });
    // a fee aimed at a year group keeps it when the kind changes
    expect(withKind(filled({ appliesTo: "form_level", year: "5" }), "fixed", terms)).toMatchObject({ appliesTo: "form_level", year: "5" });
    expect(isCustomLearnerForm(filled())).toBe(false);
  });

  it("is refused until a learner is picked, then sent with the learner, one-off and never optional", () => {
    expect(newFeeInput(filled({ appliesTo: "learner" }), terms)).toEqual({ ok: false, errors: { learner: "Pick which learner pays this fee." } });
    expect(newFeeInput(filled({ appliesTo: "learner", learnerId: "  " }), terms)).toEqual({ ok: false, errors: { learner: "Pick which learner pays this fee." } });
    expect(newFeeInput(filled({ appliesTo: "learner", name: "" }), terms)).toEqual({ ok: false, errors: { name: "Give the fee a name.", learner: "Pick which learner pays this fee." } });
    const r = newFeeInput({ ...withKind(filled(), "custom", terms), learnerId: AMINA, frequency: "one_off", optional: true }, terms);
    expect(r).toEqual({
      ok: true,
      input: {
        name: "Remedial maths", categoryId: null, frequency: "one_off", newLearnersOnly: false, optional: false, appliesTo: "learner", formLevel: null, learnerId: AMINA,
        amounts: [{ termId: T1, amountCents: 300_000 }],
      },
    });
    expect(newFeeInputs({ ...filled({ appliesTo: "learner" }), learnerId: AMINA }, ["5"], terms)).toMatchObject({ ok: true, inputs: [{ appliesTo: "learner", learnerId: AMINA, formLevel: null }] });
    // a learner picked earlier is not sent for a fee that is no longer for one learner
    const plain = newFeeInput({ ...filled({ appliesTo: "all" }), learnerId: AMINA }, terms);
    expect(plain).toMatchObject({ ok: true, input: { appliesTo: "all" } });
    expect(plain.ok && plain.input).not.toHaveProperty("learnerId");
  });

  it("reads a fee for one learner into the form with the learner named", () => {
    expect(formFromFee(forAmina(), terms)).toMatchObject({ appliesTo: "learner", frequency: "one_off", learnerId: AMINA, learnerLabel: "Amina Otieno · ADM 1042", optional: false });
    expect(formFromFee(forAmina({ learner_admission_no: null }), terms).learnerLabel).toBe("Amina Otieno");
    expect(formFromFee(fee(), terms)).not.toHaveProperty("learnerId");
  });

  it("sends the learner with who pays when it changes, and null when the fee stops being for one learner", () => {
    const original = forAmina();
    expect(feeChange(original, formFromFee(original, terms), terms)).toEqual({ ok: true, change: null });
    expect(feeChange(original, { ...formFromFee(original, terms), name: "Extra maths" }, terms)).toEqual({ ok: true, change: { name: "Extra maths" } });
    expect(feeChange(original, { ...formFromFee(original, terms), learnerId: BRIAN }, terms))
      .toEqual({ ok: true, change: { appliesTo: "learner", formLevel: null, educationLevel: null, learnerId: BRIAN } });
    expect(feeChange(original, { ...formFromFee(original, terms), appliesTo: "all" }, terms))
      .toEqual({ ok: true, change: { appliesTo: "all", formLevel: null, educationLevel: null, learnerId: null } });
    expect(feeChange(original, { ...formFromFee(original, terms), learnerId: "" }, terms)).toEqual({ ok: false, errors: { learner: "Pick which learner pays this fee." } });
    // ticking optional on a fee for one learner is not sent: the API refuses it
    expect(feeChange(original, { ...formFromFee(original, terms), optional: true }, terms)).toEqual({ ok: true, change: null });
    const everyone = fee({ name: "Remedial maths" });
    expect(feeChange(everyone, { ...formFromFee(everyone, terms), appliesTo: "learner", learnerId: AMINA }, terms))
      .toEqual({ ok: true, change: { appliesTo: "learner", formLevel: null, educationLevel: null, learnerId: AMINA } });
    expect(feeChange(everyone, { ...formFromFee(everyone, terms), appliesTo: "boarders" }, terms))
      .toEqual({ ok: true, change: { appliesTo: "boarders", formLevel: null, educationLevel: null } });
    expect(feeChange(fee({ frequency: "term" }), { ...formFromFee(fee({ frequency: "term" }), terms), frequency: "one_off" }, terms)).toMatchObject({ ok: true, change: { frequency: "one_off" } });
  });

  it("names the learner on the sheet, tags a one-off fee, and lists a fee for one learner after the others of its name", () => {
    expect(audienceLabel(forAmina(), groups)).toBe("Amina Otieno (ADM 1042) only");
    expect(audienceLabel(forAmina({ learner_admission_no: null }), groups)).toBe("Amina Otieno only");
    expect(audienceLabel(forAmina({ learner_name: null, learner_admission_no: null }), groups)).toBe("One learner");
    expect(feeTags(forAmina())).toEqual(["One-off"]);
    expect(feeTags(fee({ frequency: "one_off", new_learners_only: true }))).toEqual(["One-off", "New comers only"]);
    const fees = [forAmina({ id: "a" }), fee({ id: "b", name: "Remedial maths", applies_to: "form_level", form_level: 5 }), fee({ id: "c", name: "Remedial maths" })];
    expect(buildSheet(fees, [], terms, groups).sections[0]!.rows.map((r) => r.audience)).toEqual(["Every learner", "Grade 5 only", "Amina Otieno (ADM 1042) only"]);
  });
});
