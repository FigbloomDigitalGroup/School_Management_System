import type { Tx } from "../../db/sql.js";
import { conflict, notFound } from "../../http/errors.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { pageQuery, type Page, type PageInput } from "../academics/pagination.js";
import { assertMinorAmount } from "./money.js";
import {
  assertEntryDay,
  changedFields,
  ENTRY_COLS,
  entrySort,
  entryWhere,
  mapEntry,
  mapTotals,
  MAX_NOTE,
  MAX_PARTY,
  MAX_REFERENCE,
  optionalText,
  requiredText,
  TOTALS_COLS,
  type EntryFilters,
  type EntryRow,
  type EntryTotals,
  type PublicEntry,
  type TotalsRow,
} from "./moneyEntries.js";
import type { PaymentMethod } from "./payments.js";

/**
 * Other income (docs/EXPENSES.md, migration 213): money the school received that is not a fee payment, such as a grant, a donation or hall
 * hire. The rules of an expense (expenses.ts), with where the money came from instead of a category and who was paid. A fee payment is
 * recorded on the learner's invoice and never here: the income and expenditure report adds the two.
 */

export interface PublicOtherIncome extends PublicEntry {
  /** The day the money was received, YYYY-MM-DD. */
  received_on: string;
  source: string;
}

type OtherIncomeRow = EntryRow & { received_on: string; source: string };

const OTHER_INCOME_SELECT = `
  SELECT e.id, e.received_on::text AS received_on, e.source, ${ENTRY_COLS}
    FROM finance_other_income e`;

const OTHER_INCOME_SORT = entrySort("other_income_day_desc", "received_on");

function mapOtherIncome(r: OtherIncomeRow): PublicOtherIncome {
  return { ...mapEntry(r), received_on: r.received_on, source: r.source };
}

export async function getOtherIncome(tx: Tx, input: { tenantId: string; incomeId: string; lock?: boolean }): Promise<PublicOtherIncome> {
  const res = await tx.query<OtherIncomeRow>(`${OTHER_INCOME_SELECT} WHERE e.tenant_id = $1 AND e.id = $2${input.lock ? " FOR UPDATE OF e" : ""}`, [input.tenantId, input.incomeId]);
  if (!res.rows[0]) throw notFound("Other income entry not found");
  return mapOtherIncome(res.rows[0]);
}

/** The school's other income, newest day first, with the total of everything the filters match (not only this page). */
export async function listOtherIncome(tx: Tx, input: { tenantId: string; filters: EntryFilters; page: PageInput }): Promise<Page<PublicOtherIncome> & { totals: EntryTotals }> {
  const { where, params } = entryWhere(input.tenantId, { day: "received_on", party: "source" }, input.filters);
  const matching = `WHERE ${where.join(" AND ")}`;
  const out = await pageQuery<OtherIncomeRow>(tx, `${OTHER_INCOME_SELECT} ${matching}`, params, OTHER_INCOME_SORT, input.page);
  const totals = await tx.query<TotalsRow>(`SELECT ${TOTALS_COLS} FROM finance_other_income e ${matching}`, params);
  return { items: out.rows.map(mapOtherIncome), page: out.page, totals: mapTotals(totals.rows[0]!) };
}

interface OtherIncomeContent {
  received_on: string;
  source: string;
  amount_minor: number;
  method: PaymentMethod;
  reference: string | null;
  note: string | null;
}

/** What the entry says, checked and tidied. The day is checked apart, against the school's calendar. */
function cleanContent(input: Omit<OtherIncomeContent, "reference" | "note"> & { reference?: string | null; note?: string | null }): OtherIncomeContent {
  assertMinorAmount(input.amount_minor, "amount_minor");
  return {
    received_on: input.received_on,
    source: requiredText(input.source, "source", MAX_PARTY),
    amount_minor: input.amount_minor,
    method: input.method,
    reference: optionalText(input.reference, "reference", MAX_REFERENCE),
    note: optionalText(input.note, "note", MAX_NOTE),
  };
}

/** What the audit log keeps of an entry: never where the money came from, the reference or the note (they may name a person). */
const auditOf = (e: OtherIncomeContent) => ({ receivedOn: e.received_on, amountMinor: e.amount_minor, method: e.method });

export async function recordOtherIncome(
  tx: Tx,
  input: {
    tenantId: string;
    actorUserId: string;
    received_on: string;
    source: string;
    amount_minor: number;
    method: PaymentMethod;
    reference?: string | null;
    note?: string | null;
    ip?: string | null;
  },
): Promise<PublicOtherIncome> {
  const e = cleanContent(input);
  await assertEntryDay(tx, input.tenantId, e.received_on, "received_on");
  const res = await tx.query<{ id: string }>(
    `INSERT INTO finance_other_income (tenant_id, received_on, source, amount_minor, method, reference, note, created_by)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
    [input.tenantId, e.received_on, e.source, e.amount_minor, e.method, e.reference, e.note, input.actorUserId],
  );
  const id = res.rows[0]!.id;
  await recordSecurityEvent(tx, {
    eventType: "finance.other_income.recorded",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { incomeId: id, ...auditOf(e) },
    ip: input.ip,
  });
  return getOtherIncome(tx, { tenantId: input.tenantId, incomeId: id });
}

/** Corrects an entry: any of its fields. Fields left out stay as they are; `null` empties the reference or the note. */
export async function updateOtherIncome(
  tx: Tx,
  input: { tenantId: string; actorUserId: string; incomeId: string; patch: Partial<OtherIncomeContent>; ip?: string | null },
): Promise<PublicOtherIncome> {
  const current = await getOtherIncome(tx, { tenantId: input.tenantId, incomeId: input.incomeId, lock: true });
  if (current.voided_at) throw conflict("This entry was cancelled and can no longer be changed");
  const before: OtherIncomeContent = {
    received_on: current.received_on,
    source: current.source,
    amount_minor: current.amount_minor,
    method: current.method,
    reference: current.reference,
    note: current.note,
  };
  const after = cleanContent({ ...before, ...input.patch });
  const changed = changedFields(before, after);
  if (changed.length === 0) return current; // saved without a change: nobody corrected anything
  if (changed.includes("received_on")) await assertEntryDay(tx, input.tenantId, after.received_on, "received_on");
  await tx.query(
    `UPDATE finance_other_income
        SET received_on = $3, source = $4, amount_minor = $5, method = $6, reference = $7, note = $8, updated_by = $9
      WHERE tenant_id = $1 AND id = $2`,
    [input.tenantId, input.incomeId, after.received_on, after.source, after.amount_minor, after.method, after.reference, after.note, input.actorUserId],
  );
  await recordSecurityEvent(tx, {
    eventType: "finance.other_income.updated",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { incomeId: input.incomeId, changed, from: auditOf(before), to: auditOf(after) },
    ip: input.ip,
  });
  return getOtherIncome(tx, { tenantId: input.tenantId, incomeId: input.incomeId });
}

/** Cancels an entry recorded by mistake. Final: it leaves every total and stays in the list with its reason. */
export async function voidOtherIncome(tx: Tx, input: { tenantId: string; actorUserId: string; incomeId: string; reason: string; ip?: string | null }): Promise<PublicOtherIncome> {
  const reason = requiredText(input.reason, "reason", 300, 3);
  const current = await getOtherIncome(tx, { tenantId: input.tenantId, incomeId: input.incomeId, lock: true });
  if (current.voided_at) throw conflict("This entry is already cancelled");
  await tx.query(`UPDATE finance_other_income SET voided_at = now(), voided_by = $3, void_reason = $4 WHERE tenant_id = $1 AND id = $2`, [
    input.tenantId,
    input.incomeId,
    input.actorUserId,
    reason,
  ]);
  await recordSecurityEvent(tx, {
    eventType: "finance.other_income.voided",
    actorUserId: input.actorUserId,
    tenantId: input.tenantId,
    detail: { incomeId: input.incomeId, ...auditOf(current) },
    ip: input.ip,
  });
  return getOtherIncome(tx, { tenantId: input.tenantId, incomeId: input.incomeId });
}
