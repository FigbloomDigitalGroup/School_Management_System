import { describe, expect, it } from "vitest";
import type { ApiDiscountReport, ApiDiscountReportRow } from "@figbloom/shared";
import { reportCsv, reportRowCount } from "../../lib/reportOutput";
import { NO_CLASS, discountGroups, discountsSummary, feeDiscountsSpec, percentText, voidedNote } from "./FeeDiscountsReportView";

const shillings = (n: number) => n * 100;

function row(over: Partial<ApiDiscountReportRow>): ApiDiscountReportRow {
  return {
    id: "d1", invoice_id: "i1", learner_id: "l1", admission_no: "ADM-1", full_name: "Amina Otieno", class_name: "Grade 4 East", form_level: 4,
    given_at: "2027-01-12T07:30:00Z", given_on: "2027-01-12", given_by: "u1", given_by_name: "Grace Wanjiku", fees_minor: shillings(16_500),
    discount_minor: shillings(1_650), percent: 10, from_total_minor: shillings(16_500), to_total_minor: shillings(14_850), reason: "Sibling discount",
    ...over,
  };
}

function report(rows: ApiDiscountReportRow[], voided = 0): ApiDiscountReport {
  return {
    term_id: "t1", academic_year_id: "y1", discounts: rows, voided_left_out: voided,
    totals: { discounts: rows.length, learners: new Set(rows.map((r) => r.learner_id)).size, discount_minor: rows.reduce((n, r) => n + r.discount_minor, 0) },
  };
}

const ROWS = [
  row({ id: "d1", learner_id: "l1", class_name: "Grade 10 North", form_level: 10, discount_minor: shillings(2_000), percent: null }),
  row({ id: "d2", learner_id: "l2", class_name: "Grade 4 East" }),
  row({ id: "d3", learner_id: "l2", class_name: "Grade 4 East", discount_minor: shillings(500), percent: 12.5, reason: "Early payment" }),
  row({ id: "d4", learner_id: "l3", class_name: null, form_level: null, given_by_name: null }),
];

describe("the fee discounts report", () => {
  it("groups the discounts by class, in the order a school reads its classes, learners without a class last", () => {
    const groups = discountGroups(ROWS);
    expect(groups.map((g) => [g.cls, g.rows.map((r) => r.id), g.discount])).toEqual([
      ["Grade 4 East", ["d2", "d3"], shillings(2_150)],
      ["Grade 10 North", ["d1"], shillings(2_000)],
      [NO_CLASS, ["d4"], shillings(1_650)],
    ]);
  });

  it("shows a percentage only when the discount was given as one", () => {
    expect(percentText(10)).toBe("10%");
    expect(percentText(12.5)).toBe("12.5%");
    expect(percentText(33.33)).toBe("33.33%");
    expect(percentText(null)).toBe("");
  });

  it("builds one spec for the screen, the sheet and the spreadsheet, with class and term totals", () => {
    const spec = feeDiscountsSpec({ report: report(ROWS, 1), country: "KE", yearLabel: "2027", termLabel: "Term 1" });
    expect(spec.title).toBe("Fee discounts");
    expect(spec.subtitle).toBe("2027 Term 1");
    expect(spec.columns.map((c) => c.header)).toEqual(["Adm no", "Learner", "Given on", "Fees", "Discount", "% of fees", "Before", "After", "Reason", "Given by"]);
    expect(reportRowCount(spec)).toBe(4);
    expect(spec.groups[0]!.totals![1]).toBe("1 learner");
    expect(spec.totals![1]).toBe("3 learners");
    expect(spec.totals![2]).toBe("4 discounts");
    const csv = reportCsv(spec, "Class");
    expect(csv).toContain("Class,Adm no,Learner,Given on,Fees,Discount,% of fees,Before,After,Reason,Given by");
    expect(csv).toContain("Early payment");
    expect(csv).toContain("12.5%");
    expect(spec.note).toMatch(/not discounted/);
  });

  it("says what the term's discounts come to, and the ones on voided invoices", () => {
    expect(discountsSummary(report([]), "Term 1", "KE")).toBe("No discounts have been given on Term 1's invoices.");
    expect(discountsSummary(report(ROWS), "Term 1", "KE")).toMatch(/^4 discounts given to 3 learners on Term 1's invoices: .*5,800 in all\.$/);
    expect(voidedNote(report(ROWS))).toBeNull();
    expect(voidedNote(report(ROWS, 1))).toBe("1 discount on an invoice that was voided later is left out.");
    expect(voidedNote(report(ROWS, 2))).toBe("2 discounts on invoices that were voided later are left out.");
  });
});
