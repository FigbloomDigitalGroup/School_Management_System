import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ApiFee, ApiFeeCategory, YearGroup } from "@figbloom/shared";
import { FeeSheet } from "./FeeStructureSheet";
import {
  PAID_NOTE, audienceLabel, blanksEveryTerm, buildSheet, categoryChoices, checkCategoryName, emptyFeeForm, feeChange, feeTags, formFromFee, moveCategory,
  newFeeInput, readAmounts, sameInEveryTerm, yearNumberLabel, yearOptions, type SheetTerm,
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
    source: "fixed", applies_to: "all", form_level: null, active: true, archived_at: null, choices_count: 0,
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
    expect(feeChange(original, toYear, terms)).toEqual({ ok: true, change: { appliesTo: "form_level", formLevel: 5 } });
    const aimed = fee({ applies_to: "form_level", form_level: 5, amounts: { [T1]: 100 } });
    const toAll = { ...formFromFee(aimed, terms), appliesTo: "all" as const };
    expect(feeChange(aimed, toAll, terms)).toEqual({ ok: true, change: { appliesTo: "all", formLevel: null } });
    const otherYear = { ...formFromFee(aimed, terms), year: "7" };
    expect(feeChange(aimed, otherYear, terms)).toEqual({ ok: true, change: { appliesTo: "form_level", formLevel: 7 } });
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
