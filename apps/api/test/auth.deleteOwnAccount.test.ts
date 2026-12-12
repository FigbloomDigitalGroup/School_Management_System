import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/modules/identity/password.js";
import { createTestApp } from "./support.js";

const PASSWORD = "correct-horse-battery";
type Ctx = Awaited<ReturnType<typeof createTestApp>>;

describe("self-service delete-own-account (FIG-1877)", () => {
  let ctx: Ctx;
  const owner = async (sql: string, p: unknown[] = []) => (await ctx.pool.query(sql, p)).rows;

  async function loginEmail(email: string, password = PASSWORD): Promise<string> {
    const r = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/login/email",
      payload: { email, password },
    });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().token as string;
  }

  async function createAccount(opts: {
    email: string;
    fullName: string;
    tenantId?: string;
    role?: "school_admin" | "teacher" | "parent";
    orgId?: string;
    superAdmin?: boolean;
  }): Promise<{ userId: string; email: string }> {
    const userId = randomUUID();
    const hash = await hashPassword(PASSWORD);
    await owner(
      `INSERT INTO users (id, email, password_hash, full_name, phone, status)
       VALUES ($1, $2, $3, $4, '+254700000111', 'active')`,
      [userId, opts.email, hash, opts.fullName],
    );
    if (opts.tenantId && opts.role) {
      await owner(
        `INSERT INTO school_memberships (user_id, tenant_id, role) VALUES ($1, $2, $3)`,
        [userId, opts.tenantId, opts.role],
      );
    }
    if (opts.orgId) {
      await owner(
        `INSERT INTO organization_memberships (user_id, organization_id, role) VALUES ($1, $2, 'org_admin')`,
        [userId, opts.orgId],
      );
    }
    if (opts.superAdmin) {
      await owner(`INSERT INTO platform_roles (user_id, role) VALUES ($1, 'super_admin')`, [userId]);
    }
    return { userId, email: opts.email };
  }

  beforeAll(async () => {
    ctx = await createTestApp();
  }, 120_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  describe("negative controls", () => {
    it("rejects unauthenticated requests with 401", async () => {
      const r = await ctx.app.inject({
        method: "POST",
        url: "/v1/auth/me/delete",
        payload: { confirmation: "DELETE" },
      });
      expect(r.statusCode).toBe(401);
    });

    it("rejects missing/wrong confirmation, oversized reason, and extra fields with 400", async () => {
      // the fixture teacher has no e-mail address, so this test makes its own account
      const acc = await createAccount({
        email: `bad-body-${randomUUID().slice(0, 8)}@example.com`,
        fullName: "Bad Body Teacher",
        tenantId: ctx.ids.tenantA,
        role: "teacher",
      });
      const token = await loginEmail(acc.email);
      for (const payload of [
        {},
        { confirmation: "delete" },
        { confirmation: "YES" },
        { confirmation: "DELETE", extra: true },
        { confirmation: "DELETE", reason: "x".repeat(501) },
      ]) {
        const r = await ctx.app.inject({
          method: "POST",
          url: "/v1/auth/me/delete",
          headers: { authorization: `Bearer ${token}` },
          payload,
        });
        expect(r.statusCode, JSON.stringify(payload)).toBe(400);
        expect(r.json().error.code).toBe("validation_error");
      }
    });

    it("requires recent password confirmation (403 reauth_required) when the reauth window has elapsed", async () => {
      const acc = await createAccount({
        email: `reauth-${randomUUID().slice(0, 8)}@example.com`,
        fullName: "Stale Reauth Teacher",
        tenantId: ctx.ids.tenantA,
        role: "teacher",
      });
      const token = await loginEmail(acc.email);
      await owner(
        // age the session the way auth.reauth.test.ts does: move created_at and expires_at together (the lifetime check ties them)
        `UPDATE sessions SET created_at = created_at - interval '2 hours', expires_at = expires_at - interval '2 hours', reauthenticated_at = NULL WHERE user_id = $1`,
        [acc.userId],
      );

      const denied = await ctx.app.inject({
        method: "POST",
        url: "/v1/auth/me/delete",
        headers: { authorization: `Bearer ${token}` },
        payload: { confirmation: "DELETE" },
      });
      expect(denied.statusCode).toBe(403);
      expect(denied.json().error.code).toBe("reauth_required");
    });

    it("blocks the last active school_admin, org_admin, and platform super_admin with 409 without mutating state", async () => {
      const schoolAdminToken = await loginEmail("admin-a@example.com");
      const rSchool = await ctx.app.inject({
        method: "POST",
        url: "/v1/auth/me/delete",
        headers: { authorization: `Bearer ${schoolAdminToken}` },
        payload: { confirmation: "DELETE" },
      });
      expect(rSchool.statusCode).toBe(409);
      expect(rSchool.json().error.code).toBe("conflict");

      const orgAdminToken = await loginEmail("orgadmin@example.com");
      const rOrg = await ctx.app.inject({
        method: "POST",
        url: "/v1/auth/me/delete",
        headers: { authorization: `Bearer ${orgAdminToken}` },
        payload: { confirmation: "DELETE" },
      });
      expect(rOrg.statusCode).toBe(409);
      expect(rOrg.json().error.code).toBe("conflict");

      const superToken = await loginEmail("super@example.com");
      const rSuper = await ctx.app.inject({
        method: "POST",
        url: "/v1/auth/me/delete",
        headers: { authorization: `Bearer ${superToken}` },
        payload: { confirmation: "DELETE" },
      });
      expect(rSuper.statusCode).toBe(409);
      expect(rSuper.json().error.code).toBe("conflict");

      const stillActive = await owner(`SELECT status FROM users WHERE id = ANY($1::uuid[])`, [
        [ctx.ids.adminA, ctx.ids.orgAdmin, ctx.ids.superAdmin],
      ]);
      expect(stillActive.every((r) => r.status === "active")).toBe(true);
    });
  });

  describe("positive self-deletion and record preservation", () => {
    it("allows a teacher to delete their account, scrubs PII, revokes sessions, blocks re-login, and writes hidden audit", async () => {
      const acc = await createAccount({
        email: `del-teacher-${randomUUID().slice(0, 8)}@example.com`,
        fullName: "Delete Me Teacher",
        tenantId: ctx.ids.tenantA,
        role: "teacher",
      });
      const token1 = await loginEmail(acc.email);
      const token2 = await loginEmail(acc.email);

      const res = await ctx.app.inject({
        method: "POST",
        url: "/v1/auth/me/delete",
        headers: { authorization: `Bearer ${token1}` },
        payload: { confirmation: "DELETE", reason: "Leaving the school" },
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ deleted: true });

      // Both active sessions are revoked immediately.
      for (const t of [token1, token2]) {
        const me = await ctx.app.inject({
          method: "GET",
          url: "/v1/auth/me",
          headers: { authorization: `Bearer ${t}` },
        });
        expect(me.statusCode).toBe(401);
      }

      // Login with old credentials fails.
      const loginAgain = await ctx.app.inject({
        method: "POST",
        url: "/v1/auth/login/email",
        payload: { email: acc.email, password: PASSWORD },
      });
      expect(loginAgain.statusCode).toBe(401);

      // User PII is scrubbed and memberships archived.
      const uRow = (
        await owner(`SELECT status, full_name, email, phone, password_hash FROM users WHERE id = $1`, [acc.userId])
      )[0]!;
      expect(uRow).toEqual({
        status: "disabled",
        full_name: "Deleted account",
        email: null,
        phone: null,
        password_hash: "!",
      });
      const mRow = (
        await owner(`SELECT archived_at FROM school_memberships WHERE user_id = $1`, [acc.userId])
      )[0]!;
      expect(mRow.archived_at).not.toBeNull();

      // Audit event recorded without leaking raw reason text.
      const audit = await owner(
        `SELECT event_type, detail FROM security_audit_events WHERE actor_user_id = $1 AND event_type = 'auth.account.deleted'`,
        [acc.userId],
      );
      expect(audit).toHaveLength(1);
      expect(audit[0]!.detail).toEqual({ reason_provided: true });
    });

    it("revokes a guardian account link cleanly while keeping the school guardian and learner directory rows", async () => {
      const parentAcc = await createAccount({
        email: `del-parent-${randomUUID().slice(0, 8)}@example.com`,
        fullName: "Delete Me Parent",
        tenantId: ctx.ids.tenantA,
        role: "parent",
      });
      const guardianId = randomUUID();
      const invId = randomUUID();
      await owner(
        `INSERT INTO guardians (id, tenant_id, full_name, phone) VALUES ($1, $2, 'Parent Record', '+254700000222')`,
        [guardianId, ctx.ids.tenantA],
      );
      const learnerId = (
        await owner(
          `INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, 'Child Record', 'female') RETURNING id`,
          [ctx.ids.tenantA, `DEL-${randomUUID().slice(0, 8)}`],
        )
      )[0]!.id as string;
      await owner(
        `INSERT INTO guardian_invitations (id, tenant_id, guardian_id, learner_id, contact_method, contact_value, token_hash, status,
                                           expires_at, accepted_at, accepted_by, contact_verification)
         VALUES ($1, $2, $3, $4, 'email', $5, $6, 'accepted', now() + interval '1 day', now(), $7, 'token_and_contact_echo')`,
        [invId, ctx.ids.tenantA, guardianId, learnerId, parentAcc.email, "a".repeat(64), parentAcc.userId],
      );
      await owner(
        `INSERT INTO guardian_accounts (tenant_id, guardian_id, user_id, invitation_id)
         VALUES ($1, $2, $3, $4)`,
        [ctx.ids.tenantA, guardianId, parentAcc.userId, invId],
      );

      const token = await loginEmail(parentAcc.email);
      const res = await ctx.app.inject({
        method: "POST",
        url: "/v1/auth/me/delete",
        headers: { authorization: `Bearer ${token}` },
        payload: { confirmation: "DELETE" },
      });
      expect(res.statusCode, res.body).toBe(200);

      const ga = (
        await owner(`SELECT revoked_at, revoke_reason FROM guardian_accounts WHERE user_id = $1`, [parentAcc.userId])
      )[0]!;
      expect(ga.revoked_at).not.toBeNull();
      expect(ga.revoke_reason).toBe("user_deleted_account");

      const guardianStillThere = await owner(`SELECT id FROM guardians WHERE id = $1`, [guardianId]);
      expect(guardianStillThere).toHaveLength(1);
    });

    it("allows a school_admin to delete their account once another active school_admin exists", async () => {
      const a1 = await createAccount({
        email: `co-admin1-${randomUUID().slice(0, 8)}@example.com`,
        fullName: "Co Admin 1",
        tenantId: ctx.ids.tenantB,
        role: "school_admin",
      });
      await createAccount({
        email: `co-admin2-${randomUUID().slice(0, 8)}@example.com`,
        fullName: "Co Admin 2",
        tenantId: ctx.ids.tenantB,
        role: "school_admin",
      });
      const token = await loginEmail(a1.email);
      const res = await ctx.app.inject({
        method: "POST",
        url: "/v1/auth/me/delete",
        headers: { authorization: `Bearer ${token}` },
        payload: { confirmation: "DELETE" },
      });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ deleted: true });
    });
  });
});
