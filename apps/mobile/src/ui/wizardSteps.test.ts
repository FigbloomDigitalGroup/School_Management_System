import { describe, expect, it } from "vitest";
import { clampStep, primaryAction, stepAfter, stepBefore, wizardPosition } from "./wizardSteps";

describe("clampStep", () => {
  it("keeps a step number on a real step", () => {
    expect(clampStep(0, 4)).toBe(0);
    expect(clampStep(3, 4)).toBe(3);
    expect(clampStep(9, 4)).toBe(3);
    expect(clampStep(-2, 4)).toBe(0);
  });

  it("copes with no steps and with a number that is not one", () => {
    expect(clampStep(5, 0)).toBe(0);
    expect(clampStep(Number.NaN, 4)).toBe(0);
  });
});

describe("wizardPosition", () => {
  it("labels the step from one, and knows the first and the last", () => {
    expect(wizardPosition(0, 4)).toEqual({ index: 0, total: 4, first: true, last: false, label: "Step 1 of 4" });
    expect(wizardPosition(1, 4)).toMatchObject({ first: false, last: false, label: "Step 2 of 4" });
    expect(wizardPosition(3, 4)).toMatchObject({ first: false, last: true, label: "Step 4 of 4" });
  });

  it("a single step is both first and last", () => {
    expect(wizardPosition(0, 1)).toMatchObject({ first: true, last: true, label: "Step 1 of 1" });
  });

  it("pulls an out-of-range step back to the last one", () => {
    expect(wizardPosition(7, 3)).toMatchObject({ index: 2, label: "Step 3 of 3" });
  });
});

describe("stepAfter and stepBefore", () => {
  it("move one step and stop at the ends", () => {
    expect(stepAfter(0, 3)).toBe(1);
    expect(stepAfter(2, 3)).toBe(2);
    expect(stepBefore(2, 3)).toBe(1);
    expect(stepBefore(0, 3)).toBe(0);
  });
});

describe("primaryAction", () => {
  it("is next before the last step and finish on it", () => {
    expect(primaryAction(wizardPosition(0, 3), true)).toBe("next");
    expect(primaryAction(wizardPosition(2, 3), true)).toBe("finish");
  });

  it("is blocked, on any step, until the step can continue", () => {
    expect(primaryAction(wizardPosition(0, 3), false)).toBe("blocked");
    expect(primaryAction(wizardPosition(2, 3), false)).toBe("blocked");
  });
});
