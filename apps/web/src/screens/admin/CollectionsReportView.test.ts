import { describe, expect, it } from "vitest";
import { reportCsv, reportIsEmpty, reportRowCount } from "../../lib/reportOutput";
import {
  NO_DAYS, UNKNOWN_LEARNER, collectionsNote, collectionsSummarySpec, collectionsView, daysFrom, daysParams, methodBreakdown, pageIsBeforeRange, paymentsListSpec,
  type Payer, type ReceivedPayment,
} from "./CollectionsReportView";

let n = 0;
function pay(over: Partial<ReceivedPayment> = {}): ReceivedPayment {
  n += 1;
  return {
    id: `p${n}`, invoiceId: "inv1", at: "2026-03-10T08:00:00Z", method: "cash", reference: null, mpesaReceipt: null,
    amountMinor: 100_000, unappliedMinor: 0, ...over,
  };
}
const payers = new Map<string, Payer>([
  ["inv1", { name: "Aisha Wanjiru", admissionNo: "1042" }],
  ["inv2", { name: 'Brian, "BJ" Otieno', admissionNo: "1043" }],
  ["inv3", { name: "=HYPERLINK(\"x\")", admissionNo: "1044" }],
]);
const view = (payments: ReceivedPayment[], from = "2026-03-01", to = "2026-03-31") => collectionsView({ payments, payerByInvoice: payers, from, to });

describe("the days in the address", () => {
  it("are those another page's link names, and none on the plain page", () => {
    expect(daysFrom(new URLSearchParams("from=2026-08-24&to=2026-10-23"))).toEqual({ from: "2026-08-24", to: "2026-10-23" });
    expect(daysFrom(new URLSearchParams(""))).toEqual(NO_DAYS);
    expect(daysParams(NO_DAYS).toString()).toBe("");
  });

  it("read back the same, also with one day only and with a box that was emptied", () => {
    for (const days of [{ from: "2026-08-24", to: null }, { from: null, to: "2026-10-23" }, { from: "", to: "2026-10-23" }]) expect(daysFrom(daysParams(days))).toEqual(days);
  });
});

describe("collectionsView", () => {
  it("counts a payment on the school's day, first and last day of the range included", () => {
    const v = view([
      pay({ at: "2026-02-28T20:59:00Z" }), // 28 Feb 23:59 in Nairobi: before the range
      pay({ at: "2026-02-28T21:00:00Z" }), // 1 Mar 00:00: in
      pay({ at: "2026-03-31T20:59:00Z" }), // 31 Mar 23:59: in
      pay({ at: "2026-03-31T21:00:00Z" }), // 1 Apr 00:00: out
    ]);
    expect(v.count).toBe(2);
    expect(v.lines.map((l) => l.date)).toEqual(["2026-03-01", "2026-03-31"]);
  });

  it("totals by day and by method and they add up to the same whole as the list", () => {
    const v = view([
      pay({ at: "2026-03-10T08:00:00Z", method: "cash", amountMinor: 200_000 }),
      pay({ at: "2026-03-10T09:00:00Z", method: "mpesa", amountMinor: 500_050, mpesaReceipt: "SFC1" }),
      pay({ at: "2026-03-11T09:00:00Z", method: "mpesa", amountMinor: 300_000 }),
      pay({ at: "2026-03-11T10:00:00Z", method: "bank", amountMinor: 1_000_000 }),
    ]);
    expect(v.total).toBe(2_000_050);
    expect(v.methodTotals.mpesa).toEqual({ count: 2, amount: 800_050 });
    expect(v.days.map((d) => [d.date, d.count, d.total])).toEqual([["2026-03-10", 2, 700_050], ["2026-03-11", 2, 1_300_000]]);
    expect(v.days.reduce((a, d) => a + d.total, 0)).toBe(v.total);
    expect(v.lines.reduce((a, l) => a + l.amountMinor, 0)).toBe(v.total);
    const summary = collectionsSummarySpec(v, "KE");
    const list = paymentsListSpec(v, "KE");
    expect(summary.groups[0]!.totals!.at(-1)).toBe("KSh 20,000.50");
    expect(list.totals!.at(-1)).toBe("KSh 20,000.50");
  });

  it("orders the method columns cash, M-Pesa, bank, cheque, then any other, and leaves out a method nobody used", () => {
    const v = view([pay({ method: "cheque" }), pay({ method: "card" }), pay({ method: "mpesa" }), pay({ method: "cash" })]);
    expect(v.methods).toEqual(["cash", "mpesa", "cheque", "card"]);
    expect(collectionsSummarySpec(v, "KE").columns.map((c) => c.header)).toEqual(["Date", "Payments", "Cash", "M-Pesa", "Cheque", "card", "Total"]);
  });

  it("names the learner from the invoice, and says Unknown learner when it cannot", () => {
    const v = view([pay({ invoiceId: "inv1" }), pay({ invoiceId: "gone" })]);
    expect(v.lines.map((l) => l.learner)).toEqual(["Aisha Wanjiru", UNKNOWN_LEARNER]);
    expect(v.unnamed).toBe(1);
    expect(collectionsNote(v, "KE")).toContain("1 payment could not be matched to a learner");
  });

  it("includes money that could not be applied in the total and says so", () => {
    const v = view([pay({ amountMinor: 300_000, unappliedMinor: 50_000 })]);
    expect(v.total).toBe(300_000);
    expect(v.heldMinor).toBe(50_000);
    expect(collectionsNote(v, "KE")).toContain("KSh 500 of it could not be applied to an invoice");
    expect(collectionsNote(view([pay()]), "KE")).not.toContain("could not be applied");
  });

  it("is empty when nothing was received in the range", () => {
    const v = view([pay({ at: "2025-01-01T08:00:00Z" })]);
    expect(v.count).toBe(0);
    expect(reportIsEmpty(collectionsSummarySpec(v, "KE"))).toBe(true);
    expect(reportIsEmpty(paymentsListSpec(v, "KE"))).toBe(true);
    expect(collectionsSummarySpec(v, "KE").groups[0]!.totals).toEqual(["Total", "0", "KSh 0"]);
  });

  it("puts payments in time order within a day", () => {
    const v = view([pay({ id: "late", at: "2026-03-10T14:00:00Z" }), pay({ id: "early", at: "2026-03-10T05:00:00Z" })]);
    expect(v.lines.map((l) => l.id)).toEqual(["early", "late"]);
  });
});

describe("methodBreakdown", () => {
  it("lists each method with what it brought in and how many payments", () => {
    const v = view([pay({ method: "cash", amountMinor: 100_000 }), pay({ method: "cash", amountMinor: 50_000 }), pay({ method: "mpesa", amountMinor: 200_000 })]);
    expect(methodBreakdown(v, "KE")).toBe("Cash KSh 1,500 (2 payments) · M-Pesa KSh 2,000 (1 payment)");
  });
});

describe("paymentsListSpec", () => {
  it("has a group a day with the day's total under the amount column", () => {
    const v = view([pay({ at: "2026-03-10T08:00:00Z", amountMinor: 100_000 }), pay({ at: "2026-03-10T09:00:00Z", amountMinor: 250_000 }), pay({ at: "2026-03-12T09:00:00Z", amountMinor: 70_000 })]);
    const s = paymentsListSpec(v, "KE");
    expect(s.groups.map((g) => g.heading)).toEqual(["10 Mar 2026", "12 Mar 2026"]);
    expect(s.groups[0]!.totals).toEqual(["", "2 payments", "", "Day total", "KSh 3,500"]);
    expect(s.groups[1]!.totals).toEqual(["", "1 payment", "", "Day total", "KSh 700"]);
    expect(s.groups[0]!.totals).toHaveLength(s.columns.length);
    expect(reportRowCount(s)).toBe(3);
    expect(s.subtitle).toBe("1 Mar 2026 to 31 Mar 2026 · 3 payments");
  });

  it("says a single day once", () => {
    expect(paymentsListSpec(view([pay()], "2026-03-10", "2026-03-10"), "KE").subtitle).toBe("10 Mar 2026 · 1 payment");
  });

  it("downloads with the day first, quotes a name with a comma and a quote, and defuses a name that starts with =", () => {
    const v = view([
      pay({ invoiceId: "inv2", method: "mpesa", mpesaReceipt: "SFC1234ABC", amountMinor: 150_000 }),
      pay({ invoiceId: "inv3", at: "2026-03-10T09:00:00Z", method: "bank", reference: "SLIP 9" }),
    ]);
    const lines = reportCsv(paymentsListSpec(v, "KE"), "Date").split("\r\n");
    expect(lines[0]).toBe("\ufeffDate,Adm no,Learner,Method,Reference,Amount");
    expect(lines[1]).toBe('10 Mar 2026,1043,"Brian, ""BJ"" Otieno",M-Pesa,SFC1234ABC,"KSh 1,500"');
    expect(lines[2]).toContain(`'=HYPERLINK(""x"")`);
  });
});

describe("collectionsSummarySpec", () => {
  it("has a row a day, the method amounts blank where nothing came in, and totals under every column", () => {
    const v = view([pay({ method: "cash", amountMinor: 100_000 }), pay({ method: "mpesa", amountMinor: 400_000, at: "2026-03-11T08:00:00Z" })]);
    const s = collectionsSummarySpec(v, "KE");
    const first = s.groups[0]!.rows[0]!;
    expect(s.columns.map((c) => c.text(first))).toEqual(["10 Mar 2026", "1", "KSh 1,000", "", "KSh 1,000"]);
    expect(s.groups[0]!.totals).toEqual(["Total", "2", "KSh 1,000", "KSh 4,000", "KSh 5,000"]);
    expect(s.groups[0]!.totals).toHaveLength(s.columns.length);
    expect(s.note).toContain("By method: Cash KSh 1,000 (1 payment) · M-Pesa KSh 4,000 (1 payment).");
  });
});

describe("pageIsBeforeRange", () => {
  it("stops only when every payment on the page was created more than a day before the range starts", () => {
    expect(pageIsBeforeRange(["2026-02-27T10:00:00Z", "2026-02-20T10:00:00Z"], "2026-03-01")).toBe(true);
    expect(pageIsBeforeRange(["2026-02-27T10:00:00Z", "2026-02-28T10:00:00Z"], "2026-03-01")).toBe(false); // 28 Feb is within the day of grace
    expect(pageIsBeforeRange(["2026-03-02T10:00:00Z"], "2026-03-01")).toBe(false);
  });
  it("stops on an empty page, and keeps going on a payment whose time cannot be read", () => {
    expect(pageIsBeforeRange([], "2026-03-01")).toBe(true);
    expect(pageIsBeforeRange(["garbage"], "2026-03-01")).toBe(false);
  });
});
