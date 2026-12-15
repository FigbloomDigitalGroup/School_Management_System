import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestApp } from "./support.js";

// The fixed "step code" of a demo account (migration 171; scripts/demo-logins.mjs with DEMO_STEP_CODE). Two-step sign-in is
// ENFORCED here, as in production (MFA_ENFORCEMENT_TEST), so every sign-in below is really asked for a code.
const DEMO_PASSWORD = "Demo-test-pass-2026"; // a test-only password, not any real account's
const CODE = "123456";
const MFA_KEY = "k".repeat(40);

type Entry = { login_id?: string; role: string; name: string; email?: string; areas?: string[] };
type Run = { code: number; out: string };

describe("the fixed step code of a demo account (migration 171, DEMO_STEP_CODE)", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  const saved: Record<string, string | undefined> = {};
  let orgId = "";
  let tenantId = "";
  const SLUG = "step-school";

  const head: Entry = { role: "school_admin", name: "Step Head", email: "step-head@demo.example" };
  const owner: Entry = { role: "org_admin", name: "Step Owner", email: "step-owner@demo.example" };
  const bursar: Entry = { role: "staff", login_id: "SF-0301", name: "Step Bursar", areas: ["fees"] };
  const teacher: Entry = { role: "teacher", login_id: "TC-0301", name: "Step Teacher" };
  const everyone = [head, owner, bursar, teacher];

  const env = (entries: Entry[], over: Record<string, string> = {}): NodeJS.ProcessEnv => ({
    ...process.env,
    MIGRATION_DATABASE_URL: process.env.MIGRATION_DATABASE_URL!,
    DEMO_SCHOOL_SLUG: SLUG,
    FIGBLOOM_DEMO_LOGINS_CONFIRM: "yes",
    DEMO_LOGINS: JSON.stringify(entries),
    ...over,
  });
  const run = (e: NodeJS.ProcessEnv): Run => {
    try {
      return { code: 0, out: execFileSync(process.execPath, ["scripts/demo-logins.mjs"], { env: e, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) };
    } catch (err) {
      const x = err as { status?: number; stderr?: string };
      return { code: x.status ?? 1, out: String(x.stderr ?? "") };
    }
  };
  const tokens = (out: string): Record<string, string> =>
    Object.fromEntries(out.split("\n").filter((l) => l.startsWith("TOKEN\t")).map((l) => l.split("\t")).map((p) => [p[1], p[3]]));
  const q = (sql: string, p: unknown[] = []) => ctx.pool.query(sql, p);
  const rows = async () => (await q(`SELECT user_id, code_hash FROM mfa_demo_codes ORDER BY user_id`)).rows as { user_id: string; code_hash: string }[];
  const auditCount = async (type: string) => (await q(`SELECT count(*)::int AS n FROM security_audit_events WHERE event_type = $1`, [type])).rows[0].n as number;

  const login = async (who: Entry) => {
    const r = who.email
      ? await ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email: who.email, password: DEMO_PASSWORD } })
      : await ctx.app.inject({ method: "POST", url: "/v1/auth/login/login-id", payload: { tenantId, loginId: who.login_id, password: DEMO_PASSWORD } });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().token as string;
  };
  const get = (token: string, url: string, headers: Record<string, string> = {}) =>
    ctx.app.inject({ method: "GET", url, headers: { authorization: `Bearer ${token}`, ...headers } });
  const post = (token: string, url: string, payload: unknown) =>
    ctx.app.inject({ method: "POST", url, headers: { authorization: `Bearer ${token}` }, payload: payload as object });
  const status = async (token: string) => (await get(token, "/v1/auth/mfa/status")).json();
  const schoolRoute = (token: string) => get(token, `/v1/tenants/${tenantId}/vehicles`, { "x-tenant-id": tenantId });

  beforeAll(async () => {
    for (const [k, v] of Object.entries({ MFA_ENFORCEMENT_TEST: "enforce", MFA_ENCRYPTION_KEY: MFA_KEY })) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    ctx = await createTestApp();
    expect(ctx.config.mfaEnforcement).toBe("enforce");
    // A school of its own in an organization of its own, so what the run refuses ("another school") is under this test's control.
    orgId = randomUUID();
    tenantId = randomUUID();
    await q(`INSERT INTO organizations (id, name, slug, kind, status) VALUES ($1, 'Step Org', 'step-org', 'group_owner', 'active')`, [orgId]);
    await q(`INSERT INTO tenants (id, organization_id, name, slug, status) VALUES ($1, $2, 'Step School', $3, 'active')`, [tenantId, orgId, SLUG]);
    // The logins as the operator makes them today: no step code, a password set through the API.
    const first = run(env(everyone));
    expect(first.code, first.out).toBe(0);
    for (const [key, token] of Object.entries(tokens(first.out))) {
      const done = await ctx.app.inject({ method: "POST", url: "/v1/auth/password-reset/complete", payload: { token, password: DEMO_PASSWORD } });
      expect(done.statusCode, `${key}: ${done.body}`).toBe(200);
    }
  }, 180_000);

  beforeEach(async () => {
    await q(`DELETE FROM auth_rate_buckets`); // throttle state is persistent; each test starts clean
  });

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("refuses anything but six digits or remove, and writes nothing; without it nothing changes and a mandatory account is still asked to enrol", async () => {
    for (const bad of ["12345", "1234567", "abcdef", "12 456", "REMOVE"]) {
      const r = run(env(everyone, { DEMO_STEP_CODE: bad }));
      expect(r.code, bad).toBe(2);
      expect(r.out, bad).toMatch(/DEMO_STEP_CODE must be exactly six digits/);
    }
    expect(await rows()).toEqual([]);
    const plain = run(env(everyone));
    expect(plain.code, plain.out).toBe(0);
    expect(plain.out).not.toMatch(/step code/);
    expect(await rows()).toEqual([]);
    const t = await login(head);
    expect(await status(t)).toMatchObject({ required: true, assured: false, enrolled: false, next: "enroll" });
  });

  it("gives the code only to the accounts the API asks a code of, on accounts that already exist and are active; the code is never printed or stored", async () => {
    const before = await auditCount("demo.step_code.set");
    const r = run(env(everyone, { DEMO_STEP_CODE: CODE }));
    expect(r.code, r.out).toBe(0);
    expect(tokens(r.out)).toEqual({}); // every account is already active: no token, no password touched
    expect(r.out).toMatch(/already set up, left alone/);
    expect(r.out).toMatch(/3 account\(s\) now sign in with the demo step code/);
    expect(r.out).toMatch(/TC-0301 \(teacher\): .*two-step sign-in is not asked of this account, so no step code was set/);
    expect(r.out).not.toContain(CODE);
    const stored = await rows();
    expect(stored).toHaveLength(3); // the head, the group owner and the bursar; not the teacher
    for (const row of stored) {
      expect(row.code_hash).toMatch(/^[0-9a-f]{64}$/);
      expect(row.code_hash).not.toContain(CODE);
    }
    expect(new Set(stored.map((x) => x.code_hash)).size).toBe(3); // the user id is part of what is hashed
    const teacherId = (await q(`SELECT m.user_id FROM school_memberships m WHERE m.login_id = 'TC-0301'`)).rows[0].user_id;
    expect(stored.map((x) => x.user_id)).not.toContain(teacherId);
    expect((await auditCount("demo.step_code.set")) - before).toBe(3);
    const detail = (await q(`SELECT detail FROM security_audit_events WHERE event_type = 'demo.step_code.set'`)).rows.map((x) => JSON.stringify(x.detail)).join("");
    expect(detail).not.toContain(CODE);
    // The password still works: nothing was reset.
    await login(head);
  });

  it("each account signs in with the code: the screens are told to ask for it, a wrong one is a 401, the right one assures the session", async () => {
    for (const who of [head, owner, bursar]) {
      const key = who.email ?? who.login_id;
      const t = await login(who);
      expect(await status(t), key).toMatchObject({ required: true, assured: false, enrolled: true, next: "challenge", enforcement: "enforce" });
      const blocked = await schoolRoute(t);
      expect(blocked.statusCode, key).toBe(403);
      expect(blocked.json().error.code, key).toBe("mfa_required");
      expect(blocked.json().error.message, key).toMatch(/verification/); // the challenge, not the enrolment

      const wrong = await post(t, "/v1/auth/mfa/challenge", { code: "654321" });
      expect(wrong.statusCode, key).toBe(401);
      expect(wrong.json().error.message, key).toBe("Invalid MFA code"); // not "nothing is enrolled"
      expect((await schoolRoute(t)).json().error.code, key).toBe("mfa_required");

      const ok = await post(t, "/v1/auth/mfa/challenge", { code: CODE });
      expect(ok.statusCode, `${key}: ${ok.body}`).toBe(200);
      expect(ok.json()).toEqual({ verified: true, method: "totp" });
      expect(await status(t), key).toMatchObject({ required: true, assured: true, next: "none" });
      expect((await schoolRoute(t)).json().error?.code, key).not.toBe("mfa_required");

      // assurance belongs to the session: a new sign-in is asked again
      expect((await status(await login(who))).next, key).toBe("challenge");
    }
    // The head is a school administrator: the real routes work once the code is given.
    const t = await login(head);
    expect((await post(t, "/v1/auth/mfa/challenge", { code: CODE })).statusCode).toBe(200);
    expect((await schoolRoute(t)).statusCode).toBe(200);
    // Both outcomes are audited; the failure is counted like any wrong code.
    expect((await q(`SELECT count(*)::int AS n FROM security_audit_events WHERE event_type = 'auth.mfa.verified' AND detail->>'method' = 'demo_code'`)).rows[0].n).toBeGreaterThanOrEqual(4);
    expect((await q(`SELECT count(*)::int AS n FROM security_audit_events WHERE event_type = 'auth.mfa.failed' AND detail->>'persisted' = 'true'`)).rows[0].n).toBeGreaterThanOrEqual(3);
  });

  it("an account with no demo code cannot use the code, and a recovery code is still answered as before", async () => {
    const t = await login(teacher);
    expect(await status(t)).toMatchObject({ required: false, next: "none" });
    const c = await post(t, "/v1/auth/mfa/challenge", { code: CODE });
    expect(c.statusCode).toBe(400);
    expect(c.json().error.message).toMatch(/No active MFA factor enrolled/);
    // the head has a demo code but no authenticator: a recovery code has nothing to unlock
    const h = await login(head);
    const r = await post(h, "/v1/auth/mfa/challenge", { recovery_code: "abcdef-123456" });
    expect(r.statusCode).toBe(400);
    expect(r.json().error.message).toMatch(/No active MFA factor enrolled/);
    expect((await schoolRoute(h)).json().error.code).toBe("mfa_required");
  });

  it("the normal throttle still applies: five attempts, then even the right code is refused for a while", async () => {
    const t = await login(bursar);
    for (let i = 0; i < 5; i++) expect((await post(t, "/v1/auth/mfa/challenge", { code: "000000" })).statusCode).toBe(401);
    expect((await post(t, "/v1/auth/mfa/challenge", { code: CODE })).statusCode).toBe(429);
  });

  it("running it again with another code replaces the first: the old one stops working", async () => {
    const r = run(env(everyone, { DEMO_STEP_CODE: "654321" }));
    expect(r.code, r.out).toBe(0);
    expect(await rows()).toHaveLength(3);
    const t = await login(head);
    expect((await post(t, "/v1/auth/mfa/challenge", { code: CODE })).statusCode).toBe(401);
    expect((await post(t, "/v1/auth/mfa/challenge", { code: "654321" })).statusCode).toBe(200);
    expect(run(env(everyone, { DEMO_STEP_CODE: CODE })).code).toBe(0);
  });

  describe("an account that reaches more than this one school is never given a code everybody knows", () => {
    let otherTenant = "";
    let userOf: (e: Entry) => Promise<string>;

    beforeAll(async () => {
      otherTenant = randomUUID();
      await q(`INSERT INTO tenants (id, organization_id, name, slug, status) VALUES ($1, $2, 'Step Other', 'step-other', 'active')`, [otherTenant, orgId]);
      userOf = async (e) =>
        e.email
          ? (await q(`SELECT id FROM users WHERE email = $1`, [e.email])).rows[0].id
          : (await q(`SELECT user_id AS id FROM school_memberships WHERE login_id = $1`, [e.login_id])).rows[0].id;
    });

    const refusedAndUnchanged = async (entries: Entry[], text: RegExp) => {
      const hashes = await rows();
      const audits = await auditCount("demo.step_code.set");
      const r = run(env(entries, { DEMO_STEP_CODE: "999999" }));
      expect(r.code, r.out).toBe(2);
      expect(r.out).toMatch(text);
      expect(r.out).not.toContain("999999");
      expect(await rows()).toEqual(hashes); // the whole run was rolled back, entries before the bad one included
      expect(await auditCount("demo.step_code.set")).toBe(audits);
    };

    it("an organization that has another school (the group owner)", async () => {
      await refusedAndUnchanged([bursar, owner], /organization that has another school/);
    });

    it("a membership of another school (the head)", async () => {
      const headId = await userOf(head);
      await q(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'teacher', 'TC-0399')`, [headId, otherTenant]);
      try {
        await refusedAndUnchanged([bursar, head], /membership of another school/);
      } finally {
        await q(`DELETE FROM school_memberships WHERE user_id = $1 AND tenant_id = $2`, [headId, otherTenant]);
      }
    });

    it("a platform role (the bursar)", async () => {
      const bursarId = await userOf(bursar);
      await q(`INSERT INTO platform_roles (user_id, role) VALUES ($1, 'super_admin')`, [bursarId]);
      try {
        await refusedAndUnchanged([head, bursar], /a platform role/);
      } finally {
        await q(`DELETE FROM platform_roles WHERE user_id = $1`, [bursarId]);
      }
    });

    it("once the other school is gone the group owner is accepted again", async () => {
      await q(`DELETE FROM tenants WHERE id = $1`, [otherTenant]);
      const r = run(env([owner], { DEMO_STEP_CODE: CODE }));
      expect(r.code, r.out).toBe(0);
      expect(r.out).toMatch(/1 account\(s\) now sign in with the demo step code/);
    });
  });

  it("DEMO_STEP_CODE=remove takes the code away: the accounts need a real authenticator again, and a second remove changes nothing", async () => {
    const before = await auditCount("demo.step_code.removed");
    const r = run(env(everyone, { DEMO_STEP_CODE: "remove" }));
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/demo step code removed/);
    expect(await rows()).toEqual([]);
    expect((await auditCount("demo.step_code.removed")) - before).toBe(3);
    const t = await login(head);
    expect(await status(t)).toMatchObject({ required: true, enrolled: false, next: "enroll" });
    expect((await post(t, "/v1/auth/mfa/challenge", { code: CODE })).statusCode).toBe(400);
    const again = run(env(everyone, { DEMO_STEP_CODE: "remove" }));
    expect(again.code, again.out).toBe(0);
    expect(again.out).toMatch(/no demo step code to remove/);
    expect((await auditCount("demo.step_code.removed")) - before).toBe(3);
  });

  it("a code on an account that also enrols a real authenticator leaves the real one working", async () => {
    expect(run(env([head], { DEMO_STEP_CODE: CODE })).code).toBe(0);
    const t = await login(head);
    // Enrolling needs a recent password: the sign-in just made counts. The enrolment and the code work side by side.
    const e = await post(t, "/v1/auth/mfa/totp/enroll", {});
    expect(e.statusCode, e.body).toBe(200);
    const { computeTotpCode } = await import("../src/modules/auth/mfa.js");
    const secret = (e.json() as { secret: string }).secret;
    expect((await post(t, "/v1/auth/mfa/totp/verify", { code: computeTotpCode(secret) })).statusCode).toBe(200);
    const t2 = await login(head);
    expect((await post(t2, "/v1/auth/mfa/challenge", { code: CODE })).statusCode).toBe(200); // the demo code
    await q(`UPDATE mfa_factors SET last_used_step = NULL WHERE user_id = (SELECT id FROM users WHERE email = $1)`, [head.email]);
    const t3 = await login(head);
    expect((await post(t3, "/v1/auth/mfa/challenge", { code: computeTotpCode(secret) })).statusCode).toBe(200); // the real one
  });
});
