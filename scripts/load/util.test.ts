import { describe, expect, it } from "vitest";
import { assertLoopback, hash01, weekdays } from "./util";

describe("assertLoopback", () => {
  it("allows this machine", () => {
    expect(() => assertLoopback("http://127.0.0.1:4353")).not.toThrow();
    expect(() => assertLoopback("http://localhost:4353/")).not.toThrow();
    expect(() => assertLoopback("http://[::1]:4353")).not.toThrow();
  });
  it("refuses everything else, including look-alikes", () => {
    for (const url of ["https://sms-api.figbloom.org", "https://sms-api-staging.figbloom.org", "http://10.0.0.5:4353", "http://127.0.0.1.evil.example:4353", "http://localhost.evil.example", "http://0.0.0.0:4353"]) {
      expect(() => assertLoopback(url), url).toThrow(/Refusing/);
    }
  });
  it("refuses a value that is not a URL", () => {
    expect(() => assertLoopback("not a url")).toThrow(/Refusing/);
  });
});

describe("hash01", () => {
  it("is stable and in [0, 1)", () => {
    expect(hash01("abc")).toBe(hash01("abc"));
    for (const s of ["", "a", "learner|2026-03-02", "x".repeat(500)]) {
      const h = hash01(s);
      expect(h).toBeGreaterThanOrEqual(0);
      expect(h).toBeLessThan(1);
    }
    expect(hash01("a")).not.toBe(hash01("b"));
  });
});

describe("weekdays", () => {
  it("lists Monday to Friday only, both ends included", () => {
    expect(weekdays("2026-03-27", "2026-04-03")).toEqual(["2026-03-27", "2026-03-30", "2026-03-31", "2026-04-01", "2026-04-02", "2026-04-03"]);
  });
  it("is empty for a weekend", () => {
    expect(weekdays("2026-03-28", "2026-03-29")).toEqual([]);
  });
});
