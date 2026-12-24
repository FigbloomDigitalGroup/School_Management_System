import { describe, expect, it } from "vitest";
import type { ApiFeeRemovalFee, ApiFeeRemovalLine, ApiFeeRemovalPreview, ApiFeeRemovalRun } from "@figbloom/shared";
import {
  TAKE_OFF_REASON, allTicks, choiceDetail, confirmWords, defaultTicks, doneMessage, feeChoices, lineRows, lineState, removalNotes, skippedSentence, takeOffButtonLabel,
  tickedIds, tickedSummary, toggled,
} from "./FeeRemovalView";

const shillings = (n: number) => n * 100;
const money = (minor: number) => `KSh ${(minor / 100).toLocaleString("en-US")}`;

function fee(over: Partial<ApiFeeRemovalFee> = {}): ApiFeeRemovalFee {
  return {
    fee_id: "f-swim", name: "Swimming", category_name: "Activities", category_order: 20, applies_to: "all", form_level: null, education_level: null,
    optional: true, frequency: "term", source: "fixed", lines: 3, removed: 0, chose: 1, total_minor: shillings(6_000), ...over,
  };
}

function line(over: Partial<ApiFeeRemovalLine> = {}): ApiFeeRemovalLine {
  return {
    line_id: "ln-1", invoice_id: "inv-1", learner_id: "l-1", admission_no: "A-101", full_name: "Amina Otieno", class_name: "Grade 3", form_level: null,
    fee_id: "f-swim", name: "Swimming", category_name: "Activities", amount_minor: shillings(2_000), invoice_total_minor: shillings(30_000),
    paid_minor: 0, charges_minor: 0, chose: false, blocked: null, removed_at: null, removed_reason: null, ...over,
  };
}

/** Three learners billed Swimming by mistake: Amina is free to take it off, Brian chose it, Carol's family has paid in full. */
const LINES: ApiFeeRemovalLine[] = [
  line(),
  line({ line_id: "ln-2", invoice_id: "inv-2", learner_id: "l-2", full_name: "Brian Kamau", admission_no: "A-102", chose: true }),
  line({ line_id: "ln-3", invoice_id: "inv-3", learner_id: "l-3", full_name: "Carol Wanjiru", admission_no: "A-103", paid_minor: shillings(30_000), blocked: "paid" }),
];

function preview(over: Partial<ApiFeeRemovalPreview> = {}): ApiFeeRemovalPreview {
  return {
    term_id: "t1", academic_year_id: "y1", fees: [fee()], lines: LINES, lines_cut: false,
    totals: { lines: 3, can_remove: 2, can_remove_minor: shillings(4_000), can_remove_chose: 1, blocked: 1, removed: 0 }, ...over,
  };
}

describe("the fees to choose from", () => {
  it("shows a fee set up once for each year group only once, and adds its learners, amount and year groups up", () => {
    const fees = [1, 2, 3, 4, 5, 6, 7, 8, 9].map((n) =>
      fee({ fee_id: `f-book-${n}`, name: n % 2 ? "Book Fund" : " book  fund ", category_name: "Compulsory", form_level: n, optional: false, lines: 10, removed: n === 9 ? 10 : 0, total_minor: shillings(1_000) }));
    const choices = feeChoices({ fees });
    expect(choices).toHaveLength(1);
    expect(choices[0]).toMatchObject({
      name: "Book Fund", heading: "Compulsory", learners: 80, totalMinor: shillings(9_000), yearGroups: 9, optional: false, nothingLeft: false,
    });
    expect(choices[0]!.feeIds).toEqual(fees.map((f) => f.fee_id));
  });

  it("keeps the same name under two headings apart, and counts a fee optional only when every fee of the group is", () => {
    const choices = feeChoices({
      fees: [
        fee({ fee_id: "a", name: "Trip", category_name: "Compulsory", optional: true }),
        fee({ fee_id: "b", name: "Trip", category_name: "Compulsory", optional: false }),
        fee({ fee_id: "c", name: "Trip", category_name: null, optional: true }),
      ],
    });
    expect(choices.map((c) => [c.name, c.heading, c.optional, c.feeIds])).toEqual([
      ["Trip", "Compulsory", false, ["a", "b"]],
      ["Trip", null, true, ["c"]],
    ]);
  });

  it("lists the fees with nothing left to take off last and marks them", () => {
    const choices = feeChoices({
      fees: [
        fee({ fee_id: "a", name: "Art", lines: 4, removed: 4 }),
        fee({ fee_id: "b", name: "Swimming", lines: 3, removed: 1 }),
        fee({ fee_id: "c", name: "Trip", lines: 2, removed: 0 }),
      ],
    });
    expect(choices.map((c) => [c.name, c.learners, c.nothingLeft])).toEqual([["Swimming", 2, false], ["Trip", 2, false], ["Art", 0, true]]);
  });

  it("describes a choice in a few words", () => {
    const base = { learners: 5, yearGroups: 1, optional: true, nothingLeft: false };
    expect(choiceDetail(base)).toBe("Optional");
    expect(choiceDetail({ ...base, optional: false, yearGroups: 9 })).toBe("Billed to everyone it is for · 9 year groups");
    expect(choiceDetail({ ...base, learners: 0, nothingLeft: true })).toBe("Already taken off everywhere");
  });
});

describe("the ticks", () => {
  it("ticks at first every line that can come off, except learners who chose the fee", () => {
    expect([...defaultTicks(LINES)]).toEqual(["ln-1"]);
    expect([...allTicks(LINES)]).toEqual(["ln-1", "ln-2"]);
  });

  it("ticks and unticks without changing the old set, and never ticks a line that cannot come off", () => {
    const none = new Set<string>();
    const one = toggled(none, LINES, "ln-2", true);
    expect(none.size).toBe(0);
    expect([...one]).toEqual(["ln-2"]);
    expect([...toggled(one, LINES, "ln-3", true)]).toEqual(["ln-2"]);
    expect([...toggled(one, LINES, "ln-2", false)]).toEqual([]);
    expect([...toggled(one, LINES, "ln-unknown", true)]).toEqual(["ln-2"]);
  });

  it("sends only ticks still listed and still able to come off, in the listed order", () => {
    expect(tickedIds(LINES, new Set(["ln-2", "ln-gone", "ln-3", "ln-1"]))).toEqual(["ln-1", "ln-2"]);
  });

  it("adds up what the ticks come to, counting an invoice once", () => {
    const twoOnOne = [line(), line({ line_id: "ln-1b", amount_minor: shillings(500) }), line({ line_id: "ln-2", invoice_id: "inv-2" })];
    expect(tickedSummary(twoOnOne, new Set(["ln-1", "ln-1b", "ln-2"]))).toEqual({ lines: 3, invoices: 2, totalMinor: shillings(4_500) });
    expect(tickedSummary(LINES, new Set())).toEqual({ lines: 0, invoices: 0, totalMinor: 0 });
  });
});

describe("what each row says", () => {
  it("says nothing for a line that can simply come off, and when the learner chose the fee", () => {
    expect(lineState(line(), money)).toBeNull();
    expect(lineState(line({ chose: true }), money)).toBe("Chose this fee");
  });

  it("says why a line cannot come off", () => {
    expect(lineState(line({ blocked: "paid", paid_minor: shillings(30_000) }), money)).toBe("KSh 30,000 paid: taking it off would leave them overpaid");
    expect(lineState(line({ blocked: "charges", charges_minor: shillings(1_500) }), money)).toBe("KSh 1,500 of charges on the invoice: it would come to less than the charges");
    expect(lineState(line({ blocked: "not_whole" }), money)).toContain("not in whole shillings");
  });

  it("says when and why a line was taken off, on the school's day", () => {
    expect(lineState(line({ blocked: "removed", chose: true, removed_at: "2026-12-23T09:15:00Z", removed_reason: "Swimming is optional" }), money))
      .toBe("Taken off on 23 Dec 2026: Swimming is optional");
    // 21:30 UTC is already the next day in Nairobi
    expect(lineState(line({ blocked: "removed", removed_at: "2026-12-23T21:30:00Z", removed_reason: null }), money)).toBe("Taken off on 24 Dec 2026");
  });

  it("makes a row for every line with its class, amount and whether it can be ticked", () => {
    const rows = lineRows([...LINES, line({ line_id: "ln-4", class_name: null })], money);
    expect(rows[0]).toEqual({ key: "ln-1", name: "Amina Otieno", admissionNo: "A-101", className: "Grade 3", amountMinor: shillings(2_000), state: null, tickable: true });
    expect(rows[2]).toMatchObject({ key: "ln-3", tickable: false, state: expect.stringContaining("paid") });
    expect(rows[3]!.className).toBe("No class");
  });
});

describe("the words", () => {
  it("labels the button with what it takes off", () => {
    expect(takeOffButtonLabel(214, shillings(428_000), false, money)).toBe("Take off 214 fees · KSh 428,000");
    expect(takeOffButtonLabel(1, shillings(2_000), false, money)).toBe("Take off 1 fee · KSh 2,000");
    expect(takeOffButtonLabel(0, 0, false, money)).toBe("Take off fees");
    expect(takeOffButtonLabel(214, shillings(428_000), true, money)).toBe("Taking off…");
  });

  it("asks before taking the fee off, saying it goes for good and how to bill it again (migration 212)", () => {
    expect(confirmWords("Swimming", 214, shillings(428_000), money)).toEqual({
      title: "Take Swimming off 214 invoices?",
      body: "KSh 428,000 comes off what families owe. The fee is removed from each invoice for good: nothing of it stays on the invoice. To bill it again later, use Add missed fees.",
    });
    expect(confirmWords("Swimming", 1, shillings(2_000), money).title).toBe("Take Swimming off 1 invoice?");
  });

  it("sends a reason the API accepts (3 to 300 characters), since the window no longer asks for one", () => {
    expect(TAKE_OFF_REASON.trim().length).toBeGreaterThanOrEqual(3);
    expect(TAKE_OFF_REASON.length).toBeLessThanOrEqual(300);
    expect(TAKE_OFF_REASON).toBe(TAKE_OFF_REASON.trim());
  });

  it("tells what the run did, and the lines it left on, grouped by why", () => {
    const run = (over: Partial<ApiFeeRemovalRun> = {}): ApiFeeRemovalRun => ({ invoices_changed: 214, lines_removed: 214, total_minor: shillings(428_000), paid_invoices_changed: 0, skipped: [], ...over });
    const skip = (why: ApiFeeRemovalRun["skipped"][number]["why"]) => ({ line_id: "x", invoice_id: "y", learner_id: "z", full_name: "A", name: "Swimming", amount_minor: 100, why });
    expect(doneMessage(run(), "Swimming", money)).toBe("Took Swimming off 214 invoices (KSh 428,000).");
    expect(doneMessage(run({ invoices_changed: 1, lines_removed: 1, total_minor: shillings(2_000) }), "Swimming", money)).toBe("Took Swimming off 1 invoice (KSh 2,000).");
    expect(doneMessage(run({ paid_invoices_changed: 3 }), "Swimming", money)).toBe("Took Swimming off 214 invoices (KSh 428,000). 3 of them already had money paid: their balance went down.");
    expect(doneMessage(run({ skipped: [skip("removed"), skip("paid"), skip("removed"), skip("voided")] }), "Swimming", money)).toBe(
      "Took Swimming off 214 invoices (KSh 428,000). Left on their invoices: 2 already taken off; 1 where the family has paid more than the invoice would come to; 1 on invoices that were voided meanwhile.",
    );
    expect(doneMessage(run({ invoices_changed: 0, lines_removed: 0, total_minor: 0, skipped: [skip("removed")] }), "Swimming", money)).toBe(
      "Nothing was taken off. Left on their invoices: 1 already taken off.",
    );
    expect(skippedSentence([])).toBeNull();
  });

  it("warns that a fee that is not optional is billed again, and says who chose an optional one", () => {
    expect(removalNotes({ name: "Swimming", optional: false }, preview())).toEqual([
      "Swimming is still billed to every learner it is for. Mark it optional in Fee structure (and tick who takes it in Optional fees), or Add missed fees will offer it again and the next billing will charge it again.",
    ]);
    expect(removalNotes({ name: "Swimming", optional: true }, preview())).toEqual(["1 learner chose it: they are left unticked."]);
    expect(removalNotes({ name: "Swimming", optional: true }, preview({ totals: { ...preview().totals, can_remove_chose: 12 } }))).toEqual(["12 learners chose it: they are left unticked."]);
    expect(removalNotes({ name: "Swimming", optional: true }, preview({ totals: { ...preview().totals, can_remove_chose: 0 } }))).toEqual([]);
  });

  it("says when only the first 5,000 lines are listed", () => {
    expect(removalNotes({ name: "Swimming", optional: true }, preview({ lines_cut: true, totals: { ...preview().totals, can_remove_chose: 0 } }))).toEqual([
      "Only the first 5,000 fees are listed. Run this again afterwards to take off the rest.",
    ]);
  });
});
