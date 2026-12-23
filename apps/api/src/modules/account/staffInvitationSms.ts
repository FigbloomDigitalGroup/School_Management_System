import type { AppPool, Db } from "../../db/pool.js";
import { hashAccountToken } from "./service.js";
import { accountLinkBaseUrl, smsReadyForTenant, type PhoneInviteReason } from "./guardianInvitationSms.js";
import { sendSms, smsRunnerForRoute, type SmsItem, type SmsOutcomeStatus } from "../sms/index.js";

/**
 * Drivers invited by text (migration 204, docs/ACCOUNT-LIFECYCLE.md "Drivers invited by text", docs/SMS.md). The parents' pattern
 * (guardianInvitationSms.ts, migration 202) for a member of staff:
 *  - the invitation LINK is texted to the driver's phone; only once Celcom accepted the text does the route record it as texted, and
 *    only a texted phone invitation can make an account (the texted link is the proof that the phone is theirs);
 *  - a text that cannot go (SMS off, no web address, over the school's limit, not a Kenyan mobile, Celcom refused) makes the route
 *    revoke the invitation and say why: an untexted phone invitation is never left open and its code is never shown to anyone;
 *  - the token is in the text that is SENT, never in the text that is STORED (`logBody` has `[link]`), the answer, the audit or a log;
 *  - one text per invitation, ever (`dedupeKey` `staff-invitation:<id>`), and one login-ID text per acceptance.
 */

export interface StaffPhoneInviteToText {
  invitationId: string;
  /** Normalised, 2547XXXXXXXX. */
  phone: string;
  token: string;
  expiresAt: Date;
}

/** "27 Dec", in the school's time zone: GSM-7 characters only. */
function dayMonth(d: Date): string {
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "Africa/Nairobi" }).format(d).replace(/\./g, "");
}

export function staffInviteSmsItem(base: string, i: StaffPhoneInviteToText): SmsItem {
  const link = `${base}/accept-invite?token=${encodeURIComponent(i.token)}`;
  const body = (l: string) => `You're invited to sign in as a driver. Open ${l} to set your password. The link expires on ${dayMonth(i.expiresAt)}.`;
  return {
    purpose: "invitation",
    phone: i.phone,
    text: body(link),
    logBody: body("[link]"),
    guardianId: null,
    sourceId: i.invitationId,
    dedupeKey: `staff-invitation:${i.invitationId}`,
  };
}

function reasonOf(status: SmsOutcomeStatus | undefined): PhoneInviteReason | null {
  switch (status) {
    case "sent":
      return null;
    case "not_configured":
    case "refused_limit":
    case "invalid_number":
      return status;
    default:
      return "failed"; // failed, or a duplicate (an invitation is texted once)
  }
}

/**
 * Texts one driver invitation. `null` when Celcom accepted the text, otherwise why it did not go. With SMS off or no web address nothing
 * is attempted and no row is written to the text log. Never throws for a provider problem; a database error from the text log propagates.
 */
export async function textStaffInvitation(
  pool: AppPool,
  input: { tenantId: string; userId: string | null; appEnv: string; invite: StaffPhoneInviteToText },
): Promise<PhoneInviteReason | null> {
  const base = accountLinkBaseUrl(input.appEnv);
  if (!base || !(await smsReadyForTenant(pool, input.tenantId, input.userId))) return "not_configured";
  const result = await sendSms(smsRunnerForRoute(pool, input.tenantId, input.userId), [staffInviteSmsItem(base, input.invite)], {
    createdBy: input.userId,
  });
  return reasonOf(result.outcomes[0]?.status);
}

export interface StaffPhoneAccountMade {
  invitationId: string;
  tenantId: string;
  loginId: string;
  schoolCode: string;
  /** The invited number, 2547XXXXXXXX. */
  phone: string;
}

/**
 * Straight after an acceptance: the DR- login ID, school code and invited number of the account THAT acceptance made for a texted phone
 * invitation (migration 204), or null (an e-mail invitation).
 */
export async function staffPhoneAccountMadeBy(db: Db, token: string): Promise<StaffPhoneAccountMade | null> {
  const r = await db.query<{ invitation_id: string; tenant_id: string; login_id: string; school_code: string; phone: string }>(
    `SELECT invitation_id, tenant_id, login_id, school_code, phone FROM public.account_phone_login_for_token($1::text)`,
    [hashAccountToken(token)],
  );
  const row = r.rows[0];
  return row ? { invitationId: row.invitation_id, tenantId: row.tenant_id, loginId: row.login_id, schoolCode: row.school_code, phone: row.phone } : null;
}

/**
 * Texts the driver their login ID. No secret in it (never the password), so it is stored as sent. A failure never undoes the account:
 * the page shows the same login ID. Returns whether Celcom accepted the text.
 */
export async function textStaffLoginId(pool: AppPool, input: { made: StaffPhoneAccountMade; appEnv: string }): Promise<boolean> {
  const base = accountLinkBaseUrl(input.appEnv);
  if (!base) return false;
  const { made } = input;
  const item: SmsItem = {
    purpose: "invitation",
    phone: made.phone,
    text: `Your driver login ID is ${made.loginId}. Sign in at ${base} with school code ${made.schoolCode}.`,
    guardianId: null,
    sourceId: made.invitationId,
    dedupeKey: `staff-invitation-login:${made.invitationId}`,
  };
  try {
    if (!(await smsReadyForTenant(pool, made.tenantId, null))) return false;
    const r = await sendSms(smsRunnerForRoute(pool, made.tenantId, null), [item], { createdBy: null });
    return r.outcomes[0]?.status === "sent";
  } catch {
    return false;
  }
}
