import { createHash, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";
import { createTestApp } from "./support.js";

/**
 * Homework hand-in (W2.1, docs/HOMEWORK-HAND-IN.md, migration 135), through the real figbloom_app login. A learner, or the parent of a
 * young learner, marks one piece of homework done for one learner and takes that back; the family and learner reads say whether each
 * item is done and by whom; a teacher's read counts the learners who have handed in. Negative first: who may not.
 */
const PASSWORD = "correct-horse-battery";
const OWN_PW = "my-own-passw0rd-1";

type Ctx = Awaited<ReturnType<typeof createTestApp>>;
type Json = Record<string, any>;

function isoDay(offsetDays: number): string {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
}

describe("homework hand-in (W2.1)", () => {
  let ctx: Ctx;
  const spec = loadSpec();
  const A = () => ctx.ids.tenantA;
  const B = () => ctx.ids.tenantB;
  const owner = async (sql: string, p: unknown[] = []) => (await ctx.pool.query(sql, p)).rows;

  async function login(body: Record<string, unknown>): Promise<string> {
    const r = await ctx.app.inject({ method: "POST", url: body.email ? "/v1/auth/login/email" : "/v1/auth/login/login-id", payload: body });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().token as string;
  }
  const call = (method: "GET" | "POST" | "PUT", url: string, token: string | undefined, payload?: unknown, tenant: string | null = A(), headers: Record<string, string> = {}) =>
    ctx.app.inject({
      method,
      url,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(tenant ? { "x-tenant-id": tenant } : {}), ...headers },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  const t = (path: string, tenant = A()) => `/v1/tenants/${tenant}${path}`;
  function conforms(method: string, specPath: string, status: number, body: unknown) {
    const schema = responseSchema(spec, method, specPath, status);
    expect(typeof schema, `${method} ${specPath} ${status}`).toBe("object");
    const errs = validate(spec, schema, body);
    expect(errs, `${specPath} ${status}: ${errs.join("; ")}`).toEqual([]);
  }
  const DONE_PATH = "/v1/tenants/{tenantId}/me/children/{learnerId}/homework/{homeworkId}/done";

  // ------------------------------------------------------------------------------------------------- the world
  let admin: string;
  let adminB: string;
  let teacher: string;
  let year: string;
  let term: string;
  let maths: string;
  let gradeTwo: string; // young: primary, year 2
  let pp1: string; // young: pre-primary
  let pgClass: string; // young: playgroup, the year before PP1 (migration 180)
  let gradeSix: string; // not young
  let noLevel: string; // no education level
  let noYear: string; // primary with no year
  let kid: string; // in Grade 2; parents P1 and P3, and a student login
  let mate: string; // in Grade 2; parent P2, and a student login
  let big: string; // in Grade 6; parent P1, and a student login
  let ppKid: string; // in PP1; parent P4
  let pgKid: string; // in Playgroup; parent P4
  let lvlKid: string; // no level; parent P4
  let yearKid: string; // primary, no year; parent P4
  let kidB: string; // school B
  let hwB: string; // school B's homework
  let p1: string;
  let p1User: string;
  let p2: string;
  let p3: string;
  let p3User: string;
  let p4: string;
  let pB: string;
  let kidLogin: { token: string; userId: string };
  let mateLogin: { token: string; userId: string };
  let bigLogin: { token: string; userId: string };

  async function klass(name: string, formLevel: number | null, level: string | null): Promise<string> {
    return (await owner(
      `INSERT INTO classes (tenant_id, academic_year_id, name, form_level, education_level) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [A(), year, name, formLevel, level],
    ))[0].id as string;
  }
  async function learner(tenant: string, name: string, classId: string | null, academicYear = year): Promise<string> {
    const id = (await owner(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [tenant, "H" + randomUUID().slice(0, 8), name]))[0].id as string;
    if (classId) await owner(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4)`, [tenant, id, classId, academicYear]);
    return id;
  }
  async function guardian(tenant: string): Promise<string> {
    return (await owner(`INSERT INTO guardians (tenant_id, full_name, phone) VALUES ($1, 'A Guardian', '0712345678') RETURNING id`, [tenant]))[0].id as string;
  }
  async function relate(tenant: string, g: string, l: string): Promise<void> {
    await owner(`INSERT INTO guardian_links (tenant_id, guardian_id, learner_id, relationship, is_primary_payer) VALUES ($1, $2, $3, 'mother', false)`, [tenant, g, l]);
  }
  /** A parent account linked to a guardian record, as the migrator (the accept flow itself is covered by guardian.invitations). */
  async function parentAccount(tenant: string, g: string, loginId: string): Promise<{ userId: string; token: string }> {
    const userId = randomUUID();
    const hash = (await owner(`SELECT password_hash AS h FROM users WHERE id = $1`, [ctx.ids.adminA]))[0].h as string;
    await owner(`INSERT INTO users (id, email, password_hash, full_name, status) VALUES ($1, NULL, $2, 'A Parent', 'active')`, [userId, hash]);
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'parent', $3)`, [userId, tenant, loginId]);
    const l = (await owner(`SELECT learner_id FROM guardian_links WHERE guardian_id = $1 AND archived_at IS NULL LIMIT 1`, [g]))[0].learner_id as string;
    const inv = (await owner(
      `INSERT INTO guardian_invitations (tenant_id, guardian_id, learner_id, contact_method, contact_value, token_hash, status, expires_at,
                                         accepted_at, accepted_by, contact_verification, closed_at)
       VALUES ($1, $2, $3, 'sms', '0712345678', $4, 'accepted', now() + interval '1 day', now(), $5, 'token_and_contact_echo', now()) RETURNING id`,
      [tenant, g, l, createHash("sha256").update(randomBytes(16)).digest("hex"), userId],
    ))[0].id as string;
    await owner(`INSERT INTO guardian_accounts (tenant_id, guardian_id, user_id, invitation_id) VALUES ($1, $2, $3, $4)`, [tenant, g, userId, inv]);
    return { userId, token: await login({ tenantId: tenant, loginId, password: PASSWORD }) };
  }
  /** A learner with a login the office made, who has signed in and replaced the one-time password. */
  async function studentLogin(learnerId: string): Promise<{ token: string; userId: string }> {
    const r = await call("POST", t(`/learners/${learnerId}/student-account`), admin);
    expect(r.statusCode, r.body).toBe(201);
    const made = r.json().account as { login_id: string; one_time_password: string; user_id: string };
    const token = await login({ tenantId: A(), loginId: made.login_id, password: made.one_time_password });
    const ch = await call("POST", "/v1/auth/password/change", token, { currentPassword: made.one_time_password, newPassword: OWN_PW }, null);
    expect(ch.statusCode, ch.body).toBe(200);
    return { token: await login({ tenantId: A(), loginId: made.login_id, password: OWN_PW }), userId: made.user_id };
  }
  /** Homework made through the API by the administrator. */
  async function homework(classId: string, title: string, dueOffset = 3, tenant = A(), subject = maths, termId = term, token = admin): Promise<string> {
    const r = await call("POST", t("/homework-items", tenant), token, { class_id: classId, subject_id: subject, term_id: termId, title, due_on: isoDay(dueOffset), body: `${title} instructions` }, tenant);
    expect(r.statusCode, r.body).toBe(201);
    return r.json().homework.id as string;
  }
  const put = (token: string | undefined, learnerId: string, homeworkId: string, body: unknown, tenant: string | null = A(), headers: Record<string, string> = {}) =>
    call("PUT", `/v1/tenants/${tenant ?? A()}/me/children/${learnerId}/homework/${homeworkId}/done`, token, body, tenant, headers);
  const mark = (token: string, learnerId: string, homeworkId: string, done = true) => put(token, learnerId, homeworkId, { done });
  const readHomework = async (token: string, learnerId: string, from?: string): Promise<Json> => {
    const r = await call("GET", t(`/me/children/${learnerId}/homework${from ? `?from=${from}` : ""}`), token);
    expect(r.statusCode, r.body).toBe(200);
    conforms("GET", "/v1/tenants/{tenantId}/me/children/{learnerId}/homework", 200, r.json());
    return r.json();
  };
  const itemOf = (page: Json, id: string): Json => page.homework.find((h: { id: string }) => h.id === id);
  const rowOf = async (homeworkId: string, learnerId: string): Promise<Json | undefined> =>
    (await owner(
      `SELECT id, xmin::text AS xmin, marked_by, marked_by_role, marked_at, cleared_at, cleared_by, updated_at FROM homework_submissions WHERE homework_id = $1 AND learner_id = $2`,
      [homeworkId, learnerId],
    ))[0];
  const row = async (homeworkId: string, learnerId: string): Promise<Json> => {
    const found = await rowOf(homeworkId, learnerId);
    if (!found) throw new Error(`no submission row for ${homeworkId} / ${learnerId}`);
    return found;
  };
  const eventsOf = async (type: string, homeworkId: string): Promise<Json[]> =>
    owner(`SELECT actor_user_id, detail FROM security_audit_events WHERE event_type = $1 AND tenant_id = $2 AND detail->>'homeworkId' = $3 ORDER BY occurred_at`, [type, A(), homeworkId]);
  const countOf = async (homeworkId: string, classId: string): Promise<number> => {
    const r = await call("GET", t(`/homework-items?classId=${classId}&limit=100`), admin);
    expect(r.statusCode, r.body).toBe(200);
    const item = r.json().homework.find((h: { id: string }) => h.id === homeworkId);
    expect(item, `homework ${homeworkId} in the list`).toBeTruthy();
    return item.handed_in_count as number;
  };

  beforeAll(async () => {
    ctx = await createTestApp();
    admin = await login({ email: "admin-a@example.com", password: PASSWORD });
    teacher = await login({ tenantId: A(), loginId: "TC-0001", password: PASSWORD });
    const adminBUser = randomUUID();
    const hash = (await owner(`SELECT password_hash AS h FROM users WHERE id = $1`, [ctx.ids.adminA]))[0].h as string;
    await owner(`INSERT INTO users (id, email, password_hash, full_name, status) VALUES ($1, NULL, $2, 'Admin Bee', 'active')`, [adminBUser, hash]);
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-0902')`, [adminBUser, B()]);
    adminB = await login({ tenantId: B(), loginId: "AD-0902", password: PASSWORD });

    year = (await owner(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, 'This year', $2, $3, true) RETURNING id`, [A(), isoDay(-200), isoDay(160)]))[0].id as string;
    term = (await owner(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on, is_current) VALUES ($1, $2, 1, 'Term 1', $3, $4, true) RETURNING id`, [A(), year, isoDay(-60), isoDay(30)]))[0].id as string;
    maths = (await owner(`INSERT INTO subjects (tenant_id, code, name) VALUES ($1, 'HMAT', 'Mathematics') RETURNING id`, [A()]))[0].id as string;
    gradeTwo = await klass("Grade 2", 2, "primary");
    pp1 = await klass("PP1", 1, "pre_primary");
    pgClass = await klass("Playgroup", 1, "playgroup");
    gradeSix = await klass("Grade 6", 6, "primary");
    noLevel = await klass("Class X", 1, null);
    noYear = await klass("Class Y", null, "primary");

    kid = await learner(A(), "Kid Kofi", gradeTwo);
    mate = await learner(A(), "Mate Mary", gradeTwo);
    big = await learner(A(), "Big Bella", gradeSix);
    ppKid = await learner(A(), "Pre Pia", pp1);
    pgKid = await learner(A(), "Play Pip", pgClass);
    lvlKid = await learner(A(), "Level Lola", noLevel);
    yearKid = await learner(A(), "Year Yuri", noYear);

    // School B: its own year, term, subject, class, learner, parent and homework.
    const yB = (await owner(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, 'B year', $2, $3, true) RETURNING id`, [B(), isoDay(-200), isoDay(160)]))[0].id as string;
    const tB = (await owner(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on, is_current) VALUES ($1, $2, 1, 'B term', $3, $4, true) RETURNING id`, [B(), yB, isoDay(-60), isoDay(30)]))[0].id as string;
    const mathsB = (await owner(`INSERT INTO subjects (tenant_id, code, name) VALUES ($1, 'HMB', 'B Maths') RETURNING id`, [B()]))[0].id as string;
    const classB = (await owner(`INSERT INTO classes (tenant_id, academic_year_id, name, form_level, education_level) VALUES ($1, $2, 'B Grade 1', 1, 'primary') RETURNING id`, [B(), yB]))[0].id as string;
    kidB = await learner(B(), "Kid Bee", classB, yB);
    hwB = await homework(classB, "B homework", 3, B(), mathsB, tB, adminB);

    const g1 = await guardian(A());
    await relate(A(), g1, kid);
    await relate(A(), g1, big);
    const p1acc = await parentAccount(A(), g1, "PT-0801");
    p1 = p1acc.token;
    p1User = p1acc.userId;
    const g2 = await guardian(A());
    await relate(A(), g2, mate);
    p2 = (await parentAccount(A(), g2, "PT-0802")).token;
    const g3 = await guardian(A());
    await relate(A(), g3, kid);
    const p3acc = await parentAccount(A(), g3, "PT-0803");
    p3 = p3acc.token;
    p3User = p3acc.userId;
    const g4 = await guardian(A());
    for (const l of [ppKid, pgKid, lvlKid, yearKid]) await relate(A(), g4, l);
    p4 = (await parentAccount(A(), g4, "PT-0804")).token;
    const gB = await guardian(B());
    await relate(B(), gB, kidB);
    pB = (await parentAccount(B(), gB, "PT-0805")).token;

    kidLogin = await studentLogin(kid);
    mateLogin = await studentLogin(mate);
    bigLogin = await studentLogin(big);
  }, 240_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  // ------------------------------------------------------------------------------------------------- who may not
  describe("who may not mark homework done", () => {
    it("a teacher and a school administrator get the audited 403 for the family permission; nothing is written", async () => {
      const hw = await homework(gradeTwo, "Staff cannot mark");
      for (const who of [teacher, admin]) {
        const r = await mark(who, kid, hw);
        expect(r.statusCode, r.body).toBe(403);
      }
      expect(await rowOf(hw, kid)).toBeUndefined();
      const denied = await owner(
        `SELECT detail->>'permission' AS p FROM security_audit_events WHERE event_type = 'rbac.permission.denied' AND actor_user_id = $1 ORDER BY occurred_at DESC LIMIT 1`,
        [ctx.ids.teacherA],
      );
      expect(denied[0]?.p).toBe("resource.family.read");
    });

    it("anonymous is 401; another school's parent, with either school's path, never reaches the child", async () => {
      const hw = await homework(gradeTwo, "Other school");
      expect((await put(undefined, kid, hw, { done: true })).statusCode).toBe(401);
      expect((await put(pB, kid, hw, { done: true }, A())).statusCode).toBe(403); // no membership in school A
      const own = await put(pB, kid, hw, { done: true }, B());
      expect(own.statusCode, own.body).toBe(404); // kid is not school B's learner
      const theirs = await put(pB, kidB, hw, { done: true }, B()); // school B's own child, school A's homework
      expect(theirs.statusCode, theirs.body).toBe(404);
      expect(await rowOf(hw, kid)).toBeUndefined();
      expect(await rowOf(hw, kidB)).toBeUndefined();
    });

    it("another family's child and a classmate are 404 (audited); a parent never takes a learner's own path", async () => {
      const hw = await homework(gradeTwo, "Not your child");
      const other = await mark(p2, kid, hw);
      expect(other.statusCode, other.body).toBe(404);
      const classmate = await mark(mateLogin.token, kid, hw);
      expect(classmate.statusCode, classmate.body).toBe(404);
      const none = await mark(p2, randomUUID(), hw);
      expect(none.statusCode).toBe(404);
      expect(await rowOf(hw, kid)).toBeUndefined();
      const denied = await owner(`SELECT event_type FROM security_audit_events WHERE actor_user_id = $1 AND event_type IN ('student.learner.denied', 'family.child.denied')`, [mateLogin.userId]);
      expect(denied.map((r) => r.event_type)).toContain("student.learner.denied");
    });

    it("a parent of an older learner is refused with a plain 403, even for an id that does not exist; the learner may mark their own", async () => {
      const hw = await homework(gradeSix, "Marked by the learner");
      const refused = await mark(p1, big, hw);
      expect(refused.statusCode, refused.body).toBe(403);
      expect(refused.json().error).toMatchObject({ code: "forbidden", message: "Homework for older learners is marked by the learner" });
      expect((await mark(p1, big, randomUUID())).statusCode).toBe(403);
      expect(await rowOf(hw, big)).toBeUndefined();
      // not an RBAC denial: the 403 is a rule, so it is not logged as a permission denial
      expect((await owner(`SELECT count(*)::int AS n FROM security_audit_events WHERE event_type = 'rbac.permission.denied' AND actor_user_id = $1`, [p1User]))[0].n).toBe(0);

      const own = await mark(bigLogin.token, big, hw);
      expect(own.statusCode, own.body).toBe(200);
      expect(own.json()).toMatchObject({ homework_id: hw, learner_id: big, done: true, done_by: "you" });
    });

    it("a parent of a class with no education level, or a primary class with no year, may not mark (not young)", async () => {
      const hwL = await homework(noLevel, "No level");
      const hwY = await homework(noYear, "No year");
      expect((await mark(p4, lvlKid, hwL)).statusCode).toBe(403);
      expect((await mark(p4, yearKid, hwY)).statusCode).toBe(403);
      expect(await rowOf(hwL, lvlKid)).toBeUndefined();
      expect(await rowOf(hwY, yearKid)).toBeUndefined();
      for (const l of [lvlKid, yearKid]) expect((await readHomework(p4, l)).parent_may_mark_done).toBe(false);
    });

    it("homework of another class, an archived item and an unknown id are 404", async () => {
      const other = await homework(gradeSix, "Another class");
      const archived = await homework(gradeTwo, "Archived one");
      const arch = await call("POST", t(`/homework-items/${archived}/archive`), admin);
      expect(arch.statusCode, arch.body).toBe(200);
      for (const [who, id] of [[kidLogin.token, other], [kidLogin.token, archived], [kidLogin.token, randomUUID()], [p1, other], [p1, archived], [p1, randomUUID()]] as const) {
        const r = await mark(who, kid, id);
        expect(r.statusCode, `${id}: ${r.body}`).toBe(404);
      }
      // another school's homework is just as unknown
      expect((await mark(kidLogin.token, kid, hwB)).statusCode).toBe(404);
      expect(await rowOf(other, kid)).toBeUndefined();
      expect(await rowOf(archived, kid)).toBeUndefined();
    });

    it("a learner who is not in a class this year has no homework to mark", async () => {
      const loner = await learner(A(), "Loner Lee", null);
      const g = await guardian(A());
      await relate(A(), g, loner);
      const lonerParent = (await parentAccount(A(), g, "PT-0899")).token;
      const hw = await homework(gradeTwo, "Loner");
      expect((await mark(lonerParent, loner, hw)).statusCode).toBe(404);
      expect((await readHomework(lonerParent, loner)).parent_may_mark_done).toBe(false);
    });

    it("the body must be exactly { done: boolean }, and the ids must be uuids", async () => {
      const hw = await homework(gradeTwo, "Validation");
      for (const body of [{}, { done: "true" }, { done: 1 }, { done: null }, { done: true, extra: 1 }, []]) {
        const r = await put(kidLogin.token, kid, hw, body);
        expect(r.statusCode, JSON.stringify(body)).toBe(400);
      }
      expect((await put(kidLogin.token, kid, "not-a-uuid", { done: true })).statusCode).toBe(400);
      expect((await put(kidLogin.token, "not-a-uuid", hw, { done: true })).statusCode).toBe(400);
      expect(await rowOf(hw, kid)).toBeUndefined();
    });
  });

  // ------------------------------------------------------------------------------------------------- the learner
  describe("the learner marks their own homework", () => {
    it("marks, repeats (no change, no second event), undoes and marks again on the same row", async () => {
      const hw = await homework(gradeTwo, "Fractions sheet");

      const first = await mark(kidLogin.token, kid, hw);
      expect(first.statusCode, first.body).toBe(200);
      conforms("PUT", DONE_PATH, 200, first.json());
      expect(first.json()).toMatchObject({ homework_id: hw, learner_id: kid, done: true, done_by: "you" });
      expect(typeof first.json().marked_at).toBe("string");
      const row1 = await row(hw, kid);
      expect(row1).toMatchObject({ marked_by: kidLogin.userId, marked_by_role: "student", cleared_at: null, cleared_by: null });

      // the same state again: 200, the same answer, the row is not touched, no second event
      const again = await mark(kidLogin.token, kid, hw);
      expect(again.statusCode).toBe(200);
      expect(again.json()).toEqual(first.json());
      const row2 = await row(hw, kid);
      expect(row2.xmin).toBe(row1.xmin);
      expect(row2.updated_at).toEqual(row1.updated_at);
      expect(await eventsOf("academics.homework.marked_done", hw)).toHaveLength(1);

      // undo: the row is kept and stamped
      const undone = await mark(kidLogin.token, kid, hw, false);
      expect(undone.statusCode, undone.body).toBe(200);
      conforms("PUT", DONE_PATH, 200, undone.json());
      expect(undone.json()).toEqual({ homework_id: hw, learner_id: kid, done: false, done_by: null, marked_at: null });
      const row3 = await row(hw, kid);
      expect(row3).toMatchObject({ id: row1.id, marked_by: kidLogin.userId, cleared_by: kidLogin.userId });
      expect(row3.cleared_at).not.toBeNull();
      expect(itemOf(await readHomework(kidLogin.token, kid), hw)).toMatchObject({ done: false, done_by: null });

      // undo again: no change, no second event
      expect((await mark(kidLogin.token, kid, hw, false)).json()).toEqual(undone.json());
      expect((await row(hw, kid)).xmin).toBe(row3.xmin);
      expect(await eventsOf("academics.homework.unmarked", hw)).toHaveLength(1);

      // a never-marked homework can be "undone": 200, nothing is written
      const fresh = await homework(gradeTwo, "Never marked");
      const nothing = await mark(kidLogin.token, kid, fresh, false);
      expect(nothing.statusCode).toBe(200);
      expect(nothing.json()).toMatchObject({ done: false, done_by: null, marked_at: null });
      expect(await rowOf(fresh, kid)).toBeUndefined();
      expect(await eventsOf("academics.homework.unmarked", fresh)).toHaveLength(0);

      // marking again reuses the row
      const back = await mark(kidLogin.token, kid, hw);
      expect(back.statusCode).toBe(200);
      expect(back.json()).toMatchObject({ done: true, done_by: "you" });
      const row4 = await row(hw, kid);
      expect(row4).toMatchObject({ id: row1.id, marked_by: kidLogin.userId, marked_by_role: "student", cleared_at: null, cleared_by: null });
      expect(new Date(row4.marked_at).getTime()).toBeGreaterThanOrEqual(new Date(row1.marked_at).getTime());
      expect((await owner(`SELECT count(*)::int AS n FROM homework_submissions WHERE homework_id = $1`, [hw]))[0].n).toBe(1);
      expect(await eventsOf("academics.homework.marked_done", hw)).toHaveLength(2);
    });

    it("requests at once make one row and one audit event, marking and undoing", async () => {
      const hw = await homework(gradeTwo, "Race");
      const marks = await Promise.all([1, 2, 3, 4].map(() => mark(kidLogin.token, kid, hw)));
      for (const r of marks) expect(r.statusCode, r.body).toBe(200);
      expect(new Set(marks.map((r) => JSON.stringify(r.json()))).size, "every answer is the same state").toBe(1);
      expect((await owner(`SELECT count(*)::int AS n FROM homework_submissions WHERE homework_id = $1`, [hw]))[0].n).toBe(1);
      expect(await eventsOf("academics.homework.marked_done", hw)).toHaveLength(1);

      const undos = await Promise.all([1, 2, 3, 4].map(() => mark(kidLogin.token, kid, hw, false)));
      for (const r of undos) expect(r.statusCode, r.body).toBe(200);
      expect(new Set(undos.map((r) => JSON.stringify(r.json()))).size).toBe(1);
      expect(await eventsOf("academics.homework.unmarked", hw)).toHaveLength(1);
      expect((await row(hw, kid)).cleared_at).not.toBeNull();
    });

    it("the audit events carry ids and the role only, never the title or the text", async () => {
      const hw = await homework(gradeTwo, "Secret title for the audit");
      await mark(kidLogin.token, kid, hw);
      await mark(kidLogin.token, kid, hw, false);
      const done = await eventsOf("academics.homework.marked_done", hw);
      const undone = await eventsOf("academics.homework.unmarked", hw);
      expect(done).toHaveLength(1);
      expect(undone).toHaveLength(1);
      expect(done[0]?.actor_user_id).toBe(kidLogin.userId);
      expect(done[0]?.detail).toEqual({ homeworkId: hw, learnerId: kid, role: "student" });
      expect(undone[0]?.detail).toEqual({ homeworkId: hw, learnerId: kid, role: "student" });
      expect(JSON.stringify([done, undone])).not.toMatch(/Secret title|instructions/);
    });

    it("an Idempotency-Key replays the same answer, a changed body with the same key is refused, and a replay shows the current state", async () => {
      const hw = await homework(gradeTwo, "Keyed");
      const key = `done-${randomUUID()}`;
      const first = await put(kidLogin.token, kid, hw, { done: true }, A(), { "idempotency-key": key });
      expect(first.statusCode, first.body).toBe(200);
      expect(first.headers["idempotent-replayed"]).toBeUndefined();
      const replay = await put(kidLogin.token, kid, hw, { done: true }, A(), { "idempotency-key": key });
      expect(replay.statusCode).toBe(200);
      expect(replay.headers["idempotent-replayed"]).toBe("true");
      expect(replay.json()).toEqual(first.json());
      expect(await eventsOf("academics.homework.marked_done", hw)).toHaveLength(1);

      const reused = await put(kidLogin.token, kid, hw, { done: false }, A(), { "idempotency-key": key });
      expect(reused.statusCode, reused.body).toBe(422);
      expect((await row(hw, kid)).cleared_at).toBeNull();

      await mark(kidLogin.token, kid, hw, false); // the state moves on
      const current = await put(kidLogin.token, kid, hw, { done: true }, A(), { "idempotency-key": key });
      expect(current.headers["idempotent-replayed"]).toBe("true");
      expect(current.json()).toMatchObject({ done: false, done_by: null }); // a replay reads the current state, it does not mark again
      expect((await row(hw, kid)).cleared_at).not.toBeNull();

      expect((await put(kidLogin.token, kid, hw, { done: true }, A(), { "idempotency-key": "short" })).statusCode).toBe(400);
    });
  });

  // ------------------------------------------------------------------------------------------------- the parent
  describe("a parent of a young learner", () => {
    it("may mark and undo; the learner and another parent are told who did, each from their own side", async () => {
      const hw = await homework(gradeTwo, "Parent marks");
      const marked = await mark(p1, kid, hw);
      expect(marked.statusCode, marked.body).toBe(200);
      conforms("PUT", DONE_PATH, 200, marked.json());
      expect(marked.json()).toMatchObject({ done: true, done_by: "you" });
      expect(await row(hw, kid)).toMatchObject({ marked_by: p1User, marked_by_role: "family" });

      // the reads, from three sides
      expect(itemOf(await readHomework(p1, kid), hw)).toMatchObject({ done: true, done_by: "you" });
      expect(itemOf(await readHomework(p3, kid), hw)).toMatchObject({ done: true, done_by: "family" });
      expect(itemOf(await readHomework(kidLogin.token, kid), hw)).toMatchObject({ done: true, done_by: "family" });

      // the learner takes a parent's mark back; the second parent marks it; the first parent then sees "family"
      const undone = await mark(kidLogin.token, kid, hw, false);
      expect(undone.json()).toMatchObject({ done: false, done_by: null });
      const byOther = await mark(p3, kid, hw);
      expect(byOther.json()).toMatchObject({ done: true, done_by: "you" });
      expect(await row(hw, kid)).toMatchObject({ marked_by: p3User, marked_by_role: "family" });
      expect(itemOf(await readHomework(p1, kid), hw)).toMatchObject({ done: true, done_by: "family" });

      // a parent takes a mark back, whoever made it
      const own = await homework(gradeTwo, "Learner marks, parent undoes");
      await mark(kidLogin.token, kid, own);
      expect(itemOf(await readHomework(p1, kid), own)).toMatchObject({ done: true, done_by: "learner" });
      const parentUndo = await mark(p1, kid, own, false);
      expect(parentUndo.json()).toMatchObject({ done: false, done_by: null });
      expect((await row(own, kid)).cleared_by).toBe(p1User);

      const events = await eventsOf("academics.homework.marked_done", hw);
      expect(events.map((e) => e.detail.role)).toEqual(["family", "family"]);
    });

    it("a pre-primary class is young too", async () => {
      const hw = await homework(pp1, "Colouring");
      const r = await mark(p4, ppKid, hw);
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json()).toMatchObject({ done: true, done_by: "you" });
      expect(await row(hw, ppKid)).toMatchObject({ marked_by_role: "family" });
    });

    it("a playgroup class is young too (the year before PP1)", async () => {
      const hw = await homework(pgClass, "Finger painting");
      const r = await mark(p4, pgKid, hw);
      expect(r.statusCode, r.body).toBe(200);
      conforms("PUT", DONE_PATH, 200, r.json());
      expect(r.json()).toMatchObject({ done: true, done_by: "you" });
      expect(await row(hw, pgKid)).toMatchObject({ marked_by_role: "family" });
      expect((await readHomework(p4, pgKid)).parent_may_mark_done).toBe(true);
    });

    it("an older learner's own mark is shown to the parent as the learner's, and the parent cannot take it back", async () => {
      const hw = await homework(gradeSix, "Learner only");
      await mark(bigLogin.token, big, hw);
      expect(itemOf(await readHomework(p1, big), hw)).toMatchObject({ done: true, done_by: "learner" });
      expect((await mark(p1, big, hw, false)).statusCode).toBe(403);
      expect((await row(hw, big)).cleared_at).toBeNull();
    });
  });

  // ------------------------------------------------------------------------------------------------- the reads
  describe("the homework read", () => {
    it("says parent_may_mark_done only for a parent of a young learner, and gives every item done and done_by", async () => {
      const hw1 = await homework(gradeTwo, "Read one", 4);
      const hw2 = await homework(gradeTwo, "Read two", 5);
      await mark(kidLogin.token, kid, hw1);

      const parent = await readHomework(p1, kid);
      expect(parent.parent_may_mark_done).toBe(true);
      expect(itemOf(parent, hw1)).toMatchObject({ done: true, done_by: "learner" });
      expect(itemOf(parent, hw2)).toMatchObject({ done: false, done_by: null });
      for (const h of parent.homework) expect(typeof h.done).toBe("boolean");

      const own = await readHomework(kidLogin.token, kid);
      expect(own.parent_may_mark_done).toBe(false); // a learner's own read
      expect(itemOf(own, hw1)).toMatchObject({ done: true, done_by: "you" });
      expect(itemOf(own, hw2)).toMatchObject({ done: false, done_by: null });

      // a parent of an older learner, with the same shape
      expect((await readHomework(p1, big)).parent_may_mark_done).toBe(false);
      expect((await readHomework(bigLogin.token, big)).parent_may_mark_done).toBe(false);
      // a young learner with no homework in the window still says whether the parent may mark
      const empty = await readHomework(p1, kid, isoDay(400));
      expect(empty.homework).toEqual([]);
      expect(empty.parent_may_mark_done).toBe(true);
      expect((await readHomework(p4, ppKid)).parent_may_mark_done).toBe(true);
    });

    it("does not show a mark made for another learner, or a cleared mark, and asks the database the same number of questions however many items there are", async () => {
      const hw = await homework(gradeTwo, "Two learners", 6);
      await mark(mateLogin.token, mate, hw);
      const kidSees = await readHomework(kidLogin.token, kid);
      expect(itemOf(kidSees, hw)).toMatchObject({ done: false, done_by: null });
      expect(itemOf(await readHomework(p2, mate), hw)).toMatchObject({ done: true, done_by: "learner" });
      await mark(mateLogin.token, mate, hw, false);
      expect(itemOf(await readHomework(p2, mate), hw)).toMatchObject({ done: false, done_by: null });

      // the marks of the whole page cost the same number of statements whether it holds 2 items or 14
      for (let i = 0; i < 2; i++) await homework(gradeTwo, `Page item ${i}`, 7);
      const small = await countStatements(() => readHomework(p1, kid));
      for (let i = 0; i < 12; i++) await homework(gradeTwo, `More item ${i}`, 7);
      const large = await countStatements(() => readHomework(p1, kid));
      expect((await readHomework(p1, kid)).homework.length).toBeGreaterThanOrEqual(14);
      expect(large, "the statements per read do not grow with the number of items").toBe(small);
    });
  });

  /** The statements the application's database pool ran while `fn` ran (every query on every pooled connection). */
  async function countStatements(fn: () => Promise<unknown>): Promise<number> {
    let n = 0;
    const pool = ctx.runtimePool as unknown as { connect: () => Promise<pg.PoolClient> };
    const originalConnect = pool.connect.bind(ctx.runtimePool);
    const wrapped: Array<{ client: pg.PoolClient; query: pg.PoolClient["query"] }> = [];
    pool.connect = async () => {
      const client = await originalConnect();
      const query = client.query;
      wrapped.push({ client, query });
      (client as unknown as { query: unknown }).query = (...args: unknown[]) => {
        n++;
        return (query as (...a: unknown[]) => unknown).apply(client, args);
      };
      return client;
    };
    try {
      await fn();
    } finally {
      pool.connect = originalConnect;
      for (const w of wrapped) (w.client as unknown as { query: unknown }).query = w.query;
    }
    return n;
  }

  // ------------------------------------------------------------------------------------------------- the teacher's count
  describe("handed_in_count on the staff reads", () => {
    it("counts learners with a mark that is not cleared, and ignores a learner who left the class or was archived", async () => {
      const hw = await homework(gradeTwo, "Count me", 8);
      expect(await countOf(hw, gradeTwo)).toBe(0);
      await mark(kidLogin.token, kid, hw);
      await mark(mateLogin.token, mate, hw);
      expect(await countOf(hw, gradeTwo)).toBe(2);

      // a cleared mark is not counted
      await mark(mateLogin.token, mate, hw, false);
      expect(await countOf(hw, gradeTwo)).toBe(1);
      await mark(mateLogin.token, mate, hw);
      expect(await countOf(hw, gradeTwo)).toBe(2);

      // a learner who left the class is not counted (membership archived), and is again if they come back
      await owner(`UPDATE class_memberships SET active = false, archived_at = now() WHERE learner_id = $1 AND class_id = $2`, [mate, gradeTwo]);
      try {
        expect(await countOf(hw, gradeTwo)).toBe(1);
      } finally {
        await owner(`UPDATE class_memberships SET active = true, archived_at = NULL WHERE learner_id = $1 AND class_id = $2`, [mate, gradeTwo]);
      }
      expect(await countOf(hw, gradeTwo)).toBe(2);

      // a learner moved to another class stays marked in the table but counts only where they are now
      const moved = await learner(A(), "Moved Mo", gradeTwo);
      await owner(`INSERT INTO homework_submissions (tenant_id, homework_id, learner_id, marked_by_role) VALUES ($1, $2, $3, 'staff')`, [A(), hw, moved]);
      expect(await countOf(hw, gradeTwo)).toBe(3);
      await owner(`UPDATE class_memberships SET active = false, archived_at = now() WHERE learner_id = $1`, [moved]);
      await owner(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4)`, [A(), moved, gradeSix, year]);
      expect(await countOf(hw, gradeTwo)).toBe(2);

      // an archived learner is not counted
      await owner(`UPDATE learners SET active = false, archived_at = now() WHERE id = $1`, [kid]);
      try {
        expect(await countOf(hw, gradeTwo)).toBe(1);
      } finally {
        await owner(`UPDATE learners SET active = true, archived_at = NULL WHERE id = $1`, [kid]);
      }
      expect(await countOf(hw, gradeTwo)).toBe(2);
    });

    it("is on every read that returns homework to staff: create, update, archive, list and the teacher's own read", async () => {
      const made = await call("POST", t("/homework-items"), admin, { class_id: gradeTwo, subject_id: maths, term_id: term, title: "Staff reads", due_on: isoDay(9), body: "Do it" });
      expect(made.statusCode, made.body).toBe(201);
      conforms("POST", "/v1/tenants/{tenantId}/homework-items", 201, made.json());
      expect(made.json().homework.handed_in_count).toBe(0);
      const hw = made.json().homework.id as string;
      await mark(kidLogin.token, kid, hw);

      const listed = await call("GET", t(`/homework-items?classId=${gradeTwo}&limit=100`), admin);
      conforms("GET", "/v1/tenants/{tenantId}/homework-items", 200, listed.json());
      expect(listed.json().homework.find((h: { id: string }) => h.id === hw).handed_in_count).toBe(1);

      const patched = await call("POST", t(`/homework-items/${hw}/archive`), admin); // archive answers the item too
      conforms("POST", "/v1/tenants/{tenantId}/homework-items/{homeworkId}/archive", 200, patched.json());
      expect(patched.json().homework.handed_in_count).toBe(1);

      // the teacher's own read: a plain teacher who teaches Grade 2
      const staffId = (await owner(`INSERT INTO staff_members (tenant_id, full_name, classification, user_id) VALUES ($1, 'Teacher A', 'teacher', $2) RETURNING id`, [A(), ctx.ids.teacherA]))[0].id as string;
      await owner(`INSERT INTO teaching_assignments (tenant_id, staff_member_id, class_id, subject_id) VALUES ($1, $2, $3, $4)`, [A(), staffId, gradeTwo, maths]);
      const own = await homework(gradeTwo, "Teacher sees", 10);
      await mark(kidLogin.token, kid, own);
      const mine = await call("GET", t("/me/teaching/homework-items?limit=100"), teacher);
      expect(mine.statusCode, mine.body).toBe(200);
      conforms("GET", "/v1/tenants/{tenantId}/me/teaching/homework-items", 200, mine.json());
      const item = mine.json().homework.find((h: { id: string }) => h.id === own);
      expect(item.handed_in_count).toBe(1);
      for (const h of mine.json().homework) expect(Number.isInteger(h.handed_in_count)).toBe(true);
    });

    it("never counts across schools", async () => {
      const r = await call("GET", t("/homework-items?limit=100", B()), adminB, undefined, B());
      expect(r.statusCode, r.body).toBe(200);
      const item = r.json().homework.find((h: { id: string }) => h.id === hwB);
      expect(item.handed_in_count).toBe(0);
      // a mark in school A on school A's homework does not appear against school B's item (separate ids, separate schools)
      const all = await owner(`SELECT DISTINCT tenant_id FROM homework_submissions`);
      expect(all.map((x) => x.tenant_id)).toEqual([A()]);
    });
  });

  // ------------------------------------------------------------------------------------------------- the database itself
  describe("the database refuses what the application never does", () => {
    /** Run fn on a figbloom_app connection in a transaction with the given school and user, always rolled back. */
    async function asApp<T>(tenant: string, user: string, fn: (c: pg.PoolClient) => Promise<T>): Promise<T> {
      const c = await ctx.runtimePool.connect();
      try {
        await c.query("BEGIN");
        await c.query(`SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)`, [tenant, user]);
        return await fn(c);
      } finally {
        await c.query("ROLLBACK").catch(() => undefined);
        c.release();
      }
    }
    const code = async (c: pg.PoolClient, sql: string, params: unknown[] = []): Promise<string | undefined> => {
      await c.query("SAVEPOINT s");
      try {
        await c.query(sql, params);
        await c.query("RELEASE SAVEPOINT s");
        return undefined;
      } catch (err) {
        await c.query("ROLLBACK TO SAVEPOINT s");
        return (err as { code?: string }).code;
      }
    };

    it("has no DELETE or TRUNCATE for the runtime role, and only the marking columns are updatable", async () => {
      const hw = await homework(gradeTwo, "DB rules");
      await mark(kidLogin.token, kid, hw);
      await asApp(A(), ctx.ids.adminA, async (c) => {
        expect(await code(c, `DELETE FROM homework_submissions WHERE homework_id = $1`, [hw])).toBe("42501");
        expect(await code(c, `TRUNCATE homework_submissions`)).toBe("42501");
        for (const col of ["learner_id", "homework_id", "tenant_id", "created_at", "id"]) {
          const other = col === "created_at" ? "now()" : col === "id" ? "gen_random_uuid()" : "learner_id";
          expect(await code(c, `UPDATE homework_submissions SET ${col} = ${other} WHERE homework_id = $1`, [hw]), col).toBe("42501");
        }
        expect(await code(c, `UPDATE homework_submissions SET cleared_at = now(), cleared_by = $2, updated_at = now() WHERE homework_id = $1`, [hw, ctx.ids.adminA])).toBeUndefined();
      });
      expect((await row(hw, kid)).cleared_at).toBeNull(); // the transaction was rolled back
    });

    it("keeps a row inside one school: another school's row, and a row that points across schools, are refused", async () => {
      const hw = await homework(gradeTwo, "DB isolation");
      await asApp(B(), ctx.ids.teacherB, async (c) => {
        // the policy: a school-B session cannot write a school-A row
        expect(await code(c, `INSERT INTO homework_submissions (tenant_id, homework_id, learner_id, marked_by_role) VALUES ($1, $2, $3, 'staff')`, [A(), hw, kid])).toBe("42501");
        // the composite keys: a school-B row cannot point at school A's homework or learner
        expect(await code(c, `INSERT INTO homework_submissions (tenant_id, homework_id, learner_id, marked_by_role) VALUES ($1, $2, $3, 'staff')`, [B(), hw, kidB])).toBe("23503");
        expect(await code(c, `INSERT INTO homework_submissions (tenant_id, homework_id, learner_id, marked_by_role) VALUES ($1, $2, $3, 'staff')`, [B(), hwB, kid])).toBe("23503");
        const seen = await c.query(`SELECT count(*)::int AS n FROM homework_submissions`);
        expect(seen.rows[0].n).toBe(0); // school A's marks are invisible to a school-B session
      });
    });

    it("checks the role, the clear pair and one row per learner per homework", async () => {
      const hw = await homework(gradeTwo, "DB checks");
      await asApp(A(), ctx.ids.adminA, async (c) => {
        const insert = (role: string, clearedBy: string | null) =>
          code(c, `INSERT INTO homework_submissions (tenant_id, homework_id, learner_id, marked_by_role, cleared_by) VALUES ($1, $2, $3, $4, $5)`, [A(), hw, mate, role, clearedBy]);
        expect(await insert("teacher", null)).toBe("23514"); // student, family or staff only
        expect(await insert("staff", ctx.ids.adminA)).toBe("23514"); // cleared_by without cleared_at
        expect(await insert("staff", null)).toBeUndefined();
        expect(await insert("family", null)).toBe("23505"); // one row per learner per homework
      });
    });
  });
});
