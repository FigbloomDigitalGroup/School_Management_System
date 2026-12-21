import { NotOnApiError } from "./capabilities";
import { apiCanChargeToFees, apiChargeLearner, apiFetchIssueCharges, apiVoidFeeCharge } from "./api/feeChargesApi";
import type { IssueStatus } from "./inventory";

/**
 * One-off charges on a learner's term invoice: a lost textbook, a broken
 * microscope (supabase/migrations/20261028200001_fee_charges.sql).
 *
 * A charge raises the invoice's total_cents, so every balance (total minus
 * paid) already includes it: the Fees screens, the M-Pesa prompt, the report
 * card and the phone app need nothing extra to agree. What they can add is
 * the line itself, so a family sees why the total went up. charges_cents is
 * the part of the total that is charges; feesOnlyCents() is the rest.
 *
 * The office makes every charge by hand. suggestedCharge() only prefills
 * the form from the item's cost.
 *
 * On the API build the same functions go through api/feeChargesApi.ts (W1.7).
 */

export interface FeeCharge {
  id: string;
  invoiceId: string;
  studentId: string;
  amountCents: number;
  reason: string;
  issueId: string | null;
  createdAt: string;
  voidedAt: string | null;
  voidReason: string | null;
}

// ------------------------------------------------------------------ pure

/** The billed fees alone, out of an invoice total that includes charges. */
export function feesOnlyCents(i: { total_cents: number; charges_cents?: number | null }): number {
  return Math.max(i.total_cents - (i.charges_cents ?? 0), 0);
}

/** Charges still standing (cancelled ones are kept, but no longer owed). */
export function standingCharges<T extends Pick<FeeCharge, "voidedAt">>(charges: T[]): T[] {
  return charges.filter((c) => !c.voidedAt);
}

/**
 * What the charge form starts with for a lost or damaged hand-out: the
 * item's cost for each copy, and a reason the family will understand.
 * amountCents is null when the register has no cost for the item.
 */
export function suggestedCharge(issue: {
  status: IssueStatus; quantity: number; itemName: string; unitCostCents: number | null;
}): { amountCents: number | null; reason: string } {
  const what = issue.status === "lost" ? "Lost" : "Damaged";
  const copies = issue.quantity > 1 ? ` (${issue.quantity} copies)` : "";
  return {
    amountCents: issue.unitCostCents == null ? null : issue.unitCostCents * issue.quantity,
    reason: `${what}: ${issue.itemName}${copies}`.slice(0, 200),
  };
}

// ------------------------------------------------------------------ reading

/** Charges on these invoices, cancelled ones included, oldest first. RLS gives each reader only what they may see. */
export async function fetchInvoiceCharges(invoiceIds: string[]): Promise<FeeCharge[]> {
  throw new NotOnApiError("Invoice charges");
}

/** The school's charges made for inventory hand-outs, keyed by issue: the Inventory screen's "Charged" marks. Standing ones only. */
export async function fetchIssueCharges(tenantId: string): Promise<Map<string, FeeCharge>> {
  return apiFetchIssueCharges(tenantId);
}

/**
 * Whether the signed-in person may charge families for inventory losses (and see what has been charged). Always true on Supabase,
 * where the database decides; on the API it is the Fees area's read and administer permissions, so a person without them is not
 * offered a button that always fails.
 */
export async function canChargeToFees(tenantId: string): Promise<boolean> {
  return apiCanChargeToFees(tenantId);
}

// ------------------------------------------------------------------ writing (the office)

/** Adds a charge to the learner's invoice for the current term. Returns the charge's id (on the API, the invoice's: the route answers with the invoice). */
export async function chargeLearner(input: { studentId: string; amountCents: number; reason: string; issueId?: string | null }): Promise<string> {
  return apiChargeLearner(input);
}

/** Cancels a charge; the invoice total comes down by its amount. Refused once it has been paid for. `invoiceId` is the invoice the charge is on: the API's route needs it, Supabase's does not. */
export async function voidFeeCharge(chargeId: string, reason: string, invoiceId?: string): Promise<void> {
  return apiVoidFeeCharge(chargeId, reason, invoiceId);
}
