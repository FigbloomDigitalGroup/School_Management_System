import { apiClient } from "./client";
import type { components } from "./schema";

/**
 * The activities report on apps/api (slice 3 of docs/handoffs/FEE-STRUCTURE-DESIGN.md): `GET /finance/reports/activities?term_id=`.
 * Per activity: patrons, members, the price a member pays this term, how many learners the term billed for it and the billed total, the
 * whole invoice's status of those learners, and the members who were NOT billed. Answers are the API's own shapes (snake_case, `*_minor`
 * in cents), like the fee structure report in feesApi.ts. Needs the Fees area (`resource.finance.read`); a refusal is thrown as the client's ApiError.
 *
 *  - It says what was BILLED, from the live invoice lines of the term: a payment settles an invoice, not a line, so there is no paid figure
 *    per activity, only `invoice_status` (the whole invoice's status of the learners billed under the activity).
 *  - A learner who joins after the term was billed is NOT billed automatically; they are named in `members_not_billed` so a charge can be added by hand.
 *  - `members_not_billed` holds at most `not_billed_list_limit` names per activity: `members_not_billed_count` is the full number.
 *  - `participants` is the roster: EVERY member who is an active learner (never cut, `members` is its length) with class, role, joined day,
 *    the amount their line of this activity billed and the whole invoice's status. It is listed for any activity, billed or not.
 *  - `unattributed` counts activity-fee lines that fit no activity (the activity was renamed after billing, or moved to another fee): show a note when it is above 0.
 */

export type ApiActivityReport = components["schemas"]["FinanceActivityReport"];
export type ApiActivityReportRow = ApiActivityReport["activities"][number];
export type ApiActivityReportMember = ApiActivityReportRow["members_not_billed"][number];
export type ApiActivityReportParticipant = ApiActivityReportRow["participants"][number];
export type ActivityNotBilledReason = ApiActivityReportMember["reason"];

/** What each reason says to the person reading the report. */
export const ACTIVITY_NOT_BILLED_REASON_LABEL: Record<ActivityNotBilledReason, string> = {
  no_invoice: "No invoice for this term",
  joined_after_billing: "Joined after the term was billed",
  not_on_invoice: "Not charged on the invoice",
};

export async function apiFetchActivityReport(termId: string, tenantId?: string): Promise<ApiActivityReport> {
  const tid = tenantId ?? apiClient().activeTenant();
  if (!tid) throw new Error("No active school selected.");
  const r = await apiClient().get("/v1/tenants/{tenantId}/finance/reports/activities", { path: { tenantId: tid }, query: { term_id: termId }, tenantId: tid });
  return r.activity_report;
}
