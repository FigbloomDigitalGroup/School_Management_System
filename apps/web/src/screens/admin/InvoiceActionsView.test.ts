import { describe, expect, it } from "vitest";
import type { ApiInvoiceCharge, ApiInvoiceLine, ApiInvoiceView, InvoiceRights } from "@figbloom/shared";
import {
  actionFingerprint, adjustmentLine, availableActions, chargeAddedMessage, chargeCancelledMessage, chargeEntry, chargeRows, dayLabel, dueDateEntry,
  dueDateMessage, invoiceVoidedMessage, keyForAction, lineGroups, mayCancelCharges, reasonEntry, statusView, totalChangeNote, totalChangedMessage, totalEntry,
  totalFloorMinor, totalFloorNote, totalRows, voidCheck,
} from "./InvoiceActionsView";

const shillings = (n: number) => n * 100;
const money = (cents: number) => `KSh ${(cents / 100).toLocaleString("en-KE")}`;

function invoice(over: Partial<ApiInvoiceView> = {}): ApiInvoiceView {
  return {
    id: "inv-1", tenantId: "t", learner_id: "l-1", term_id: "term-1", currency: "KES", due_on: "2026-09-15",
    lines_minor: shillings(25_000), charges_minor: 0, adjustments_minor: 0, total_minor: shillings(25_000), paid_minor: 0, balance_minor: shillings(25_000),
    overpaid_minor: 0, unapplied_minor: 0, status: "unpaid", billing_run_id: null, created_at: "2026-09-01T08:00:00Z", voided_at: null, void_reason: null,
    ...over,
  };
}
const line = (id: string, name: string, amount: number, heading: string | null): ApiInvoiceLine =>
  ({ id, fee_item_id: `fee-${id}`, name, amount_minor: shillings(amount), category_name: heading, category_order: 0 });
const charge = (id: string, over: Partial<ApiInvoiceCharge> = {}): ApiInvoiceCharge => ({
  id, inventory_issue_id: null, amount_minor: shillings(500), reason: "School trip", created_by: "u1", created_at: "2026-09-02T08:00:00Z", voided_at: null, void_reason: null,
  ...over,
});
const admin: InvoiceRights = { changeDueDate: true, administer: true };

describe("statusView", () => {
  it("says paid, part paid, unpaid, overdue and voided, and an overdue invoice with something paid", () => {
    expect(statusView(invoice({ status: "paid" }))).toEqual({ label: "Paid", tone: "ok" });
    expect(statusView(invoice({ status: "part_paid", paid_minor: shillings(1) }))).toEqual({ label: "Part paid", tone: "info" });
    expect(statusView(invoice({ status: "unpaid" }))).toEqual({ label: "Unpaid", tone: "muted" });
    expect(statusView(invoice({ status: "overdue" }))).toEqual({ label: "Overdue", tone: "warn" });
    expect(statusView(invoice({ status: "overdue", paid_minor: shillings(100) }))).toEqual({ label: "Overdue, part paid", tone: "warn" });
    expect(statusView(invoice({ status: "voided" }))).toEqual({ label: "Voided", tone: "muted" });
  });
});

describe("dayLabel", () => {
  it("writes a calendar day or a time as the day, with the year, and nothing for what is not a date", () => {
    expect(dayLabel("2026-09-15")).toBe("15 Sep 2026");
    expect(dayLabel("2026-09-02T12:00:00Z")).toBe("2 Sep 2026");
    expect(dayLabel(null)).toBe("");
    expect(dayLabel("not a date")).toBe("");
  });
});

describe("lineGroups", () => {
  it("groups the lines under their headings in the order sent, a fee without a heading under Other", () => {
    const groups = lineGroups([
      line("1", "Tuition", 20_000, "Tuition"), line("2", "Lunch", 3_000, "Meals"), line("3", "Snack", 500, "Meals"), line("4", "Diary", 1_500, null),
    ]);
    expect(groups.map((g) => [g.heading, g.lines.map((l) => l.name), g.subtotalMinor])).toEqual([
      ["Tuition", ["Tuition"], shillings(20_000)],
      ["Meals", ["Lunch", "Snack"], shillings(3_500)],
      ["Other", ["Diary"], shillings(1_500)],
    ]);
  });

  it("has no groups for an invoice with no lines", () => {
    expect(lineGroups([])).toEqual([]);
  });
});

describe("chargeRows", () => {
  it("lists live charges first and marks the cancelled ones with their reason", () => {
    const rows = chargeRows([
      charge("c1", { voided_at: "2026-09-03T08:00:00Z", void_reason: "Charged by mistake" }),
      charge("c2", { reason: "Lost book", amount_minor: shillings(700) }),
    ]);
    expect(rows.map((r) => [r.id, r.cancelled, r.cancelReason])).toEqual([["c2", false, null], ["c1", true, "Charged by mistake"]]);
    expect(rows[0]).toMatchObject({ reason: "Lost book", amountMinor: shillings(700) });
  });
});

describe("totalRows and adjustmentLine", () => {
  it("shows what the billed total is made of and what is still owed", () => {
    const rows = totalRows(invoice({ lines_minor: shillings(25_000), charges_minor: shillings(500), adjustments_minor: shillings(-2_000), total_minor: shillings(23_500), paid_minor: shillings(10_000), balance_minor: shillings(13_500) }));
    expect(rows.map((r) => [r.label, r.amountMinor])).toEqual([
      ["Fees", shillings(25_000)], ["Charges added", shillings(500)], ["Total changed by", shillings(-2_000)], ["Billed", shillings(23_500)], ["Paid", shillings(10_000)], ["Balance", shillings(13_500)],
    ]);
  });

  it("leaves out charges and changes that are not there, and the balance of a voided invoice", () => {
    expect(totalRows(invoice()).map((r) => r.label)).toEqual(["Fees", "Billed", "Paid", "Balance"]);
    expect(totalRows(invoice({ status: "voided" })).map((r) => r.label)).toEqual(["Fees", "Billed", "Paid"]);
  });

  it("says how a recorded change moved the total", () => {
    expect(adjustmentLine({ from_total_minor: shillings(25_000), to_total_minor: shillings(20_000), delta_minor: shillings(-5_000), reason: "Bursary" }, money))
      .toBe("Total changed from KSh 25,000 to KSh 20,000 (KSh 5,000 less): Bursary");
    expect(adjustmentLine({ from_total_minor: shillings(20_000), to_total_minor: shillings(21_000), delta_minor: shillings(1_000), reason: "Correction" }, money))
      .toContain("KSh 1,000 more");
  });
});

describe("what the person may do", () => {
  it("shows the due date to a person with the write right, and the rest only to an administrator", () => {
    expect(availableActions(invoice(), { changeDueDate: true, administer: false }).map((a) => a.kind)).toEqual(["due"]);
    expect(availableActions(invoice(), { changeDueDate: false, administer: true }).map((a) => a.kind)).toEqual(["charge", "total", "void"]);
    expect(availableActions(invoice(), admin).map((a) => a.kind)).toEqual(["due", "charge", "total", "void"]);
    expect(availableActions(invoice(), { changeDueDate: false, administer: false })).toEqual([]);
  });

  it("uses plain words on the buttons", () => {
    expect(availableActions(invoice(), admin).map((a) => a.label)).toEqual(["Change due date", "Add a charge", "Change total", "Void invoice"]);
  });

  it("offers nothing on a voided invoice", () => {
    expect(availableActions(invoice({ status: "voided" }), admin)).toEqual([]);
    expect(mayCancelCharges(invoice({ status: "voided" }), admin)).toBe(false);
  });

  it("lets only an administrator cancel a charge", () => {
    expect(mayCancelCharges(invoice(), admin)).toBe(true);
    expect(mayCancelCharges(invoice(), { changeDueDate: true, administer: false })).toBe(false);
  });
});

describe("voidCheck", () => {
  it("allows an invoice with nothing paid and no live charge", () => {
    expect(voidCheck(invoice(), money)).toEqual({ allowed: true });
  });

  it("refuses an invoice with a payment, and points to changing the total", () => {
    const check = voidCheck(invoice({ paid_minor: shillings(5_000), status: "part_paid" }), money);
    expect(check.allowed).toBe(false);
    expect(!check.allowed && check.why).toContain("KSh 5,000 has been paid");
    expect(!check.allowed && check.why).toContain("change its total");
  });

  it("refuses an invoice with a live charge, and points to cancelling it first", () => {
    const check = voidCheck(invoice({ charges_minor: shillings(500) }), money);
    expect(check.allowed).toBe(false);
    expect(!check.allowed && check.why).toContain("Cancel the charges first");
  });

  it("refuses one that is already voided", () => {
    expect(voidCheck(invoice({ status: "voided" }), money).allowed).toBe(false);
  });
});

describe("dueDateEntry", () => {
  it("takes a real day that is not the current one", () => {
    expect(dueDateEntry("2026-10-01", "2026-09-15")).toEqual({ ok: true, dueOn: "2026-10-01" });
  });

  it("asks for a day when the box is empty or not a day, and for a different one when it is unchanged", () => {
    expect(dueDateEntry("", "2026-09-15")).toEqual({ ok: false, message: "Choose the date the invoice is due." });
    expect(dueDateEntry("2026-02-30", "2026-09-15")).toEqual({ ok: false, message: "Choose the date the invoice is due." });
    expect(dueDateEntry("2026-09-15", "2026-09-15")).toMatchObject({ ok: false, message: expect.stringContaining("already the due date") });
  });
});

describe("chargeEntry", () => {
  it("reads whole shillings, with commas, and trims the reason", () => {
    expect(chargeEntry("1,500", "  School trip ")).toEqual({ ok: true, amountCents: shillings(1_500), reason: "School trip" });
  });

  it("refuses cents, nothing, and a missing or long reason", () => {
    expect(chargeEntry("500.50", "Trip")).toMatchObject({ ok: false, message: expect.stringContaining("whole shillings") });
    expect(chargeEntry("", "Trip")).toEqual({ ok: false, message: "Enter the amount to charge, in whole shillings." });
    expect(chargeEntry("0", "Trip")).toEqual({ ok: false, message: "Enter the amount to charge, in whole shillings." });
    expect(chargeEntry("abc", "Trip")).toMatchObject({ ok: false });
    expect(chargeEntry("500", "   ")).toEqual({ ok: false, message: "Say what the charge is for." });
    expect(chargeEntry("500", "x".repeat(201))).toMatchObject({ ok: false, message: expect.stringContaining("at most 200") });
  });
});

describe("totalEntry", () => {
  const inv = invoice({ total_minor: shillings(25_000), paid_minor: shillings(10_000), charges_minor: shillings(500) });

  it("takes a lower or higher whole-shilling total with a reason, and sends the total that was seen", () => {
    expect(totalEntry("20,000", " Bursary granted ", inv, money)).toEqual({
      ok: true, newTotalCents: shillings(20_000), expectedTotalCents: shillings(25_000), reason: "Bursary granted",
    });
    expect(totalEntry("26000", "Correction", inv, money)).toMatchObject({ ok: true, newTotalCents: shillings(26_000) });
  });

  it("allows 0 for an invoice nothing is paid on and no charge stands against", () => {
    expect(totalEntry("0", "Full bursary", invoice(), money)).toMatchObject({ ok: true, newTotalCents: 0 });
  });

  it("asks for a total when the box is empty (an empty box is not a total of 0)", () => {
    expect(totalEntry("", "Bursary", inv, money)).toEqual({ ok: false, message: "Enter the new total, in whole shillings." });
  });

  it("refuses cents and the same total", () => {
    expect(totalEntry("20000.50", "Bursary", inv, money)).toMatchObject({ ok: false, message: expect.stringContaining("whole shillings") });
    expect(totalEntry("25000", "Bursary", inv, money)).toMatchObject({ ok: false, message: expect.stringContaining("total already") });
  });

  it("refuses a total below what is paid, and below the live charges", () => {
    expect(totalEntry("9,999", "Bursary", inv, money)).toMatchObject({ ok: false, message: "The total can't be less than the KSh 10,000 already paid." });
    const chargesOnly = invoice({ paid_minor: 0, charges_minor: shillings(500) });
    expect(totalEntry("400", "Bursary", chargesOnly, money)).toMatchObject({ ok: false, message: expect.stringContaining("KSh 500 of charges") });
  });

  it("wants a reason of 3 to 300 characters", () => {
    expect(totalEntry("20000", "ab", inv, money)).toMatchObject({ ok: false, message: expect.stringContaining("at least 3") });
    expect(totalEntry("20000", "x".repeat(301), inv, money)).toMatchObject({ ok: false, message: expect.stringContaining("at most 300") });
  });

  it("uses the higher of what is paid and what is charged as the lowest total, and says so", () => {
    expect(totalFloorMinor(inv)).toBe(shillings(10_000));
    expect(totalFloorMinor(invoice({ paid_minor: shillings(100), charges_minor: shillings(500) }))).toBe(shillings(500));
    expect(totalFloorNote(inv, money)).toContain("KSh 10,000 has been paid and KSh 500 of charges are on it");
    expect(totalFloorNote(inv, money)).toContain("can't go below KSh 10,000");
    expect(totalFloorNote(invoice(), money)).not.toContain("charges");
  });

  it("says how far a new total is from the current one", () => {
    expect(totalChangeNote(shillings(20_000), shillings(25_000), money)).toBe("KSh 5,000 less than now");
    expect(totalChangeNote(shillings(26_000), shillings(25_000), money)).toBe("KSh 1,000 more than now");
    expect(totalChangeNote(shillings(25_000), shillings(25_000), money)).toBe("");
  });
});

describe("reasonEntry", () => {
  it("trims a reason of 3 to 300 characters and refuses others in words", () => {
    expect(reasonEntry("  Billed twice ", "the invoice is being voided")).toEqual({ ok: true, reason: "Billed twice" });
    expect(reasonEntry("no", "the invoice is being voided")).toEqual({ ok: false, message: "Say why the invoice is being voided, in at least 3 characters." });
    expect(reasonEntry("x".repeat(301), "the invoice is being voided")).toMatchObject({ ok: false });
  });
});

describe("keyForAction", () => {
  let n = 0;
  const makeKey = () => `key-${++n}`;

  it("keeps the key while the request is unchanged (a double click, or a retry after no answer) and makes a new one when it differs", () => {
    const first = keyForAction(null, actionFingerprint("charge", "inv-1", [shillings(500), "Trip"]), makeKey);
    const again = keyForAction(first, actionFingerprint("charge", "inv-1", [shillings(500), "Trip"]), makeKey);
    expect(again).toBe(first);
    const other = keyForAction(first, actionFingerprint("charge", "inv-1", [shillings(600), "Trip"]), makeKey);
    expect(other.key).not.toBe(first.key);
  });

  it("does not let one kind of change reuse another's key", () => {
    const void1 = keyForAction(null, actionFingerprint("void", "inv-1", ["Billed twice"]), makeKey);
    const cancel = keyForAction(void1, actionFingerprint("cancel", "inv-1", ["Billed twice"]), makeKey);
    expect(cancel.key).not.toBe(void1.key);
  });
});

describe("what is said after a change", () => {
  it("says what changed and where the invoice stands", () => {
    expect(dueDateMessage("2026-10-01")).toBe("Due date changed to 1 Oct 2026.");
    expect(chargeAddedMessage(shillings(500), shillings(25_500), money)).toBe("KSh 500 charge added. The invoice now comes to KSh 25,500.");
    expect(chargeCancelledMessage("School trip", shillings(500), money)).toBe('Charge "School trip" cancelled. KSh 500 comes off the invoice.');
    expect(totalChangedMessage(shillings(20_000), money)).toBe("Total changed. The invoice now comes to KSh 20,000.");
    expect(invoiceVoidedMessage("Amina Otieno")).toBe("Amina Otieno's invoice voided.");
  });
});
