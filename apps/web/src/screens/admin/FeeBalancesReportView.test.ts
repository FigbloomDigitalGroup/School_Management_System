import type { CollectionRow } from "@figbloom/shared";
import { describe, expect, it } from "vitest";
import { reportCsv, reportIsEmpty, reportRowCount } from "../../lib/reportOutput";
import { classPagesOf } from "../../lib/classPages";
import { NO_CLASS, balanceClassOf, balanceGroups, balanceOf, balancesSummary, feeBalancesSpec, statusLabel } from "./FeeBalancesReportView";

let n = 0;
function inv(over: Partial<CollectionRow> = {}): CollectionRow {
  n += 1;
  return {
    id: `i${n}`, studentName: `Learner ${n}`, admissionNo: `A${n}`, cls: "Grade 4", total: 1_000_000, charges: 0, paid: 0,
    dueOn: "2026-05-15", status: "unpaid", ...over,
  };
}
const spec = (rows: CollectionRow[], onlyOwing = true) => feeBalancesSpec({ rows, onlyOwing, country: "KE", yearLabel: "2026", termLabel: "Term 2" });

describe("balanceOf", () => {
  it("is billed less paid, and never below nothing", () => {
    expect(balanceOf({ total: 1_000_000, paid: 400_000 })).toBe(600_000);
    expect(balanceOf({ total: 1_000_000, paid: 1_000_000 })).toBe(0);
    expect(balanceOf({ total: 1_000_000, paid: 1_200_000 })).toBe(0);
  });
});

describe("balanceGroups", () => {
  it("groups by class in reading order and puts the largest balance first in each class", () => {
    const g = balanceGroups([
      inv({ cls: "Grade 10", total: 500_000 }),
      inv({ cls: "Grade 2", total: 300_000, studentName: "Small" }),
      inv({ cls: "Grade 2", total: 900_000, studentName: "Big" }),
      inv({ cls: "Grade 2", total: 600_000, studentName: "Mid" }),
    ], true);
    expect(g.map((x) => x.cls)).toEqual(["Grade 2", "Grade 10"]);
    expect(g[0]!.rows.map((r) => r.name)).toEqual(["Big", "Mid", "Small"]);
  });

  it("breaks a tie on balance by name, then admission number, so the order is the same every time", () => {
    const g = balanceGroups([
      inv({ studentName: "Zed", admissionNo: "9", total: 100_000 }),
      inv({ studentName: "Abel", admissionNo: "2", total: 100_000 }),
      inv({ studentName: "Abel", admissionNo: "1", total: 100_000 }),
    ], true);
    expect(g[0]!.rows.map((r) => `${r.name}/${r.admissionNo}`)).toEqual(["Abel/1", "Abel/2", "Zed/9"]);
  });

  it("totals each class and keeps a learner with no class last under its own heading", () => {
    const g = balanceGroups([
      inv({ cls: "—", total: 200_000, paid: 50_000 }),
      inv({ cls: "Form 1", total: 1_000_000, paid: 250_000 }),
      inv({ cls: "Form 1", total: 500_000, paid: 0 }),
    ], true);
    expect(g.map((x) => x.cls)).toEqual(["Form 1", NO_CLASS]);
    expect(g[0]).toMatchObject({ billed: 1_500_000, paid: 250_000, balance: 1_250_000 });
    expect(g[1]).toMatchObject({ billed: 200_000, paid: 50_000, balance: 150_000 });
  });

  it("leaves out learners who owe nothing when asked, and lists them (largest balance still first) when not", () => {
    const rows = [
      inv({ studentName: "Cleared", total: 800_000, paid: 800_000, status: "paid" }),
      inv({ studentName: "Over", total: 800_000, paid: 900_000, status: "paid" }),
      inv({ studentName: "Owes", total: 800_000, paid: 100_000, status: "part_paid" }),
    ];
    expect(balanceGroups(rows, true)[0]!.rows.map((r) => r.name)).toEqual(["Owes"]);
    expect(balanceGroups(rows, false)[0]!.rows.map((r) => r.name)).toEqual(["Owes", "Cleared", "Over"]);
  });

  it("keeps one class when asked, and each row carries its invoice and class", () => {
    const rows = [inv({ cls: "Grade 2" }), inv({ cls: "—", studentName: "Nobody" }), inv({ cls: "Grade 3" })];
    expect(balanceGroups(rows, true, "Grade 3").map((g) => [g.cls, g.rows.length])).toEqual([["Grade 3", 1]]);
    const [noClass] = balanceGroups(rows, true, NO_CLASS);
    expect(noClass!.rows.map((r) => [r.invoiceId, r.cls, r.name])).toEqual([[rows[1]!.id, NO_CLASS, "Nobody"]]);
    expect(classPagesOf(rows, balanceClassOf).map((p) => p.key)).toEqual(["Grade 2", "Grade 3", NO_CLASS]);
  });

  it("does not let an overpayment cancel the balance of the learners beside it", () => {
    const g = balanceGroups([inv({ total: 100_000, paid: 400_000, status: "paid" }), inv({ total: 300_000, paid: 0 })], false);
    expect(g[0]!.balance).toBe(300_000);
    expect(g[0]!.paid).toBe(400_000);
  });
});

describe("statusLabel", () => {
  const row = (status: CollectionRow["status"], paid: number, billed = 100_000, overpaid = 0) => ({ status, paid, billed, overpaid });
  it("uses the words of the Fees page", () => {
    expect(statusLabel(row("unpaid", 0), "KE")).toBe("Nothing paid");
    expect(statusLabel(row("part_paid", 5), "KE")).toBe("Part paid");
    expect(statusLabel(row("overdue", 0), "KE")).toBe("Overdue");
    expect(statusLabel(row("overdue", 5), "KE")).toBe("Overdue · part paid");
    expect(statusLabel(row("paid", 100_000), "KE")).toBe("Paid");
  });
  it("says how much was overpaid", () => {
    expect(statusLabel(row("paid", 150_000, 100_000, 50_000), "KE")).toBe("Paid · overpaid by KSh 500");
  });
});

describe("balancesSummary", () => {
  it("counts the invoices that owe and adds up what is owed, as the Fees page's Outstanding does", () => {
    const s = balancesSummary([inv({ total: 100_000, paid: 0 }), inv({ total: 100_000, paid: 100_000, status: "paid" }), inv({ total: 100_000, paid: 250_000, status: "paid" }), inv({ total: 90_000, paid: 40_000 })]);
    expect(s).toEqual({ invoices: 4, owing: 2, outstanding: 150_000 });
  });
});

describe("feeBalancesSpec", () => {
  it("prints one class when one is shown, and says which in the subtitle", () => {
    const rows = [inv({ cls: "Grade 2" }), inv({ cls: "Grade 3" }), inv({ cls: "Grade 3" })];
    const s = feeBalancesSpec({ rows, onlyOwing: true, onlyClass: "Grade 3", country: "KE", yearLabel: "2026", termLabel: "Term 2" });
    expect(s.groups.map((g) => [g.heading, g.rows.length])).toEqual([["Grade 3", 2]]);
    expect(s.subtitle).toBe("2026 Term 2 · Grade 3 · learners who owe");
    expect(spec(rows).subtitle).toBe("2026 Term 2 · learners who owe");
  });

  it("has a column list the totals lines line up under", () => {
    const s = spec([inv({ total: 1_050_050, paid: 50 })]);
    expect(s.groups[0]!.totals).toHaveLength(s.columns.length);
    expect(s.totals).toHaveLength(s.columns.length);
  });

  it("totals add up: the grand total is the sum of the classes", () => {
    const s = spec([inv({ cls: "A", total: 100_000 }), inv({ cls: "B", total: 250_000, paid: 50_000 })]);
    expect(s.groups.map((g) => g.totals![4])).toEqual(["KSh 1,000", "KSh 2,000"]);
    expect(s.totals![2]).toBe("KSh 3,500");
    expect(s.totals![3]).toBe("KSh 500");
    expect(s.totals![4]).toBe("KSh 3,000");
  });

  it("shows cents rather than rounding them away", () => {
    const s = spec([inv({ total: 1_000_050, paid: 0 })]);
    expect(s.groups[0]!.rows.length).toBe(1);
    expect(s.columns[2]!.text(s.groups[0]!.rows[0]!)).toBe("KSh 10,000.50");
  });

  it("is empty (so Print and Download stay off) when nobody owes", () => {
    const s = spec([inv({ total: 100_000, paid: 100_000, status: "paid" })]);
    expect(reportIsEmpty(s)).toBe(true);
    expect(reportRowCount(s)).toBe(0);
    expect(reportIsEmpty(spec([]))).toBe(true);
  });

  it("says in the subtitle whether it lists only the learners who owe", () => {
    expect(spec([inv()]).subtitle).toBe("2026 Term 2 · learners who owe");
    expect(spec([inv()], false).subtitle).toBe("2026 Term 2 · all learners billed");
  });

  it("downloads with the class as its first column and one line a learner, and keeps a name with a comma, a quote or a leading = safe", () => {
    const s = spec([
      inv({ cls: "Grade 4 East", studentName: 'Achieng, "Ann"', admissionNo: "1001", total: 200_000, paid: 50_000, status: "part_paid" }),
      inv({ cls: "Grade 4 East", studentName: "=cmd|' /C calc'!A0", admissionNo: "1002", total: 100_000 }),
    ]);
    const lines = reportCsv(s, "Class").split("\r\n");
    expect(lines[0]).toBe("\ufeffClass,Adm no,Learner,Billed,Paid,Balance,Due,Status");
    expect(lines[1]).toBe('Grade 4 East,1001,"Achieng, ""Ann""","KSh 2,000",KSh 500,"KSh 1,500",15 May 2026,Part paid');
    expect(lines[2]!.startsWith("Grade 4 East,1002,")).toBe(true);
    expect(lines[2]).not.toMatch(/,=cmd/);
    expect(lines[2]).toContain("'=cmd");
    expect(lines).toHaveLength(4); // header, two learners, the trailing newline
  });
});
