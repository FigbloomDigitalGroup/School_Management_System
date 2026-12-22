import { describe, expect, it } from "vitest";
import type { ApiMissedFeesPreview } from "@figbloom/shared";
import {
  addButtonLabel, blockedReason, doneMessage, feeChoices, learnerRows, missedState, moreLearnersNote, newComersNote, notBilledNote, paidNote,
  pickedIds, sameNameNote, toggled, willAddLine,
} from "./MissedFeesView";

const shillings = (n: number) => n * 100;
const money = (minor: number) => `KSh ${(minor / 100).toLocaleString("en-US")}`;

/** After billing Term 1 the school added a Trip fee (2 learners) and Amina joined Karate. */
function preview(over: Partial<ApiMissedFeesPreview> = {}): ApiMissedFeesPreview {
  return {
    term_id: "t1", academic_year_id: "y1", invoices: 2, lines: 3, total_minor: shillings(5_200), paid_invoices: 1, new_comers_charged: 0, not_billed: 0,
    by_fee: [
      { fee_id: "f-trip", name: "Trip", category_id: "c-comp", category_name: "Compulsory", category_order: 10, learners: 2, total_minor: shillings(4_000) },
      { fee_id: "f-karate", name: "Karate", category_id: null, category_name: null, category_order: 0, learners: 1, total_minor: shillings(1_200) },
    ],
    learners: [
      {
        learner_id: "l-amina", full_name: "Amina Otieno", class_name: "Grade 3", invoice_id: "i1", paid_minor: shillings(5_000), total_minor: shillings(3_200),
        lines: [
          { fee_id: "f-trip", name: "Trip", category_name: "Compulsory", amount_minor: shillings(2_000) },
          { fee_id: "f-karate", name: "Karate", category_name: null, amount_minor: shillings(1_200) },
        ],
      },
      {
        learner_id: "l-brian", full_name: "Brian Kamau", class_name: null, invoice_id: "i2", paid_minor: 0, total_minor: shillings(2_000),
        lines: [{ fee_id: "f-trip", name: "Trip", category_name: "Compulsory", amount_minor: shillings(2_000) }],
      },
    ],
    learners_cut: false,
    same_name: [],
    same_name_count: 0,
    problems: [],
    ...over,
  };
}

describe("the fees to tick", () => {
  it("lists every missing fee in the server's order, with its heading, learners and amount", () => {
    expect(feeChoices(preview())).toEqual([
      { feeId: "f-trip", name: "Trip", heading: "Compulsory", learners: 2, totalMinor: shillings(4_000) },
      { feeId: "f-karate", name: "Karate", heading: null, learners: 1, totalMinor: shillings(1_200) },
    ]);
  });

  it("ticks and unticks without changing the old set, and sends only offered fees in the offered order", () => {
    const choices = feeChoices(preview());
    const none = new Set<string>();
    const one = toggled(none, "f-karate", true);
    const both = toggled(one, "f-trip", true);
    expect(none.size).toBe(0);
    expect(pickedIds(choices, both)).toEqual(["f-trip", "f-karate"]);
    expect(pickedIds(choices, toggled(both, "f-trip", false))).toEqual(["f-karate"]);
    // a fee ticked earlier that is no longer missing anywhere is not sent
    expect(pickedIds(choices, new Set(["f-gone", "f-trip"]))).toEqual(["f-trip"]);
  });
});

describe("the window's state", () => {
  it("is nothing when no invoice misses anything, choose until a fee is ticked, ready when it adds something", () => {
    expect(missedState(preview({ by_fee: [] }), [], null)).toBe("nothing");
    expect(missedState(preview(), [], null)).toBe("choose");
    expect(missedState(preview(), ["f-trip"], null)).toBe("choose");
    expect(missedState(preview(), ["f-trip"], preview())).toBe("ready");
    expect(missedState(preview(), ["f-trip"], preview({ invoices: 0, lines: 0 }))).toBe("nothing");
  });

  it("is blocked while the server lists a problem", () => {
    const problems = [{ code: "transport_stop_no_band", message: "Stop Kilimani has no fare band", count: 1 }] as ApiMissedFeesPreview["problems"];
    expect(missedState(preview(), ["f-bus"], preview({ problems }))).toBe("problems");
    expect(blockedReason(1)).toBe("Fix this before adding the fees:");
    expect(blockedReason(3)).toBe("Fix these 3 things before adding the fees:");
  });
});

describe("the words", () => {
  it("labels the button with what it adds", () => {
    expect(addButtonLabel(3, 2, false)).toBe("Add 3 fees to 2 invoices");
    expect(addButtonLabel(1, 1, false)).toBe("Add 1 fee to 1 invoice");
    expect(addButtonLabel(1_200, 1_100, false)).toBe("Add 1,200 fees to 1,100 invoices");
    expect(addButtonLabel(0, 0, false)).toBe("Add fees");
    expect(addButtonLabel(3, 2, true)).toBe("Adding…");
  });

  it("sums up the ticked fees", () => {
    expect(willAddLine(preview())).toBe("3 fees will be added to 2 invoices");
    expect(willAddLine({ lines: 1, invoices: 1 })).toBe("1 fee will be added to 1 invoice");
  });

  it("warns that a paid invoice's balance goes up, and says nothing when none is paid", () => {
    expect(paidNote(0)).toBeNull();
    expect(paidNote(1)).toBe("1 of these invoices already has money paid on it: the balance goes up, and what was paid stays as it is.");
    expect(paidNote(4)).toBe("4 of these invoices already have money paid on them: the balance goes up, and what was paid stays as it is.");
  });

  it("names new comers, learners with no invoice and fees left out for having the same name", () => {
    expect(newComersNote(0)).toBeNull();
    expect(newComersNote(2)).toContain("2 new comers will be charged a one-off fee");
    expect(notBilledNote(0)).toBeNull();
    expect(notBilledNote(1)).toBe("1 learner has no invoice for this term yet. Bill learners creates it, with every fee.");
    expect(notBilledNote(5)).toBe("5 learners have no invoice for this term yet. Bill learners creates theirs, with every fee.");
    expect(sameNameNote(0)).toBeNull();
    expect(sameNameNote(2)).toMatch(/^Not added: 2 fees whose name is already on the learner's invoice/);
    expect(sameNameNote(2)).toContain("change the total on their invoice");
  });

  it("reports the run, with the money and the paid invoices", () => {
    expect(doneMessage({ lines_added: 3, invoices_changed: 2, total_minor: shillings(5_200), paid_invoices_changed: 1 }, "Term 1", money))
      .toBe("Added 3 fees to 2 invoices for Term 1 (KSh 5,200). 1 of them was already paid in part or in full; the balance went up.");
    expect(doneMessage({ lines_added: 1, invoices_changed: 1, total_minor: shillings(1_200), paid_invoices_changed: 0 }, "Term 1", money))
      .toBe("Added 1 fee to 1 invoice for Term 1 (KSh 1,200).");
    // someone else added them first: the run is safe to repeat and says so
    expect(doneMessage({ lines_added: 0, invoices_changed: 0, total_minor: 0, paid_invoices_changed: 0 }, "Term 1", money))
      .toBe("Nothing was added: the invoices for Term 1 already have these fees.");
  });
});

describe("the learner table", () => {
  it("lists each learner with their class, the fees added, the amount and what they had paid", () => {
    expect(learnerRows(preview())).toEqual([
      { key: "l-amina", name: "Amina Otieno", className: "Grade 3", fees: "Trip, Karate", totalMinor: shillings(3_200), paidMinor: shillings(5_000) },
      { key: "l-brian", name: "Brian Kamau", className: "No class", fees: "Trip", totalMinor: shillings(2_000), paidMinor: 0 },
    ]);
  });

  it("says how many learners the table leaves out", () => {
    expect(moreLearnersNote(2, 2)).toBeNull();
    expect(moreLearnersNote(1_250, 300)).toBe("and 950 more learners (the totals above count everyone).");
    expect(moreLearnersNote(301, 300)).toBe("and 1 more learner (the totals above count everyone).");
  });
});
