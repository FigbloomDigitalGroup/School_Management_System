import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { loginEmailString, uuidString } from "../schemas.js";
import type { AppConfig } from "../../config.js";
import type { AppPool } from "../../db/pool.js";
import { withIdentityAccess, withIdentityUserScope } from "../../db/identityAccess.js";
import { AppError } from "../errors.js";
import { buildAuthzContext } from "../../modules/rbac/authorize.js";
import { clientIp } from "../clientIp.js";
import { assertRecentAuth } from "../../modules/auth/reauth.js";
import { challengeMfa, disableTotp, enrollTotp, regenerateRecoveryCodes, verifyAndActivateTotp } from "../../modules/auth/mfa.js";
import { guardMfaAttempt, loadMfaState, mfaAsked, recordMfaFailure } from "../../modules/auth/mfaPolicy.js";
import type { IdentityDb } from "../../db/sql.js";
import {
  buildFigbloomSignOutUrl,
  isCognitoConfigured,
} from "../../modules/auth/figbloomCognito.js";
import {
  changePassword,
  deleteOwnAccount,
  loginWithEmail,
  loginWithLoginId,
  logout,
  selectTenant,
  updateOwnProfile,
} from "../../modules/auth/service.js";
import {
  AUTH_ME_MEMBERSHIP_HARD_CAP,
  listMembershipsForUser,
} from "../../modules/tenancy/context.js";
import { assertPasswordChangeNotRequired, requireSessionAuth } from "../middleware/authContext.js";
import { parseOrThrow } from "../validation.js";
import { stampReauthenticated } from "../../modules/auth/reauth.js";
import { verifyReauthPassword } from "../../modules/auth/service.js";
import { listUserSessions, revokeOwnSession } from "../../modules/auth/session.js";
import { assertUuid } from "../routeKit.js";
import { conflict, notFound } from "../errors.js";

const ClientDescriptorSchema = z.strictObject({
  kind: z.enum(["web", "device"]),
  label: z.string().trim().min(1).max(120).optional(),
});

// Bounded inputs: nothing oversized reaches the rate limiter, the DB or scrypt (AUD-13).
const EmailLoginSchema = z.object({
  email: loginEmailString,
  password: z.string().min(1).max(256),
  client: ClientDescriptorSchema.optional(),
});

const LoginIdSchema = z.object({
  tenantId: uuidString,
  loginId: z.string().min(1).max(32),
  password: z.string().min(1).max(256),
  client: ClientDescriptorSchema.optional(),
});

const SelectTenantSchema = z.object({
  tenantId: uuidString,
});

const ReauthSchema = z.strictObject({ password: z.string().min(1).max(256) });

const MfaTotpCodeBody = z.strictObject({ code: z.string().regex(/^\d{6}$/) });
const MfaChallengeBody = z.strictObject({
  code: z.string().regex(/^\d{6}$/).optional(),
  recovery_code: z.string().min(6).max(64).optional(),
});
const MfaAdminResetBody = z.strictObject({
  user_id: uuidString,
  reason: z.string().min(5).max(500),
});

export const MFA_REQUEST_SCHEMAS = {
  "POST /v1/auth/mfa/totp/verify": MfaTotpCodeBody,
  "POST /v1/auth/mfa/challenge": MfaChallengeBody,
  "POST /v1/auth/mfa/recovery-codes/regenerate": MfaTotpCodeBody,
  "POST /v1/auth/mfa/admin-reset": MfaAdminResetBody,
  "POST /v1/auth/mfa/disable": MfaTotpCodeBody,
} as const;

const ChangePasswordSchema = z.object({
  currentPassword: z.string().min(1).max(256),
  newPassword: z.string().min(1).max(256),
});

const PatchMeSchema = z.strictObject({
  full_name: z.string().trim().min(1).max(160).optional(),
  phone: z.string().trim().max(40).nullable().optional(),
  second_phone: z.string().trim().max(40).nullable().optional(),
  avatar_object_id: uuidString.nullable().optional(),
});

const DeleteMeSchema = z.strictObject({
  confirmation: z.literal("DELETE"),
  reason: z.string().trim().max(500).optional(),
});

export async function registerAuthRoutes(
  app: FastifyInstance,
  pool: AppPool,
  config: AppConfig,
): Promise<void> {
  app.post("/v1/auth/login/email", async (request, reply) => {
    const parsed = parseOrThrow(EmailLoginSchema, request.body, "Invalid email login payload");
    const result = await loginWithEmail(pool, config, {
      ...parsed,
      ip: clientIp(request),
      userAgent: request.headers["user-agent"] ?? null,
    });
    return reply.send({
      token: result.token,
      expiresAt: result.session.expires_at,
      user: result.user,
      activeTenantId: result.session.active_tenant_id,
      sessionKind: result.session.kind ?? "web",
    });
  });

  app.post("/v1/auth/login/login-id", async (request, reply) => {
    const parsed = parseOrThrow(LoginIdSchema, request.body, "Invalid login-id payload");
    const result = await loginWithLoginId(pool, config, {
      ...parsed,
      ip: clientIp(request),
      userAgent: request.headers["user-agent"] ?? null,
    });
    return reply.send({
      token: result.token,
      expiresAt: result.session.expires_at,
      user: result.user,
      activeTenantId: result.session.active_tenant_id,
      sessionKind: result.session.kind ?? "web",
    });
  });

  app.post("/v1/auth/logout", async (request, reply) => {
    const authMethod = await withIdentityAccess(
      pool,
      async (db) => {
        const auth = await requireSessionAuth(db, request);
        let method = "password";
        try {
          const ctxRes = await db.query<{ ctx: { auth_method?: string } }>(
            `SELECT public.auth_figbloom_session_context($1::uuid, $2::uuid, NULL::uuid) AS ctx`,
            [auth.user.id, auth.session.id],
          );
          if (ctxRes.rows[0]?.ctx?.auth_method) method = ctxRes.rows[0].ctx.auth_method;
        } catch {
          // Graceful fallback during rolling deployments prior to migration 169.
        }
        await logout(db, config, auth.session, clientIp(request));
        return method;
      },
      { acquireTimeoutMs: config.poolAcquireTimeoutMs },
    );
    return reply.send({
      ok: true,
      figbloomSignOutUrl: buildFigbloomSignOutUrl(config, authMethod),
    });
  });

  app.get("/v1/auth/me", async (request) => {
    const { auth, idleTimeoutSeconds, sessionKind, deviceLabel } = await withIdentityAccess(
      pool,
      async (db) => {
        const a = await requireSessionAuth(db, request);
        const sessions = await listUserSessions(db, a.user.id);
        const current = sessions.find((s) => s.id === a.session.id);
        const kind = current?.kind === "device" ? "device" : "web";
        const idleRes = await db.query<{ idle_seconds: number }>(
          `SELECT public.auth_session_idle_seconds_for_kind($1::uuid, $2::text) AS idle_seconds`,
          [a.user.id, kind],
        );
        return {
          auth: a,
          idleTimeoutSeconds: Number(idleRes.rows[0]?.idle_seconds ?? 900),
          sessionKind: kind,
          deviceLabel: current?.device_label ?? null,
        };
      },
      { acquireTimeoutMs: config.poolAcquireTimeoutMs },
    );
    const memberships = await withIdentityUserScope(
      pool,
      auth.user.id,
      (db) => listMembershipsForUser(db, auth.user.id),
      { acquireTimeoutMs: config.poolAcquireTimeoutMs },
    );
    // FIG-1621 / N-4: never silently omit authorised memberships. Return the full
    // ordered set up to AUTH_ME_MEMBERSHIP_HARD_CAP; overflow is an explicit conflict,
    // not a truncated 200. Tie-breaker is membership id (ORDER BY created_at, id).
    if (memberships.length > AUTH_ME_MEMBERSHIP_HARD_CAP) {
      throw conflict(
        `Membership count exceeds the supported /auth/me bound of ${AUTH_ME_MEMBERSHIP_HARD_CAP}`,
      );
    }
    // Authorization context is best-effort here: if the session's school is no
    // longer usable (membership archived, school suspended) the caller still
    // learns who they are and what they can switch to (AUD-06).
    let authz: Awaited<ReturnType<typeof buildAuthzContext>> | null = null;
    try {
      authz = await withIdentityUserScope(
        pool,
        auth.user.id,
        (db) =>
          buildAuthzContext(db, {
            userId: auth.user.id,
            tenantId: auth.session.active_tenant_id,
          }),
        { acquireTimeoutMs: config.poolAcquireTimeoutMs },
      );
    } catch (err) {
      if (!(err instanceof AppError)) throw err;
    }
    let figbloomCtx: {
      auth_method?: string;
      identity_sub?: string | null;
      platform_tenant_id?: string | null;
    } = {};
    try {
      const fbRes = await withIdentityUserScope(
        pool,
        auth.user.id,
        (db) =>
          db.query<{ ctx: typeof figbloomCtx }>(
            `SELECT public.auth_figbloom_session_context($1::uuid, $2::uuid, $3::uuid) AS ctx`,
            [auth.user.id, auth.session.id, authz?.tenantId ?? null],
          ),
        { acquireTimeoutMs: config.poolAcquireTimeoutMs },
      );
      figbloomCtx = fbRes.rows[0]?.ctx ?? {};
    } catch {
      figbloomCtx = {};
    }
    return {
      user: auth.user,
      session: {
        id: auth.session.id,
        activeTenantId: authz?.tenantId ?? null,
        expiresAt: auth.session.expires_at,
        idleTimeoutSeconds,
        lastSeenAt: auth.session.last_seen_at ?? null,
        kind: sessionKind,
        deviceLabel,
      },
      memberships: memberships.map((m) => ({
        tenantId: m.tenant_id,
        role: m.role,
        loginId: m.login_id,
        tenantStatus: m.tenant_status,
      })),
      membershipsComplete: true,
      authz: authz
        ? { role: authz.role, tenantId: authz.tenantId, isSuperAdmin: authz.isSuperAdmin }
        : null,
      figbloom: {
        barEnabled: config.figbloomBarEnabled,
        portalUrl: config.figbloomPortalUrl,
        cognitoSignIn: config.cognitoSignInEnabled && isCognitoConfigured(config),
        autoSignIn: config.figbloomAutoSignInEnabled && isCognitoConfigured(config),
        userSub: figbloomCtx.identity_sub ?? null,
        authMethod: figbloomCtx.auth_method === "cognito" ? "cognito" : "password",
        platformTenantId: figbloomCtx.platform_tenant_id ?? null,
      },
    };
  });

  app.patch("/v1/auth/me", async (request) => {
    const body = parseOrThrow(PatchMeSchema, request.body, "Invalid profile update payload");
    const auth = await withIdentityAccess(
      pool,
      async (db) => {
        const a = await requireSessionAuth(db, request);
        assertPasswordChangeNotRequired(a.user, request);
        return a;
      },
      { acquireTimeoutMs: config.poolAcquireTimeoutMs },
    );
    // User-scoped (app.user_id only), so the driver check can read the caller's own membership row (self-read policy).
    const updated = await withIdentityUserScope(
      pool,
      auth.user.id,
      (db) =>
        updateOwnProfile(db, {
          userId: auth.user.id,
          sessionId: auth.session.id,
          activeTenantId: auth.session.active_tenant_id,
          fullName: body.full_name,
          phone: body.phone,
          secondPhone: body.second_phone,
          avatarObjectId: body.avatar_object_id,
          ip: clientIp(request),
        }),
      { acquireTimeoutMs: config.poolAcquireTimeoutMs },
    );
    return { user: updated };
  });

  app.post("/v1/auth/me/delete", async (request) => {
    const body = parseOrThrow(DeleteMeSchema, request.body, "Type DELETE to confirm account deletion");
    const auth = await withIdentityAccess(
      pool,
      (db) => requireSessionAuth(db, request),
      { acquireTimeoutMs: config.poolAcquireTimeoutMs },
    );
    return withIdentityUserScope(
      pool,
      auth.user.id,
      (db) =>
        deleteOwnAccount(db, config, {
          sessionId: auth.session.id,
          userId: auth.user.id,
          reason: body.reason,
          ip: clientIp(request),
        }),
      { acquireTimeoutMs: config.poolAcquireTimeoutMs },
    );
  });

  app.post("/v1/auth/select-tenant", async (request, reply) => {
    const auth = await withIdentityAccess(
      pool,
      (db) => requireSessionAuth(db, request),
      { acquireTimeoutMs: config.poolAcquireTimeoutMs },
    );
    assertPasswordChangeNotRequired(auth.user, request);
    const parsed = parseOrThrow(SelectTenantSchema, request.body, "tenantId is required");
    const session = await selectTenant(
      pool,
      config,
      auth.session,
      parsed.tenantId,
      clientIp(request),
    );
    return reply.send({
      activeTenantId: session.active_tenant_id,
      activeOrganizationId: session.active_organization_id,
    });
  });

  // Sensitive-action re-authentication (migration 077): confirm the password to open a short window in which administrator
  // resets, deactivation, financial and unmatched-callback resolutions and similar actions are accepted.
  app.post("/v1/auth/reauth", async (request) => {
    const auth = await withIdentityAccess(pool, (db) => requireSessionAuth(db, request), { acquireTimeoutMs: config.poolAcquireTimeoutMs });
    const parsed = parseOrThrow(ReauthSchema, request.body, "password is required");
    await withIdentityAccess(
      pool,
      (db) => verifyReauthPassword(db, config, { userId: auth.user.id, password: parsed.password, ip: clientIp(request) }),
      { acquireTimeoutMs: config.poolAcquireTimeoutMs },
    );
    await withIdentityUserScope(pool, auth.user.id, (db) => stampReauthenticated(db, auth.session.id), { acquireTimeoutMs: config.poolAcquireTimeoutMs });
    return { ok: true, valid_for_seconds: config.sensitiveReauthWindowSeconds };
  });

  app.post("/v1/auth/password/change", async (request, reply) => {
    const auth = await withIdentityAccess(
      pool,
      (db) => requireSessionAuth(db, request),
      { acquireTimeoutMs: config.poolAcquireTimeoutMs },
    );
    const parsed = parseOrThrow(
      ChangePasswordSchema,
      request.body,
      "currentPassword and newPassword are required",
    );
    const user = await withIdentityAccess(
      pool,
      (db) =>
        changePassword(db, config, {
          session: auth.session,
          currentPassword: parsed.currentPassword,
          newPassword: parsed.newPassword,
          ip: clientIp(request),
        }),
      { acquireTimeoutMs: config.poolAcquireTimeoutMs },
    );
    return reply.send({
      ok: true,
      user: {
        id: user.id,
        full_name: user.full_name,
        email: user.email,
        must_change_password: user.must_change_password,
        platform_role: user.platform_role,
      },
    });
  });

  /**
   * Run one MFA attempt: throttle first (committed), run the attempt in its own transaction, and on a failed
   * code (401) persist the failure counter and audit event in a separate committed transaction.
   */
  async function mfaAttempt<T>(request: import("fastify").FastifyRequest, userId: string, method: string, fn: (db: IdentityDb) => Promise<T>): Promise<T> {
    await withIdentityUserScope(pool, userId, (db) => guardMfaAttempt(db, config, userId), { acquireTimeoutMs: config.poolAcquireTimeoutMs });
    try {
      return await withIdentityUserScope(pool, userId, fn, { acquireTimeoutMs: config.poolAcquireTimeoutMs });
    } catch (err) {
      if (err instanceof AppError && err.statusCode === 401) {
        await withIdentityUserScope(pool, userId, (db) => recordMfaFailure(db, userId, method, clientIp(request)), { acquireTimeoutMs: config.poolAcquireTimeoutMs });
      }
      throw err;
    }
  }

  app.get("/v1/auth/mfa/status", async (request) => {
    const auth = await withIdentityAccess(pool, (db) => requireSessionAuth(db, request), { acquireTimeoutMs: config.poolAcquireTimeoutMs });
    const state = await withIdentityAccess(pool, (db) => loadMfaState(db, config, auth.session.id, auth.user.id), { acquireTimeoutMs: config.poolAcquireTimeoutMs });
    return { ...state, enforcement: config.mfaEnforcement, next: mfaAsked(config, state) && !state.assured ? (state.enrolled ? "challenge" : "enroll") : "none" };
  });

  app.post("/v1/auth/mfa/recovery-codes/regenerate", async (request) => {
    const auth = await withIdentityAccess(pool, (db) => requireSessionAuth(db, request), { acquireTimeoutMs: config.poolAcquireTimeoutMs });
    const body = parseOrThrow(z.strictObject({ code: z.string().regex(/^\d{6}$/) }), request.body, "6-digit TOTP code is required");
    return mfaAttempt(request, auth.user.id, "totp", async (db) => {
      await assertRecentAuth(db, config, auth.session.id);
      return regenerateRecoveryCodes(db, config, { userId: auth.user.id, code: body.code, ip: clientIp(request) });
    });
  });

  app.post("/v1/auth/mfa/admin-reset", async (request) => {
    const auth = await withIdentityAccess(pool, (db) => requireSessionAuth(db, request), { acquireTimeoutMs: config.poolAcquireTimeoutMs });
    const body = parseOrThrow(z.strictObject({ user_id: uuidString, reason: z.string().min(5).max(500) }), request.body, "user_id and reason are required");
    return withIdentityUserScope(
      pool,
      auth.user.id,
      async (db) => {
        await assertRecentAuth(db, config, auth.session.id);
        try {
          const r = await db.query<{ n: number }>(`SELECT public.mfa_admin_reset($1::uuid, $2::text) AS n`, [body.user_id, body.reason]);
          return { reset: true, factorsDisabled: r.rows[0]!.n };
        } catch (err) {
          const code = (err as { code?: string }).code;
          if (code === "42501") throw new AppError(403, "forbidden", "Not authorised to reset this account");
          if (code === "22023") throw new AppError(400, "validation_error", "A reason of 5-500 characters is required");
          throw err;
        }
      },
      { acquireTimeoutMs: config.poolAcquireTimeoutMs },
    );
  });

  app.post("/v1/auth/mfa/totp/enroll", async (request) => {
    const auth = await withIdentityAccess(
      pool,
      (db) => requireSessionAuth(db, request),
      { acquireTimeoutMs: config.poolAcquireTimeoutMs },
    );
    // Enrolment mints a secret and eight Argon2id-hashed recovery codes: it needs a recently confirmed password (a
    // stolen bearer token alone must not claim a privileged account's factor) and shares the MFA throttle.
    await withIdentityUserScope(pool, auth.user.id, (db) => guardMfaAttempt(db, config, auth.user.id, "enroll"), { acquireTimeoutMs: config.poolAcquireTimeoutMs });
    return withIdentityUserScope(
      pool,
      auth.user.id,
      async (db) => {
        await assertRecentAuth(db, config, auth.session.id);
        return enrollTotp(db, config, {
          userId: auth.user.id,
          accountLabel: auth.user.email ?? auth.user.id,
          ip: clientIp(request),
        });
      },
      { acquireTimeoutMs: config.poolAcquireTimeoutMs },
    );
  });

  app.post("/v1/auth/mfa/totp/verify", async (request) => {
    const auth = await withIdentityAccess(
      pool,
      (db) => requireSessionAuth(db, request),
      { acquireTimeoutMs: config.poolAcquireTimeoutMs },
    );
    const body = parseOrThrow(
      z.strictObject({ code: z.string().regex(/^\d{6}$/) }),
      request.body,
      "6-digit TOTP code is required",
    );
    return mfaAttempt(request, auth.user.id, "totp", (db) =>
      verifyAndActivateTotp(db, config, {
        userId: auth.user.id,
        sessionId: auth.session.id,
        code: body.code,
        ip: clientIp(request),
      }),
    );
  });

  app.post("/v1/auth/mfa/challenge", async (request) => {
    const auth = await withIdentityAccess(
      pool,
      (db) => requireSessionAuth(db, request),
      { acquireTimeoutMs: config.poolAcquireTimeoutMs },
    );
    const body = parseOrThrow(
      z.strictObject({
        code: z.string().regex(/^\d{6}$/).optional(),
        recovery_code: z.string().min(6).max(64).optional(),
      }),
      request.body,
      "code or recovery_code is required",
    );
    return mfaAttempt(request, auth.user.id, body.code ? "totp" : "recovery_code", (db) =>
      challengeMfa(db, config, {
        userId: auth.user.id,
        sessionId: auth.session.id,
        code: body.code,
        recoveryCode: body.recovery_code,
        ip: clientIp(request),
      }),
    );
  });

  app.post("/v1/auth/mfa/disable", async (request) => {
    const auth = await withIdentityAccess(
      pool,
      (db) => requireSessionAuth(db, request),
      { acquireTimeoutMs: config.poolAcquireTimeoutMs },
    );
    const body = parseOrThrow(
      z.strictObject({ code: z.string().regex(/^\d{6}$/) }),
      request.body,
      "6-digit TOTP code is required",
    );
    return mfaAttempt(request, auth.user.id, "totp", async (db) => {
      await assertRecentAuth(db, config, auth.session.id);
      return disableTotp(db, config, {
        userId: auth.user.id,
        code: body.code,
        ip: clientIp(request),
      });
    });
  });

  app.get("/v1/me/sessions", async (request) => {
    const { auth, rows } = await withIdentityAccess(
      pool,
      async (db) => {
        const a = await requireSessionAuth(db, request);
        const sessions = await listUserSessions(db, a.user.id);
        return { auth: a, rows: sessions };
      },
      { acquireTimeoutMs: config.poolAcquireTimeoutMs },
    );
    return {
      sessions: rows.map((row) => ({
        id: row.id,
        kind: row.kind,
        deviceLabel: row.device_label,
        createdAt: row.created_at,
        lastSeenAt: row.last_seen_at,
        expiresAt: row.expires_at,
        current: row.id === auth.session.id,
      })),
    };
  });

  app.delete("/v1/me/sessions/:sessionId", async (request) => {
    const { sessionId } = request.params as { sessionId: string };
    const revoked = await withIdentityAccess(
      pool,
      async (db) => {
        const a = await requireSessionAuth(db, request);
        assertUuid(sessionId, "sessionId");
        return revokeOwnSession(db, config, sessionId, a.user.id);
      },
      { acquireTimeoutMs: config.poolAcquireTimeoutMs },
    );
    if (!revoked) throw notFound("Session not found");
    return { ok: true };
  });
}
