import { describe, expect, it } from "vitest";
import { ApiError } from "./api/errors";
import {
  PROMOTION_GRADUATE, PROMOTION_WITHDRAWN, defaultPromotionTarget, describePromotionError, planPromotion, promotionOutcomeUnknown,
  type PromotionTargetYear,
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
  it("groups movers by target class, leavers apart, and counts who stays (not named)", () => {
    const plan = planPromotion("src", [
      { id: "a", target: "f3e" }, { id: "b", target: "src" }, { id: "c", target: "f3w" }, { id: "d", target: "f3e" },
      { id: "e", target: PROMOTION_GRADUATE }, { id: "f", target: PROMOTION_WITHDRAWN }, { id: "g", target: "src" },
    ]);
    expect(plan.moves).toEqual([{ to_class_id: "f3e", learner_ids: ["a", "d"] }, { to_class_id: "f3w", learner_ids: ["c"] }]);
    expect(plan.leavers).toEqual(["e", "f"]);
    expect(plan.moved).toBe(3);
    expect(plan.staying).toBe(2);
  });

  it("never names the source class as a target, and gives the same plan for the same rows", () => {
    const rows = [{ id: "a", target: "f3e" }, { id: "b", target: "src" }];
    expect(planPromotion("src", rows).moves.some((m) => m.to_class_id === "src")).toBe(false);
    expect(JSON.stringify(planPromotion("src", rows))).toBe(JSON.stringify(planPromotion("src", rows)));
  });

  it("is empty when everyone stays, and when there are no rows", () => {
    expect(planPromotion("src", [{ id: "a", target: "src" }])).toEqual({ moves: [], leavers: [], moved: 0, staying: 1 });
    expect(planPromotion("src", [])).toEqual({ moves: [], leavers: [], moved: 0, staying: 0 });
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
});
