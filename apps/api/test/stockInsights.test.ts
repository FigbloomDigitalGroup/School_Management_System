import { describe, expect, it } from "vitest";
import { loadConfig } from "../src/config.js";
import {
  STOCK_INSIGHTS_MAX_DAYS,
  STOCK_INSIGHTS_MAX_FLAGS,
  stockFlagsForAi,
  stockInsightsPrompt,
  stockInsightsRange,
  stockLevelsForAi,
} from "../src/modules/ai/stockInsights.js";
import type { StockLevel } from "../src/modules/inventory/stock.js";
import type { ConsumptionFlag } from "../src/modules/inventory/stockReports.js";

describe("stock_insights port", () => {
  it("defaults BLOOM_STOCK_INSIGHTS_ENABLED to false in API config", () => {
    const cfg = loadConfig({ DATABASE_URL: "postgresql://figbloom_app:pw@127.0.0.1:5432/figbloom_test" });
    expect(cfg.bloomStockInsightsEnabled).toBe(false);
  });

  it("validates date ranges up to 120 days", () => {
    expect(stockInsightsRange("2027-01-01", "2027-04-30")).toEqual({ from: "2027-01-01", to: "2027-04-30" });
    expect(() => stockInsightsRange("2027-05-01", "2027-04-30")).toThrow(/on or before/);
    expect(() => stockInsightsRange("2027-01-01", "2027-06-01")).toThrow(new RegExp(`${STOCK_INSIGHTS_MAX_DAYS} days`));
  });

  it("orders unexplained high-severity flags first, caps at 60, and includes no PII", () => {
    const flags: ConsumptionFlag[] = [
      {
        kind: "spike",
        item_id: "i1",
        item_name: "Maize",
        category: "kitchen",
        unit: "kg",
        purpose: "Lunch",
        occurred_on: "2027-02-10",
        period_from: null,
        expected: 20,
        actual: 30,
        headcount: 450,
        baseline_headcount: 300,
        visitors: 20,
        severity: "high",
        explained: true,
        reason: "Sports day visitors",
      },
      ...Array.from({ length: 65 }, (_, idx) => ({
        kind: "spike",
        item_id: `u${idx}`,
        item_name: `Rice ${idx}`,
        category: "kitchen",
        unit: "kg",
        purpose: "Lunch",
        occurred_on: "2027-02-11",
        period_from: null,
        expected: 10,
        actual: 25,
        headcount: 300,
        baseline_headcount: 300,
        visitors: 0,
        severity: idx === 0 ? ("high" as const) : ("low" as const),
        explained: false,
        reason: "Unexplained rise",
      })),
    ];

    const out = stockFlagsForAi(flags);
    expect(out).toHaveLength(STOCK_INSIGHTS_MAX_FLAGS);
    expect(out[0]?.item).toBe("Rice 0");
    expect(out[0]?.explained).toBe(false);
    expect(out[0]?.store).toBe("Kitchen");
    expect(out.some((f) => f.item === "Maize")).toBe(false); // explained pushed past 60 cap

    const levels: StockLevel[] = [
      {
        item_id: "l1",
        name: "Sugar",
        category: "kitchen",
        unit: "kg",
        consumable: true,
        quantity: 40,
        reorder_level: 20,
        unit_cost_cents: 15000,
        value_cents: 600000,
        used_28d: 140,
        wasted_28d: 0,
        avg_daily_use: 5,
        days_of_cover: 8,
        low: false,
        last_received_on: "2027-02-01",
        next_delivery_on: "2027-02-15",
      },
      {
        item_id: "l2",
        name: "Desk",
        category: "furniture",
        unit: null,
        consumable: false,
        quantity: 100,
        reorder_level: null,
        unit_cost_cents: null,
        value_cents: 0,
        used_28d: 0,
        wasted_28d: 0,
        avg_daily_use: 0,
        days_of_cover: null,
        low: false,
        last_received_on: null,
        next_delivery_on: null,
      },
    ];
    const aiLevels = stockLevelsForAi(levels);
    expect(aiLevels).toHaveLength(1);
    expect(aiLevels[0]?.item).toBe("Sugar");
    const prompt = stockInsightsPrompt({
      schoolName: "Kijani High",
      today: "2027-02-12",
      range: { from: "2027-01-01", to: "2027-02-12" },
      flags: out,
      levels: aiLevels,
    });
    expect(prompt).toContain("Kijani High");
    expect(prompt).toContain("Never name or guess any person");
  });
});
