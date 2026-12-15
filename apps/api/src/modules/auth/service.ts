import type { AppPool, Db } from "../../db/pool.js";
import type { IdentityDb } from "../../db/sql.js";
import { withIdentityAccess, withIdentityUserScope } from "../../db/identityAccess.js";
import type { AppConfig } from "../../config.js";
import { conflict, forbidden, notFound, unauthorized, validationError } from "../../http/errors.js";
import { hashPassword, passwordNeedsRehash, verifyPassword } from "../identity/password.js";
import { assertPasswordPolicy } from "../identity/passwordPolicy.js";
import { recordSecurityEvent } from "../audit/audit.js";
import { normalizeIp } from "../../http/ip.js";
import { loadMfaState, mfaRequired } from "./mfaPolicy.js";
import { consumeAuthToken } from "./rateLimit.js";
import { rateLimitBucketForIp } from "./rateLimitBuckets.js";
import { assertRecentAuth } from "./reauth.js";
import {
  createSession,
  revokeSession,
  setSessionTenant,
  type SessionClientDescriptor,
  type SessionRow,
} from "./session.js";
import { listMembershipsForUser } from "../tenancy/context.js";

export interface PublicUser {
  id: string;
  full_name: string;
  email: string | null;
  phone: string | null;
  second_phone: string | null;
  avatar_object_id: string | null;
  must_change_password: boolean;
  platform_role: string | null;
}

async function loadUser(db: Db, userId: string): Promise<PublicUser> {
  const result = await db.query<{
    id: string;
    full_name: string;
    email: string | null;
    phone: string | null;
    second_phone: string | null;
    avatar_object_id: string | null;
    must_change_password: boolean;
    status: string;
    platform_role: string | null;
  }>(
    `SELECT u.id, u.full_name, u.email, u.phone, u.second_phone, u.avatar_object_id,
            u.must_change_password, u.status,
            pr.role AS platform_role
     FROM users u
     LEFT JOIN platform_roles pr ON pr.user_id = u.id
     WHERE u.id = $1`,
    [userId],
  );
  const user = result.rows[0];
  if (!user || user.status !== "active") throw unauthorized("Invalid credentials");
  return {
    id: user.id,
    full_name: user.full_name,
    email: user.email,
    phone: user.phone ?? null,
    second_phone: user.second_phone ?? null,
    avatar_object_id: user.avatar_object_id ?? null,
    must_change_password: user.must_change_password,
    platform_role: user.platform_role,
  };
}

/**
 * AUD-04: verify against a throwaway hash when no usable account exists, so
 * "unknown account" costs the same scrypt time as "wrong password" and response
 * timing cannot be used to enumerate emails / login IDs.
 */
let decoyHash: Promise<string> | null = null;
async function burnVerify(password: string): Promise<void> {
  decoyHash ??= hashPassword("figbloom-decoy-credential");
  await verifyPassword(password, await decoyHash);
}

/**
 * Lazy migration (Argon2id): after a SUCCESSFUL verification against an old/weaker hash, store a fresh Argon2id hash with a
 * compare-and-swap on the exact hash that was verified (auth_rehash_password). A concurrent login or password change makes the
 * CAS change nothing; a failure here never blocks the login.
 */
async function migrateHashIfNeeded(db: Db, userId: string, password: string, storedHash: string): Promise<void> {
  if (!passwordNeedsRehash(storedHash)) return;
  try {
    const fresh = await hashPassword(password);
    await db.query(`SELECT public.auth_rehash_password($1::uuid, $2::text, $3::text)`, [userId, storedHash, fresh]);
  } catch {
    // best effort: the old hash stays valid and the next login retries
  }
}

async function failLogin(
  db: Db,
  detail: Record<string, unknown>,
  ip?: string | null,
): Promise<never> {
  await recordSecurityEvent(db, {
    eventType: "auth.login.failure",
    detail,
    ip: ip ?? null,
  });
  throw unauthorized("Invalid credentials");
}

export async function updateOwnProfile(
  // An identity handle opened by withIdentityUserScope (app.user_id set): the driver check below reads the caller's own
  // school_memberships row through the user-scoped self-read policy (AD-4), which the tenant-boundary test accepts only
  // on an identity handle.
  db: IdentityDb,
  input: {
    userId: string;
    /** The caller's session. The write names the account through it, never through a user id (migration 162). */
    sessionId: string;
    activeTenantId: string | null;
    fullName?: string;
    phone?: string | null;
    secondPhone?: string | null;
    avatarObjectId?: string | null;
    ip?: string | null;
  },
): Promise<PublicUser> {
  if (input.fullName !== undefined && input.activeTenantId) {
    const roleCheck = await db.query<{ role: string }>(
      `SELECT role FROM school_memberships WHERE user_id = $1 AND tenant_id = $2 AND archived_at IS NULL`,
      [input.userId, input.activeTenantId],
    );
    if (roleCheck.rows[0]?.role === "driver") {
      throw forbidden("Drivers cannot change their own display name; ask the school office.");
    }
  }

  // The only write path to users.full_name / phone / second_phone / avatar_object_id (migration 162): the runtime role
  // holds no UPDATE on users (R-02). One atomic database call that reads the account from the session, checks the values,
  // changes only the fields marked as set and writes the auth.profile.updated audit row (field names, never values).
  const setFullName = input.fullName !== undefined;
  const setPhone = input.phone !== undefined;
  const setSecondPhone = input.secondPhone !== undefined;
  const setAvatar = input.avatarObjectId !== undefined;

  if (setFullName || setPhone || setSecondPhone || setAvatar) {
    const changed = await db.query<{ changed: boolean }>(
      `SELECT public.auth_update_own_profile(
         $1::uuid, $2::boolean, $3::text, $4::boolean, $5::text, $6::boolean, $7::text, $8::boolean, $9::uuid, $10::inet
       ) AS changed`,
      [
        input.sessionId,
        setFullName,
        setFullName ? input.fullName!.trim() : null,
        setPhone,
        setPhone ? (input.phone?.trim() || null) : null,
        setSecondPhone,
        setSecondPhone ? (input.secondPhone?.trim() || null) : null,
        setAvatar,
        setAvatar ? input.avatarObjectId : null,
        normalizeIp(input.ip),
      ],
    );
    if (changed.rows[0]?.changed !== true) {
      // The session ended or the account was disabled in the meantime: nothing was written.
      throw unauthorized("Invalid session");
    }
  }

  return loadUser(db, input.userId);
}

export async function loginWithEmail(
  pool: AppPool,
  config: AppConfig,
  input: {
    email: string;
    password: string;
    ip?: string | null;
    userAgent?: string | null;
    client?: SessionClientDescriptor;
  },
): Promise<{ token: string; user: PublicUser; session: SessionRow }> {
  const email = input.email.trim().toLowerCase();
  if (!email || !input.password) throw validationError("Email and password are required");

  const userId = await withIdentityAccess(pool, async (db) => {
    // R2-03: IP bucket first so an exhausted IP limit never creates/consumes
    // an account bucket row for this attempt. R3-04: null IP → shared unknown bucket.
    await consumeAuthToken(db, config, rateLimitBucketForIp("login:ip", input.ip));
    await consumeAuthToken(db, config, `login:email:${email}`);

    // Credentials are read only through the exact-key definer function (migration 011).
    const result = await db.query<{ id: string; password_hash: string; status: string }>(
      `SELECT user_id AS id, password_hash, status FROM public.auth_credential_by_email($1)`,
      [email],
    );
    const row = result.rows[0];
    if (!row || row.status !== "active") {
      await burnVerify(input.password);
      return await failLogin(db, { method: "email", reason: "unknown_or_disabled" }, input.ip);
    }
    const ok = await verifyPassword(input.password, row.password_hash);
    if (!ok) {
      return await failLogin(db, { method: "email", reason: "bad_password", userId: row.id }, input.ip);
    }
    await migrateHashIfNeeded(db, row.id, input.password, row.password_hash);
    return row.id;
  });

  const memberships = await withIdentityUserScope(pool, userId, (db) =>
    listMembershipsForUser(db, userId),
  );
  const activeTenantId = memberships.length === 1 ? memberships[0]!.tenant_id : null;

  return withIdentityAccess(pool, async (db) => {
    const org = await db.query<{ organization_id: string }>(
      `SELECT organization_id FROM organization_memberships WHERE user_id = $1 LIMIT 1`,
      [userId],
    );
    const { token, session } = await createSession(db, config, {
      userId,
      activeTenantId,
      activeOrganizationId: org.rows[0]?.organization_id ?? null,
      userAgent: input.userAgent,
      ip: input.ip,
      client: input.client,
    });
    const user = await loadUser(db, userId);
    await recordSecurityEvent(db, {
      eventType: "auth.login.success",
      actorUserId: user.id,
      tenantId: activeTenantId,
      detail: { method: "email" },
      ip: input.ip ?? null,
    });
    return { token, user, session };
  });
}

export async function completeCognitoLogin(
  pool: AppPool,
  config: AppConfig,
  input: {
    userId: string;
    ip?: string | null;
    userAgent?: string | null;
  },
): Promise<{ token: string; user: PublicUser; session: SessionRow }> {
  const memberships = await withIdentityUserScope(pool, input.userId, (db) =>
    listMembershipsForUser(db, input.userId),
  );
  const activeTenantId = memberships.length === 1 ? memberships[0]!.tenant_id : null;

  return withIdentityAccess(pool, async (db) => {
    const org = await db.query<{ organization_id: string }>(
      `SELECT organization_id FROM organization_memberships WHERE user_id = $1 LIMIT 1`,
      [input.userId],
    );
    const { token, session } = await createSession(db, config, {
      userId: input.userId,
      activeTenantId,
      activeOrganizationId: org.rows[0]?.organization_id ?? null,
      userAgent: input.userAgent,
      ip: input.ip,
    });
    await db.query(`SELECT public.auth_mark_session_cognito($1::uuid, $2::uuid)`, [
      session.id,
      input.userId,
    ]);
    const user = await loadUser(db, input.userId);
    await recordSecurityEvent(db, {
      eventType: "auth.cognito.sign_in",
      actorUserId: user.id,
      tenantId: activeTenantId,
      detail: { method: "cognito" },
      ip: input.ip ?? null,
    });
    await recordSecurityEvent(db, {
      eventType: "auth.login.success",
      actorUserId: user.id,
      tenantId: activeTenantId,
      detail: { method: "cognito" },
      ip: input.ip ?? null,
    });
    return { token, user, session };
  });
}

export async function loginWithLoginId(
  pool: AppPool,
  config: AppConfig,
  input: {
    tenantId: string;
    loginId: string;
    password: string;
    ip?: string | null;
    userAgent?: string | null;
    client?: SessionClientDescriptor;
  },
): Promise<{ token: string; user: PublicUser; session: SessionRow }> {
  const loginId = input.loginId.trim().toUpperCase();
  if (!input.tenantId || !loginId || !input.password) {
    throw validationError("tenantId, loginId and password are required");
  }

  await withIdentityAccess(pool, async (db) => {
    // R2-03: IP bucket first (see loginWithEmail). R3-04: shared unknown bucket.
    await consumeAuthToken(db, config, rateLimitBucketForIp("login:ip", input.ip));
    await consumeAuthToken(db, config, `login:login_id:${input.tenantId}:${loginId}`);

    const tenant = await db.query<{ id: string; status: string }>(
      `SELECT id, status FROM tenants WHERE id = $1`,
      [input.tenantId],
    );
    if (!tenant.rows[0] || tenant.rows[0].status === "suspended") {
      await burnVerify(input.password);
      await failLogin(db, { method: "login_id", reason: "tenant_unavailable" }, input.ip);
    }
  });

  return withIdentityAccess(pool, async (db) => {
    // No tenant context is set for this lookup (F-C1). The exact-key definer function
    // joins memberships as the table owner and returns at most the one account for
    // (tenant, login id); the tenant is an argument, not an authorisation claim.
    const membership = await db.query<{ user_id: string; password_hash: string; status: string }>(
      `SELECT user_id, password_hash, status FROM public.auth_credential_by_login_id($1, $2)`,
      [input.tenantId, loginId],
    );
    const row = membership.rows[0];
    if (!row || row.status !== "active") {
      await burnVerify(input.password);
      return await failLogin(db, { method: "login_id", reason: "unknown_or_disabled" }, input.ip);
    }
    const ok = await verifyPassword(input.password, row.password_hash);
    if (!ok) {
      return await failLogin(
        db,
        { method: "login_id", reason: "bad_password", userId: row.user_id },
        input.ip,
      );
    }
    await migrateHashIfNeeded(db, row.user_id, input.password, row.password_hash);
    const { token, session } = await createSession(db, config, {
      userId: row.user_id,
      activeTenantId: input.tenantId,
      userAgent: input.userAgent,
      ip: input.ip,
      client: input.client,
    });
    const user = await loadUser(db, row.user_id);
    await recordSecurityEvent(db, {
      eventType: "auth.login.success",
      actorUserId: user.id,
      tenantId: input.tenantId,
      detail: { method: "login_id" },
      ip: input.ip ?? null,
    });
    return { token, user, session };
  });
}

export async function logout(
  db: Db,
  config: AppConfig,
  session: SessionRow,
  ip?: string | null,
): Promise<void> {
  await revokeSession(db, config, session.id, session.user_id);
  await recordSecurityEvent(db, {
    eventType: "auth.logout",
    actorUserId: session.user_id,
    tenantId: session.active_tenant_id,
    ip: ip ?? null,
  });
}

/**
 * Authenticated password change (R2-07).
 * - Verifies current password.
 * - Enforces password policy.
 * - Clears must_change_password only after success.
 * - Revokes all other sessions; keeps the current session active.
 * - Never logs passwords or hashes.
 */
export async function changePassword(
  db: Db,
  config: AppConfig,
  input: {
    session: SessionRow;
    currentPassword: string;
    newPassword: string;
    ip?: string | null;
  },
): Promise<PublicUser> {
  try {
    assertPasswordPolicy(input.newPassword);
  } catch (err) {
    throw validationError(err instanceof Error ? err.message : "Invalid password");
  }
  if (input.newPassword === input.currentPassword) {
    throw validationError("New password must differ from the current password");
  }

  await consumeAuthToken(db, config, rateLimitBucketForIp("password_change:ip", input.ip));
  await consumeAuthToken(db, config, `password_change:user:${input.session.user_id}`);

  const row = await db.query<{ password_hash: string; status: string }>(
    `SELECT password_hash, status FROM public.auth_password_credential($1)`,
    [input.session.user_id],
  );
  const userRow = row.rows[0];
  if (!userRow || userRow.status !== "active") throw unauthorized("Invalid credentials");

  const ok = await verifyPassword(input.currentPassword, userRow.password_hash);
  if (!ok) {
    await recordSecurityEvent(db, {
      eventType: "auth.login.failure",
      actorUserId: input.session.user_id,
      detail: { method: "password_change", reason: "bad_current_password" },
      ip: input.ip ?? null,
    });
    throw unauthorized("Invalid credentials");
  }

  const newHash = await hashPassword(input.newPassword);
  // The only write path to users.password_hash (migration 013). One atomic database call:
  // compare-and-swap on the verified current hash, revoke the user's other sessions (the
  // current one stays valid, documented), and write the audit row. The account is read from
  // the session row inside the function, never taken from a parameter.
  const changed = await db.query<{ changed: boolean }>(
    `SELECT public.auth_change_own_password($1::uuid, $2::text, $3::text, $4::inet) AS changed`,
    [input.session.id, userRow.password_hash, newHash, normalizeIp(input.ip)],
  );
  if (changed.rows[0]?.changed !== true) {
    // Session ended, user disabled, or the password changed concurrently: nothing was written.
    throw unauthorized("Invalid credentials");
  }

  return loadUser(db, input.session.user_id);
}

export async function selectTenant(
  pool: AppPool,
  config: AppConfig,
  session: SessionRow,
  tenantId: string,
  ip?: string | null,
): Promise<SessionRow> {
  // R2-08: resolve existence before access — nonexistent must be 404, not
  // "no membership" / "suspended". Identity tables have no tenant RLS.
  const tenant = await withIdentityAccess(pool, (db) =>
    db.query<{ status: string; organization_id: string }>(
      `SELECT status, organization_id FROM tenants WHERE id = $1`,
      [tenantId],
    ),
  );
  if (!tenant.rows[0]) throw notFound("School not found");

  const membership = await withIdentityUserScope(pool, session.user_id, (db) =>
    db.query(
      `SELECT 1 FROM school_memberships
       WHERE user_id = $1 AND tenant_id = $2 AND archived_at IS NULL`,
      [session.user_id, tenantId],
    ),
  );
  const platform = await withIdentityAccess(pool, (db) =>
    db.query(`SELECT 1 FROM platform_roles WHERE user_id = $1 AND role = 'super_admin'`, [
      session.user_id,
    ]),
  );
  const org = await withIdentityAccess(pool, (db) =>
    db.query(
      `SELECT 1
       FROM organization_memberships om
       JOIN tenants t ON t.organization_id = om.organization_id
       JOIN organizations o ON o.id = om.organization_id
       WHERE om.user_id = $1 AND t.id = $2 AND o.status = 'active'`,
      [session.user_id, tenantId],
    ),
  );

  if (
    (membership.rowCount ?? 0) === 0 &&
    (platform.rowCount ?? 0) === 0 &&
    (org.rowCount ?? 0) === 0
  ) {
    throw forbidden("No membership for this school");
  }

  const isSuperAdmin = (platform.rowCount ?? 0) > 0;
  // Members and org admins cannot select a suspended school. Platform
  // super_admin may select it for ops (aligned with buildAuthzContext acting-as;
  // does not grant school members any new privilege).
  if (tenant.rows[0].status === "suspended" && !isSuperAdmin) {
    throw forbidden("School is suspended");
  }

  return withIdentityAccess(pool, async (db) => {
    const updated = await setSessionTenant(db, config, {
      sessionId: session.id,
      tenantId,
      organizationId: tenant.rows[0]!.organization_id,
      actorUserId: session.user_id,
    });
    await recordSecurityEvent(db, {
      eventType: "auth.tenant.selected",
      actorUserId: session.user_id,
      tenantId,
      ip: ip ?? null,
    });
    return updated;
  });
}

export { loadUser };

/**
 * Re-authentication password check (migration 077). Lives here because this module is the ONLY place allowed to read a password hash
 * (see test/passwordHash.security). Verify the password, throttled like every credential check. Run on an AUTOCOMMIT identity handle (not inside a transaction that
 * the failure would roll back): the rate-limit token and the failure audit row must survive the refusal.
 */
export async function verifyReauthPassword(db: Db, config: AppConfig, input: { userId: string; password: string; ip?: string | null }): Promise<void> {
  await consumeAuthToken(db, config, rateLimitBucketForIp("reauth:ip", input.ip));
  await consumeAuthToken(db, config, `reauth:user:${input.userId}`);
  const row = await db.query<{ password_hash: string; status: string }>(`SELECT password_hash, status FROM public.auth_password_credential($1)`, [input.userId]);
  const cred = row.rows[0];
  if (!cred || cred.status !== "active" || !(await verifyPassword(input.password, cred.password_hash))) {
    await recordSecurityEvent(db, { eventType: "auth.login.failure", actorUserId: input.userId, detail: { method: "reauth", reason: "bad_password" }, ip: input.ip ?? null });
    throw unauthorized("Invalid credentials");
  }
}

/**
 * Self-service account deletion/deactivation (FIG-1877, docs/DELETE-OWN-ACCOUNT.md).
 * Enforces recent password confirmation + MFA assurance (when enrolled or required), blocks the last active
 * administrator of a school, organization, or platform, scrubs login PII and revokes all access tokens/sessions,
 * while preserving historical school records.
 */
export async function deleteOwnAccount(
  db: IdentityDb,
  config: AppConfig,
  input: { sessionId: string; userId: string; reason?: string | null; ip?: string | null },
): Promise<{ deleted: true }> {
  await assertRecentAuth(db as unknown as Db, config, input.sessionId);
  const mfa = await loadMfaState(db, config, input.sessionId, input.userId);
  if ((mfa.enrolled || mfa.required) && !mfa.assured) {
    throw mfaRequired(mfa.enrolled);
  }

  const r = await db.query<{ outcome: string }>(
    `SELECT public.auth_delete_own_account($1::uuid, $2::text, $3::inet) AS outcome`,
    [input.sessionId, input.reason?.trim() || null, normalizeIp(input.ip)],
  );
  const outcome = r.rows[0]?.outcome;
  if (outcome === "deleted") return { deleted: true };
  if (outcome === "last_school_admin") {
    throw conflict("You are the only active administrator of a school. Add another school administrator before deleting your account.");
  }
  if (outcome === "last_org_admin") {
    throw conflict("You are the only active administrator of an organization. Add another organization administrator before deleting your account.");
  }
  if (outcome === "last_platform_admin") {
    throw conflict("You are the only active platform administrator. Add another platform administrator before deleting your account.");
  }
  throw unauthorized("Invalid session");
}
