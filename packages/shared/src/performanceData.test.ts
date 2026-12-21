import { describe, expect, it } from "vitest";
import { CBE_BANDS } from "./performanceData";

describe("CBE_BANDS", () => {
  it("exports the four bands in order", () => {
    expect([...CBE_BANDS]).toEqual(["EE", "ME", "AE", "BE"]);
  });
});
