import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * A teacher reads the school's attendance settings (docs/TEACHER-READS.md part 5), through the real figbloom_app login.
 * `GET /attendance-settings` is open to a holder of `resource.attendance.read` (as before) and to a member who holds
 * `resource.teaching.read` AND teaches at least one active class, so a teacher learns whether the school takes an afternoon
 * register. Negative first: a teacher who teaches nothing, an unlinked or archived staff record, an ended assignment, an
 * archived class, a parent (also one wrongly linked to a staff record), a student, a driver, another school's teacher, an
 * archived membership, a suspended school and a disabled account all get nothing; the write stays with the administrator.
 */

type Ctx = Awaited<ReturnType<typeof createTestApp>>;

describe("teacher reads the attendance settings", () => {
  let ctx: Ctx;
  let ids: FixtureIds;
  const tok: Record<string, string> = {};
  const id: Record<string, string> = {};

  const call = (method: "GET" | "PUT", who: string, opts: { tenant?: string; header?: string; payload?: unknown } = {}) => {
    const tenant = opts.tenant ?? ids.tenantA;
    return ctx.app.inject({
      method,
      url: `/v1/tenants/${tenant}/attendance-settings`,
      headers: { authorization: `Bearer ${tok[who]}`, "x-tenant-id": opts.header ?? tenant },
      payload: opts.payload as never,
    });
  };
  const get = (who: string, opts: { tenant?: string; header?: string } = {}) => call("GET", who, opts);
  const q = (sql: string, params: unknown[] = []) => ctx.pool.query(sql, params);
  const one = async (sql: string, params: unknown[]) => (await q(sql, params)).rows[0].id as string;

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
  /** Run `fn` with a row temporarily changed by the owner, then put it back. */
  async function whileChanged(change: string, undo: string, params: unknown[], fn: () => Promise<void>): Promise<void> {
    await q(change, params);
    try {
      await fn();
    } finally {
      await q(undo, params);
    }
  }
  const setSettings = (tenant: string, afternoon: boolean, mode: "session" | "day") =>
    q(
      `INSERT INTO attendance_settings (tenant_id, afternoon_enabled, percentage_mode) VALUES ($1, $2, $3)
       ON CONFLICT (tenant_id) DO UPDATE SET afternoon_enabled = EXCLUDED.afternoon_enabled, percentage_mode = EXCLUDED.percentage_mode`,
      [tenant, afternoon, mode],
    );
  const deniedCount = async (userId: string) =>
    Number(
      (await q(`SELECT count(*)::int AS n FROM security_audit_events WHERE actor_user_id = $1 AND event_type = 'rbac.permission.denied' AND detail->>'permission' = 'resource.attendance.read'`, [userId]))
        .rows[0].n,
    );

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const A = ids.tenantA;
    const B = ids.tenantB;

    id.leader = await member("Class Leader", "teacher", "TC-0002", A); // class teacher only, no assignment
    id.idle = await member("Idle Teacher", "teacher", "TC-0003", A); // linked, teaches nothing
    id.unlinked = await member("Unlinked Teacher", "teacher", "TC-0004", A); // staff record never linked
    id.student = await member("Student One", "student", "ST-0001", A);
    id.driver = await member("Driver One", "driver", "DR-0001", A);
    id.office = await member("Office Staff", "staff", "SF-0001", A);

    const year = await one(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, 'AS 2026', '2026-01-01', '2026-12-31', true) RETURNING id`, [A]);
    id.maths = await one(`INSERT INTO subjects (tenant_id, code, name) VALUES ($1, 'ASM', 'AS Maths') RETURNING id`, [A]);

    id.sA = await staff(A, "Teacher A", ids.teacherA);
    id.sLeader = await staff(A, "Class Leader", id.leader);
    await staff(A, "Idle Teacher", id.idle);
    await staff(A, "Unlinked Teacher record", null);
    await staff(A, "Office Staff", id.office);

    id.X = await klass(A, year, "AS X"); // Teacher A teaches Maths
    id.L = await klass(A, year, "AS L", id.sLeader); // led by Class Leader, who has no assignment
    id.aX = await assign(A, id.sA, id.X, id.maths);

    const yearB = await one(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, 'ASB 2026', '2026-01-01', '2026-12-31', true) RETURNING id`, [B]);
    const sB = await staff(B, "Teacher B", ids.teacherB);
    await klass(B, yearB, "ASB class", sB);

    // School A takes an afternoon register and counts by day; school B keeps the defaults (nothing stored).
    await setSettings(A, true, "day");

    tok.admin = (await ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email: "admin-a@example.com", password: "correct-horse-battery" } })).json().token;
    tok.teacherA = await login(A, "TC-0001");
    tok.leader = await login(A, "TC-0002");
    tok.idle = await login(A, "TC-0003");
    tok.unlinked = await login(A, "TC-0004");
    tok.parent = await login(A, "PT-0001");
    tok.student = await login(A, "ST-0001");
    tok.driver = await login(A, "DR-0001");
    tok.office = await login(A, "SF-0001");
    tok.teacherB = await login(B, "TC-0001");
  }, 240_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("a teacher assigned to a class reads the school's settings; so does a class teacher with no assignment", async () => {
    for (const who of ["teacherA", "leader"]) {
      const res = await get(who);
      expect(res.statusCode, `${who} ${res.body}`).toBe(200);
      expect(res.json().settings).toMatchObject({ tenantId: ids.tenantA, afternoon_enabled: true, percentage_mode: "day" });
    }
  });

  it("the settings follow the school: off and session by default, and a change shows on the next read", async () => {
    await whileChanged(
      `UPDATE attendance_settings SET afternoon_enabled = false, percentage_mode = 'session' WHERE tenant_id = $1`,
      `UPDATE attendance_settings SET afternoon_enabled = true, percentage_mode = 'day' WHERE tenant_id = $1`,
      [ids.tenantA],
      async () => expect((await get("teacherA")).json().settings).toMatchObject({ afternoon_enabled: false, percentage_mode: "session" }),
    );
    expect((await get("teacherA")).json().settings).toMatchObject({ afternoon_enabled: true, percentage_mode: "day" });
  });

  it("a teacher who teaches nothing, and one whose staff record is not linked, get the audited 403", async () => {
    for (const who of ["idle", "unlinked"]) {
      const before = await deniedCount(id[who] ?? ids.teacherA);
      const res = await get(who);
      expect(res.statusCode, who).toBe(403);
      expect(res.body).not.toContain("afternoon_enabled");
      if (id[who]) expect(await deniedCount(id[who]!), `${who} audited`).toBe(before + 1);
    }
  });

  it("an ended assignment, an archived class and an archived staff record stop the read", async () => {
    await whileChanged(
      `UPDATE teaching_assignments SET active = false, archived_at = now() WHERE id = $1`,
      `UPDATE teaching_assignments SET active = true, archived_at = NULL WHERE id = $1`,
      [id.aX],
      async () => expect((await get("teacherA")).statusCode).toBe(403),
    );
    await whileChanged(
      `UPDATE classes SET active = false, archived_at = now() WHERE id = $1`,
      `UPDATE classes SET active = true, archived_at = NULL WHERE id = $1`,
      [id.X],
      async () => expect((await get("teacherA")).statusCode).toBe(403),
    );
    await whileChanged(
      `UPDATE staff_members SET active = false, archived_at = now() WHERE id = $1`,
      `UPDATE staff_members SET active = true, archived_at = NULL WHERE id = $1`,
      [id.sA],
      async () => expect((await get("teacherA")).statusCode).toBe(403),
    );
    expect((await get("teacherA")).statusCode).toBe(200);
  });

  it("a parent, a student, a driver and office staff who teach nothing are refused; so is a parent wrongly linked to a teaching record", async () => {
    for (const who of ["parent", "student", "driver", "office"]) expect((await get(who)).statusCode, who).toBe(403);
    const linked = await staff(ids.tenantA, "Parent as staff", ids.parentA);
    await q(`UPDATE classes SET class_teacher_staff_id = $2 WHERE id = $1`, [id.X, linked]);
    try {
      expect((await get("parent")).statusCode).toBe(403);
    } finally {
      await q(`UPDATE classes SET class_teacher_staff_id = NULL WHERE id = $1`, [id.X]);
      await q(`UPDATE staff_members SET user_id = NULL, active = false, archived_at = now() WHERE id = $1`, [linked]);
    }
    expect((await ctx.app.inject({ method: "GET", url: `/v1/tenants/${ids.tenantA}/attendance-settings` })).statusCode).toBe(401);
  });

  it("another school's teacher never reads this school's settings, by path or by header; each school reads its own", async () => {
    expect((await get("teacherB", { tenant: ids.tenantA })).statusCode).toBe(403);
    expect((await get("teacherA", { tenant: ids.tenantB })).statusCode).toBe(403);
    expect((await get("teacherA", { header: ids.tenantB })).statusCode).toBe(403);
    const own = await get("teacherB", { tenant: ids.tenantB });
    expect(own.statusCode).toBe(200);
    expect(own.json().settings).toMatchObject({ tenantId: ids.tenantB, afternoon_enabled: false, percentage_mode: "session", updated_at: null });
  });

  it("an archived membership and a suspended school get 403; a disabled account gets 401", async () => {
    await whileChanged(
      `UPDATE school_memberships SET archived_at = now() WHERE user_id = $1 AND tenant_id = $2`,
      `UPDATE school_memberships SET archived_at = NULL WHERE user_id = $1 AND tenant_id = $2`,
      [ids.teacherA, ids.tenantA],
      async () => expect((await get("teacherA")).statusCode).toBe(403),
    );
    await whileChanged(
      `UPDATE tenants SET status = 'suspended' WHERE id = $1`,
      `UPDATE tenants SET status = 'active' WHERE id = $1`,
      [ids.tenantA],
      async () => expect((await get("teacherA")).statusCode).toBe(403),
    );
    await whileChanged(
      `UPDATE users SET status = 'disabled' WHERE id = $1`,
      `UPDATE users SET status = 'active' WHERE id = $1`,
      [ids.teacherA],
      async () => expect((await get("teacherA")).statusCode).toBe(401),
    );
  });

  it("the write stays with the administrator: a teacher cannot change the settings, however many classes they teach", async () => {
    const body = { afternoon_enabled: false, percentage_mode: "session" };
    for (const who of ["teacherA", "leader", "idle", "parent"]) {
      expect((await call("PUT", who, { payload: body })).statusCode, who).toBe(403);
    }
    expect((await get("teacherA")).json().settings).toMatchObject({ afternoon_enabled: true, percentage_mode: "day" });
    const put = await call("PUT", "admin", { payload: body });
    expect(put.statusCode, put.body).toBe(200);
    expect((await get("teacherA")).json().settings).toMatchObject({ afternoon_enabled: false, percentage_mode: "session" });
    await call("PUT", "admin", { payload: { afternoon_enabled: true, percentage_mode: "day" } });
  });

  it("the administrator reads as before, and the teacher's wider reads are still closed", async () => {
    const res = await get("admin");
    expect(res.statusCode).toBe(200);
    expect(res.json().settings).toMatchObject({ afternoon_enabled: true, percentage_mode: "day" });
    // Settings are the only attendance read opened by this change: the counted figures and the coverage list stay with the area.
    for (const path of [`/attendance-counted?termId=${randomUUID()}`, "/attendance-coverage"]) {
      const r = await ctx.app.inject({ method: "GET", url: `/v1/tenants/${ids.tenantA}${path}`, headers: { authorization: `Bearer ${tok.teacherA}`, "x-tenant-id": ids.tenantA } });
      expect(r.statusCode, path).toBe(403);
    }
  });
});
