import {
  apiFetchConsumptionFlags, apiFetchCostPerMeal, apiFetchCurrentTermDates, apiFetchMovements, apiFetchSpendByMonth, apiFetchStockLevels,
  apiFetchUsage, apiRecordStockMovement,
} from "./api/stockApi";
import { NotOnApiError } from "./capabilities";
import { todayIso } from "./inventory";

/**
 * Stock in and stock out for consumables (20261124200000_inventory_movements):
 * deliveries, a day's use, waste and stock-take corrections, and the reports
 * and anomaly flags worked out from them in the database. A movement is never
 * changed or deleted; the database keeps inventory_items.quantity in step and
 * refuses to take stock below zero.
 *
 * On the API build (`onApi()`) every read and write below goes to apps/api (api/stockApi.ts), which keeps Supabase's field names, so
 * the screens do not change. The AI briefing is the one thing that is not on the API.
 */

export type MovementKind = "received" | "used" | "wasted" | "adjusted";

export const MOVEMENT_KIND_LABEL: Record<MovementKind, string> = {
  received: "Received", used: "Used", wasted: "Wasted", adjusted: "Stock-take",
};

/** Offered in the item form; anything up to 20 characters is accepted. */
export const UNIT_SUGGESTIONS = ["kg", "litres", "pieces", "bags", "crates", "packets", "trays", "bundles", "reams", "boxes"];
/** Offered when recording use; free text is accepted. */
export const PURPOSE_SUGGESTIONS = ["Breakfast", "Lunch", "Supper", "Staff tea", "Science practical", "Classroom"];

export interface InventoryMovement {
  id: string;
  tenant_id: string;
  item_id: string;
  kind: MovementKind;
  /** received/used/wasted: positive; adjusted: signed. */
  quantity: number;
  unit_cost_cents: number | null;
  supplier: string | null;
  reference: string | null;
  occurred_on: string;
  purpose: string | null;
  meals_served: number | null;
  note: string | null;
  recorded_by: string | null;
  created_at: string;
}

export interface MovementRow extends InventoryMovement {
  recordedByName: string | null;
}

/** What a movement does to the count: deliveries add, use and waste take away, a stock-take is signed. */
export function movementDelta(m: Pick<InventoryMovement, "kind" | "quantity">): number {
  return m.kind === "received" || m.kind === "adjusted" ? m.quantity : -m.quantity;
}

/** "25 kg", "1 bag", "3 bags"; a bare number when there is no unit. */
export function formatQty(n: number, unit: string | null | undefined): string {
  const num = Number.isInteger(n) ? n.toLocaleString("en-GB") : n.toLocaleString("en-GB", { maximumFractionDigits: 1 });
  if (!unit) return num;
  // one of a plural unit: "1 bag", "1 litre", "1 box"; "1 kg" stays as it is
  const u = Math.abs(n) !== 1 ? unit : /xes$/.test(unit) ? unit.slice(0, -2) : /[^s]s$/.test(unit) ? unit.slice(0, -1) : unit;
  return `${num} ${u}`;
}

export type StockStatus = "out" | "low" | "ok";

export function stockStatus(item: { quantity: number; reorder_level: number | null }): StockStatus {
  if (item.quantity <= 0) return "out";
  if (item.reorder_level != null && item.quantity <= item.reorder_level) return "low";
  return "ok";
}

export interface MovementInput {
  tenantId: string;
  itemId: string;
  kind: MovementKind;
  quantity: number;
  occurredOn: string;
  unitCostCents?: number | null;
  supplier?: string;
  reference?: string;
  purpose?: string;
  mealsServed?: number | null;
  note?: string;
}

/**
 * Why a movement can't be recorded, before it goes to the database (which
 * checks the same things and the stock under a lock), or null when it can.
 */
export function movementProblem(input: Pick<MovementInput, "kind" | "quantity" | "occurredOn" | "unitCostCents" | "mealsServed">, onHand: number, now = new Date()): string | null {
  const { kind, quantity } = input;
  if (!Number.isInteger(quantity) || quantity === 0) return "Enter a whole number.";
  if (kind !== "adjusted" && quantity < 0) return "Enter how much, as a positive number.";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(input.occurredOn)) return "Choose the date.";
  if (input.occurredOn > todayIso(now)) return "The date can't be in the future.";
  if (input.unitCostCents != null && (!Number.isInteger(input.unitCostCents) || input.unitCostCents < 0)) return "Enter the price, or leave it blank.";
  if (input.mealsServed != null && (!Number.isInteger(input.mealsServed) || input.mealsServed < 0)) return "Meals served is a whole number.";
  const after = onHand + movementDelta({ kind, quantity });
  if (after < 0) return `Only ${onHand} in stock.`;
  return null;
}

/** For a stock-take: the signed correction from what the register says to what was counted. */
export function stockTakeDelta(onHand: number, counted: number): number {
  return counted - onHand;
}

export type ReportPeriod = "week" | "month" | "term" | "year";

/** The dates a report covers: this ISO week (from Monday), this month, the current term, or this calendar year; to today. */
export function periodRange(period: ReportPeriod, now = new Date(), term?: { starts_on: string; ends_on: string } | null): { from: string; to: string } {
  const today = todayIso(now);
  const local = (d: Date) => todayIso(d);
  if (period === "week") {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const back = (d.getDay() + 6) % 7; // Monday = 0
    d.setDate(d.getDate() - back);
    return { from: local(d), to: today };
  }
  if (period === "month") return { from: `${today.slice(0, 7)}-01`, to: today };
  if (period === "term" && term) return { from: term.starts_on, to: term.ends_on < today ? term.ends_on : today };
  return { from: `${today.slice(0, 4)}-01-01`, to: today };
}

/**
 * A range cut to its last `maxDays` days (to minus from), for an API that answers a report for a limited period. A term whose
 * dates were never moved on, or a year-long term, would otherwise be refused. Not cut when it already fits.
 */
export function capRange(range: { from: string; to: string }, maxDays: number): { from: string; to: string } {
  const day = (iso: string) => Date.UTC(Number(iso.slice(0, 4)), Number(iso.slice(5, 7)) - 1, Number(iso.slice(8, 10))) / 86_400_000;
  if (day(range.to) - day(range.from) <= maxDays) return range;
  const d = new Date((day(range.to) - maxDays) * 86_400_000);
  return { from: d.toISOString().slice(0, 10), to: range.to };
}

/** How far back the flags look, whatever period the rest of the page shows. */
export const FLAG_WINDOW_WEEKS = 8;

/**
 * The dates the flags are worked out over: the last eight weeks up to the
 * period's end (today, or the end of a term that has finished). Flags are
 * about recent use, and the database's flags read slow over a whole year
 * (it timed out), so the window never grows with the period. Also inside
 * ai-assist's 120-day limit for the insights.
 */
export function flagWindow(to: string, weeks = FLAG_WINDOW_WEEKS): { from: string; to: string } {
  const [y, m, d] = to.split("-").map(Number) as [number, number, number];
  const from = new Date(y, m - 1, d - (weeks * 7 - 1));
  return { from: todayIso(from), to };
}

/** 1 Jan of the month n months before this one. */
export function monthsBack(n: number, now = new Date()): string {
  const d = new Date(now.getFullYear(), now.getMonth() - n, 1);
  return todayIso(d);
}

// ---------------------------------------------------------------- report rows

export interface StockLevel {
  item_id: string;
  name: string;
  category: string;
  unit: string | null;
  consumable: boolean;
  quantity: number;
  reorder_level: number | null;
  unit_cost_cents: number | null;
  value_cents: number;
  used_28d: number;
  wasted_28d: number;
  avg_daily_use: number | null;
  days_of_cover: number | null;
  low: boolean;
  last_received_on: string | null;
  next_delivery_on: string | null;
}

export interface UsageRow {
  item_id: string;
  period_start: string;
  used: number;
  wasted: number;
  received: number;
  shrinkage: number;
  spend_cents: number;
  used_cost_cents: number;
}

/** What one store's deliveries cost in one month. */
export interface SpendRow { month: string; category: string; spend_cents: number; deliveries: number }

export interface CostPerMealRow { period_start: string; purpose: string; used_cost_cents: number; meals_served: number; cost_per_meal_cents: number | null }

// ---------------------------------------------------------------- stores

/**
 * The stores the stock screens filter by: the register's categories grouped the way a school runs them.
 * Sick-bay medicine (category medical) is the Clinic; anything not named here is Other.
 */
export type StoreKey = "all" | "kitchen" | "stationery" | "lab" | "clinic" | "uniforms" | "other";

export const STORES: { key: StoreKey; label: string }[] = [
  { key: "all", label: "All" },
  { key: "kitchen", label: "Kitchen" },
  { key: "stationery", label: "Stationery & art" },
  { key: "lab", label: "Lab" },
  { key: "clinic", label: "Clinic" },
  { key: "uniforms", label: "Uniforms" },
  { key: "other", label: "Other" },
];

const STORE_OF: Record<string, Exclude<StoreKey, "all" | "other">> = {
  kitchen: "kitchen", stationery: "stationery", lab_equipment: "lab", medical: "clinic", uniforms: "uniforms",
};

/** Which store an item's category belongs to. */
export function storeOf(category: string | null | undefined): Exclude<StoreKey, "all"> {
  return (category && STORE_OF[category]) || "other";
}

/** Whether an item's category is in the chosen store ("all" takes everything). */
export function inStore(category: string | null | undefined, store: StoreKey): boolean {
  return store === "all" || storeOf(category) === store;
}

/** Spend per month for one store (or all), oldest first. */
export function spendByMonthFor(rows: SpendRow[], store: StoreKey): { month: string; spend_cents: number; deliveries: number }[] {
  const by = new Map<string, { month: string; spend_cents: number; deliveries: number }>();
  for (const r of rows) {
    if (!inStore(r.category, store)) continue;
    const m = r.month.slice(0, 10);
    const a = by.get(m) ?? { month: m, spend_cents: 0, deliveries: 0 };
    a.spend_cents += r.spend_cents;
    a.deliveries += r.deliveries;
    by.set(m, a);
  }
  return [...by.values()].sort((a, b) => (a.month < b.month ? -1 : 1));
}

export interface StoreSummary { store: Exclude<StoreKey, "all">; label: string; items: number; valueCents: number; usedCostCents: number; low: number }

/** One line per store that has stock lines: how many, what they're worth, what was used in the period, how many are low. */
export function summariseStores(levels: StockLevel[], usage: UsageByItem[], categoryOf: (itemId: string) => string | undefined): StoreSummary[] {
  const out = new Map<Exclude<StoreKey, "all">, StoreSummary>();
  const get = (store: Exclude<StoreKey, "all">) => {
    let s = out.get(store);
    if (!s) {
      s = { store, label: STORES.find((x) => x.key === store)!.label, items: 0, valueCents: 0, usedCostCents: 0, low: 0 };
      out.set(store, s);
    }
    return s;
  };
  for (const l of levels) {
    const s = get(storeOf(l.category));
    s.items += 1;
    s.valueCents += l.value_cents;
    if (l.low || l.quantity <= 0) s.low += 1;
  }
  for (const u of usage) get(storeOf(categoryOf(u.item_id))).usedCostCents += u.used_cost_cents;
  const order = STORES.map((s) => s.key);
  return [...out.values()].sort((a, b) => order.indexOf(a.store) - order.indexOf(b.store));
}

export type FlagKind = "usage_up" | "usage_down" | "usage_trend" | "non_school_day" | "shrinkage" | "price_jump" | "run_out";
export type FlagSeverity = "high" | "medium" | "low";

export interface ConsumptionFlag {
  kind: FlagKind;
  item_id: string;
  item_name: string;
  category: string;
  unit: string | null;
  purpose: string | null;
  occurred_on: string;
  period_from: string | null;
  expected: number | null;
  actual: number | null;
  headcount: number | null;
  baseline_headcount: number | null;
  visitors: number | null;
  severity: FlagSeverity;
  explained: boolean;
  reason: string;
}

export const FLAG_KIND_LABEL: Record<FlagKind, string> = {
  usage_up: "Use up", usage_down: "Use down", usage_trend: "Creeping up", non_school_day: "Non-school day",
  shrinkage: "Stock missing", price_jump: "Price jump", run_out: "Running out",
};

const SEVERITY_RANK: Record<FlagSeverity, number> = { high: 0, medium: 1, low: 2 };

/** Alarms first (most severe, newest), explained rises last. */
export function sortFlags<T extends Pick<ConsumptionFlag, "severity" | "explained" | "occurred_on">>(flags: T[]): T[] {
  return [...flags].sort((a, b) =>
    Number(a.explained) - Number(b.explained)
    || SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]
    || (a.occurred_on < b.occurred_on ? 1 : a.occurred_on > b.occurred_on ? -1 : 0));
}

export interface UsageByItem {
  item_id: string;
  used: number;
  wasted: number;
  received: number;
  shrinkage: number;
  spend_cents: number;
  used_cost_cents: number;
}

/** Usage rows (one per item per period) added up per item, most used (by value, then quantity) first. */
export function usageByItem(rows: UsageRow[]): UsageByItem[] {
  const by = new Map<string, UsageByItem>();
  for (const r of rows) {
    const a = by.get(r.item_id) ?? { item_id: r.item_id, used: 0, wasted: 0, received: 0, shrinkage: 0, spend_cents: 0, used_cost_cents: 0 };
    a.used += r.used; a.wasted += r.wasted; a.received += r.received; a.shrinkage += r.shrinkage;
    a.spend_cents += r.spend_cents; a.used_cost_cents += r.used_cost_cents;
    by.set(r.item_id, a);
  }
  return [...by.values()].sort((a, b) => b.used_cost_cents - a.used_cost_cents || b.used - a.used);
}

export interface StockOverview {
  valueCents: number;
  spendThisMonthCents: number;
  spendLastMonthCents: number;
  /** Rounded percentage change, null with nothing last month to compare with. */
  spendChangePct: number | null;
  lowCount: number;
  /** Consumables that run out within a week at their average use. */
  shortCoverCount: number;
}

export function stockOverview(levels: StockLevel[], spend: SpendRow[], now = new Date()): StockOverview {
  const thisMonth = monthsBack(0, now);
  const lastMonth = monthsBack(1, now);
  const spendIn = (m: string) => spend.filter((s) => s.month.slice(0, 10) === m).reduce((a, s) => a + s.spend_cents, 0);
  const t = spendIn(thisMonth);
  const l = spendIn(lastMonth);
  return {
    valueCents: levels.reduce((a, x) => a + x.value_cents, 0),
    spendThisMonthCents: t,
    spendLastMonthCents: l,
    spendChangePct: l > 0 ? Math.round(((t - l) / l) * 100) : null,
    lowCount: levels.filter((x) => x.low || x.quantity <= 0).length,
    shortCoverCount: levels.filter((x) => x.consumable && x.days_of_cover != null && x.days_of_cover < 7).length,
  };
}

/** An item's movements, newest first (at most the last 500). */
export async function fetchMovements(itemId: string): Promise<MovementRow[]> {
  return apiFetchMovements(itemId);
}

export async function recordStockMovement(input: MovementInput): Promise<void> {
  return apiRecordStockMovement(input);
}

export async function fetchStockLevels(tenantId: string, asOf?: string): Promise<StockLevel[]> {
  return apiFetchStockLevels(tenantId, asOf);
}

export async function fetchUsage(tenantId: string, from: string, to: string, bucket: "day" | "week" | "month" | "year" = "week"): Promise<UsageRow[]> {
  return apiFetchUsage(tenantId, from, to, bucket);
}

export async function fetchSpendByMonth(tenantId: string, from: string, to: string): Promise<SpendRow[]> {
  return apiFetchSpendByMonth(tenantId, from, to);
}

export async function fetchCostPerMeal(tenantId: string, from: string, to: string, bucket: "week" | "month" = "month"): Promise<CostPerMealRow[]> {
  return apiFetchCostPerMeal(tenantId, from, to, bucket);
}

export async function fetchConsumptionFlags(tenantId: string, from: string, to: string): Promise<ConsumptionFlag[]> {
  return sortFlags(await apiFetchConsumptionFlags(tenantId, from, to));
}

/**
 * The current term's dates, for the "This term" report period. On the API, reading terms needs the Academics area: a person who
 * has only Inventory gets null (the screens then leave "This term" out), not an error.
 */
export async function fetchCurrentTermDates(tenantId: string): Promise<{ starts_on: string; ends_on: string } | null> {
  return apiFetchCurrentTermDates(tenantId);
}

// ---------------------------------------------------------------- AI insights

export interface StockInsights {
  headline: string;
  standsOut: string[];
  questions: string[];
  looksFine: string[];
  suggestions: string[];
}

/**
 * A short briefing on the period's flags from the ai-assist "stock_insights"
 * task. The function works the flags out itself from the database, as the
 * caller; only the dates go from here, and no person's name is ever sent.
 * Not on the API (its Bloom contract has no structured briefing: apps/api/docs/INVENTORY-STOCK.md, "stock_insights"), so the
 * screen hides the panel (`inventoryCapabilities().stockInsights`) and this throws.
 */
export async function fetchStockInsights(from: string, to: string): Promise<StockInsights> {
  throw new NotOnApiError("The AI briefing on stock");
}
