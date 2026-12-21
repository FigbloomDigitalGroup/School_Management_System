import { apiClient } from "./api/client";
import { apiFetchInventoryIssues, apiFetchInventoryItem, inventoryIssueFromApi, listApiIssues } from "./api/inventoryApi";
import { apiFetchHeadcount, apiFetchItemIndex, apiFetchUniformIssues } from "./api/stockApi";
import { fetchInventory, fetchInventoryIssues, INVENTORY_CATEGORY_LABEL, isOverdue, issueMatches, sortIssues, summariseInventory, todayIso, type InventoryCategory, type InventoryIssueRow, type InventoryItem, type InventoryItemRow, type InventorySummary } from "./inventory";
import { storeOf, type ConsumptionFlag, type FlagSeverity, type StoreKey } from "./inventoryStock";

/**
 * Server-side paging for the inventory screens. The register and the issue
 * lists used to load every row (thousands of issues with four joins each,
 * a page of 1000 at a time) before showing anything; these read one page with
 * its total, and the summary cards read only the columns they add up.
 *
 * On the API build (`onApi()`) the same functions read the whole list through the API's own readers (inventory.ts) and page it here.
 * Open issues, and the whole history (`?status=all`, W1.7) for the History tab, an item's history and the Lost card.
 */

export interface Page<T> { rows: T[]; total: number }

/** The school an API read is for: the Supabase reads below name their own school in the row, the API's do not. */
function apiTenantId(): string {
  const id = apiClient().activeTenant();
  if (!id) throw new Error("No active school selected.");
  return id;
}

function slicePage<T>(all: T[], offset: number, limit: number): Page<T> {
  return { rows: all.slice(offset, offset + limit), total: all.length };
}

/** A search typed by a person, made safe for a PostgREST or=() filter: no commas, brackets, quotes or wildcards. */
export function searchTerm(query: string): string {
  return query.trim().replace(/[,()"*\\%:]/g, " ").replace(/\s+/g, " ").trim().slice(0, 60);
}

/** The categories whose label matches the search ("uni" finds Uniforms). */
export function categoriesMatching(term: string): InventoryCategory[] {
  const t = term.toLowerCase();
  if (!t) return [];
  return (Object.keys(INVENTORY_CATEGORY_LABEL) as InventoryCategory[]).filter((c) => INVENTORY_CATEGORY_LABEL[c].toLowerCase().includes(t));
}

/** The or=() filter for the register search: name, tag, location, or a category whose label matches. */
export function registerFilter(query: string): string | null {
  const t = searchTerm(query);
  if (!t) return null;
  const like = `"*${t}*"`;
  const cats = categoriesMatching(t);
  return [`name.ilike.${like}`, `asset_tag.ilike.${like}`, `location.ilike.${like}`, ...(cats.length ? [`category.in.(${cats.join(",")})`] : [])].join(",");
}

/** One page of the register (by name), with the total that matches, and each item's out / available counts. */
export async function fetchRegisterPage(tenantId: string, opts: { query?: string; offset: number; limit: number }): Promise<Page<InventoryItemRow>> {
  const t = (opts.query ?? "").trim().toLowerCase();
  const matches = (await fetchInventory(tenantId))
    .filter((i) => !t || [i.name, i.asset_tag, i.location, INVENTORY_CATEGORY_LABEL[i.category]].some((s) => s?.toLowerCase().includes(t)))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return slicePage(matches, opts.offset, opts.limit);
}

/**
 * One item with its counts (opening an item from the stock pages). On the API it is read by its id, so a written-off item can be
 * opened too (the register list leaves written-off items out); it answers "not on the register" for an id the school does not have.
 */
export async function fetchInventoryItem(itemId: string): Promise<InventoryItemRow> {
  return apiFetchInventoryItem(itemId);
}

/** Every item's name, store and unit: what the stock pages label their rows with. Light: no counts, no notes. */
export type ItemIndexRow = Pick<InventoryItem, "id" | "name" | "category" | "unit" | "consumable" | "tracking" | "retired_at">;
export async function fetchItemIndex(tenantId: string): Promise<ItemIndexRow[]> {
  return apiFetchItemIndex(tenantId);
}

/** The four cards on top of the register, from the columns they need and nothing else. */
export async function fetchInventorySummary(tenantId: string, now = new Date()): Promise<InventorySummary> {
  // only what the cards add up: the open issues and the lost ones, not the whole history, and no names
  const [items, out, lost] = await Promise.all([fetchInventory(tenantId), listApiIssues(tenantId, "out"), listApiIssues(tenantId, "lost")]);
  return summariseInventory(items, [...out, ...lost].map(inventoryIssueFromApi), now);
}

export type IssueFilter = "out" | "overdue" | "all";

/** One page of issues: what's out, what's overdue, or the whole history; optionally narrowed by a search. */
export async function fetchIssuesPage(tenantId: string, opts: { filter: IssueFilter; query?: string; offset: number; limit: number; now?: Date }): Promise<Page<InventoryIssueRow>> {
  const now = opts.now ?? new Date();
  // what is out and what is overdue need the open issues only; the history needs them all
  const issues = opts.filter === "all" ? await fetchInventoryIssues(tenantId) : await apiFetchInventoryIssues(tenantId, "out");
  const found = issues.filter((i) => (opts.filter === "overdue" ? isOverdue(i, now) : opts.filter === "out" ? i.status === "out" : true) && issueMatches(i, opts.query ?? ""));
  // the history is newest first, as Supabase's is; what is out comes with the overdue ones at the top
  const matches = opts.filter === "all"
    ? [...found].sort((a, b) => (a.issued_at < b.issued_at ? 1 : a.issued_at > b.issued_at ? -1 : a.id.localeCompare(b.id)))
    : sortIssues(found, now);
  return slicePage(matches, opts.offset, opts.limit);
}

/** Every issue of one item (its history), newest first. Loaded when the item is opened. */
export async function fetchItemIssues(itemId: string): Promise<InventoryIssueRow[]> {
  return sortIssues((await fetchInventoryIssues(apiTenantId())).filter((i) => i.item_id === itemId));
}

// ---------------------------------------------------------------- uniforms

export interface UniformIssueRow { id: string; item_id: string; quantity: number; issued_at: string; student_id: string | null; name: string }

/**
 * Uniforms handed out in the period (to learners and staff), for the Uniforms page. On the API, only the uniforms still out: it lists
 * open issues, not the ones that came back.
 */
export async function fetchUniformIssues(tenantId: string, from: string, to: string): Promise<UniformIssueRow[]> {
  return apiFetchUniformIssues(tenantId, from, to);
  type Row = { id: string; item_id: string; quantity: number; issued_at: string; student_id: string | null; inventory_items: { name: string } | null };
}

// ---------------------------------------------------------------- flags, made readable

/**
 * A sick-bay flag on tiny counts: 8 plasters against 4 expected is "double",
 * but not news. Both sides under `under` units on a clinic use flag. The
 * database still raises them (its severity is relative); the screen groups
 * them as small changes behind a toggle. A real fix (a minimum absolute
 * change before a weekly clinic rise counts) belongs in the SQL later.
 */
export function isSmallClinicChange(f: Pick<ConsumptionFlag, "category" | "kind" | "expected" | "actual">, under = 10): boolean {
  if (storeOf(f.category) !== "clinic") return false;
  if (f.kind !== "usage_up" && f.kind !== "usage_down" && f.kind !== "usage_trend") return false;
  return Math.abs(f.expected ?? 0) < under && Math.abs(f.actual ?? 0) < under;
}

const SEVERITY_RANK: Record<FlagSeverity, number> = { high: 0, medium: 1, low: 2 };

/** How big a flag is, for ordering within a severity: the absolute change, or the amount when there's nothing to compare. */
export function flagSize(f: Pick<ConsumptionFlag, "expected" | "actual">): number {
  if (f.expected != null && f.actual != null) return Math.abs(f.actual - f.expected);
  return Math.abs(f.actual ?? f.expected ?? 0);
}

/** Most severe first, then the biggest change, then newest. */
export function sortFlagsBySize<T extends Pick<ConsumptionFlag, "severity" | "expected" | "actual" | "occurred_on">>(flags: T[]): T[] {
  return [...flags].sort((a, b) =>
    SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]
    || flagSize(b) - flagSize(a)
    || (a.occurred_on < b.occurred_on ? 1 : a.occurred_on > b.occurred_on ? -1 : 0));
}

export interface FlagGroups<T> {
  /** Unexplained and not small: what the screen leads with. */
  alarms: T[];
  /** Low-volume clinic changes, hidden behind a toggle. */
  small: T[];
  /** Rises that more people eating explains. */
  explained: T[];
}

export function groupFlags<T extends ConsumptionFlag>(flags: T[], under = 10): FlagGroups<T> {
  const alarms: T[] = [];
  const small: T[] = [];
  const explained: T[] = [];
  for (const f of flags) {
    if (f.explained) explained.push(f);
    else if (isSmallClinicChange(f, under)) small.push(f);
    else alarms.push(f);
  }
  return { alarms: sortFlagsBySize(alarms), small: sortFlagsBySize(small), explained: sortFlagsBySize(explained) };
}

export type SeverityCounts = Record<FlagSeverity, number>;

/** Unexplained, not-small flags counted by store and severity, for the summary on top of the flags. */
export function flagCountsByStore(flags: ConsumptionFlag[], under = 10): { store: Exclude<StoreKey, "all">; counts: SeverityCounts; total: number }[] {
  const by = new Map<Exclude<StoreKey, "all">, SeverityCounts>();
  for (const f of flags) {
    if (f.explained || isSmallClinicChange(f, under)) continue;
    const s = storeOf(f.category);
    const c = by.get(s) ?? { high: 0, medium: 0, low: 0 };
    c[f.severity] += 1;
    by.set(s, c);
  }
  return [...by.entries()]
    .map(([store, counts]) => ({ store, counts, total: counts.high + counts.medium + counts.low }))
    .sort((a, b) => b.counts.high - a.counts.high || b.total - a.total);
}

export function severityCounts(flags: Pick<ConsumptionFlag, "severity">[]): SeverityCounts {
  const c: SeverityCounts = { high: 0, medium: 0, low: 0 };
  for (const f of flags) c[f.severity] += 1;
  return c;
}

/** The rows of one page (1-based) of a list already in memory. */
export function pageOf<T>(rows: T[], page: number, size: number): T[] {
  return rows.slice((page - 1) * size, page * size);
}

// ---------------------------------------------------------------- trends

export interface HeadcountDay { day: string; learners: number; staff: number; visitors: number; total: number }

/** Who was in school each day (learners present, staff, visitors): what kitchen use is measured per head against. */
export async function fetchHeadcount(tenantId: string, from: string, to: string): Promise<HeadcountDay[]> {
  return apiFetchHeadcount(tenantId, from, to);
}

/** Monday of the ISO week a day falls in, as YYYY-MM-DD. */
export function isoWeekStart(day: string): string {
  const d = new Date(`${day}T00:00:00`);
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7));
  return todayIso(d);
}

export interface PerHeadPoint { period: string; used: number; heads: number; perHead: number | null }

/**
 * An item's use next to how many people were in: per day (kitchen, against
 * that day's headcount) or per week (against the week's average daily
 * headcount). Days nobody was in have no per-head figure.
 */
export function perHeadSeries(use: { period_start: string; used: number }[], heads: HeadcountDay[], bucket: "day" | "week"): PerHeadPoint[] {
  const usedBy = new Map<string, number>();
  for (const u of use) {
    const k = bucket === "day" ? u.period_start.slice(0, 10) : isoWeekStart(u.period_start.slice(0, 10));
    usedBy.set(k, (usedBy.get(k) ?? 0) + u.used);
  }
  const headsBy = new Map<string, { sum: number; days: number }>();
  for (const h of heads) {
    if (h.total <= 0) continue;
    const k = bucket === "day" ? h.day : isoWeekStart(h.day);
    const a = headsBy.get(k) ?? { sum: 0, days: 0 };
    a.sum += h.total; a.days += 1;
    headsBy.set(k, a);
  }
  const keys = [...new Set([...usedBy.keys(), ...headsBy.keys()])].sort();
  return keys.map((k) => {
    const h = headsBy.get(k);
    const heads = h ? Math.round(h.sum / h.days) : 0;
    const used = usedBy.get(k) ?? 0;
    return { period: k, used, heads, perHead: heads > 0 ? used / heads : null };
  });
}

/** Per item, this month's delivery spend against last month's, biggest rise first (only rises). */
export function spendIncreases(rows: { item_id: string; period_start: string; spend_cents: number }[], thisMonth: string, lastMonth: string): { item_id: string; now: number; before: number; rise: number }[] {
  const by = new Map<string, { now: number; before: number }>();
  for (const r of rows) {
    const m = r.period_start.slice(0, 7);
    const a = by.get(r.item_id) ?? { now: 0, before: 0 };
    if (m === thisMonth.slice(0, 7)) a.now += r.spend_cents;
    else if (m === lastMonth.slice(0, 7)) a.before += r.spend_cents;
    by.set(r.item_id, a);
  }
  return [...by.entries()].map(([item_id, a]) => ({ item_id, ...a, rise: a.now - a.before }))
    .filter((x) => x.rise > 0).sort((a, b) => b.rise - a.rise);
}
