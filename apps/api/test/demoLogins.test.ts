import { execFileSync } from "node:child_process";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type FixtureIds } from "./support.js";

// A test-only password: it meets the API's rules (10+ characters, a letter and a digit). Not any real account's password.
const DEMO_PASSWORD = "Demo-test-pass-2026";
const SLUG = "school-a";

type Entry = { login_id?: string; role: string; name: string; email?: string; areas?: string[]; title?: string };
type Run = { code: number; out: string };

describe("demo logins for one school (scripts/demo-logins.mjs, the ops task's demo-logins command)", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  let learnerOne = "";
  let learnerTwo = "";

  const env = (entries: unknown, over: Record<string, string> = {}): NodeJS.ProcessEnv => ({
    ...process.env,
    MIGRATION_DATABASE_URL: process.env.MIGRATION_DATABASE_URL!,
    DEMO_SCHOOL_SLUG: SLUG,
    FIGBLOOM_DEMO_LOGINS_CONFIRM: "yes",
    DEMO_LOGINS: typeof entries === "string" ? entries : JSON.stringify(entries),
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
  const counts = async () =>
    (await ctx.pool.query(`SELECT (SELECT count(*) FROM users)::int AS users, (SELECT count(*) FROM school_memberships)::int AS memberships,
        (SELECT count(*) FROM account_tokens)::int AS tokens, (SELECT count(*) FROM staff_members)::int AS staff,
        (SELECT count(*) FROM security_audit_events WHERE event_type = 'demo.login.created')::int AS audits`)).rows[0];
  const complete = (token: string, password: string) =>
    ctx.app.inject({ method: "POST", url: "/v1/auth/password-reset/complete", payload: { token, password } });
  const loginId = (id: string, password = DEMO_PASSWORD) =>
    ctx.app.inject({ method: "POST", url: "/v1/auth/login/login-id", payload: { tenantId: ids.tenantA, loginId: id, password } });
  const me = async (token: string) => {
    const r = await ctx.app.inject({ method: "GET", url: "/v1/auth/me", headers: { authorization: `Bearer ${token}` } });
    expect(r.statusCode, r.body).toBe(200);
    return r.json();
  };

  const people: Entry[] = [
    { login_id: "TC-0101", role: "teacher", name: "Demo Teacher" },
    { login_id: "SF-0101", role: "staff", name: "Demo Librarian", title: "Librarian", areas: ["inventory"] },
    { login_id: "SF-0102", role: "staff", name: "Demo Guard", areas: ["visitors"] },
    { login_id: "SF-0108", role: "staff", name: "Demo Bursar", areas: ["fees"] },
    { login_id: "BD-0101", role: "driver", name: "Demo Driver" },
    { login_id: "PT-0101", role: "parent", name: "Demo Parent" },
    { login_id: "ST-0101", role: "student", name: "Demo Student" },
    { role: "school_admin", name: "Demo Head", email: "head@demo.example" },
    { role: "org_admin", name: "Demo Group Owner", email: "group@demo.example" },
  ];

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const q = (sql: string, p: unknown[] = []) => ctx.pool.query(sql, p);
    // The records the logins attach to, as the copy tool leaves them: staff, a guardian linked to a learner, learners.
    await q(`INSERT INTO staff_members (tenant_id, full_name, staff_title, classification) VALUES
      ($1, 'Demo Teacher', 'Class teacher', 'teacher'), ($1, 'Demo Librarian', 'Librarian', 'staff'),
      ($1, 'Demo Guard', 'Guard', 'staff'), ($1, 'Demo Bursar', 'Bursar', 'staff'), ($1, 'Demo Driver', 'Bus driver', 'driver')`, [ids.tenantA]);
    await q(`INSERT INTO staff_members (tenant_id, full_name, staff_title, classification, email) VALUES ($1, 'Demo Head', 'Head Teacher', 'school_admin', 'head@demo.example')`, [ids.tenantA]);
    learnerOne = (await q(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, 'D-1', 'Demo Child', 'female') RETURNING id`, [ids.tenantA])).rows[0].id;
    learnerTwo = (await q(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, 'D-2', 'Demo Student', 'male') RETURNING id`, [ids.tenantA])).rows[0].id;
    const guardian = (await q(`INSERT INTO guardians (tenant_id, full_name) VALUES ($1, 'Demo Parent') RETURNING id`, [ids.tenantA])).rows[0].id;
    await q(`INSERT INTO guardian_links (tenant_id, guardian_id, learner_id, relationship) VALUES ($1, $2, $3, 'mother')`, [ids.tenantA, guardian, learnerOne]);
    await q(`INSERT INTO guardians (tenant_id, full_name) VALUES ($1, 'Unlinked Parent')`, [ids.tenantA]);
    // Two staff records with one name: never guess which person is meant.
    await q(`INSERT INTO staff_members (tenant_id, full_name, classification) VALUES ($1, 'Twin Name', 'staff'), ($1, 'Twin Name', 'staff')`, [ids.tenantA]);
  }, 180_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("refuses, and writes nothing, without the confirmation, for a bad school, a bad list, and for anything it cannot match exactly", async () => {
    const before = await counts();
    const t = { login_id: "TC-0102", role: "teacher", name: "Demo Teacher" };
    expect(run(env([t], { FIGBLOOM_DEMO_LOGINS_CONFIRM: "no" })).code).toBe(2);
    expect(run(env([t], { FIGBLOOM_DEMO_LOGINS_CONFIRM: "" })).code).toBe(2);
    expect(run(env([t], { MIGRATION_DATABASE_URL: "" })).code).toBe(2);
    expect(run(env([t], { DEMO_SCHOOL_SLUG: "Not A Slug" })).code).toBe(2);
    expect(run(env([t], { DEMO_SCHOOL_SLUG: "no-such-school" })).out).toMatch(/no school has the slug/);
    expect(run(env("not json")).code).toBe(2);
    expect(run(env([])).code).toBe(2);
    expect(run(env([{ role: "janitor", login_id: "SF-0201", name: "X" }])).out).toMatch(/role must be one of/);
    expect(run(env([{ role: "teacher", name: "Demo Teacher" }])).out).toMatch(/login_id is required/);
    expect(run(env([{ role: "teacher", login_id: "tc-1", name: "Demo Teacher" }])).out).toMatch(/two capital letters/);
    expect(run(env([{ role: "teacher", login_id: "TC-0102", name: "Demo Teacher", email: "t@demo.example" }])).out).toMatch(/only an org_admin or a school_admin takes an e-mail/);
    expect(run(env([{ role: "staff", login_id: "SF-0201", name: "Demo Guard", areas: ["everything"] }])).out).toMatch(/areas must list admin areas/);
    expect(run(env([{ role: "driver", login_id: "BD-0201", name: "Demo Driver", areas: ["fees"] }])).out).toMatch(/only a teacher or staff member takes areas/);
    expect(run(env([{ role: "org_admin", name: "Owner" }])).out).toMatch(/needs an e-mail/);
    expect(run(env([t, { ...t }])).out).toMatch(/listed twice/);
    expect(run(env([{ role: "student", login_id: "ST-0201", name: "Nobody Here" }])).out).toMatch(/no learner named/);
    expect(run(env([{ role: "parent", login_id: "PT-0201", name: "Nobody Here" }])).out).toMatch(/no guardian named/);
    expect(run(env([{ role: "parent", login_id: "PT-0201", name: "Unlinked Parent" }])).out).toMatch(/not linked to a learner/);
    expect(run(env([{ role: "staff", login_id: "SF-0201", name: "Twin Name" }])).out).toMatch(/more than one a staff record/);
    // A login id that already belongs to somebody else (the fixture's TC-0001 is Teacher A), and an e-mail that does.
    expect(run(env([{ role: "teacher", login_id: "TC-0001", name: "Not Teacher A" }])).out).toMatch(/belongs to somebody else/);
    expect(run(env([{ role: "school_admin", email: "admin-a@example.com", name: "Someone Else" }])).out).toMatch(/belongs to somebody else/);
    expect(run(env([{ role: "org_admin", email: "super@example.com", name: "Super Admin" }])).out).toMatch(/belongs to somebody else/);
    // One bad entry rolls the whole run back: the good one before it is not kept.
    const mixed = run(env([t, { role: "student", login_id: "ST-0201", name: "Nobody Here" }]));
    expect(mixed.code).toBe(2);
    expect(await counts()).toEqual(before);
  });

  it("makes every login with its exact id, links it to the existing record, gives areas, and chooses no password", async () => {
    const before = await counts();
    const r = run(env(people));
    expect(r.code, r.out).toBe(0);
    const t = tokens(r.out);
    expect(Object.keys(t).sort()).toEqual(["BD-0101", "PT-0101", "SF-0101", "SF-0102", "SF-0108", "ST-0101", "TC-0101", "group@demo.example", "head@demo.example"].sort());
    // A token is 64 hex characters, and no line carries a password.
    for (const v of Object.values(t)) expect(v).toMatch(/^[0-9a-f]{64}$/);
    expect(r.out).not.toMatch(/Demo-test-pass|password_hash|\$argon2/);
    const after = await counts();
    expect(after.users - before.users).toBe(9);
    expect(after.audits - before.audits).toBe(9);
    expect(after.staff).toBe(before.staff); // every staff record already existed, so none was created

    const q = (sql: string, p: unknown[] = []) => ctx.pool.query(sql, p);
    // Nobody can sign in yet: the password is a placeholder until the API sets one.
    expect((await loginId("TC-0101")).statusCode).toBe(401);
    const m = await q(`SELECT m.login_id, m.role, u.status, u.email, u.must_change_password FROM school_memberships m JOIN users u ON u.id = m.user_id WHERE m.tenant_id = $1 AND m.login_id = ANY($2)`, [
      ids.tenantA, ["TC-0101", "SF-0101", "SF-0102", "SF-0108", "BD-0101", "PT-0101", "ST-0101"],
    ]);
    expect(m.rowCount).toBe(7);
    for (const row of m.rows) {
      expect(row.status).toBe("invited");
      expect(row.email).toBeNull(); // a login-id account has no e-mail
      expect(row.must_change_password).toBe(false);
    }
    const links = await q(
      `SELECT s.full_name, m.login_id FROM staff_members s JOIN school_memberships m ON m.user_id = s.user_id AND m.tenant_id = s.tenant_id WHERE s.tenant_id = $1 ORDER BY m.login_id NULLS FIRST`,
      [ids.tenantA],
    );
    expect(links.rows.map((x) => `${x.login_id ?? "email"}:${x.full_name}`)).toEqual(
      expect.arrayContaining(["BD-0101:Demo Driver", "SF-0101:Demo Librarian", "SF-0102:Demo Guard", "SF-0108:Demo Bursar", "TC-0101:Demo Teacher", "email:Demo Head"]),
    );
    const areas = await q(`SELECT m.login_id, g.area FROM staff_area_grants g JOIN school_memberships m ON m.user_id = g.user_id AND m.tenant_id = g.tenant_id WHERE g.tenant_id = $1 ORDER BY m.login_id`, [ids.tenantA]);
    expect(areas.rows).toEqual([
      { login_id: "SF-0101", area: "inventory" }, { login_id: "SF-0102", area: "visitors" }, { login_id: "SF-0108", area: "fees" },
    ]);
    expect((await q(`SELECT 1 FROM learner_accounts a JOIN school_memberships m ON m.user_id = a.user_id WHERE a.learner_id = $1 AND m.login_id = 'ST-0101'`, [learnerTwo])).rowCount).toBe(1);
    expect((await q(`SELECT 1 FROM guardian_accounts a JOIN school_memberships m ON m.user_id = a.user_id WHERE m.login_id = 'PT-0101'`)).rowCount).toBe(1);
    expect((await q(`SELECT 1 FROM organization_memberships o JOIN users u ON u.id = o.user_id WHERE u.email = 'group@demo.example' AND o.organization_id = $1`, [ids.orgA])).rowCount).toBe(1);
  });

  it("the API sets each password under its own rules: one with no digit is refused, one with a digit works, and every login signs in", async () => {
    const t = tokens(run(env(people.slice(0, 1))).out); // re-arms the one not-yet-active login with a fresh token
    expect(Object.keys(t)).toEqual(["TC-0101"]);
    const weak = await complete(t["TC-0101"]!, "demo-test-pass"); // no digit
    expect(weak.statusCode).toBe(400);
    expect(weak.body).toMatch(/letters and numbers|password_policy/i);
    const everyone = tokens(run(env(people)).out);
    expect(Object.keys(everyone)).toHaveLength(9);
    for (const [key, token] of Object.entries(everyone)) {
      const done = await complete(token, DEMO_PASSWORD);
      expect(done.statusCode, `${key}: ${done.body}`).toBe(200);
    }
    const roles: Record<string, string> = { "TC-0101": "teacher", "SF-0101": "staff", "SF-0102": "staff", "SF-0108": "staff", "BD-0101": "driver", "PT-0101": "parent", "ST-0101": "student" };
    for (const [id, role] of Object.entries(roles)) {
      const s = await loginId(id);
      expect(s.statusCode, `${id}: ${s.body}`).toBe(200);
      const profile = await me(s.json().token);
      expect(JSON.stringify(profile)).toContain(role);
    }
    expect((await loginId("TC-0101", "wrong-password1")).statusCode).toBe(401);
    for (const email of ["head@demo.example", "group@demo.example"]) {
      const s = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email, password: DEMO_PASSWORD } });
      expect(s.statusCode, `${email}: ${s.body}`).toBe(200);
    }
  });

  it("a run after the passwords are set changes nothing and cannot reset an active account", async () => {
    const before = await counts();
    const again = run(env(people));
    expect(again.code, again.out).toBe(0);
    expect(tokens(again.out)).toEqual({});
    expect(again.out).toMatch(/already set up, left alone/);
    expect(await counts()).toEqual(before);
    // The old password still works: nothing was reset.
    expect((await loginId("TC-0101")).statusCode).toBe(200);
  });

  it("a staff record that does not exist yet is created, and a suspended school is refused", async () => {
    const r = run(env([{ role: "staff", login_id: "SF-0103", name: "Brand New Receptionist", title: "Receptionist", areas: ["visitors"] }]));
    expect(r.code, r.out).toBe(0);
    expect(r.out).toMatch(/so one was created/);
    const row = await ctx.pool.query(`SELECT s.staff_title, s.classification, s.active FROM staff_members s WHERE s.tenant_id = $1 AND s.full_name = 'Brand New Receptionist'`, [ids.tenantA]);
    expect(row.rows).toEqual([{ staff_title: "Receptionist", classification: "staff", active: true }]);
    await ctx.pool.query(`UPDATE tenants SET status = 'suspended' WHERE id = $1`, [ids.tenantA]);
    try {
      expect(run(env([{ role: "staff", login_id: "SF-0104", name: "Demo Guard" }])).out).toMatch(/is suspended/);
    } finally {
      await ctx.pool.query(`UPDATE tenants SET status = 'active' WHERE id = $1`, [ids.tenantA]);
    }
  });
  describe("activating the school (DEMO_ACTIVATE_SCHOOL=yes)", () => {
    const head = (n: string): Entry => ({ role: "school_admin", name: `Head ${n}`, email: `head-${n}@demo.example` });
    const status = async (slug: string) => (await ctx.pool.query(`SELECT status FROM tenants WHERE slug = $1`, [slug])).rows[0].status as string;
    const activations = async (slug: string) =>
      (await ctx.pool.query(`SELECT count(*)::int AS n FROM security_audit_events e JOIN tenants t ON t.id = e.tenant_id WHERE t.slug = $1 AND e.event_type = 'demo.school.activated'`, [slug])).rows[0].n as number;
    const school = (slug: string, st: string) =>
      ctx.pool.query(`INSERT INTO tenants (organization_id, name, slug, status) VALUES ($1, $2, $3, $4)`, [ids.orgA, `School ${slug}`, slug, st]);

    it("changes nothing unless asked, and only takes the exact value yes", async () => {
      await school("onb-plain", "onboarding");
      const r = run(env([head("plain")], { DEMO_SCHOOL_SLUG: "onb-plain" }));
      expect(r.code, r.out).toBe(0);
      expect(await status("onb-plain")).toBe("onboarding"); // the head was made, the school was not touched
      for (const v of ["true", "YES", "1", "y"]) expect(run(env([head("plain2")], { DEMO_SCHOOL_SLUG: "onb-plain", DEMO_ACTIVATE_SCHOOL: v })).out).toMatch(/must be exactly "yes"/);
      expect(await status("onb-plain")).toBe("onboarding");
    });

    it("refuses a school that has no administrator, and writes nothing", async () => {
      await school("onb-empty", "onboarding");
      const before = await counts();
      const r = run(env([{ role: "teacher", login_id: "TC-0301", name: "Lone Teacher" }], { DEMO_SCHOOL_SLUG: "onb-empty", DEMO_ACTIVATE_SCHOOL: "yes" }));
      expect(r.code).toBe(2);
      expect(r.out).toMatch(/no administrator yet/);
      expect(await status("onb-empty")).toBe("onboarding");
      expect(await counts()).toEqual(before); // the teacher made in the same run was rolled back too
    });

    it("activates an onboarding school in the run that makes its head teacher, audits it, and a second run changes nothing", async () => {
      await school("onb-ready", "onboarding");
      const r = run(env([head("ready")], { DEMO_SCHOOL_SLUG: "onb-ready", DEMO_ACTIVATE_SCHOOL: "yes" }));
      expect(r.code, r.out).toBe(0);
      expect(r.out).toMatch(/activated \(was onboarding\)/);
      expect(await status("onb-ready")).toBe("active");
      expect(await activations("onb-ready")).toBe(1);
      const audit = (await ctx.pool.query(`SELECT e.detail FROM security_audit_events e JOIN tenants t ON t.id = e.tenant_id WHERE t.slug = 'onb-ready' AND e.event_type = 'demo.school.activated'`)).rows[0].detail;
      expect(audit).toMatchObject({ from: "onboarding", to: "active" });
      const again = run(env([head("ready")], { DEMO_SCHOOL_SLUG: "onb-ready", DEMO_ACTIVATE_SCHOOL: "yes" }));
      expect(again.code, again.out).toBe(0);
      expect(again.out).toMatch(/status is active, left as it is/);
      expect(await activations("onb-ready")).toBe(1);
    });

    it("activates a school whose head teacher already exists from an earlier run (the logins made, the school still onboarding)", async () => {
      await school("onb-later", "onboarding");
      expect(run(env([head("later")], { DEMO_SCHOOL_SLUG: "onb-later" })).code).toBe(0);
      expect(await status("onb-later")).toBe("onboarding");
      const r = run(env([head("later")], { DEMO_SCHOOL_SLUG: "onb-later", DEMO_ACTIVATE_SCHOOL: "yes" }));
      expect(r.code, r.out).toBe(0);
      expect(await status("onb-later")).toBe("active");
    });

    it("leaves a school that is not onboarding exactly as it is", async () => {
      for (const st of ["setup_stalled", "trial", "overdue", "active"]) {
        const slug = `st-${st.replace("_", "-")}`;
        await school(slug, st);
        const r = run(env([head(st.replace("_", ""))], { DEMO_SCHOOL_SLUG: slug, DEMO_ACTIVATE_SCHOOL: "yes" }));
        expect(r.code, r.out).toBe(0);
        expect(r.out).toContain(`status is ${st}, left as it is`);
        expect(await status(slug)).toBe(st);
        expect(await activations(slug)).toBe(0);
      }
    });
  });
});
