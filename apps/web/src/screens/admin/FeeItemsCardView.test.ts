import { describe, expect, it } from "vitest";
import { itemsForStudent, totalCents, type ApiFee, type FeeItem } from "@figbloom/shared";
import { LEFT_OUT_ORDER, leftOutNote, leftOutReason, splitTermItems, totalsHeading } from "./FeeItemsCardView";

const TERM = "term-1";
const shillings = (n: number) => n * 100;

/** One fee and its one item in the term; the item id is `item-<name>`. */
function fee(name: string, amount: number, over: Partial<ApiFee> = {}): ApiFee {
  return {
    id: `fee-${name}`, name, category_id: null, category_name: null, category_order: null, frequency: "term", new_learners_only: false, optional: false,
    source: "fixed", unit_period: "term", unit_count: 1, applies_to: "all", form_level: null, active: true, archived_at: null, choices_count: 0,
    items: [{ id: `item-${name}`, term_id: TERM, amount_minor: shillings(amount) }], created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
    ...over,
  };
}
const itemOf = (f: ApiFee): FeeItem => ({
  id: f.items[0]!.id, tenant_id: "t", term_id: TERM, name: f.name, amount_cents: f.items[0]!.amount_minor, applies_to: f.applies_to, form_level: f.form_level, level: null,
});

/** The Lite View sheet as the Fees page read it: Term 1 of the walkthrough, 12 items that added up to KSh 20,500. */
const FEES: ApiFee[] = [
  fee("School fees", 12_500), fee("Coding and robotics", 1_500), fee("French", 500), fee("Exam", 500),
  fee("Maintenance", 500, { frequency: "year" }), fee("Assessment book", 500, { frequency: "year" }), fee("Diary", 500, { frequency: "year" }),
  fee("Admission", 1_000, { frequency: "year", new_learners_only: true }), fee("Interview", 500, { frequency: "year", new_learners_only: true }),
  fee("Remedial", 1_000, { optional: true }),
  fee("Activity fee", 1_500, { source: "activity" }),
  fee("Bus", 0, { source: "transport" }),
];
const ITEMS = FEES.map(itemOf);

describe("leftOutReason", () => {
  it("is null for a fixed, every-term fee that is not optional and not for new comers", () => {
    expect(leftOutReason(fee("School fees", 1))).toBeNull();
  });

  it("names the one thing that keeps a fee out of the totals", () => {
    expect(leftOutReason(fee("Diary", 1, { frequency: "year" }))).toBe("yearly");
    expect(leftOutReason(fee("Admission", 1, { new_learners_only: true }))).toBe("new_comers");
    expect(leftOutReason(fee("Remedial", 1, { optional: true }))).toBe("optional");
    expect(leftOutReason(fee("Activity fee", 1, { source: "activity" }))).toBe("activity");
    expect(leftOutReason(fee("Bus", 0, { source: "transport" }))).toBe("transport");
  });

  it("names the most specific reason when a fee has more than one", () => {
    expect(leftOutReason(fee("Admission", 1, { frequency: "year", new_learners_only: true }))).toBe("new_comers");
    expect(leftOutReason(fee("Trip", 1, { frequency: "year", optional: true }))).toBe("optional");
    expect(leftOutReason(fee("Bus", 0, { source: "transport", frequency: "year" }))).toBe("transport");
  });
});

describe("splitTermItems", () => {
  it("adds up only what a learner pays every term: KSh 15,000 here, not the KSh 20,500 of every item", () => {
    const { regular } = splitTermItems(ITEMS, FEES);
    expect(regular.map((i) => i.name)).toEqual(["School fees", "Coding and robotics", "French", "Exam"]);
    expect(totalCents(ITEMS)).toBe(shillings(20_500));
    expect(totalCents(regular)).toBe(shillings(15_000));
  });

  it("names what it leaves out, grouped by reason, in a fixed order, each name once and in order", () => {
    const { leftOut } = splitTermItems(ITEMS, FEES);
    expect(leftOut.map((g) => g.reason)).toEqual(["new_comers", "yearly", "optional", "activity", "transport"]);
    expect(leftOut.map((g) => g.reason)).toEqual([...LEFT_OUT_ORDER]);
    expect(leftOut[0]!.names).toEqual(["Admission", "Interview"]);
    expect(leftOut[1]!.names).toEqual(["Assessment book", "Diary", "Maintenance"]);
    expect(leftOut[2]!.names).toEqual(["Remedial"]);
  });

  it("leaves nothing out, and says nothing, when every item is a regular fee", () => {
    const plain = FEES.slice(0, 4);
    const { regular, leftOut } = splitTermItems(plain.map(itemOf), plain);
    expect(regular).toHaveLength(4);
    expect(leftOut).toEqual([]);
    expect(leftOutNote(leftOut)).toBe("");
  });

  it("keeps the audience: a boarders-only or one-year-group regular fee still counts, for those learners only", () => {
    const boarding = fee("Boarding", 8_000, { applies_to: "boarders" });
    const grade4 = fee("Trip", 700, { applies_to: "form_level", form_level: 4 });
    const fees = [FEES[0]!, boarding, grade4];
    const { regular } = splitTermItems(fees.map(itemOf), fees);
    expect(regular).toHaveLength(3);
    const day = itemsForStudent(regular, { boarding: false }, 4, null);
    const boarder = itemsForStudent(regular, { boarding: true }, 5, null);
    expect(totalCents(day)).toBe(shillings(12_500 + 700));
    expect(totalCents(boarder)).toBe(shillings(12_500 + 8_000));
  });

  it("keeps an item whose fee was not read as regular, rather than dropping it", () => {
    const orphan: FeeItem = { ...itemOf(FEES[0]!), id: "item-orphan", name: "Orphan" };
    const { regular, leftOut } = splitTermItems([orphan], FEES);
    expect(regular.map((i) => i.name)).toEqual(["Orphan"]);
    expect(leftOut).toEqual([]);
  });

  it("matches an item to its fee by the item's id, so two fees of the same name are told apart", () => {
    const a = fee("Remedial", 1_000, { id: "fee-a", optional: true, items: [{ id: "i-a", term_id: TERM, amount_minor: 100_000 }] });
    const b = fee("Remedial", 2_000, { id: "fee-b", items: [{ id: "i-b", term_id: TERM, amount_minor: 200_000 }] });
    const items: FeeItem[] = [{ ...itemOf(a), id: "i-a" }, { ...itemOf(b), id: "i-b" }];
    const { regular, leftOut } = splitTermItems(items, [a, b]);
    expect(regular.map((i) => i.id)).toEqual(["i-b"]);
    expect(leftOut).toHaveLength(1);
  });
});

describe("leftOutNote", () => {
  it("reads as one sentence naming each group's fees and why", () => {
    expect(leftOutNote(splitTermItems(ITEMS, FEES).leftOut)).toBe(
      "Not in these totals: Admission, Interview (new comers only); Assessment book, Diary, Maintenance (once a year); Remedial (optional); "
      + "Activity fee (billed to the members of its activity); Bus (priced by route band).",
    );
  });
});

describe("totalsHeading", () => {
  it("says regular fees only when something is left out", () => {
    expect(totalsHeading(false)).toBe("What each year group pays in total");
    expect(totalsHeading(true)).toBe("What each year group pays each term, regular fees");
  });
});
