import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppPool } from "../../db/pool.js";
import { withIdentityAccess, withIdentityUserScope } from "../../db/identityAccess.js";
import { consumeAuthToken } from "../../modules/auth/rateLimit.js";
import { rateLimitBucketForIp } from "../../modules/auth/rateLimitBuckets.js";
import { requirePermission } from "../../modules/rbac/authorize.js";
import {
  acceptInvitation,
  adminIssueReset,
  completePasswordReset,
  createInvitation,
  createPhoneInvitation,
  deactivateMembership,
  markInvitationTexted,
  provisionSchool,
  requestPasswordReset,
  revokeInvitation,
} from "../../modules/account/service.js";
import { assertRecentAuth } from "../../modules/auth/reauth.js";
import { getAccountNotifier } from "../../modules/account/notifier.js";
import { guardianInviteSmsAvailable, phoneHint } from "../../modules/account/guardianInvitationSms.js";
import { staffPhoneAccountMadeBy, textStaffInvitation, textStaffLoginId } from "../../modules/account/staffInvitationSms.js";
import { normaliseKenyaPhone } from "../../modules/sms/index.js";
import { clientIp } from "../clientIp.js";
import { conflict, forbidden, notFound, serviceUnavailable, unauthorized, validationError } from "../errors.js";
import { requireSessionAuth } from "../middleware/authContext.js";
import { assertUuid, inTenant } from "../routeKit.js";
import { parseOrThrow } from "../validation.js";

/**
 * Account lifecycle (acceptance programme 6.1): school provisioning (super administrator), staff invitations, invitation
 * acceptance, password recovery, administrator-issued resets and membership deactivation. There is NO public account creation:
 * every account is created by accepting an invitation issued by an authorised person. Tokens are returned ONCE, only to the
 * authorised issuer and only when no delivery provider is configured; they are never logged (the access log carries no bodies).
 */
const Email = z.string().min(3).max(254);
const Role = z.enum(["school_admin", "teacher", "staff", "driver"]);
const ProvisionBody = z.strictObject({
  organization_id: z.guid().optional(),
  organization_name: z.string().min(2).max(160).optional(),
  school_name: z.string().min(2).max(160),
  slug: z.string().regex(/^[a-z0-9][a-z0-9-]{2,35}$/),
  admin_email: Email,
  admin_name: z.string().min(1).max(160).optional(),
});
// An e-mail address, or (a driver only, migration 204) a phone number that the invitation link is texted to; `staff_id` names the staff
// record a phone invitation is made from, so that acceptance links exactly that record.
const InviteBody = z.strictObject({
  email: Email.optional(),
  phone: z.string().min(7).max(20).optional(),
  staff_id: z.guid().optional(),
  role: Role,
  full_name: z.string().min(1).max(160).optional(),
});
const AcceptBody = z.strictObject({ token: z.string().min(20).max(200), password: z.string().min(1).max(256), full_name: z.string().min(1).max(160).optional() });
const ResetRequestBody = z.strictObject({ email: Email });
const ResetCompleteBody = z.strictObject({ token: z.string().min(20).max(200), password: z.string().min(1).max(256) });

export const ACCOUNT_REQUEST_SCHEMAS = {
  "POST /v1/platform/schools": ProvisionBody,
  "POST /v1/tenants/{tenantId}/invitations": InviteBody,
  "POST /v1/invitations/accept": AcceptBody,
  "POST /v1/auth/password-reset/request": ResetRequestBody,
  "POST /v1/auth/password-reset/complete": ResetCompleteBody,
} as const;

export async function registerAccountRoutes(app: FastifyInstance, pool: AppPool): Promise<void> {
  const config = () => app.appConfig;
  const opts = () => ({ acquireTimeoutMs: config().poolAcquireTimeoutMs });

  app.post("/v1/platform/schools", async (request, reply) => {
    const body = parseOrThrow(ProvisionBody, request.body, "invalid school details");
    const out = await withIdentityAccess(pool, async (db) => {
      const { user, session } = await requireSessionAuth(db, request);
      return Object.assign({}, user, { sessionId: session.id });
    }, opts());
    const created = await withIdentityUserScope(
      pool,
      out.id,
      async (db) => {
        await assertRecentAuth(db, config(), out.sessionId);
        return provisionSchool(db, {
          organizationId: body.organization_id ?? null,
          organizationName: body.organization_name ?? null,
          schoolName: body.school_name,
          slug: body.slug,
          adminEmail: body.admin_email,
          adminName: body.admin_name ?? null,
        });
      },
      opts(),
    );
    const delivery = await getAccountNotifier().send({ kind: "invitation", email: body.admin_email.toLowerCase(), token: created.token, tenantId: created.tenantId });
    return reply.status(201).send({
      school: { tenant_id: created.tenantId, organization_id: created.organizationId },
      invitation: { id: created.invitationId, role: "school_admin", expires_at: created.expiresAt.toISOString(), delivery, ...(delivery === "not_configured" ? { token: created.token } : {}) },
    });
  });

  /**
   * A driver invited by phone (migration 204, docs/ACCOUNT-LIFECYCLE.md "Drivers invited by text"). The link is texted through Celcom;
   * only once Celcom accepted the text is the invitation recorded as texted (and only then can it make an account, and only then does it
   * replace an earlier one). Any other outcome revokes it and answers why, so nothing untexted is left open and no code is ever shown:
   * the texted link is the proof that the phone is theirs.
   */
  async function invitePhone(
    request: FastifyRequest,
    reply: FastifyReply,
    tenantId: string,
    input: { phone: string; staffId: string | null; fullName: string | null },
  ) {
    const phone = normaliseKenyaPhone(input.phone);
    const made = await inTenant(app, pool, request, tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "identity.accounts.manage", { ip, deferAudit: true });
      if (!phone) throw validationError("That is not a Kenyan mobile number");
      if (!(await guardianInviteSmsAvailable(tx, tenantId, config().appEnv))) {
        throw serviceUnavailable("Text messages are not set up on this system, so nobody can be invited by phone yet. Invite them by e-mail.");
      }
      const created = await createPhoneInvitation(tx, { tenantId, phone, role: "driver", fullName: input.fullName, staffId: input.staffId });
      return { created, userId: auth.user.id };
    });
    const { created } = made;
    const reason = await textStaffInvitation(pool, {
      tenantId,
      userId: made.userId,
      appEnv: config().appEnv,
      invite: { invitationId: created.invitationId, phone: phone!, token: created.token, expiresAt: created.expiresAt },
    }).catch(async (err: unknown) => {
      await inTenant(app, pool, request, tenantId, async ({ tx }) => revokeInvitation(tx, { tenantId, invitationId: created.invitationId })).catch(() => undefined);
      throw err;
    });
    // Recording it as texted is also what replaces the open invitation to this number or from this record ("send again"): a resend
    // whose text did not go never reaches this, so the link the driver already has keeps working.
    const texted =
      reason === null &&
      (await inTenant(app, pool, request, tenantId, async ({ tx }) => markInvitationTexted(tx, { tenantId, invitationId: created.invitationId })));
    if (!texted) {
      await inTenant(app, pool, request, tenantId, async ({ tx }) => revokeInvitation(tx, { tenantId, invitationId: created.invitationId })).catch(() => undefined);
      if (reason === null) throw conflict("Another invitation to this driver was sent at the same moment. That one stands.");
      if (reason === "refused_limit") throw conflict("This school has used all its text messages for this month, so the invitation was not sent.");
      if (reason === "invalid_number") throw validationError("That is not a Kenyan mobile number");
      if (reason === "not_configured") {
        throw serviceUnavailable("Text messages are not set up on this system, so nobody can be invited by phone yet. Invite them by e-mail.");
      }
      throw serviceUnavailable("The text could not be sent, so the invitation was cancelled. Try again in a few minutes.");
    }
    return reply.status(201).send({
      invitation: { id: created.invitationId, role: "driver", expires_at: created.expiresAt.toISOString(), delivery: "sms_sent", phone_hint: phoneHint(phone) },
    });
  }

  app.post("/v1/tenants/:tenantId/invitations", async (request, reply) => {
    const params = request.params as { tenantId: string };
    const body = parseOrThrow(InviteBody, request.body, "email and role are required");
    if (body.phone !== undefined || body.staff_id !== undefined) {
      if (body.email !== undefined || body.phone === undefined) throw validationError("Give either an e-mail address or a phone number");
      if (body.role !== "driver") throw validationError("Only a driver can be invited by phone number");
      return invitePhone(request, reply, params.tenantId, { phone: body.phone, staffId: body.staff_id ?? null, fullName: body.full_name ?? null });
    }
    const email = body.email;
    if (email === undefined) throw validationError("email and role are required");
    const created = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "identity.accounts.manage", { ip, deferAudit: true });
      if (body.role === "school_admin") await assertRecentAuth(tx, app.appConfig, auth.session.id);
      return createInvitation(tx, { tenantId: params.tenantId, email, role: body.role, fullName: body.full_name ?? null });
    });
    const delivery = await getAccountNotifier().send({ kind: "invitation", email: email.toLowerCase(), token: created.token, tenantId: params.tenantId });
    return reply.status(201).send({
      invitation: { id: created.invitationId, role: body.role, expires_at: created.expiresAt.toISOString(), delivery, ...(delivery === "not_configured" ? { token: created.token } : {}) },
    });
  });

  app.post("/v1/tenants/:tenantId/invitations/:invitationId/revoke", async (request) => {
    const params = request.params as { tenantId: string; invitationId: string };
    assertUuid(params.invitationId, "invitationId");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "identity.accounts.manage", { ip, deferAudit: true });
      await revokeInvitation(tx, { tenantId: params.tenantId, invitationId: params.invitationId });
      return { revoked: true };
    });
  });

  // Public. A NEW person sets a password; an EXISTING account must send its own bearer token (login_required otherwise).
  app.post("/v1/invitations/accept", async (request) => {
    const body = parseOrThrow(AcceptBody, request.body, "token and password are required");
    const ip = clientIp(request);
    return withIdentityAccess(
      pool,
      async (db) => {
        await consumeAuthToken(db, config(), rateLimitBucketForIp("invite_accept:ip", ip));
        let sessionUserId: string | null = null;
        if (request.headers.authorization) {
          try {
            sessionUserId = (await requireSessionAuth(db, request)).user.id;
          } catch {
            sessionUserId = null;
          }
        }
        const r = await acceptInvitation(db, { token: body.token, password: body.password, fullName: body.full_name ?? null, sessionUserId });
        if (r.outcome === "login_required") throw unauthorized("Sign in to the existing account to accept this invitation");
        // A texted driver invitation just made this person's account (migration 204): the page shows the DR- login ID and school code once.
        const phoneAccount = await staffPhoneAccountMadeBy(db, body.token);
        return { r, phoneAccount };
      },
      opts(),
    ).then(async ({ r, phoneAccount }) => {
      if (!phoneAccount) return { status: "accepted" as const, tenant_id: r.tenantId };
      // The login ID is texted to the invited number. No secret is in it, and a text that cannot go never undoes the account: the same
      // login ID is in this answer.
      const texted = await textStaffLoginId(pool, { made: phoneAccount, appEnv: config().appEnv });
      return { status: "accepted" as const, tenant_id: r.tenantId, login_id: phoneAccount.loginId, school_code: phoneAccount.schoolCode, login_id_texted: texted };
    });
  });

  // Public, enumeration-safe: always 202 with the same body; per-IP and per-address rate limits.
  app.post("/v1/auth/password-reset/request", async (request, reply) => {
    const body = parseOrThrow(ResetRequestBody, request.body, "email is required");
    const ip = clientIp(request);
    const issued = await withIdentityAccess(
      pool,
      async (db) => {
        await consumeAuthToken(db, config(), rateLimitBucketForIp("reset_request:ip", ip));
        await consumeAuthToken(db, config(), `reset_request:email:${body.email.trim().toLowerCase()}`);
        return requestPasswordReset(db, body.email);
      },
      opts(),
    );
    if (issued) await getAccountNotifier().send({ kind: "password_reset", email: issued.email, token: issued.token });
    return reply.status(202).send({ status: "accepted" });
  });

  app.post("/v1/auth/password-reset/complete", async (request) => {
    const body = parseOrThrow(ResetCompleteBody, request.body, "token and password are required");
    const ip = clientIp(request);
    await withIdentityAccess(
      pool,
      async (db) => {
        await consumeAuthToken(db, config(), rateLimitBucketForIp("reset_complete:ip", ip));
        await completePasswordReset(db, { token: body.token, password: body.password });
      },
      opts(),
    );
    return { status: "ok" };
  });

  app.post("/v1/tenants/:tenantId/members/:userId/password-reset", async (request, reply) => {
    const params = request.params as { tenantId: string; userId: string };
    assertUuid(params.userId, "userId");
    const issued = await inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "identity.accounts.manage", { ip, deferAudit: true });
      await assertRecentAuth(tx, app.appConfig, auth.session.id);
      return adminIssueReset(tx, { tenantId: params.tenantId, userId: params.userId });
    });
    if (!issued) throw notFound("Member not found");
    return reply.status(201).send({ reset: { expires_at: issued.expiresAt.toISOString(), delivery: "not_configured", token: issued.token } });
  });

  app.post("/v1/tenants/:tenantId/members/:userId/deactivate", async (request) => {
    const params = request.params as { tenantId: string; userId: string };
    assertUuid(params.userId, "userId");
    return inTenant(app, pool, request, params.tenantId, async ({ tx, auth, ip }) => {
      await requirePermission(tx, auth.authz, "identity.accounts.manage", { ip, deferAudit: true });
      await assertRecentAuth(tx, app.appConfig, auth.session.id);
      const ok = await deactivateMembership(tx, { tenantId: params.tenantId, userId: params.userId });
      if (!ok) throw notFound("Active member not found");
      return { deactivated: true };
    });
  });
}

void forbidden;
