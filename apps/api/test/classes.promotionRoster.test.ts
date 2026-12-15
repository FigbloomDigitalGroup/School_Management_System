import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * The promotion roster read: `GET /v1/tenants/{tenantId}/classes/{classId}/promotion-roster` (docs/CLASS-PROMOTION.md, "The roster read"),
 * through the real figbloom_app login. Negative cases first: who is refused (and that the refusal comes before anything else is read), another
 * school; then what is listed (only the class's active learners, only later years' active classes, in order, nothing private), the limits,
 * and that the read and the promotion call agree about every class and learner.
 */

type Ctx = Awaited<ReturnType<typeof createTestApp>>;
type Json = any;

describe("promotion roster read", () => {
  let ctx: Ctx;
  let ids: FixtureIds;
  const tok: Record<string, string> = {};
  const id: Record<string, string> = {};
  let n = 0;

  const q = (sql: string, params: unknown[] = []) => ctx.pool.query(sql, params);
  const one = async (sql: string, params: unknown[]) => (await q(sql, params)).rows[0].id as string;
  const get = (who: string, classId: string, opts: { tenant?: string } = {}) => {
    const tenant = opts.tenant ?? ids.tenantA;
    return ctx.app.inject({
      method: "GET",
      url: `/v1/tenants/${tenant}/classes/${classId}/promotion-roster`,
      headers: { authorization: `Bearer ${tok[who]}`, "x-tenant-id": tenant },
    });
  };
  const promote = (who: string, classId: string, payload: unknown) =>
    ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/classes/${classId}/promotion`,
      headers: { authorization: `Bearer ${tok[who]}`, "x-tenant-id": ids.tenantA },
      payload: payload as never,
    });

  async function member(name: string, role: string, loginId: string, tenant: string): Promise<string> {
    const userId = randomUUID();
    await q(`INSERT INTO users (id, email, password_hash, full_name, status) SELECT $1, NULL, password_hash, $2, 'active' FROM users WHERE id = $3`, [userId, name, ids.adminA]);
    await q(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, $3, $4)`, [userId, tenant, role, loginId]);
    return userId;
  }
  async function login(tenantId: string, loginId: string): Promise<string> {
    const res = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/login-id", payload: { tenantId, loginId, password: "correct-horse-battery" } });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().token as string;
  }
  const year = (tenant: string, label: string, from: string, to: string, current = false) =>
    one(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [tenant, label, from, to, current]);
  const klass = (tenant: string, yearId: string, name: string, staffId: string | null = null) =>
    one(`INSERT INTO classes (tenant_id, academic_year_id, name, class_teacher_staff_id) VALUES ($1, $2, $3, $4) RETURNING id`, [tenant, yearId, name, staffId]);
  const learner = (tenant: string, fullName?: string) => {
    n += 1;
    return one(
      `INSERT INTO learners (tenant_id, admission_no, full_name, gender, date_of_birth, boarding) VALUES ($1, $2, $3, 'female', '2012-03-04', true) RETURNING id`,
      [tenant, `RR-${n}`, fullName ?? `Pupil ${n}`],
    );
  };
  const place = async (tenant: string, learnerId: string, classId: string) => {
    const y = await one(`SELECT academic_year_id AS id FROM classes WHERE id = $1`, [classId]);
    return one(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4) RETURNING id`, [tenant, learnerId, classId, y]);
  };
  const staffFor = (tenant: string, name: string, userId: string | null) =>
    one(`INSERT INTO staff_members (tenant_id, full_name, classification, user_id) VALUES ($1, $2, 'teacher', $3) RETURNING id`, [tenant, name, userId]);
  /** A fresh class of 2026 led by `staffId`, with `count` learners in it. */
  async function led(count: number, staffId: string | null, tenant = ids.tenantA, yearId = id.y1A!) {
    n += 1;
    const classId = await klass(tenant, yearId, `Roster ${n}`, staffId);
    const learners: string[] = [];
    for (let i = 0; i < count; i++) {
      const l = await learner(tenant);
      await place(tenant, l, classId);
      learners.push(l);
    }
    return { classId, learners };
  }
  const denied = async (userId: string) =>
    (await q(`SELECT count(*)::int AS n FROM security_audit_events WHERE actor_user_id = $1 AND event_type = 'rbac.permission.denied' AND detail->>'permission' = 'resource.academics.write'`, [userId]))
      .rows[0].n as number;
  const auditTotal = async () => (await q(`SELECT count(*)::int AS n FROM security_audit_events`)).rows[0].n as number;
  const dbState = async () =>
    JSON.stringify([
      (await q(`SELECT id, active, archived_at, updated_at FROM learners ORDER BY id`)).rows,
      (await q(`SELECT id, active, archived_at, updated_at FROM class_memberships ORDER BY id`)).rows,
      (await q(`SELECT id, active, updated_at FROM classes ORDER BY id`)).rows,
    ]);
  const lowerSort = (names: string[]) => [...names].sort((a, b) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0));

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const A = ids.tenantA;
    const B = ids.tenantB;
    id.areaOnly = await member("Academics Clerk", "staff", "SF-0310", A); // the Academics area and nothing else: no People right
    await q(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, 'academics')`, [A, id.areaOnly]);
    id.adminB = await member("Admin B", "school_admin", "AD-0302", B);
    id.y0A = await year(A, "RR 2025", "2025-01-01", "2025-12-31");
    id.y1A = await year(A, "RR 2026", "2026-01-01", "2026-12-31", true);
    id.y2A = await year(A, "RR 2027", "2027-01-01", "2027-12-31");
    id.y3A = await year(A, "RR 2028", "2028-01-01", "2028-12-31");
    id.y1B = await year(B, "RR B 2026", "2026-01-01", "2026-12-31", true);
    id.y2B = await year(B, "RR B 2027", "2027-01-01", "2027-12-31");
    // classes of other years and states, listed (or not) by the read
    id.west = await klass(A, id.y2A!, "next west");
    id.east = await klass(A, id.y2A!, "Next East");
    id.alpha = await klass(A, id.y3A!, "Alpha 2028");
    id.sameYear = await klass(A, id.y1A!, "Same year class");
    id.earlier = await klass(A, id.y0A!, "Earlier year class");
    id.archived = await klass(A, id.y2A!, "Next Closed");
    await q(`UPDATE classes SET active = false, archived_at = now() WHERE id = $1`, [id.archived!]);
    id.eastB = await klass(B, id.y2B!, "Other school next");

    const admin = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email: "admin-a@example.com", password: "correct-horse-battery" } });
    expect(admin.statusCode, admin.body).toBe(200);
    tok.admin = admin.json().token as string;
    tok.teacher = await login(A, "TC-0001");
    tok.parent = await login(A, "PT-0001");
    tok.areaOnly = await login(A, "SF-0310");
    tok.adminB = await login(B, "AD-0302");

    id.ctUser = await member("Class Teacher", "teacher", "TC-0301", A);
    id.ctStaff = await staffFor(A, "Class Teacher", id.ctUser);
    id.ct2User = await member("Class Teacher Two", "teacher", "TC-0302", A);
    id.ct2Staff = await staffFor(A, "Class Teacher Two", id.ct2User);
    id.asgUser = await member("Assigned Teacher", "teacher", "TC-0303", A); // teaches a subject in a class, leads none
    id.asgStaff = await staffFor(A, "Assigned Teacher", id.asgUser);
    id.ctBUser = await member("Class Teacher B", "teacher", "TC-0301", B);
    id.ctBStaff = await staffFor(B, "Class Teacher B", id.ctBUser);
    id.parentStaffUser = await member("Parent Staff", "parent", "PT-0301", A);
    id.parentStaff = await staffFor(A, "Parent Staff", id.parentStaffUser);
    id.studentUser = await member("Student", "student", "ST-0301", A);
    id.studentStaff = await staffFor(A, "Student Staff", id.studentUser);
    id.driverUser = await member("Driver", "driver", "DR-0301", A);
    id.driverStaff = await staffFor(A, "Driver Staff", id.driverUser);
    tok.ct = await login(A, "TC-0301");
    tok.ct2 = await login(A, "TC-0302");
    tok.asg = await login(A, "TC-0303");
    tok.ctB = await login(B, "TC-0301");
    tok.parentStaff = await login(A, "PT-0301");
    tok.student = await login(A, "ST-0301");
    tok.driver = await login(A, "DR-0301");
  }, 120_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  describe("who may read it (the rule of the promotion call itself)", () => {
    it("the Academics right alone is enough: no People right is needed", async () => {
      const w = await led(2, id.ctStaff!);
      // the premise: this person cannot read the learner list at all
      const people = await ctx.app.inject({ method: "GET", url: `/v1/tenants/${ids.tenantA}/learners`, headers: { authorization: `Bearer ${tok.areaOnly}`, "x-tenant-id": ids.tenantA } });
      expect(people.statusCode).toBe(403);
      const res = await get("areaOnly", w.classId);
      expect(res.statusCode, res.body).toBe(200);
      const roster = res.json().promotion_roster as Json;
      expect(roster.learners.map((l: Json) => l.id).sort()).toEqual([...w.learners].sort());
      expect(roster.targets.map((t: Json) => t.id)).toEqual([id.east, id.west, id.alpha]);
    });

    it("the class teacher of the class reads exactly what the administrator reads", async () => {
      const w = await led(3, id.ctStaff!);
      const asClassTeacher = await get("ct", w.classId);
      const asAdmin = await get("admin", w.classId);
      expect(asClassTeacher.statusCode, asClassTeacher.body).toBe(200);
      expect(asAdmin.statusCode).toBe(200);
      expect(asClassTeacher.json()).toEqual(asAdmin.json());
      expect(asClassTeacher.json().promotion_roster.learners).toHaveLength(3);
    });

    it("a teacher with only a teaching assignment in the class is refused, as on the promotion call", async () => {
      const w = await led(1, id.ctStaff!);
      n += 1;
      const subject = await one(`INSERT INTO subjects (tenant_id, code, name) VALUES ($1, $2, 'Maths') RETURNING id`, [ids.tenantA, `RR${n}`]);
      await q(`INSERT INTO teaching_assignments (tenant_id, staff_member_id, class_id, subject_id) VALUES ($1, $2, $3, $4)`, [ids.tenantA, id.asgStaff!, w.classId, subject]);
      const before = await denied(id.asgUser!);
      const res = await get("asg", w.classId);
      expect(res.statusCode, res.body).toBe(403);
      expect(await denied(id.asgUser!)).toBe(before + 1);
      // the write refuses the same person for the same reason
      expect((await promote("asg", w.classId, { moves: [{ to_class_id: id.east!, learner_ids: w.learners }] })).statusCode).toBe(403);
      expect((await get("ct", w.classId)).statusCode).toBe(200);
    });

    it("a teacher of another class, a plain teacher, a parent, a learner and a driver are refused, and every refusal is audited", async () => {
      const w = await led(2, id.ctStaff!);
      const other = await led(1, id.ct2Staff!);
      for (const [who, userId] of [["ct2", id.ct2User], ["teacher", null], ["parent", null], ["student", id.studentUser], ["driver", id.driverUser], ["asg", id.asgUser]] as const) {
        const before = userId ? await denied(userId) : 0;
        const res = await get(who, w.classId);
        expect(res.statusCode, `${who}: ${res.body}`).toBe(403);
        expect(res.body, who).not.toContain("Pupil");
        if (userId) expect(await denied(userId), `${who} audited`).toBe(before + 1);
      }
      // each of them is fine on their own class, where that is theirs
      expect((await get("ct2", other.classId)).statusCode).toBe(200);
    });

    it("a parent, a learner and a driver are refused even when their account is linked to the staff record that leads the class", async () => {
      for (const [who, staffId] of [["parentStaff", id.parentStaff!], ["student", id.studentStaff!], ["driver", id.driverStaff!]] as const) {
        const w = await led(1, staffId);
        const res = await get(who, w.classId);
        expect(res.statusCode, who).toBe(403);
      }
    });

    it("the permission is decided before anything else is read: a refused caller sees the same 403 for a class that exists, an archived one and one that does not", async () => {
      const w = await led(1, id.ctStaff!);
      const closed = await led(0, id.ctStaff!);
      await q(`UPDATE classes SET active = false, archived_at = now() WHERE id = $1`, [closed.classId]);
      const answers: string[] = [];
      for (const classId of [w.classId, closed.classId, randomUUID(), id.eastB!]) {
        const res = await get("ct2", classId);
        expect(res.statusCode, classId).toBe(403);
        const body = res.json();
        answers.push(JSON.stringify({ code: body.error.code, message: body.error.message }));
      }
      expect(new Set(answers).size).toBe(1);
      // the administrator, who is allowed, sees the difference: 200, 400 for the archived class, 404 for the unknown ids
      expect((await get("admin", w.classId)).statusCode).toBe(200);
      expect((await get("admin", closed.classId)).statusCode).toBe(400);
      expect((await get("admin", randomUUID())).statusCode).toBe(404);
      expect((await get("admin", id.eastB!)).statusCode).toBe(404);
    });

    it("a class teacher whose staff record is archived, or whose class is archived, is refused", async () => {
      const w = await led(1, id.ctStaff!);
      await q(`UPDATE staff_members SET active = false, archived_at = now() WHERE id = $1`, [id.ctStaff!]);
      try {
        expect((await get("ct", w.classId)).statusCode).toBe(403);
      } finally {
        await q(`UPDATE staff_members SET active = true, archived_at = NULL WHERE id = $1`, [id.ctStaff!]);
      }
      expect((await get("ct", w.classId)).statusCode).toBe(200);
      await q(`UPDATE class_memberships SET active = false, archived_at = now() WHERE class_id = $1`, [w.classId]);
      await q(`UPDATE classes SET active = false, archived_at = now() WHERE id = $1`, [w.classId]);
      expect((await get("ct", w.classId)).statusCode).toBe(403);
    });
  });

  describe("another school", () => {
    it("an administrator of another school is refused on this school, and sees 404 for this school's class id on their own, the same as for an unknown id", async () => {
      const w = await led(1, id.ctStaff!);
      expect((await get("adminB", w.classId, { tenant: ids.tenantA })).statusCode).toBe(403);
      const foreign = await get("adminB", w.classId, { tenant: ids.tenantB });
      const none = await get("adminB", randomUUID(), { tenant: ids.tenantB });
      expect(foreign.statusCode).toBe(404);
      expect(none.statusCode).toBe(404);
      expect(foreign.json().error.message).toBe(none.json().error.message);
      expect(foreign.body).not.toContain("Pupil");
    });

    it("another school's teacher is refused, on this school and on their own", async () => {
      const w = await led(1, id.ctStaff!);
      expect((await get("ctB", w.classId, { tenant: ids.tenantA })).statusCode).toBe(403);
      expect((await get("ctB", w.classId, { tenant: ids.tenantB })).statusCode).toBe(403);
      // and this school's class teacher does not reach into the other school
      expect((await get("ct", w.classId, { tenant: ids.tenantB })).statusCode).toBe(403);
    });

    it("another school's learners and classes are never listed", async () => {
      const w = await led(1, id.ctStaff!);
      const foreign = await led(2, id.ctBStaff!, ids.tenantB, id.y1B!);
      const res = await get("admin", w.classId);
      const roster = res.json().promotion_roster as Json;
      expect(roster.learners.map((l: Json) => l.id)).toEqual(w.learners);
      expect(roster.targets.map((t: Json) => t.id)).not.toContain(id.eastB);
      expect(res.body).not.toContain(foreign.learners[0]!);
      expect(roster.years.map((y: Json) => y.id)).not.toContain(id.y2B);
      expect(roster.current_academic_year_id).toBe(id.y1A);
    });
  });

  describe("what is listed", () => {
    it("lists only the active, not archived learners of THIS class, by name then id", async () => {
      n += 1;
      const classId = await klass(ids.tenantA, id.y1A!, `Names ${n}`, id.ctStaff!);
      const other = await led(1, id.ct2Staff!);
      const names = ["Zed Zulu", "amy Alpha", "Bea Beta", "bea beta", "Cyd Cee"];
      const members: string[] = [];
      for (const name of names) {
        const l = await learner(ids.tenantA, name);
        await place(ids.tenantA, l, classId);
        members.push(l);
      }
      // absent: archived while still holding an open membership, one whose membership ended, one in another class, one of another school
      const archived = await learner(ids.tenantA, "Archived Learner");
      await place(ids.tenantA, archived, classId);
      await q(`UPDATE learners SET active = false, archived_at = now() WHERE id = $1`, [archived]);
      const ended = await learner(ids.tenantA, "Ended Membership");
      const endedMembership = await place(ids.tenantA, ended, classId);
      await q(`UPDATE class_memberships SET active = false, archived_at = now() WHERE id = $1`, [endedMembership]);
      const foreign = await learner(ids.tenantB, "Foreign Learner");
      await place(ids.tenantB, foreign, await klass(ids.tenantB, id.y1B!, `Foreign ${n}`));

      const res = await get("ct", classId);
      expect(res.statusCode, res.body).toBe(200);
      const listed = res.json().promotion_roster.learners as Json[];
      expect(listed.map((l) => l.full_name.toLowerCase())).toEqual(lowerSort(names).map((x) => x.toLowerCase()));
      const tied = listed.filter((l) => l.full_name.toLowerCase() === "bea beta").map((l) => l.id);
      expect(tied).toEqual([...tied].sort());
      const text = res.body;
      for (const gone of [archived, ended, foreign, other.learners[0]!]) expect(text).not.toContain(gone);
      expect(listed.map((l) => l.id).sort()).toEqual([...members].sort());
      // the same learners are the ones the promotion call accepts: the archived and the ended one are refused, the listed ones are not
      expect((await promote("admin", classId, { moves: [{ to_class_id: id.east!, learner_ids: [archived] }] })).statusCode).toBe(409);
      expect((await promote("admin", classId, { moves: [{ to_class_id: id.east!, learner_ids: [ended] }] })).statusCode).toBe(409);
    });

    it("an empty class lists no learners and says nothing is cut off", async () => {
      const w = await led(0, id.ctStaff!);
      const roster = (await get("ct", w.classId)).json().promotion_roster as Json;
      expect(roster.learners).toEqual([]);
      expect(roster.truncated).toBe(false);
    });

    it("lists the years that start after the class's year, earliest first, and only the active classes of those years, by year then name", async () => {
      const w = await led(1, id.ctStaff!);
      const roster = (await get("ct", w.classId)).json().promotion_roster as Json;
      expect(roster.class).toMatchObject({ id: w.classId, academic_year_id: id.y1A });
      expect(roster.years).toEqual([
        { id: id.y2A, label: "RR 2027", starts_on: "2027-01-01", ends_on: "2027-12-31", is_current: false },
        { id: id.y3A, label: "RR 2028", starts_on: "2028-01-01", ends_on: "2028-12-31", is_current: false },
      ]);
      // "Next East" before "next west" although a plain sort would put the capital first and the lower case last
      expect(roster.targets.map((t: Json) => t.id)).toEqual([id.east, id.west, id.alpha]);
      const listed = new Set(roster.targets.map((t: Json) => t.id));
      for (const absent of [id.sameYear, id.earlier, id.archived, id.eastB, w.classId]) expect(listed.has(absent), String(absent)).toBe(false);
      expect(roster.current_academic_year_id).toBe(id.y1A);
      // a class of the last year: no later year, so nothing to move into
      const last = (await get("admin", id.alpha!)).json().promotion_roster as Json;
      expect(last.years).toEqual([]);
      expect(last.targets).toEqual([]);
    });

    it("current_academic_year_id is null when the school has none", async () => {
      const w = await led(1, id.ctStaff!);
      await q(`UPDATE academic_years SET is_current = false WHERE id = $1`, [id.y1A!]);
      try {
        expect((await get("ct", w.classId)).json().promotion_roster.current_academic_year_id).toBeNull();
      } finally {
        await q(`UPDATE academic_years SET is_current = true WHERE id = $1`, [id.y1A!]);
      }
    });

    it("answers with exactly the documented fields and nothing private", async () => {
      const w = await led(2, id.ctStaff!);
      await q(`UPDATE classes SET room = 'Room 4', stream = 'East', form_level = 3, education_level = 'secondary' WHERE id = $1`, [id.east!]);
      const res = await get("ct", w.classId);
      expect(res.statusCode).toBe(200);
      const body = res.json() as Json;
      expect(Object.keys(body)).toEqual(["promotion_roster"]);
      const r = body.promotion_roster as Json;
      expect(Object.keys(r).sort()).toEqual(["class", "current_academic_year_id", "learners", "targets", "truncated", "years"]);
      const classKeys = ["academic_year_id", "education_level", "form_level", "id", "name", "pathway", "room", "stream"];
      expect(Object.keys(r.class).sort()).toEqual(classKeys);
      for (const t of r.targets) expect(Object.keys(t).sort()).toEqual(classKeys);
      for (const y of r.years) expect(Object.keys(y).sort()).toEqual(["ends_on", "id", "is_current", "label", "starts_on"]);
      for (const l of r.learners) expect(Object.keys(l).sort()).toEqual(["admission_no", "full_name", "id"]);
      expect(r.targets.find((t: Json) => t.id === id.east)).toMatchObject({ name: "Next East", room: "Room 4", stream: "East", form_level: 3, education_level: "secondary" });
      // nothing about the learners beyond who they are (the fixtures give every learner a birth date and boarding), nor the school's other people
      expect(res.body).not.toContain("2012-03-04");
      expect(res.body).not.toContain("female");
      expect(res.body).not.toContain(id.ctStaff!);
      expect(res.body).not.toContain(ids.tenantA);
    });

    it("writes nothing, locks nothing, and records no audit event when it answers", async () => {
      const w = await led(2, id.ctStaff!);
      const state = await dbState();
      const events = await auditTotal();
      for (const who of ["ct", "admin", "areaOnly"]) expect((await get(who, w.classId)).statusCode).toBe(200);
      expect(await dbState()).toBe(state);
      expect(await auditTotal()).toBe(events);
    });
  });

  describe("the read and the promotion call agree", () => {
    it("every class the read lists is accepted by the promotion call, and every class it does not list is refused", async () => {
      const w = await led(6, id.ctStaff!);
      const roster = (await get("ct", w.classId)).json().promotion_roster as Json;
      const listed = new Set<string>(roster.targets.map((t: Json) => t.id));
      expect(listed.size).toBeGreaterThanOrEqual(3);
      // every class of the database that the read does not list is refused as a target, and nothing moves
      const all = (await q(`SELECT id FROM classes ORDER BY id`)).rows.map((r: Json) => r.id as string);
      const state = await dbState();
      const unlisted = all.filter((c) => !listed.has(c));
      expect(unlisted).toEqual(expect.arrayContaining([id.sameYear, id.earlier, id.archived, id.eastB, w.classId]));
      for (const to of unlisted) {
        const res = await promote("ct", w.classId, { moves: [{ to_class_id: to, learner_ids: [w.learners[0]!] }] });
        expect(res.statusCode, `${to}: ${res.body}`).toBe(400);
      }
      expect(await dbState()).toBe(state);
      // the listed ones are all accepted, one learner each, in one call, for the learners the read listed
      const names = roster.learners.map((l: Json) => l.id as string);
      expect([...names].sort()).toEqual([...w.learners].sort());
      const targets = [...listed];
      const res = await promote("ct", w.classId, { moves: targets.map((to, i) => ({ to_class_id: to, learner_ids: [names[i]!] })) });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().promotion.moved).toBe(targets.length);
      // and what the read now says about the class agrees with what the call did
      const after = (await get("admin", w.classId)).json().promotion_roster as Json;
      expect(after.learners.map((l: Json) => l.id).sort()).toEqual(names.slice(targets.length).sort());
    });
  });

  describe("the limits", () => {
    const makeLearners = async (classId: string, count: number, from = 1) => {
      await q(
        `WITH l AS (
           INSERT INTO learners (tenant_id, admission_no, full_name, gender)
           SELECT $1, 'CAP-' || $3::text || '-' || g, 'Cap ' || lpad(g::text, 4, '0'), 'male' FROM generate_series($4::int, $4::int + $5::int - 1) AS g
           RETURNING id)
         INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id)
         SELECT $1, l.id, $2, (SELECT academic_year_id FROM classes WHERE id = $2) FROM l`,
        [ids.tenantA, classId, classId.slice(0, 8), from, count],
      );
    };

    it("lists 500 learners without a flag, and the first 500 with the flag when there are more", async () => {
      id.capYear = await year(ids.tenantA, "RR cap 3000", "3000-01-01", "3000-12-31");
      const classId = await klass(ids.tenantA, id.capYear!, "Cap class", id.ctStaff!);
      await makeLearners(classId, 500);
      const exact = (await get("ct", classId)).json().promotion_roster as Json;
      expect(exact.learners).toHaveLength(500);
      expect(exact.truncated).toBe(false);
      await makeLearners(classId, 1, 501);
      const over = (await get("ct", classId)).json().promotion_roster as Json;
      expect(over.learners).toHaveLength(500);
      expect(over.truncated).toBe(true);
      expect(over.learners[0].full_name).toBe("Cap 0001");
      expect(over.learners[499].full_name).toBe("Cap 0500");
      expect(over.learners.map((l: Json) => l.full_name)).not.toContain("Cap 0501");
    }, 120_000);

    it("lists 500 target classes without a flag, and the first 500 with the flag when there are more", async () => {
      const source = await klass(ids.tenantA, id.capYear!, "Cap targets source", id.ctStaff!);
      const later = await year(ids.tenantA, "RR cap 3001", "3001-01-01", "3001-12-31");
      const makeClasses = (count: number, from: number) =>
        q(`INSERT INTO classes (tenant_id, academic_year_id, name) SELECT $1, $2, 'Cap target ' || lpad(g::text, 4, '0') FROM generate_series($3::int, $3::int + $4::int - 1) AS g`, [ids.tenantA, later, from, count]);
      await makeClasses(500, 1);
      const exact = (await get("ct", source)).json().promotion_roster as Json;
      expect(exact.targets).toHaveLength(500);
      expect(exact.truncated).toBe(false);
      await makeClasses(1, 501);
      const over = (await get("ct", source)).json().promotion_roster as Json;
      expect(over.targets).toHaveLength(500);
      expect(over.truncated).toBe(true);
      expect(over.targets[0].name).toBe("Cap target 0001");
      expect(over.targets[499].name).toBe("Cap target 0500");
    }, 120_000);

    it("lists 100 later years at most, and says so", async () => {
      const early = await year(ids.tenantA, "RR cap 3099", "3099-01-01", "3099-12-31");
      const source = await klass(ids.tenantA, early, "Cap years source", id.ctStaff!);
      await q(
        `INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) SELECT $1, 'RR far ' || g, make_date(3099 + g, 1, 1), make_date(3099 + g, 12, 31) FROM generate_series(1, 100) AS g`,
        [ids.tenantA],
      );
      const exact = (await get("ct", source)).json().promotion_roster as Json;
      expect(exact.years).toHaveLength(100);
      expect(exact.truncated).toBe(false);
      await year(ids.tenantA, "RR far 101", "3200-01-01", "3200-12-31");
      const over = (await get("ct", source)).json().promotion_roster as Json;
      expect(over.years).toHaveLength(100);
      expect(over.truncated).toBe(true);
      expect(over.years[0].label).toBe("RR far 1");
    }, 120_000);
  });

  describe("order", () => {
    it("lists years earliest first and targets by year, then name without regard to case (ids would put them in a random order)", async () => {
      const early = await year(ids.tenantA, "RR ord 3500", "3500-01-01", "3500-12-31");
      const source = await klass(ids.tenantA, early, "Order source", id.ctStaff!);
      // made latest year first, and in no particular name order
      const y2 = await year(ids.tenantA, "RR ord 3502", "3502-01-01", "3502-12-31");
      const y1 = await year(ids.tenantA, "RR ord 3501", "3501-01-01", "3501-12-31");
      const names1 = ["delta", "Bravo", "alpha", "Charlie", "echo", "Foxtrot"];
      const names2 = ["Zulu", "yankee", "X-ray", "whiskey", "Victor", "uniform"];
      for (const [yearId, name] of [...names2.map((x) => [y2, x] as const), ...names1.map((x) => [y1, x] as const)]) await klass(ids.tenantA, yearId, name);
      const roster = (await get("ct", source)).json().promotion_roster as Json;
      expect(roster.years.map((y: Json) => y.label)).toEqual(["RR ord 3501", "RR ord 3502"]);
      expect(roster.targets.map((t: Json) => t.name)).toEqual([...lowerSort(names1), ...lowerSort(names2)]);
      expect(roster.targets.slice(0, 6).every((t: Json) => t.academic_year_id === y1)).toBe(true);
    }, 120_000);
  });
});
