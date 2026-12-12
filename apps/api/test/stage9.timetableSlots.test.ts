import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp } from "./support.js";

describe("timetable slot edit and archive (W1.9)", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let adminAToken: string;
  let teacherAToken: string;
  let adminBToken: string;

  async function loginEmail(email: string): Promise<string> {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/login/email",
      payload: { email, password: "correct-horse-battery" },
    });
    expect(res.statusCode).toBe(200);
    return res.json().token as string;
  }

  async function loginId(tenantId: string, loginIdValue: string): Promise<string> {
    const res = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/login/login-id",
      payload: { tenantId, loginId: loginIdValue, password: "correct-horse-battery" },
    });
    expect(res.statusCode).toBe(200);
    return res.json().token as string;
  }

  beforeAll(async () => {
    ctx = await createTestApp();
    await ctx.pool.query(
      `UPDATE school_memberships SET role = 'school_admin' WHERE user_id = $1 AND tenant_id = $2`,
      [ctx.ids.teacherB, ctx.ids.tenantB],
    );
    adminAToken = await loginEmail("admin-a@example.com");
    teacherAToken = await loginId(ctx.ids.tenantA, "TC-0001");
    adminBToken = await loginId(ctx.ids.tenantB, "TC-0001");
  }, 120_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("enforces authz and tenant isolation before allowing edits or archiving, and checks overlaps", async () => {
    const tenantA = ctx.ids.tenantA;
    const tenantB = ctx.ids.tenantB;
    const call = (
      token: string | null,
      tenantId: string,
      method: "GET" | "POST" | "PATCH",
      path: string,
      payload?: object,
      key?: string,
    ) =>
      ctx.app.inject({
        method,
        url: `/v1/tenants/${tenantId}${path}`,
        headers: {
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          "x-tenant-id": tenantId,
          ...(key ? { "idempotency-key": key } : {}),
        },
        ...(payload !== undefined ? { payload } : {}),
      });

    // Seed academic year, class, two subjects, teacher and two assignments in tenant A.
    const year = await call(adminAToken, tenantA, "POST", "/academic-years", {
      label: "TT Year",
      starts_on: "2020-01-01",
      ends_on: "2035-12-31",
    });
    expect(year.statusCode).toBe(201);
    const schoolClass = await call(adminAToken, tenantA, "POST", "/classes", {
      academic_year_id: year.json().academic_year.id,
      name: "Grade 6A",
      form_level: 6,
    });
    expect(schoolClass.statusCode).toBe(201);
    const classId = schoolClass.json().school_class.id as string;

    const math = await call(adminAToken, tenantA, "POST", "/subjects", { code: "TT-MATH", name: "Mathematics" });
    expect(math.statusCode).toBe(201);
    const mathId = math.json().subject.id as string;

    const eng = await call(adminAToken, tenantA, "POST", "/subjects", { code: "TT-ENG", name: "English" });
    expect(eng.statusCode).toBe(201);
    const engId = eng.json().subject.id as string;

    const staff = await call(adminAToken, tenantA, "POST", "/staff", {
      full_name: "Timetable Teacher",
      classification: "teacher",
    });
    expect(staff.statusCode).toBe(201);
    const staffId = staff.json().staff.id as string;

    const mathTa = await call(adminAToken, tenantA, "POST", "/teaching-assignments", {
      staff_member_id: staffId,
      class_id: classId,
      subject_id: mathId,
    });
    expect(mathTa.statusCode).toBe(201);
    const mathTaId = mathTa.json().assignment.id as string;

    const engTa = await call(adminAToken, tenantA, "POST", "/teaching-assignments", {
      staff_member_id: staffId,
      class_id: classId,
      subject_id: engId,
    });
    expect(engTa.statusCode).toBe(201);
    const engTaId = engTa.json().assignment.id as string;

    const slot1Res = await call(adminAToken, tenantA, "POST", "/timetable-slots", {
      class_id: classId,
      subject_id: mathId,
      teaching_assignment_id: mathTaId,
      day_of_week: 1,
      starts_at: "08:00",
      ends_at: "08:40",
      room: "Room 1",
    });
    expect(slot1Res.statusCode).toBe(201);
    const slot1Id = slot1Res.json().slot.id as string;

    const slot2Res = await call(adminAToken, tenantA, "POST", "/timetable-slots", {
      class_id: classId,
      subject_id: engId,
      teaching_assignment_id: engTaId,
      day_of_week: 1,
      starts_at: "08:40",
      ends_at: "09:20",
      room: "Room 2",
    });
    expect(slot2Res.statusCode).toBe(201);

    // 1. Negative authz & tenant isolation checks first.
    expect((await call(null, tenantA, "PATCH", `/timetable-slots/${slot1Id}`, { room: "X" })).statusCode).toBe(401);
    expect((await call(null, tenantA, "POST", `/timetable-slots/${slot1Id}/archive`)).statusCode).toBe(401);

    expect((await call(teacherAToken, tenantA, "PATCH", `/timetable-slots/${slot1Id}`, { room: "X" })).statusCode).toBe(403);
    expect((await call(teacherAToken, tenantA, "POST", `/timetable-slots/${slot1Id}/archive`)).statusCode).toBe(403);

    expect((await call(adminBToken, tenantA, "PATCH", `/timetable-slots/${slot1Id}`, { room: "X" })).statusCode).toBe(403);
    expect((await call(adminBToken, tenantB, "PATCH", `/timetable-slots/${slot1Id}`, { room: "X" })).statusCode).toBe(404);
    expect((await call(adminBToken, tenantB, "POST", `/timetable-slots/${slot1Id}/archive`)).statusCode).toBe(404);

    // 2. Validation and overlap checks.
    expect((await call(adminAToken, tenantA, "PATCH", `/timetable-slots/${slot1Id}`, {})).statusCode).toBe(400);
    // Mixed HH:MM vs HH:MM:SS comparison: starts_at is 08:00:00, ends_at 08:00 must be rejected.
    expect((await call(adminAToken, tenantA, "PATCH", `/timetable-slots/${slot1Id}`, { ends_at: "08:00" })).statusCode).toBe(400);
    // Mismatched assignment for current subject (mathId vs engTaId).
    expect(
      (await call(adminAToken, tenantA, "PATCH", `/timetable-slots/${slot1Id}`, { teaching_assignment_id: engTaId })).statusCode,
    ).toBe(400);
    // Overlap with slot2 (08:40-09:20) on day 1 -> 409 conflict.
    expect(
      (await call(adminAToken, tenantA, "PATCH", `/timetable-slots/${slot1Id}`, { starts_at: "08:30", ends_at: "09:00" })).statusCode,
    ).toBe(409);

    // 3. Positive edits: room, adjacent time, subject change (auto-clears stale assignment), and explicit new assignment.
    const editedTime = await call(adminAToken, tenantA, "PATCH", `/timetable-slots/${slot1Id}`, {
      starts_at: "08:00",
      ends_at: "08:40",
      room: "Lab 4",
    });
    expect(editedTime.statusCode).toBe(200);
    expect(editedTime.json().slot).toMatchObject({
      id: slot1Id,
      room: "Lab 4",
      teaching_assignment_id: mathTaId,
      starts_at: "08:00:00",
      ends_at: "08:40:00",
    });

    const changedSubject = await call(adminAToken, tenantA, "PATCH", `/timetable-slots/${slot1Id}`, {
      subject_id: engId,
      room: null,
    });
    expect(changedSubject.statusCode).toBe(200);
    expect(changedSubject.json().slot).toMatchObject({
      subject_id: engId,
      teaching_assignment_id: null,
      room: null,
    });

    const movedDayAndTa = await call(adminAToken, tenantA, "PATCH", `/timetable-slots/${slot1Id}`, {
      day_of_week: 2,
      teaching_assignment_id: engTaId,
    });
    expect(movedDayAndTa.statusCode).toBe(200);
    expect(movedDayAndTa.json().slot).toMatchObject({
      day_of_week: 2,
      subject_id: engId,
      teaching_assignment_id: engTaId,
    });

    // 4. Archive with idempotency, then verify already-archived errors and freed time window.
    const archived = await call(
      adminAToken,
      tenantA,
      "POST",
      `/timetable-slots/${slot1Id}/archive`,
      undefined,
      "tt-archive-001",
    );
    expect(archived.statusCode).toBe(200);
    expect(archived.json().slot.active).toBe(false);
    expect(archived.json().slot.archived_at).toEqual(expect.any(String));

    const replayed = await call(
      adminAToken,
      tenantA,
      "POST",
      `/timetable-slots/${slot1Id}/archive`,
      undefined,
      "tt-archive-001",
    );
    expect(replayed.statusCode).toBe(200);
    expect(replayed.headers["idempotent-replayed"]).toBe("true");
    expect(replayed.json().slot.archived_at).toBe(archived.json().slot.archived_at);

    expect((await call(adminAToken, tenantA, "POST", `/timetable-slots/${slot1Id}/archive`)).statusCode).toBe(400);
    expect((await call(adminAToken, tenantA, "PATCH", `/timetable-slots/${slot1Id}`, { room: "Again" })).statusCode).toBe(400);

    // Excluded from active list.
    const activeList = await call(adminAToken, tenantA, "GET", `/timetable-slots?classId=${classId}&active=true`);
    expect(activeList.statusCode).toBe(200);
    expect(activeList.json().slots.some((s: { id: string }) => s.id === slot1Id)).toBe(false);

    // Same day/time as archived slot1 is now free for a new slot.
    const replacement = await call(adminAToken, tenantA, "POST", "/timetable-slots", {
      class_id: classId,
      subject_id: mathId,
      teaching_assignment_id: mathTaId,
      day_of_week: 2,
      starts_at: "08:00",
      ends_at: "08:40",
    });
    expect(replacement.statusCode).toBe(201);

    // Audit events recorded.
    const audit = await ctx.pool.query<{ event_type: string }>(
      `SELECT event_type FROM security_audit_events
        WHERE tenant_id = $1 AND event_type IN ('academics.timetable.slot_updated', 'academics.timetable.slot_archived')`,
      [tenantA],
    );
    const kinds = new Set(audit.rows.map((r) => r.event_type));
    expect(kinds.has("academics.timetable.slot_updated")).toBe(true);
    expect(kinds.has("academics.timetable.slot_archived")).toBe(true);
  });
});
