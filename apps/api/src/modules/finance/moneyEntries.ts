import type { Tx } from "../../db/sql.js";
import { validationError } from "../../http/errors.js";
import type { SortSpec } from "../academics/pagination.js";
import { LIKE_ESCAPE_CLAUSE, likeContains } from "../directory/search.js";
import { schoolToday } from "../tenancy/schoolClock.js";
import { toMinor } from "./money.js";
import type { PaymentMethod } from "./payments.js";

/**
 * What an expense (expenses.ts) and an other-income entry (otherIncome.ts) have in common (docs/EXPENSES.md): how the money moved, which
 * days are accepted, the text rules, the list's filters with their total, its order, and how the people who recorded, corrected and
 * cancelled an entry are named. Both tables share one guard in the database too (migration 213, finance_money_entries_guard).
 */

/** The payment methods of a fee payment. */
export const ENTRY_METHODS = ["mpesa", "bank", "cash", "cheque"] as const satisfies readonly PaymentMethod[];

/** Nothing is dated before this day: a year typed wrong, never a real entry (the tables refuse it too). */
export const FIRST_ENTRY_DAY = "2000-01-01";

export const MAX_PARTY = 120;
export const MAX_REFERENCE = 60;
export const MAX_NOTE = 500;

/** The columns both tables have beside their own day, party and category. */
export type EntryRow = {
  id: string;
  amount_minor: string;
  method: PaymentMethod;
  reference: string | null;
  note: string | null;
  created_at: Date;
  recorded_by_name: string | null;
  updated_at: Date;
  updated_by: string | null;
  edited_by_name: string | null;
  voided_at: Date | null;
  voided_by_name: string | null;
  void_reason: string | null;
};

export interface PublicEntry {
  id: string;
  amount_minor: number;
  method: PaymentMethod;
  reference: string | null;
  note: string | null;
  created_at: string;
  recorded_by_name: string | null;
  /** The last correction, null when there was none. */
  edited_at: string | null;
  edited_by_name: string | null;
  voided_at: string | null;
  voided_by_name: string | null;
  void_reason: string | null;
}

export function mapEntry(r: EntryRow): PublicEntry {
  return {
    id: r.id,
    amount_minor: toMinor(r.amount_minor),
    method: r.method,
    reference: r.reference,
    note: r.note,
    created_at: r.created_at.toISOString(),
    recorded_by_name: r.recorded_by_name,
    edited_at: r.updated_by === null ? null : r.updated_at.toISOString(),
    edited_by_name: r.edited_by_name,
    voided_at: r.voided_at ? r.voided_at.toISOString() : null,
    voided_by_name: r.voided_by_name,
    void_reason: r.void_reason,
  };
}

/** Who did it, by their name on the staff list (a live record first), else on their account. `e` is the entry, or the budget's row. */
export const personName = (column: "created_by" | "updated_by" | "voided_by" | "uploaded_by") => `COALESCE(
           (SELECT NULLIF(btrim(sm.full_name), '') FROM staff_members sm
             WHERE sm.tenant_id = e.tenant_id AND sm.user_id = e.${column}
             ORDER BY (sm.archived_at IS NOT NULL), sm.created_at LIMIT 1),
           (SELECT NULLIF(btrim(u.full_name), '') FROM users u WHERE u.id = e.${column}))`;

/** The select list of the columns above. Schools cannot read the audit log (migration 196), so the entry itself says who did what. */
export const ENTRY_COLS = `e.amount_minor, e.method, e.reference, e.note,
         e.created_at, ${personName("created_by")} AS recorded_by_name,
         e.updated_at, e.updated_by, ${personName("updated_by")} AS edited_by_name,
         e.voided_at, ${personName("voided_by")} AS voided_by_name, e.void_reason`;

/** Newest day first, then the latest recorded: one text key (the day, then the time to the microsecond), then the id. */
export const entrySort = (name: string, dayColumn: "spent_on" | "received_on"): SortSpec => ({
  name,
  expr: `(q.${dayColumn} || to_char(q.created_at AT TIME ZONE 'UTC', 'YYYYMMDD"T"HH24MISSUS'))`,
  type: "text",
  dir: "desc",
});

export interface EntryFilters {
  /** Calendar days, inclusive. */
  from?: string;
  to?: string;
  method?: PaymentMethod;
  /** Matched against who was paid (or where the money came from), the reference and the note. */
  q?: string | null;
  /** true: only cancelled entries; false: only live ones; null or omitted: both. */
  voided?: boolean | null;
}

/** The conditions of a list, over the alias `e`. `$1` is the school. */
export function entryWhere(
  tenantId: string,
  columns: { day: "spent_on" | "received_on"; party: "payee" | "source" },
  filters: EntryFilters,
): { where: string[]; params: unknown[] } {
  if (filters.from && filters.to && filters.from > filters.to) throw validationError("from must be on or before to");
  const params: unknown[] = [tenantId];
  const where = ["e.tenant_id = $1"];
  const add = (value: unknown) => {
    params.push(value);
    return `$${params.length}`;
  };
  if (filters.from) where.push(`e.${columns.day} >= ${add(filters.from)}::date`);
  if (filters.to) where.push(`e.${columns.day} <= ${add(filters.to)}::date`);
  if (filters.method) where.push(`e.method = ${add(filters.method)}`);
  if (filters.q) {
    const term = add(likeContains(filters.q));
    where.push(`(${[columns.party, "reference", "note"].map((c) => `lower(e.${c}) LIKE ${term} ${LIKE_ESCAPE_CLAUSE}`).join(" OR ")})`);
  }
  if (filters.voided === true) where.push("e.voided_at IS NOT NULL");
  if (filters.voided === false) where.push("e.voided_at IS NULL");
  return { where, params };
}

/** What the whole filter comes to, not only the page: cancelled entries are counted apart and are never in the amount. */
export interface EntryTotals {
  count: number;
  amount_minor: number;
  voided_count: number;
}

export type TotalsRow = { live: number; amount: string; voided: number };
export const TOTALS_COLS = `(count(*) FILTER (WHERE e.voided_at IS NULL))::int AS live,
            COALESCE(sum(e.amount_minor) FILTER (WHERE e.voided_at IS NULL), 0)::text AS amount,
            (count(*) FILTER (WHERE e.voided_at IS NOT NULL))::int AS voided`;

export function mapTotals(r: TotalsRow): EntryTotals {
  return { count: r.live, amount_minor: toMinor(r.amount), voided_count: r.voided };
}

/** The day the money moved: a day the school has had already, by its own calendar (money is counted when it is paid). */
export async function assertEntryDay(tx: Tx, tenantId: string, day: string, field: "spent_on" | "received_on"): Promise<void> {
  if (day < FIRST_ENTRY_DAY) throw validationError(`The date must be on or after ${FIRST_ENTRY_DAY}`, [{ field, code: "too_small", message: "Value is too small" }]);
  if (day > (await schoolToday(tx, tenantId))) throw validationError("The date cannot be in the future", [{ field, code: "too_big", message: "Value is too large" }]);
}

/** Text the entry cannot go without, stored trimmed. */
export function requiredText(value: string, field: string, max: number, min = 1): string {
  const text = value.trim();
  if (text.length < min || text.length > max) throw validationError(`${field} must be ${min}-${max} characters`);
  return text;
}

/** Text that may be left out: an empty one is no text. */
export function optionalText(value: string | null | undefined, field: string, max: number): string | null {
  const text = value?.trim() ?? "";
  if (text.length > max) throw validationError(`${field} must be at most ${max} characters`);
  return text === "" ? null : text;
}

/** The names of the fields a correction really changes. */
export function changedFields<T extends object>(before: T, after: T): Array<keyof T & string> {
  return (Object.keys(after) as Array<keyof T & string>).filter((k) => after[k] !== before[k]);
}
