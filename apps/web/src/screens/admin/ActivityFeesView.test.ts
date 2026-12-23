import { describe, expect, it } from "vitest";
import { adminAccessFor, type ActivityRow, type ApiFee } from "@figbloom/shared";
import {
  activityFeeCell, activityFeePatch, appliedFee, activityFeesOf, feeAmountHint, feeFormOf, mayOpenActivityReport, movedMessage, moveOffer,
} from "./ActivityFeesView";

const money = (minor: number) => `KSh ${(minor / 100).toLocaleString("en-KE")}`;

let seq = 0;
function fee(over: Partial<ApiFee> = {}): ApiFee {
  seq += 1;
  return {
    id: `fee-${seq}`, name: `Fee ${seq}`, category_id: null, category_name: null, category_order: null, frequency: "term", new_learners_only: false, optional: false,
    source: "activity", unit_period: "term", unit_count: 1, applies_to: "all", form_level: null, active: true, archived_at: null, choices_count: 0,
    items: [{ id: `i-${seq}`, term_id: "t1", amount_minor: 150_000 }], created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
    ...over,
  };
}

const none = { feeId: null, priceMinor: null } as const;

describe("which fees an activity can be linked to", () => {
  it("keeps active activity fees only, by name", () => {
    const list = [
      fee({ name: "Termly clubs" }),
      fee({ name: "Activity fee" }),
      fee({ name: "School fees", source: "fixed" }),
      fee({ name: "Bus", source: "transport" }),
      fee({ name: "Old activity fee", active: false, archived_at: "2026-02-01T00:00:00Z" }),
    ];
    expect(activityFeesOf(list).map((f) => f.name)).toEqual(["Activity fee", "Termly clubs"]);
  });

  it("returns nothing when the school has no activity fee", () => {
    expect(activityFeesOf([fee({ source: "fixed" })])).toEqual([]);
    expect(activityFeesOf([])).toEqual([]);
  });
});

describe("feeAmountHint", () => {
  it("names one amount, a range, a yearly fee and a fee with no amount", () => {
    expect(feeAmountHint(fee(), money)).toBe("KSh 1,500 a term");
    expect(feeAmountHint(fee({ items: [{ id: "a", term_id: "t1", amount_minor: 100_000 }, { id: "b", term_id: "t2", amount_minor: 150_000 }, { id: "c", term_id: "t3", amount_minor: 150_000 }] }), money)).toBe("KSh 1,000 to KSh 1,500 a term");
    expect(feeAmountHint(fee({ frequency: "year" }), money)).toBe("KSh 1,500 once a year");
    expect(feeAmountHint(fee({ frequency: "one_off" }), money)).toBe("KSh 1,500 one-off");
    expect(feeAmountHint(fee({ items: [] }), money)).toBe("No amount set for this year yet");
  });
});

describe("activityFeeCell", () => {
  const activityFee = fee({ id: "f-act", name: "Activity fee" });

  it("says an activity with no fee is not billed", () => {
    expect(activityFeeCell(none, [activityFee], money)).toEqual({ billed: false, primary: "Not billed", secondary: null });
    // an activity the legacy build read, with no fee fields at all
    expect(activityFeeCell({} as Pick<ActivityRow, "feeId" | "priceMinor">, [activityFee], money).billed).toBe(false);
  });

  it("shows the activity's own price when it has one", () => {
    expect(activityFeeCell({ feeId: "f-act", priceMinor: 200_000 }, [activityFee], money)).toEqual({ billed: true, primary: "Activity fee", secondary: "KSh 2,000 each" });
  });

  it("shows the fee's amount when the activity has no price of its own", () => {
    expect(activityFeeCell({ feeId: "f-act", priceMinor: null }, [activityFee], money)).toEqual({ billed: true, primary: "Activity fee", secondary: "Fee amount: KSh 1,500 a term" });
  });

  it("still says it is billed when the fee list is not available", () => {
    expect(activityFeeCell({ feeId: "f-act", priceMinor: null }, null, money)).toEqual({ billed: true, primary: "A fee", secondary: "The fee's amount" });
    expect(activityFeeCell({ feeId: "f-gone", priceMinor: 100_000 }, [activityFee], money)).toEqual({ billed: true, primary: "A fee", secondary: "KSh 1,000 each" });
  });
});

describe("feeFormOf", () => {
  it("opens an activity with its fee and its price in shillings", () => {
    expect(feeFormOf({ feeId: "f1", priceMinor: 250_000 })).toEqual({ feeId: "f1", priceText: "2500" });
    expect(feeFormOf({ feeId: "f1", priceMinor: null })).toEqual({ feeId: "f1", priceText: "" });
  });

  it("opens a new activity, or one the legacy build read, with no fee", () => {
    expect(feeFormOf()).toEqual({ feeId: "", priceText: "" });
    expect(feeFormOf({} as Pick<ActivityRow, "feeId" | "priceMinor">)).toEqual({ feeId: "", priceText: "" });
  });
});

describe("activityFeePatch", () => {
  it("sends nothing when the fee and the price are as they were", () => {
    expect(activityFeePatch(null, { feeId: "", priceText: "" })).toEqual({ ok: true, patch: {} });
    expect(activityFeePatch(none, { feeId: "", priceText: "  " })).toEqual({ ok: true, patch: {} });
    expect(activityFeePatch({ feeId: "f1", priceMinor: 150_000 }, { feeId: "f1", priceText: "1,500" })).toEqual({ ok: true, patch: {} });
    expect(activityFeePatch({ feeId: "f1", priceMinor: null }, { feeId: "f1", priceText: "" })).toEqual({ ok: true, patch: {} });
  });

  it("links a fee with no price of its own: the fee's amount is charged", () => {
    expect(activityFeePatch(none, { feeId: "f1", priceText: "" })).toEqual({ ok: true, patch: { feeId: "f1", priceMinor: null } });
  });

  it("links a fee with a price in whole shillings, accepting a comma", () => {
    expect(activityFeePatch(none, { feeId: "f1", priceText: "2,000" })).toEqual({ ok: true, patch: { feeId: "f1", priceMinor: 200_000 } });
  });

  it("sends the fee and the price together when only the price changed", () => {
    expect(activityFeePatch({ feeId: "f1", priceMinor: 150_000 }, { feeId: "f1", priceText: "1800" })).toEqual({ ok: true, patch: { feeId: "f1", priceMinor: 180_000 } });
    expect(activityFeePatch({ feeId: "f1", priceMinor: 150_000 }, { feeId: "f1", priceText: "" })).toEqual({ ok: true, patch: { feeId: "f1", priceMinor: null } });
  });

  it("takes the fee away and the price with it", () => {
    expect(activityFeePatch({ feeId: "f1", priceMinor: 150_000 }, { feeId: "", priceText: "" })).toEqual({ ok: true, patch: { feeId: null, priceMinor: null } });
    expect(activityFeePatch({ feeId: "f1", priceMinor: null }, { feeId: "", priceText: "" })).toEqual({ ok: true, patch: { feeId: null, priceMinor: null } });
  });

  it("moves an activity to another fee", () => {
    expect(activityFeePatch({ feeId: "f1", priceMinor: null }, { feeId: "f2", priceText: "" })).toEqual({ ok: true, patch: { feeId: "f2", priceMinor: null } });
  });

  it("refuses a price with no fee", () => {
    expect(activityFeePatch(none, { feeId: "", priceText: "1500" })).toEqual({ ok: false, message: "Choose the fee before giving the activity its own price." });
  });

  it("refuses a price that is not whole shillings above 0", () => {
    expect(activityFeePatch(none, { feeId: "f1", priceText: "0" })).toMatchObject({ ok: false });
    expect(activityFeePatch(none, { feeId: "f1", priceText: "12.50" })).toEqual({ ok: false, message: "Enter whole shillings: cents can't be paid or recorded." });
    expect(activityFeePatch(none, { feeId: "f1", priceText: "abc" })).toEqual({ ok: false, message: "Enter the amount in shillings, using digits only." });
    expect(activityFeePatch(none, { feeId: "f1", priceText: "999999999999" })).toEqual({ ok: false, message: "That price is too large." });
  });
});

describe("appliedFee", () => {
  it("is what the activity had when nothing was sent", () => {
    expect(appliedFee({ feeId: "f1", priceMinor: 150_000 }, {})).toEqual({ feeId: "f1", priceMinor: 150_000 });
    expect(appliedFee(null, {})).toEqual({ feeId: null, priceMinor: null });
  });

  it("is what was sent once it is saved, and no price once the fee is gone", () => {
    expect(appliedFee(null, { feeId: "f1", priceMinor: 200_000 })).toEqual({ feeId: "f1", priceMinor: 200_000 });
    expect(appliedFee({ feeId: "f1", priceMinor: 150_000 }, { feeId: "f1", priceMinor: null })).toEqual({ feeId: "f1", priceMinor: null });
    expect(appliedFee({ feeId: "f1", priceMinor: 150_000 }, { feeId: null, priceMinor: null })).toEqual({ feeId: null, priceMinor: null });
  });
});

describe("moveOffer", () => {
  const names: Record<string, string> = { l1: "Amina Hassan", l2: "Brian Otieno", l3: "Cheryl Wanjiru" };
  const nameOf = (id: string) => names[id] ?? "A learner";

  it("names where one learner is and offers to move them, saying nobody else was added", () => {
    const offer = moveOffer({ conflicts: [{ learnerId: "l1", inActivities: "Ballet" }], added: 0 }, nameOf, "Karate");
    expect(offer).toEqual({
      heading: "1 learner is already in another activity of this fee",
      lines: ["Amina Hassan is already in Ballet; move them instead."],
      addedNote: null,
      moveLabel: "Move them to Karate",
      learnerIds: ["l1"],
    });
  });

  it("says the others of the batch were added already, in the singular and the plural", () => {
    const one = moveOffer({ conflicts: [{ learnerId: "l1", inActivities: "Ballet" }], added: 1 }, nameOf, "Karate");
    expect(one.addedNote).toBe("The other 1 learner was added already.");
    const many = moveOffer({ conflicts: [{ learnerId: "l1", inActivities: "Ballet" }], added: 4 }, nameOf, "Karate");
    expect(many.addedNote).toBe("The other 4 learners were added already.");
  });

  it("lists several learners by name, each with where they are, and moves all of them", () => {
    const offer = moveOffer(
      { conflicts: [{ learnerId: "l3", inActivities: "Ballet and Skating" }, { learnerId: "l2", inActivities: null }, { learnerId: "l1", inActivities: "Ballet" }], added: 2 },
      nameOf,
      "Karate",
    );
    expect(offer.heading).toBe("3 learners are already in another activity of this fee");
    expect(offer.lines).toEqual([
      "Amina Hassan is already in Ballet; move them instead.",
      "Brian Otieno is already in another activity of this fee; move them instead.",
      "Cheryl Wanjiru is already in Ballet and Skating; move them instead.",
    ]);
    expect(offer.moveLabel).toBe("Move 3 learners to Karate");
    expect(offer.learnerIds).toEqual(["l1", "l2", "l3"]);
  });

  it("names a learner once even when the API reported them twice", () => {
    const offer = moveOffer({ conflicts: [{ learnerId: "l1", inActivities: "Ballet" }, { learnerId: "l1", inActivities: "Ballet" }], added: 0 }, nameOf, "Karate");
    expect(offer.learnerIds).toEqual(["l1"]);
    expect(offer.lines).toHaveLength(1);
  });
});

describe("movedMessage", () => {
  it("counts learners in the singular and the plural", () => {
    expect(movedMessage(1, "Karate")).toBe("1 learner moved to Karate");
    expect(movedMessage(3, "Karate")).toBe("3 learners moved to Karate");
  });
});

describe("mayOpenActivityReport", () => {
  it("follows the Fees page: a full admin and the Fees area may, the Activities area alone may not", () => {
    expect(mayOpenActivityReport("all")).toBe(true);
    expect(mayOpenActivityReport(adminAccessFor("staff", ["fees"]))).toBe(true);
    expect(mayOpenActivityReport(["activities"])).toBe(false);
    expect(mayOpenActivityReport([])).toBe(false);
  });
});
