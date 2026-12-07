import { z } from "zod";
import { validationError } from "../../http/errors.js";
import type { StockLevel } from "../inventory/stock.js";
import type { ConsumptionFlag } from "../inventory/stockReports.js";

/**
 * Port of `stock_insights` from `supabase/functions/ai-assist/tasks.ts`.
 * Kept OFF at launch (`BLOOM_STOCK_INSIGHTS_ENABLED=false`, `Inventory.stockInsights=false`) until Bloom AI
 * is contracted with children's-data terms. Sends aggregate stock flags and consumable levels only — never PII.
 */
export const STOCK_INSIGHTS_MAX_DAYS = 120;
export const STOCK_INSIGHTS_MAX_FLAGS = 60;
export const STOCK_INSIGHTS_MAX_LEVELS = 80;

const ISO_DATE = /^\d{4}-\d{2}-\d{2}$/;

const STORE_NAME: Record<string, string> = {
  kitchen: "Kitchen",
  stationery: "Stationery & art",
  lab_equipment: "Lab",
  medical: "Clinic",
  uniforms: "Uniforms",
};
const storeName = (category: string): string => STORE_NAME[category] ?? "Other";
const severityRank = (s: string): number => (s === "high" ? 0 : s === "medium" ? 1 : 2);

export interface StockFlagForAi {
  kind: string;
  item: string;
  store: string;
  unit: string | null;
  purpose: string | null;
  date: string;
  since: string | null;
  expected: number | null;
  actual: number | null;
  headcount: number | null;
  usualHeadcount: number | null;
  visitors: number | null;
  severity: string;
  explained: boolean;
  reason: string;
}

export interface StockLevelForAi {
  item: string;
  store: string;
  unit: string | null;
  onHand: number;
  reorderLevel: number | null;
  avgDailyUse: number | null;
  daysOfCover: number | null;
  nextDeliveryUsually: string | null;
}

export const StockInsightsResponseSchema = z.object({
  headline: z.string(),
  standsOut: z.array(z.string()),
  questions: z.array(z.string()),
  looksFine: z.array(z.string()),
  suggestions: z.array(z.string()),
});
export type StockInsightsResponse = z.infer<typeof StockInsightsResponseSchema>;

export function stockInsightsRange(from: string, to: string): { from: string; to: string } {
  if (!ISO_DATE.test(from) || !ISO_DATE.test(to)) {
    throw validationError("from and to must be dates (YYYY-MM-DD)");
  }
  const tFrom = Date.parse(`${from}T00:00:00.000Z`);
  const tTo = Date.parse(`${to}T00:00:00.000Z`);
  if (Number.isNaN(tFrom) || Number.isNaN(tTo)) {
    throw validationError("from and to must be valid dates (YYYY-MM-DD)");
  }
  if (new Date(tFrom).toISOString().slice(0, 10) !== from || new Date(tTo).toISOString().slice(0, 10) !== to) {
    throw validationError("from and to must be valid calendar dates (YYYY-MM-DD)");
  }
  const days = (tTo - tFrom) / 86_400_000;
  if (days < 0) throw validationError("from must be on or before to");
  if (days > STOCK_INSIGHTS_MAX_DAYS) throw validationError(`Ask about at most ${STOCK_INSIGHTS_MAX_DAYS} days at a time`);
  return { from, to };
}

export function stockFlagsForAi(rows: readonly ConsumptionFlag[]): StockFlagForAi[] {
  return [...rows]
    .sort((a, b) => Number(a.explained) - Number(b.explained) || severityRank(a.severity) - severityRank(b.severity))
    .slice(0, STOCK_INSIGHTS_MAX_FLAGS)
    .map((r) => ({
      kind: r.kind,
      item: r.item_name,
      store: storeName(r.category),
      unit: r.unit,
      purpose: r.purpose,
      date: r.occurred_on,
      since: r.period_from,
      expected: r.expected,
      actual: r.actual,
      headcount: r.headcount,
      usualHeadcount: r.baseline_headcount,
      visitors: r.visitors,
      severity: r.severity,
      explained: r.explained,
      reason: r.reason.slice(0, 400),
    }));
}

export function stockLevelsForAi(rows: readonly StockLevel[]): StockLevelForAi[] {
  return rows
    .filter((r) => r.consumable)
    .slice(0, STOCK_INSIGHTS_MAX_LEVELS)
    .map((r) => ({
      item: r.name,
      store: storeName(r.category),
      unit: r.unit,
      onHand: r.quantity,
      reorderLevel: r.reorder_level,
      avgDailyUse: r.avg_daily_use,
      daysOfCover: r.days_of_cover,
      nextDeliveryUsually: r.next_delivery_on,
    }));
}

export function stockInsightsPrompt(input: {
  schoolName: string;
  today: string;
  range: { from: string; to: string };
  flags: StockFlagForAi[];
  levels: StockLevelForAi[];
}): string {
  const who = input.schoolName.trim() ? ` of ${input.schoolName.trim()}` : "";
  return [
    `You brief the head teacher and the bursar${who}, a school in Kenya, on the school's consumable stores: the kitchen, stationery and art, the lab, the clinic (sick-bay medicine) and others. Today is ${input.today}.`,
    `Explain the precomputed flags and current stock levels; do not recalculate or invent flags. Return JSON with keys headline, standsOut (<=5), questions (<=5), looksFine (<=3), suggestions (<=4). Never name or guess any person.`,
    `Period: ${input.range.from} to ${input.range.to}.`,
    `Flags (JSON, most serious first; explained = true means headcount rose to match): ${JSON.stringify(input.flags)}`,
    `Consumable stock now (JSON): ${JSON.stringify(input.levels)}`,
  ].join("\n\n");
}
