import { describe, expect, it } from "vitest";
import type { ApiUniformReport } from "@figbloom/shared";
import { ALL_TIME, REPORT_NOTE, cancelledText, monthOf, rangeProblem, rangeWords, reportSummary, reportView } from "./UniformReportView";

const money = (cents: number) => `KSh ${(cents / 100).toLocaleString("en-KE")}`;

const report = (over: Partial<ApiUniformReport> = {}): ApiUniformReport => ({
  from: "2026-05-01", to: "2026-05-31", total_quantity: 4, total_revenue_minor: 960_000, voided_sales: 1, voided_minor: 280_000,
  by_item: [
    { uniform_item_id: "i3", item_name: "Track suit", size_label: "100", quantity: 1, revenue_minor: 300_000 },
    { uniform_item_id: "i1", item_name: "Track suit", size_label: "32-34", quantity: 2, revenue_minor: 560_000 },
    { uniform_item_id: "i2", item_name: "Fleece jacket", size_label: null, quantity: 1, revenue_minor: 200_000 },
  ],
  by_learner: [
    { learner_id: "l2", admission_no: "ADM-2", full_name: "Zawadi Mwangi", quantity: 1, revenue_minor: 200_000 },
    { learner_id: "l1", admission_no: "ADM-1", full_name: "Amina Otieno", quantity: 3, revenue_minor: 760_000 },
  ],
  ...over,
});
const nothing = (over: Partial<ApiUniformReport> = {}) => report({ total_quantity: 0, total_revenue_minor: 0, voided_sales: 0, voided_minor: 0, by_item: [], by_learner: [], ...over });

describe("the words", () => {
  it("say the report is what was added to invoices, not what was paid, and that stock is not tracked", () => {
    expect(REPORT_NOTE).toContain("added to invoices");
    expect(REPORT_NOTE).toContain("no paid figure for uniform");
    expect(REPORT_NOTE).toContain("Cancelled sales are counted apart");
    expect(REPORT_NOTE).toContain("normal payment screens");
    expect(REPORT_NOTE).toContain("Stock is not tracked");
  });
});

describe("the date range", () => {
  it("is fine with no ends, one end or both in order", () => {
    expect(rangeProblem(ALL_TIME)).toBeNull();
    expect(rangeProblem({ from: "2026-05-01", to: "" })).toBeNull();
    expect(rangeProblem({ from: "", to: "2026-05-31" })).toBeNull();
    expect(rangeProblem({ from: "2026-05-31", to: "2026-05-31" })).toBeNull();
  });

  it("says when the start is after the end, or a date is not a calendar day", () => {
    expect(rangeProblem({ from: "2026-06-01", to: "2026-05-31" })).toBe("The start date must be on or before the end date.");
    expect(rangeProblem({ from: "1 May", to: "" })).toBe("Pick the start date from the calendar.");
    expect(rangeProblem({ from: "", to: "31/05/2026" })).toBe("Pick the end date from the calendar.");
  });

  it("can be the month a day falls in, leap years and short months included", () => {
    expect(monthOf("2026-05-17")).toEqual({ from: "2026-05-01", to: "2026-05-31" });
    expect(monthOf("2026-02-03")).toEqual({ from: "2026-02-01", to: "2026-02-28" });
    expect(monthOf("2028-02-29")).toEqual({ from: "2028-02-01", to: "2028-02-29" });
    expect(monthOf("2026-12-18")).toEqual({ from: "2026-12-01", to: "2026-12-31" });
    expect(monthOf("not a day")).toEqual(ALL_TIME);
  });

  it("is put in words", () => {
    expect(rangeWords({ from: "2026-05-01", to: "2026-05-31" })).toBe("between 1 May 2026 and 31 May 2026");
    expect(rangeWords({ from: "2026-05-01", to: null })).toBe("from 1 May 2026");
    expect(rangeWords({ from: null, to: "2026-05-31" })).toBe("up to 31 May 2026");
    expect(rangeWords({ from: null, to: null })).toBe("so far");
  });
});

describe("the report", () => {
  it("lists items by name then size (sizes in number order) and learners by name, with the server's figures untouched", () => {
    const v = reportView(report());
    expect(v.items.map((i) => [i.label, i.quantity, i.revenueMinor])).toEqual([
      ["Fleece jacket", 1, 200_000], ["Track suit (32-34)", 2, 560_000], ["Track suit (100)", 1, 300_000],
    ]);
    expect(v.learners.map((l) => [l.name, l.admissionNo, l.quantity, l.revenueMinor])).toEqual([
      ["Amina Otieno", "ADM-1", 3, 760_000], ["Zawadi Mwangi", "ADM-2", 1, 200_000],
    ]);
    expect([v.totalQuantity, v.totalRevenueMinor, v.voidedSales, v.voidedMinor, v.empty]).toEqual([4, 960_000, 1, 280_000, false]);
  });

  it("is empty only when nothing was sold and nothing cancelled", () => {
    expect(reportView(nothing()).empty).toBe(true);
    expect(reportView(nothing({ voided_sales: 2, voided_minor: 560_000 })).empty).toBe(false);
  });

  it("summarises the range with the totals and the cancelled sales", () => {
    const v = reportView(report());
    expect(reportSummary(v, { from: "2026-05-01", to: "2026-05-31" }, money))
      .toBe("Sold between 1 May 2026 and 31 May 2026: 4 items, KSh 9,600 added to invoices. 1 sale was cancelled (KSh 2,800 in all).");
    expect(reportSummary(reportView(report({ voided_sales: 0, voided_minor: 0, total_quantity: 1 })), { from: null, to: null }, money))
      .toBe("Sold so far: 1 item, KSh 9,600 added to invoices.");
    expect(reportSummary(reportView(nothing()), { from: "2026-05-01", to: null }, money)).toBe("No uniform was sold from 1 May 2026.");
    expect(reportSummary(reportView(nothing()), { from: null, to: null }, money)).toBe("No uniform was sold so far.");
  });

  it("counts cancelled sales in words", () => {
    expect(cancelledText({ voidedSales: 0, voidedMinor: 0 }, money)).toBe("No sale was cancelled.");
    expect(cancelledText({ voidedSales: 1, voidedMinor: 280_000 }, money)).toBe("1 sale was cancelled (KSh 2,800 in all).");
    expect(cancelledText({ voidedSales: 3, voidedMinor: 840_000 }, money)).toBe("3 sales were cancelled (KSh 8,400 in all).");
  });
});
