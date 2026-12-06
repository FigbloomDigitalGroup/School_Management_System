import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * W2.9: report card options and per-learner comments (migration 153, apps/api/docs/REPORT-CARDS-OPTIONS.md).
 * Authorisation (negative) tests come first, then validation, then the positive behaviour.
 */
type Json = any;

describe("Report card options and comments (W2.9)", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  const tok: Record<string, string> = {};
  const id: Record<string, string> = {};
  let n = 0;

  const q = (sql: string, params: unknown[] = []) => ctx.pool.query(sql, params);
  const one = async (sql: string, params: unknown[] = []) => (await q(sql, params)).rows[0]!.id as string;
  const T = () => `/v1/tenants/${ids.tenantA}`;

  async function call(who: string, method: "GET" | "POST" | "PUT" | "DELETE", url: string, payload?: unknown, tenant?: string) {
    return ctx.app.inject({
      method,
      url,
      headers: {
        authorization: `Bearer ${tok[who]}`,
        "x-tenant-id": tenant ?? ids.tenantA,
        ...(method === "POST" ? { "idempotency-key": randomUUID() } : {}),
      },
      ...(payload === undefined ? {} : { payload: payload as Json }),
    });
  }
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
  const learner = (tenant: string) => {
    n += 1;
    return one(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [tenant, `RC-${n}`, `Pupil ${n}`]);
  };
  const place = (tenant: string, learnerId: string, classId: string | undefined, yearId: string | undefined) =>
    one(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4) RETURNING id`, [tenant, learnerId, classId, yearId]);
  const klass = (tenant: string, yearId: string | undefined, name: string, staffId: string | null = null) =>
    one(`INSERT INTO classes (tenant_id, academic_year_id, name, class_teacher_staff_id) VALUES ($1, $2, $3, $4) RETURNING id`, [tenant, yearId, name, staffId]);
  const publications = async (classId: string | undefined) => (await q(`SELECT id, figures FROM report_card_publications WHERE class_id = $1 ORDER BY published_at, id`, [classId])).rows as Json[];
  const events = async (type: string, classId: string | undefined) =>
    (await q(`SELECT detail, actor_user_id FROM security_audit_events WHERE event_type = $1 AND detail->>'classId' = $2 ORDER BY occurred_at, id`, [type, classId])).rows as Json[];
  const publishedEvent = async (reportCardId: string) =>
    (await q(`SELECT detail FROM security_audit_events WHERE event_type = 'academics.report_card.published' AND detail->>'reportCardId' = $1`, [reportCardId])).rows[0] as Json;
  const commentRows = async (classId: string | undefined) => (await q(`SELECT learner_id, teacher_comment, principal_comment, updated_at FROM report_card_comments WHERE class_id = $1 ORDER BY learner_id`, [classId])).rows as Json[];

  /** An exam in a class, with marks, published. */
  async function exam(classId: string, subjectId: string, title: string, max: number, marks: Array<[string, number]>) {
    const created = await call("admin", "POST", `${T()}/assessments`, { class_id: classId, subject_id: subjectId, term_id: id.term, title, kind: "exam", max_score: max });
    expect(created.statusCode, created.body).toBe(201);
    const aid = created.json().assessment.id as string;
    for (const [l, score] of marks) {
      const m = await call("admin", "POST", `${T()}/assessments/${aid}/marks`, { learner_id: l, score });
      expect(m.statusCode, m.body).toBe(201);
    }
    const p = await call("admin", "POST", `${T()}/assessments/${aid}/publish`);
    expect(p.statusCode, p.body).toBe(200);
    return aid;
  }

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const A = ids.tenantA;
    const B = ids.tenantB;
    tok.admin = (await ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email: "admin-a@example.com", password: "correct-horse-battery" } })).json().token;
    tok.teacher = await login(A, "TC-0001");
    tok.parent = await login(A, "PT-0001");

    id.adminB = await member("Admin B", "school_admin", "AD-0002", B);
    tok.adminB = await login(B, "AD-0002");
    // Academics area only: may publish, holds neither the Attendance nor the Fees right.
    id.clerk = await member("Academics Clerk", "staff", "SF-0010", A);
    await q(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, 'academics')`, [A, id.clerk]);
    tok.clerk = await login(A, "SF-0010");
    // Class teachers: a teacher whose account is linked to a staff record that leads a class.
    id.ctUser = await member("Class Teacher", "teacher", "TC-0301", A);
    id.ctStaff = await one(`INSERT INTO staff_members (tenant_id, full_name, classification, user_id) VALUES ($1, 'Class Teacher', 'teacher', $2) RETURNING id`, [A, id.ctUser]);
    tok.ct = await login(A, "TC-0301");
    id.ct2User = await member("Class Teacher Two", "teacher", "TC-0302", A);
    id.ct2Staff = await one(`INSERT INTO staff_members (tenant_id, full_name, classification, user_id) VALUES ($1, 'Class Teacher Two', 'teacher', $2) RETURNING id`, [A, id.ct2User]);
    tok.ct2 = await login(A, "TC-0302");

    id.year = await one(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, 'RC 2026', '2026-01-01', '2026-12-31', true) RETURNING id`, [A]);
    id.term = await one(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, 1, 'RC T1', '2026-01-05', '2026-04-10') RETURNING id`, [A, id.year]);
    id.yearB = await one(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, 'RC B 2026', '2026-01-01', '2026-12-31', true) RETURNING id`, [B]);
    id.termB = await one(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, 1, 'RC B T1', '2026-01-05', '2026-04-10') RETURNING id`, [B, id.yearB]);
    id.classB = await klass(B, id.yearB, "B class");
    id.learnerB = await learner(B);
    await place(B, id.learnerB, id.classB, id.yearB);

    // Class 1: the office's class (marks, options). Learners a, b, c in it; d is not.
    id.c1 = await klass(A, id.year, "RC Class 1");
    for (const k of ["a", "b", "c"]) {
      id[k] = await learner(A);
      await place(A, id[k]!, id.c1, id.year);
    }
    id.d = await learner(A);
    id.c2 = await klass(A, id.year, "RC Class 2", id.ctStaff); // led by ct, comments before any publication
    id.e = await learner(A);
    await place(A, id.e, id.c2, id.year);
    id.c3 = await klass(A, id.year, "RC Class 3", id.ct2Staff); // led by ct2: another class teacher's class
    id.f = await learner(A);
    await place(A, id.f, id.c3, id.year);
    id.c4 = await klass(A, id.year, "RC Class 4", id.ctStaff); // led by ct, published before the teacher writes
    id.g = await learner(A);
    await place(A, id.g, id.c4, id.year);

    const math = await call("admin", "POST", `${T()}/subjects`, { code: "RC-MATH", name: "RC Maths" });
    const eng = await call("admin", "POST", `${T()}/subjects`, { code: "RC-ENG", name: "RC English" });
    id.math = math.json().subject.id;
    id.eng = eng.json().subject.id;
    // Maths E1 (out of 100): a 80, b 60, c 60. Maths E2 (out of 50): a 40, b 20, c 30. English E3 (out of 100): a 70, b 50, c 70.
    id.e1 = await exam(id.c1!, id.math!, "RC E1", 100, [[id.a!, 80], [id.b!, 60], [id.c!, 60]]);
    id.e2 = await exam(id.c1!, id.math!, "RC E2", 50, [[id.a!, 40], [id.b!, 20], [id.c!, 30]]);
    id.e3 = await exam(id.c1!, id.eng!, "RC E3", 100, [[id.a!, 70], [id.b!, 50], [id.c!, 70]]);
    // A draft assessment of the class (not published), and a published one of class 3.
    const draft = await call("admin", "POST", `${T()}/assessments`, { class_id: id.c1, subject_id: id.math, term_id: id.term, title: "RC draft", kind: "exam", max_score: 10 });
    id.draftAssessment = draft.json().assessment.id;
    id.otherClassAssessment = await exam(id.c3!, id.math!, "RC other class", 100, [[id.f!, 50]]);
  }, 180_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  const publish = (who: string, classId: string | undefined, extra: Record<string, unknown> = {}) =>
    call(who, "POST", `${T()}/report-cards`, { term_id: id.term, class_id: classId, ...extra });
  const putComments = (who: string, classId: string | undefined, comments: unknown[], tenant?: string) =>
    call(who, "PUT", `${T()}/report-card-comments`, { class_id: classId, term_id: id.term, comments }, tenant);
  const list = (who: string, classId: string | undefined, tenant?: string) =>
    call(who, "GET", `${T()}/report-card-comments?classId=${classId}&termId=${id.term}`, undefined, tenant);
  const clear = (who: string, classId: string | undefined) => call(who, "DELETE", `${T()}/report-card-comments?classId=${classId}&termId=${id.term}`);

  // ------------------------------------------------------------------------------- authorisation first
  describe("authorisation", () => {
    it("only an Academics writer may publish; a parent and a plain teacher are refused, with or without the new fields", async () => {
      for (const who of ["parent", "teacher"]) {
        expect((await publish(who, id.c1!)).statusCode).toBe(403);
        expect((await publish(who, id.c1, { assessment_ids: [id.e1], options: { show_position: true } })).statusCode).toBe(403);
      }
      expect(await publications(id.c1)).toHaveLength(0);
    });

    it("show_attendance needs the Attendance read right and show_fees the Finance read right, as well as Academics; nothing is written when refused", async () => {
      expect((await publish("clerk", id.c1, { options: { show_attendance: true } })).statusCode).toBe(403);
      expect((await publish("clerk", id.c1, { options: { show_fees: true } })).statusCode).toBe(403);
      expect(await publications(id.c1)).toHaveLength(0);
      // The same clerk may publish without those sections (the Academics right is enough for the rest).
      const ok = await publish("clerk", id.c1, { options: { show_position: true } });
      expect(ok.statusCode, ok.body).toBe(201);
      await q(`DELETE FROM report_card_publications WHERE class_id = $1`, [id.c1]); // owner clean-up so later tests start from none
    });

    it("comments: a parent, a plain teacher and another class's teacher cannot write, clear or (parent) read", async () => {
      const body = [{ learner_id: id.e, teacher_comment: "x" }];
      expect((await putComments("parent", id.c2, body)).statusCode).toBe(403);
      expect((await putComments("teacher", id.c2, body)).statusCode).toBe(403);
      expect((await putComments("ct2", id.c2, body)).statusCode).toBe(403); // class teacher of ANOTHER class
      expect((await clear("teacher", id.c2)).statusCode).toBe(403);
      expect((await clear("ct2", id.c2)).statusCode).toBe(403);
      expect((await list("parent", id.c2)).statusCode).toBe(403);
      expect(await commentRows(id.c2)).toHaveLength(0);
    });

    it("a class teacher may not name the principal's comment, not even to clear it", async () => {
      for (const body of [[{ learner_id: id.e, principal_comment: "no" }], [{ learner_id: id.e, teacher_comment: "ok", principal_comment: null }]]) {
        const res = await putComments("ct", id.c2, body);
        expect(res.statusCode, res.body).toBe(403);
      }
      expect(await commentRows(id.c2)).toHaveLength(0);
    });

    it("cross-tenant: another school's administrator is refused, and school A's id used in school B finds nothing", async () => {
      expect((await putComments("adminB", id.c1, [{ learner_id: id.a, teacher_comment: "x" }])).statusCode).toBe(403);
      expect((await list("adminB", id.c1)).statusCode).toBe(403);
      expect((await clear("adminB", id.c1)).statusCode).toBe(403);
      // admin A acting in school A with school B's class or learner
      expect((await putComments("admin", id.classB, [{ learner_id: id.learnerB, teacher_comment: "x" }])).statusCode).toBe(404);
      expect((await putComments("admin", id.c1, [{ learner_id: id.learnerB, teacher_comment: "x" }])).statusCode).toBe(400);
      // a stored row of school B is invisible to school A, through the API and through the runtime role's own row security
      await q(`INSERT INTO report_card_comments (tenant_id, term_id, class_id, learner_id, teacher_comment) VALUES ($1, $2, $3, $4, 'B only')`, [ids.tenantB, id.termB, id.classB, id.learnerB]);
      const asA = await list("admin", id.c1);
      expect(asA.json().items).toEqual([]);
      const client = await ctx.runtimePool.connect();
      try {
        await client.query("BEGIN");
        await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [ids.tenantA]);
        expect((await client.query(`SELECT 1 FROM report_card_comments WHERE tenant_id = $1`, [ids.tenantB])).rowCount).toBe(0);
        await expect(
          client.query(`INSERT INTO report_card_comments (tenant_id, term_id, class_id, learner_id, teacher_comment) VALUES ($1, $2, $3, $4, 'x')`, [ids.tenantB, id.termB, id.classB, id.learnerB]),
        ).rejects.toThrow();
        await client.query("ROLLBACK");
        await client.query("BEGIN");
        await expect(client.query(`DELETE FROM report_card_comments`)).rejects.toThrow(/permission denied/); // no DELETE grant
        await client.query("ROLLBACK");
        await client.query("BEGIN"); // no tenant context: sees nothing
        expect((await client.query(`SELECT 1 FROM report_card_comments`)).rowCount).toBe(0);
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
    });
  });

  // ------------------------------------------------------------------------------- validation
  describe("validation", () => {
    it("publish: a draft, another class's, a missing, a repeated or a malformed assessment id is refused; an unknown option too", async () => {
      for (const assessment_ids of [[id.draftAssessment], [id.otherClassAssessment], [randomUUID()], [id.e1, id.e1], ["nope"]]) {
        const res = await publish("admin", id.c1, { assessment_ids });
        expect(res.statusCode, JSON.stringify(assessment_ids)).toBe(400);
      }
      for (const options of [{ show_activities: true }, { next_term_begins: "06/01/2031" }, { show_fees: "yes" }]) {
        expect((await publish("admin", id.c1, { options })).statusCode, JSON.stringify(options)).toBe(400);
      }
      expect((await publish("admin", id.c1, { assessment_ids: Array.from({ length: 101 }, () => randomUUID()) })).statusCode).toBe(400);
      expect(await publications(id.c1)).toHaveLength(0);
    });

    it("comments: bad bodies and bad texts are refused and write nothing", async () => {
      const bad: unknown[][] = [
        [], // none
        [{ learner_id: id.e }], // no text field
        [{ learner_id: id.e, teacher_comment: "a" }, { learner_id: id.e, teacher_comment: "b" }], // learner twice
        [{ learner_id: id.e, teacher_comment: "x".repeat(601) }], // over 600 after trimming
        [{ learner_id: id.e, teacher_comment: `${" ".repeat(10)}${"x".repeat(601)}` }],
        [{ learner_id: "nope", teacher_comment: "x" }],
        [{ learner_id: id.e, teacher_comment: "x", extra: 1 }],
        [{ learner_id: id.d, teacher_comment: "x" }], // not in the class
        [{ learner_id: id.e, teacher_comment: "fine" }, { learner_id: id.d, teacher_comment: "outside the class" }], // all or nothing
      ];
      for (const comments of bad) {
        const res = await putComments("admin", id.c2, comments);
        expect(res.statusCode, JSON.stringify(comments).slice(0, 80)).toBe(400);
      }
      expect((await putComments("admin", id.c2, Array.from({ length: 201 }, () => ({ learner_id: id.e, teacher_comment: "x" })))).statusCode).toBe(400);
      expect((await list("admin", "nope")).statusCode).toBe(400);
      expect((await call("admin", "GET", `${T()}/report-card-comments?classId=${id.c2}`)).statusCode).toBe(400); // term is required
      expect((await call("admin", "PUT", `${T()}/report-card-comments`, { class_id: randomUUID(), term_id: id.term, comments: [{ learner_id: id.e, teacher_comment: "x" }] })).statusCode).toBe(404);
      expect(await commentRows(id.c2)).toHaveLength(0);
    });

    it("a learner who has left the class cannot be commented on", async () => {
      const left = await learner(ids.tenantA);
      const membership = await place(ids.tenantA, left, id.c2, id.year);
      await q(`UPDATE class_memberships SET active = false, archived_at = now() WHERE id = $1`, [membership]);
      expect((await putComments("admin", id.c2, [{ learner_id: left, teacher_comment: "x" }])).statusCode).toBe(400);
    });
  });

  // ------------------------------------------------------------------------------- behaviour
  describe("publishing with and without the new fields", () => {
    it("a call with only term, class and scheme is unchanged: the same figure keys, the same audit detail, no new section", async () => {
      const res = await publish("admin", id.c1);
      expect(res.statusCode, res.body).toBe(201);
      const figures = res.json().report_card.figures;
      expect(Object.keys(figures).sort()).toEqual(["assessment_ids", "cbe", "competencies", "learners", "method"]);
      expect(figures.assessment_ids).toEqual([id.e1, id.e2, id.e3].sort());
      expect(figures.learners).toHaveLength(3);
      const audit = await publishedEvent(res.json().report_card.id);
      expect(Object.keys(audit.detail).sort()).toEqual(["assessmentIds", "classId", "reportCardId", "termId"]);
      await q(`DELETE FROM report_card_publications WHERE class_id = $1`, [id.c1]);
    });

    it("assessment_ids chooses what counts: sums and counts come from the chosen ones only; an empty list puts no marks on the card", async () => {
      const some = await publish("admin", id.c1, { assessment_ids: [id.e1, id.e3] });
      expect(some.statusCode, some.body).toBe(201);
      const f = some.json().report_card.figures;
      expect(f.assessment_ids).toEqual([id.e1, id.e3].sort());
      const a = f.learners.find((l: Json) => l.learner_id === id.a);
      expect(a.count).toBe(2);
      expect(Number(a.sum)).toBe(150); // 80 + 70, not the 40 of E2
      expect(a.assessment_ids).toEqual([id.e1, id.e3].sort());
      const none = await publish("admin", id.c1, { assessment_ids: [] });
      expect(none.statusCode, none.body).toBe(201);
      expect(none.json().report_card.figures.assessment_ids).toEqual([]);
      expect(none.json().report_card.figures.learners).toEqual([]);
      const audit = await publishedEvent(none.json().report_card.id);
      expect(audit.detail).toMatchObject({ assessmentsChosen: true, sections: [], commentCount: 0 });
      await q(`DELETE FROM report_card_publications WHERE class_id = $1`, [id.c1]);
    });

    it("position: per-subject whole-percent averages, mean of those, ties share a place and the next is skipped; absent unless asked", async () => {
      const off = await publish("admin", id.c1, { options: { show_position: false } });
      expect(off.json().report_card.figures.position).toBeUndefined();
      // All three exams. Maths: a 80, b 50, c 60; English: a 70, b 50, c 70; means a 75, b 50, c 65.
      const all = await publish("admin", id.c1, { options: { show_position: true } });
      expect(all.statusCode, all.body).toBe(201);
      const p = all.json().report_card.figures.position;
      expect(p.method).toBe("mean_of_subject_percent");
      expect(p.ranked).toBe(3);
      expect(p.learners).toEqual([
        { learner_id: id.a, mean_percent: 75, position: 1 },
        { learner_id: id.c, mean_percent: 65, position: 2 },
        { learner_id: id.b, mean_percent: 50, position: 3 },
      ]);
      // Only E1: a 80, b 60, c 60: b and c tie for 2nd and nobody is 3rd.
      const tie = await publish("admin", id.c1, { assessment_ids: [id.e1], options: { show_position: true } });
      const t = tie.json().report_card.figures.position.learners as Json[];
      expect(t.find((l) => l.learner_id === id.a).position).toBe(1);
      expect(t.find((l) => l.learner_id === id.b).position).toBe(2);
      expect(t.find((l) => l.learner_id === id.c).position).toBe(2);
      await q(`DELETE FROM report_card_publications WHERE class_id = $1`, [id.c1]);
    });

    it("next_term_begins is stored; attendance and fees are counted from the school's own records, voided invoices left out", async () => {
      for (const [l, day, mark] of [[id.a, "2026-01-12", "present"], [id.a, "2026-01-13", "late"], [id.a, "2026-01-14", "present"], [id.a, "2026-01-15", "absent"], [id.b, "2026-01-12", "present"], [id.b, "2026-01-13", "present"]] as const) {
        await q(`INSERT INTO attendance (tenant_id, learner_id, class_id, term_id, taken_by, taken_on, mark) VALUES ($1, $2, $3, $4, $5, $6, $7)`, [ids.tenantA, l, id.c1, id.term, ids.adminA, day, mark]);
      }
      // The invoice totals are recomputed by a trigger from the lines and payments; seed the figures directly with triggers off for this one
      // owner-side transaction (the test database's migrator is a superuser).
      const seed = await ctx.pool.connect();
      try {
        await seed.query("BEGIN");
        await seed.query("SET LOCAL session_replication_role = replica");
        await seed.query(`INSERT INTO finance_invoices (tenant_id, learner_id, term_id, due_on, lines_minor, total_minor, paid_minor) VALUES ($1, $2, $3, '2026-02-01', 500000, 500000, 200000)`, [ids.tenantA, id.a, id.term]);
        await seed.query(`INSERT INTO finance_invoices (tenant_id, learner_id, term_id, due_on, lines_minor, total_minor, paid_minor, voided_at, voided_by, void_reason) VALUES ($1, $2, $3, '2026-02-01', 100000, 100000, 0, now(), $4, 'test')`, [ids.tenantA, id.b, id.term, ids.adminA]);
        await seed.query("COMMIT");
      } finally {
        seed.release();
      }
      const res = await publish("admin", id.c1, { options: { show_attendance: true, show_fees: true, next_term_begins: "2026-05-04" } });
      expect(res.statusCode, res.body).toBe(201);
      const f = res.json().report_card.figures;
      expect(f.next_term_begins).toBe("2026-05-04");
      expect(f.attendance.mode).toBe("session");
      expect(f.attendance.learners).toEqual(
        [{ learner_id: id.a, present: 3, days: 4 }, { learner_id: id.b, present: 2, days: 2 }].sort((x, y) => (String(x.learner_id) < String(y.learner_id) ? -1 : 1)),
      );
      expect(f.fees).toEqual({ currency: "KES", learners: [{ learner_id: id.a, billed_minor: 500000, paid_minor: 200000 }] });
      expect(f.position).toBeUndefined();
      const audit = await publishedEvent(res.json().report_card.id);
      expect(audit.detail.sections).toEqual(["attendance", "fees", "next_term_begins"]);
      await q(`DELETE FROM report_card_publications WHERE class_id = $1`, [id.c1]);
    });
  });

  describe("comments", () => {
    it("the office writes both texts; a class teacher writes the class teacher's text for their own class; texts are trimmed and blank clears", async () => {
      const res = await putComments("admin", id.c2, [{ learner_id: id.e, teacher_comment: "  Good term.  ", principal_comment: "Well done." }]);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().items).toHaveLength(1);
      expect(res.json().items[0]).toMatchObject({ learner_id: id.e, teacher_comment: "Good term.", principal_comment: "Well done.", on_published_card: null, updated_by: ids.adminA });
      const ct = await putComments("ct", id.c2, [{ learner_id: id.e, teacher_comment: "Works hard." }]);
      expect(ct.statusCode, ct.body).toBe(200);
      expect(ct.json().items[0]).toMatchObject({ teacher_comment: "Works hard.", principal_comment: "Well done.", updated_by: id.ctUser });
      const blank = await putComments("admin", id.c2, [{ learner_id: id.e, principal_comment: "   " }]);
      expect(blank.json().items[0]).toMatchObject({ teacher_comment: "Works hard.", principal_comment: null });
      const listed = (await list("ct", id.c2)).json();
      expect(listed.items.map((i: Json) => i.learner_id)).toEqual([id.e]);
      expect(listed.page).toBeDefined();
    });

    it("saving the texts already stored changes nothing and writes no audit event; the audit events never hold a word of a comment", async () => {
      const before = (await events("academics.report_card_comments.saved", id.c2)).length;
      const stamp = (await commentRows(id.c2))[0].updated_at;
      const again = await putComments("ct", id.c2, [{ learner_id: id.e, teacher_comment: "Works hard." }]);
      expect(again.statusCode).toBe(200);
      expect((await events("academics.report_card_comments.saved", id.c2)).length).toBe(before);
      expect((await commentRows(id.c2))[0].updated_at).toEqual(stamp);
      const all = await events("academics.report_card_comments.saved", id.c2);
      expect(all.length).toBeGreaterThan(0);
      const text = JSON.stringify(all);
      for (const word of ["Good term", "Well done", "Works hard"]) expect(text).not.toContain(word);
      expect(all[0].detail).toMatchObject({ classId: id.c2, termId: id.term, afterPublication: false });
      expect(typeof all[0].detail.set).toBe("number");
    });

    it("a comment reaches the card when the class is published, and the list says whether the card holds it", async () => {
      const published = await publish("admin", id.c2);
      expect(published.statusCode, published.body).toBe(201);
      expect(published.json().report_card.figures.comments).toEqual({
        learners: [{ learner_id: id.e, teacher_comment: "Works hard.", principal_comment: null }],
      });
      const audit = await publishedEvent(published.json().report_card.id);
      expect(audit.detail).toMatchObject({ commentCount: 1, assessmentsChosen: false });
      expect(JSON.stringify(audit)).not.toContain("Works hard");
      expect((await list("admin", id.c2)).json().items[0].on_published_card).toBe(true);
      // The office may still correct a comment after publishing; the published card is untouched and the list says so.
      const fix = await putComments("admin", id.c2, [{ learner_id: id.e, teacher_comment: "Works very hard." }]);
      expect(fix.statusCode, fix.body).toBe(200);
      expect(fix.json().items[0].on_published_card).toBe(false);
      const [stored] = await publications(id.c2);
      expect(stored.figures.comments.learners[0].teacher_comment).toBe("Works hard.");
      const [, savedAfter] = await events("academics.report_card_comments.saved", id.c2).then((e) => e.slice(-2));
      expect(savedAfter.detail.afterPublication).toBe(true);
    });

    it("after a publication the class teacher is refused (409) to write or clear; nothing changes", async () => {
      const before = await commentRows(id.c2);
      const res = await putComments("ct", id.c2, [{ learner_id: id.e, teacher_comment: "Too late." }]);
      expect(res.statusCode, res.body).toBe(409);
      expect((await clear("ct", id.c2)).statusCode).toBe(409);
      expect(await commentRows(id.c2)).toEqual(before);
    });

    it("a class teacher whose class was published before they wrote is refused from the first write", async () => {
      expect((await publish("admin", id.c4)).statusCode).toBe(201);
      expect((await putComments("ct", id.c4, [{ learner_id: id.g, teacher_comment: "x" }])).statusCode).toBe(409);
      expect(await commentRows(id.c4)).toHaveLength(0);
    });

    it("clearing keeps the rows with empty texts; the class teacher clears only the class teacher's texts", async () => {
      await putComments("admin", id.c3, [{ learner_id: id.f, teacher_comment: "T text", principal_comment: "P text" }]);
      const byTeacher = await clear("ct2", id.c3);
      expect(byTeacher.statusCode, byTeacher.body).toBe(200);
      expect(byTeacher.json()).toEqual({ cleared: 1 });
      expect((await commentRows(id.c3))[0]).toMatchObject({ teacher_comment: null, principal_comment: "P text" });
      const byOffice = await clear("admin", id.c3);
      expect(byOffice.json()).toEqual({ cleared: 1 });
      expect(await commentRows(id.c3)).toHaveLength(1); // the row stays
      expect((await list("admin", id.c3)).json().items).toEqual([]); // but a row with no text is not listed
      expect((await clear("admin", id.c3)).json()).toEqual({ cleared: 0 }); // nothing left to clear: no event
      const cleared = await events("academics.report_card_comments.cleared", id.c3);
      expect(cleared).toHaveLength(2);
      expect(JSON.stringify(cleared)).not.toContain("T text");
    });
  });

  it("attendance is counted across the page boundary of attendance_counted_page (1001 units a page): 12 learners x 95 present days give 95 of 95 each", async () => {
    const classId = await klass(ids.tenantA, id.year, "RC Class 5");
    const pupils: string[] = [];
    for (let i = 0; i < 12; i++) {
      const pupil = await learner(ids.tenantA);
      await place(ids.tenantA, pupil, classId, id.year);
      pupils.push(pupil);
    }
    // A register must be dated inside the term (2026-01-05 to 2026-04-10): 95 days each, 1,140 units in all, so the count needs a second page.
    await q(
      `INSERT INTO attendance (tenant_id, learner_id, class_id, term_id, taken_by, taken_on, mark)
       SELECT $1, l, $3, $4, $5, (date '2026-01-05' + g), 'present' FROM unnest($2::uuid[]) l, generate_series(0, 94) g`,
      [ids.tenantA, pupils, classId, id.term, ids.adminA],
    );
    const res = await publish("admin", classId, { options: { show_attendance: true } });
    expect(res.statusCode, res.body).toBe(201);
    const learners = res.json().report_card.figures.attendance.learners as Json[];
    expect(learners).toHaveLength(12);
    for (const l of learners) expect(l).toMatchObject({ present: 95, days: 95 });
  });

  it("the application role has no DELETE on the comments table and may update only the two texts, who and when", async () => {
    const grants = await q(
      `SELECT privilege_type FROM information_schema.role_table_grants WHERE grantee = 'figbloom_app' AND table_name = 'report_card_comments' ORDER BY 1`,
    );
    expect(grants.rows.map((r) => r.privilege_type)).toEqual(["INSERT", "SELECT"]);
    const cols = await q(
      `SELECT column_name FROM information_schema.column_privileges WHERE grantee = 'figbloom_app' AND table_name = 'report_card_comments' AND privilege_type = 'UPDATE' ORDER BY 1`,
    );
    expect(cols.rows.map((r) => r.column_name)).toEqual(["principal_comment", "teacher_comment", "updated_at", "updated_by"]);
  });
});
