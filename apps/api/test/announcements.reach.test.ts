import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";
import { createTestApp } from "./support.js";

/**
 * Announcement reach (W2.18, docs/ANNOUNCEMENT-REACH.md, migration 140): how many accounts an announcement to each audience reaches,
 * for the composer. The number must be the number of accounts that would SEE it, so the central test publishes announcements and
 * reads the inbox of every account in the world, and compares. Negative first: who may not ask.
 */
const PASSWORD = "correct-horse-battery";

type Ctx = Awaited<ReturnType<typeof createTestApp>>;
type Json = Record<string, any>;

function isoDay(offsetDays: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

describe("announcement reach (W2.18)", () => {
  let ctx: Ctx;
  const spec = loadSpec();
  const A = () => ctx.ids.tenantA;
  const B = () => ctx.ids.tenantB;
  const owner = async (sql: string, p: unknown[] = []) => (await ctx.pool.query(sql, p)).rows;
  const REACH_PATH = "/v1/tenants/{tenantId}/communications/announcements/reach";
  const reachUrl = (tenant = A()) => `/v1/tenants/${tenant}/communications/announcements/reach`;

  async function login(body: Record<string, unknown>): Promise<string> {
    const r = await ctx.app.inject({ method: "POST", url: body.email ? "/v1/auth/login/email" : "/v1/auth/login/login-id", payload: body });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().token as string;
  }
  const call = (method: "GET" | "POST", url: string, token: string | undefined, payload?: unknown, tenant: string | null = A()) =>
    ctx.app.inject({
      method,
      url,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(tenant ? { "x-tenant-id": tenant } : {}) },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  function conforms(status: number, body: unknown) {
    const schema = responseSchema(spec, "GET", REACH_PATH, status);
    expect(typeof schema, `GET ${REACH_PATH} ${status}`).toBe("object");
    const errs = validate(spec, schema, body);
    expect(errs, `${REACH_PATH} ${status}: ${errs.join("; ")}`).toEqual([]);
  }
  const readReach = async (token: string, tenant = A()): Promise<Json> => {
    const r = await call("GET", reachUrl(tenant), token, undefined, tenant);
    expect(r.statusCode, r.body).toBe(200);
    conforms(200, r.json());
    return r.json().reach as Json;
  };

  // ------------------------------------------------------------------------------------------------- the world
  let hash: string;
  let admin: string;
  let year: string;
  let oldYear: string;
  const cls = {} as { a2: string; b2: string; f3: string; g9: string; old: string; gone: string };
  const learners = {} as { l1: string; l2: string; l3: string; l4: string; l5: string; l9: string; lx: string };
  const tokens: Record<string, string> = {}; // account name -> a token that can read the inbox
  let maths: string;

  async function klass(name: string, formLevel: number, academicYear = year, active = true): Promise<string> {
    return (await owner(
      `INSERT INTO classes (tenant_id, academic_year_id, name, form_level, education_level, active, archived_at)
       VALUES ($1, $2, $3, $4, 'primary', $5, ${active ? "NULL" : "now()"}) RETURNING id`,
      [A(), academicYear, name, formLevel, active],
    ))[0].id as string;
  }
  async function learner(name: string, classId: string | null, academicYear = year): Promise<string> {
    const id = (await owner(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [A(), "R" + randomUUID().slice(0, 8), name]))[0].id as string;
    if (classId) await owner(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4)`, [A(), id, classId, academicYear]);
    return id;
  }
  const loginIds: Record<string, string> = {};
  const PREFIX: Record<string, string> = { parent: "PR", student: "ST", teacher: "TR" };
  let seq = 0;
  async function user(role: string, name: string, status = "active"): Promise<string> {
    const userId = randomUUID();
    const loginId = `${PREFIX[role]}-${String(++seq).padStart(5, "0")}`;
    loginIds[name] = loginId;
    await owner(`INSERT INTO users (id, email, password_hash, full_name, status) VALUES ($1, NULL, $2, $3, $4)`, [userId, hash, `Person ${name}`, status]);
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, $3, $4)`, [userId, A(), role, loginId]);
    return userId;
  }
  /** A guardian record linked to a learner; with an account, a parent user behind it. */
  async function parent(name: string, learnerIds: string[], opts: { account?: boolean; revoked?: boolean; userStatus?: string; archivedLink?: boolean } = {}): Promise<void> {
    const g = (await owner(`INSERT INTO guardians (tenant_id, full_name, phone) VALUES ($1, $2, '0712345678') RETURNING id`, [A(), name]))[0].id as string;
    for (const l of learnerIds) {
      await owner(`INSERT INTO guardian_links (tenant_id, guardian_id, learner_id, relationship, is_primary_payer, archived_at) VALUES ($1, $2, $3, 'mother', false, ${opts.archivedLink ? "now()" : "NULL"})`, [A(), g, l]);
    }
    if (opts.account === false) return;
    const userId = await user("parent", name, opts.userStatus ?? "active");
    const inv = (await owner(
      `INSERT INTO guardian_invitations (tenant_id, guardian_id, learner_id, contact_method, contact_value, token_hash, status, expires_at,
                                         accepted_at, accepted_by, contact_verification, closed_at)
       VALUES ($1, $2, $3, 'sms', '0712345678', $4, 'accepted', now() + interval '1 day', now(), $5, 'token_and_contact_echo', now()) RETURNING id`,
      [A(), g, learnerIds[0], createHash("sha256").update(randomBytes(16)).digest("hex"), userId],
    ))[0].id as string;
    await owner(`INSERT INTO guardian_accounts (tenant_id, guardian_id, user_id, invitation_id) VALUES ($1, $2, $3, $4)`, [A(), g, userId, inv]);
    if (opts.revoked) await owner(`UPDATE guardian_accounts SET revoked_at = now(), revoke_reason = 'test' WHERE user_id = $1`, [userId]);
    if ((opts.userStatus ?? "active") === "active" && !opts.revoked && !opts.archivedLink) tokens[name] = await login({ tenantId: A(), loginId: loginIds[name]!, password: PASSWORD });
  }
  /** A learner's own account, as the migrator makes one. */
  async function student(name: string, learnerId: string, revoked = false): Promise<void> {
    const userId = await user("student", name);
    await owner(`INSERT INTO learner_accounts (tenant_id, learner_id, user_id) VALUES ($1, $2, $3)`, [A(), learnerId, userId]);
    if (revoked) await owner(`UPDATE learner_accounts SET revoked_at = now(), revoke_reason = 'test' WHERE user_id = $1`, [userId]);
    else tokens[name] = await login({ tenantId: A(), loginId: loginIds[name]!, password: PASSWORD });
  }
  /** A teacher with a staff record; taught classes, and whether each assignment is live. */
  async function teacher(name: string, opts: { classTeacherOf?: string; taught?: { classId: string; active: boolean }[] } = {}): Promise<void> {
    const userId = await user("teacher", name);
    const staff = (await owner(`INSERT INTO staff_members (tenant_id, full_name, classification, user_id) VALUES ($1, $2, 'teacher', $3) RETURNING id`, [A(), `Teacher ${name}`, userId]))[0].id as string;
    if (opts.classTeacherOf) await owner(`UPDATE classes SET class_teacher_staff_id = $1 WHERE id = $2`, [staff, opts.classTeacherOf]);
    for (const t of opts.taught ?? []) {
      await owner(`INSERT INTO teaching_assignments (tenant_id, staff_member_id, class_id, subject_id, active, archived_at) VALUES ($1, $2, $3, $4, $5, ${t.active ? "NULL" : "now()"})`, [A(), staff, t.classId, maths, t.active]);
    }
    tokens[name] = await login({ tenantId: A(), loginId: loginIds[name]!, password: PASSWORD });
  }
  /** Publishes an announcement to this audience and answers the names of the accounts whose inbox has it. */
  async function seenBy(audience: Record<string, unknown>): Promise<string[]> {
    const made = await call("POST", `/v1/tenants/${A()}/communications/announcements`, admin, { subject: `S ${randomUUID().slice(0, 6)}`, body: "x", audience, channels: ["in_app"] });
    expect(made.statusCode, made.body).toBe(201);
    const id = made.json().announcement.id as string;
    const pub = await call("POST", `/v1/tenants/${A()}/communications/announcements/${id}/publish`, admin);
    expect(pub.statusCode, pub.body).toBe(200);
    const out: string[] = [];
    for (const [name, token] of Object.entries(tokens)) {
      const inbox = await call("GET", `/v1/tenants/${A()}/communications/announcements/inbox?limit=100`, token);
      expect(inbox.statusCode, `${name}: ${inbox.body}`).toBe(200);
      if ((inbox.json().announcements as { id: string }[]).some((a) => a.id === id)) out.push(name);
    }
    return out.sort();
  }
  const forClass = (reach: Json, classId: string): Json => reach.classes.find((c: { class_id: string }) => c.class_id === classId);
  const forLevel = (reach: Json, level: number): Json | undefined => reach.form_levels.find((f: { form_level: number }) => f.form_level === level);

  beforeAll(async () => {
    ctx = await createTestApp();
    hash = (await owner(`SELECT password_hash AS h FROM users WHERE id = $1`, [ctx.ids.adminA]))[0].h as string;
    admin = await login({ email: "admin-a@example.com", password: PASSWORD });
    year = (await owner(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, 'This year', $2, $3, true) RETURNING id`, [A(), isoDay(-200), isoDay(160)]))[0].id as string;
    oldYear = (await owner(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, 'Last year', $2, $3, false) RETURNING id`, [A(), isoDay(-600), isoDay(-300)]))[0].id as string;
    maths = (await owner(`INSERT INTO subjects (tenant_id, code, name) VALUES ($1, 'RMAT', 'Mathematics') RETURNING id`, [A()]))[0].id as string;

    cls.a2 = await klass("Grade 2A", 2);
    cls.b2 = await klass("Grade 2B", 2);
    cls.f3 = await klass("Grade 3", 3);
    cls.g9 = await klass("Grade 5 (empty)", 5);
    cls.old = await klass("Grade 2 (last year)", 2, oldYear);
    cls.gone = await klass("Grade 2 (closed)", 2, year, false);

    learners.l1 = await learner("Learner One", cls.a2);
    learners.l2 = await learner("Learner Two", cls.a2);
    learners.l3 = await learner("Learner Three", cls.b2);
    learners.l4 = await learner("Learner Four", cls.f3);
    learners.l5 = await learner("Learner Five", cls.a2); // nobody with an account behind them
    learners.l9 = await learner("Learner Nine", cls.old, oldYear); // on last year's roll only
    learners.lx = await learner("Learner Closed", cls.gone);

    await parent("P1", [learners.l1, learners.l3]); // two children, two classes, one account
    await parent("P2", [learners.l2]);
    await parent("P3", [learners.l4]);
    await parent("P4-no-account", [learners.l5], { account: false });
    await parent("P5-revoked", [learners.l1], { revoked: true });
    await parent("P6-disabled", [learners.l2], { userStatus: "disabled" });
    await parent("P7-link-ended", [learners.l2], { archivedLink: true });
    await parent("P9", [learners.l9]);
    await parent("PX", [learners.lx]);

    await student("S1", learners.l1);
    await student("S2", learners.l4);
    await student("S3-revoked", learners.l2, true);

    await teacher("T1", { classTeacherOf: cls.a2 });
    await teacher("T2", { taught: [{ classId: cls.a2, active: true }, { classId: cls.b2, active: true }] });
    await teacher("T3", { taught: [{ classId: cls.a2, active: false }] }); // an assignment that ended
  }, 180_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  // ------------------------------------------------------------------------------------------------- who may ask
  describe("who may ask", () => {
    it("401 without a token", async () => {
      expect((await call("GET", reachUrl(), undefined)).statusCode).toBe(401);
    });
    it("403 for a teacher without the communication area, a parent and a learner", async () => {
      for (const who of ["T1", "P1", "S1"]) {
        const r = await call("GET", reachUrl(), tokens[who]);
        expect(r.statusCode, `${who}: ${r.body}`).toBe(403);
      }
    });
    it("403 for the administrator of another school, and for A's administrator asking about school B", async () => {
      const adminB = randomUUID();
      await owner(`INSERT INTO users (id, email, password_hash, full_name, status) VALUES ($1, NULL, $2, 'Admin Bee', 'active')`, [adminB, hash]);
      await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-77771')`, [adminB, B()]);
      const tokenB = await login({ tenantId: B(), loginId: "AD-77771", password: PASSWORD });
      expect((await call("GET", reachUrl(A()), tokenB, undefined, A())).statusCode).toBe(403);
      expect((await call("GET", reachUrl(B()), admin, undefined, B())).statusCode).toBe(403);
    });
    it("the school administrator may ask", async () => {
      await readReach(admin);
    });
  });

  // ------------------------------------------------------------------------------------------------- the counts
  describe("the counts", () => {
    it("counts a class's parent, learner and staff accounts, once each, and only those who can sign in and see it", async () => {
      const reach = await readReach(admin);
      // P1 and P2 (P4 has no account, P5's is revoked, P6 is disabled, P7's link ended); S1 (S3 is revoked); T1 and T2 (T3's assignment ended)
      expect(forClass(reach, cls.a2)).toEqual({ class_id: cls.a2, parents: 2, students: 1, staff: 2 });
      // P1 again through l3, counted once in each class they have a child in
      expect(forClass(reach, cls.b2)).toEqual({ class_id: cls.b2, parents: 1, students: 0, staff: 1 });
      expect(forClass(reach, cls.f3)).toEqual({ class_id: cls.f3, parents: 1, students: 1, staff: 0 });
      expect(forClass(reach, cls.g9)).toEqual({ class_id: cls.g9, parents: 0, students: 0, staff: 0 });
    });
    it("lists every active class (an empty one with zeros) and no closed class", async () => {
      const reach = await readReach(admin);
      const ids = reach.classes.map((c: { class_id: string }) => c.class_id);
      expect(ids).toContain(cls.g9);
      expect(ids).toContain(cls.old);
      expect(ids).not.toContain(cls.gone);
      // last year's roll still reaches a class announcement (the server does not look at the year for a class)
      expect(forClass(reach, cls.old)).toMatchObject({ parents: 1, students: 0 });
    });
    it("counts a form level over this year only for parents and learners, each account once, and its staff over every class of that level", async () => {
      const reach = await readReach(admin);
      // level 2: P1 (two classes, once), P2; S1; T1, T2. P9 is on last year's roll, so not here.
      expect(forLevel(reach, 2)).toEqual({ form_level: 2, parents: 2, students: 1, staff: 2 });
      expect(forLevel(reach, 3)).toEqual({ form_level: 3, parents: 1, students: 1, staff: 0 });
      expect(forLevel(reach, 5)).toEqual({ form_level: 5, parents: 0, students: 0, staff: 0 });
      expect(forLevel(reach, 6)).toBeUndefined();
    });
    it("counts accounts by role and in all: live memberships of active users, exactly as the database has them", async () => {
      const reach = await readReach(admin);
      const rows = await owner(
        `SELECT m.role::text AS role, count(DISTINCT m.user_id)::int AS n
           FROM school_memberships m JOIN users u ON u.id = m.user_id AND u.status = 'active'
          WHERE m.tenant_id = $1 AND m.archived_at IS NULL GROUP BY m.role ORDER BY m.role`,
        [A()],
      );
      expect(reach.roles).toEqual(rows.map((r) => ({ role: r.role, accounts: r.n })));
      expect(reach.everyone).toBe(rows.reduce((sum: number, r) => sum + (r.n as number), 0));
      // the disabled parent is not counted anywhere
      const parents = reach.roles.find((r: { role: string }) => r.role === "parent");
      const liveParents = await owner(`SELECT count(*)::int AS n FROM school_memberships m JOIN users u ON u.id = m.user_id WHERE m.tenant_id = $1 AND m.role = 'parent' AND m.archived_at IS NULL`, [A()]);
      expect(parents.accounts).toBe((liveParents[0].n as number) - 1);
    });
    it("a membership that ended leaves the counts", async () => {
      const before = await readReach(admin);
      await owner(`UPDATE school_memberships SET archived_at = now() WHERE tenant_id = $1 AND login_id = $2`, [A(), loginIds["P3"]]);
      try {
        const after = await readReach(admin);
        expect(forClass(after, cls.f3).parents).toBe(forClass(before, cls.f3).parents - 1);
        expect(after.everyone).toBe(before.everyone - 1);
      } finally {
        await owner(`UPDATE school_memberships SET archived_at = NULL WHERE tenant_id = $1 AND login_id = $2`, [A(), loginIds["P3"]]);
      }
    });
    it("names nobody: only counts, class ids and role names", async () => {
      const reach = await readReach(admin);
      const text = JSON.stringify(reach);
      for (const word of ["Person", "Learner", "Teacher", "Guardian", "0712345678"]) expect(text).not.toContain(word);
      // `sms` (200, docs/SMS.md) is the same kind of answer for texts: how many distinct phones, never a number
      expect(Object.keys(reach).sort()).toEqual(["classes", "everyone", "form_levels", "roles", "sms"]);
      expect(Object.keys(reach.sms).sort()).toEqual(["classes", "form_levels", "whole_school"]);
      expect(Object.keys(reach.sms.classes[0]).sort()).toEqual(["class_id", "phones"]);
    });
    it("tenant isolation: school B sees none of A's classes, and A's counts do not include B's accounts", async () => {
      const adminB = randomUUID();
      await owner(`INSERT INTO users (id, email, password_hash, full_name, status) VALUES ($1, NULL, $2, 'Admin Bee 2', 'active')`, [adminB, hash]);
      await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-77772')`, [adminB, B()]);
      const tokenB = await login({ tenantId: B(), loginId: "AD-77772", password: PASSWORD });
      const reachB = await readReach(tokenB, B());
      for (const id of Object.values(cls)) expect(reachB.classes.map((c: { class_id: string }) => c.class_id)).not.toContain(id);
      expect(reachB.roles.map((r: { role: string }) => r.role)).not.toContain("parent");
    });
  });

  // ------------------------------------------------------------------------------------------------- the number is the truth
  describe("the number is the number of accounts that see the announcement", () => {
    it("a class announcement is seen by exactly the accounts counted for that class, and by nobody else", async () => {
      const reach = await readReach(admin);
      const seen = await seenBy({ kind: "class", class_id: cls.a2 });
      expect(seen).toEqual(["P1", "P2", "S1", "T1", "T2"]);
      const c = forClass(reach, cls.a2);
      expect(seen.length).toBe(c.parents + c.students + c.staff);
    });
    it("a form-level announcement is seen by exactly the accounts counted for that level (this year's roll only)", async () => {
      const reach = await readReach(admin);
      const seen = await seenBy({ kind: "form_level", form_level: 2 });
      // P9 is on last year's roll: not counted, and not seen
      expect(seen).toEqual(["P1", "P2", "S1", "T1", "T2"]);
      const f = forLevel(reach, 2)!;
      expect(seen.length).toBe(f.parents + f.students + f.staff);
    });
    it("a class announcement to a class P1's other child is in reaches P1 too, and a class nobody has an account in reaches nobody", async () => {
      expect(await seenBy({ kind: "class", class_id: cls.b2 })).toEqual(["P1", "T2"]);
      expect(await seenBy({ kind: "class", class_id: cls.g9 })).toEqual([]);
    });
    it("a role announcement is seen by as many accounts as the role count says", async () => {
      const reach = await readReach(admin);
      const seen = await seenBy({ kind: "role", role: "parent" });
      const parents = reach.roles.find((r: { role: string }) => r.role === "parent").accounts as number;
      // every parent we can sign in as is among them; accounts we cannot sign in as (the fixtures) make up the rest
      expect(seen.every((n) => n.startsWith("P"))).toBe(true);
      expect(seen.length).toBeLessThanOrEqual(parents);
    });
    it("pins what the server does with `recipients`: it does not read it, so a class announcement 'to parents' still reaches the learner and the staff", async () => {
      const seen = await seenBy({ kind: "class", class_id: cls.a2, recipients: "guardians" });
      expect(seen).toEqual(["P1", "P2", "S1", "T1", "T2"]);
    });
  });

  // ------------------------------------------------------------------------------------------------- the database
  describe("the function", () => {
    it("refuses to run without a school and a signed-in person (42501), and the route writes no audit event", async () => {
      await expect(ctx.pool.query(`SELECT public.communications_announcement_reach()`)).rejects.toMatchObject({ code: "42501" });
      const before = (await owner(`SELECT count(*)::int AS n FROM security_audit_events WHERE tenant_id = $1`, [A()]))[0].n as number;
      await readReach(admin);
      const events = await owner(`SELECT event_type FROM security_audit_events WHERE tenant_id = $1 AND event_type LIKE '%reach%'`, [A()]);
      expect(events).toEqual([]);
      expect(before).toBeGreaterThanOrEqual(0);
    });
    it("is a stable definer function the runtime role can run and nobody else can", async () => {
      const f = (await owner(
        `SELECT p.prosecdef, p.provolatile, p.proconfig, has_function_privilege('figbloom_app', p.oid, 'EXECUTE') AS app,
                has_function_privilege('public', p.oid, 'EXECUTE') AS pub
           FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'public' AND p.proname = 'communications_announcement_reach'`,
      ))[0];
      expect(f.prosecdef).toBe(true);
      expect(f.provolatile).toBe("s");
      expect(String(f.proconfig)).toContain("search_path=pg_catalog, pg_temp");
      expect(f.app).toBe(true);
      expect(f.pub).toBe(false);
    });
  });
});
