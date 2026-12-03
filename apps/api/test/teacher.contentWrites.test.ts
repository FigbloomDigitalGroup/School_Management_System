import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * Teacher writes to the content of the classes they teach (docs/TEACHER-READS.md part 4, owner decision of 3 Dec 2026): homework,
 * learning materials and online exam papers. Through the real figbloom_app login. Negative first: a teacher writes only for a class
 * AND subject they hold an ACTIVE teaching assignment for (create, edit, publish, archive); another subject, a class they only lead, another
 * teacher's class, a shared material, a missing id, an ended assignment, an archived class or staff record, a parent wrongly linked to a
 * staff record, a student, a driver and another school's teacher all get the same 403 as before. Holders of `resource.academics.write` are
 * unchanged, and publishing marks still needs it.
 */

type Ctx = Awaited<ReturnType<typeof createTestApp>>;
type Json = Record<string, any>;

const isoDay = (offsetDays: number): string => {
  const d = new Date();
  d.setUTCDate(d.getUTCDate() + offsetDays);
  return d.toISOString().slice(0, 10);
};

describe("teacher writes: homework, learning materials and online exam papers", () => {
  let ctx: Ctx;
  let ids: FixtureIds;
  const tok: Record<string, string> = {};
  // The fixture ids by name (a typed record, so reading one gives a string under noUncheckedIndexedAccess).
  const id = {} as Record<
    | "teacher2" | "teacher3" | "student" | "driver" | "y26" | "t26" | "maths" | "english" | "sA" | "s2" | "sC"
    | "X" | "Z" | "Y" | "aX" | "mathsB" | "CB" | "hwY" | "hwXEnglish" | "matY" | "matAll" | "paperY",
    string
  >;
  const q = (sql: string, params: unknown[] = []) => ctx.pool.query(sql, params);
  const one = async (sql: string, params: unknown[]) => (await q(sql, params)).rows[0].id as string;

  const call = async (who: string, method: "POST" | "PATCH", path: string, payload?: unknown, tenant = ids.tenantA) => {
    const res = await ctx.app.inject({
      method,
      url: `/v1/tenants/${tenant}${path}`,
      headers: { authorization: `Bearer ${tok[who]}`, "x-tenant-id": tenant },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
    let body: Json = {};
    try {
      body = res.json();
    } catch {
      body = {};
    }
    return { status: res.statusCode, body };
  };
  const ok = async (who: string, method: "POST" | "PATCH", path: string, payload?: unknown): Promise<Json> => {
    const r = await call(who, method, path, payload);
    expect([200, 201], `${who} ${method} ${path} ${JSON.stringify(r.body)}`).toContain(r.status);
    return r.body;
  };
  const refused = async (who: string, method: "POST" | "PATCH", path: string, payload?: unknown, tenant = ids.tenantA) => {
    const r = await call(who, method, path, payload, tenant);
    expect(r.status, `${who} ${method} ${path} ${JSON.stringify(r.body)}`).toBe(403);
    return r;
  };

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
  const staff = (tenant: string, name: string, userId: string | null) =>
    one(`INSERT INTO staff_members (tenant_id, full_name, classification, user_id) VALUES ($1, $2, 'teacher', $3) RETURNING id`, [tenant, name, userId]);
  const klass = (tenant: string, year: string, name: string, classTeacher: string | null = null) =>
    one(`INSERT INTO classes (tenant_id, academic_year_id, name, class_teacher_staff_id) VALUES ($1, $2, $3, $4) RETURNING id`, [tenant, year, name, classTeacher]);
  const assign = (tenant: string, staffId: string, classId: string, subjectId: string) =>
    one(`INSERT INTO teaching_assignments (tenant_id, staff_member_id, class_id, subject_id) VALUES ($1, $2, $3, $4) RETURNING id`, [tenant, staffId, classId, subjectId]);
  async function whileChanged(change: string, undo: string, params: unknown[], fn: () => Promise<void>): Promise<void> {
    await q(change, params);
    try {
      await fn();
    } finally {
      await q(undo, params);
    }
  }

  const hwBody = (classId: string, subjectId: string, title: string) => ({
    class_id: classId, subject_id: subjectId, term_id: id.t26, title, due_on: isoDay(5), body: `${title} instructions`,
  });
  const newHomework = async (who: string, classId: string, subjectId: string, title: string): Promise<string> =>
    (await ok(who, "POST", "/homework-items", hwBody(classId, subjectId, title))).homework.id as string;
  const newMaterial = async (who: string, title: string, classId?: string, subjectId?: string): Promise<string> =>
    (await ok(who, "POST", "/learning-materials", { title, ...(classId ? { class_id: classId } : {}), ...(subjectId ? { subject_id: subjectId } : {}) })).material.id as string;
  const newPaper = async (who: string, classId: string, subjectId: string, title: string): Promise<string> =>
    (await ok(who, "POST", "/online-exam-papers", { class_id: classId, subject_id: subjectId, title, max_score: 10 })).paper.id as string;

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const A = ids.tenantA;
    const B = ids.tenantB;

    id.teacher2 = await member("Teacher Two", "teacher", "TC-0002", A);
    id.teacher3 = await member("Teacher Three", "teacher", "TC-0003", A);
    id.student = await member("Student One", "student", "ST-0001", A);
    id.driver = await member("Driver One", "driver", "DR-0001", A);

    id.y26 = await one(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, 'CW 2026', '2026-01-01', '2026-12-31', true) RETURNING id`, [A]);
    id.t26 = await one(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on, is_current) VALUES ($1, $2, 1, 'CW 2026 T1', '2026-01-05', '2026-12-18', true) RETURNING id`, [A, id.y26]);
    id.maths = await one(`INSERT INTO subjects (tenant_id, code, name) VALUES ($1, 'CWM', 'CW Maths') RETURNING id`, [A]);
    id.english = await one(`INSERT INTO subjects (tenant_id, code, name) VALUES ($1, 'CWE', 'CW English') RETURNING id`, [A]);

    id.sA = await staff(A, "Teacher A", ids.teacherA);
    id.s2 = await staff(A, "Teacher Two", id.teacher2);
    await staff(A, "Teacher Three", id.teacher3); // linked, teaches nothing
    id.sC = await staff(A, "Colleague C", null); // no account, teaches English in X

    id.X = await klass(A, id.y26, "CW X"); // Teacher A teaches Maths, Colleague C English
    id.Z = await klass(A, id.y26, "CW Z", id.sA); // Teacher A is class teacher only: no subject assignment
    id.Y = await klass(A, id.y26, "CW Y", id.s2); // Teacher Two's
    id.aX = await assign(A, id.sA, id.X, id.maths);
    await assign(A, id.sC, id.X, id.english);
    await assign(A, id.s2, id.Y, id.maths);

    const yB = await one(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, 'CWB 2026', '2026-01-01', '2026-12-31', true) RETURNING id`, [B]);
    id.mathsB = await one(`INSERT INTO subjects (tenant_id, code, name) VALUES ($1, 'CWB', 'CWB Maths') RETURNING id`, [B]);
    const sB = await staff(B, "Teacher B", ids.teacherB);
    id.CB = await klass(B, yB, "CWB class", sB);
    await assign(B, sB, id.CB, id.mathsB);

    tok.admin = (await ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email: "admin-a@example.com", password: "correct-horse-battery" } })).json().token;
    tok.teacherA = await login(A, "TC-0001");
    tok.teacher2 = await login(A, "TC-0002");
    tok.teacher3 = await login(A, "TC-0003");
    tok.parent = await login(A, "PT-0001");
    tok.student = await login(A, "ST-0001");
    tok.driver = await login(A, "DR-0001");
    tok.teacherB = await login(B, "TC-0001");

    // Another teacher's content, made by the administrator.
    id.hwY = await newHomework("admin", id.Y, id.maths, "HW Y");
    id.hwXEnglish = await newHomework("admin", id.X, id.english, "HW X english");
    id.matY = await newMaterial("admin", "Mat Y", id.Y, id.maths);
    id.matAll = await newMaterial("admin", "Mat all");
    id.paperY = await newPaper("admin", id.Y, id.maths, "Paper Y");
  }, 240_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  describe("homework", () => {
    it("a teacher sets, edits and archives homework for their own class and subject", async () => {
      const made = await ok("teacherA", "POST", "/homework-items", hwBody(id.X, id.maths, "HW own"));
      expect(made.homework.class_id).toBe(id.X);
      const hw = made.homework.id as string;
      const edited = await ok("teacherA", "PATCH", `/homework-items/${hw}`, { title: "HW own v2", due_on: isoDay(9) });
      expect(edited.homework.title).toBe("HW own v2");
      const archived = await ok("teacherA", "POST", `/homework-items/${hw}/archive`);
      expect(archived.homework.archived_at).not.toBeNull();
    });

    it("refuses another subject, a class they only lead, another teacher's class and another school's class", async () => {
      await refused("teacherA", "POST", "/homework-items", hwBody(id.X, id.english, "HW no english"));
      await refused("teacherA", "POST", "/homework-items", hwBody(id.Z, id.maths, "HW no Z"));
      await refused("teacherA", "POST", "/homework-items", hwBody(id.Y, id.maths, "HW no Y"));
      await refused("teacherA", "POST", "/homework-items", hwBody(id.CB, id.mathsB, "HW no B"));
    });

    it("refuses to change or archive another teacher's homework, or to move one's own to a subject or class they do not teach, and a missing id looks the same", async () => {
      await refused("teacherA", "PATCH", `/homework-items/${id.hwY}`, { title: "taken over" });
      await refused("teacherA", "PATCH", `/homework-items/${id.hwXEnglish}`, { title: "colleague's subject" });
      await refused("teacherA", "POST", `/homework-items/${id.hwY}/archive`);
      const own = await newHomework("teacherA", id.X, id.maths, "HW stays");
      await refused("teacherA", "PATCH", `/homework-items/${own}`, { subject_id: id.english });
      await refused("teacherA", "PATCH", `/homework-items/${own}`, { class_id: id.Y });
      const missing = await refused("teacherA", "PATCH", `/homework-items/${randomUUID()}`, { title: "nobody" });
      const other = await refused("teacherA", "PATCH", `/homework-items/${id.hwY}`, { title: "taken over" });
      expect({ code: missing.body.error?.code, message: missing.body.error?.message }).toEqual({ code: other.body.error?.code, message: other.body.error?.message });
    });
  });

  describe("learning materials", () => {
    it("a teacher posts, edits, publishes, takes back and archives a material for their own class and subject", async () => {
      const mat = await newMaterial("teacherA", "Mat own", id.X, id.maths);
      const edited = await ok("teacherA", "PATCH", `/learning-materials/${mat}`, { title: "Mat own v2", description: "notes" });
      expect(edited.material.title).toBe("Mat own v2");
      expect((await ok("teacherA", "POST", `/learning-materials/${mat}/publish`)).material.published_at).not.toBeNull();
      expect((await ok("teacherA", "POST", `/learning-materials/${mat}/unpublish`)).material.published_at).toBeNull();
      expect((await ok("teacherA", "POST", `/learning-materials/${mat}/archive`)).material.archived_at).not.toBeNull();
    });

    it("refuses a material shared with every class, another subject or class, and another teacher's material", async () => {
      await refused("teacherA", "POST", "/learning-materials", { title: "for everyone" });
      await refused("teacherA", "POST", "/learning-materials", { title: "class only", class_id: id.X });
      await refused("teacherA", "POST", "/learning-materials", { title: "english", class_id: id.X, subject_id: id.english });
      await refused("teacherA", "POST", "/learning-materials", { title: "Z", class_id: id.Z, subject_id: id.maths });
      await refused("teacherA", "PATCH", `/learning-materials/${id.matY}`, { title: "taken over" });
      await refused("teacherA", "PATCH", `/learning-materials/${id.matAll}`, { title: "the school's" });
      await refused("teacherA", "POST", `/learning-materials/${id.matY}/publish`);
      await refused("teacherA", "POST", `/learning-materials/${id.matY}/unpublish`);
      await refused("teacherA", "POST", `/learning-materials/${id.matY}/archive`);
      await refused("teacherA", "POST", `/learning-materials/${id.matAll}/archive`);
    });

    it("a teacher cannot move their own material to every class (a null class or subject) or to a subject they do not teach", async () => {
      const mat = await newMaterial("teacherA", "Mat stays", id.X, id.maths);
      await refused("teacherA", "PATCH", `/learning-materials/${mat}`, { class_id: null });
      await refused("teacherA", "PATCH", `/learning-materials/${mat}`, { subject_id: null });
      await refused("teacherA", "PATCH", `/learning-materials/${mat}`, { subject_id: id.english });
    });
  });

  describe("online exam papers", () => {
    it("a teacher creates, edits, publishes and archives a paper for their own class and subject", async () => {
      const paper = await newPaper("teacherA", id.X, id.maths, "Paper own");
      expect((await ok("teacherA", "PATCH", `/online-exam-papers/${paper}`, { title: "Paper own v2" })).paper.title).toBe("Paper own v2");
      expect((await ok("teacherA", "POST", `/online-exam-papers/${paper}/publish`)).paper.published_at).not.toBeNull();
      expect((await ok("teacherA", "POST", `/online-exam-papers/${paper}/archive`)).paper.archived_at).not.toBeNull();
    });

    it("refuses another subject, a class they only lead, another teacher's class and another teacher's paper", async () => {
      await refused("teacherA", "POST", "/online-exam-papers", { class_id: id.X, subject_id: id.english, title: "english", max_score: 10 });
      await refused("teacherA", "POST", "/online-exam-papers", { class_id: id.Z, subject_id: id.maths, title: "Z", max_score: 10 });
      await refused("teacherA", "POST", "/online-exam-papers", { class_id: id.Y, subject_id: id.maths, title: "Y", max_score: 10 });
      await refused("teacherA", "PATCH", `/online-exam-papers/${id.paperY}`, { title: "taken over" });
      await refused("teacherA", "POST", `/online-exam-papers/${id.paperY}/publish`);
      await refused("teacherA", "POST", `/online-exam-papers/${id.paperY}/archive`);
    });
  });

  describe("who and when", () => {
    it("a teacher with no assignment, a student, a driver, a parent and another school's teacher are refused everywhere", async () => {
      for (const who of ["teacher3", "student", "driver", "parent"]) {
        await refused(who, "POST", "/homework-items", hwBody(id.X, id.maths, `HW ${who}`));
        await refused(who, "POST", "/learning-materials", { title: `Mat ${who}`, class_id: id.X, subject_id: id.maths });
        await refused(who, "POST", "/online-exam-papers", { class_id: id.X, subject_id: id.maths, title: `Paper ${who}`, max_score: 10 });
      }
      for (const [path, payload] of [
        ["/homework-items", hwBody(id.X, id.maths, "HW B")],
        ["/learning-materials", { title: "Mat B", class_id: id.X, subject_id: id.maths }],
        ["/online-exam-papers", { class_id: id.X, subject_id: id.maths, title: "Paper B", max_score: 10 }],
      ] as const) {
        const r = await call("teacherB", "POST", path, payload);
        expect(r.status, `${path} ${JSON.stringify(r.body)}`).toBeGreaterThanOrEqual(400);
      }
    });

    it("a parent wrongly linked to a staff record with an assignment is still refused (no teaching permission)", async () => {
      const parentUser = (await q(`SELECT user_id FROM school_memberships WHERE tenant_id = $1 AND login_id = 'PT-0001'`, [ids.tenantA])).rows[0].user_id as string;
      const wrong = await staff(ids.tenantA, "Linked parent", parentUser);
      const wrongAssign = await assign(ids.tenantA, wrong, id.Y, id.english);
      try {
        await refused("parent", "POST", "/homework-items", hwBody(id.Y, id.english, "HW parent"));
        await refused("parent", "POST", "/learning-materials", { title: "Mat parent", class_id: id.Y, subject_id: id.english });
      } finally {
        await q(`DELETE FROM teaching_assignments WHERE id = $1`, [wrongAssign]);
        await q(`DELETE FROM staff_members WHERE id = $1`, [wrong]);
      }
    });

    it("an ended assignment, an archived class or an archived staff record stops the writes at once", async () => {
      const own = await newHomework("teacherA", id.X, id.maths, "HW stops");
      await whileChanged(
        `UPDATE teaching_assignments SET active = false, archived_at = now() WHERE id = $1`,
        `UPDATE teaching_assignments SET active = true, archived_at = NULL WHERE id = $1`,
        [id.aX],
        async () => {
          await refused("teacherA", "POST", "/homework-items", hwBody(id.X, id.maths, "HW ended"));
          await refused("teacherA", "PATCH", `/homework-items/${own}`, { title: "ended" });
        },
      );
      await whileChanged(
        `UPDATE classes SET active = false, archived_at = now() WHERE id = $1`,
        `UPDATE classes SET active = true, archived_at = NULL WHERE id = $1`,
        [id.X],
        async () => {
          await refused("teacherA", "POST", "/online-exam-papers", { class_id: id.X, subject_id: id.maths, title: "archived class", max_score: 10 });
        },
      );
      await whileChanged(
        `UPDATE staff_members SET active = false, archived_at = now() WHERE id = $1`,
        `UPDATE staff_members SET active = true, archived_at = NULL WHERE id = $1`,
        [id.sA],
        async () => {
          await refused("teacherA", "POST", "/learning-materials", { title: "archived staff", class_id: id.X, subject_id: id.maths });
        },
      );
      await ok("teacherA", "PATCH", `/homework-items/${own}`, { title: "back again" });
    });

    it("a school administrator still writes for any class and subject, and a teacher still cannot publish marks", async () => {
      await newHomework("admin", id.Y, id.maths, "HW admin Y");
      await newMaterial("admin", "Mat admin all");
      await newPaper("admin", id.Z, id.english, "Paper admin Z");
      const exam = await ok("admin", "POST", "/assessments", { class_id: id.X, subject_id: id.maths, term_id: id.t26, title: "CW exam", kind: "exam", max_score: 50 });
      await refused("teacherA", "POST", `/assessments/${exam.assessment.id}/publish`);
    });
  });
});
