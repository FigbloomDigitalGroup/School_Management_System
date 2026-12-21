import { describe, expect, it } from "vitest";
import { formatShortDate } from "./parentData";

describe("formatShortDate (signup-web-1)", () => {
  it("formats YYYY-MM-DD date-only strings", () => {
    expect(formatShortDate("2026-12-11")).toBe("11 Dec");
  });

  it("formats full ISO timestamps without returning Invalid Date", () => {
    const out = formatShortDate("2026-12-11T09:00:00.000Z");
    expect(out).not.toBe("Invalid Date");
    expect(out).toMatch(/^\d{1,2} [A-Za-z]{3}$/);
  });

  it("returns empty string for empty or invalid date values", () => {
    expect(formatShortDate("")).toBe("");
    expect(formatShortDate("   ")).toBe("");
    expect(formatShortDate("not-a-date")).toBe("");
  });
});
