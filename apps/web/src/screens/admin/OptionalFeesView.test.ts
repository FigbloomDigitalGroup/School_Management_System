import { describe, expect, it } from "vitest";
import type { ApiFee, ApiFeeChoice } from "@figbloom/shared";
import {
  NEXT_RUN_NOTE, changeSummary, classCount, classRows, hasChanges, noAmountWarning, optedInHeading, optedInList, optionalFeesOf, pickOptionalFee,
  planChoiceChanges, savedMessage, withAllTicked, withTick, type RosterLearner,
} from "./OptionalFeesView";

let seq = 0;
function fee(over: Partial<ApiFee> = {}): ApiFee {
  seq += 1;
  return {
    id: `fee-${seq}`, name: `Fee ${seq}`, category_id: null, category_name: null, category_order: null, frequency: "term", new_learners_only: false, optional: true,
    source: "fixed", unit_period: "term", unit_count: 1, applies_to: "all", form_level: null, active: true, archived_at: null, choices_count: 0,
    items: [{ id: `i-${seq}`, term_id: "t1", amount_minor: 150_000 }], created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z",
    ...over,
  };
}
const learner = (id: string, full_name: string, admission_no = id.toUpperCase()): RosterLearner => ({ id, admission_no, full_name });
const choice = (learner_id: string, full_name: string, admission_no = learner_id.toUpperCase()): ApiFeeChoice => ({ learner_id, full_name, admission_no, created_at: "2026-01-01T00:00:00Z" });

const roster = [learner("l3", "Wanjiru Kamau"), learner("l1", "Amina Ochieng"), learner("l2", "Brian Otieno")];

describe("which fees can be opted in to", () => {
  it("keeps active optional fees, in heading order with no heading last, then by name", () => {
    const karate = fee({ name: "Karate", category_name: "Optional", category_order: 20 });
    const ballet = fee({ name: "ballet", category_name: "Optional", category_order: 20 });
    const remedial = fee({ name: "Remedial" });
    const early = fee({ name: "Zed club", category_name: "Clubs", category_order: 5 });
    const required = fee({ name: "School fees", optional: false });
    const archived = fee({ name: "Old", archived_at: "2026-02-01T00:00:00Z", active: false });
    expect(optionalFeesOf([remedial, karate, required, archived, early, ballet]).map((f) => f.name)).toEqual(["Zed club", "ballet", "Karate", "Remedial"]);
  });

  it("picks the chosen fee while it is on the list, else the first, else none", () => {
    const a = fee({ name: "A" }), b = fee({ name: "B" });
    expect(pickOptionalFee([a, b], b.id)).toBe(b);
    expect(pickOptionalFee([a, b], "gone")).toBe(a);
    expect(pickOptionalFee([a, b], null)).toBe(a);
    expect(pickOptionalFee([], null)).toBeNull();
  });

  it("warns when the fee has no amount in the year, so ticking charges nothing yet", () => {
    expect(noAmountWarning(fee({ name: "Karate", items: [] }), "2027")).toBe("Karate has no amount in 2027, so nothing is charged yet. Set its amount in Fee structure.");
    expect(noAmountWarning(fee(), "2027")).toBeNull();
  });
});

describe("the class and its ticks", () => {
  const chosen = new Set(["l1"]);

  it("lists the class by name with what is saved", () => {
    expect(classRows(roster, chosen, new Map()).map((r) => [r.name, r.ticked, r.changed])).toEqual([
      ["Amina Ochieng", true, false], ["Brian Otieno", false, false], ["Wanjiru Kamau", false, false],
    ]);
  });

  it("shows what has been ticked or unticked since, and marks it as changed", () => {
    const edits = withTick(withTick(new Map(), chosen, "l2", true), chosen, "l1", false);
    expect(classRows(roster, chosen, edits).map((r) => [r.name, r.ticked, r.changed])).toEqual([
      ["Amina Ochieng", false, true], ["Brian Otieno", true, true], ["Wanjiru Kamau", false, false],
    ]);
  });

  it("leaves nothing to save when a tick is changed and changed back", () => {
    const once = withTick(new Map(), chosen, "l2", true);
    expect(once.size).toBe(1);
    const back = withTick(once, chosen, "l2", false);
    expect(back.size).toBe(0);
    // ticking someone who is already saved as opted in is not an edit either
    expect(withTick(new Map(), chosen, "l1", true).size).toBe(0);
  });

  it("does not change the edits it is given", () => {
    const edits = new Map<string, boolean>();
    withTick(edits, chosen, "l2", true);
    expect(edits.size).toBe(0);
  });

  it("plans the adds and the removes, in roster order, and nothing for a learner whose tick matches what is saved", () => {
    const edits = withTick(withTick(withTick(new Map(), chosen, "l2", true), chosen, "l3", true), chosen, "l1", false);
    expect(planChoiceChanges(roster, chosen, edits)).toEqual({ add: ["l3", "l2"], remove: ["l1"] });
    expect(planChoiceChanges(roster, chosen, new Map())).toEqual({ add: [], remove: [] });
  });

  it("ignores an edit for a learner who is not in the class shown", () => {
    const edits = new Map([["someone-else", true]]);
    expect(planChoiceChanges(roster, chosen, edits)).toEqual({ add: [], remove: [] });
  });

  it("ticks or unticks the whole class at once", () => {
    const all = withAllTicked(new Map(), roster, chosen, true);
    expect(planChoiceChanges(roster, chosen, all)).toEqual({ add: ["l3", "l2"], remove: [] });
    expect(classRows(roster, chosen, all).every((r) => r.ticked)).toBe(true);
    const none = withAllTicked(new Map(), roster, chosen, false);
    expect(planChoiceChanges(roster, chosen, none)).toEqual({ add: [], remove: ["l1"] });
    expect(classRows(roster, chosen, none).some((r) => r.ticked)).toBe(false);
  });

  it("says what a save would do, and nothing when there is nothing to save", () => {
    expect(changeSummary({ add: ["a", "b", "c"], remove: ["d"] })).toBe("Add 3, remove 1");
    expect(changeSummary({ add: ["a"], remove: [] })).toBe("Add 1");
    expect(changeSummary({ add: [], remove: ["a", "b"] })).toBe("Remove 2");
    expect(changeSummary({ add: [], remove: [] })).toBeNull();
    expect(hasChanges({ add: [], remove: [] })).toBe(false);
    expect(hasChanges({ add: [], remove: ["x"] })).toBe(true);
  });

  it("counts the ticked learners of the class", () => {
    expect(classCount(classRows(roster, new Set(["l1", "l2"]), new Map()))).toBe("2 of 3 in this class");
  });
});

describe("who has opted in, and the words", () => {
  it("lists everyone who opted in by name, and counts them", () => {
    const list = optedInList([choice("l2", "Brian Otieno"), choice("l1", "Amina Ochieng")]);
    expect(list.map((c) => c.name)).toEqual(["Amina Ochieng", "Brian Otieno"]);
    expect(list[0]).toEqual({ learnerId: "l1", admissionNo: "L1", name: "Amina Ochieng" });
    expect(optedInHeading(0, "Karate")).toBe("Nobody has opted in to Karate yet.");
    expect(optedInHeading(1, "Karate")).toBe("1 learner has opted in to Karate.");
    expect(optedInHeading(2400, "Karate")).toBe(`${(2400).toLocaleString()} learners have opted in to Karate.`);
  });

  it("says a saved change takes effect at the next billing run", () => {
    expect(savedMessage("Karate", 3, 1)).toBe("Karate: 3 opted in, 1 removed. Takes effect at the next billing run.");
    expect(savedMessage("Karate", 0, 2)).toBe("Karate: 2 removed. Takes effect at the next billing run.");
    expect(savedMessage("Karate", 0, 0)).toBe("No change to Karate.");
  });

  it("says plainly that opting in affects the next run and leaves learners already invoiced alone", () => {
    expect(NEXT_RUN_NOTE).toMatch(/next billing run/);
    expect(NEXT_RUN_NOTE).toMatch(/already invoiced this term are not changed/);
  });
});
