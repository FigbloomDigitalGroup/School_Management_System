import { describe, expect, it } from "vitest";
import { Recorder, arrivalOffsets, errorRate, groupBy, parseRange, percentile, splitByWeight, summarise, throughput } from "./stats";

describe("percentile", () => {
  const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
  it("uses the nearest rank", () => {
    expect(percentile(hundred, 50)).toBe(50);
    expect(percentile(hundred, 95)).toBe(95);
    expect(percentile(hundred, 99)).toBe(99);
    expect(percentile(hundred, 100)).toBe(100);
  });
  it("handles one value and no values", () => {
    expect(percentile([7], 99)).toBe(7);
    expect(percentile([], 50)).toBeNaN();
  });
  it("rounds the rank up for small samples", () => {
    expect(percentile([10, 20, 30, 40], 50)).toBe(20);
    expect(percentile([10, 20, 30, 40], 75)).toBe(30);
    expect(percentile([10, 20, 30, 40], 76)).toBe(40);
  });
});

describe("summarise", () => {
  it("sorts a copy and summarises", () => {
    const input = [30, 10, 20];
    const s = summarise(input);
    expect(input).toEqual([30, 10, 20]);
    expect(s).toMatchObject({ count: 3, min: 10, max: 30, mean: 20, p50: 20 });
  });
  it("is NaN for no data", () => {
    expect(summarise([]).count).toBe(0);
    expect(summarise([]).p95).toBeNaN();
  });
});

describe("groupBy, errorRate, throughput", () => {
  const rec = new Recorder();
  rec.request({ route: "GET /a", status: 200, ms: 10, at: 0 });
  rec.request({ route: "GET /a", status: 200, ms: 30, at: 100 });
  rec.request({ route: "GET /a", status: 429, ms: 5, at: 200 });
  rec.request({ route: "GET /b", status: 0, ms: 1000, at: 0 });
  it("groups by route with status counts, most requests first", () => {
    const g = groupBy(rec.requests, (s) => s.route);
    expect(g.map((x) => x.key)).toEqual(["GET /a", "GET /b"]);
    expect(g[0]!.statuses).toEqual({ "200": 2, "429": 1 });
    expect(g[0]!.errors).toBe(1);
    expect(g[1]!.errors).toBe(1); // status 0 (no answer) is an error
  });
  it("counts status 0 and >= 400 as errors", () => {
    expect(errorRate(rec.requests)).toBe(0.5);
    expect(errorRate([])).toBe(0);
  });
  it("measures requests per second over the span of the samples", () => {
    expect(throughput(rec.requests)).toBeCloseTo(4 / 1.0, 5); // first start 0, last end max(205, 1000) = 1000 ms
    expect(throughput([])).toBe(0);
  });
});

describe("arrivalOffsets", () => {
  it("spreads n arrivals over the window, one per slot", () => {
    const offsets = arrivalOffsets(10, 1000, () => 0.5);
    expect(offsets).toHaveLength(10);
    expect(offsets[0]).toBe(50);
    expect(offsets[9]).toBe(950);
    expect([...offsets].sort((a, b) => a - b)).toEqual(offsets);
  });
  it("stays inside the window with extreme randomness", () => {
    for (const r of [0, 0.999999]) {
      const o = arrivalOffsets(7, 700, () => r);
      expect(Math.min(...o)).toBeGreaterThanOrEqual(0);
      expect(Math.max(...o)).toBeLessThanOrEqual(700);
    }
  });
  it("returns nothing for no sessions", () => {
    expect(arrivalOffsets(0, 1000)).toEqual([]);
  });
});

describe("splitByWeight (the scenario mix)", () => {
  it("always adds up to the total", () => {
    for (const total of [0, 1, 7, 100, 548]) {
      expect(splitByWeight(total, [8, 1, 3]).reduce((a, b) => a + b, 0)).toBe(total);
    }
  });
  it("follows the weights", () => {
    expect(splitByWeight(100, [8, 1, 1])).toEqual([80, 10, 10]);
    expect(splitByWeight(10, [1, 1, 1])).toEqual([4, 3, 3]);
  });
  it("gives zeros when every weight is zero", () => {
    expect(splitByWeight(5, [0, 0])).toEqual([0, 0]);
  });
});

describe("parseRange", () => {
  it("reads a single number and a range", () => {
    expect(parseRange("3")).toEqual([3, 3]);
    expect(parseRange("2-6")).toEqual([2, 6]);
    expect(parseRange(" 0.5 - 1.5 ")).toEqual([0.5, 1.5]);
  });
  it("refuses nonsense and backwards ranges", () => {
    expect(() => parseRange("a-b")).toThrow();
    expect(() => parseRange("6-2")).toThrow();
  });
});
