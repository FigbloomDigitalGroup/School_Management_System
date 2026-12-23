import { describe, expect, it } from "vitest";
import { classPagesOf } from "../../lib/classPages";
import { reportCsv, reportRowCount } from "../../lib/reportOutput";
import {
  NO_CLASS, amountText, breakdownClasses, classOf, breakdownColumns, breakdownGroups, breakdownInvoiceOf, breakdownSummary, feeBreakdownSpec, invoicesNotAddingUp,
  type BreakdownDetail, type BreakdownInvoice, type BreakdownLine,
} from "./FeeBreakdownReportView";

const KSH = 100;
const line = (feeItemId: string, name: string, shillings: number, categoryName: string | null = "Tuition", categoryOrder = 1): BreakdownLine =>
  ({ feeItemId, name, amount: shillings * KSH, categoryName, categoryOrder });

let n = 0;
function inv(over: Partial<BreakdownInvoice> & { lines?: BreakdownLine[] } = {}): BreakdownInvoice {
  n += 1;
  const lines = over.lines ?? [line("tuition-g4", "Tuition", 10_000)];
  const charges = over.charges ?? 0;
  const adjustments = over.adjustments ?? 0;
  return {
    id: `i${n}`, admissionNo: `A${n}`, name: `Learner ${n}`, cls: "Grade 4", paid: 0,
    total: lines.reduce((s, l) => s + l.amount, 0) + charges + adjustments,
    ...over, lines, charges, adjustments,
  };
}

// the term's fee items: two year-group items of one Tuition fee, the transport fee, lunch under Meals
const feeNameOf = new Map([
  ["tuition-g4", "Tuition"], ["tuition-g5", "Tuition"], ["transport", "Transport"], ["lunch", "Lunch"], ["trip", "Trip"],
]);
const transportLine = (band: string, shillings: number) => line("transport", `Transport, ${band} (two way)`, shillings, "Transport", 3);
const lunchLine = (shillings: number) => line("lunch", "Lunch", shillings, "Meals", 2);

const spec = (invoices: BreakdownInvoice[], over: Partial<Parameters<typeof feeBreakdownSpec>[0]> = {}) =>
  feeBreakdownSpec({ invoices, feeNameOf, mode: "fee", onlyClass: null, country: "KE", yearLabel: "2026", termLabel: "Term 1", ...over });
const texts = (s: ReturnType<typeof spec>, gi: number, ri: number) => s.columns.map((c) => c.text(s.groups[gi]!.rows[ri]!));

describe("breakdownColumns", () => {
  it("puts every transport band and every year group of a fee in the fee's one column, in the school's heading order", () => {
    const cols = breakdownColumns([
      inv({ lines: [line("tuition-g4", "Tuition", 10_000), transportLine("Zone A", 6_000), lunchLine(4_000)] }),
      inv({ lines: [line("tuition-g5", "Tuition", 12_000), transportLine("Zone B", 8_000)] }),
    ], "fee", feeNameOf);
    expect(cols.map((c) => c.header)).toEqual(["Tuition", "Lunch", "Transport"]);
  });

  it("puts lines with no heading last and keeps the line's own name when its fee item is unknown", () => {
    const cols = breakdownColumns([inv({ lines: [line("gone", "Old levy", 500, null, 0), line("tuition-g4", "Tuition", 10_000)] })], "fee", feeNameOf);
    expect(cols.map((c) => c.header)).toEqual(["Tuition", "Old levy"]);
  });

  it("tells apart one fee name under two headings", () => {
    const cols = breakdownColumns([
      inv({ lines: [line("trip", "Trip", 1_000, "Activities", 4), line("trip", "Trip", 2_000, "Boarding", 5)] }),
    ], "fee", feeNameOf);
    expect(cols.map((c) => c.header)).toEqual(["Trip (Activities)", "Trip (Boarding)"]);
  });

  it("is one column per heading in heading mode, and one 'Fees' column when the school uses no headings", () => {
    const withHeadings = [inv({ lines: [line("tuition-g4", "Tuition", 10_000), lunchLine(4_000), line("x", "Levy", 100, null, 0)] })];
    expect(breakdownColumns(withHeadings, "category", feeNameOf).map((c) => c.header)).toEqual(["Tuition", "Meals", "Other"]);
    const without = [inv({ lines: [line("tuition-g4", "Tuition", 10_000, null, 0), line("lunch", "Lunch", 4_000, null, 0)] })];
    expect(breakdownColumns(without, "category", feeNameOf).map((c) => c.header)).toEqual(["Fees"]);
  });
});

describe("breakdownGroups", () => {
  it("is a table per class in reading order, no class last, learners by name", () => {
    const g = breakdownGroups([
      inv({ cls: "Grade 10", name: "Zed" }),
      inv({ cls: "—", name: "Nobody" }),
      inv({ cls: "Grade 2", name: "Wanjiku" }),
      inv({ cls: "Grade 2", name: "Akinyi" }),
    ], "fee", feeNameOf);
    expect(g.map((x) => x.cls)).toEqual(["Grade 2", "Grade 10", NO_CLASS]);
    expect(g[0]!.rows.map((r) => r.name)).toEqual(["Akinyi", "Wanjiku"]);
  });

  it("keeps one class when asked", () => {
    const invoices = [inv({ cls: "Grade 2" }), inv({ cls: "Grade 3" }), inv({ cls: "Grade 3" })];
    expect(breakdownGroups(invoices, "fee", feeNameOf, "Grade 3").map((g) => [g.cls, g.rows.length])).toEqual([["Grade 3", 2]]);
    expect(breakdownClasses(invoices)).toEqual(["Grade 2", "Grade 3"]);
  });

  it("gives each row its invoice and class, so a learner's name on the screen opens their invoice", () => {
    const a = inv({ cls: "Grade 2", name: "Akinyi" });
    const b = inv({ cls: "—", name: "Nobody" });
    const g = breakdownGroups([a, b], "fee", feeNameOf);
    expect(g.flatMap((x) => x.rows.map((r) => [r.invoiceId, r.cls]))).toEqual([[a.id, "Grade 2"], [b.id, NO_CLASS]]);
  });

  it("has a class page for each class it lists, in the same order as its tables", () => {
    const invoices = [inv({ cls: "Grade 10" }), inv({ cls: "—" }), inv({ cls: "Grade 2" }), inv({ cls: "Grade 2" })];
    const pages = classPagesOf(invoices, classOf);
    expect(pages.map((p) => [p.key, p.count])).toEqual([["Grade 2", 2], ["Grade 10", 1], [NO_CLASS, 1]]);
    expect(pages.map((p) => p.key)).toEqual(breakdownGroups(invoices, "fee", feeNameOf).map((x) => x.cls));
    // the key a page gives is the one the report keeps a class by
    expect(breakdownGroups(invoices, "fee", feeNameOf, pages[2]!.key).map((x) => x.cls)).toEqual([NO_CLASS]);
  });

  it("adds up two lines of one fee and works out the balance, never below nothing", () => {
    const [g] = breakdownGroups([
      inv({ lines: [line("tuition-g4", "Tuition", 10_000), line("tuition-g4", "Tuition", 1_000)], paid: 12_000 * KSH }),
    ], "fee", feeNameOf);
    const row = g!.rows[0]!;
    expect([...row.amounts.values()]).toEqual([11_000 * KSH]);
    expect(row.balance).toBe(0);
  });
});

describe("feeBreakdownSpec", () => {
  it("lists each fee, then total billed, paid and balance, with a blank where a learner was not billed a fee", () => {
    const s = spec([
      inv({ name: "Akinyi", admissionNo: "101", lines: [line("tuition-g4", "Tuition", 10_000), transportLine("Zone A", 6_000)], paid: 4_000 * KSH }),
      inv({ name: "Baraka", admissionNo: "102", lines: [line("tuition-g4", "Tuition", 10_000)] }),
    ]);
    expect(s.columns.map((c) => c.header)).toEqual(["Adm no", "Learner", "Tuition", "Transport", "Total billed", "Paid", "Balance"]);
    expect(texts(s, 0, 0)).toEqual(["101", "Akinyi", "10,000", "6,000", "16,000", "4,000", "12,000"]);
    expect(texts(s, 0, 1)).toEqual(["102", "Baraka", "10,000", "", "10,000", "0", "10,000"]);
    expect(s.groups[0]!.totals).toEqual(["", "2 learners", "20,000", "6,000", "26,000", "4,000", "22,000"]);
    expect(s.totals).toEqual(["", "", "20,000", "6,000", "26,000", "4,000", "22,000"]);
    expect(s.subtitle).toBe("2026 Term 1 · all classes · by fee · amounts in KSh");
    expect(s).toMatchObject({ dense: true, landscape: true, title: "Fee breakdown" });
  });

  it("shows other charges and adjustments only when an invoice of the term has them, and the row still adds up to its total", () => {
    const s = spec([
      inv({ lines: [line("tuition-g4", "Tuition", 10_000)], charges: 500 * KSH, adjustments: -1_000 * KSH }),
      inv({ cls: "Grade 5", lines: [line("tuition-g5", "Tuition", 12_000)] }),
    ]);
    expect(s.columns.map((c) => c.header)).toEqual(["Adm no", "Learner", "Tuition", "Other charges", "Adjustments", "Total billed", "Paid", "Balance"]);
    expect(texts(s, 0, 0).slice(2)).toEqual(["10,000", "500", "-1,000", "9,500", "0", "9,500"]);
    expect(texts(s, 1, 0).slice(2)).toEqual(["12,000", "0", "0", "12,000", "0", "12,000"]);
  });

  it("totals one class only when a class is picked, and says so", () => {
    const s = spec([inv({ cls: "Grade 2" }), inv({ cls: "Grade 3" }), inv({ cls: "Grade 3" })], { onlyClass: "Grade 3" });
    expect(reportRowCount(s)).toBe(2);
    expect(s.groups[0]!.totals?.[1]).toBe("2 learners");
    expect(s.totals?.slice(2, 3)).toEqual(["20,000"]);
    expect(s.subtitle).toContain("Grade 3");
  });

  it("downloads one CSV row per learner with the class first and figures a spreadsheet reads", () => {
    const s = spec([inv({ name: "Akinyi", admissionNo: "101", lines: [line("tuition-g4", "Tuition", 10_000), lunchLine(4_000)] })], { mode: "category" });
    const csv = reportCsv(s, "Class").replace(/^\uFEFF/, "").trim().split(/\r?\n/);
    expect(csv[0]).toBe("Class,Adm no,Learner,Tuition,Meals,Total billed,Paid,Balance");
    expect(csv[1]).toBe('Grade 4,101,Akinyi,"10,000","4,000","14,000",0,"14,000"');
    expect(csv).toHaveLength(2);
  });
});

describe("breakdownInvoiceOf: a fee taken off the invoice (migration 205)", () => {
  const who = { id: "inv-1", admissionNo: "A1", name: "Amani Otieno", cls: "Grade 4" };
  const apiLine = (id: string, feeItemId: string, name: string, shillings: number): BreakdownDetail["lines"][number] =>
    ({ id, fee_item_id: feeItemId, name, amount_minor: shillings * KSH, category_name: "Tuition", category_order: 1 });
  // Tuition 10,000 and Lunch 4,000 billed; Lunch taken off (-4,000); a 500 charge on top: 10,500 billed
  const detail = (over: Partial<BreakdownDetail> = {}): BreakdownDetail => ({
    invoice: { charges_minor: 500 * KSH, adjustments_minor: -4_000 * KSH, total_minor: 10_500 * KSH, paid_minor: 2_000 * KSH },
    lines: [apiLine("l1", "tuition-g4", "Tuition", 10_000), apiLine("l2", "lunch", "Lunch", 4_000)],
    adjustments: [{ removed_line_id: "l2" }],
    ...over,
  });

  it("leaves the taken-off line out of the fee columns and puts its amount back into the adjustments figure", () => {
    const row = breakdownInvoiceOf(who, detail());
    expect(row.lines.map((l) => [l.feeItemId, l.amount])).toEqual([["tuition-g4", 10_000 * KSH]]);
    expect(row).toMatchObject({ id: "inv-1", admissionNo: "A1", name: "Amani Otieno", cls: "Grade 4", charges: 500 * KSH, adjustments: 0, total: 10_500 * KSH, paid: 2_000 * KSH });
    expect(invoicesNotAddingUp([row])).toBe(0);
  });

  it("keeps the other changes of the total in the adjustments figure", () => {
    // a 700 correction down as well: 9,800
    const row = breakdownInvoiceOf(who, detail({
      invoice: { charges_minor: 500 * KSH, adjustments_minor: -4_700 * KSH, total_minor: 9_800 * KSH, paid_minor: 0 },
      adjustments: [{ removed_line_id: "l2" }, { removed_line_id: null }],
    }));
    expect(row.adjustments).toBe(-700 * KSH);
    expect(invoicesNotAddingUp([row])).toBe(0);
  });

  it("reads an invoice with nothing taken off as it always did", () => {
    const row = breakdownInvoiceOf(who, detail({
      invoice: { charges_minor: 0, adjustments_minor: -1_000 * KSH, total_minor: 13_000 * KSH, paid_minor: 0 },
      adjustments: [{ removed_line_id: null }, {}],
    }));
    expect(row.lines.map((l) => l.name)).toEqual(["Tuition", "Lunch"]);
    expect(row.adjustments).toBe(-1_000 * KSH);
    expect(invoicesNotAddingUp([row])).toBe(0);
  });

  it("bills a fee put back (migration 210) in its column again, and its pair of changes leaves the adjustments figure alone", () => {
    // Lunch taken off (-4,000) and put back (+4,000): 14,500 billed with the 500 charge
    const row = breakdownInvoiceOf(who, detail({
      invoice: { charges_minor: 500 * KSH, adjustments_minor: 0, total_minor: 14_500 * KSH, paid_minor: 0 },
      adjustments: [{ id: "r1", removed_line_id: "l2" }, { id: "p1", removed_line_id: null, restores_adjustment_id: "r1" }],
    }));
    expect(row.lines.map((l) => [l.name, l.amount])).toEqual([["Tuition", 10_000 * KSH], ["Lunch", 4_000 * KSH]]);
    expect(row.adjustments).toBe(0);
    expect(invoicesNotAddingUp([row])).toBe(0);
    // taken off once more after that: off again
    const again = breakdownInvoiceOf(who, detail({
      adjustments: [{ id: "r1", removed_line_id: "l2" }, { id: "p1", restores_adjustment_id: "r1" }, { id: "r2", removed_line_id: "l2" }],
    }));
    expect(again.lines.map((l) => l.name)).toEqual(["Tuition"]);
    expect(invoicesNotAddingUp([again])).toBe(0);
  });

  it("gives a line with no heading the no-heading values, and a fee taken off no column of its own", () => {
    const row = breakdownInvoiceOf(who, detail({
      lines: [{ id: "l1", fee_item_id: "tuition-g4", name: "Tuition", amount_minor: 10_000 * KSH }, apiLine("l2", "lunch", "Lunch", 4_000)],
    }));
    expect(row.lines).toEqual([{ feeItemId: "tuition-g4", name: "Tuition", amount: 10_000 * KSH, categoryName: null, categoryOrder: 0 }]);
    expect(breakdownColumns([row], "fee", feeNameOf).map((c) => c.header)).toEqual(["Tuition"]);
    expect(breakdownGroups([row], "fee", feeNameOf)[0]!.rows[0]!.total).toBe(10_500 * KSH);
  });
});

describe("amountText, breakdownSummary, invoicesNotAddingUp", () => {
  it("writes a figure with no currency, cents only when there are some", () => {
    expect(amountText(1_250_000, "KE")).toBe("12,500");
    expect(amountText(1_250_050, "KE")).toBe("12,500.50");
    expect(amountText(-100_000, "KE")).toBe("-1,000");
  });

  it("sums the learners shown", () => {
    const g = breakdownGroups([inv({ paid: 2_000 * KSH }), inv({ paid: 12_000 * KSH })], "fee", feeNameOf);
    expect(breakdownSummary(g)).toEqual({ learners: 2, billed: 20_000 * KSH, paid: 14_000 * KSH, balance: 8_000 * KSH });
  });

  it("names an invoice whose lines, charges and adjustments do not make its total", () => {
    expect(invoicesNotAddingUp([inv(), inv({ total: 1 })])).toBe(1);
  });
});
