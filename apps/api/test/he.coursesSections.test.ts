import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * W1.8 (migration 132, docs/HIGHER-ED-COURSES.md): a course's department, a section's room, capacity and weekly meetings, and
 * withdrawing an enrolment, through the real figbloom_app login. Negative first: another school's rows, a parent, a student, a
 * driver, a school that is not a higher-education school, an empty or unknown-field body, a capacity under the enrolled count, an
 * overlapping meeting (also two at once), a withdrawn enrolment re-opened, a first grade on a withdrawn enrolment.
 */

type Ctx = Awaited<ReturnType<typeof createTestApp>>;
type Row = Record<string, any>;
type Method = "GET" | "POST" | "PATCH";

const SPEC = {
  courses: "/v1/tenants/{tenantId}/he-courses",
  course: "/v1/tenants/{tenantId}/he-courses/{courseId}",
  sections: "/v1/tenants/{tenantId}/he-sections",
  section: "/v1/tenants/{tenantId}/he-sections/{sectionId}",
  meetings: "/v1/tenants/{tenantId}/he-sections/{sectionId}/meetings",
  meeting: "/v1/tenants/{tenantId}/he-section-meetings/{meetingId}",
  meetingArchive: "/v1/tenants/{tenantId}/he-section-meetings/{meetingId}/archive",
  enrolments: "/v1/tenants/{tenantId}/he-enrolments",
  withdraw: "/v1/tenants/{tenantId}/he-enrolments/{enrolmentId}/withdraw",
  teaching: "/v1/tenants/{tenantId}/me/teaching/he-sections",
};

/** The rows made in `beforeAll`, by what they are (typed, so a misspelt key is a compile error, not an `undefined` id). */
interface Ids {
  t1: string; tB: string; // the semester of school A and of school B
  course: string; courseB: string; // CS101 of school A, BB100 of school B
  S1: string; S2: string; SB: string; // two sections of school A, one of school B
  ada: string; ben: string; cy: string; bea: string; // learners (bea is school B's)
}

describe("higher-education course department, section room/capacity/meetings and withdrawing an enrolment", () => {
  let ctx: Ctx;
  let ids: FixtureIds;
  const spec = loadSpec();
  const tok: Record<string, string> = {};
  const id = {} as Ids;

  const send = (method: Method, who: string | null, path: string, opts: { tenant?: string; payload?: unknown; key?: string } = {}) => {
    const tenant = opts.tenant ?? ids.tenantA;
    return ctx.app.inject({
      method,
      url: `/v1/tenants/${tenant}${path}`,
      headers: {
        ...(who ? { authorization: `Bearer ${tok[who]}` } : {}),
        "x-tenant-id": tenant,
        ...(opts.key ? { "idempotency-key": opts.key } : {}),
      },
      ...(opts.payload === undefined ? {} : { payload: opts.payload as Record<string, unknown> }),
    });
  };
  const q = (sql: string, params: unknown[] = []) => ctx.pool.query(sql, params);
  const one = async (sql: string, params: unknown[]) => (await q(sql, params)).rows[0].id as string;
  const conforms = (method: string, specPath: string, body: unknown, status = 200) => {
    const schema = responseSchema(spec, method, specPath, status);
    expect(typeof schema, specPath).toBe("object");
    const errs = validate(spec, schema, body);
    expect(errs, `${specPath}: ${errs.join("; ")}`).toEqual([]);
  };
  const audits = async (type: string, key: string, value: string): Promise<Row[]> =>
    (
      await q(
        `SELECT detail, actor_user_id FROM security_audit_events
          WHERE event_type = $1 AND detail->>$2 = $3 ORDER BY occurred_at, id`,
        [type, key, value],
      )
    ).rows;

  async function member(name: string, role: string, loginId: string, tenant: string): Promise<string> {
    const userId = randomUUID();
    await q(
      `INSERT INTO users (id, email, password_hash, full_name, status) SELECT $1, NULL, password_hash, $2, 'active' FROM users WHERE id = $3`,
      [userId, name, ids.adminA],
    );
    await q(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, $3, $4)`, [userId, tenant, role, loginId]);
    return userId;
  }
  async function login(tenantId: string, loginId: string): Promise<string> {
    const res = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/login-id", payload: { tenantId, loginId, password: "correct-horse-battery" } });
    expect(res.statusCode, res.body).toBe(200);
    return res.json().token as string;
  }
  async function created(who: string, tenant: string, path: string, payload: unknown, key: string): Promise<string> {
    const res = await send("POST", who, path, { tenant, payload });
    expect(res.statusCode, `POST ${path} ${res.body}`).toBe(201);
    return res.json()[key].id as string;
  }
  const learner = (tenant: string, admission: string, name: string) =>
    one(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [tenant, admission, name]);
  const section = async (who: string, sectionId: string, tenant?: string): Promise<Row> => {
    const res = await send("GET", who, "/he-sections", { tenant });
    expect(res.statusCode, res.body).toBe(200);
    return (res.json().sections as Row[]).find((s) => s.id === sectionId)!;
  };
  const meetings = async (sectionId: string, query = ""): Promise<Row[]> => {
    const res = await send("GET", "admin", `/he-sections/${sectionId}/meetings${query}`);
    expect(res.statusCode, res.body).toBe(200);
    conforms("GET", SPEC.meetings, res.json());
    return res.json().meetings as Row[];
  };

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const A = ids.tenantA;
    const B = ids.tenantB;
    for (const t of [A, B]) {
      await q(
        `INSERT INTO school_profiles (tenant_id, institution_type) VALUES ($1, 'higher_ed') ON CONFLICT (tenant_id) DO UPDATE SET institution_type = 'higher_ed'`,
        [t],
      );
    }
    await member("Student One", "student", "ST-0001", A);
    await member("Driver One", "driver", "DR-0001", A);
    await member("Admin B", "school_admin", "AD-0002", B);

    const year = await one(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, 'HE 2026', '2026-01-01', '2026-12-31', true) RETURNING id`, [A]);
    id.t1 = await one(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on, is_current) VALUES ($1, $2, 1, 'Semester 1 2026', '2026-01-05', '2026-05-30', true) RETURNING id`, [A, year]);
    const yearB = await one(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, 'HEB 2026', '2026-01-01', '2026-12-31', true) RETURNING id`, [B]);
    id.tB = await one(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on, is_current) VALUES ($1, $2, 1, 'B Semester 1', '2026-01-05', '2026-05-30', true) RETURNING id`, [B, yearB]);

    tok.admin = (await ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email: "admin-a@example.com", password: "correct-horse-battery" } })).json().token;
    tok.adminB = await login(B, "AD-0002");
    tok.parent = await login(A, "PT-0001");
    tok.student = await login(A, "ST-0001");
    tok.driver = await login(A, "DR-0001");

    id.course = await created("admin", A, "/he-courses", { code: "CS101", title: "Data Structures" }, "course");
    id.courseB = await created("adminB", B, "/he-courses", { code: "BB100", title: "B Basics" }, "course");
    id.S1 = await created("admin", A, "/he-sections", { course_id: id.course, term_id: id.t1, label: "A" }, "section");
    id.S2 = await created("admin", A, "/he-sections", { course_id: id.course, term_id: id.t1, label: "B" }, "section");
    id.SB = await created("adminB", B, "/he-sections", { course_id: id.courseB, term_id: id.tB, label: "A" }, "section");
    id.ada = await learner(A, "HE-001", "Ada Mwangi");
    id.ben = await learner(A, "HE-002", "Ben Otieno");
    id.cy = await learner(A, "HE-003", "Cy Kamau");
    id.bea = await learner(B, "HEB-001", "Bea Bondo");
  }, 240_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  // ------------------------------------------------------------------------------------------------ course department

  describe("a course's department", () => {
    it("is optional on create, trimmed, blank means none, and the list and the response carry it", async () => {
      const withDept = await send("POST", "admin", "/he-courses", { payload: { code: "PH201", title: "Physics", department: "  Natural Sciences " } });
      expect(withDept.statusCode, withDept.body).toBe(201);
      conforms("POST", SPEC.courses, withDept.json(), 201);
      expect(withDept.json().course.department).toBe("Natural Sciences");
      const blank = await send("POST", "admin", "/he-courses", { payload: { code: "PH202", title: "Optics", department: "   " } });
      expect(blank.json().course.department).toBeNull();
      const absent = await send("POST", "admin", "/he-courses", { payload: { code: "PH203", title: "Waves" } });
      expect(absent.json().course.department).toBeNull();
      const list = await send("GET", "admin", "/he-courses");
      conforms("GET", SPEC.courses, list.json());
      const byCode = new Map((list.json().courses as Row[]).map((c) => [c.code, c]));
      expect(byCode.get("PH201")!.department).toBe("Natural Sciences");
      expect(byCode.get("PH203")!.department).toBeNull();
      expect(byCode.get("CS101")!.department).toBeNull();
    });

    it("is refused over 100 characters", async () => {
      const res = await send("POST", "admin", "/he-courses", { payload: { code: "PH299", title: "Long", department: "x".repeat(101) } });
      expect(res.statusCode, res.body).toBe(400);
    });

    it("PATCH changes the title and the department, clears the department with null, and audits the field names only", async () => {
      const course = id.course;
      const set = await send("PATCH", "admin", `/he-courses/${course}`, { payload: { department: "Computer Science" } });
      expect(set.statusCode, set.body).toBe(200);
      conforms("PATCH", SPEC.course, set.json());
      expect(set.json().course).toMatchObject({ id: course, code: "CS101", title: "Data Structures", department: "Computer Science", credit_hours: "3" });
      const retitled = await send("PATCH", "admin", `/he-courses/${course}`, { payload: { title: "Data Structures and Algorithms" } });
      expect(retitled.json().course).toMatchObject({ title: "Data Structures and Algorithms", department: "Computer Science" });
      const events = await audits("academics.he.course.updated", "courseId", course);
      expect(events.map((e) => e.detail.fields)).toEqual([["department"], ["title"]]);
      expect(JSON.stringify(events)).not.toContain("Computer Science");
      const cleared = await send("PATCH", "admin", `/he-courses/${course}`, { payload: { department: null } });
      expect(cleared.json().course.department).toBeNull();
      expect((await audits("academics.he.course.updated", "courseId", course)).length).toBe(3);
    });

    it("sending what the course already has changes nothing and writes no audit event", async () => {
      const before = (await audits("academics.he.course.updated", "courseId", id.course)).length;
      const res = await send("PATCH", "admin", `/he-courses/${id.course}`, { payload: { title: "Data Structures and Algorithms", department: null } });
      expect(res.statusCode, res.body).toBe(200);
      expect((await audits("academics.he.course.updated", "courseId", id.course)).length).toBe(before);
    });

    it("refuses an empty body, the code, the credit hours, an unknown field and a blank title", async () => {
      for (const payload of [{}, { code: "NEW1" }, { credit_hours: 4 }, { colour: "red" }, { title: "" }, { department: "" }]) {
        const res = await send("PATCH", "admin", `/he-courses/${id.course}`, { payload });
        expect(res.statusCode, JSON.stringify(payload) + res.body).toBe(400);
      }
      const row = (await q(`SELECT code, credit_hours::text AS credit_hours FROM he_courses WHERE id = $1`, [id.course])).rows[0];
      expect(row).toEqual({ code: "CS101", credit_hours: "3" });
    });

    it("another school's course, an unknown id and a malformed id are not found", async () => {
      expect((await send("PATCH", "admin", `/he-courses/${id.courseB}`, { payload: { department: "Hijack" } })).statusCode).toBe(404);
      expect((await send("PATCH", "admin", `/he-courses/${randomUUID()}`, { payload: { department: "x" } })).statusCode).toBe(404);
      expect((await send("PATCH", "admin", `/he-courses/not-a-uuid`, { payload: { department: "x" } })).statusCode).toBe(400);
      expect((await q(`SELECT department FROM he_courses WHERE id = $1`, [id.courseB])).rows[0].department).toBeNull();
    });

    it("needs the write permission, and a school that is not a higher-education school is refused", async () => {
      for (const who of ["parent", "student", "driver"]) {
        const res = await send("PATCH", who, `/he-courses/${id.course}`, { payload: { department: "Nope" } });
        expect(res.statusCode, `${who} ${res.body}`).toBe(403);
      }
      expect((await send("PATCH", null, `/he-courses/${id.course}`, { payload: { department: "Nope" } })).statusCode).toBe(401);
      await q(`UPDATE school_profiles SET institution_type = 'k12' WHERE tenant_id = $1`, [ids.tenantA]);
      try {
        const res = await send("PATCH", "admin", `/he-courses/${id.course}`, { payload: { department: "Nope" } });
        expect(res.statusCode, res.body).toBe(400);
      } finally {
        await q(`UPDATE school_profiles SET institution_type = 'higher_ed' WHERE tenant_id = $1`, [ids.tenantA]);
      }
    });
  });

  // ------------------------------------------------------------------------------------------------ section room and capacity

  describe("a section's room and capacity", () => {
    it("are optional on create, trimmed, and carried by the list", async () => {
      const course = await created("admin", ids.tenantA, "/he-courses", { code: "RC101", title: "Rooms" }, "course");
      const res = await send("POST", "admin", "/he-sections", { payload: { course_id: course, term_id: id.t1, label: "A", room: " LH 3 ", capacity: 40 } });
      expect(res.statusCode, res.body).toBe(201);
      conforms("POST", SPEC.sections, res.json(), 201);
      expect(res.json().section).toMatchObject({ room: "LH 3", capacity: 40 });
      const plain = await send("POST", "admin", "/he-sections", { payload: { course_id: course, term_id: id.t1, label: "B" } });
      expect(plain.json().section).toMatchObject({ room: null, capacity: null });
      const listed = await section("admin", res.json().section.id);
      expect(listed).toMatchObject({ room: "LH 3", capacity: 40 });
    });

    it("refuse a capacity of 0, a negative one, a fraction, one over 10000, and a room over 64 characters", async () => {
      for (const extra of [{ capacity: 0 }, { capacity: -3 }, { capacity: 1.5 }, { capacity: 10001 }, { room: "r".repeat(65) }]) {
        const res = await send("POST", "admin", "/he-sections", { payload: { course_id: id.course, term_id: id.t1, label: "Z", ...extra } });
        expect(res.statusCode, JSON.stringify(extra) + res.body).toBe(400);
      }
    });

    it("PATCH changes them, clears them with null, and audits the field names", async () => {
      const set = await send("PATCH", "admin", `/he-sections/${id.S1}`, { payload: { room: "Lab 2", capacity: 30 } });
      expect(set.statusCode, set.body).toBe(200);
      conforms("PATCH", SPEC.section, set.json());
      expect(set.json().section).toMatchObject({ room: "Lab 2", capacity: 30, label: "A", course_id: id.course });
      const events = await audits("academics.he.section.updated", "sectionId", id.S1);
      expect(events.map((e) => e.detail.fields)).toEqual([["room", "capacity"]]);
      const roomOnly = await send("PATCH", "admin", `/he-sections/${id.S1}`, { payload: { room: "Lab 4" } });
      expect(roomOnly.json().section).toMatchObject({ room: "Lab 4", capacity: 30 });
      const cleared = await send("PATCH", "admin", `/he-sections/${id.S1}`, { payload: { room: null, capacity: null } });
      expect(cleared.json().section).toMatchObject({ room: null, capacity: null });
      // an instructor change keeps its own event and still works alone
      const staffId = await one(`INSERT INTO staff_members (tenant_id, full_name, classification, active) VALUES ($1, 'Dr Room', 'teacher', true) RETURNING id`, [ids.tenantA]);
      const inst = await send("PATCH", "admin", `/he-sections/${id.S1}`, { payload: { instructor_staff_id: staffId } });
      expect(inst.statusCode, inst.body).toBe(200);
      expect((await audits("academics.he.section.instructor_changed", "sectionId", id.S1)).length).toBe(1);
      expect((await audits("academics.he.section.updated", "sectionId", id.S1)).length).toBe(3);
    });

    it("sending only what the section already has writes no audit event; an empty body or an unknown field is refused", async () => {
      await send("PATCH", "admin", `/he-sections/${id.S2}`, { payload: { room: "Hall", capacity: 10 } });
      const before = (await audits("academics.he.section.updated", "sectionId", id.S2)).length;
      const same = await send("PATCH", "admin", `/he-sections/${id.S2}`, { payload: { room: "Hall", capacity: 10 } });
      expect(same.statusCode, same.body).toBe(200);
      expect((await audits("academics.he.section.updated", "sectionId", id.S2)).length).toBe(before);
      for (const payload of [{}, { label: "C" }, { course_id: randomUUID() }, { capacity: 0 }, { room: "" }]) {
        const res = await send("PATCH", "admin", `/he-sections/${id.S2}`, { payload });
        expect(res.statusCode, JSON.stringify(payload) + res.body).toBe(400);
      }
      expect(await section("admin", id.S2)).toMatchObject({ label: "B", room: "Hall", capacity: 10 });
    });

    it("a capacity under the learners enrolled now is refused (409); equal is fine; a withdrawn learner does not count", async () => {
      const course = await created("admin", ids.tenantA, "/he-courses", { code: "CP101", title: "Capacity" }, "course");
      const sec = await created("admin", ids.tenantA, "/he-sections", { course_id: course, term_id: id.t1, label: "A", capacity: 5 }, "section");
      const e1 = await created("admin", ids.tenantA, "/he-enrolments", { section_id: sec, learner_id: id.ada }, "enrolment");
      await created("admin", ids.tenantA, "/he-enrolments", { section_id: sec, learner_id: id.ben }, "enrolment");
      await created("admin", ids.tenantA, "/he-enrolments", { section_id: sec, learner_id: id.cy }, "enrolment");
      const low = await send("PATCH", "admin", `/he-sections/${sec}`, { payload: { capacity: 2 } });
      expect(low.statusCode, low.body).toBe(409);
      expect(low.json().error.message).toContain("3 learners");
      expect((await section("admin", sec)).capacity).toBe(5);
      expect((await send("PATCH", "admin", `/he-sections/${sec}`, { payload: { capacity: 3 } })).statusCode).toBe(200);
      await send("POST", "admin", `/he-enrolments/${e1}/withdraw`);
      expect((await send("PATCH", "admin", `/he-sections/${sec}`, { payload: { capacity: 2 } })).statusCode).toBe(200);
      // a section already above its capacity can still be saved with the same capacity
      await q(`UPDATE he_sections SET capacity = 1 WHERE id = $1`, [sec]);
      expect((await send("PATCH", "admin", `/he-sections/${sec}`, { payload: { capacity: 1, room: "Annex" } })).statusCode).toBe(200);
    });

    it("the database does not stop an enrolment above the capacity (shown, not enforced)", async () => {
      const course = await created("admin", ids.tenantA, "/he-courses", { code: "CP102", title: "Over" }, "course");
      const sec = await created("admin", ids.tenantA, "/he-sections", { course_id: course, term_id: id.t1, label: "A", capacity: 1 }, "section");
      await created("admin", ids.tenantA, "/he-enrolments", { section_id: sec, learner_id: id.ada }, "enrolment");
      const second = await send("POST", "admin", "/he-enrolments", { payload: { section_id: sec, learner_id: id.ben } });
      expect(second.statusCode, second.body).toBe(201);
    });

    it("another school's section, an unknown id and a non-writer are refused", async () => {
      expect((await send("PATCH", "admin", `/he-sections/${id.SB}`, { payload: { room: "Hijack" } })).statusCode).toBe(404);
      expect((await send("PATCH", "admin", `/he-sections/${randomUUID()}`, { payload: { room: "x" } })).statusCode).toBe(404);
      for (const who of ["parent", "student", "driver"]) {
        expect((await send("PATCH", who, `/he-sections/${id.S1}`, { payload: { room: "Nope" } })).statusCode, who).toBe(403);
      }
      expect((await q(`SELECT room FROM he_sections WHERE id = $1`, [id.SB])).rows[0].room).toBeNull();
    });

    it("a lecturer's own sections carry the room and the capacity", async () => {
      const userId = await member("Lecturer Room", "teacher", "TC-0077", ids.tenantA);
      const staffId = await one(`INSERT INTO staff_members (tenant_id, full_name, classification, user_id, active) VALUES ($1, 'Dr Room Two', 'teacher', $2, true) RETURNING id`, [ids.tenantA, userId]);
      tok.lec = await login(ids.tenantA, "TC-0077");
      const course = await created("admin", ids.tenantA, "/he-courses", { code: "LR101", title: "Lecturer rooms" }, "course");
      const sec = await created("admin", ids.tenantA, "/he-sections", { course_id: course, term_id: id.t1, label: "A", instructor_staff_id: staffId, room: "LH 9", capacity: 25 }, "section");
      const res = await send("GET", "lec", "/me/teaching/he-sections");
      expect(res.statusCode, res.body).toBe(200);
      conforms("GET", SPEC.teaching, res.json());
      expect((res.json().sections as Row[]).find((s) => s.id === sec)).toMatchObject({ room: "LH 9", capacity: 25, enrolled_count: 0 });
    });
  });

  // ------------------------------------------------------------------------------------------------ meetings

  describe("a section's weekly meetings", () => {
    const post = (sectionId: string, payload: unknown, who = "admin", key?: string) =>
      send("POST", who, `/he-sections/${sectionId}/meetings`, { payload, key });

    it("adds, lists (by weekday then time), changes and archives a meeting, and audits each step", async () => {
      const sec = id.S1;
      const tue = await post(sec, { day_of_week: 2, starts_at: "14:00", ends_at: "16:00", label: "Lab", room: " Lab 1 " });
      expect(tue.statusCode, tue.body).toBe(201);
      conforms("POST", SPEC.meetings, tue.json(), 201);
      expect(tue.json().meeting).toMatchObject({ section_id: sec, day_of_week: 2, starts_at: "14:00:00", ends_at: "16:00:00", label: "Lab", room: "Lab 1", active: true, archived_at: null });
      const mon = await post(sec, { day_of_week: 1, starts_at: "09:00:00", ends_at: "11:00:00" });
      expect(mon.json().meeting).toMatchObject({ label: null, room: null });
      const early = await post(sec, { day_of_week: 2, starts_at: "08:00", ends_at: "10:00" });
      expect((await meetings(sec)).map((m) => `${m.day_of_week} ${m.starts_at}`)).toEqual(["1 09:00:00", "2 08:00:00", "2 14:00:00"]);

      const changed = await send("PATCH", "admin", `/he-section-meetings/${tue.json().meeting.id}`, { payload: { ends_at: "15:30", label: null } });
      expect(changed.statusCode, changed.body).toBe(200);
      conforms("PATCH", SPEC.meeting, changed.json());
      expect(changed.json().meeting).toMatchObject({ starts_at: "14:00:00", ends_at: "15:30:00", label: null, room: "Lab 1" });
      const updates = await audits("academics.he.section_meeting.updated", "meetingId", tue.json().meeting.id);
      expect(updates.map((e) => e.detail.fields)).toEqual([["ends_at", "label"]]);

      const archived = await send("POST", "admin", `/he-section-meetings/${early.json().meeting.id}/archive`);
      expect(archived.statusCode, archived.body).toBe(200);
      conforms("POST", SPEC.meetingArchive, archived.json());
      expect(archived.json().meeting).toMatchObject({ active: false });
      expect(archived.json().meeting.archived_at).toBeTruthy();
      expect((await meetings(sec)).map((m) => m.id)).not.toContain(early.json().meeting.id);
      expect((await meetings(sec, "?active=false")).map((m) => m.id)).toEqual([early.json().meeting.id]);
      expect((await audits("academics.he.section_meeting.created", "sectionId", sec)).length).toBe(3);
      expect((await audits("academics.he.section_meeting.archived", "meetingId", early.json().meeting.id)).length).toBe(1);
    });

    it("refuses overlap on the same weekday (409), allows adjacent windows, other days and other sections", async () => {
      const sec = id.S2;
      expect((await post(sec, { day_of_week: 3, starts_at: "10:00", ends_at: "12:00" })).statusCode).toBe(201);
      for (const [s, e] of [["10:00", "12:00"], ["09:00", "10:30"], ["11:00", "13:00"], ["10:30", "11:30"], ["09:00", "13:00"]]) {
        const res = await post(sec, { day_of_week: 3, starts_at: s, ends_at: e });
        expect(res.statusCode, `${s}-${e} ${res.body}`).toBe(409);
      }
      expect((await post(sec, { day_of_week: 3, starts_at: "12:00", ends_at: "13:00" })).statusCode, "adjacent after").toBe(201);
      expect((await post(sec, { day_of_week: 3, starts_at: "09:00", ends_at: "10:00" })).statusCode, "adjacent before").toBe(201);
      expect((await post(sec, { day_of_week: 4, starts_at: "10:00", ends_at: "12:00" })).statusCode, "other day").toBe(201);
      expect((await post(id.S1, { day_of_week: 3, starts_at: "10:00", ends_at: "12:00" })).statusCode, "other section").toBe(201);
    });

    it("an edit into an overlap is refused, an edit that keeps its own window is not a clash with itself, archive frees the time", async () => {
      const sec = id.S2;
      const a = (await post(sec, { day_of_week: 5, starts_at: "08:00", ends_at: "09:00" })).json().meeting;
      const b = (await post(sec, { day_of_week: 5, starts_at: "10:00", ends_at: "11:00" })).json().meeting;
      const clash = await send("PATCH", "admin", `/he-section-meetings/${b.id}`, { payload: { starts_at: "08:30" } });
      expect(clash.statusCode, clash.body).toBe(409);
      expect((await send("PATCH", "admin", `/he-section-meetings/${b.id}`, { payload: { starts_at: "10:15", ends_at: "10:45" } })).statusCode).toBe(200);
      expect((await send("PATCH", "admin", `/he-section-meetings/${b.id}`, { payload: { day_of_week: 4, starts_at: "10:00", ends_at: "12:00" } })).statusCode, "moving to a day with a clash").toBe(409);
      expect((await send("POST", "admin", `/he-section-meetings/${a.id}/archive`)).statusCode).toBe(200);
      expect((await post(sec, { day_of_week: 5, starts_at: "08:00", ends_at: "09:00" })).statusCode, "the freed time").toBe(201);
    });

    it("archiving twice returns the same row with one audit event; an archived meeting cannot be edited; replay by key returns the same meeting", async () => {
      const m = (await post(id.S2, { day_of_week: 6, starts_at: "08:00", ends_at: "09:00" })).json().meeting;
      const first = await send("POST", "admin", `/he-section-meetings/${m.id}/archive`);
      const second = await send("POST", "admin", `/he-section-meetings/${m.id}/archive`);
      expect(second.statusCode, second.body).toBe(200);
      expect(second.json().meeting.archived_at).toBe(first.json().meeting.archived_at);
      expect((await audits("academics.he.section_meeting.archived", "meetingId", m.id)).length).toBe(1);
      const edit = await send("PATCH", "admin", `/he-section-meetings/${m.id}`, { payload: { room: "Nope" } });
      expect(edit.statusCode, edit.body).toBe(400);
      const key = randomUUID();
      const r1 = await post(id.S2, { day_of_week: 7, starts_at: "08:00", ends_at: "09:00" }, "admin", key);
      const r2 = await post(id.S2, { day_of_week: 7, starts_at: "08:00", ends_at: "09:00" }, "admin", key);
      expect(r1.statusCode).toBe(201);
      expect(r2.statusCode, r2.body).toBe(201);
      expect(r2.headers["idempotent-replayed"]).toBe("true");
      expect(r2.json().meeting.id).toBe(r1.json().meeting.id);
      expect((await meetings(id.S2)).filter((x) => x.day_of_week === 7).length).toBe(1);
    });

    it("two overlapping meetings added at the same moment: exactly one is kept", async () => {
      const course = await created("admin", ids.tenantA, "/he-courses", { code: "RACE1", title: "Race" }, "course");
      const sec = await created("admin", ids.tenantA, "/he-sections", { course_id: course, term_id: id.t1, label: "A" }, "section");
      const results = await Promise.all(
        [1, 2, 3, 4].map((i) => post(sec, { day_of_week: 1, starts_at: `0${i}:00`, ends_at: `0${i + 1}:30` })),
      );
      expect(results.filter((r) => r.statusCode === 201).length + results.filter((r) => r.statusCode === 409).length).toBe(4);
      const kept = await meetings(sec);
      // every kept pair is non-overlapping
      for (let i = 0; i < kept.length; i++) for (let j = i + 1; j < kept.length; j++) {
        expect(kept[i]!.starts_at < kept[j]!.ends_at && kept[i]!.ends_at > kept[j]!.starts_at, `${kept[i]!.starts_at} vs ${kept[j]!.starts_at}`).toBe(false);
      }
      const same = await Promise.all([0, 1].map(() => post(sec, { day_of_week: 2, starts_at: "10:00", ends_at: "11:00" })));
      expect(same.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    });

    it("refuses a bad weekday, bad times, an end before the start, an empty patch and an unknown field", async () => {
      for (const payload of [
        { day_of_week: 0, starts_at: "09:00", ends_at: "10:00" },
        { day_of_week: 8, starts_at: "09:00", ends_at: "10:00" },
        { day_of_week: 1, starts_at: "25:00", ends_at: "26:00" },
        { day_of_week: 1, starts_at: "9:00", ends_at: "10:00" },
        { day_of_week: 1, starts_at: "10:00", ends_at: "10:00" },
        { day_of_week: 1, starts_at: "11:00", ends_at: "10:00" },
        { day_of_week: 1, starts_at: "09:00" },
        { day_of_week: 1, starts_at: "09:00", ends_at: "10:00", section_id: randomUUID() },
        { day_of_week: 1, starts_at: "09:00", ends_at: "10:00", label: "l".repeat(65) },
      ]) {
        const res = await post(id.S1, payload);
        expect(res.statusCode, JSON.stringify(payload) + res.body).toBe(400);
      }
      const m = (await post(id.S1, { day_of_week: 7, starts_at: "20:00", ends_at: "21:00" })).json().meeting;
      for (const payload of [{}, { section_id: randomUUID() }, { starts_at: "22:00", ends_at: "21:30" }, { active: false }]) {
        const res = await send("PATCH", "admin", `/he-section-meetings/${m.id}`, { payload });
        expect(res.statusCode, JSON.stringify(payload) + res.body).toBe(400);
      }
    });

    it("another school's section and meeting are not found, in every direction", async () => {
      const mine = (await post(id.S1, { day_of_week: 7, starts_at: "06:00", ends_at: "07:00" })).json().meeting;
      expect((await send("GET", "adminB", `/he-sections/${id.S1}/meetings`, { tenant: ids.tenantB })).statusCode).toBe(404);
      expect((await send("PATCH", "adminB", `/he-section-meetings/${mine.id}`, { tenant: ids.tenantB, payload: { room: "Hijack" } })).statusCode).toBe(404);
      expect((await send("POST", "adminB", `/he-section-meetings/${mine.id}/archive`, { tenant: ids.tenantB })).statusCode).toBe(404);
      expect((await send("POST", "adminB", `/he-sections/${id.S1}/meetings`, { tenant: ids.tenantB, payload: { day_of_week: 1, starts_at: "09:00", ends_at: "10:00" } })).statusCode).toBe(404);
      expect((await post(id.SB, { day_of_week: 1, starts_at: "09:00", ends_at: "10:00" })).statusCode, "A's admin on B's section").toBe(404);
      expect((await send("GET", "admin", `/he-sections/${randomUUID()}/meetings`)).statusCode).toBe(404);
      expect((await send("PATCH", "admin", `/he-section-meetings/${randomUUID()}`, { payload: { room: "x" } })).statusCode).toBe(404);
      expect((await send("POST", "admin", `/he-section-meetings/${randomUUID()}/archive`)).statusCode).toBe(404);
    });

    it("writes need the write permission and reads the read permission; a school that is not higher-ed is refused", async () => {
      for (const who of ["parent", "student", "driver"]) {
        expect((await post(id.S1, { day_of_week: 1, starts_at: "05:00", ends_at: "06:00" }, who)).statusCode, `${who} post`).toBe(403);
        expect((await send("GET", who, `/he-sections/${id.S1}/meetings`)).statusCode, `${who} get`).toBe(403);
      }
      expect((await post(id.S1, { day_of_week: 1, starts_at: "05:00", ends_at: "06:00" }, null as unknown as string)).statusCode).toBe(401);
      await q(`UPDATE school_profiles SET institution_type = 'k12' WHERE tenant_id = $1`, [ids.tenantA]);
      try {
        expect((await post(id.S1, { day_of_week: 1, starts_at: "05:00", ends_at: "06:00" })).statusCode).toBe(400);
        expect((await send("GET", "admin", `/he-sections/${id.S1}/meetings`)).statusCode).toBe(400);
      } finally {
        await q(`UPDATE school_profiles SET institution_type = 'higher_ed' WHERE tenant_id = $1`, [ids.tenantA]);
      }
    });

    it("the runtime role can neither delete a meeting nor move it to another section or school", async () => {
      const m = (await post(id.S1, { day_of_week: 7, starts_at: "04:00", ends_at: "05:00" })).json().meeting;
      const client = await ctx.pool.connect();
      try {
        for (const sql of [
          `DELETE FROM he_section_meetings WHERE id = $1`,
          `UPDATE he_section_meetings SET section_id = '${id.S2}' WHERE id = $1`,
          `UPDATE he_section_meetings SET tenant_id = '${ids.tenantB}' WHERE id = $1`,
        ]) {
          await client.query("BEGIN");
          await client.query("SET LOCAL ROLE figbloom_app");
          await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [ids.tenantA]);
          await expect(client.query(sql, [m.id]), sql).rejects.toMatchObject({ code: "42501" });
          await client.query("ROLLBACK");
        }
      } finally {
        await client.query("ROLLBACK").catch(() => undefined);
        client.release();
      }
    });
  });

  // ------------------------------------------------------------------------------------------------ withdrawing an enrolment

  describe("withdrawing an enrolment", () => {
    let course: string;
    let sec: string;
    let lecUser: string;
    let lecStaff: string;
    const enrol = (learnerId: string, section = sec) => created("admin", ids.tenantA, "/he-enrolments", { section_id: section, learner_id: learnerId }, "enrolment");
    const withdraw = (who: string | null, enrolmentId: string, opts: { tenant?: string; key?: string } = {}) =>
      send("POST", who, `/he-enrolments/${enrolmentId}/withdraw`, opts);
    const enrolmentRow = async (enrolmentId: string) =>
      (await q(`SELECT status, withdrawn_at, withdrawn_by FROM he_enrolments WHERE id = $1`, [enrolmentId])).rows[0];

    beforeAll(async () => {
      lecUser = await member("Lecturer Withdraw", "teacher", "TC-0088", ids.tenantA);
      lecStaff = await one(`INSERT INTO staff_members (tenant_id, full_name, classification, user_id, active) VALUES ($1, 'Dr Withdraw', 'teacher', $2, true) RETURNING id`, [ids.tenantA, lecUser]);
      tok.lecW = await login(ids.tenantA, "TC-0088");
      course = await created("admin", ids.tenantA, "/he-courses", { code: "WD101", title: "Withdrawals" }, "course");
      sec = await created("admin", ids.tenantA, "/he-sections", { course_id: course, term_id: id.t1, label: "A", instructor_staff_id: lecStaff }, "section");
    });

    it("sets the status with the time and the person, keeps the row, frees the seat and leaves the roster at once", async () => {
      const e = await enrol(id.ada);
      await enrol(id.ben);
      const countOf = async () => {
        const res = await send("GET", "lecW", "/me/teaching/he-sections");
        return (res.json().sections as Row[]).find((s) => s.id === sec)!.enrolled_count as number;
      };
      const rosterOf = async () => {
        const res = await send("GET", "lecW", `/me/teaching/he-sections/${sec}/enrolments`);
        return (res.json().enrolments as Row[]).map((r) => r.full_name as string);
      };
      expect(await countOf()).toBe(2);
      expect(await rosterOf()).toEqual(["Ada Mwangi", "Ben Otieno"]);
      const res = await withdraw("admin", e);
      expect(res.statusCode, res.body).toBe(200);
      conforms("POST", SPEC.withdraw, res.json());
      expect(res.json().enrolment).toMatchObject({ id: e, section_id: sec, learner_id: id.ada, status: "withdrawn" });
      expect(res.json().enrolment.withdrawn_at).toBeTruthy();
      const row = await enrolmentRow(e);
      expect(row.status).toBe("withdrawn");
      expect(row.withdrawn_by).toBe(ids.adminA);
      expect(await countOf()).toBe(1);
      expect(await rosterOf()).toEqual(["Ben Otieno"]);
      const list = await send("GET", "admin", `/he-enrolments?sectionId=${sec}`);
      conforms("GET", SPEC.enrolments, list.json());
      const listed = (list.json().enrolments as Row[]).find((x) => x.id === e)!;
      expect(listed).toMatchObject({ status: "withdrawn" });
      expect(listed.withdrawn_at).toBeTruthy();
      const events = await audits("academics.he.enrolment.withdrawn", "enrolmentId", e);
      expect(events.length).toBe(1);
      expect(events[0]!.detail).toEqual({ enrolmentId: e, sectionId: sec, learnerId: id.ada });
    });

    it("withdrawing twice returns the same row with one audit event; a retry with the same key replays", async () => {
      const e = await enrol(id.cy);
      const key = randomUUID();
      const first = await withdraw("admin", e, { key });
      const replay = await withdraw("admin", e, { key });
      expect(replay.statusCode, replay.body).toBe(200);
      expect(replay.headers["idempotent-replayed"]).toBe("true");
      const again = await withdraw("admin", e);
      expect(again.statusCode, again.body).toBe(200);
      expect(again.json().enrolment.withdrawn_at).toBe(first.json().enrolment.withdrawn_at);
      expect((await audits("academics.he.enrolment.withdrawn", "enrolmentId", e)).length).toBe(1);
    });

    it("the learner cannot be enrolled in that section again (409, and the message says why); another section is fine", async () => {
      const again = await send("POST", "admin", "/he-enrolments", { payload: { section_id: sec, learner_id: id.ada } });
      expect(again.statusCode, again.body).toBe(409);
      expect(again.json().error.message).toContain("withdrew");
      const live = await send("POST", "admin", "/he-enrolments", { payload: { section_id: sec, learner_id: id.ben } });
      expect(live.statusCode).toBe(409);
      expect(live.json().error.message).toContain("already enrolled");
      expect((await send("POST", "admin", "/he-enrolments", { payload: { section_id: id.S1, learner_id: id.ada } })).statusCode).toBe(201);
    });

    it("a first grade is refused for a withdrawn enrolment, but an existing grade can still be corrected", async () => {
      const gradedSec = await created("admin", ids.tenantA, "/he-sections", { course_id: course, term_id: id.t1, label: "G" }, "section");
      const withGrade = await enrol(id.ada, gradedSec);
      const noGrade = await enrol(id.ben, gradedSec);
      const grade = await send("POST", "admin", `/he-enrolments/${withGrade}/grade`, { payload: { score: 60, grade: "B" } });
      expect(grade.statusCode, grade.body).toBe(201);
      expect((await withdraw("admin", withGrade)).statusCode).toBe(200);
      expect((await withdraw("admin", noGrade)).statusCode).toBe(200);
      const first = await send("POST", "admin", `/he-enrolments/${noGrade}/grade`, { payload: { score: 50, grade: "C" } });
      expect(first.statusCode, first.body).toBe(409);
      const fix = await send("POST", "admin", `/he-enrolments/${withGrade}/grade-corrections`, {
        payload: { score: 65, grade: "B", reason: "Marking review", row_version: grade.json().grade.row_version },
      });
      expect(fix.statusCode, fix.body).toBe(200);
      expect((await q(`SELECT count(*)::int AS n FROM he_grades WHERE enrolment_id = $1`, [withGrade])).rows[0].n).toBe(1);
    });

    it("another school's enrolment, an unknown id and a malformed id are not found", async () => {
      const eB = await created("adminB", ids.tenantB, "/he-enrolments", { section_id: id.SB, learner_id: id.bea }, "enrolment");
      expect((await withdraw("admin", eB)).statusCode).toBe(404);
      expect((await withdraw("adminB", await enrol(id.cy, id.S2), { tenant: ids.tenantB })).statusCode).toBe(404);
      expect((await withdraw("admin", randomUUID())).statusCode).toBe(404);
      expect((await withdraw("admin", "not-a-uuid")).statusCode).toBe(400);
      expect((await enrolmentRow(eB)).status).toBe("enrolled");
    });

    it("needs the write permission: a parent, a student, a driver and a lecturer cannot withdraw a learner", async () => {
      const e = await enrol(id.cy, await created("admin", ids.tenantA, "/he-sections", { course_id: course, term_id: id.t1, label: "P" }, "section"));
      for (const who of ["parent", "student", "driver", "lecW"]) {
        const res = await withdraw(who, e);
        expect(res.statusCode, `${who} ${res.body}`).toBe(403);
      }
      expect((await withdraw(null, e)).statusCode).toBe(401);
      expect((await enrolmentRow(e)).status).toBe("enrolled");
    });

    it("the runtime role cannot re-open a withdrawn enrolment, rewrite who withdrew it, or withdraw without a time; the owner still can", async () => {
      const wsec = await created("admin", ids.tenantA, "/he-sections", { course_id: course, term_id: id.t1, label: "R" }, "section");
      const gone = await enrol(id.ada, wsec);
      const live = await enrol(id.ben, wsec);
      expect((await withdraw("admin", gone)).statusCode).toBe(200);
      const asApp = async (sql: string, params: unknown[]) => {
        const client = await ctx.pool.connect();
        try {
          await client.query("BEGIN");
          await client.query("SET LOCAL ROLE figbloom_app");
          await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [ids.tenantA]);
          return await client.query(sql, params);
        } finally {
          await client.query("ROLLBACK").catch(() => undefined);
          client.release();
        }
      };
      await expect(asApp(`UPDATE he_enrolments SET status = 'enrolled' WHERE id = $1`, [gone]), "re-open").rejects.toMatchObject({ code: "23514" });
      await expect(asApp(`UPDATE he_enrolments SET status = 'enrolled', withdrawn_at = NULL, withdrawn_by = NULL WHERE id = $1`, [gone]), "re-open and clear").rejects.toMatchObject({ code: "23514" });
      await expect(asApp(`UPDATE he_enrolments SET withdrawn_by = NULL WHERE id = $1`, [gone]), "rewrite who").rejects.toMatchObject({ code: "23514" });
      await expect(asApp(`UPDATE he_enrolments SET status = 'withdrawn' WHERE id = $1`, [live]), "withdraw without a time").rejects.toMatchObject({ code: "23514" });
      await expect(asApp(`UPDATE he_enrolments SET learner_id = '${id.cy}' WHERE id = $1`, [live]), "move the learner").rejects.toMatchObject({ code: "42501" });
      await expect(asApp(`UPDATE he_enrolments SET section_id = '${id.S2}' WHERE id = $1`, [live]), "move the section").rejects.toMatchObject({ code: "42501" });
      await expect(asApp(`DELETE FROM he_enrolments WHERE id = $1`, [live]), "delete").rejects.toMatchObject({ code: "42501" });
      // the owner (an operator's repair) is not restricted
      await q(`UPDATE he_enrolments SET status = 'enrolled', withdrawn_at = NULL, withdrawn_by = NULL WHERE id = $1`, [gone]);
      expect((await enrolmentRow(gone)).status).toBe("enrolled");
    });
  });
});
