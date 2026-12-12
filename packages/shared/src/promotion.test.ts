import { describe, expect, it } from "vitest";
import { ApiError } from "./api/errors";
import {
  PROMOTION_GRADUATE, PROMOTION_NOBODY_REACHED, PROMOTION_NOTICES_NOT_TOLD, PROMOTION_NOTICES_TOLD, PROMOTION_REPEAT_UNAVAILABLE, PROMOTION_WITHDRAWN,
  defaultPromotionTarget, describePromotionConfirm, describePromotionDone,
  describePromotionError, describePromotionSummary, planPromotion, promotionCallInput, promotionMayApply, promotionOutcomeUnknown, promotionSignature, promotionWindowFromRoster,
  repeatTargetFor,
  type PromotionRosterClassInput, type PromotionRosterInput, type PromotionTargetYear,
} from "./promotion";
import type { ClassGroup, ClassLevel } from "./types";

const cls = (id: string, level: ClassLevel, form_level: number, stream: string | null, name = `${id} ${stream ?? ""}`.trim()): ClassGroup => ({
  id, tenant_id: "t", name, level, form_level, pathway: null, stream, class_teacher_id: null, room: null,
});
const year = (id: string, starts_on: string, classes: ClassGroup[]): PromotionTargetYear => ({ id, label: starts_on.slice(0, 4), starts_on, classes });

describe("defaultPromotionTarget", () => {
  const source = cls("src", "secondary", 2, "East");

  it("picks the next year-group's class with the same stream", () => {
    const years = [year("y27", "2027-01-01", [cls("f3w", "secondary", 3, "West"), cls("f3e", "secondary", 3, "East"), cls("f2e", "secondary", 2, "East")])];
    expect(defaultPromotionTarget(source, years)).toBe("f3e");
  });

  it("takes the first class of the next year-group when no stream matches", () => {
    const years = [year("y27", "2027-01-01", [cls("f3n", "secondary", 3, "North"), cls("f3w", "secondary", 3, "West")])];
    expect(defaultPromotionTarget(source, years)).toBe("f3n");
  });

  it("treats no stream as a stream of its own: a class with no stream goes to the next class with none", () => {
    const years = [year("y27", "2027-01-01", [cls("f3e", "secondary", 3, "East"), cls("f3", "secondary", 3, null)])];
    expect(defaultPromotionTarget(cls("src", "secondary", 2, null), years)).toBe("f3");
  });

  it("looks in the earliest later year that has a class for it, however the years are given", () => {
    const later = year("y28", "2028-01-01", [cls("f3e-28", "secondary", 3, "East")]);
    const sooner = year("y27", "2027-01-01", [cls("f3w-27", "secondary", 3, "West")]);
    expect(defaultPromotionTarget(source, [later, sooner])).toBe("f3w-27");
    // A year with nothing for it is passed over.
    expect(defaultPromotionTarget(source, [year("y27", "2027-01-01", [cls("f2e-27", "secondary", 2, "East")]), later])).toBe("f3e-28");
  });

  it("crosses levels where the curriculum does (PP2 to Grade 1, Grade 6 to Grade 7, Grade 9 to Grade 10)", () => {
    expect(defaultPromotionTarget(cls("s", "pre_primary", 2, null), [year("y", "2027-01-01", [cls("g1", "primary", 1, null)])])).toBe("g1");
    expect(defaultPromotionTarget(cls("s", "primary", 6, "A"), [year("y", "2027-01-01", [cls("g7", "junior_secondary", 7, "A")])])).toBe("g7");
    expect(defaultPromotionTarget(cls("s", "junior_secondary", 9, "A"), [year("y", "2027-01-01", [cls("g10", "senior_school", 10, "A")])])).toBe("g10");
  });

  it("is Graduating at the top of the school, whatever classes exist", () => {
    expect(defaultPromotionTarget(cls("s", "secondary", 4, "East"), [])).toBe(PROMOTION_GRADUATE);
    expect(defaultPromotionTarget(cls("s", "secondary", 4, "East"), [year("y", "2027-01-01", [cls("f1", "secondary", 1, "East")])])).toBe(PROMOTION_GRADUATE);
    expect(defaultPromotionTarget(cls("s", "senior_school", 12, null), [])).toBe(PROMOTION_GRADUATE);
  });

  it("is Stay (the class's own id) when there is a next year-group but no class for it yet: never Graduating", () => {
    expect(defaultPromotionTarget(source, [])).toBe("src");
    expect(defaultPromotionTarget(source, [year("y27", "2027-01-01", [cls("f2e-27", "secondary", 2, "East")])])).toBe("src");
    // The last year of a primary school with no junior classes made yet stays, it does not leave the roll.
    expect(defaultPromotionTarget(cls("p6", "primary", 6, null), [year("y27", "2027-01-01", [cls("g6", "primary", 6, null)])])).toBe("p6");
  });
});

describe("planPromotion", () => {
  it("groups movers by target class, Graduating and Leaving apart, and counts who stays (not named)", () => {
    const plan = planPromotion("src", [
      { id: "a", target: "f3e" }, { id: "b", target: "src" }, { id: "c", target: "f3w" }, { id: "d", target: "f3e" },
      { id: "e", target: PROMOTION_GRADUATE }, { id: "f", target: PROMOTION_WITHDRAWN }, { id: "g", target: "src" },
    ]);
    expect(plan.moves).toEqual([{ to_class_id: "f3e", learner_ids: ["a", "d"] }, { to_class_id: "f3w", learner_ids: ["c"] }]);
    // Graduating rows are the API's `graduates` (stored as graduated), Leaving rows its `leavers` (stored as left): never mixed.
    expect(plan.graduates).toEqual(["e"]);
    expect(plan.leavers).toEqual(["f"]);
    expect(plan.moved).toBe(3);
    expect(plan.offRoll).toBe(2);
    expect(plan.staying).toBe(2);
  });

  it("keeps two Graduating rows and two Leaving rows each in its own list, in the order of the rows", () => {
    const plan = planPromotion("src", [
      { id: "a", target: PROMOTION_WITHDRAWN }, { id: "b", target: PROMOTION_GRADUATE }, { id: "c", target: PROMOTION_GRADUATE }, { id: "d", target: PROMOTION_WITHDRAWN },
    ]);
    expect(plan.graduates).toEqual(["b", "c"]);
    expect(plan.leavers).toEqual(["a", "d"]);
    expect(plan.offRoll).toBe(4);
  });

  it("never names the source class as a target, and gives the same plan for the same rows", () => {
    const rows = [{ id: "a", target: "f3e" }, { id: "b", target: "src" }];
    expect(planPromotion("src", rows).moves.some((m) => m.to_class_id === "src")).toBe(false);
    expect(JSON.stringify(planPromotion("src", rows))).toBe(JSON.stringify(planPromotion("src", rows)));
  });

  it("is empty when everyone stays, and when there are no rows", () => {
    expect(planPromotion("src", [{ id: "a", target: "src" }])).toEqual({ moves: [], leavers: [], graduates: [], moved: 0, offRoll: 0, staying: 1 });
    expect(planPromotion("src", [])).toEqual({ moves: [], leavers: [], graduates: [], moved: 0, offRoll: 0, staying: 0 });
  });
});

describe("repeatTargetFor", () => {
  const source = cls("src", "secondary", 2, "East", "Form 2 East");

  it("is next year's class of the SAME year-group and stream, never the next year-group", () => {
    const years = [year("y27", "2027-01-01", [
      cls("f3e", "secondary", 3, "East", "Form 3 East"), cls("f2w", "secondary", 2, "West", "Form 2 West"), cls("f2e", "secondary", 2, "East", "Form 2 East"),
    ])];
    expect(repeatTargetFor(source, years)).toEqual({ class_id: "f2e", class_name: "Form 2 East", year_label: "2027" });
    // It is a different class from the default (the next year-group's), and it is never the class being promoted.
    expect(repeatTargetFor(source, years)!.class_id).not.toBe(defaultPromotionTarget(source, years));
  });

  it("falls back to another stream of the same year-group when the stream has no class, still never another year-group", () => {
    const years = [year("y27", "2027-01-01", [cls("f3e", "secondary", 3, "East"), cls("f2n", "secondary", 2, "North"), cls("f2w", "secondary", 2, "West")])];
    expect(repeatTargetFor(source, years)?.class_id).toBe("f2n");
    // A class with no stream is a stream of its own, as for the default target.
    expect(repeatTargetFor(cls("s", "secondary", 2, null), [year("y27", "2027-01-01", [cls("f2e", "secondary", 2, "East"), cls("f2", "secondary", 2, null)])])?.class_id).toBe("f2");
  });

  it("is null when no later year has a class of this year-group (other year-groups and other levels do not count)", () => {
    expect(repeatTargetFor(source, [])).toBeNull();
    expect(repeatTargetFor(source, [year("y27", "2027-01-01", [])])).toBeNull();
    expect(repeatTargetFor(source, [year("y27", "2027-01-01", [cls("f3e", "secondary", 3, "East"), cls("f1e", "secondary", 1, "East")])])).toBeNull();
    // Grade 2 of the primary track is not Form 2 of the 8-4-4 track.
    expect(repeatTargetFor(source, [year("y27", "2027-01-01", [cls("g2", "primary", 2, "East")])])).toBeNull();
    // The class's own id is never its own target, even if it is listed in a later year.
    expect(repeatTargetFor(source, [year("y27", "2027-01-01", [cls("src", "secondary", 2, "East")])])).toBeNull();
  });

  it("takes the earliest later year that has one, however the years are given, and passes over a year with none", () => {
    const later = year("y28", "2028-01-01", [cls("f2e-28", "secondary", 2, "East", "Form 2 East")]);
    const sooner = year("y27", "2027-01-01", [cls("f2w-27", "secondary", 2, "West", "Form 2 West")]);
    // The earlier year wins even with the other stream: the year is chosen first, the stream second.
    expect(repeatTargetFor(source, [later, sooner])).toEqual({ class_id: "f2w-27", class_name: "Form 2 West", year_label: "2027" });
    expect(repeatTargetFor(source, [year("y27", "2027-01-01", [cls("f3e", "secondary", 3, "East")]), later])).toEqual({ class_id: "f2e-28", class_name: "Form 2 East", year_label: "2028" });
  });

  it("works at the top of the school, where the default is Graduating (Form 4 repeats Form 4, Grade 12 repeats Grade 12)", () => {
    const top = cls("f4", "secondary", 4, "East");
    expect(defaultPromotionTarget(top, [year("y27", "2027-01-01", [cls("f4-27", "secondary", 4, "East")])])).toBe(PROMOTION_GRADUATE);
    expect(repeatTargetFor(top, [year("y27", "2027-01-01", [cls("f4-27", "secondary", 4, "East")])])?.class_id).toBe("f4-27");
    expect(repeatTargetFor(cls("g12", "senior_school", 12, null), [year("y27", "2027-01-01", [cls("g12-27", "senior_school", 12, null)])])?.class_id).toBe("g12-27");
    expect(repeatTargetFor(top, [year("y27", "2027-01-01", [cls("f3e", "secondary", 3, "East")])])).toBeNull();
  });

  it("keeps a senior-school class's pathway when the stream does not decide it", () => {
    const stem = { ...cls("g10", "senior_school", 10, null), pathway: "stem" as const };
    const arts = { ...cls("g10-arts", "senior_school", 10, null), pathway: "arts_sports" as const };
    const stem27 = { ...cls("g10-stem-27", "senior_school", 10, null), pathway: "stem" as const };
    expect(repeatTargetFor(stem, [year("y27", "2027-01-01", [arts, stem27])])?.class_id).toBe("g10-stem-27");
    // No class with the pathway: the stream (or the first class of the year-group) decides, as it does for the default.
    expect(repeatTargetFor(stem, [year("y27", "2027-01-01", [arts])])?.class_id).toBe("g10-arts");
  });

  it("puts the stream before the pathway when no class has both: the same stream with another pathway beats another stream with the same pathway", () => {
    const eastStem = { ...cls("g10e", "senior_school", 10, "East"), pathway: "stem" as const };
    const westStem = { ...cls("g10w-27", "senior_school", 10, "West"), pathway: "stem" as const };
    const eastArts = { ...cls("g10e-arts-27", "senior_school", 10, "East"), pathway: "arts_sports" as const };
    expect(repeatTargetFor(eastStem, [year("y27", "2027-01-01", [westStem, eastArts])])?.class_id).toBe("g10e-arts-27");
  });

  it("says why it is unavailable in one line that points at the Classes page's job", () => {
    expect(PROMOTION_REPEAT_UNAVAILABLE).toBe("Next year has no class for this year-group yet. Set up next year first.");
  });

  it("sends exactly what picking that class by hand sends: the same row value gives the same plan", () => {
    const years = [year("y27", "2027-01-01", [cls("f3e", "secondary", 3, "East"), cls("f2e", "secondary", 2, "East")])];
    const repeat = repeatTargetFor(source, years)!;
    const byRepeat = planPromotion("src", [{ id: "a", target: repeat.class_id }, { id: "b", target: "f3e" }]);
    const byHand = planPromotion("src", [{ id: "a", target: "f2e" }, { id: "b", target: "f3e" }]);
    expect(byRepeat).toEqual(byHand);
    expect(byRepeat.moves).toEqual([{ to_class_id: "f2e", learner_ids: ["a"] }, { to_class_id: "f3e", learner_ids: ["b"] }]);
    expect(promotionSignature(byRepeat)).toBe(promotionSignature(byHand));
  });
});

describe("promotionSignature", () => {
  it("is the exact lists the call sends, so a retry with the same lists reuses the key", () => {
    const rows = [{ id: "a", target: "f3e" }, { id: "b", target: PROMOTION_GRADUATE }, { id: "c", target: PROMOTION_WITHDRAWN }];
    expect(promotionSignature(planPromotion("src", rows))).toBe(promotionSignature(planPromotion("src", rows)));
  });

  it("changes when a learner moves from Leaving to Graduating, because the API reads that as a different request", () => {
    const leaving = promotionSignature(planPromotion("src", [{ id: "a", target: PROMOTION_WITHDRAWN }]));
    const graduating = promotionSignature(planPromotion("src", [{ id: "a", target: PROMOTION_GRADUATE }]));
    expect(graduating).not.toBe(leaving);
  });

  it("changes when only a graduate is added or dropped, because the API reads a different list as a different request", () => {
    // The movers and leavers are the same in both; only `graduates` differs, so a signature without it would reuse the key for a different body.
    const withGraduate = promotionSignature(planPromotion("src", [{ id: "a", target: "f3e" }, { id: "b", target: PROMOTION_GRADUATE }]));
    const withStayer = promotionSignature(planPromotion("src", [{ id: "a", target: "f3e" }, { id: "b", target: "src" }]));
    expect(withGraduate).not.toBe(withStayer);
  });

  describe("and the family notices", () => {
    const rows = [{ id: "a", target: "f3e" }, { id: "b", target: PROMOTION_GRADUATE }, { id: "c", target: PROMOTION_WITHDRAWN }];
    const plan = planPromotion("src", rows);

    it("is not the signature of the same lists without them: the API reads the same key with and without `notify_families: true` as different requests (422)", () => {
      expect(promotionSignature(promotionCallInput(plan))).not.toBe(promotionSignature(plan));
      expect(promotionSignature({ ...plan, notifyFamilies: true })).not.toBe(promotionSignature({ ...plan, notifyFamilies: false }));
    });

    it("is the signature it always was for a plan alone, and for `notifyFamilies: false` (the API fingerprints the field only when true)", () => {
      const old = JSON.stringify({ moves: plan.moves, leavers: plan.leavers, graduates: plan.graduates });
      expect(promotionSignature(plan)).toBe(old);
      expect(promotionSignature({ ...plan, notifyFamilies: false })).toBe(old);
    });

    it("is the same for the same choices of a window call, so a retry keeps its Idempotency-Key, and new for any change", () => {
      expect(promotionSignature(promotionCallInput(planPromotion("src", rows)))).toBe(promotionSignature(promotionCallInput(planPromotion("src", [...rows]))));
      const changed = planPromotion("src", [{ id: "a", target: "f3e" }, { id: "b", target: PROMOTION_WITHDRAWN }, { id: "c", target: PROMOTION_WITHDRAWN }]);
      expect(promotionSignature(promotionCallInput(changed))).not.toBe(promotionSignature(promotionCallInput(plan)));
    });
  });
});

describe("promotionCallInput (what the Promote window on the API build sends)", () => {
  it("is the plan's lists with `notifyFamilies: true`: the window always asks for the notices, there is no opt-out", () => {
    const plan = planPromotion("src", [{ id: "a", target: "f3e" }, { id: "b", target: PROMOTION_GRADUATE }, { id: "c", target: PROMOTION_WITHDRAWN }, { id: "d", target: "src" }]);
    expect(promotionCallInput(plan)).toEqual({ moves: [{ to_class_id: "f3e", learner_ids: ["a"] }], leavers: ["c"], graduates: ["b"], notifyFamilies: true });
  });

  it("for a class teacher's window (mayTakeOffRoll false) carries the moves and the notices only: never a leaver or a graduate", () => {
    const rows = [{ id: "a", target: "f3e" }, { id: "b", target: PROMOTION_GRADUATE }, { id: "c", target: PROMOTION_WITHDRAWN }, { id: "d", target: "f3e" }];
    const input = promotionCallInput(planPromotion("src", rows, { mayTakeOffRoll: false }));
    expect(input).toEqual({ moves: [{ to_class_id: "f3e", learner_ids: ["a", "d"] }], leavers: [], graduates: [], notifyFamilies: true });
  });
});

describe("the family notices in the words of the window", () => {
  it("says before Apply that each guardian and the learner's own login is told, that a repeat is announced as repeating, and that a learner left at Stay is told nothing", () => {
    expect(PROMOTION_NOTICES_TOLD).toContain("Families are told in the app: each guardian and the learner's own login gets a notice.");
    expect(PROMOTION_NOTICES_TOLD).toMatch(/same year-group \(a repeat\) is announced as repeating/);
    expect(PROMOTION_NOTICES_NOT_TOLD).toBe("A learner left at Stay is not named, and is not told anything.");
  });

  it("ends the confirm sentence with who is told only when the notices are asked for, and keeps the old sentence otherwise", () => {
    const plan = planPromotion("src", [{ id: "a", target: "f3e" }, { id: "b", target: PROMOTION_WITHDRAWN }, { id: "c", target: "src" }]);
    expect(describePromotionConfirm(plan)).toBe("Move 1 up, take 1 off the roll. 1 stay.");
    expect(describePromotionConfirm(plan, { notifyFamilies: false })).toBe("Move 1 up, take 1 off the roll. 1 stay.");
    expect(describePromotionConfirm(plan, { notifyFamilies: true })).toBe("Move 1 up, take 1 off the roll. 1 stay. Each guardian and each learner's own login will get a notice in the app.");
    const grad = planPromotion("src", [{ id: "a", target: PROMOTION_GRADUATE }]);
    expect(describePromotionConfirm(grad, { notifyFamilies: true })).toBe("Move 0 up, graduate 1. 0 stay. Each guardian and each learner's own login will get a notice in the app.");
  });

  it("adds the count of notices to the toast when the API answers it: plural, singular and none", () => {
    const base = { moved: 2, left: 2, departures: { graduated: 1, left: 1 } };
    expect(describePromotionDone({ ...base, notices: { sent: 7 } })).toBe("2 moved up, 1 graduated, 1 left the school. 7 notices sent.");
    expect(describePromotionDone({ ...base, notices: { sent: 1 } })).toBe("2 moved up, 1 graduated, 1 left the school. 1 notice sent.");
    expect(describePromotionDone({ moved: 2, left: 1, departures: { graduated: 0, left: 1 }, notices: { sent: 4 } })).toBe("2 moved up, 1 taken off the roll. 4 notices sent.");
  });

  it("says 'No one could be reached' for 0 notices, in plain words, and never 'No notices sent' or an error", () => {
    const out = describePromotionDone({ moved: 3, left: 0, departures: { graduated: 0, left: 0 }, notices: { sent: 0 } });
    expect(out).toBe("3 moved up, 0 taken off the roll. No one could be reached with a notice (no guardian or learner login linked).");
    expect(PROMOTION_NOBODY_REACHED).toBe("No one could be reached with a notice (no guardian or learner login linked).");
    expect(out).not.toMatch(/No notices sent/i);
  });

  it("is the sentence it was, unchanged, when the answer has no `notices` (an API from before the notices)", () => {
    expect(describePromotionDone({ moved: 2, left: 2, departures: { graduated: 1, left: 1 } })).toBe("2 moved up, 1 graduated, 1 left the school.");
    expect(describePromotionDone({ moved: 2, left: 1, departures: { graduated: 0, left: 1 } })).toBe("2 moved up, 1 taken off the roll.");
    expect(describePromotionDone({ moved: 2, left: 1 })).toBe("2 moved up, 1 taken off the roll.");
  });
});

describe("what the window says about graduating and leaving", () => {
  const plan = (rows: [string, string][]) => planPromotion("src", rows.map(([id, target]) => ({ id, target })));

  it("keeps the old confirm sentence when nobody graduates, even with leavers", () => {
    expect(describePromotionConfirm(plan([["a", "f3e"], ["b", "f3e"], ["c", PROMOTION_WITHDRAWN], ["d", "src"]]))).toBe("Move 2 up, take 1 off the roll. 1 stay.");
    expect(describePromotionConfirm(plan([["a", "src"]]))).toBe("Move 0 up, take 0 off the roll. 1 stay.");
  });

  it("says graduating and leaving apart when someone graduates", () => {
    expect(describePromotionConfirm(plan([["a", "f3e"], ["b", "f3e"], ["c", PROMOTION_GRADUATE], ["d", PROMOTION_WITHDRAWN], ["e", "src"], ["f", "src"], ["g", "src"]])))
      .toBe("Move 2 up, graduate 1, take 1 off the roll as leaving the school. 3 stay.");
    expect(describePromotionConfirm(plan([["a", PROMOTION_GRADUATE], ["b", PROMOTION_GRADUATE]]))).toBe("Move 0 up, graduate 2. 0 stay.");
  });

  it("reads the API's counts in the toast: with graduates, graduated and left apart; otherwise the old sentence", () => {
    expect(describePromotionDone({ moved: 2, left: 2, departures: { graduated: 1, left: 1 } })).toBe("2 moved up, 1 graduated, 1 left the school.");
    expect(describePromotionDone({ moved: 0, left: 3, departures: { graduated: 3, left: 0 } })).toBe("0 moved up, 3 graduated.");
    expect(describePromotionDone({ moved: 2, left: 1, departures: { graduated: 0, left: 1 } })).toBe("2 moved up, 1 taken off the roll.");
    // An API from before the reason was stored answers without `departures`.
    expect(describePromotionDone({ moved: 2, left: 1 })).toBe("2 moved up, 1 taken off the roll.");
  });

  it("counts above the list: one roll count when nobody graduates, graduating and leaving apart when someone does", () => {
    const words = (p: ReturnType<typeof plan>) => describePromotionSummary(p).map((s) => `${s.count} ${s.label}`);
    expect(words(plan([["a", "f3e"], ["b", PROMOTION_WITHDRAWN], ["c", "src"]]))).toEqual(["1 moving up", "1 staying", "1 leaving the roll"]);
    expect(words(plan([["a", "f3e"], ["b", PROMOTION_WITHDRAWN], ["c", PROMOTION_GRADUATE], ["d", PROMOTION_GRADUATE]])))
      .toEqual(["1 moving up", "0 staying", "2 graduating", "1 leaving the school"]);
  });
});

describe("promotionOutcomeUnknown", () => {
  const err = (status: number, code: ConstructorParameters<typeof ApiError>[0]["code"]) => new ApiError({ status, code, message: "m" });
  it("is true only when no answer came back or the server failed, so only then is the key sent again", () => {
    expect(promotionOutcomeUnknown(err(0, "network_error"))).toBe(true);
    expect(promotionOutcomeUnknown(err(0, "timeout"))).toBe(true);
    expect(promotionOutcomeUnknown(err(500, "internal_error"))).toBe(true);
    expect(promotionOutcomeUnknown(err(503, "service_unavailable"))).toBe(true);
    for (const [status, code] of [[400, "validation_error"], [403, "forbidden"], [409, "conflict"], [422, "idempotency_key_reused"], [429, "rate_limited"]] as const) {
      expect(promotionOutcomeUnknown(err(status, code)), String(status)).toBe(false);
    }
    expect(promotionOutcomeUnknown(new Error("plain"))).toBe(false);
  });
});

describe("describePromotionError", () => {
  it("passes a plain error's words through", () => {
    expect(describePromotionError(new Error("At most 500 learners can be promoted at a time."), false)).toBe("At most 500 learners can be promoted at a time.");
    expect(describePromotionError("odd", false)).toBe("Could not promote this class.");
  });

  it("says the People right is needed on a 403 when learners were named to leave OR to graduate (offRoll counts both), and not otherwise", () => {
    const forbidden = new ApiError({ status: 403, code: "forbidden", message: "Missing permission: resource.learner.write" });
    const sentence = "Missing permission: resource.learner.write Taking learners off the roll needs the People right as well as the Academics right.";
    const graduatesOnly = planPromotion("src", [{ id: "a", target: PROMOTION_GRADUATE }]);
    const leaversOnly = planPromotion("src", [{ id: "a", target: PROMOTION_WITHDRAWN }]);
    const movesOnly = planPromotion("src", [{ id: "a", target: "f3e" }]);
    expect(describePromotionError(forbidden, graduatesOnly.offRoll > 0)).toBe(sentence);
    expect(describePromotionError(forbidden, leaversOnly.offRoll > 0)).toBe(sentence);
    expect(describePromotionError(forbidden, movesOnly.offRoll > 0)).toBe("Missing permission: resource.learner.write");
  });

  it("on a 500 (the families could not be told, so the API rolled the whole promotion back) or no answer at all: keeps the key, and says 'Press Apply again', never 'Nothing was changed' (a 5xx or a dropped answer is not proof either way)", () => {
    for (const status of [0, 500, 502, 503]) {
      const e = new ApiError({ status, code: status === 0 ? "network_error" : "internal_error", message: "Something went wrong" });
      expect(promotionOutcomeUnknown(e), String(status)).toBe(true);
      const words = describePromotionError(e, false);
      expect(words, String(status)).toContain("Press Apply again to try once more. Nothing is applied twice.");
      expect(words, String(status)).not.toMatch(/nothing was changed/i);
    }
  });

  it("keeps the API's words for 400, 409 and 422 whatever was sent", () => {
    const e = (status: number, code: ConstructorParameters<typeof ApiError>[0]["code"], message: string) => new ApiError({ status, code, message });
    expect(describePromotionError(e(400, "validation_error", "A learner can be named only once"), true)).toBe("A learner can be named only once");
    expect(describePromotionError(e(409, "conflict", "Some of these learners are not active members of this class."), true))
      .toBe("Some of these learners are not active members of this class. Close this window and open the class again, then check who is still in it.");
    expect(describePromotionError(e(422, "idempotency_key_reused", "Idempotency-Key was used with a different request"), true)).toMatch(/already used for different choices/);
  });
});

describe("defaultPromotionTarget for someone who may not take learners off the roll", () => {
  it("is Stay, not Graduating, at the top of the school (Form 4, Grade 12)", () => {
    const form4 = cls("f4", "secondary", 4, "East");
    expect(defaultPromotionTarget(form4, [])).toBe(PROMOTION_GRADUATE);
    expect(defaultPromotionTarget(form4, [], true)).toBe(PROMOTION_GRADUATE);
    expect(defaultPromotionTarget(form4, [], false)).toBe("f4");
    expect(defaultPromotionTarget(cls("g12", "senior_school", 12, null), [], false)).toBe("g12");
  });

  it("is the same class as before below the top (a move up, or Stay when next year has no class yet)", () => {
    const years = [year("y27", "2027-01-01", [cls("f3e", "secondary", 3, "East")])];
    expect(defaultPromotionTarget(cls("src", "secondary", 2, "East"), years, false)).toBe("f3e");
    expect(defaultPromotionTarget(cls("src", "secondary", 2, "East"), [], false)).toBe("src");
  });
});

describe("planPromotion for someone who may not take learners off the roll", () => {
  const rows = [
    { id: "a", target: "f3e" }, { id: "b", target: PROMOTION_GRADUATE }, { id: "c", target: PROMOTION_WITHDRAWN }, { id: "d", target: "src" }, { id: "e", target: "f3e" },
  ];

  it("never names leavers or graduates: such a row stays, and the rest of the plan is the same", () => {
    const plan = planPromotion("src", rows, { mayTakeOffRoll: false });
    expect(plan.leavers).toEqual([]);
    expect(plan.graduates).toEqual([]);
    expect(plan.offRoll).toBe(0);
    expect(plan.moves).toEqual([{ to_class_id: "f3e", learner_ids: ["a", "e"] }]);
    expect(plan.moved).toBe(2);
    expect(plan.staying).toBe(3);
  });

  it("is unchanged for everyone else, with the option or without it", () => {
    const plain = planPromotion("src", rows);
    expect(planPromotion("src", rows, { mayTakeOffRoll: true })).toEqual(plain);
    expect(plain.graduates).toEqual(["b"]);
    expect(plain.leavers).toEqual(["c"]);
    expect(plain.offRoll).toBe(2);
  });

  it("gives a signature with neither list for such a row, so the Idempotency-Key does not depend on a hidden choice", () => {
    expect(promotionSignature(planPromotion("src", rows, { mayTakeOffRoll: false }))).toBe(
      JSON.stringify({ moves: [{ to_class_id: "f3e", learner_ids: ["a", "e"] }], leavers: [], graduates: [] }),
    );
  });
});

describe("the roster read, as the window uses it", () => {
  const rc = (id: string, name: string, academic_year_id: string, form_level: number | null, stream: string | null, o: Partial<PromotionRosterClassInput> = {}): PromotionRosterClassInput => ({
    id, name, academic_year_id, education_level: "secondary", form_level, pathway: null, stream, room: null, ...o,
  });
  const ry = (id: string, label: string, starts_on: string, is_current = false) => ({ id, label, starts_on, ends_on: `${starts_on.slice(0, 4)}-12-31`, is_current });
  const roster = (o: Partial<PromotionRosterInput> = {}): PromotionRosterInput => ({
    class: rc("src", "Form 2 East", "y26", 2, "East", { room: "B2" }),
    current_academic_year_id: "y26",
    years: [ry("y27", "2027", "2027-01-01"), ry("y28", "2028", "2028-01-01")],
    targets: [rc("f3e", "Form 3 East", "y27", 3, "East"), rc("f3w", "Form 3 West", "y27", 3, "West"), rc("f4e", "Form 4 East", "y28", 4, "East")],
    learners: [{ id: "l1", full_name: "Amina Otieno", admission_no: "1001" }, { id: "l2", full_name: "Brian Kamau", admission_no: "1002" }],
    truncated: false,
    ...o,
  });

  it("builds the class, the years with their classes grouped under each, the learners and the current year from the one answer", () => {
    const w = promotionWindowFromRoster(roster(), "t1");
    expect(w.sourceClass).toEqual({ id: "src", tenant_id: "t1", name: "Form 2 East", level: "secondary", form_level: 2, pathway: null, stream: "East", class_teacher_id: null, room: "B2" });
    expect(w.currentAcademicYearId).toBe("y26");
    expect(w.years.map((y) => [y.id, y.label, y.starts_on, y.classes.map((c) => c.id)])).toEqual([
      ["y27", "2027", "2027-01-01", ["f3e", "f3w"]],
      ["y28", "2028", "2028-01-01", ["f4e"]],
    ]);
    expect(w.years[0]!.classes[0]).toMatchObject({ tenant_id: "t1", level: "secondary", form_level: 3, stream: "East", name: "Form 3 East" });
    expect(w.learners).toEqual([{ id: "l1", full_name: "Amina Otieno", admission_no: "1001" }, { id: "l2", full_name: "Brian Kamau", admission_no: "1002" }]);
    expect(w.truncated).toBe(false);
  });

  it("sorts the years earliest first whatever order they arrive in, and keeps the API's order of classes inside a year", () => {
    const w = promotionWindowFromRoster(roster({ years: [ry("y28", "2028", "2028-01-01"), ry("y27", "2027", "2027-01-01")] }), "t1");
    expect(w.years.map((y) => y.id)).toEqual(["y27", "y28"]);
    expect(w.years[0]!.classes.map((c) => c.id)).toEqual(["f3e", "f3w"]);
  });

  it("never lists the class itself as a target, even if the read does", () => {
    const w = promotionWindowFromRoster(roster({ targets: [rc("src", "Form 2 East", "y27", 2, "East"), rc("f3e", "Form 3 East", "y27", 3, "East")] }), "t1");
    expect(w.years.flatMap((y) => y.classes.map((c) => c.id))).toEqual(["f3e"]);
  });

  it("leaves out a year with no active class, and a class whose year is not in the list", () => {
    const w = promotionWindowFromRoster(roster({ targets: [rc("f3e", "Form 3 East", "y27", 3, "East"), rc("lost", "Form 9", "y-unknown", 3, null)] }), "t1");
    expect(w.years.map((y) => y.id)).toEqual(["y27"]);
    expect(w.years[0]!.classes.map((c) => c.id)).toEqual(["f3e"]);
    expect(promotionWindowFromRoster(roster({ targets: [] }), "t1").years).toEqual([]);
    expect(promotionWindowFromRoster(roster({ years: [], targets: [] }), "t1").years).toEqual([]);
  });

  it("carries a missing current year as null, and reads a class with no level or year as the first of its level", () => {
    const w = promotionWindowFromRoster(roster({ current_academic_year_id: null, class: rc("src", "Class", "y26", null, null, { education_level: "junior_secondary" }) }), "t1");
    expect(w.currentAcademicYearId).toBeNull();
    expect(w.sourceClass).toMatchObject({ level: "junior_secondary", form_level: 7, stream: null, room: null });
    expect(promotionWindowFromRoster(roster({ class: rc("src", "Class", "y26", null, null, { education_level: null }) }), "t1").sourceClass).toMatchObject({ level: "secondary", form_level: 1 });
  });

  it("carries truncated through, so the window can refuse to apply", () => {
    expect(promotionWindowFromRoster(roster({ truncated: true }), "t1").truncated).toBe(true);
  });
});

describe("promotionMayApply", () => {
  it("is false for a read that was cut short, whatever is chosen", () => {
    expect(promotionMayApply({ truncated: true, named: 3 })).toBe(false);
    expect(promotionMayApply({ truncated: true, named: 500 })).toBe(false);
  });

  it("needs at least one learner named and no more than one call holds", () => {
    expect(promotionMayApply({ truncated: false, named: 0 })).toBe(false);
    expect(promotionMayApply({ truncated: false, named: 1 })).toBe(true);
    expect(promotionMayApply({ truncated: false, named: 500 })).toBe(true);
    expect(promotionMayApply({ truncated: false, named: 501 })).toBe(false);
  });
});
