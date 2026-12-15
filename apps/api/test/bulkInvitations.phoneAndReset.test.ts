import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestApp } from "./support.js";

/**
 * The two bulk routes added after migration 150, through the real figbloom_app login:
 *   POST /v1/tenants/{tenantId}/bulk-invitations/guardians-phone  (a one-time code to share by hand, no SMS provider)
 *   POST /v1/tenants/{tenantId}/bulk-student-accounts/reset-passwords
 * Negative first (who may not), then the rules. One person the database refuses must never take the others down with it:
 * a failed statement poisons a transaction, so each person is its own.
 */
const PASSWORD = "correct-horse-battery";
const GHOST = "00000000-0000-4000-8000-0000000000aa";

describe("bulk guardians-by-phone and bulk learner password reset", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let admin: string;
  let adminB: string;
  let teacher: string;
  let parent: string;

  const A = () => ctx.ids.tenantA;
  const B = () => ctx.ids.tenantB;
  const owner = async (sql: string, p: unknown[] = []) => (await ctx.pool.query(sql, p)).rows;
  const count = async (sql: string, p: unknown[] = []) => Number((await owner(sql, p))[0].n);
  const post = (path: string, token: string | undefined, payload: unknown, tenant = A()) =>
    ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${tenant}${path}`,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), "x-tenant-id": tenant },
      payload: payload as Record<string, unknown>,
    });
  async function login(body: Record<string, unknown>): Promise<string> {
    const r = await ctx.app.inject({ method: "POST", url: body.email ? "/v1/auth/login/email" : "/v1/auth/login/login-id", payload: body });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().token as string;
  }
  async function learner(o: { tenant?: string; name?: string } = {}): Promise<string> {
    return (await owner(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [o.tenant ?? A(), "P" + randomUUID().slice(0, 8), o.name ?? "Phone Learner"]))[0].id as string;
  }
  async function guardian(o: { phone?: string | null; link?: boolean; archived?: boolean; tenant?: string } = {}): Promise<{ id: string; learner: string }> {
    const tenant = o.tenant ?? A();
    const l = await learner({ tenant });
    const phone = o.phone === undefined ? "0712 345 678" : o.phone;
    const id = (await owner(`INSERT INTO guardians (tenant_id, full_name, email, phone) VALUES ($1, 'Phone Guardian Person', NULL, $2) RETURNING id`, [tenant, phone]))[0].id as string;
    if (o.link !== false) await owner(`INSERT INTO guardian_links (tenant_id, guardian_id, learner_id, relationship) VALUES ($1, $2, $3, 'mother')`, [tenant, id, l]);
    if (o.archived) await owner(`UPDATE guardians SET active = false, archived_at = now() WHERE id = $1`, [id]);
    return { id, learner: l };
  }
  const results = (r: { json(): any }) => r.json().results as Array<{ person_id: string; outcome: string; reason?: string; [k: string]: unknown }>;
  const outcomes = (r: { json(): any }) => results(r).map((x) => x.outcome);
  const nBulkEvents = () => count(`SELECT count(*) AS n FROM security_audit_events WHERE event_type = 'account.invitations.bulk'`);
  const nInvites = () => count(`SELECT count(*) AS n FROM guardian_invitations WHERE tenant_id = $1`, [A()]);

  beforeAll(async () => {
    ctx = await createTestApp();
    admin = await login({ email: "admin-a@example.com", password: PASSWORD });
    teacher = await login({ tenantId: A(), loginId: "TC-0001", password: PASSWORD });
    parent = await login({ tenantId: A(), loginId: "PT-0001", password: PASSWORD });
    const hash = (await owner(`SELECT password_hash AS h FROM users WHERE id = $1`, [ctx.ids.adminA]))[0].h as string;
    const id = randomUUID();
    await owner(`INSERT INTO users (id, email, password_hash, full_name, status) VALUES ($1, NULL, $2, 'Admin B', 'active')`, [id, hash]);
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-0902')`, [id, B()]);
    adminB = await login({ tenantId: B(), loginId: "AD-0902", password: PASSWORD });
  }, 120_000);
  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });
  beforeEach(async () => {
    await owner(`DELETE FROM auth_rate_buckets WHERE bucket_key LIKE 'bulk\\_%'`);
  });

  describe("who may not", () => {
    it("a teacher, a parent, nobody and another school's administrator are refused; nothing is made", async () => {
      const g = await guardian();
      const l = await learner();
      const before = [await nInvites(), await nBulkEvents()];
      for (const [who, token] of [["teacher", teacher], ["parent", parent], ["adminB naming A", adminB], ["anonymous", undefined]] as const) {
        const phone = await post("/bulk-invitations/guardians-phone", token, { guardians: [{ guardian_id: g.id }] });
        expect(phone.statusCode, `${who} phone: ${phone.body}`).toBe(token ? 403 : 401);
        const reset = await post("/bulk-student-accounts/reset-passwords", token, { learner_ids: [l] });
        expect(reset.statusCode, `${who} reset: ${reset.body}`).toBe(token ? 403 : 401);
      }
      expect([await nInvites(), await nBulkEvents()]).toEqual(before);
      expect(await count(`SELECT count(*) AS n FROM auth_rate_buckets WHERE bucket_key LIKE 'bulk\\_%'`)).toBe(0);
    });

    it("a malformed request is a 400: empty, a repeat, not a uuid, an unknown field", async () => {
      const g = await guardian();
      for (const body of [{ guardians: [] }, { guardians: [{ guardian_id: g.id }, { guardian_id: g.id }] }, { guardians: [{ guardian_id: "x" }] }, { guardians: [{ guardian_id: g.id }], extra: 1 }]) {
        expect((await post("/bulk-invitations/guardians-phone", admin, body)).statusCode, JSON.stringify(body)).toBe(400);
      }
      const l = await learner();
      for (const body of [{ learner_ids: [] }, { learner_ids: [l, l] }, { learner_ids: ["x"] }, { learner_ids: [l], extra: 1 }]) {
        expect((await post("/bulk-student-accounts/reset-passwords", admin, body)).statusCode, JSON.stringify(body)).toBe(400);
      }
    });
  });

  describe("guardians-phone", () => {
    it("makes a one-time code for each guardian with a phone and an active learner; partial success; no code in the audit event", async () => {
      const ok = await guardian();
      const noPhone = await guardian({ phone: null });
      const noLink = await guardian({ link: false });
      const archived = await guardian({ archived: true });
      const events0 = await nBulkEvents();
      const r = await post("/bulk-invitations/guardians-phone", admin, {
        guardians: [{ guardian_id: ok.id }, { guardian_id: noPhone.id }, { guardian_id: noLink.id }, { guardian_id: archived.id }, { guardian_id: GHOST }],
      });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.headers["cache-control"]).toContain("no-store");
      expect(outcomes(r)).toEqual(["created", "refused", "refused", "not_found", "not_found"]);
      expect(r.json().counts).toEqual({ requested: 5, created: 1, refused: 2, not_found: 2 });
      const made = results(r)[0]!.invitation as { id: string; token: string; delivery: string };
      expect(made.delivery).toBe("manual_sms_code");
      expect(made.token).toMatch(/\S{20,}/);
      const inv = (await owner(`SELECT contact_method, contact_value, learner_id, status FROM guardian_invitations WHERE guardian_id = $1`, [ok.id]))[0];
      expect(inv).toMatchObject({ contact_method: "sms", contact_value: "0712345678", learner_id: ok.learner, status: "pending" });
      expect(await nBulkEvents()).toBe(events0 + 1);
      const detail = (await owner(`SELECT detail FROM security_audit_events WHERE event_type = 'account.invitations.bulk' AND tenant_id = $1`, [A()])).at(-1)!.detail;
      expect(detail).toMatchObject({ kind: "guardians", mode: "phone_invite", requested: 5, created: 1, refused: 2, not_found: 2 });
      expect(JSON.stringify(detail)).not.toContain(made.token);
    });

    it("the learner defaults to the guardian's oldest active link; an archived learner is not chosen", async () => {
      const g = await guardian({ link: false });
      const archivedLearner = await learner();
      const liveLearner = await learner();
      await owner(`INSERT INTO guardian_links (tenant_id, guardian_id, learner_id, relationship, created_at) VALUES ($1, $2, $3, 'mother', now() - interval '2 days'), ($1, $2, $4, 'mother', now() - interval '1 day')`, [A(), g.id, archivedLearner, liveLearner]);
      await owner(`UPDATE learners SET active = false, archived_at = now() WHERE id = $1`, [archivedLearner]);
      const r = await post("/bulk-invitations/guardians-phone", admin, { guardians: [{ guardian_id: g.id }] });
      expect(r.statusCode, r.body).toBe(200);
      expect(outcomes(r)).toEqual(["created"]);
      expect((await owner(`SELECT learner_id FROM guardian_invitations WHERE guardian_id = $1`, [g.id]))[0].learner_id).toBe(liveLearner);
    });

    it("one guardian the database refuses (a learner who is not theirs) does not take the others down", async () => {
      const first = await guardian();
      const wrong = await guardian();
      const last = await guardian();
      const r = await post("/bulk-invitations/guardians-phone", admin, {
        guardians: [{ guardian_id: first.id }, { guardian_id: wrong.id, learner_id: first.learner }, { guardian_id: last.id }],
      });
      expect(r.statusCode, r.body).toBe(200);
      expect(outcomes(r)).toEqual(["created", "refused", "created"]);
      expect(await count(`SELECT count(*) AS n FROM guardian_invitations WHERE guardian_id = ANY($1::uuid[])`, [[first.id, wrong.id, last.id]])).toBe(2);
    });

    it("another school's guardian is not found", async () => {
      const other = await guardian({ tenant: B() });
      const r = await post("/bulk-invitations/guardians-phone", admin, { guardians: [{ guardian_id: other.id }] });
      expect(r.statusCode, r.body).toBe(200);
      expect(outcomes(r)).toEqual(["not_found"]);
      expect(await count(`SELECT count(*) AS n FROM guardian_invitations WHERE guardian_id = $1`, [other.id])).toBe(0);
    });
  });

  describe("reset-passwords", () => {
    async function withLogins(n: number): Promise<{ learners: string[]; passwords: Map<string, string>; loginIds: Map<string, string> }> {
      const learners: string[] = [];
      for (let i = 0; i < n; i += 1) learners.push(await learner());
      const r = await post("/bulk-student-accounts", admin, { learner_ids: learners });
      expect(r.statusCode, r.body).toBe(200);
      const passwords = new Map<string, string>();
      const loginIds = new Map<string, string>();
      for (const x of results(r)) {
        passwords.set(x.person_id, x.one_time_password as string);
        loginIds.set(x.person_id, x.login_id as string);
      }
      return { learners, passwords, loginIds };
    }

    it("sets a new one-time password for each learner with a login; the old one stops working; partial success; one event with counts", async () => {
      const { learners, passwords, loginIds } = await withLogins(2);
      const noLogin = await learner();
      const otherSchool = await learner({ tenant: B() });
      const events0 = await nBulkEvents();
      const r = await post("/bulk-student-accounts/reset-passwords", admin, { learner_ids: [learners[0]!, noLogin, learners[1]!, otherSchool, GHOST] });
      expect(r.statusCode, r.body).toBe(200);
      expect(r.headers["cache-control"]).toContain("no-store");
      expect(outcomes(r)).toEqual(["reset", "not_found", "reset", "not_found", "not_found"]);
      expect(r.json().counts).toEqual({ requested: 5, reset: 2, not_found: 3, refused: 0 });
      const fresh = results(r).filter((x) => x.outcome === "reset");
      for (const x of fresh) {
        expect(x.one_time_password).toMatch(/^[A-Za-z0-9]{12}$/);
        expect(x.one_time_password).not.toBe(passwords.get(x.person_id));
        expect(x.login_id).toBe(loginIds.get(x.person_id));
      }
      // the old password is dead, the new one signs in
      const old = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/login-id", payload: { tenantId: A(), loginId: fresh[0]!.login_id, password: passwords.get(fresh[0]!.person_id) } });
      expect(old.statusCode).toBe(401);
      await login({ tenantId: A(), loginId: fresh[0]!.login_id, password: fresh[0]!.one_time_password });
      expect(await nBulkEvents()).toBe(events0 + 1);
      const detail = (await owner(`SELECT detail FROM security_audit_events WHERE event_type = 'account.invitations.bulk' AND tenant_id = $1`, [A()])).at(-1)!.detail;
      expect(detail).toMatchObject({ kind: "learners", mode: "reset_passwords", requested: 5, reset: 2, not_found: 3, refused: 0 });
      // the passwords are not in the audit trail
      const trail = JSON.stringify(await owner(`SELECT detail FROM security_audit_events`));
      for (const x of fresh) expect(trail).not.toContain(x.one_time_password as string);
    });

    it("one learner the database refuses (no login) does not take the others down", async () => {
      const { learners } = await withLogins(2);
      const noLogin = await learner();
      const r = await post("/bulk-student-accounts/reset-passwords", admin, { learner_ids: [learners[0]!, noLogin, learners[1]!] });
      expect(r.statusCode, r.body).toBe(200);
      expect(outcomes(r)).toEqual(["reset", "not_found", "reset"]);
    });

    it("needs a recent sign-in: a session older than the re-authentication window is told to sign in again, and nothing is reset", async () => {
      const { learners } = await withLogins(1);
      const age = `UPDATE sessions SET created_at = created_at - interval '1 hour', expires_at = expires_at - interval '1 hour', reauthenticated_at = NULL WHERE user_id = $1`;
      await owner(age, [ctx.ids.adminA]);
      const r = await post("/bulk-student-accounts/reset-passwords", admin, { learner_ids: [learners[0]!] });
      expect(r.statusCode, r.body).toBe(403);
      expect(r.body).not.toContain("one_time_password");
      // signing in again (the re-authentication stamp) lets the same request through
      await owner(`UPDATE sessions SET reauthenticated_at = now() WHERE user_id = $1`, [ctx.ids.adminA]);
      const again = await post("/bulk-student-accounts/reset-passwords", admin, { learner_ids: [learners[0]!] });
      expect(again.statusCode, again.body).toBe(200);
      expect(outcomes(again)).toEqual(["reset"]);
    });
  });
});
