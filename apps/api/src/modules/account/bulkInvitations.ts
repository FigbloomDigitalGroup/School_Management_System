import type { Tx } from "../../db/sql.js";
import { rateLimited } from "../../http/errors.js";
import { pageQuery, type PageInput } from "../academics/pagination.js";
import { hashPassword } from "../identity/password.js";
import { oneTimePassword } from "../student/accounts.js";
import { INVITATION_TTL_HOURS, newAccountToken } from "./service.js";
import { GUARDIAN_INVITATION_TTL_HOURS } from "./guardianLinking.js";

/**
 * Bulk invitations (docs/BULK-INVITATIONS.md, migration 150). Every person is still invited, and every learner login still made,
 * by the existing single-person database function (this module only calls the bulk wrappers that loop over them with one
 * subtransaction per person), so each person has their own invitation row, token hash and audit event exactly as today.
 *
 * Secrets: the clear token or one-time password of a person exists here in memory and in the answer to the caller who may
 * hold it; it is never logged, audited or stored (only the SHA-256 / Argon2id hash goes to the database).
 */

/** People per request. Staff and guardian invitations are e-mailed one by one at a pace, so the request time is the limit. */
export const BULK_INVITE_MAX = 25;
/** Learner logins per request: each one is an Argon2id hash (about 45 ms), so 50 is about 2.3 s of hashing. */
export const BULK_LOGIN_MAX = 50;
/** The gap between two e-mails of one request: Resend's default limit is 2 requests a second for the whole account. */
export const EMAIL_GAP_MS = 550;

/** Rate limits (docs/RATE-LIMIT-POLICY.md). Cost = people in the request, spent before any work. */
export const BULK_EMAIL_LIMITS = {
  school: { capacity: 50, refill: 30, windowMs: 60_000 },
  platform: { capacity: 120, refill: 90, windowMs: 60_000 },
} as const;
export const BULK_LOGIN_LIMITS = {
  school: { capacity: 200, refill: 120, windowMs: 60_000 },
  platform: { capacity: 300, refill: 300, windowMs: 60_000 },
} as const;

export type BulkOutcome = "created" | "already_invited" | "already_has_account" | "not_invited" | "refused" | "not_found";

async function spend(tx: Tx, key: string, cost: number, limit: { capacity: number; refill: number; windowMs: number }, message: string): Promise<void> {
  const r = await tx.query<{ out_allowed: boolean; out_retry_after_ms: number | null }>(
    `SELECT out_allowed, out_retry_after_ms FROM public.consume_rate_token($1, $2, $3, $4, $5)`,
    [key, cost, limit.capacity, limit.refill, limit.windowMs],
  );
  const row = r.rows[0];
  if (row && !row.out_allowed) {
    const ms = row.out_retry_after_ms;
    throw rateLimited(message, ms && ms > 0 ? Math.max(1, Math.ceil(ms / 1000)) : 5);
  }
}

/** The school's bucket, then the whole platform's (a refusal rolls the school's spend back with the transaction). */
export async function spendBulkTokens(tx: Tx, kind: "email" | "logins", tenantId: string, cost: number): Promise<void> {
  const limits = kind === "email" ? BULK_EMAIL_LIMITS : BULK_LOGIN_LIMITS;
  const noun = kind === "email" ? "invitation e-mails" : "learner logins";
  await spend(tx, `bulk_${kind}:tenant:${tenantId}`, cost, limits.school, `This school has sent a lot of ${noun} just now. Wait a little and send the rest.`);
  await spend(tx, `bulk_${kind}:platform`, cost, limits.platform, `Many schools are sending ${noun} right now. Wait a little and send the rest.`);
}

interface BulkRow {
  o_idx: number;
  o_outcome: BulkOutcome;
  o_reason: string | null;
  o_invitation_id: string | null;
  o_email: string | null;
}

export interface BulkInviteResult {
  id: string;
  outcome: BulkOutcome;
  reason: string | null;
  invitationId: string | null;
  /** Only for `created`, for the e-mail. Never put in a response. */
  email: string | null;
  /** Only for `created`. The clear token: held in memory for the e-mail and, when e-mail is off, for the one answer. */
  token: string | null;
  expiresAt: Date | null;
}

export async function bulkInviteStaff(tx: Tx, input: { tenantId: string; staffIds: string[]; resend: boolean }): Promise<BulkInviteResult[]> {
  const tokens = input.staffIds.map(() => newAccountToken());
  const expiresAt = new Date(Date.now() + INVITATION_TTL_HOURS * 3_600_000);
  const items = input.staffIds.map((id, i) => ({ staff_id: id, token_hash: tokens[i]!.hash }));
  const r = await tx.query<BulkRow>(`SELECT * FROM public.account_bulk_invite_staff($1::uuid, $2::jsonb, $3::boolean, $4::timestamptz)`, [
    input.tenantId,
    JSON.stringify(items),
    input.resend,
    expiresAt,
  ]);
  return fold(input.staffIds, r.rows, tokens, expiresAt);
}

export async function bulkInviteGuardians(
  tx: Tx,
  input: { tenantId: string; guardians: { guardianId: string; learnerId: string | null }[]; resend: boolean },
): Promise<BulkInviteResult[]> {
  const tokens = input.guardians.map(() => newAccountToken());
  const expiresAt = new Date(Date.now() + GUARDIAN_INVITATION_TTL_HOURS * 3_600_000);
  const items = input.guardians.map((g, i) => ({ guardian_id: g.guardianId, ...(g.learnerId ? { learner_id: g.learnerId } : {}), token_hash: tokens[i]!.hash }));
  const r = await tx.query<BulkRow>(`SELECT * FROM public.guardian_bulk_invite($1::uuid, $2::jsonb, $3::boolean, $4::timestamptz)`, [
    input.tenantId,
    JSON.stringify(items),
    input.resend,
    expiresAt,
  ]);
  return fold(
    input.guardians.map((g) => g.guardianId),
    r.rows,
    tokens,
    expiresAt,
  );
}

function fold(ids: string[], rows: BulkRow[], tokens: { token: string }[], expiresAt: Date): BulkInviteResult[] {
  return ids.map((id, i) => {
    const row = rows.find((x) => x.o_idx === i);
    const created = row?.o_outcome === "created";
    return {
      id,
      outcome: row?.o_outcome ?? "not_found",
      reason: row?.o_reason ?? null,
      invitationId: row?.o_invitation_id ?? null,
      email: created ? row!.o_email : null,
      token: created ? tokens[i]!.token : null,
      expiresAt: created ? expiresAt : null,
    };
  });
}

export interface BulkLoginResult {
  learnerId: string;
  outcome: BulkOutcome;
  reason: string | null;
  loginId: string | null;
  /** Only for `created`; shown once in the answer. */
  oneTimePassword: string | null;
}

export interface PreparedLogin {
  learnerId: string;
  password: string;
  hash: string;
}

/** One-time passwords and their Argon2id hashes, made BEFORE the database transaction (no connection is held while hashing). */
export async function prepareLearnerLogins(learnerIds: string[]): Promise<PreparedLogin[]> {
  const out: PreparedLogin[] = [];
  for (const learnerId of learnerIds) {
    const password = oneTimePassword();
    out.push({ learnerId, password, hash: await hashPassword(password) });
  }
  return out;
}

export async function bulkCreateLearnerLogins(tx: Tx, input: { tenantId: string; prepared: PreparedLogin[] }): Promise<BulkLoginResult[]> {
  const items = input.prepared.map((p) => ({ learner_id: p.learnerId, hash: p.hash }));
  const r = await tx.query<{ o_idx: number; o_outcome: BulkOutcome; o_reason: string | null; o_login_id: string | null }>(
    `SELECT * FROM public.student_account_create_many($1::uuid, $2::jsonb)`,
    [input.tenantId, JSON.stringify(items)],
  );
  return input.prepared.map((p, i) => {
    const row = r.rows.find((x) => x.o_idx === i);
    const created = row?.o_outcome === "created";
    return {
      learnerId: p.learnerId,
      outcome: row?.o_outcome ?? "not_found",
      reason: row?.o_reason ?? null,
      loginId: created ? row!.o_login_id : null,
      oneTimePassword: created ? p.password : null,
    };
  });
}

// ------------------------------------------------------------------------------------------------ who has not signed in yet

export type PeopleKind = "staff" | "guardians" | "learners";
export type SignInState = "not_invited" | "invited" | "expired" | "accepted";
/** `not_signed_in` is every person who is not both accepted and signed in: the list to chase. */
export type SignInFilter = SignInState | "not_signed_in";

export interface SignInPerson {
  id: string;
  learner_id: string | null;
  full_name: string;
  role: string | null;
  has_email: boolean | null;
  state: SignInState;
  invited_at: string | null;
  expires_at: string | null;
  delivery: string | null;
  last_sign_in_at: string | null;
}

export interface SignInCounts {
  total: number;
  not_invited: number;
  invited: number;
  expired: number;
  accepted: number;
  /** Accepted and has signed in at least once. */
  signed_in: number;
}

const FILTER_SQL: Record<SignInFilter, string> = {
  not_invited: "p.o_state = 'not_invited'",
  invited: "p.o_state = 'invited'",
  expired: "p.o_state = 'expired'",
  accepted: "p.o_state = 'accepted'",
  not_signed_in: "(p.o_state <> 'accepted' OR p.o_last_sign_in_at IS NULL)",
};

const iso = (v: Date | string | null): string | null => (v === null ? null : new Date(v).toISOString());

export async function signInCounts(tx: Tx, input: { tenantId: string; kind: PeopleKind }): Promise<SignInCounts> {
  const r = await tx.query<{ total: number; not_invited: number; invited: number; expired: number; accepted: number; signed_in: number }>(
    `SELECT count(*)::int AS total,
            count(*) FILTER (WHERE p.o_state = 'not_invited')::int AS not_invited,
            count(*) FILTER (WHERE p.o_state = 'invited')::int AS invited,
            count(*) FILTER (WHERE p.o_state = 'expired')::int AS expired,
            count(*) FILTER (WHERE p.o_state = 'accepted')::int AS accepted,
            count(*) FILTER (WHERE p.o_state = 'accepted' AND p.o_last_sign_in_at IS NOT NULL)::int AS signed_in
       FROM public.invitation_people($1::uuid, $2::text) p`,
    [input.tenantId, input.kind],
  );
  return r.rows[0]!;
}

export async function signInPeople(
  tx: Tx,
  input: { tenantId: string; kind: PeopleKind; filter: SignInFilter | null; page: PageInput },
) {
  const where = input.filter ? ` WHERE ${FILTER_SQL[input.filter]}` : "";
  const inner = `SELECT p.o_person_id AS id, p.o_learner_id, p.o_full_name, p.o_role, p.o_has_email, p.o_state, p.o_invited_at,
                        p.o_expires_at, p.o_delivery, p.o_last_sign_in_at
                   FROM public.invitation_people($1::uuid, $2::text) p${where}`;
  const out = await pageQuery<{
    id: string;
    o_learner_id: string | null;
    o_full_name: string;
    o_role: string | null;
    o_has_email: boolean | null;
    o_state: SignInState;
    o_invited_at: Date | null;
    o_expires_at: Date | null;
    o_delivery: string | null;
    o_last_sign_in_at: Date | null;
  }>(tx, inner, [input.tenantId, input.kind], { name: "sign_in_status", expr: "q.id::text", type: "text", dir: "asc" }, input.page);
  const items: SignInPerson[] = out.rows.map((r) => ({
    id: r.id,
    learner_id: r.o_learner_id,
    full_name: r.o_full_name,
    role: r.o_role,
    has_email: r.o_has_email,
    state: r.o_state,
    invited_at: iso(r.o_invited_at),
    expires_at: iso(r.o_expires_at),
    delivery: r.o_delivery,
    last_sign_in_at: iso(r.o_last_sign_in_at),
  }));
  return { items, page: out.page };
}
