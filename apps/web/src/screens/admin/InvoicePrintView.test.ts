import { describe, expect, it } from "vitest";
import type { ApiInvoiceDetail } from "@figbloom/shared";
import { buildInvoicePrintDoc, invoicePrintTitle, invoiceRef } from "./InvoicePrintView";

const money = (minor: number) => `KSh ${(minor / 100).toLocaleString("en-KE")}`;

function detail(over: Partial<ApiInvoiceDetail> = {}): ApiInvoiceDetail {
  return {
    invoice: {
      id: "abcdef12-3456-7890-abcd-ef1234567890",
      tenantId: "t-1",
      learner_id: "l-1",
      term_id: "term-1",
      currency: "KES",
      due_on: "2026-02-15",
      lines_minor: 1500_000,
      charges_minor: 200_000,
      adjustments_minor: -150_000,
      total_minor: 1550_000,
      paid_minor: 500_000,
      balance_minor: 1050_000,
      overpaid_minor: 0,
      unapplied_minor: 0,
      status: "part_paid",
      billing_run_id: "run-1",
      created_at: "2026-01-05T08:00:00Z",
      voided_at: null,
      void_reason: null,
    },
    lines: [
      { id: "ln-1", fee_item_id: "fi-1", name: "Tuition", amount_minor: 1200_000, category_name: "Compulsory", category_order: 10 },
      { id: "ln-2", fee_item_id: "fi-2", name: "Extra tuition", amount_minor: 300_000, category_name: "Compulsory", category_order: 10 },
    ],
    charges: [
      { id: "ch-1", inventory_issue_id: null, amount_minor: 200_000, reason: "School trip", created_by: "u-1", created_at: "2026-01-10T08:00:00Z", voided_at: null, void_reason: null },
      { id: "ch-2", inventory_issue_id: null, amount_minor: 50_000, reason: "Cancelled item", created_by: "u-1", created_at: "2026-01-11T08:00:00Z", voided_at: "2026-01-12T08:00:00Z", void_reason: "Added in error" },
    ],
    adjustments: [
      { id: "ad-1", from_total_minor: 1700_000, to_total_minor: 1550_000, delta_minor: -150_000, reason: "Sibling discount", created_by: "u-1", created_at: "2026-01-14T08:00:00Z", kind: "discount", discount_percent: 10, removed_line_id: null, restores_adjustment_id: null, restored_line_id: null },
    ],
    ...over,
  };
}

describe("InvoicePrintView", () => {
  it("formats invoice reference and PDF filename title to match server PDF", () => {
    expect(invoiceRef("abcdef12-3456-7890-abcd-ef1234567890")).toBe("FIG-ABCDEF12");
    expect(invoicePrintTitle("Alliance High", "Amina Hassan", "Term 1")).toBe("Invoice - Amina Hassan - Term 1 - Alliance High");
  });

  it("shows a fee taken off the invoice struck through, out of its heading's subtotal, and names it in the change", () => {
    const doc = buildInvoicePrintDoc({
      detail: detail({
        adjustments: [
          { id: "ad-2", from_total_minor: 1700_000, to_total_minor: 1400_000, delta_minor: -300_000, reason: "Billed by mistake", created_by: "u-1", created_at: "2026-01-15T08:00:00Z", kind: "fee_removed", discount_percent: null, removed_line_id: "ln-2", restores_adjustment_id: null, restored_line_id: null },
        ],
      }),
      learner: { name: "Amina Hassan", cls: "Grade 5" },
      termName: "Term 1 2026",
      school: { name: "Lite View Academy" },
      money,
      printedOn: "23 December 2026",
    });
    expect(doc.groups[0]!.lines.map((l) => [l.name, l.takenOff])).toEqual([["Tuition", false], ["Extra tuition", true]]);
    expect(doc.groups[0]!.subtotal).toBe("KSh 12,000");
    expect(doc.adjustments[0]!.text).toContain("Extra tuition taken off (KSh 3,000): Billed by mistake");
  });

  it("shows a fee put back (migration 210) as billed again, and names it in its change", () => {
    const doc = buildInvoicePrintDoc({
      detail: detail({
        adjustments: [
          { id: "ad-2", from_total_minor: 1700_000, to_total_minor: 1400_000, delta_minor: -300_000, reason: "Billed by mistake", created_by: "u-1", created_at: "2026-01-15T08:00:00Z", kind: "fee_removed", discount_percent: null, removed_line_id: "ln-2", restores_adjustment_id: null, restored_line_id: null },
          { id: "ad-3", from_total_minor: 1400_000, to_total_minor: 1700_000, delta_minor: 300_000, reason: "Billed after all", created_by: "u-1", created_at: "2026-01-16T08:00:00Z", kind: "fee_restored", discount_percent: null, removed_line_id: null, restores_adjustment_id: "ad-2", restored_line_id: "ln-2" },
        ],
      }),
      learner: { name: "Amina Hassan", cls: "Grade 5" },
      termName: "Term 1 2026",
      school: { name: "Lite View Academy" },
      money,
      printedOn: "23 December 2026",
    });
    expect(doc.groups[0]!.lines.map((l) => [l.name, l.takenOff])).toEqual([["Tuition", false], ["Extra tuition", false]]);
    expect(doc.groups[0]!.subtotal).toBe("KSh 15,000");
    expect(doc.adjustments[1]!.text).toContain("Extra tuition put back (KSh 3,000): Billed after all");
  });

  it("groups fee lines, drops cancelled charges, formats discounts and payment details", () => {
    const doc = buildInvoicePrintDoc({
      detail: detail(),
      learner: { name: "Amina Hassan", cls: "Grade 5", admissionNo: "ADM-014" },
      termName: "Term 1 2026",
      school: { name: "Lite View Academy", county: "Nairobi", moeRegistration: "MOE-99", paybill: "123456" },
      money,
      printedOn: "23 December 2026",
    });

    expect(doc.reference).toBe("FIG-ABCDEF12");
    expect(doc.schoolMeta).toEqual(["Nairobi", "MOE: MOE-99"]);
    expect(doc.learnerMeta).toEqual(["Adm No: ADM-014", "Class: Grade 5"]);
    expect(doc.voidedNote).toBeNull();
    expect(doc.groups).toHaveLength(1);
    expect(doc.groups[0]!.heading).toBe("Compulsory");
    expect(doc.groups[0]!.subtotal).toBe("KSh 15,000");
    expect(doc.groups[0]!.lines.map((l) => l.name)).toEqual(["Tuition", "Extra tuition"]);

    // cancelled charge is omitted from printed payable charges
    expect(doc.charges).toHaveLength(1);
    expect(doc.charges[0]!.reason).toBe("School trip");

    // discount line carries percentage wording
    expect(doc.adjustments).toHaveLength(1);
    expect(doc.adjustments[0]!.text).toContain("Discount of KSh 1,500 (10% of the fees): Sibling discount");

    // summary totals match invoice
    expect(doc.totals.map((t) => [t.label, t.amount])).toEqual([
      ["Fees", "KSh 15,000"],
      ["Charges added", "KSh 2,000"],
      ["Discounts", "KSh -1,500"],
      ["Billed", "KSh 15,500"],
      ["Paid", "KSh 5,000"],
      ["Balance", "KSh 10,500"],
    ]);

    // a paybill with no account number set: no account number is made up (the invoice reference is never offered as one)
    expect(doc.paymentLines).toEqual([
      "M-Pesa Paybill: 123456",
      "Invoice reference: FIG-ABCDEF12",
    ]);
  });

  it("lists every way the school takes payment, with its own paybill account number, as the parent Fees page does", () => {
    const doc = buildInvoicePrintDoc({
      detail: detail(),
      learner: { name: "Amina Hassan" },
      termName: "Term 1 2026",
      school: {
        name: "Lite View Academy", paybill: " 123456 ", paybillAccount: " Admission number ", till: "554433",
        bankDetails: "KCB Thika, a/c 1234567", notes: "Cheques payable to Lite View Academy.",
      },
      money,
      printedOn: "23 December 2026",
    });
    expect(doc.paymentLines).toEqual([
      "M-Pesa Paybill: 123456 · Account number: Admission number",
      "M-Pesa Till: 554433",
      "Bank: KCB Thika, a/c 1234567",
      "Cheques payable to Lite View Academy.",
      "Invoice reference: FIG-ABCDEF12",
    ]);
    // blank details are left out
    const bare = buildInvoicePrintDoc({ detail: detail(), learner: { name: "A" }, termName: "T", school: { name: "S", paybill: " ", till: "", bankDetails: null }, money, printedOn: "x" });
    expect(bare.paymentLines).toEqual(["Invoice reference: FIG-ABCDEF12"]);
  });

  it("includes a clear voided notice and omits balance for voided invoices", () => {
    const base = detail();
    const doc = buildInvoicePrintDoc({
      detail: {
        ...base,
        invoice: {
          ...base.invoice,
          status: "voided",
          paid_minor: 0,
          balance_minor: 0,
          voided_at: "2026-01-20T09:00:00Z",
          void_reason: "Billed wrong class",
        },
      },
      learner: { name: "Amina Hassan", cls: "—" },
      termName: "Term 1 2026",
      school: { name: "Lite View Academy", till: "554433" },
      money,
      printedOn: "23 December 2026",
    });

    expect(doc.voidedNote).toContain("VOIDED on 20 Jan 2026");
    expect(doc.voidedNote).toContain("Billed wrong class");
    expect(doc.learnerMeta).toEqual([]);
    expect(doc.totals.some((t) => t.label === "Balance")).toBe(false);
    expect(doc.paymentLines[0]).toBe("M-Pesa Till: 554433");
  });
});
