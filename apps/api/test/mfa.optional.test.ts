import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { computeTotpCode } from "../src/modules/auth/mfa.js";
import { mfaAsked, type MfaState } from "../src/modules/auth/mfaPolicy.js";
import { createTestApp, type FixtureIds } from "./support.js";

const PASSWORD = "correct-horse-battery";
const MFA_KEY = "k".repeat(40);

/**
 * MFA_ENFORCEMENT=optional (docs/MFA-DESIGN.md, "Optional mode"): nobody is forced to set two-step up, a person who has set it up is asked for
 * it at every sign-in. The forced version is test/mfa.enforcement.test.ts; this is the same harness with the policy the other way.
 */
describe("mfaAsked: who has to answer a second step", () => {
  const state = (over: Partial<MfaState>): MfaState => ({ required: false, assured: false, enrolled: false, ...over });

  it("enforce asks the people the role needs it of, whether or not they set it up", () => {
    expect(mfaAsked({ mfaEnforcement: "enforce" }, state({ required: true }))).toBe(true);
    expect(mfaAsked({ mfaEnforcement: "enforce" }, state({ required: true, enrolled: true }))).toBe(true);
    // a person who set it up without needing it is not asked (docs/web-on-api/account-and-access.md, finding 18)
    expect(mfaAsked({ mfaEnforcement: "enforce" }, state({ required: false, enrolled: true }))).toBe(false);
  });

  it("optional asks exactly the people who set it up, and nobody else, whatever their role", () => {
    expect(mfaAsked({ mfaEnforcement: "optional" }, state({ enrolled: true }))).toBe(true);
    expect(mfaAsked({ mfaEnforcement: "optional" }, state({}))).toBe(false);
    // `required` is already false under optional (loadMfaState), but even if a role said so, only a choice counts
    expect(mfaAsked({ mfaEnforcement: "optional" }, state({ required: true }))).toBe(false);
  });

  it("off asks nobody", () => {
    expect(mfaAsked({ mfaEnforcement: "off" }, state({ required: false, enrolled: true }))).toBe(false);
  });
});

describe("MFA is optional: nobody is forced, a person who set it up is asked (MFA_ENFORCEMENT=optional)", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  const saved: Record<string, string | undefined> = {};
  const uid: Record<string, string> = {};

  const post = (token: string, url: string, payload?: unknown, headers: Record<string, string> = {}) =>
    ctx.app.inject({ method: "POST", url, headers: { authorization: `Bearer ${token}`, ...headers }, ...(payload === undefined ? {} : { payload: payload as object }) });
  const get = (token: string, url: string, headers: Record<string, string> = {}) =>
    ctx.app.inject({ method: "GET", url, headers: { authorization: `Bearer ${token}`, ...headers } });
  const login = async (email: string) => {
    const r = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email, password: PASSWORD } });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().token as string;
  };
  const tenantRoute = (token: string) => get(token, `/v1/tenants/${ids.tenantA}/vehicles`, { "x-tenant-id": ids.tenantA });
  const freshStep = (userId: string) => ctx.pool.query(`UPDATE mfa_factors SET last_used_step = NULL WHERE user_id = $1`, [userId]);
  const mkUser = async (key: string, email: string, role: string) => {
    const id = randomUUID();
    uid[key] = id;
    await ctx.pool.query(`INSERT INTO users (id, email, password_hash, full_name, status) SELECT $1, $3, password_hash, $4, 'active' FROM users WHERE id = $2`, [id, ids.adminA, email, key]);
    await ctx.pool.query(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1,$2,$3,$4)`, [id, ids.tenantA, role, `${role === "school_admin" ? "AD" : "TC"}-${String(3000 + Object.keys(uid).length)}`]);
  };
  /** Set up two-step the way a person does from the account page: make the key, then give the first code. */
  async function enrol(token: string) {
    const e = await post(token, "/v1/auth/mfa/totp/enroll");
    expect(e.statusCode, e.body).toBe(200);
    const { secret, recoveryCodes } = e.json() as { secret: string; recoveryCodes: string[] };
    const v = await post(token, "/v1/auth/mfa/totp/verify", { code: computeTotpCode(secret) });
    expect(v.statusCode, v.body).toBe(200);
    return { secret, recoveryCodes };
  }

  beforeAll(async () => {
    for (const [k, v] of Object.entries({ MFA_ENFORCEMENT_TEST: "optional", MFA_ENCRYPTION_KEY: MFA_KEY })) {
      saved[k] = process.env[k];
      process.env[k] = v;
    }
    ctx = await createTestApp();
    ids = ctx.ids;
    expect(ctx.config.mfaEnforcement).toBe("optional");
    await mkUser("admin2", "optional-admin2@example.com", "school_admin");
    await mkUser("admin3", "optional-admin3@example.com", "school_admin");
    await mkUser("admin4", "optional-admin4@example.com", "school_admin");
    await mkUser("teacher2", "optional-teacher2@example.com", "teacher");
    await mkUser("bursar", "optional-bursar@example.com", "teacher");
    await ctx.pool.query(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1,$2,'fees')`, [ids.tenantA, uid.bursar]);
  }, 180_000);

  beforeEach(async () => {
    await ctx.pool.query(`DELETE FROM auth_rate_buckets`); // throttle state is persistent; each test starts clean
  });

  afterAll(async () => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("platform, organisation and school administrators and a Fees holder get no set-up step and are not blocked", async () => {
    for (const email of ["admin-a@example.com", "optional-admin4@example.com", "optional-bursar@example.com"]) {
      const t = await login(email);
      expect((await get(t, "/v1/auth/mfa/status")).json(), email).toMatchObject({ required: false, assured: false, enrolled: false, next: "none", enforcement: "optional" });
      const r = await tenantRoute(t);
      expect(r.json().error?.code, email).not.toBe("mfa_required");
      // the vehicles list is a transport read: a school administrator gets it, a Fees holder is refused for want of the Transport area
      // (a plain "forbidden", not a demand for a second step)
      expect(r.statusCode, email).toBe(email === "optional-bursar@example.com" ? 403 : 200);
    }
    // the platform console and the organisation console: under `enforce` these answer mfa_required until a factor exists
    const su = await login("super@example.com");
    expect((await get(su, "/v1/auth/mfa/status")).json()).toMatchObject({ required: false, next: "none" });
    expect((await get(su, `/v1/tenants/${ids.tenantA}/vehicles`, { "x-tenant-id": ids.tenantA })).json().error?.code).not.toBe("mfa_required");
    const org = await login("orgadmin@example.com");
    expect((await get(org, "/v1/auth/mfa/status")).json()).toMatchObject({ required: false, next: "none" });
    for (const path of ["/v1/org/schools", "/v1/org/organizations", `/v1/org/organizations/${ids.orgA}/admins`]) {
      expect((await get(org, path)).json().error?.code, path).not.toBe("mfa_required");
    }
  });

  it("a person who sets it up is asked for a code at every new sign-in; the session that set it up is not asked again", async () => {
    const t1 = await login("optional-admin2@example.com");
    expect((await tenantRoute(t1)).statusCode).toBe(200); // not forced
    const { secret } = await enrol(t1);
    // the very session that set it up is already assured: no lock-out the moment it is turned on
    expect((await tenantRoute(t1)).statusCode).toBe(200);
    expect((await get(t1, "/v1/auth/mfa/status")).json()).toMatchObject({ required: false, enrolled: true, assured: true, next: "none", enforcement: "optional" });

    // a new sign-in is a new, unassured session: it has to answer the challenge, and nothing else works until it does
    const t2 = await login("optional-admin2@example.com");
    expect((await get(t2, "/v1/auth/me")).statusCode).toBe(200); // housekeeping stays reachable
    expect((await get(t2, "/v1/auth/mfa/status")).json()).toMatchObject({ required: false, enrolled: true, assured: false, next: "challenge" });
    const blocked = await tenantRoute(t2);
    expect(blocked.statusCode).toBe(403);
    expect(blocked.json().error.code).toBe("mfa_required");
    expect(blocked.json().error.message).toMatch(/verification/);
    // it cannot be switched off before the code is given
    expect((await post(t2, "/v1/auth/mfa/disable", { code: "123456" })).json().error.code).toBe("mfa_required");
    // a wrong code is refused (and counted), the right one opens the session
    expect((await post(t2, "/v1/auth/mfa/challenge", { code: "000000" })).statusCode).toBe(401);
    await freshStep(uid.admin2!);
    expect((await post(t2, "/v1/auth/mfa/challenge", { code: computeTotpCode(secret) })).statusCode).toBe(200);
    expect((await tenantRoute(t2)).statusCode).toBe(200);
    expect((await get(t2, "/v1/auth/mfa/status")).json()).toMatchObject({ assured: true, next: "none" });
  });

  it("a recovery code opens the session of a person who lost their phone", async () => {
    const t1 = await login("optional-admin3@example.com");
    const { recoveryCodes } = await enrol(t1);
    const t2 = await login("optional-admin3@example.com");
    expect((await tenantRoute(t2)).json().error.code).toBe("mfa_required");
    expect((await post(t2, "/v1/auth/mfa/challenge", { recovery_code: recoveryCodes[0] })).statusCode).toBe(200);
    expect((await tenantRoute(t2)).statusCode).toBe(200);
    // each recovery code works once
    const t3 = await login("optional-admin3@example.com");
    expect((await post(t3, "/v1/auth/mfa/challenge", { recovery_code: recoveryCodes[0] })).statusCode).toBe(401);
    expect((await tenantRoute(t3)).json().error.code).toBe("mfa_required");
    // leave this account without a factor for the next test
    await ctx.pool.query(`UPDATE mfa_factors SET disabled_at = now() WHERE user_id = $1`, [uid.admin3]);
  });

  it("a teacher who sets it up is asked too: what a person chose is honoured whatever their role", async () => {
    const t1 = await login("optional-teacher2@example.com");
    expect((await get(t1, "/v1/auth/mfa/status")).json()).toMatchObject({ required: false, enrolled: false, next: "none" });
    await enrol(t1);
    const t2 = await login("optional-teacher2@example.com");
    expect((await get(t2, "/v1/auth/mfa/status")).json()).toMatchObject({ enrolled: true, next: "challenge" });
    expect((await tenantRoute(t2)).json().error.code).toBe("mfa_required");
  });

  it("turning it off puts the person back to not being asked, on every session, so nobody is locked out", async () => {
    const t1 = await login("optional-admin4@example.com");
    const { secret } = await enrol(t1);
    const t2 = await login("optional-admin4@example.com");
    await freshStep(uid.admin4!);
    expect((await post(t2, "/v1/auth/mfa/challenge", { code: computeTotpCode(secret) })).statusCode).toBe(200);

    await freshStep(uid.admin4!);
    const off = await post(t2, "/v1/auth/mfa/disable", { code: computeTotpCode(secret) });
    expect(off.statusCode, off.body).toBe(200);
    expect(off.json()).toMatchObject({ disabled: true });
    // the audit trail says who turned it off
    const ev = await ctx.pool.query(`SELECT count(*)::int n FROM security_audit_events WHERE event_type = 'auth.mfa.disabled' AND actor_user_id = $1`, [uid.admin4]);
    expect(ev.rows[0].n).toBe(1);

    // the session that turned it off, the one that set it up and a brand-new one all work, and none is asked for a code
    for (const token of [t2, t1, await login("optional-admin4@example.com")]) {
      expect((await get(token, "/v1/auth/mfa/status")).json()).toMatchObject({ required: false, enrolled: false, next: "none" });
      expect((await tenantRoute(token)).statusCode).toBe(200);
    }
  });

  it("a set-up that was started and never finished (a key, no first code) asks for nothing", async () => {
    const t1 = await login("admin-a@example.com");
    const e = await post(t1, "/v1/auth/mfa/totp/enroll");
    expect(e.statusCode, e.body).toBe(200);
    const t2 = await login("admin-a@example.com");
    expect((await get(t2, "/v1/auth/mfa/status")).json()).toMatchObject({ enrolled: false, assured: false, next: "none" });
    expect((await tenantRoute(t2)).statusCode).toBe(200);
  });

  it("a school administrator can still reset a teacher's lost device, and the teacher is then not asked", async () => {
    const t1 = await login("optional-teacher2@example.com"); // enrolled in the teacher test above
    expect((await tenantRoute(t1)).json().error.code).toBe("mfa_required");
    const admin = await login("admin-a@example.com");
    const r = await post(admin, "/v1/auth/mfa/admin-reset", { user_id: uid.teacher2, reason: "lost phone, identity verified at the office" });
    expect(r.statusCode, r.body).toBe(200);
    expect(r.json()).toMatchObject({ reset: true, factorsDisabled: 1 });
    // not enrolled any more, so not asked: the optional policy never locks a person out of a reset account (a teacher has no Transport
    // area, so the route answers a plain "forbidden" rather than a demand for a second step)
    expect((await tenantRoute(t1)).json().error.code).toBe("forbidden");
    expect((await get(t1, "/v1/auth/mfa/status")).json()).toMatchObject({ enrolled: false, next: "none" });
  });
});
