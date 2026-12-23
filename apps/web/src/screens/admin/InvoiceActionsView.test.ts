import { describe, expect, it } from "vitest";
import type { ApiInvoiceCharge, ApiInvoiceLine, ApiInvoiceView, InvoiceRights } from "@figbloom/shared";
import {
  actionFingerprint, adjustmentLine, availableActions, customFeeNameTaken, chargeAddedMessage, chargeCancelledMessage, chargeEntry, chargeRows, dayLabel, discountEntry,
  discountGivenMessage, discountNote, discountPreview, discountsGivenMinor, dueDateEntry, dueDateMessage, feeEditEntry, feeEditPreview, feeEditedMessage,
  invoiceVoidedMessage, keyForAction, lineGroups, lineNameMap, mayCancelCharges, mayEditFees, parsePercent, percentOfFeesCents, reasonEntry, statusView,
  takenOffLineIds, takenOffMinor, totalChangeNote, totalChangedMessage,
  totalEntry, totalFloorMinor, totalFloorNote, totalRows, typedDiscountCents, voidCheck,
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
    expect(adjustmentLine({ from_total_minor: shillings(20_000), to_total_minor: shillings(19_000), delta_minor: shillings(-1_000), reason: "Bursary", kind: null, discount_percent: null }, money))
      .toBe("Total changed from KSh 20,000 to KSh 19,000 (KSh 1,000 less): Bursary");
  });

  it("names a discount, with its percentage of the fees when it was given as one", () => {
    expect(adjustmentLine({ from_total_minor: shillings(25_000), to_total_minor: shillings(22_500), delta_minor: shillings(-2_500), reason: "Sibling discount", kind: "discount", discount_percent: 10 }, money))
      .toBe("Discount of KSh 2,500 (10% of the fees): Sibling discount. Total from KSh 25,000 to KSh 22,500");
    expect(adjustmentLine({ from_total_minor: shillings(25_000), to_total_minor: shillings(24_000), delta_minor: shillings(-1_000), reason: "Staff child", kind: "discount", discount_percent: null }, money))
      .toBe("Discount of KSh 1,000: Staff child. Total from KSh 25,000 to KSh 24,000");
  });

  it("shows the discounts apart from any other change of the total", () => {
    const inv = invoice({ adjustments_minor: shillings(-3_500), total_minor: shillings(21_500), balance_minor: shillings(21_500) });
    const changes = [{ delta_minor: shillings(-2_500), kind: "discount" as const }, { delta_minor: shillings(-1_000), kind: null }];
    expect(totalRows(inv, changes).map((r) => [r.label, r.amountMinor])).toEqual([
      ["Fees", shillings(25_000)], ["Discounts", shillings(-2_500)], ["Total also changed by", shillings(-1_000)], ["Billed", shillings(21_500)], ["Paid", 0], ["Balance", shillings(21_500)],
    ]);
    const onlyDiscount = invoice({ adjustments_minor: shillings(-2_500), total_minor: shillings(22_500), balance_minor: shillings(22_500) });
    expect(totalRows(onlyDiscount, [changes[0]!]).map((r) => r.label)).toEqual(["Fees", "Discounts", "Billed", "Paid", "Balance"]);
    expect(discountsGivenMinor(changes)).toBe(shillings(2_500));
  });
});

describe("a discount on the fees", () => {
  const fees = invoice({ lines_minor: shillings(16_500), total_minor: shillings(16_500), balance_minor: shillings(16_500) });

  it("reads a percentage as typed: up to two decimals, above 0, at most 100", () => {
    expect(parsePercent("10")).toEqual({ ok: true, percent: 10 });
    expect(parsePercent(" 12.5 % ")).toEqual({ ok: true, percent: 12.5 });
    expect(parsePercent("33.33")).toEqual({ ok: true, percent: 33.33 });
    expect(parsePercent("100")).toEqual({ ok: true, percent: 100 });
    for (const bad of ["0", "100.01", "12.345", "-5", "ten", "", "1e2"]) expect(parsePercent(bad).ok, bad).toBe(false);
  });

  it("works a percentage out the way the API does: to the nearest whole shilling", () => {
    expect(percentOfFeesCents(shillings(16_500), 10)).toBe(shillings(1_650));
    expect(percentOfFeesCents(shillings(16_500), 12.5)).toBe(shillings(2_063));
    expect(percentOfFeesCents(shillings(16_500), 33.33)).toBe(shillings(5_499));
    expect(typedDiscountCents("percent", "10", shillings(16_500))).toBe(shillings(1_650));
    expect(typedDiscountCents("amount", "1,500", shillings(16_500))).toBe(shillings(1_500));
    expect(typedDiscountCents("amount", "", shillings(16_500))).toBeNull();
    expect(discountPreview("percent", "10", fees, money)).toBe("KSh 1,650 off. The invoice will come to KSh 14,850");
    expect(discountPreview("percent", "abc", fees, money)).toBe("");
  });

  it("gives a percentage or an amount, with the total it was worked out from", () => {
    expect(discountEntry("percent", "10", " Sibling discount ", fees, 0, money)).toEqual({
      ok: true, given: { percent: 10 }, discountCents: shillings(1_650), newTotalCents: shillings(14_850), expectedTotalCents: shillings(16_500), reason: "Sibling discount",
    });
    expect(discountEntry("amount", "1,000", "Staff child", fees, 0, money)).toMatchObject({ ok: true, given: { amountCents: shillings(1_000) }, newTotalCents: shillings(15_500) });
  });

  it("says what is wrong before anything is sent", () => {
    const say = (...a: Parameters<typeof discountEntry>) => { const e = discountEntry(...a); return e.ok ? "ok" : e.message; };
    expect(say("percent", "", "Sibling", fees, 0, money)).toBe("Enter the percentage of the fees to take off.");
    expect(say("amount", "", "Sibling", fees, 0, money)).toBe("Enter the discount, in whole shillings.");
    expect(say("percent", "120", "Sibling", fees, 0, money)).toBe("Enter a percentage above 0 and at most 100.");
    expect(say("amount", "20,000", "Sibling", fees, 0, money)).toBe("A discount can be at most the fees on this invoice, KSh 16,500.");
    expect(say("percent", "60", "Sibling", fees, shillings(9_900), money)).toBe("The discounts on this invoice can come to at most its fees, KSh 16,500. KSh 9,900 has been given already, so at most KSh 6,600 more.");
    expect(say("amount", "1,000", "Sibling", { ...fees, paid_minor: shillings(16_000) }, 0, money)).toContain("less than the KSh 16,000 already paid");
    expect(say("percent", "100", "Sibling", { ...fees, total_minor: shillings(19_300), charges_minor: shillings(2_800), paid_minor: shillings(3_000) }, 0, money)).toContain("less than the KSh 3,000 already paid");
    expect(say("amount", "1,000", "ok", fees, 0, money)).toBe("Say why the discount is being given, in at least 3 characters.");
    expect(say("amount", "1,000", "Sibling", { ...fees, lines_minor: 0 }, 0, money)).toBe("This invoice has no fees on it to discount.");
  });

  it("says what the fees are, what was given already, that charges are not discounted, and what happened", () => {
    expect(discountNote(fees, 0, money)).toBe("A discount on the school fees on this invoice, which come to KSh 16,500. It is for this term only: the next term is billed in full.");
    expect(discountNote({ ...fees, charges_minor: shillings(2_800) }, shillings(1_650), money))
      .toBe("A discount on the school fees on this invoice, which come to KSh 16,500. KSh 1,650 has been given as discounts already. The KSh 2,800 of charges added on top are not discounted. It is for this term only: the next term is billed in full.");
    expect(discountGivenMessage(shillings(1_650), shillings(14_850), money)).toBe("Discount of KSh 1,650 given. The invoice now comes to KSh 14,850.");
  });
});

describe("a fee taken off the invoice (migration 205)", () => {
  // 14,500 of fees with Swimming (2,000) taken off: the line stays, one change of the total takes it off again
  const lines = [line("1", "Tuition", 12_500, "Tuition"), line("2", "Swimming", 2_000, "Activities"), line("3", "Karate", 1_000, "Activities")];
  const takenOff = { from_total_minor: shillings(15_500), to_total_minor: shillings(13_500), delta_minor: shillings(-2_000), reason: "Billed by mistake", kind: "fee_removed" as const, removed_line_id: "2" };

  it("finds the lines taken off, and what they come to, from the changes of the total", () => {
    const changes = [takenOff, { delta_minor: shillings(-1_000), kind: null, removed_line_id: null }, { delta_minor: shillings(-500), kind: "discount" as const, removed_line_id: null }];
    expect([...takenOffLineIds(changes)]).toEqual(["2"]);
    expect(takenOffMinor(changes)).toBe(shillings(2_000));
    expect(takenOffLineIds([])).toEqual(new Set());
    expect(takenOffMinor([])).toBe(0);
  });

  it("knows a taken-off fee from the line it names or from its kind alone, and ignores a hand-built change with neither", () => {
    expect([...takenOffLineIds([{ removed_line_id: "7" }, {}, { removed_line_id: null }])]).toEqual(["7"]);
    expect(takenOffMinor([{ delta_minor: shillings(-300), removed_line_id: "7" }, { delta_minor: shillings(-100), kind: "fee_removed" }, { delta_minor: shillings(-900) }])).toBe(shillings(400));
  });

  it("keeps a taken-off line in its heading but leaves it out of the heading's subtotal", () => {
    const groups = lineGroups(lines, takenOffLineIds([takenOff]));
    expect(groups.map((g) => [g.heading, g.lines.map((l) => l.name), g.subtotalMinor])).toEqual([
      ["Tuition", ["Tuition"], shillings(12_500)],
      ["Activities", ["Swimming", "Karate"], shillings(1_000)],
    ]);
    // nothing taken off: every line counts, as before
    expect(lineGroups(lines).map((g) => g.subtotalMinor)).toEqual([shillings(12_500), shillings(3_000)]);
  });

  it("says which fee was taken off, how much, why, and what the total went from and to", () => {
    expect(adjustmentLine(takenOff, money, lineNameMap(lines)))
      .toBe("Swimming taken off (KSh 2,000): Billed by mistake. Total from KSh 15,500 to KSh 13,500");
    expect(adjustmentLine(takenOff, money)).toBe("A fee taken off (KSh 2,000): Billed by mistake. Total from KSh 15,500 to KSh 13,500");
    expect(adjustmentLine({ ...takenOff, removed_line_id: "gone" }, money, lineNameMap(lines))).toContain("A fee taken off (KSh 2,000)");
  });

  it("shows the fees, the fees taken off, and the rest, adding up to what is billed", () => {
    const inv = invoice({ lines_minor: shillings(15_500), charges_minor: shillings(500), adjustments_minor: shillings(-2_000), total_minor: shillings(14_000), balance_minor: shillings(14_000) });
    expect(totalRows(inv, [takenOff]).map((r) => [r.label, r.amountMinor])).toEqual([
      ["Fees", shillings(15_500)], ["Fees taken off", shillings(-2_000)], ["Charges added", shillings(500)], ["Billed", shillings(14_000)], ["Paid", 0], ["Balance", shillings(14_000)],
    ]);
  });

  it("keeps a taken-off fee out of the other changes of the total, and the rows still add up to Billed", () => {
    // 15,500 of fees, 2,000 taken off, a 1,000 discount, a 300 correction down: 12,200
    const changes = [takenOff, { delta_minor: shillings(-1_000), kind: "discount" as const, removed_line_id: null }, { delta_minor: shillings(-300), kind: null, removed_line_id: null }];
    const inv = invoice({ lines_minor: shillings(15_500), adjustments_minor: shillings(-3_300), total_minor: shillings(12_200), balance_minor: shillings(12_200) });
    const rows = totalRows(inv, changes);
    expect(rows.map((r) => [r.label, r.amountMinor])).toEqual([
      ["Fees", shillings(15_500)], ["Fees taken off", shillings(-2_000)], ["Discounts", shillings(-1_000)], ["Total also changed by", shillings(-300)],
      ["Billed", shillings(12_200)], ["Paid", 0], ["Balance", shillings(12_200)],
    ]);
    const billed = rows.findIndex((r) => r.label === "Billed");
    expect(rows.slice(0, billed).reduce((n, r) => n + r.amountMinor, 0)).toBe(shillings(12_200));
  });

  it("gives a discount on the fees less the lines taken off, as the API does", () => {
    // lines 15,500, Swimming 2,000 taken off: the fees are 13,500; the invoice is 13,500 now
    const inv = { ...invoice({ lines_minor: shillings(15_500), total_minor: shillings(13_500), balance_minor: shillings(13_500) }), takenOffMinor: shillings(2_000) };
    expect(discountPreview("percent", "10", inv, money)).toBe("KSh 1,350 off. The invoice will come to KSh 12,150");
    expect(discountEntry("percent", "10", "Sibling discount", inv, 0, money)).toMatchObject({ ok: true, discountCents: shillings(1_350), newTotalCents: shillings(12_150) });
    expect(discountEntry("amount", "13,501", "Sibling discount", inv, 0, money)).toEqual({ ok: false, message: "A discount can be at most the fees on this invoice, KSh 13,500." });
    expect(discountEntry("amount", "13,500", "Sibling discount", inv, 0, money)).toMatchObject({ ok: true, newTotalCents: 0 });
    expect(discountNote(inv, 0, money)).toBe("A discount on the school fees on this invoice, which come to KSh 13,500, after KSh 2,000 of fees taken off. It is for this term only: the next term is billed in full.");
    // every fee taken off: nothing left to discount
    expect(discountEntry("amount", "100", "Sibling discount", { ...inv, takenOffMinor: shillings(15_500) }, 0, money)).toEqual({ ok: false, message: "This invoice has no fees on it to discount." });
  });
});

describe("a fee put back on the invoice (migration 210)", () => {
  // Swimming (2,000) taken off, then put back: one more change of the total names the removal it reverses
  const lines = [line("1", "Tuition", 12_500, "Tuition"), line("2", "Swimming", 2_000, "Activities"), line("3", "Karate", 1_000, "Activities")];
  const takenOff = { id: "r1", from_total_minor: shillings(15_500), to_total_minor: shillings(13_500), delta_minor: shillings(-2_000), reason: "Billed by mistake", kind: "fee_removed" as const, removed_line_id: "2", restores_adjustment_id: null, restored_line_id: null };
  const putBack = { id: "p1", from_total_minor: shillings(13_500), to_total_minor: shillings(15_500), delta_minor: shillings(2_000), reason: "Billed after all", kind: "fee_restored" as const, removed_line_id: null, restores_adjustment_id: "r1", restored_line_id: "2" };

  it("a removal put back no longer marks its line, and the fees taken off net to nothing", () => {
    expect(takenOffLineIds([takenOff, putBack])).toEqual(new Set());
    expect(takenOffMinor([takenOff, putBack])).toBe(0);
    // taken off again after it was put back: off once more, and counted once
    const again = { ...takenOff, id: "r2", from_total_minor: shillings(15_500), to_total_minor: shillings(13_500), reason: "Left the club" };
    expect([...takenOffLineIds([takenOff, putBack, again])]).toEqual(["2"]);
    expect(takenOffMinor([takenOff, putBack, again])).toBe(shillings(2_000));
    // Karate off and Swimming put back: only Karate is off
    const karate = { ...takenOff, id: "r3", delta_minor: shillings(-1_000), removed_line_id: "3" };
    expect([...takenOffLineIds([takenOff, karate, putBack])]).toEqual(["3"]);
    expect(takenOffMinor([takenOff, karate, putBack])).toBe(shillings(1_000));
  });

  it("knows a put-back from its kind or from the removal it names", () => {
    expect(takenOffMinor([{ delta_minor: shillings(-300), removed_line_id: "7" }, { delta_minor: shillings(300), restores_adjustment_id: "x" }])).toBe(0);
    expect(takenOffMinor([{ delta_minor: shillings(-300), kind: "fee_removed" }, { delta_minor: shillings(300), kind: "fee_restored" }])).toBe(0);
  });

  it("the line counts in its heading's subtotal again", () => {
    expect(lineGroups(lines, takenOffLineIds([takenOff, putBack])).map((g) => g.subtotalMinor)).toEqual([shillings(12_500), shillings(3_000)]);
  });

  it("says which fee was put back, how much, why, and what the total went from and to", () => {
    expect(adjustmentLine(putBack, money, lineNameMap(lines))).toBe("Swimming put back (KSh 2,000): Billed after all. Total from KSh 13,500 to KSh 15,500");
    expect(adjustmentLine(putBack, money)).toBe("A fee put back (KSh 2,000): Billed after all. Total from KSh 13,500 to KSh 15,500");
  });

  it("shows no Fees taken off row once it is back, and the rows still add up to Billed", () => {
    const inv = invoice({ lines_minor: shillings(15_500), adjustments_minor: 0, total_minor: shillings(15_500), balance_minor: shillings(15_500) });
    expect(totalRows(inv, [takenOff, putBack]).map((r) => [r.label, r.amountMinor])).toEqual([
      ["Fees", shillings(15_500)], ["Billed", shillings(15_500)], ["Paid", 0], ["Balance", shillings(15_500)],
    ]);
  });
});

describe("what the person may do", () => {
  it("shows the custom fee and the due date to a person with the write right, and the rest only to an administrator", () => {
    expect(availableActions(invoice(), { changeDueDate: true, administer: false }).map((a) => a.kind)).toEqual(["custom_fee", "due"]);
    expect(availableActions(invoice(), { changeDueDate: false, administer: true }).map((a) => a.kind)).toEqual(["charge", "discount", "total", "void"]);
    expect(availableActions(invoice(), admin).map((a) => a.kind)).toEqual(["custom_fee", "due", "charge", "discount", "total", "void"]);
    expect(availableActions(invoice(), { changeDueDate: false, administer: false })).toEqual([]);
  });

  it("uses plain words on the buttons", () => {
    expect(availableActions(invoice(), admin).map((a) => a.label)).toEqual(["Add custom fee", "Change due date", "Add a charge", "Give a discount", "Change total", "Void invoice"]);
  });

  it("says before saving a custom fee that the invoice already has a line of that name, case and spaces ignored", () => {
    const lines = [{ name: "Tuition" }, { name: "Remedial maths " }];
    expect(customFeeNameTaken(lines, "Extra tuition")).toBeNull();
    expect(customFeeNameTaken(lines, "  tuition ")).toBe('This invoice already has a line named "tuition". Give the fee another name, for example "Additional tuition".');
    expect(customFeeNameTaken(lines, "REMEDIAL MATHS")).not.toBeNull();
    expect(customFeeNameTaken([], "Tuition")).toBeNull();
    expect(customFeeNameTaken(lines, "  ")).toBeNull();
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

describe("edit a fee on the invoice (migration 209)", () => {
  const fee = shillings(20_000);

  it("is for a school administrator on an invoice that is not voided", () => {
    expect(mayEditFees(invoice(), admin)).toBe(true);
    expect(mayEditFees(invoice({ status: "part_paid" }), admin)).toBe(true);
    expect(mayEditFees(invoice({ status: "voided" }), admin)).toBe(false);
    expect(mayEditFees(invoice(), { changeDueDate: true, administer: false })).toBe(false);
  });

  it("takes a new amount in whole shillings and says what the invoice will come to; no reason is asked for", () => {
    const inv = invoice();
    expect(feeEditEntry("18,000", fee, inv, money)).toEqual({ ok: true, newAmountCents: shillings(18_000), expectedAmountCents: fee, newTotalCents: shillings(23_000) });
    expect(feeEditEntry(" 22000 ", fee, inv, money)).toEqual({ ok: true, newAmountCents: shillings(22_000), expectedAmountCents: fee, newTotalCents: shillings(27_000) });
    expect(feeEditPreview("18000", fee, inv, money)).toBe("The invoice will come to KSh 23,000");
    expect(feeEditPreview("", fee, inv, money)).toBe("");
    expect(feeEditPreview("20000", fee, inv, money)).toBe("");
    expect(feeEditPreview("18000.50", fee, inv, money)).toBe("");
  });

  it("refuses an empty box, cents, 0, the same amount, too much, and an invoice left below what is paid or charged", () => {
    const inv = invoice();
    const no = (text: string, i: ApiInvoiceView = inv) => {
      const e = feeEditEntry(text, fee, i, money);
      expect(e.ok).toBe(false);
      return e.ok ? "" : e.message;
    };
    expect(no("")).toMatch(/new amount/);
    expect(no("18000.50")).toMatch(/whole shillings/);
    expect(no("0")).toMatch(/Take a fee off/);
    expect(no("20,000")).toMatch(/amount already \(KSh 20,000\)/);
    expect(no("2000000000")).toMatch(/too large/);
    // 25,000 - 20,000 + 4,000 = 9,000 < 10,000 paid
    expect(no("4000", invoice({ paid_minor: shillings(10_000), status: "part_paid" }))).toBe("The invoice would then come to KSh 9,000, less than the KSh 10,000 already paid. Enter a larger amount.");
    // fees 25,000 - 20,000 + 1,000 = 6,000, less an 8,000 discount, plus 2,000 of charges: the invoice would come to 0, below its charges
    expect(no("1000", invoice({ charges_minor: shillings(2_000), adjustments_minor: -shillings(8_000), total_minor: shillings(19_000) }))).toMatch(/less than the KSh 2,000 of charges/);
    expect(feeEditEntry("5000", fee, invoice({ paid_minor: shillings(10_000), status: "part_paid" }), money).ok).toBe(true);
  });

  it("says the fee's new amount and what the invoice now comes to", () => {
    expect(feeEditedMessage("Tuition", shillings(18_000), shillings(23_000), money)).toBe("Tuition is now KSh 18,000. The invoice comes to KSh 23,000.");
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
