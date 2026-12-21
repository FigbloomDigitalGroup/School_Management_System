import { describe, expect, it } from "vitest";

import { currentWeekDates } from "./coverage";

describe("currentWeekDates", () => {
  it("is Monday to Friday of the week that today is in", () => {
    expect(currentWeekDates(new Date("2026-11-04T09:00:00Z"))).toEqual({
      Mon: "2026-11-02", Tue: "2026-11-03", Wed: "2026-11-04", Thu: "2026-11-05", Fri: "2026-11-06",
    });
  });
  it("counts a weekend as the end of the week that has just finished", () => {
    expect(currentWeekDates(new Date("2026-11-08T09:00:00Z")).Mon).toBe("2026-11-02");
    expect(currentWeekDates(new Date("2026-11-07T09:00:00Z")).Fri).toBe("2026-11-06");
  });
  it("goes by the school's day, not the clock's: 01:00 on Monday 9 Nov in Nairobi is still Sunday 8 Nov in UTC", () => {
    const justAfterMidnight = new Date("2026-11-08T22:00:00Z");
    expect(currentWeekDates(justAfterMidnight).Mon).toBe("2026-11-09");
    expect(currentWeekDates(justAfterMidnight, "UTC").Mon).toBe("2026-11-02");
  });
});
