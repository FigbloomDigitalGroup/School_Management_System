import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AppPool } from "../../db/pool.js";
import type { Tx } from "../../db/sql.js";
import { AppError } from "../errors.js";
import { recordSecurityEvent } from "../../modules/audit/audit.js";
import { recordGuardianDelivery, createGuardianInvitation } from "../../modules/account/guardianLinking.js";
import { assertRecentAuth } from "../../modules/auth/reauth.js";
import { resetStudentPassword } from "../../modules/student/accounts.js";
import { getAccountNotifier, type AccountMessage } from "../../modules/account/notifier.js";
import { phoneHint, textGuardianInvitations, type PhoneInviteReason, type PhoneInviteToText } from "../../modules/account/guardianInvitationSms.js";
import {
  BULK_INVITE_MAX,
  BULK_LOGIN_MAX,
  EMAIL_GAP_MS,
  bulkCreateLearnerLogins,
  bulkInviteGuardians,
  bulkInviteStaff,
  prepareLearnerLogins,
  signInCounts,
  signInPeople,
  spendBulkTokens,
  type BulkInviteResult,
  type PeopleKind,
  type SignInFilter,
} from "../../modules/account/bulkInvitations.js";
import { requirePermission } from "../../modules/rbac/authorize.js";
import type { RequestAuth } from "../middleware/authContext.js";
import { parsePage } from "../../modules/academics/pagination.js";
import { inTenant } from "../routeKit.js";
import { parseOrThrow } from "../validation.js";

/**
 * Bulk invitations and "who has not signed in yet" (docs/BULK-INVITATIONS.md, migration 150).
 *
 * Staff and guardian invitations are made by the existing database functions (one invitation row, token hash and audit event
 * per person), one request at a time, at most BULK_INVITE_MAX people, and e-mailed after the commit at a pace Resend allows.
 * Learner logins are made by the existing student-account function, at most BULK_LOGIN_MAX per request. Nothing is replayed:
 * running the same list again changes nothing, because every person's own rules answer `already_*`.
 *
 * Permissions are the single-person ones, so who may bulk-create is exactly who may create one: invitations need
 * `identity.accounts.manage` (a school administrator, re-checked in the database), learner logins need `resource.learner.write`
 * (the school office, re-checked in the database). The status reads need the same plus the directory read of that kind.
 */
const Ids = (max: number) =>
  z
    .array(z.guid())
    .min(1)
    .max(max)
    .refine((a) => new Set(a.map((x) => x.toLowerCase())).size === a.length, { message: "each person may be named once" });
const Mode = z.enum(["invite", "resend"]);

const StaffBody = z.strictObject({ staff_ids: Ids(BULK_INVITE_MAX), mode: Mode.optional() });
const GuardianBody = z.strictObject({
  guardians: z
    .array(z.strictObject({ guardian_id: z.guid(), learner_id: z.guid().optional() }))
    .min(1)
    .max(BULK_INVITE_MAX)
    .refine((a) => new Set(a.map((x) => x.guardian_id.toLowerCase())).size === a.length, { message: "each guardian may be named once" }),
  mode: Mode.optional(),
});
const LoginBody = z.strictObject({ learner_ids: Ids(BULK_LOGIN_MAX) });
const StatusQuery = z.strictObject({
  state: z.enum(["not_invited", "invited", "expired", "accepted", "not_signed_in"]).optional(),
  limit: z.string().optional(),
  cursor: z.string().optional(),
});

export const BULK_INVITATION_REQUEST_SCHEMAS = {
  "POST /v1/tenants/{tenantId}/bulk-invitations/staff": StaffBody,
  "POST /v1/tenants/{tenantId}/bulk-invitations/guardians": GuardianBody,
  "POST /v1/tenants/{tenantId}/bulk-student-accounts": LoginBody,
} as const;

const INVITE = "identity.accounts.manage" as const;
const OFFICE = "resource.learner.write" as const;

/** Test hook: the pause between two real e-mails (the default is what Resend's 2 a second needs). */
let emailGapMs = EMAIL_GAP_MS;
export function setBulkEmailGapMs(ms: number | null): void {
  emailGapMs = ms ?? EMAIL_GAP_MS;
}
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

type Delivery = "sent" | "failed" | "not_configured";

/**
 * E-mail the people whose invitation was just made, one at a time with a pause (Resend allows 2 a second for the account). With
 * e-mail off (no real notifier) nothing is sent and the caller gets each token once, as the single routes do. A send that
 * fails never returns its token: the invitation exists, and the office sends it again (mode `resend`).
 */
async function deliver(results: BulkInviteResult[], message: (r: BulkInviteResult) => AccountMessage): Promise<Map<string, Delivery>> {
  const notifier = getAccountNotifier();
  const out = new Map<string, Delivery>();
  let first = true;
  for (const r of results) {
    if (r.outcome !== "created" || !r.token || !r.email) continue;
    if (!notifier.configured) {
      out.set(r.id, "not_configured");
      continue;
    }
    if (!first) await sleep(emailGapMs);
    first = false;
    let sent: string = "failed";
    try {
      sent = await notifier.send(message(r));
    } catch {
      sent = "failed";
    }
    out.set(r.id, sent === "sent" ? "sent" : "failed");
  }
  return out;
}

function countsOf(outcomes: string[]) {
  const c = { requested: outcomes.length, created: 0, already_invited: 0, already_has_account: 0, not_invited: 0, refused: 0, not_found: 0 };
  for (const o of outcomes) c[o as Exclude<keyof typeof c, "requested">] += 1;
  return c;
}

function inviteView(results: BulkInviteResult[], delivery: Map<string, Delivery>) {
  return results.map((r) => {
    const d = delivery.get(r.id);
    return {
      person_id: r.id,
      outcome: r.outcome,
      ...(r.reason ? { reason: r.reason } : {}),
      ...(r.outcome === "created" && r.invitationId && r.expiresAt && d
        ? { invitation: { id: r.invitationId, expires_at: r.expiresAt.toISOString(), delivery: d, ...(d === "not_configured" ? { token: r.token } : {}) } }
        : {}),
    };
  });
}

/** ONE event per batch: the kind, the mode and counts. No person, address, token or password. */
async function auditBatch(tx: Tx, auth: RequestAuth, ip: string | null, kind: PeopleKind, mode: string, counts: Record<string, number>): Promise<void> {
  await recordSecurityEvent(tx, {
    eventType: "account.invitations.bulk",
    actorUserId: auth.user.id,
    tenantId: tx.tenantId,
    detail: { kind, mode, ...counts },
    ip,
  });
}

export async function registerBulkInvitationRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  const sendCounts = (results: BulkInviteResult[], delivery: Map<string, Delivery>) => {
    const d = [...delivery.values()];
    return { ...countsOf(results.map((r) => r.outcome)), sent: d.filter((x) => x === "sent").length, failed: d.filter((x) => x === "failed").length };
  };

  app.post("/v1/tenants/:tenantId/bulk-invitations/staff", async (request) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(StaffBody, request.body, `1 to ${BULK_INVITE_MAX} staff ids are required`);
    const mode = body.mode ?? "invite";
    const results = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, INVITE, { ip, deferAudit: true });
      await spendBulkTokens(tx, "email", params.tenantId, body.staff_ids.length);
      const rows = await bulkInviteStaff(tx, { tenantId: params.tenantId, staffIds: body.staff_ids, resend: mode === "resend" });
      await auditBatch(tx, auth, ip, "staff", mode, countsOf(rows.map((r) => r.outcome)));
      return rows;
    });
    const delivery = await deliver(results, (r) => ({ kind: "invitation", email: r.email!, token: r.token!, tenantId: params.tenantId }));
    return { mode, counts: sendCounts(results, delivery), results: inviteView(results, delivery) };
  });

  app.post("/v1/tenants/:tenantId/bulk-invitations/guardians", async (request) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(GuardianBody, request.body, `1 to ${BULK_INVITE_MAX} guardians are required`);
    const mode = body.mode ?? "invite";
    const results = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, INVITE, { ip, deferAudit: true });
      await spendBulkTokens(tx, "email", params.tenantId, body.guardians.length);
      const rows = await bulkInviteGuardians(tx, {
        tenantId: params.tenantId,
        guardians: body.guardians.map((g) => ({ guardianId: g.guardian_id, learnerId: g.learner_id ?? null })),
        resend: mode === "resend",
      });
      await auditBatch(tx, auth, ip, "guardians", mode, countsOf(rows.map((r) => r.outcome)));
      return rows;
    });
    const delivery = await deliver(results, (r) => ({ kind: "guardian_invitation", email: r.email!, token: r.token!, tenantId: params.tenantId }));
    // The delivery status is what the "who has not signed in yet" read shows (sent / failed). Not recorded with e-mail off.
    const recorded = results.filter((r) => r.invitationId && (delivery.get(r.id) === "sent" || delivery.get(r.id) === "failed"));
    if (recorded.length > 0) {
      await inTenant(app, pool, request, params.tenantId, async ({ tx }) => {
        for (const r of recorded) await recordGuardianDelivery(tx, { tenantId: params.tenantId, invitationId: r.invitationId!, status: delivery.get(r.id) as "sent" | "failed" });
      });
    }
    return { mode, counts: sendCounts(results, delivery), results: inviteView(results, delivery) };
  });

  // No Idempotency-Key replay on purpose (as for one learner login): a replay would have to repeat the one-time passwords.
  app.post("/v1/tenants/:tenantId/bulk-student-accounts", async (request, reply) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(LoginBody, request.body, `1 to ${BULK_LOGIN_MAX} learner ids are required`);
    // 1. Authorise and spend the rate-limit tokens BEFORE any hashing, so a caller who may not do this costs nothing but this.
    await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, OFFICE, { ip, deferAudit: true });
      await spendBulkTokens(tx, "logins", params.tenantId, body.learner_ids.length);
    });
    // 2. The Argon2id hashes, with no database connection held.
    const prepared = await prepareLearnerLogins(body.learner_ids);
    // 3. The logins and the one audit event, in one transaction.
    const results = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, OFFICE, { ip, deferAudit: true });
      const rows = await bulkCreateLearnerLogins(tx, { tenantId: params.tenantId, prepared });
      await auditBatch(tx, auth, ip, "learners", "create", countsOf(rows.map((r) => r.outcome)));
      return rows;
    });
    reply.header("cache-control", "no-store");
    return {
      counts: countsOf(results.map((r) => r.outcome)),
      results: results.map((r) => ({
        person_id: r.learnerId,
        outcome: r.outcome,
        ...(r.reason ? { reason: r.reason } : {}),
        ...(r.outcome === "created" ? { login_id: r.loginId, one_time_password: r.oneTimePassword } : {}),
      })),
    };
  });

  // Bulk learner password reset: requires resource.learner.write + recent re-authentication.
  // One-time passwords are returned once with Cache-Control: no-store and never logged.
  // Each learner is its own transaction: the database function raises for a learner with no login, and a raised error
  // poisons a transaction (`Tx` refuses SAVEPOINT), so one such learner would otherwise take every other reset with it.
  app.post("/v1/tenants/:tenantId/bulk-student-accounts/reset-passwords", async (request, reply) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(LoginBody, request.body, `1 to ${BULK_LOGIN_MAX} learner ids are required`);
    // 1. Authorise, check the recent sign-in and spend the rate-limit tokens before any hashing.
    await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, OFFICE, { ip, deferAudit: true });
      await assertRecentAuth(tx, app.appConfig, auth.session.id);
      await spendBulkTokens(tx, "logins", params.tenantId, body.learner_ids.length);
    });
    // 2. One transaction per learner, so a refusal for one never undoes or blocks the others.
    const out: Array<{
      person_id: string;
      outcome: "reset" | "not_found" | "refused";
      reason?: string;
      login_id?: string;
      one_time_password?: string;
    }> = [];
    for (const learnerId of body.learner_ids) {
      try {
        const reset = await inTenant(app, pool, request, params.tenantId, ({ tx }) => resetStudentPassword(tx, { tenantId: params.tenantId, learnerId }));
        out.push({ person_id: learnerId, outcome: "reset", login_id: reset.login_id, one_time_password: reset.one_time_password });
      } catch (err) {
        // Only an error the API itself raised carries a message safe to show; anything else is not echoed.
        const known = err instanceof AppError && err.statusCode < 500;
        out.push({
          person_id: learnerId,
          outcome: known && err.statusCode === 404 ? "not_found" : "refused",
          reason: known ? err.message : "Could not reset password",
        });
      }
    }
    // 3. The one audit event for the batch (each reset also has its own, written by the database function).
    const counts = {
      requested: out.length,
      reset: out.filter((x) => x.outcome === "reset").length,
      not_found: out.filter((x) => x.outcome === "not_found").length,
      refused: out.filter((x) => x.outcome === "refused").length,
    };
    await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await auditBatch(tx, auth, ip, "learners", "reset_passwords", counts);
    });
    reply.header("cache-control", "no-store");
    return { counts, results: out };
  });

  // Bulk invitations for phone-only guardians. The link is TEXTED to each guardian's phone (one `sendSms` call for the batch, docs/SMS.md);
  // a guardian whose text went gets no code back (the texted link is the proof that the phone is theirs), every other one gets the one-time
  // code exactly as before, with the reason the text did not go.
  // Each guardian is its own transaction, for the reason given at the password reset above: the database function raises for
  // a guardian who already has a login, and one raised error would otherwise undo or block the rest of the batch.
  app.post("/v1/tenants/:tenantId/bulk-invitations/guardians-phone", async (request, reply) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(GuardianBody, request.body, `1 to ${BULK_INVITE_MAX} guardians are required`);
    const actorId = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, INVITE, { ip, deferAudit: true });
      await spendBulkTokens(tx, "email", params.tenantId, body.guardians.length);
      return auth.user.id;
    });
    type PhoneResult = {
      person_id: string;
      outcome: "created" | "refused" | "not_found";
      reason?: string;
      phone?: string | null;
      invitation?:
        | { id: string; expires_at: string; delivery: "manual_sms_code"; token: string; sms_reason: PhoneInviteReason }
        | { id: string; expires_at: string; delivery: "sms_sent"; phone_hint: string | null };
    };
    const results: PhoneResult[] = [];
    const toText: PhoneInviteToText[] = [];
    const resultOf = new Map<string, PhoneResult>();
    for (const item of body.guardians) {
      try {
        results.push(
          await inTenant(app, pool, request, params.tenantId, async ({ tx }): Promise<PhoneResult> => {
            // The learner is the one named, or the guardian's oldest active link; only a live link to a learner who is not
            // archived counts, which is what the database function requires (it raises otherwise).
            const gRes = await tx.query<{ id: string; phone: string | null; learner_id: string | null }>(
              `SELECT g.id, g.phone,
                      (SELECT gl.learner_id
                         FROM guardian_links gl
                         JOIN learners le ON le.id = gl.learner_id AND le.tenant_id = gl.tenant_id
                        WHERE gl.tenant_id = g.tenant_id AND gl.guardian_id = g.id AND gl.archived_at IS NULL
                          AND le.archived_at IS NULL
                          AND ($3::uuid IS NULL OR gl.learner_id = $3::uuid)
                        ORDER BY gl.created_at ASC, gl.id ASC LIMIT 1) AS learner_id
                 FROM guardians g
                WHERE g.tenant_id = $1 AND g.id = $2 AND g.archived_at IS NULL AND g.active`,
              [params.tenantId, item.guardian_id, item.learner_id ?? null],
            );
            const g = gRes.rows[0];
            if (!g) return { person_id: item.guardian_id, outcome: "not_found", reason: "Guardian not found" };
            if (!g.phone || g.phone.replace(/\D/g, "") === "") return { person_id: item.guardian_id, outcome: "refused", reason: "Guardian has no phone number on file" };
            if (!g.learner_id) return { person_id: item.guardian_id, outcome: "refused", reason: "Guardian is not linked to an active learner" };
            const created = await createGuardianInvitation(tx, { tenantId: params.tenantId, guardianId: g.id, learnerId: g.learner_id, method: "sms" });
            toText.push({ invitationId: created.invitationId, guardianId: g.id, phone: g.phone, token: created.token, expiresAt: created.expiresAt });
            return {
              person_id: g.id,
              outcome: "created",
              phone: g.phone,
              invitation: { id: created.invitationId, expires_at: created.expiresAt.toISOString(), delivery: "manual_sms_code", token: created.token, sms_reason: "not_configured" },
            };
          }),
        );
        const last = results[results.length - 1]!;
        if (last.invitation) resultOf.set(last.invitation.id, last);
      } catch (err) {
        // Only an error the API itself raised carries a message safe to show; anything else is not echoed.
        results.push({
          person_id: item.guardian_id,
          outcome: "refused",
          reason: err instanceof AppError && err.statusCode < 500 ? err.message : "Could not create invitation",
        });
      }
    }
    // One text call for the whole batch, after every invitation is committed (a text is never sent for an invitation that rolled back).
    const texted = await textGuardianInvitations(pool, { tenantId: params.tenantId, userId: actorId, appEnv: app.appConfig.appEnv, invites: toText });
    const delivered: Array<{ id: string; status: "sent" | "failed" }> = [];
    for (const i of toText) {
      const reason = texted.get(i.invitationId) ?? null;
      const r = resultOf.get(i.invitationId);
      if (!r?.invitation || r.invitation.delivery !== "manual_sms_code") continue;
      if (reason === null) {
        // Celcom accepted the text: the code stays out of the answer.
        r.invitation = { id: i.invitationId, expires_at: i.expiresAt.toISOString(), delivery: "sms_sent", phone_hint: phoneHint(i.phone) };
        delivered.push({ id: i.invitationId, status: "sent" });
      } else {
        r.invitation.sms_reason = reason;
        if (reason === "failed") delivered.push({ id: i.invitationId, status: "failed" });
      }
    }
    if (delivered.length > 0) {
      // What the "who has not signed in yet" read shows, and what lets a phone invitation make an account (migration 202).
      await inTenant(app, pool, request, params.tenantId, async ({ tx }) => {
        for (const d of delivered) await recordGuardianDelivery(tx, { tenantId: params.tenantId, invitationId: d.id, status: d.status });
      });
    }
    const counts = {
      requested: results.length,
      created: results.filter((x) => x.outcome === "created").length,
      refused: results.filter((x) => x.outcome === "refused").length,
      not_found: results.filter((x) => x.outcome === "not_found").length,
    };
    const textedCount = delivered.filter((d) => d.status === "sent").length;
    await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await auditBatch(tx, auth, ip, "guardians", "phone_invite", { ...counts, texted: textedCount });
    });
    reply.header("cache-control", "no-store");
    return { counts, texted: textedCount, results };
  });

  // ------------------------------------------------------------------ who has not signed in yet
  const READ_FOR: Record<PeopleKind, { first: "identity.accounts.manage" | "resource.learner.write"; second: "resource.staff.read" | "resource.guardian.read" | "resource.learner.read" }> = {
    staff: { first: INVITE, second: "resource.staff.read" },
    guardians: { first: INVITE, second: "resource.guardian.read" },
    learners: { first: OFFICE, second: "resource.learner.read" },
  };
  for (const kind of ["staff", "guardians", "learners"] as const) {
    app.get(`/v1/tenants/:tenantId/sign-in-status/${kind}`, async (request) => {
      const params = request.params as { tenantId: string };
      const q = parseOrThrow(StatusQuery, request.query ?? {}, "invalid filter");
      const page = parsePage({ limit: q.limit, cursor: q.cursor });
      return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
        await requirePermission(tx, auth.authz, READ_FOR[kind].first, { ip, deferAudit: true });
        await requirePermission(tx, auth.authz, READ_FOR[kind].second, { ip, deferAudit: true });
        const counts = await signInCounts(tx, { tenantId: params.tenantId, kind });
        const list = await signInPeople(tx, { tenantId: params.tenantId, kind, filter: (q.state as SignInFilter | undefined) ?? null, page });
        return { kind, counts, items: list.items, page: list.page };
      });
    });
  }
}
