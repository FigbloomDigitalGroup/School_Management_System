import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { computeTotpCode } from "../src/modules/auth/mfa.js";
import { createTestApp, type FixtureIds } from "./support.js";

const PASSWORD = "correct-horse-battery";
const MFA_KEY = "k".repeat(40);
const REASON = "Lost phone and recovery codes; asked and approved by the owner on 8 Dec 2026";

describe("operator reset of one person's two-step sign-in (scripts/mfa-reset.mjs, the ops task's mfa-reset command)", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  const saved: Record<string, string | undefined> = {};

  const post = (token: string, url: string, payload?: unknown) =>
    ctx.app.inject({ method: "POST", url, headers: { authorization: `Bearer ${token}` }, ...(payload === undefined ? {} : { payload: payload as object }) });
  const get = (token: string, url: string) => ctx.app.inject({ method: "GET", url, headers: { authorization: `Bearer ${token}` } });
  const login = async (email: string) => {
    const r = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email, password: PASSWORD } });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().token as string;
  };
  /** Enrol and verify; returns the secret and the recovery codes. */
  async function enrol(token: string) {
    const e = await post(token, "/v1/auth/mfa/totp/enroll");
    expect(e.statusCode, e.body).toBe(200);
    const { secret, recoveryCodes } = e.json() as { secret: string; recoveryCodes: string[] };
    const v = await post(token, "/v1/auth/mfa/totp/verify", { code: computeTotpCode(secret) });
    expect(v.statusCode, v.body).toBe(200);
    return { secret, recoveryCodes };
  }
  const resetEnv = (over: Record<string, string> = {}): NodeJS.ProcessEnv => ({
    ...process.env,
    MIGRATION_DATABASE_URL: process.env.MIGRATION_DATABASE_URL!,
    MFA_RESET_EMAIL: "admin-a@example.com",
    MFA_RESET_REASON: REASON,
    FIGBLOOM_MFA_RESET_CONFIRM: "yes",
    ...over,
  });
  const run = (env: NodeJS.ProcessEnv) => {
    try {
      return { code: 0, out: execFileSync(process.execPath, ["scripts/mfa-reset.mjs"], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
    } catch (err) {
      const x = err as { status?: number; stderr?: string };
      return { code: x.status ?? 1, out: String(x.stderr ?? "") };
    }
  };
  const factors = async (userId: string) => (await ctx.pool.query(`SELECT disabled_at, verified_at FROM mfa_factors WHERE user_id = $1 ORDER BY created_at`, [userId])).rows;

  beforeAll(async () => {
    for (const [k, v] of Object.entries({ MFA_ENFORCEMENT_TEST: "enforce", MFA_ENCRYPTION_KEY: MFA_KEY })) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    ctx = await createTestApp();
    ids = ctx.ids;
  }, 180_000);

  beforeEach(async () => {
    await ctx.pool.query(`DELETE FROM auth_rate_buckets`);
  });

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("refuses without the confirmation, without a reason, for a bad or unknown address, and for someone with no two-step enrolment", async () => {
    const before = await ctx.pool.query(`SELECT count(*)::int AS n FROM security_audit_events WHERE event_type = 'auth.mfa.operator_reset'`);
    expect(run(resetEnv({ FIGBLOOM_MFA_RESET_CONFIRM: "no" })).code).toBe(2);
    expect(run(resetEnv({ FIGBLOOM_MFA_RESET_CONFIRM: "" })).code).toBe(2);
    expect(run(resetEnv({ MFA_RESET_REASON: "" })).code).toBe(2);
    expect(run(resetEnv({ MFA_RESET_REASON: "short" })).code).toBe(2);
    expect(run(resetEnv({ MFA_RESET_REASON: "x".repeat(501) })).code).toBe(2);
    expect(run(resetEnv({ MFA_RESET_EMAIL: "not-an-email" })).code).toBe(2);
    expect(run(resetEnv({ MFA_RESET_EMAIL: "" })).code).toBe(2);
    expect(run(resetEnv({ MIGRATION_DATABASE_URL: "" })).code).toBe(2);
    const unknown = run(resetEnv({ MFA_RESET_EMAIL: "nobody-here@example.com" }));
    expect(unknown.code).toBe(2);
    expect(unknown.out).toMatch(/no user has that e-mail/);
    // A real, active user who never enrolled: nothing to reset, so nobody is signed out for nothing.
    const none = run(resetEnv({ MFA_RESET_EMAIL: "super@example.com" }));
    expect(none.code).toBe(2);
    expect(none.out).toMatch(/no two-step enrolment/);
    const after = await ctx.pool.query(`SELECT count(*)::int AS n FROM security_audit_events WHERE event_type = 'auth.mfa.operator_reset'`);
    expect(after.rows[0].n).toBe(before.rows[0].n); // a refusal writes nothing
  });

  it("disables the factor, invalidates the recovery codes, signs the person out everywhere, clears their throttle and audits it; the person enrols again and the old code is dead", async () => {
    const t1 = await login("admin-a@example.com");
    const { secret: oldSecret, recoveryCodes } = await enrol(t1);
    // A second sign-in that failed its challenge a few times (the situation that led here).
    const t2 = await login("admin-a@example.com");
    for (let i = 0; i < 3; i++) expect((await post(t2, "/v1/auth/mfa/challenge", { code: "000000" })).statusCode).toBe(401);
    expect(recoveryCodes).toHaveLength(8);
    await ctx.pool.query(`INSERT INTO auth_rate_buckets (bucket_key, tokens) VALUES ($1, 0), ($2, 0), ($3, 0) ON CONFLICT (bucket_key) DO UPDATE SET tokens = 0`, [`mfa:user:${ids.adminA}`, `mfa-enroll:user:${ids.adminA}`, `mfa:user:${ids.teacherA}`]);

    // Another person's two-step must not be touched.
    const other = await login("super@example.com");
    const otherEnrol = await enrol(other);

    const ok = run(resetEnv());
    expect(ok.code, ok.out).toBe(0);
    expect(ok.out).toMatch(/1 factor disabled, 8 recovery codes invalidated, 2 sessions signed out/);
    expect(ok.out).not.toContain(oldSecret);

    // The factor is disabled (kept for the record, never deleted), the recovery codes are used up.
    const rows = await factors(ids.adminA);
    expect(rows).toHaveLength(1);
    expect(rows[0].disabled_at).not.toBeNull();
    expect((await ctx.pool.query(`SELECT count(*)::int AS n FROM mfa_recovery_codes WHERE user_id = $1 AND used_at IS NULL`, [ids.adminA])).rows[0].n).toBe(0);
    // Signed out everywhere: both earlier tokens are dead.
    expect((await get(t1, "/v1/auth/me")).statusCode).toBe(401);
    expect((await get(t2, "/v1/auth/me")).statusCode).toBe(401);
    // The throttle of that person is cleared, and nobody else's.
    const buckets = (await ctx.pool.query(`SELECT bucket_key FROM auth_rate_buckets ORDER BY bucket_key`)).rows.map((r) => r.bucket_key);
    expect(buckets).not.toContain(`mfa:user:${ids.adminA}`);
    expect(buckets).not.toContain(`mfa-enroll:user:${ids.adminA}`);
    expect(buckets).toContain(`mfa:user:${ids.teacherA}`); // another person's throttle stays
    // The audit event names the target and the reason, and carries no secret.
    const audit = await ctx.pool.query(`SELECT actor_user_id, detail FROM security_audit_events WHERE event_type = 'auth.mfa.operator_reset' ORDER BY occurred_at DESC LIMIT 1`);
    expect(audit.rows[0].actor_user_id).toBeNull();
    expect(audit.rows[0].detail).toMatchObject({ targetUserId: ids.adminA, factorsDisabled: 1, recoveryCodesInvalidated: 8, sessionsRevoked: 2, reason: REASON, via: "mfa-reset.mjs" });
    expect(JSON.stringify(audit.rows[0].detail)).not.toContain(oldSecret);
    // Someone else's enrolment is untouched.
    const otherRows = await ctx.pool.query(`SELECT disabled_at FROM mfa_factors WHERE user_id = (SELECT id FROM users WHERE email = 'super@example.com')`);
    expect(otherRows.rows).toHaveLength(1);
    expect(otherRows.rows[0].disabled_at).toBeNull();
    expect(otherEnrol.recoveryCodes).toHaveLength(8);

    // The password still works, and now the account is asked to enrol again (and, enforced, can do nothing else until it has).
    const t3 = await login("admin-a@example.com");
    expect((await get(t3, "/v1/auth/mfa/status")).json()).toMatchObject({ required: true, assured: false, enrolled: false, next: "enroll" });
    const blocked = await get(t3, `/v1/tenants/${ids.tenantA}/vehicles`);
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.code).toBe("mfa_required");
    const fresh = await enrol(t3);
    expect(fresh.secret).not.toBe(oldSecret);
    expect(fresh.recoveryCodes).toHaveLength(8);
    expect((await get(t3, `/v1/tenants/${ids.tenantA}/vehicles`)).statusCode).toBe(200);

    // A later sign-in must use the NEW code; the old authenticator's code and an old recovery code no longer work.
    const t4 = await login("admin-a@example.com");
    await ctx.pool.query(`UPDATE mfa_factors SET last_used_step = NULL WHERE user_id = $1`, [ids.adminA]);
    expect((await post(t4, "/v1/auth/mfa/challenge", { code: computeTotpCode(oldSecret) })).statusCode).toBe(401);
    expect((await post(t4, "/v1/auth/mfa/challenge", { recovery_code: recoveryCodes[0] })).statusCode).toBe(401);
    expect((await post(t4, "/v1/auth/mfa/challenge", { code: computeTotpCode(fresh.secret) })).statusCode).toBe(200);
    // Two factor rows now: the disabled old one and the live new one.
    expect((await factors(ids.adminA)).map((r) => r.disabled_at === null)).toEqual([false, true]);
  }, 120_000);

  it("a half-finished enrolment (a factor that was never verified) is cleared too", async () => {
    // A fresh user, so the previous test's state does not matter.
    const email = "half-enrolled@example.com";
    await ctx.pool.query(
      `INSERT INTO users (email, password_hash, full_name, status) SELECT $1, password_hash, 'Half Enrolled', 'active' FROM users WHERE id = $2`,
      [email, ids.adminA],
    );
    const uid = (await ctx.pool.query(`SELECT id FROM users WHERE email = $1`, [email])).rows[0].id as string;
    await ctx.pool.query(`INSERT INTO mfa_factors (user_id, secret_encrypted) VALUES ($1, 'x')`, [uid]);
    const ok = run(resetEnv({ MFA_RESET_EMAIL: email }));
    expect(ok.code, ok.out).toBe(0);
    expect(ok.out).toMatch(/1 factor disabled, 0 recovery codes invalidated, 0 sessions signed out/);
    expect((await factors(uid))[0].disabled_at).not.toBeNull();
    // Running it again has nothing to reset, and says so.
    expect(run(resetEnv({ MFA_RESET_EMAIL: email })).code).toBe(2);
  });

  it("matches the e-mail without regard to case, and refuses a person who is not active", async () => {
    await ctx.pool.query(
      `INSERT INTO users (email, password_hash, full_name, status) SELECT 'disabled-person@example.com', password_hash, 'Disabled', 'disabled' FROM users WHERE id = $1`,
      [ids.adminA],
    );
    const refused = run(resetEnv({ MFA_RESET_EMAIL: "Disabled-Person@Example.com" }));
    expect(refused.code).toBe(2);
    expect(refused.out).toMatch(/disabled, not active/);
  });
});
