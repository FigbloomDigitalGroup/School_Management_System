import { apiClient } from "./client";

/**
 * Sign-in invitations and account resets on apps/api (the People page). On the API a sign-in is made by an invitation, not by
 * the school typing a password for someone:
 *
 *  - STAFF are invited by e-mail (`POST /v1/tenants/{id}/invitations`, role teacher, staff or driver). The link is valid once for
 *    72 hours. Nothing lists open staff invitations, and nothing links the new sign-in to the staff record by itself (the record's
 *    `userId` is set by hand, and nothing says which user accepted).
 *  - A DRIVER can also be invited by PHONE (`apiInviteDriverByPhone`, migration 204): the link is texted, no code ever comes back, and
 *    the sign-in it makes is linked to the driver's staff record. When the text cannot go the invitation is cancelled and the call
 *    fails with the reason (not a Kenyan mobile, the school's texts for the month are used up, texts are not set up, Celcom refused).
 *  - GUARDIANS are invited per guardian record and learner, by e-mail or SMS (`.../guardians/{id}/invitations`); a new invitation
 *    replaces any open one, which is how "send again" works. The open ones are listed (contact masked).
 *  - A member's password is reset by the school with a one-time link (`.../members/{userId}/password-reset`).
 *
 * Every one of these answers `delivery`: `sent` (the e-mail went), or `not_configured` / `failed` with the single-use `token`, returned ONCE
 * to the administrator so it can be handed over another way. Nothing here sends e-mail itself; local APIs (APP_ENV=local) never do.
 *
 * A guardian invitation by SMS TEXTS its link when SMS is on (apps/api/docs/SMS.md): `delivery` is then `sms_sent`, `phoneHint` is the
 * number with all but the last three digits hidden, and there is NO token (the texted link is the proof that the phone is theirs, so the
 * parent can make an account with a password and gets a parent login ID). When the text cannot go, the token comes back as above, with
 * `smsReason` saying why.
 */

export type InvitationDelivery = "sent" | "not_configured" | "failed" | "sms_sent";
/** Why a guardian's invitation text did not go (the one-time code is then returned). */
export type SmsInviteReason = "not_configured" | "refused_limit" | "invalid_number" | "failed";

export interface InvitationSent {
  id: string;
  expiresAt: string;
  delivery: InvitationDelivery;
  /** Only when `delivery` is not `sent`: shown once, never again. */
  token: string | null;
}

/** The roles a school administrator can invite to a school. An administrator is invited by the platform. */
export type StaffInviteRole = "teacher" | "staff" | "driver";

export async function apiInviteStaff(input: { tenantId: string; email: string; role: StaffInviteRole; fullName?: string }): Promise<InvitationSent> {
  const res = await apiClient().post("/v1/tenants/{tenantId}/invitations", {
    path: { tenantId: input.tenantId },
    tenantId: input.tenantId,
    body: { email: input.email.trim(), role: input.role, ...(input.fullName?.trim() ? { full_name: input.fullName.trim() } : {}) },
  });
  const i = res.invitation;
  return { id: i.id, expiresAt: i.expires_at, delivery: i.delivery, token: i.token ?? null };
}

/**
 * Invites a driver by phone (apps/api migration 204). The invitation link is texted to `phone` (any Kenyan mobile format); a new one
 * replaces any open one to that number or from that staff record, which is how "send again" works. Never returns a code.
 */
export async function apiInviteDriverByPhone(input: {
  tenantId: string;
  phone: string;
  staffId?: string;
  fullName?: string;
}): Promise<{ id: string; expiresAt: string; phoneHint: string | null }> {
  const res = await apiClient().post("/v1/tenants/{tenantId}/invitations", {
    path: { tenantId: input.tenantId },
    tenantId: input.tenantId,
    body: {
      phone: input.phone.trim(),
      role: "driver",
      ...(input.staffId ? { staff_id: input.staffId } : {}),
      ...(input.fullName?.trim() ? { full_name: input.fullName.trim() } : {}),
    },
  });
  const i = res.invitation;
  return { id: i.id, expiresAt: i.expires_at, phoneHint: i.phone_hint ?? null };
}

export async function apiRevokeStaffInvitation(tenantId: string, invitationId: string): Promise<void> {
  await apiClient().post("/v1/tenants/{tenantId}/invitations/{invitationId}/revoke", { path: { tenantId, invitationId }, tenantId });
}

export type GuardianInviteMethod = "email" | "sms";

/** How an invitation can reach a guardian: their e-mail first, else their phone; null when the record has neither. */
export function guardianInviteMethod(contact: { email: string | null; phone: string | null }): GuardianInviteMethod | null {
  if (contact.email?.trim()) return "email";
  if (contact.phone?.trim()) return "sms";
  return null;
}

/** What is wrong with an e-mail address typed for a guardian, in words for a person; null when it can be sent to the server. */
export function guardianEmailProblem(email: string): string | null {
  const e = email.trim();
  if (!e) return "Type the e-mail address.";
  if (e.length > 254 || !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e)) return "That does not look like an e-mail address.";
  return null;
}

/**
 * Records a guardian's e-mail address (`PATCH .../guardians/{id}`, `resource.guardian.write`), so the school can then invite them by
 * e-mail. A guardian known only by a phone number cannot get an account: the API accepts a phone invitation only from someone who
 * is already signed in (FIG-2374). The server checks the address again and refuses one it does not accept.
 */
export async function apiSetGuardianEmail(tenantId: string, guardianId: string, email: string): Promise<void> {
  const problem = guardianEmailProblem(email);
  if (problem) throw new Error(problem);
  await apiClient().patch("/v1/tenants/{tenantId}/guardians/{guardianId}", {
    path: { tenantId, guardianId },
    tenantId,
    body: { email: email.trim() },
  });
}

/** Invites (or invites again: a new invitation replaces the open one) one guardian for one learner. A guardian who already has a login is a 409. */
export async function apiInviteGuardian(
  input: { tenantId: string; guardianId: string; learnerId: string; method: GuardianInviteMethod },
): Promise<InvitationSent & { method: GuardianInviteMethod; phoneHint?: string | null; smsReason?: SmsInviteReason }> {
  const res = await apiClient().post("/v1/tenants/{tenantId}/guardians/{guardianId}/invitations", {
    path: { tenantId: input.tenantId, guardianId: input.guardianId },
    tenantId: input.tenantId,
    body: { learner_id: input.learnerId, method: input.method },
  });
  const i = res.invitation;
  return {
    id: i.id,
    method: i.method,
    expiresAt: i.expires_at,
    delivery: i.delivery,
    token: i.token ?? null,
    ...(i.phone_hint !== undefined ? { phoneHint: i.phone_hint } : {}),
    ...(i.sms_reason ? { smsReason: i.sms_reason } : {}),
  };
}

export type GuardianInvitationStatus = "pending" | "accepted" | "revoked" | "expired" | "superseded";

export interface GuardianInvitation {
  id: string;
  guardianId: string;
  learnerId: string;
  method: GuardianInviteMethod;
  /** The contact with most of it hidden (the server never sends it whole). */
  contactHint: string;
  status: GuardianInvitationStatus;
  deliveryStatus: "not_configured" | "pending" | "sent" | "failed";
  createdAt: string;
  expiresAt: string;
  acceptedAt: string | null;
}

/** The school's guardian invitations, newest first as the server gives them; `status` narrows (usually "pending"). */
export async function apiListGuardianInvitations(tenantId: string, status?: GuardianInvitationStatus): Promise<GuardianInvitation[]> {
  const res = await apiClient().get("/v1/tenants/{tenantId}/guardian-invitations", { path: { tenantId }, query: { limit: 200, ...(status ? { status } : {}) }, tenantId });
  return res.invitations.map((i) => ({
    id: i.id, guardianId: i.guardian_id, learnerId: i.learner_id, method: i.contact_method, contactHint: i.contact_hint, status: i.status,
    deliveryStatus: i.delivery_status, createdAt: i.created_at, expiresAt: i.expires_at, acceptedAt: i.accepted_at,
  }));
}

export async function apiRevokeGuardianInvitation(tenantId: string, invitationId: string): Promise<void> {
  await apiClient().post("/v1/tenants/{tenantId}/guardian-invitations/{invitationId}/revoke", { path: { tenantId, invitationId }, tenantId });
}

/** A one-time reset link for a member of the school (needs the password confirmed recently). The link is shown once. */
/** What a guardian invitation code is for, before anything is accepted (`POST /v1/guardian-invitations/preview`, public). */
export interface GuardianInvitationPreview {
  schoolName: string;
  /** How the school recorded the guardian's relationship to the learner (free text, e.g. "Mother"). */
  relationship: string;
  /** Which contact the code was made for: the person must type that e-mail address or phone number back to accept. */
  contactMethod: GuardianInviteMethod;
  /**
   * True when accepting needs a sign-in that already exists: an e-mail that already has an account, and a phone invitation whose link
   * was not texted (the office handed the code over). False means a new account is made, so the person sets a password: an e-mail
   * invitation nobody has an account for, and a phone invitation whose link was TEXTED (they then get a parent login ID).
   */
  existingAccount: boolean;
}

/**
 * Looks at a guardian invitation code without using it. Null when the code is not (or no longer) a live guardian invitation:
 * the server answers the same for an unknown, used, expired or cancelled code, and for a staff invitation token, so a caller
 * can try this first and treat null as "not a guardian code". Public and rate limited (a 429 throws).
 */
export async function apiPreviewGuardianInvitation(token: string): Promise<GuardianInvitationPreview | null> {
  const res = await apiClient().post("/v1/guardian-invitations/preview", { body: { token: token.trim() }, auth: false, tenantId: null });
  if (!res.valid || !res.school_name || !res.contact_method) return null;
  return {
    schoolName: res.school_name,
    relationship: res.relationship ?? "",
    contactMethod: res.contact_method,
    existingAccount: res.existing_account === true,
  };
}

/**
 * Accepts a guardian invitation (`POST /v1/guardian-invitations/accept`, public). `contact` is the invited e-mail address or phone
 * number typed back (the proof that the person who holds the code is the person the school meant); the relationship is always
 * confirmed (`confirm: true`), so callers must have asked the person. A new account sets a `password` (and may give a name); an
 * existing account, and a phone invitation that was not texted, is accepted by someone who is already signed in, and the signed-in
 * session is sent with the request. Every refusal (wrong code, wrong contact, expired, used) is the same 400; "sign in first" is a 401
 * that keeps the session.
 *
 * A TEXTED phone invitation makes an account with no e-mail: the answer then carries `loginId` (PT-xxxx) and `schoolCode` (the school's
 * address), which the page shows once, and `loginIdTexted` (the same login ID was also texted). They sign in with the school code, the
 * login ID and the password.
 */
export async function apiAcceptGuardianInvitation(
  input: { token: string; contact: string; password?: string; fullName?: string },
): Promise<{ tenantId: string; loginId?: string; schoolCode?: string; loginIdTexted?: boolean }> {
  const c = apiClient();
  const body: { token: string; contact: string; confirm: boolean; password?: string; full_name?: string } = {
    token: input.token.trim(),
    contact: input.contact.trim(),
    confirm: true,
  };
  if (input.password) body.password = input.password;
  if (input.fullName?.trim()) body.full_name = input.fullName.trim();
  const res = await c.post("/v1/guardian-invitations/accept", { body, auth: Boolean(c.session()), tenantId: null, keepSessionOn401: true });
  return {
    tenantId: res.tenant_id,
    ...(res.login_id ? { loginId: res.login_id, schoolCode: res.school_code ?? "", loginIdTexted: res.login_id_texted === true } : {}),
  };
}

export async function apiIssueMemberReset(tenantId: string, userId: string): Promise<{ expiresAt: string; token: string }> {
  const res = await apiClient().post("/v1/tenants/{tenantId}/members/{userId}/password-reset", { path: { tenantId, userId }, tenantId });
  return { expiresAt: res.reset.expires_at, token: res.reset.token };
}

/** The addresses the e-mails would carry (apps/api resendNotifier.ts), for handing a token over by another route. */
export function acceptInviteLink(origin: string, token: string): string {
  return `${origin.replace(/\/+$/, "")}/accept-invite?token=${encodeURIComponent(token)}`;
}

export function resetPasswordLink(origin: string, token: string): string {
  return `${origin.replace(/\/+$/, "")}/reset-password?token=${encodeURIComponent(token)}`;
}
