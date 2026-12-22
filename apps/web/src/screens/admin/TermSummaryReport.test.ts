import type { TermReport } from "@figbloom/shared";
import { describe, expect, it } from "vitest";
import { reportCsv } from "../../lib/reportOutput";
import { classSummaryRow, termSummarySpec } from "./TermSummaryReport";

const form1 = { id: "c1", name: "Form 1 East", form_level: 1, level: "secondary" } as TermReport["classes"][number];
const form2 = { id: "c2", name: "Form 2 West", form_level: 2, level: "secondary" } as TermReport["classes"][number];

function report(over: Partial<TermReport> = {}): TermReport {
  return {
    term: { id: "t1", name: "Term 2 2026" } as TermReport["term"],
    percentageMode: "day",
    classes: [form1, form2],
    attendanceByClass: new Map([["c1", { present: 90, total: 100 }]]),
    attendanceOverall: { present: 90, total: 100 },
    feeByClass: new Map([["c1", { billed: 1_000_000, paid: 400_000 }]]),
    feeOverall: { billed: 1_000_000, paid: 400_000 },
    latestExam: { id: "e1", name: "Mid-term", out_of: 100 } as TermReport["latestExam"],
    meanByClass: new Map([["c1", { mean: 64, marked: 28, roster: 30, scheme: "kcse" as const }]]),
    ...over,
  };
}

describe("classSummaryRow", () => {
  it("rounds the percentages and formats the money the way the page does", () => {
    const r = classSummaryRow(report(), form1, "KE");
    expect(r.attendancePct).toBe("90%");
    expect(r.feesCollectedPct).toBe("40%");
    expect(r.feesBalance).toBe("KSh 6,000");
    expect(r.learnersMarked).toBe("28 of 30");
    expect(r.classMean.startsWith("64 · ")).toBe(true);
  });

  it("uses the page's own words for a class with nothing yet", () => {
    const r = classSummaryRow(report(), form2, "KE");
    expect(r.attendancePct).toBe("No data");
    expect(r.feesCollectedPct).toBe("Not billed");
    expect(r.feesBalance).toBe("KSh 0");
    expect(r.classMean).toBe("No marks");
    expect(r.learnersMarked).toBe("—");
  });

  it("never shows a negative balance when a class has paid more than it was billed", () => {
    const over = report({ feeByClass: new Map([["c1", { billed: 100_000, paid: 150_000 }]]) });
    expect(classSummaryRow(over, form1, "KE").feesBalance).toBe("KSh 0");
  });
});

describe("termSummarySpec", () => {
  it("is null until the report has loaded and while the school has no term", () => {
    expect(termSummarySpec(null, "KE")).toBeNull();
    expect(termSummarySpec(report({ term: null }), "KE")).toBeNull();
  });

  it("asks for the dense print layout: nine columns with seven-digit shilling figures are wider than A4 at full size", () => {
    expect(termSummarySpec(report(), "KE")!.dense).toBe(true);
  });

  it("has one row per class and the all-classes row as the table's totals", () => {
    const spec = termSummarySpec(report(), "KE")!;
    expect(spec.groups).toHaveLength(1);
    expect(spec.groups[0]!.rows.map((r) => r.name)).toEqual(["Form 1 East", "Form 2 West"]);
    expect(spec.groups[0]!.totals![0]).toBe("All classes");
    expect(spec.groups[0]!.totals![1]).toBe("90%");
    expect(spec.groups[0]!.totals![5]).toBe("40%");
    expect(spec.columns).toHaveLength(spec.groups[0]!.totals!.length);
  });

  it("names the entries column for the school's way of counting attendance", () => {
    expect(termSummarySpec(report({ percentageMode: "day" }), "KE")!.columns[2]!.header).toBe("Learner-days");
    expect(termSummarySpec(report({ percentageMode: "session" }), "KE")!.columns[2]!.header).toBe("Register entries");
  });

  it("says in the note which exam the mean is from, or that none is published", () => {
    expect(termSummarySpec(report(), "KE")!.note).toContain("Mid-term (out of 100)");
    expect(termSummarySpec(report({ latestExam: null }), "KE")!.note).toContain("No exam has been published yet.");
  });

  it("downloads as a CSV with the same text the sheet prints", () => {
    const csv = reportCsv(termSummarySpec(report(), "KE")!);
    const lines = csv.split("\r\n");
    expect(lines[0]).toContain("Class,Attendance,Learner-days,Fees billed,Fees paid,Collected,Balance,Mean · Mid-term,Learners marked");
    expect(lines[1]).toContain("Form 1 East,90%,100,");
  });
});
