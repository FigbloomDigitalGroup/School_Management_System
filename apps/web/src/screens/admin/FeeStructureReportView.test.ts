import { describe, expect, it } from "vitest";
import type { ApiFeeStructureReport } from "@figbloom/shared";
import { BILLED_NOTE, reportSummary, reportView } from "./FeeStructureReportView";
import { pickTerm, pickYear, sortTerms, sortYears } from "./FeePeriodPick";

const shillings = (n: number) => n * 100;

/** Lite View Grade 4/5, Term 1: 2 continuing learners (16,500) and 1 new comer with Karate (+ admission, interview, remedial): 24,000. */
function report(over: Partial<ApiFeeStructureReport> = {}): ApiFeeStructureReport {
  return {
    term_id: "t1", academic_year_id: "y1", learners_billed: 3, total_minor: shillings(16_500 * 2 + 24_000),
    by_category: [
      { category_name: "Compulsory", category_order: 10, learners: 3, total_minor: shillings(49_500) },
      { category_name: "Optional", category_order: 20, learners: 1, total_minor: shillings(2_500) },
      { category_name: "New comers", category_order: 5, learners: 1, total_minor: shillings(1_500) },
      { category_name: null, category_order: 0, learners: 3, total_minor: shillings(1_500) },
    ],
    by_fee: [
      { fee_id: "f-school", name: "School fees", category_name: "Compulsory", category_order: 10, learners: 3, total_minor: shillings(37_500) },
      { fee_id: "f-exam", name: "Exam", category_name: "Compulsory", category_order: 10, learners: 3, total_minor: shillings(1_500) },
      { fee_id: "f-karate", name: "Karate", category_name: "Optional", category_order: 20, learners: 1, total_minor: shillings(1_500) },
      { fee_id: "f-remedial", name: "Remedial", category_name: "Optional", category_order: 20, learners: 1, total_minor: shillings(1_000) },
      { fee_id: "f-admission", name: "Admission", category_name: "New comers", category_order: 5, learners: 1, total_minor: shillings(1_000) },
      { fee_id: "f-diary", name: "Diary", category_name: null, category_order: 0, learners: 3, total_minor: shillings(1_500) },
    ],
    ...over,
  };
}

describe("reportView", () => {
  it("makes a section per heading in the school's order, Other last, and each heading's fees by name", () => {
    const v = reportView(report());
    expect(v.sections.map((s) => s.title)).toEqual(["New comers", "Compulsory", "Optional", "Other"]);
    expect(v.sections.map((s) => s.fees.map((f) => f.name))).toEqual([["Admission"], ["Exam", "School fees"], ["Karate", "Remedial"], ["Diary"]]);
  });

  it("passes the server's learners and billed totals through untouched", () => {
    const v = reportView(report());
    expect(v.learnersBilled).toBe(3);
    expect(v.totalMinor).toBe(shillings(57_000));
    const compulsory = v.sections.find((s) => s.title === "Compulsory")!;
    expect(compulsory).toMatchObject({ learners: 3, totalMinor: shillings(49_500) });
    expect(compulsory.fees.find((f) => f.name === "School fees")).toEqual({ feeId: "f-school", name: "School fees", learners: 3, totalMinor: shillings(37_500) });
  });

  it("keeps the Other group last even when its order is lower than a heading's", () => {
    const v = reportView(report());
    expect(v.sections.at(-1)!.title).toBe("Other");
  });

  it("says nobody was billed for a term with no billed lines", () => {
    const v = reportView({ term_id: "t1", academic_year_id: "y1", learners_billed: 0, total_minor: 0, by_category: [], by_fee: [] });
    expect(v).toMatchObject({ empty: true, sections: [], learnersBilled: 0, totalMinor: 0 });
    expect(reportSummary(v, "Term 2")).toBe("Nobody has been billed for Term 2 yet.");
  });

  it("counts learners in the singular and the plural", () => {
    expect(reportSummary({ learnersBilled: 1, empty: false }, "Term 1")).toBe("1 learner billed for Term 1.");
    expect(reportSummary({ learnersBilled: 1200, empty: false }, "Term 1")).toBe(`${(1200).toLocaleString()} learners billed for Term 1.`);
  });

  it("keeps a fee whose heading the by-heading list lacks, under that heading, with no made-up figure for the heading", () => {
    const r = report();
    r.by_category = r.by_category.filter((c) => c.category_name !== "Optional");
    const v = reportView(r);
    const optional = v.sections.find((s) => s.title === "Optional")!;
    expect(optional.fees.map((f) => f.name)).toEqual(["Karate", "Remedial"]);
    expect(optional).toMatchObject({ learners: null, totalMinor: null });
    expect(v.sections.map((s) => s.title)).toEqual(["New comers", "Compulsory", "Optional", "Other"]);
  });

  it("separates two headings with the same name but a different order (one renamed after billing)", () => {
    const r = report({
      by_category: [
        { category_name: "Fees", category_order: 1, learners: 1, total_minor: 100 },
        { category_name: "Fees", category_order: 2, learners: 1, total_minor: 200 },
      ],
      by_fee: [
        { fee_id: "a", name: "A", category_name: "Fees", category_order: 1, learners: 1, total_minor: 100 },
        { fee_id: "b", name: "B", category_name: "Fees", category_order: 2, learners: 1, total_minor: 200 },
      ],
    });
    const v = reportView(r);
    expect(v.sections.map((s) => [s.totalMinor, s.fees.map((f) => f.name)])).toEqual([[100, ["A"]], [200, ["B"]]]);
  });

  it("says in one line that it is what was billed and that no paid figure exists per fee", () => {
    expect(BILLED_NOTE).toMatch(/what was billed/);
    expect(BILLED_NOTE).toMatch(/no paid figure/);
  });
});

describe("which year and term open", () => {
  const years = [
    { id: "y25", starts_on: "2025-01-05", is_current: false },
    { id: "y26", starts_on: "2026-01-05", is_current: true },
    { id: "y27", starts_on: "2027-01-05", is_current: false },
  ];
  const terms = [
    { id: "t2", index: 2, starts_on: "2026-05-01", is_current: false },
    { id: "t1", index: 1, starts_on: "2026-01-05", is_current: false },
    { id: "t3", index: 3, starts_on: "2026-09-01", is_current: true },
  ];

  it("lists years newest first and terms in order", () => {
    expect(sortYears(years).map((y) => y.id)).toEqual(["y27", "y26", "y25"]);
    expect(sortTerms(terms).map((t) => t.id)).toEqual(["t1", "t2", "t3"]);
  });

  it("opens on the picked year, else the current one, else the newest, else none", () => {
    expect(pickYear(years, "y25")!.id).toBe("y25");
    expect(pickYear(years, null)!.id).toBe("y26");
    expect(pickYear(years, "gone")!.id).toBe("y26");
    expect(pickYear(years.map((y) => ({ ...y, is_current: false })), null)!.id).toBe("y27");
    expect(pickYear([], null)).toBeNull();
  });

  it("opens on the picked term, else the current one, else the first, else none", () => {
    expect(pickTerm(terms, "t2")!.id).toBe("t2");
    expect(pickTerm(terms, null)!.id).toBe("t3");
    expect(pickTerm(terms, "other-year")!.id).toBe("t3");
    expect(pickTerm(terms.map((t) => ({ ...t, is_current: false })), null)!.id).toBe("t1");
    expect(pickTerm([], null)).toBeNull();
  });
});
