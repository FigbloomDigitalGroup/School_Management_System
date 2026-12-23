import { apiBillTerm, apiCreateFeeItem, apiDeleteFeeItem, apiFetchBillingInputs, apiFetchSchoolYearGroups, apiFetchTermFeeItems, apiUpdateFeeItem } from "./api/feesApi";
import type { BillableStudent } from "./fees";
import { type YearGroup } from "./levels";
import type { FeeItem } from "./types";

/**
 * A term's fee structure and billing run: the fee items, the year groups they can be aimed at, billing the term, and
 * finding a learner's invoice for it. These reads and writes were inline in the web's Fees, FeeItemsEditor,
 * FeeCollection and parent Fees screens; they live here so screens ask for fee data by name and never query the tables
 * themselves (one place to change when the backend behind them does).
 *
 * Every function throws on a failed query: a read that failed must not look like an empty fee structure.
 */

/** The distinct year groups the school has classes in, youngest first (Grade 1 and Form 1 are both form_level 1). */
export async function fetchSchoolYearGroups(tenantId: string): Promise<YearGroup[]> {
  return apiFetchSchoolYearGroups(tenantId);
}

/** The term's fee items, by name. */
export async function fetchTermFeeItems(termId: string): Promise<FeeItem[]> {
  return apiFetchTermFeeItems(termId);
}

export interface NewFeeItem {
  tenantId: string;
  termId: string;
  name: string;
  amountCents: number;
  /** Who pays it; a year group's item names the year group. A fee for one learner is made in Fee structure (migration 206), never here. */
  appliesTo: Exclude<FeeItem["applies_to"], "learner">;
  yearGroup?: Pick<YearGroup, "level" | "year"> | null;
}

export async function createFeeItem(input: NewFeeItem): Promise<void> {
  return apiCreateFeeItem(input);
}

export async function updateFeeItem(id: string, change: { name: string; amountCents: number }): Promise<void> {
  return apiUpdateFeeItem(id, change);
}

export async function deleteFeeItem(id: string): Promise<void> {
  return apiDeleteFeeItem(id);
}

/**
 * What a billing run plans from: every active learner (read in pages, not the first 1,000) and who already has an
 * invoice for the term.
 */
export async function fetchBillingInputs(tenantId: string, termId: string): Promise<{ students: BillableStudent[]; invoiced: Set<string> }> {
  return apiFetchBillingInputs(tenantId, termId);
}

export interface BillTermResult {
  created: number;
  totalCents: number;
  /** Billed by someone else between planning and saving; left as they were. */
  alreadyBilled: number;
}

/**
 * Create the planned invoices. One call, one transaction: the invoices and their audit event are what the database
 * saved, not what the caller planned (FIG-1331, bill_term). On failure nothing was saved, so it can be tried again.
 */
export async function billTerm(input: { termId: string; dueOn: string; invoices: { student_id: string; total_cents: number }[] }): Promise<BillTermResult> {
  return apiBillTerm(input);
}
