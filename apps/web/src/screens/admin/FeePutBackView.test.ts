import { describe, expect, it } from "vitest";
import type { ApiFeeRemovalFee, ApiFeeRemovalLine } from "@figbloom/shared";
import {
  choiceDetail, confirmWords, defaultTicks, doneMessage, lineRows, putBackButtonLabel, putBackChoices, putBackNotes, skippedSentence, takenOffLines,
  tickedIds, tickedSummary, toggled,
} from "./FeePutBackView";

const shillings = (n: number) => n * 100;
const money = (minor: number) => `KSh ${(minor / 100).toLocaleString("en-US")}`;

function fee(over: Partial<ApiFeeRemovalFee> = {}): ApiFeeRemovalFee {
  return {
    fee_id: "f-swim", name: "Swimming", category_name: "Activities", category_order: 20, applies_to: "all", form_level: null, education_level: null,
    optional: true, frequency: "term", source: "fixed", lines: 3, removed: 2, chose: 1, total_minor: shillings(2_000), ...over,
  };
}

function line(over: Partial<ApiFeeRemovalLine> = {}): ApiFeeRemovalLine {
  return {
    line_id: "ln-1", invoice_id: "inv-1", learner_id: "l-1", admission_no: "A-101", full_name: "Amina Otieno", class_name: "Grade 3", form_level: null,
    fee_id: "f-swim", name: "Swimming", category_name: "Activities", amount_minor: shillings(2_000), invoice_total_minor: shillings(28_000),
    paid_minor: 0, charges_minor: 0, chose: false, blocked: "removed", removed_at: "2026-12-23T09:00:00Z", removed_reason: "Swimming is optional", ...over,
  };
}

/** Swimming taken off Amina and Brian (Brian chose it); still on Carol's invoice. */
const LINES: ApiFeeRemovalLine[] = [
  line(),
  line({ line_id: "ln-2", invoice_id: "inv-2", learner_id: "l-2", full_name: "Brian Kamau", admission_no: "A-102", chose: true }),
  line({ line_id: "ln-3", invoice_id: "inv-3", learner_id: "l-3", full_name: "Carol Wanjiru", admission_no: "A-103", blocked: null, removed_at: null, removed_reason: null }),
];

describe("the fees to choose from", () => {
  it("offers only fees with a line taken off now, one per name and heading, adding the year groups up", () => {
    const choices = putBackChoices({
      fees: [
        fee(),
        fee({ fee_id: "f-book-1", name: "Book Fund", category_name: "Compulsory", optional: false, form_level: 1, removed: 4 }),
        fee({ fee_id: "f-book-2", name: " book  fund ", category_name: "Compulsory", optional: false, form_level: 2, removed: 0 }),
        fee({ fee_id: "f-trip", name: "Trip", category_name: null, removed: 0 }),
      ],
    });
    expect(choices.map((c) => [c.name, c.heading, c.takenOff, c.yearGroups, c.optional, c.feeIds])).toEqual([
      ["Swimming", "Activities", 2, 1, true, ["f-swim"]],
      ["Book Fund", "Compulsory", 4, 2, false, ["f-book-1", "f-book-2"]],
    ]);
    expect(putBackChoices({ fees: [fee({ removed: 0 })] })).toEqual([]);
  });

  it("says how many invoices it was taken off, whether it is optional, and across how many year groups", () => {
    expect(choiceDetail({ takenOff: 2, yearGroups: 1, optional: true })).toBe("Taken off 2 invoices · Optional");
    expect(choiceDetail({ takenOff: 1, yearGroups: 3, optional: false })).toBe("Taken off 1 invoice · 3 year groups");
  });
});

describe("the lines and the ticks", () => {
  it("lists only the lines taken off, and ticks all of them at first", () => {
    expect(takenOffLines(LINES).map((l) => l.line_id)).toEqual(["ln-1", "ln-2"]);
    expect([...defaultTicks(LINES)]).toEqual(["ln-1", "ln-2"]);
  });

  it("never ticks a line that is not taken off, and sends only listed lines still taken off, in order", () => {
    let t = toggled(new Set(), LINES, "ln-3", true);
    expect(t.size).toBe(0);
    t = toggled(t, LINES, "ln-2", true);
    t = toggled(t, LINES, "ln-1", true);
    expect(tickedIds(LINES, t)).toEqual(["ln-1", "ln-2"]);
    expect(tickedIds(LINES, toggled(t, LINES, "ln-1", false))).toEqual(["ln-2"]);
    expect(tickedIds(LINES, new Set(["ln-3", "gone"]))).toEqual([]);
  });

  it("adds the ticks up: lines, invoices, amount, and how many of those learners did not choose the fee", () => {
    expect(tickedSummary(LINES, new Set(["ln-1", "ln-2", "ln-3"]))).toEqual({ lines: 2, invoices: 2, totalMinor: shillings(4_000), notChosen: 1 });
    expect(tickedSummary(LINES, new Set())).toEqual({ lines: 0, invoices: 0, totalMinor: 0, notChosen: 0 });
  });

  it("each row says who, the class, the amount, and when and why it was taken off", () => {
    expect(lineRows(LINES, money)).toEqual([
      { key: "ln-1", name: "Amina Otieno", admissionNo: "A-101", className: "Grade 3", amountMinor: shillings(2_000), state: "Taken off on 23 Dec 2026: Swimming is optional", chose: false },
      { key: "ln-2", name: "Brian Kamau", admissionNo: "A-102", className: "Grade 3", amountMinor: shillings(2_000), state: "Taken off on 23 Dec 2026: Swimming is optional", chose: true },
    ]);
    expect(lineRows([line({ class_name: null, removed_reason: null })], money)[0]).toMatchObject({ className: "No class", state: "Taken off on 23 Dec 2026" });
  });
});

describe("the words", () => {
  it("the button, the question and the toast", () => {
    expect(putBackButtonLabel(0, 0, false, money)).toBe("Put back fees");
    expect(putBackButtonLabel(2, shillings(4_000), false, money)).toBe("Put back 2 fees · KSh 4,000");
    expect(putBackButtonLabel(1, shillings(2_000), false, money)).toBe("Put back 1 fee · KSh 2,000");
    expect(putBackButtonLabel(2, shillings(4_000), true, money)).toBe("Putting back…");
    expect(confirmWords("Swimming", 2, shillings(4_000), money)).toEqual({
      title: "Put Swimming back on 2 invoices?",
      body: "KSh 4,000 is added to what families owe. If you already billed it again another way (a charge or a custom fee), cancel that first so it is not billed twice.",
    });
    expect(doneMessage({ invoices_changed: 2, lines_restored: 2, total_minor: shillings(4_000), skipped: [] }, "Swimming", money)).toBe("Put Swimming back on 2 invoices (KSh 4,000).");
  });

  it("says which lines were not put back, and why", () => {
    const skip = (why: "not_removed" | "voided") => ({ line_id: "x", invoice_id: "i", learner_id: "l", full_name: "A", name: "Swimming", amount_minor: shillings(2_000), why });
    expect(skippedSentence([])).toBeNull();
    expect(skippedSentence([skip("voided"), skip("not_removed"), skip("not_removed")])).toBe("Not put back: 2 not taken off any more; 1 on invoices that were voided meanwhile.");
    expect(doneMessage({ invoices_changed: 0, lines_restored: 0, total_minor: 0, skipped: [skip("not_removed")] }, "Swimming", money)).toBe("Nothing was put back. Not put back: 1 not taken off any more.");
    expect(doneMessage({ invoices_changed: 1, lines_restored: 1, total_minor: shillings(2_000), skipped: [skip("voided")] }, "Swimming", money))
      .toBe("Put Swimming back on 1 invoice (KSh 2,000). Not put back: 1 on invoices that were voided meanwhile.");
  });

  it("warns that an optional fee goes back on this term only for learners who did not choose it, and when the list is cut", () => {
    expect(putBackNotes({ name: "Swimming", optional: true }, { lines_cut: false }, 1)).toEqual([
      "Swimming is optional and 1 ticked learner did not choose it. It goes back on this term's invoices only: to bill them next term too, tick them in Optional fees.",
    ]);
    expect(putBackNotes({ name: "Swimming", optional: true }, { lines_cut: false }, 0)).toEqual([]);
    expect(putBackNotes({ name: "Book Fund", optional: false }, { lines_cut: false }, 3)).toEqual([]);
    expect(putBackNotes({ name: "Book Fund", optional: false }, { lines_cut: true }, 0)).toEqual(["Only the first 5,000 fees are listed. Run this again afterwards to put back the rest."]);
  });
});
