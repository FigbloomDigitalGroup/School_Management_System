import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ApiFee, ApiFeeCategory, YearGroup } from "@figbloom/shared";
import { FeePrintSheet } from "./FeeStructurePrint";
import {
  ALL_TOTAL_NOTE, ALL_YEAR_GROUPS, buildPrintDoc, choiceGroup, feeReaches, printChoices, printTitle, validChoice,
} from "./FeeStructurePrintView";
import { PRICED_BY_BAND, buildSheet, type SheetTerm } from "./FeeStructureView";

const T1 = "t1", T2 = "t2", T3 = "t3";
const terms: SheetTerm[] = [{ id: T1, label: "Term 1" }, { id: T2, label: "Term 2" }, { id: T3, label: "Term 3" }];
const shillings = (n: number) => n * 100;
const money = (cents: number) => `KSh ${(cents / 100).toLocaleString("en-KE")}`;

let seq = 0;
function fee(name: string, over: Partial<ApiFee> & { amounts?: Record<string, number> } = {}): ApiFee {
  const { amounts = { [T1]: 1000, [T2]: 1000, [T3]: 1000 }, ...rest } = over;
  seq += 1;
  return {
    id: `fee-${seq}`, name, category_id: null, category_name: null, category_order: null, frequency: "term", new_learners_only: false, optional: false,
    source: "fixed", unit_period: "term", unit_count: 1, applies_to: "all", form_level: null, active: true, archived_at: null, choices_count: 0,
    items: Object.entries(amounts).map(([term_id, n]) => ({ id: `item-${seq}-${term_id}`, term_id, amount_minor: shillings(n) })),
    created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
    ...rest,
  };
}
const heading = (id: string, name: string, sort_order: number, active = true): ApiFeeCategory => ({
  id, name, sort_order, active, fee_count: 0, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
});
const forYear = (level: NonNullable<ApiFee["education_level"]>, year: number): Partial<ApiFee> => ({ applies_to: "form_level", form_level: year, education_level: level });

const groups: YearGroup[] = [
  { key: "primary:2", level: "primary", year: 2 },
  { key: "pre_primary:1", level: "pre_primary", year: 1 },
  { key: "primary:1", level: "primary", year: 1 },
  { key: "secondary:1", level: "secondary", year: 1 },
];
const compulsory = heading("h1", "Compulsory", 10);
const extras = heading("h2", "Extras", 20);
const unused = heading("h3", "Not used yet", 30);
const categories = [compulsory, extras, unused];
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");

const doc = (fees: ApiFee[], choice: string) => buildPrintDoc({ fees, categories, terms, groups, choice, money });
const rowsOf = (d: ReturnType<typeof doc>) => d.sections.flatMap((s) => s.rows.map((r) => r.name));

describe("what the Print window offers", () => {
  it("lists every year group together, then the school's year groups youngest first, each by its own name", () => {
    expect(printChoices(groups).map((c) => [c.value, c.label])).toEqual([
      [ALL_YEAR_GROUPS, "All year groups"], ["pre_primary:1", "PP1"], ["primary:1", "Grade 1"], ["primary:2", "Grade 2"], ["secondary:1", "Form 1"],
    ]);
  });

  it("offers only 'All year groups' when the school has no classes yet", () => {
    expect(printChoices([]).map((c) => c.value)).toEqual([ALL_YEAR_GROUPS]);
  });

  it("falls back to every year group when the one picked is gone", () => {
    expect(validChoice("primary:1", groups)).toBe("primary:1");
    expect(validChoice("primary:9", groups)).toBe(ALL_YEAR_GROUPS);
    expect(choiceGroup("primary:2", groups)).toEqual({ key: "primary:2", level: "primary", year: 2 });
    expect(choiceGroup(ALL_YEAR_GROUPS, groups)).toBeNull();
  });

  it("names the file after the school and who the page is for", () => {
    expect(printTitle("Kijani Ridge", "Grade 1")).toBe("Fee structure - Grade 1 - Kijani Ridge");
  });
});

describe("which fees a year group pays", () => {
  const grade1 = { level: "primary" as const, year: 1 };

  it("reaches every year group with a fee for everyone, boarders or day scholars", () => {
    for (const applies_to of ["all", "boarders", "day"] as const) expect(feeReaches({ applies_to, form_level: null }, grade1)).toBe(true);
  });

  it("never prints a fee for one learner: not on a year group's page, nor on the whole-school page", () => {
    expect(feeReaches({ applies_to: "learner", form_level: null }, grade1)).toBe(false);
    expect(feeReaches({ applies_to: "learner", form_level: null }, null)).toBe(false);
    expect(feeReaches({ applies_to: "all", form_level: null }, null)).toBe(true);
  });

  it("reaches only the year group a fee names, by level as well as number (Grade 1 is not PP1 or Form 1)", () => {
    const g1 = forYear("primary", 1) as Pick<ApiFee, "applies_to" | "form_level" | "education_level">;
    expect(feeReaches(g1, grade1)).toBe(true);
    expect(feeReaches(g1, { level: "pre_primary", year: 1 })).toBe(false);
    expect(feeReaches(g1, { level: "secondary", year: 1 })).toBe(false);
    expect(feeReaches(g1, { level: "primary", year: 2 })).toBe(false);
  });

  it("lets a fee made before levels existed reach every class at its year number, as invoices do", () => {
    const old = { applies_to: "form_level" as const, form_level: 1, education_level: null };
    expect(feeReaches(old, grade1)).toBe(true);
    expect(feeReaches(old, { level: "pre_primary", year: 1 })).toBe(true);
    expect(feeReaches(old, { level: "primary", year: 2 })).toBe(false);
  });

  it("reaches everything when no year group is chosen", () => {
    expect(feeReaches({ applies_to: "form_level", form_level: 4, education_level: "primary" }, null)).toBe(true);
  });
});

describe("the page for one year group", () => {
  const school = fee("School fees", { category_id: compulsory.id, amounts: { [T1]: 20000, [T2]: 18000, [T3]: 18000 } });
  const g1Lunch = fee("Grade 1 lunch", { ...forYear("primary", 1), category_id: compulsory.id, amounts: { [T1]: 3000, [T2]: 3000, [T3]: 3000 } });
  const g2Lunch = fee("Grade 2 lunch", { ...forYear("primary", 2), category_id: compulsory.id, amounts: { [T1]: 3500, [T2]: 3500, [T3]: 3500 } });
  const pp1Trip = fee("PP1 trip", { ...forYear("pre_primary", 1), category_id: extras.id });

  it("has only the fees that reach the year group, under their headings, with an amount per term", () => {
    const d = doc([school, g1Lunch, g2Lunch, pp1Trip], "primary:1");
    expect(d.forLabel).toBe("Grade 1");
    expect(d.terms).toEqual(["Term 1", "Term 2", "Term 3"]);
    expect(d.sections.map((s) => s.title)).toEqual(["Compulsory"]); // Extras only held PP1's trip; "Not used yet" held nothing
    expect(rowsOf(d)).toEqual(["Grade 1 lunch", "School fees"]);
    expect(d.sections[0]!.rows.find((r) => r.name === "School fees")!.cells).toEqual(["KSh 20,000", "KSh 18,000", "KSh 18,000"]);
    expect(d.empty).toBe(false);
  });

  it("does not repeat 'Grade 1 only' under the fees of a page that is all for Grade 1", () => {
    const d = doc([school, g1Lunch], "primary:1");
    expect(d.sections[0]!.rows.flatMap((r) => r.notes)).toEqual([]);
  });

  it("adds up what a learner pays every term", () => {
    const d = doc([school, g1Lunch, g2Lunch], "primary:1");
    expect(d.totals).toEqual([{ label: "Every-term total for Grade 1", cells: ["KSh 23,000", "KSh 21,000", "KSh 21,000"] }]);
  });

  it("leaves out optional, once-a-year, new-comers, transport and activity fees, says which, and still lists them on the page", () => {
    const fees = [
      school,
      fee("Diary", { frequency: "year", amounts: { [T1]: 500 } }),
      fee("Admission", { new_learners_only: true, frequency: "year", amounts: { [T1]: 1000 } }),
      fee("Swimming", { optional: true, amounts: { [T1]: 2000, [T2]: 2000, [T3]: 2000 } }),
      fee("Bus", { source: "transport", amounts: { [T1]: 0, [T2]: 0, [T3]: 0 } }),
      fee("Chess club", { source: "activity", amounts: { [T1]: 700, [T2]: 700, [T3]: 700 } }),
    ];
    const d = doc(fees, "primary:1");
    expect(d.totals[0]!.cells).toEqual(["KSh 20,000", "KSh 18,000", "KSh 18,000"]);
    expect(rowsOf(d).sort()).toEqual(["Admission", "Bus", "Chess club", "Diary", "School fees", "Swimming"]);
    expect(d.notes).toEqual([
      "Not in these totals: Admission (new comers only); Diary (once a year); Swimming (optional); Chess club (billed to the members of its activity); Bus (priced by route band).",
    ]);
    const byName = Object.fromEntries(d.sections.flatMap((s) => s.rows).map((r) => [r.name, r]));
    expect(byName["Diary"]!.notes).toEqual(["Once a year"]);
    expect(byName["Diary"]!.cells).toEqual(["KSh 500", "—", "—"]);
    expect(byName["Swimming"]!.notes).toEqual(["Optional"]);
    expect(byName["Bus"]!.cells).toEqual([PRICED_BY_BAND, PRICED_BY_BAND, PRICED_BY_BAND]);
    expect(byName["Chess club"]!.notes).toContain("Billed to members of its activities");
  });

  it("says what a day scholar and what a boarder each pay when the school has fees for either", () => {
    const fees = [
      school,
      fee("Boarding", { applies_to: "boarders", amounts: { [T1]: 15000, [T2]: 15000, [T3]: 15000 } }),
      fee("Day lunch", { applies_to: "day", amounts: { [T1]: 4000, [T2]: 4000, [T3]: 4000 } }),
    ];
    const d = doc(fees, "primary:1");
    expect(d.totals).toEqual([
      { label: "Every-term total for Grade 1: day scholar", cells: ["KSh 24,000", "KSh 22,000", "KSh 22,000"] },
      { label: "Every-term total for Grade 1: boarder", cells: ["KSh 35,000", "KSh 33,000", "KSh 33,000"] },
    ]);
    const notes = Object.fromEntries(d.sections.flatMap((s) => s.rows).map((r) => [r.name, r.notes]));
    expect(notes["Boarding"]).toEqual(["Boarders only"]);
    expect(notes["Day lunch"]).toEqual(["Day scholars only"]);
  });

  it("shows a dash in a term where a fee is not billed, and a term total only where something is", () => {
    const d = doc([fee("Term 1 only", { amounts: { [T1]: 900 } })], "primary:1");
    expect(d.sections[0]!.rows[0]!.cells).toEqual(["KSh 900", "—", "—"]);
    expect(d.totals[0]!.cells).toEqual(["KSh 900", "—", "—"]);
  });

  it("leaves out a fee that has no amount in any term of the year (it is not billed this year)", () => {
    const d = doc([school, fee("Not priced yet", { amounts: {} })], "primary:1");
    expect(rowsOf(d)).toEqual(["School fees"]);
  });

  it("has nothing to print when no fee reaches the year group, and says so", () => {
    const d = doc([g2Lunch], "primary:1");
    expect(d.empty).toBe(true);
    expect(d.sections).toEqual([]);
    expect(d.totals).toEqual([]);
    expect(text(renderToStaticMarkup(createElement(FeePrintSheet, { doc: d, schoolName: "Kijani Ridge", yearName: "2027", printedOn: "4 January 2027" })))).toContain("No fees are set for Grade 1 in 2027.");
  });

  it("puts fees under 'Other' last when they have no heading", () => {
    const d = doc([fee("Loose fee"), school], "primary:1");
    expect(d.sections.map((s) => s.title)).toEqual(["Compulsory", "Other"]);
  });
});

describe("the page for every year group", () => {
  const school = fee("School fees", { category_id: compulsory.id });
  const g1 = fee("Grade 1 lunch", { ...forYear("primary", 1), category_id: compulsory.id });
  const g2 = fee("Grade 2 lunch", { ...forYear("primary", 2), category_id: compulsory.id });

  it("has every fee, each year-group fee saying which year group it is for", () => {
    const d = doc([school, g1, g2], ALL_YEAR_GROUPS);
    expect(d.forLabel).toBe("All year groups");
    expect(rowsOf(d)).toEqual(["Grade 1 lunch", "Grade 2 lunch", "School fees"]);
    const notes = Object.fromEntries(d.sections.flatMap((s) => s.rows).map((r) => [r.name, r.notes]));
    expect(notes["Grade 1 lunch"]).toEqual(["Grade 1 only"]);
    expect(notes["Grade 2 lunch"]).toEqual(["Grade 2 only"]);
    expect(notes["School fees"]).toEqual([]);
  });

  it("totals what every learner pays, as the sheet's own row does, and says what is left out", () => {
    const fees = [school, g1, fee("Bus", { source: "transport", amounts: { [T1]: 0 } })];
    const d = doc(fees, ALL_YEAR_GROUPS);
    expect(d.totals).toEqual([{ label: "Compulsory every-term fees for every learner", cells: ["KSh 1,000", "KSh 1,000", "KSh 1,000"] }]);
    expect(buildSheet(fees, categories, terms, groups).everyLearner).toEqual([shillings(1000), shillings(1000), shillings(1000)]);
    expect(d.notes[0]).toContain(ALL_TOTAL_NOTE);
    expect(d.notes[0]).toContain("Transport is priced by route band");
  });
});

describe("the printed page", () => {
  it("names the school, the year group and the academic year, and shows each heading, fee, amount and total", () => {
    const fees = [fee("School fees", { category_id: compulsory.id, amounts: { [T1]: 20000, [T2]: 18000, [T3]: 18000 } }), fee("Swimming", { category_id: extras.id, optional: true })];
    const markup = renderToStaticMarkup(createElement(FeePrintSheet, { doc: doc(fees, "primary:1"), schoolName: "Kijani Ridge", yearName: "2027", printedOn: "4 January 2027" }));
    const t = text(markup);
    expect(t).toContain("Kijani Ridge");
    expect(t).toContain("Fee structure: Grade 1");
    expect(t).toContain("2027 · printed 4 January 2027");
    expect(t).toContain("Compulsory");
    expect(t).toContain("School fees");
    expect(t).toContain("KSh 20,000");
    expect(t).toContain("Extras");
    expect(t).toContain("Swimming Optional");
    expect(t).toContain("Every-term total for Grade 1");
    expect(t).toContain("Not in these totals: Swimming (optional).");
    expect(markup).toContain('aria-label="Fee structure, Grade 1"');
  });

  it("has no edit or archive controls: it is the page that goes to paper", () => {
    const markup = renderToStaticMarkup(createElement(FeePrintSheet, { doc: doc([fee("School fees")], ALL_YEAR_GROUPS), schoolName: "S", yearName: "2027", printedOn: "today" }));
    expect(markup).not.toMatch(/<button|Edit|Archive/);
  });
});
