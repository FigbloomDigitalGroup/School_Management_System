import { describe, expect, it } from "vitest";
import { yearGroupsOf, type ApiFee, type ApiFeeChoice } from "@figbloom/shared";
import {
  NEXT_RUN_NOTE, changeSummary, classCount, classRows, elsewhereTag, feeAmountWords, feeFor, feeLimits, feeNameKey, feeOptionGroups, feesForClass,
  hasChanges, noAmountWarning, noFeeForClassNote, notForClassNote, optedInHeading, optedInList, optedInSections, optionalFeesOf, pickFeeForClass,
  planChoiceChanges, sameFeeEveryYearGroup, savedMessage, tickedElsewhere, tickedElsewhereNote, withAllTicked, withTick, type ClassChoice,
  type RosterLearner,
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

  it("warns when the fee has no amount in the year, so ticking charges nothing yet", () => {
    expect(noAmountWarning(fee({ name: "Karate", items: [] }), "2027")).toBe("Karate has no amount in 2027, so nothing is charged yet. Set its amount in Fee structure.");
    expect(noAmountWarning(fee(), "2027")).toBeNull();
  });
});

// The school in the screenshot that started this: "Book Fund" added for every year group is one fee per year group, all with one name.
const pp1: ClassChoice = { id: "c-pp1", name: "PP1", level: "pre_primary", form_level: 1 };
const pp2: ClassChoice = { id: "c-pp2", name: "PP2", level: "pre_primary", form_level: 2 };
const g1: ClassChoice = { id: "c-g1", name: "Grade 1 East", level: "primary", form_level: 1 };
const g5: ClassChoice = { id: "c-g5", name: "Grade 5", level: "primary", form_level: 5 };
const groups = yearGroupsOf([pp1, pp2, g1, g5]);
const forYear = (cls: ClassChoice, over: Partial<ApiFee> = {}) => fee({ applies_to: "form_level", form_level: cls.form_level, education_level: cls.level, ...over });
const money = (minor: number) => `KSh ${(minor / 100).toLocaleString("en-KE")}`;
const books = { category_id: "cat-books", category_name: "Books", category_order: 1 };

describe("which fees a class can be opted in to", () => {
  const bookPp1 = forYear(pp1, { name: "Book Fund", ...books });
  const bookPp2 = forYear(pp2, { name: "Book Fund", ...books });
  const bookG5 = forYear(g5, { name: "Book Fund", ...books });
  const swimming = fee({ name: "Swimming", applies_to: "boarders" });
  const trip = fee({ name: "Trip", applies_to: "all" });
  const yearOneAnyLevel = fee({ name: "Old year-1 fee", applies_to: "form_level", form_level: 1, education_level: null });

  it("keeps the fees invoices charge the class: every learner, boarders, day scholars, and the class's own year group", () => {
    const all = [bookPp1, bookPp2, bookG5, swimming, trip, yearOneAnyLevel];
    expect(feesForClass(all, pp1)).toEqual([bookPp1, swimming, trip, yearOneAnyLevel]);
    expect(feesForClass(all, pp2)).toEqual([bookPp2, swimming, trip]);
    // a fee made before it could name a level reaches every class at that year number, as invoices do
    expect(feesForClass(all, g1)).toEqual([swimming, trip, yearOneAnyLevel]);
    expect(feesForClass(all, null)).toEqual([]);
  });

  it("keeps the fee by name from class to class, so PP1's Book Fund becomes PP2's", () => {
    expect(pickFeeForClass([bookPp1, trip], { id: trip.id, name: "Trip" })).toEqual({ fee: trip, missing: null });
    expect(pickFeeForClass([bookPp2, trip], { id: bookPp1.id, name: "Book Fund" })).toEqual({ fee: bookPp2, missing: null });
    expect(pickFeeForClass([bookPp2], { id: "x", name: "  book   FUND " })).toEqual({ fee: bookPp2, missing: null });
    expect(feeNameKey(" Book\tFund ")).toBe("book fund");
  });

  it("falls back to the first fee and says which fee the class does not have", () => {
    expect(pickFeeForClass([trip, bookPp2], { id: "gone", name: "Karate" })).toEqual({ fee: trip, missing: "Karate" });
    expect(pickFeeForClass([trip], null)).toEqual({ fee: trip, missing: null });
    expect(pickFeeForClass([], { id: "gone", name: "Karate" })).toEqual({ fee: null, missing: null });
    expect(notForClassNote("Karate", "PP2", "Trip")).toBe("Karate is not an optional fee for PP2, so Trip is shown.");
    expect(noFeeForClassNote("PP2", "2027")).toBe(
      "No optional fee is charged to PP2 in 2027. Tick Optional on a fee for PP2, or for every learner, in Fee structure, and it will appear here.",
    );
  });

  it("says who a fee is for and what it costs", () => {
    expect([trip, swimming, fee({ applies_to: "day" }), bookPp1, bookG5].map((f) => feeFor(f, groups))).toEqual(["Every learner", "Boarders", "Day scholars", "PP1", "Grade 5"]);
    expect(feeAmountWords(fee({ items: [{ id: "a", term_id: "t1", amount_minor: 30_000 }, { id: "b", term_id: "t2", amount_minor: 30_000 }] }), money)).toBe("KSh 300 a term");
    expect(feeAmountWords(fee({ frequency: "year", items: [{ id: "a", term_id: "t1", amount_minor: 100_000 }] }), money)).toBe("KSh 1,000 once a year");
    expect(feeAmountWords(fee({ frequency: "one_off", items: [{ id: "a", term_id: "t1", amount_minor: 100_000 }] }), money)).toBe("KSh 1,000 one-off");
    expect(feeFor(fee({ applies_to: "learner", learner_name: "Amina Otieno" }), groups)).toBe("Amina Otieno");
    expect(feeFor(fee({ applies_to: "learner", learner_name: null }), groups)).toBe("One learner");
    expect(feeAmountWords(fee({ items: [{ id: "a", term_id: "t1", amount_minor: 50_000 }, { id: "b", term_id: "t2", amount_minor: 30_000 }] }), money)).toBe("KSh 300 to KSh 500 a term");
    expect(feeAmountWords(fee({ items: [] }), money)).toBeNull();
    expect(feeLimits(swimming)).toEqual(["boarders only"]);
    expect(feeLimits(fee({ applies_to: "day", new_learners_only: true }))).toEqual(["day scholars only", "new comers only"]);
    expect(feeLimits(trip)).toEqual([]);
  });

  it("lists each fee once under its heading, with its amount and who pays it, Other last", () => {
    const covered = forYear(pp1, { name: "Covered exercise books", ...books, items: [{ id: "i", term_id: "t1", amount_minor: 7_000 }] });
    const list = optionalFeesOf([bookPp1, bookPp2, bookG5, covered, swimming, fee({ name: "Uniform", applies_to: "all", items: [] }),
      fee({ name: "Karate", category_id: "cat-clubs", category_name: "Clubs", category_order: 2 })]);
    expect(feeOptionGroups(feesForClass(list, pp1), money, groups)).toEqual([
      { key: "cat-books", title: "Books", options: [
        { id: bookPp1.id, label: "Book Fund · KSh 1,500 a term" },
        { id: covered.id, label: "Covered exercise books · KSh 70 a term" },
      ] },
      { key: "cat-clubs", title: "Clubs", options: [{ id: expect.any(String), label: "Karate · KSh 1,500 a term" }] },
      { key: "other", title: "Other", options: [
        { id: swimming.id, label: "Swimming · KSh 1,500 a term · boarders only" },
        { id: expect.any(String), label: "Uniform · no amount yet" },
      ] },
    ]);
  });

  it("tells apart two fees with one name that both reach the class", () => {
    const everyone = fee({ name: "Book Fund", applies_to: "all", ...books });
    expect(feeOptionGroups([bookPp1, everyone], money, groups)[0]!.options.map((o) => o.label)).toEqual([
      "Book Fund · KSh 1,500 a term · PP1 only", "Book Fund · KSh 1,500 a term · every learner",
    ]);
  });

  it("finds the same fee in every year group, every-learner fees first, then youngest first", () => {
    const other = fee({ name: "Book fund extra" });
    const everyone = fee({ name: "book fund", applies_to: "all" });
    expect(sameFeeEveryYearGroup([bookG5, other, bookPp2, everyone, bookPp1], bookPp2)).toEqual([everyone, bookPp1, bookPp2, bookG5]);
  });
});

describe("ticks saved under another year group", () => {
  const bookPp1 = forYear(pp1, { name: "Book Fund" });
  const bookG5 = forYear(g5, { name: "Book Fund" });
  const bookPp2 = forYear(pp2, { name: "Book Fund" });
  const everyone = fee({ name: "Book Fund", applies_to: "all" });
  const siblings = sameFeeEveryYearGroup([bookPp1, bookG5, bookPp2, everyone], bookPp1);

  it("points out a learner of the class opted in under another year group's fee, which invoices do not charge them", () => {
    const choices = new Map([
      [bookG5.id, [choice("l1", "Amina Ochieng"), choice("far", "Not in class")]],
      [bookPp2.id, [choice("l1", "Amina Ochieng")]],
      [bookPp1.id, [choice("l2", "Brian Otieno")]],
      [everyone.id, [choice("l3", "Wanjiru Kamau")]],
    ]);
    const elsewhere = tickedElsewhere(roster, pp1, siblings, choices, groups);
    expect([...elsewhere.entries()]).toEqual([["l1", ["PP2", "Grade 5"]]]);
    expect(classRows(roster, new Set(["l2"]), new Map(), elsewhere).map((r) => [r.name, r.ticked, r.elsewhere])).toEqual([
      ["Amina Ochieng", false, ["PP2", "Grade 5"]], ["Brian Otieno", true, []], ["Wanjiru Kamau", false, []],
    ]);
    expect(elsewhereTag(["PP2", "Grade 5"])).toBe("under PP2 and Grade 5, not charged");
    expect(tickedElsewhereNote(elsewhere, "Book Fund", "PP1")).toBe(
      "1 learner in PP1 is opted in to the PP2 and Grade 5 Book Fund, which is not charged to PP1. Tick them here and save, then remove them under PP2 and Grade 5 on the right.",
    );
  });

  it("says nothing when nobody in the class is", () => {
    const none = tickedElsewhere(roster, pp1, siblings, new Map([[bookPp1.id, [choice("l1", "Amina Ochieng")]]]), groups);
    expect(none.size).toBe(0);
    expect(tickedElsewhereNote(none, "Book Fund", "PP1")).toBeNull();
    expect(tickedElsewhereNote(new Map([["a", ["Grade 5"]], ["b", ["Grade 5"]]]), "Book Fund", "PP1")).toMatch(/^2 learners in PP1 are opted in to the Grade 5 Book Fund,/);
  });

  it("lists everyone opted in, a section per year group with anyone in it, and counts a learner once", () => {
    const choices = new Map([
      [bookG5.id, [choice("l9", "Zawadi Mumbi"), choice("l1", "Amina Ochieng")]],
      [bookPp1.id, [choice("l1", "Amina Ochieng")]],
      [bookPp2.id, []],
    ]);
    const { sections, count } = optedInSections(siblings, choices, groups);
    expect(sections.map((s) => [s.title, s.learners.map((l) => l.name)])).toEqual([
      ["PP1", ["Amina Ochieng"]], ["Grade 5", ["Amina Ochieng", "Zawadi Mumbi"]],
    ]);
    expect(sections[1]!.feeId).toBe(bookG5.id);
    expect(count).toBe(2);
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
