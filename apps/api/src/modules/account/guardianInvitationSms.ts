import type { AppPool, Db } from "../../db/pool.js";
import type { Tx } from "../../db/sql.js";
import { hashAccountToken } from "./service.js";
import { normaliseKenyaPhone, sendSms, smsConfiguredForTenant, smsRunnerForRoute, type SmsItem, type SmsOutcomeStatus } from "../sms/index.js";

/**
 * Sign-in invitations by text for parents who have only a phone number (docs/web-on-api/sign-in-invitations.md item 37, apps/api/docs/SMS.md).
 *
 * The invitation LINK is texted to the guardian's phone: `${ACCOUNT_LINK_BASE_URL}/accept-invite?token=...`. The texted link is the proof
 * that the phone is theirs, so an invitation whose text Celcom accepted is recorded as delivered (`delivery_status = 'sent'`), and only
 * such an invitation can make a new account without a session (migration 202). Rules this module keeps:
 *  - the token is in the text that is SENT and never in the text that is STORED (`logBody` has `[link]`), the response, the audit or a log;
 *  - when the text cannot go (SMS off, no web address, over the school's limit, a number that is not a Kenyan mobile, Celcom refused) the
 *    caller gets the reason and returns the one-time code to the issuing administrator exactly as before;
 *  - one text per invitation, ever (`dedupeKey` `invitation:<id>`).
 */

/** Why a text did not go: the caller then hands the one-time code to the issuer. */
export type PhoneInviteReason = "not_configured" | "refused_limit" | "invalid_number" | "failed";

export interface PhoneInviteToText {
  invitationId: string;
  guardianId: string;
  /** The guardian's phone as stored. */
  phone: string | null;
  token: string;
  expiresAt: Date;
}

/**
 * The web app's origin from `ACCOUNT_LINK_BASE_URL` (the account e-mails use the same one), or null when it is unset or unusable.
 * An origin only (no path or query), https outside local and test. Never throws and never echoes the value.
 */
export function accountLinkBaseUrl(appEnv: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const raw = env.ACCOUNT_LINK_BASE_URL?.trim() ?? "";
  if (!raw) return null;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return null;
  }
  if (url.origin !== raw.replace(/\/$/, "")) return null;
  if (appEnv !== "local" && appEnv !== "test" && url.protocol !== "https:") return null;
  return url.origin;
}

/**
 * True when a text could go out at all for THIS school: the school's SMS account is ready (Figbloom's, or the school's own once it has been
 * tested: docs/SMS-SCHOOL-ACCOUNTS.md) and the web address for the link is known. Asked inside the school's own tenant transaction.
 */
export async function guardianInviteSmsAvailable(tx: Tx, tenantId: string, appEnv: string): Promise<boolean> {
  return accountLinkBaseUrl(appEnv) !== null && (await smsConfiguredForTenant(tx, tenantId));
}

/** The same question for a caller that has no transaction open (it asks in a short one of its own). */
export async function smsReadyForTenant(pool: AppPool, tenantId: string, userId: string | null): Promise<boolean> {
  return smsRunnerForRoute(pool, tenantId, userId)((tx) => smsConfiguredForTenant(tx, tenantId));
}

/** "27 Dec", in the school's time zone: GSM-7 characters only. */
function dayMonth(d: Date): string {
  return new Intl.DateTimeFormat("en-GB", { day: "numeric", month: "short", timeZone: "Africa/Nairobi" }).format(d).replace(/\./g, "");
}

export function guardianInviteSmsItem(base: string, i: PhoneInviteToText): SmsItem {
  const link = `${base}/accept-invite?token=${encodeURIComponent(i.token)}`;
  const body = (l: string) => `You're invited to the parent app. Open ${l} to set your password. The link expires on ${dayMonth(i.expiresAt)}.`;
  return {
    purpose: "invitation",
    phone: i.phone,
    text: body(link),
    logBody: body("[link]"),
    guardianId: i.guardianId,
    sourceId: i.invitationId,
    dedupeKey: `invitation:${i.invitationId}`,
  };
}

/** "***123": the last three digits, for the issuing administrator's screen (the server never shows the whole number back in a list). */
export function phoneHint(phone: string | null): string | null {
  const digits = normaliseKenyaPhone(phone) ?? phone?.replace(/\D/g, "") ?? "";
  return digits.length >= 3 ? `***${digits.slice(-3)}` : null;
}

function reasonOf(status: SmsOutcomeStatus): PhoneInviteReason | null {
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
 * Texts a batch of invitations with ONE `sendSms` call. Returns, per invitation id, `null` when the text went (Celcom accepted it) or why
 * it did not. With SMS off or no web address nothing is attempted and no row is written to the text log. Never throws for a provider
 * problem; a database error from the text log propagates (the caller's invitations exist and can be sent again).
 */
export async function textGuardianInvitations(
  pool: AppPool,
  input: { tenantId: string; userId: string | null; appEnv: string; invites: PhoneInviteToText[] },
): Promise<Map<string, PhoneInviteReason | null>> {
  const out = new Map<string, PhoneInviteReason | null>();
  if (input.invites.length === 0) return out;
  const base = accountLinkBaseUrl(input.appEnv);
  if (!base || !(await smsReadyForTenant(pool, input.tenantId, input.userId))) {
    for (const i of input.invites) out.set(i.invitationId, "not_configured");
    return out;
  }
  const items = input.invites.map((i) => guardianInviteSmsItem(base, i));
  const result = await sendSms(smsRunnerForRoute(pool, input.tenantId, input.userId), items, { createdBy: input.userId });
  input.invites.forEach((i, n) => out.set(i.invitationId, reasonOf(result.outcomes[n]!.status)));
  return out;
}

/** The guardian's phone as stored, read inside the issuing administrator's tenant transaction (the school's own row under RLS). */
export async function guardianPhoneOf(tx: Tx, tenantId: string, guardianId: string): Promise<string | null> {
  const r = await tx.query<{ phone: string | null }>(`SELECT phone FROM guardians WHERE tenant_id = $1 AND id = $2`, [tenantId, guardianId]);
  return r.rows[0]?.phone ?? null;
}

export interface PhoneAccountMade {
  invitationId: string;
  guardianId: string;
  tenantId: string;
  loginId: string;
  schoolCode: string;
}

/**
 * Straight after an acceptance: the PT- login ID and school code of the account THAT acceptance made for a texted phone invitation
 * (migration 202), or null (an e-mail invitation, an existing account, an invitation that was not texted).
 */
export async function phoneAccountMadeBy(db: Db, token: string): Promise<PhoneAccountMade | null> {
  const r = await db.query<{ invitation_id: string; guardian_id: string; tenant_id: string; login_id: string; school_code: string }>(
    `SELECT invitation_id, guardian_id, tenant_id, login_id, school_code FROM public.guardian_phone_login_for_token($1::text)`,
    [hashAccountToken(token)],
  );
  const row = r.rows[0];
  return row ? { invitationId: row.invitation_id, guardianId: row.guardian_id, tenantId: row.tenant_id, loginId: row.login_id, schoolCode: row.school_code } : null;
}

/**
 * Texts the parent their login ID. No secret in it (never the password), so it is stored as sent. A failure never undoes the account:
 * the page shows the same login ID. Returns whether Celcom accepted the text.
 */
export async function textGuardianLoginId(
  pool: AppPool,
  input: { made: PhoneAccountMade; phone: string; appEnv: string },
): Promise<boolean> {
  const base = accountLinkBaseUrl(input.appEnv);
  if (!base) return false;
  const { made } = input;
  const item: SmsItem = {
    purpose: "invitation",
    phone: input.phone,
    text: `Your parent login ID is ${made.loginId}. Sign in at ${base} with school code ${made.schoolCode}.`,
    guardianId: made.guardianId,
    sourceId: made.invitationId,
    dedupeKey: `invitation-login:${made.invitationId}`,
  };
  try {
    if (!(await smsReadyForTenant(pool, made.tenantId, null))) return false;
    const r = await sendSms(smsRunnerForRoute(pool, made.tenantId, null), [item], { createdBy: null });
    return r.outcomes[0]?.status === "sent";
  } catch {
    return false;
  }
}
