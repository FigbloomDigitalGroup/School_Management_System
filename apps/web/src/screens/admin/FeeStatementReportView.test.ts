import { describe, expect, it } from "vitest";
import { reportCsv, reportIsEmpty } from "../../lib/reportOutput";
import {
  feeStatementSpec, methodLabel, statementEntries, statementNote, statementTotals, type StatementInvoice, type StatementLearner, type StatementPayment,
} from "./FeeStatementReportView";

const learner: StatementLearner = { name: "Aisha Wanjiru", admissionNo: "1042", className: "Grade 4 East" };

function invoice(over: Partial<StatementInvoice> = {}): StatementInvoice {
  return { id: "inv1", termLabel: "2026 Term 1", createdAt: "2026-01-05T08:00:00Z", dueOn: "2026-02-15", totalMinor: 1_000_000, balanceMinor: 0, ...over };
}
function payment(over: Partial<StatementPayment> = {}): StatementPayment {
  return {
    id: "p1", invoiceId: "inv1", at: "2026-01-20T10:00:00Z", method: "cash", reference: null, mpesaReceipt: null,
    amountMinor: 400_000, appliedMinor: 400_000, unappliedMinor: 0, ...over,
  };
}
const build = (invoices: StatementInvoice[], payments: StatementPayment[], over: { learner?: StatementLearner; voided?: number } = {}) =>
  feeStatementSpec({ learner: over.learner ?? learner, invoices, payments, voidedInvoices: over.voided ?? 0, country: "KE" });

describe("statementEntries", () => {
  it("puts every term's invoices and payments in date order with a running balance", () => {
    const e = statementEntries({
      country: "KE",
      invoices: [
        invoice({ id: "t2", termLabel: "2026 Term 2", createdAt: "2026-05-04T08:00:00Z", totalMinor: 1_200_000, balanceMinor: 1_200_000 }),
        invoice({ id: "t1", balanceMinor: 600_000 }),
      ],
      payments: [payment({ id: "pa", invoiceId: "t1" })],
    });
    expect(e.map((x) => [x.date, x.kind, x.balance])).toEqual([
      ["2026-01-05", "invoice", 1_000_000],
      ["2026-01-20", "payment", 600_000],
      ["2026-05-04", "invoice", 1_800_000],
    ]);
  });

  it("lists an invoice before a payment made the same day, whatever the clock says", () => {
    const e = statementEntries({
      country: "KE",
      invoices: [invoice({ createdAt: "2026-01-05T15:00:00Z" })],
      payments: [payment({ at: "2026-01-05T06:00:00Z" })],
    });
    expect(e.map((x) => x.kind)).toEqual(["invoice", "payment"]);
    expect(e[1]!.balance).toBe(600_000);
  });

  it("files a payment on the school's day, not the UTC day", () => {
    const e = statementEntries({ country: "KE", invoices: [], payments: [payment({ at: "2026-03-02T21:30:00Z" })] });
    expect(e[0]!.date).toBe("2026-03-03");
  });

  it("takes what reached the invoice, falls back to the whole amount, and names money that was held", () => {
    const e = statementEntries({
      country: "KE",
      invoices: [invoice()],
      payments: [
        payment({ id: "a", amountMinor: 300_000, appliedMinor: 250_000, unappliedMinor: 50_000 }),
        payment({ id: "b", at: "2026-01-21T10:00:00Z", amountMinor: 100_000, appliedMinor: null, unappliedMinor: null }),
      ],
    });
    expect(e[1]!.paid).toBe(250_000);
    expect(e[1]!.description).toContain("KSh 500 received above the balance is held, not applied");
    expect(e[2]!.paid).toBe(100_000);
  });

  it("shows a balance in the family's favour as negative, then credit in the sheet", () => {
    const spec = build([invoice({ totalMinor: 500_000, balanceMinor: 0 })], [payment({ amountMinor: 500_000, appliedMinor: 500_000 }), payment({ id: "p2", at: "2026-01-25T10:00:00Z", amountMinor: 100_000, appliedMinor: 100_000 })]);
    const last = spec.groups[0]!.rows.at(-1)!;
    expect(last.balance).toBe(-100_000);
    expect(spec.columns[5]!.text(last)).toBe("KSh 1,000 credit");
  });

  it("uses the M-Pesa receipt as the reference of an M-Pesa payment and the slip or receipt number otherwise", () => {
    const e = statementEntries({
      country: "KE",
      invoices: [],
      payments: [
        payment({ id: "m", method: "mpesa", mpesaReceipt: "SFC1234ABC", reference: "ignored" }),
        payment({ id: "b", at: "2026-01-21T10:00:00Z", method: "bank", reference: "SLIP 77" }),
        payment({ id: "c", at: "2026-01-22T10:00:00Z", method: "cash", reference: null }),
      ],
    });
    expect(e.map((x) => x.reference)).toEqual(["SFC1234ABC", "SLIP 77", ""]);
    expect(e[0]!.description).toBe("Payment, M-Pesa");
  });
});

describe("statementTotals", () => {
  it("adds up what was billed and paid and leaves the closing balance", () => {
    const e = statementEntries({ country: "KE", invoices: [invoice()], payments: [payment()] });
    expect(statementTotals(e)).toEqual({ billed: 1_000_000, paid: 400_000, closing: 600_000 });
    expect(statementTotals([])).toEqual({ billed: 0, paid: 0, closing: 0 });
  });
});

describe("statementNote", () => {
  const entries = statementEntries({ country: "KE", invoices: [invoice()], payments: [payment()] });
  it("is quiet when the statement adds up to the invoices' own balances", () => {
    const note = statementNote({ invoices: [invoice({ balanceMinor: 600_000 })], entries, voidedInvoices: 0, country: "KE" });
    expect(note).not.toContain("CHECK BEFORE HANDING OUT");
  });
  it("says so, with both figures, when it does not", () => {
    const note = statementNote({ invoices: [invoice({ balanceMinor: 550_000 })], entries, voidedInvoices: 0, country: "KE" });
    expect(note).toContain("CHECK BEFORE HANDING OUT");
    expect(note).toContain("KSh 6,000");
    expect(note).toContain("KSh 5,500");
  });
  it("says how many cancelled invoices were left out", () => {
    expect(statementNote({ invoices: [], entries: [], voidedInvoices: 1, country: "KE" })).toContain("1 cancelled invoice is left out.");
    expect(statementNote({ invoices: [], entries: [], voidedInvoices: 3, country: "KE" })).toContain("3 cancelled invoices are left out.");
  });
});

describe("feeStatementSpec", () => {
  it("names the learner, their admission number and class under the title", () => {
    expect(build([invoice()], [payment()]).subtitle).toBe("Aisha Wanjiru · Adm no 1042 · Grade 4 East");
    expect(build([invoice()], [], { learner: { ...learner, className: null } }).subtitle).toBe("Aisha Wanjiru · Adm no 1042");
  });

  it("closes with the totals under the columns", () => {
    const spec = build([invoice({ balanceMinor: 600_000 })], [payment()]);
    expect(spec.groups[0]!.totals).toEqual(["", "Closing balance", "", "KSh 10,000", "KSh 4,000", "KSh 6,000"]);
    expect(spec.groups[0]!.totals).toHaveLength(spec.columns.length);
  });

  it("is empty, so Print and Download stay off, for a learner who was never billed", () => {
    expect(reportIsEmpty(build([], []))).toBe(true);
  });

  it("keeps cents and zero amounts right", () => {
    const spec = build([invoice({ totalMinor: 1_000_050, balanceMinor: 1_000_050 })], []);
    expect(spec.columns[3]!.text(spec.groups[0]!.rows[0]!)).toBe("KSh 10,000.50");
    expect(spec.columns[4]!.text(spec.groups[0]!.rows[0]!)).toBe("");
  });

  it("downloads one line a row; a reference with a comma or quote is quoted and one starting with = is defused", () => {
    const csv = reportCsv(build([invoice()], [payment({ method: "bank", reference: 'SLIP "7", ok' }), payment({ id: "p2", at: "2026-01-21T10:00:00Z", method: "cheque", reference: "=1+1" })]));
    const lines = csv.split("\r\n");
    expect(lines[0]).toBe("\ufeffDate,Details,Reference,Billed,Paid,Balance");
    expect(lines[1]).toBe('5 Jan 2026,"Fees billed, 2026 Term 1 (due 15 Feb 2026)",,"KSh 10,000",,"KSh 10,000"');
    expect(lines[2]).toContain('"SLIP ""7"", ok"');
    expect(lines[3]).toContain(",'=1+1,");
  });
});

describe("methodLabel", () => {
  it("uses the short names the Fees page uses, and shows a method it does not know as it came", () => {
    expect(methodLabel("mpesa")).toBe("M-Pesa");
    expect(methodLabel("cash")).toBe("Cash");
    expect(methodLabel("card")).toBe("card");
  });
});
