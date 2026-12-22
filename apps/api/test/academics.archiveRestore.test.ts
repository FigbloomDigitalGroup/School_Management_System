import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type FixtureIds } from "./support.js";
import { TERM_RECORD_SOURCES } from "../src/modules/academics/structure.js";

/**
 * Archive a term, archive a subject, restore a class (migration 192, docs: CHANGELOG "Unreleased").
 *
 *  - a term made by mistake is archived only when nothing is recorded against it (the 17 foreign keys to academic_terms, named in
 *    TERM_RECORD_SOURCES) and it is not the current term; it leaves the lists, frees its slot and cannot be edited or made current;
 *  - a subject archived stops being taught (teaching assignments and timetable periods end) but every record that names it is kept;
 *  - an archived class is restored as the class row only; what archiving ended stays ended.
 *
 * Each rule is checked with its refusal first: a caller without the Academics write right, another school's record, a record that
 * is not in the state the action needs, and a repeat or a race.
 */

type Ctx = Awaited<ReturnType<typeof createTestApp>>;
type Json = Record<string, any>;

describe("archive a term, archive a subject, restore a class", () => {
  let ctx: Ctx;
  let ids: FixtureIds;
  let admin: string;
  let teacher: string;
  let parent: string;
  let today: string;
  let mainYear: string;
  let mainTerm: string;
  let seq = 0;

  const headers = (token: string, key?: string): Record<string, string> => ({
    authorization: `Bearer ${token}`,
    "x-tenant-id": ids.tenantA,
    ...(key ? { "idempotency-key": key } : {}),
  });
  const call = (method: "GET" | "POST" | "PATCH" | "PUT", path: string, token: string, payload?: Json, key?: string) =>
    ctx.app.inject({
      method,
      url: `/v1/tenants/${ids.tenantA}${path}`,
      headers: headers(token, key),
      ...(payload === undefined ? {} : { payload }),
    });
  async function login(body: Json): Promise<string> {
    const res = await ctx.app.inject({ method: "POST", url: body.email ? "/v1/auth/login/email" : "/v1/auth/login/login-id", payload: body });
    expect(res.statusCode).toBe(200);
    return res.json().token as string;
  }
  async function created(path: string, payload: Json, key: string): Promise<Json> {
    const res = await call("POST", path, admin, payload);
    expect(res.statusCode, `${path} ${res.body}`).toBe(201);
    return res.json()[key] as Json;
  }
  const auditCount = async (eventType: string, detailKey: string, id: string) =>
    Number(
      (await ctx.pool.query(`SELECT count(*)::int AS n FROM security_audit_events WHERE event_type = $1 AND detail ->> $2 = $3`, [eventType, detailKey, id]))
        .rows[0].n,
    );
  const auditDetail = async (eventType: string, detailKey: string, id: string): Promise<Json> =>
    (await ctx.pool.query(`SELECT detail FROM security_audit_events WHERE event_type = $1 AND detail ->> $2 = $3`, [eventType, detailKey, id])).rows[0]?.detail;

  /** A school year of its own (years may not overlap), with a term 1 and a class in it. */
  async function scene(): Promise<{ yearId: string; termId: string; classId: string; year: number }> {
    seq += 1;
    const year = 2040 + seq;
    const yearId = (await created("/academic-years", { label: `AR ${seq}`, starts_on: `${year}-01-01`, ends_on: `${year}-12-31` }, "academic_year")).id as string;
    const termId = (await created("/academic-terms", { academic_year_id: yearId, index: 1, label: `AR term ${seq}`, starts_on: `${year}-01-05`, ends_on: `${year}-04-05` }, "term")).id as string;
    const classId = (await created("/classes", { academic_year_id: yearId, name: `AR class ${seq}`, form_level: 1 }, "school_class")).id as string;
    return { yearId, termId, classId, year };
  }
  async function learnerIn(classId: string): Promise<string> {
    seq += 1;
    const learnerId = (await created("/learners", { admission_no: `AR${seq}`, full_name: `AR Learner ${seq}`, gender: "female" }, "learner")).id as string;
    await created("/class-memberships", { learner_id: learnerId, class_id: classId }, "membership");
    return learnerId;
  }
  async function subject(codeStem = "ARS"): Promise<string> {
    seq += 1;
    return (await created("/subjects", { code: `${codeStem}${seq}`, name: `${codeStem} subject ${seq}` }, "subject")).id as string;
  }
  async function staff(): Promise<string> {
    seq += 1;
    return (await created("/staff", { full_name: `AR Teacher ${seq}`, classification: "teacher" }, "staff")).id as string;
  }
  const termRow = async (id: string) =>
    (await ctx.pool.query(`SELECT archived_at, is_current FROM academic_terms WHERE id = $1`, [id])).rows[0] as { archived_at: Date | null; is_current: boolean };

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    admin = await login({ email: "admin-a@example.com", password: "correct-horse-battery" });
    teacher = await login({ tenantId: ids.tenantA, loginId: "TC-0001", password: "correct-horse-battery" });
    parent = await login({ tenantId: ids.tenantA, loginId: "PT-0001", password: "correct-horse-battery" });
    const day = await ctx.pool.query<{ d: string }>(
      `SELECT (now() AT TIME ZONE COALESCE(t.timezone, 'Africa/Nairobi'))::date::text AS d FROM tenants t WHERE t.id = $1`,
      [ids.tenantA],
    );
    today = day.rows[0]!.d;
    // The main year covers today; its term 1 is the current term.
    mainYear = (await created("/academic-years", { label: "AR main", starts_on: "2020-01-01", ends_on: "2035-12-31", is_current: true }, "academic_year")).id as string;
    mainTerm = (await created("/academic-terms", { academic_year_id: mainYear, index: 1, label: "AR main T1", starts_on: "2020-01-01", ends_on: "2035-12-31", is_current: true }, "term")).id as string;
  }, 180_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  // ───────────────────────────────────────────────────────────────── terms
  describe("POST /academic-terms/:termId/archive", () => {
    it("refuses a teacher and a parent (no Academics write right) and changes nothing", async () => {
      const s = await scene();
      for (const token of [teacher, parent]) {
        const res = await call("POST", `/academic-terms/${s.termId}/archive`, token);
        expect(res.statusCode, res.body).toBe(403);
      }
      expect((await termRow(s.termId)).archived_at).toBeNull();
      expect(await auditCount("academics.term.archived", "termId", s.termId)).toBe(0);
    });

    it("answers 404 for an unknown term, 400 for an id that is not a uuid, and 404 for another school's term (left untouched)", async () => {
      expect((await call("POST", `/academic-terms/${"00000000-0000-4000-8000-0000000000aa"}/archive`, admin)).statusCode).toBe(404);
      expect((await call("POST", `/academic-terms/not-a-uuid/archive`, admin)).statusCode).toBe(400);
      const yearB = (await ctx.pool.query(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, 'B year', '2050-01-01', '2050-12-31') RETURNING id`, [ids.tenantB])).rows[0].id as string;
      const termB = (
        await ctx.pool.query(
          `INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, 1, 'B term', '2050-01-01', '2050-04-01') RETURNING id`,
          [ids.tenantB, yearB],
        )
      ).rows[0].id as string;
      const res = await call("POST", `/academic-terms/${termB}/archive`, admin);
      expect(res.statusCode, res.body).toBe(404);
      expect((await termRow(termB)).archived_at).toBeNull();
    });

    it("refuses the current term (409), which stays current and live", async () => {
      const res = await call("POST", `/academic-terms/${mainTerm}/archive`, admin);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error.message).toContain("current term");
      const row = await termRow(mainTerm);
      expect(row.archived_at).toBeNull();
      expect(row.is_current).toBe(true);
    });

    const recordKinds: Array<[string, string, (s: { yearId: string; termId: string; classId: string; year: number }) => Promise<void>]> = [
      [
        "an exam",
        "exams and marks",
        async (s) => {
          const sub = await subject();
          await created("/assessments", { class_id: s.classId, subject_id: sub, term_id: s.termId, title: "AR exam", kind: "exam", max_score: 50 }, "assessment");
        },
      ],
      [
        "homework",
        "homework",
        async (s) => {
          const sub = await subject();
          await created("/homework-items", { class_id: s.classId, subject_id: sub, term_id: s.termId, title: "AR homework", due_on: `${s.year}-02-01`, body: "Read" }, "homework");
        },
      ],
      [
        "a competency rating",
        "competency ratings",
        async (s) => {
          const learnerId = await learnerIn(s.classId);
          await created("/competency-ratings", { term_id: s.termId, learner_id: learnerId, kind: "competency", item: "communication", level_code: "ME" }, "rating");
        },
      ],
      [
        "a report card comment",
        "report card comments",
        async (s) => {
          const learnerId = await learnerIn(s.classId);
          const res = await call("PUT", "/report-card-comments", admin, { class_id: s.classId, term_id: s.termId, comments: [{ learner_id: learnerId, teacher_comment: "AR comment" }] });
          expect(res.statusCode, res.body).toBe(200);
        },
      ],
    ];
    it.each(recordKinds)("refuses a term that has %s (409, naming it) and leaves the term live", async (_name, label, record) => {
      const s = await scene();
      await record(s);
      const res = await call("POST", `/academic-terms/${s.termId}/archive`, admin);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error.message).toContain(label);
      expect((await termRow(s.termId)).archived_at).toBeNull();
      expect(await auditCount("academics.term.archived", "termId", s.termId)).toBe(0);
    });

    it("names at most four kinds of record, then 'and more'", async () => {
      // a term of the main year, covering today, with five kinds of record: exam, attendance, homework, competency rating, report card comment
      const termId = (await created("/academic-terms", { academic_year_id: mainYear, index: 2, label: "AR busy term", starts_on: "2020-01-02", ends_on: "2035-12-30" }, "term")).id as string;
      const classId = (await created("/classes", { academic_year_id: mainYear, name: "AR busy class", form_level: 1 }, "school_class")).id as string;
      const learnerId = await learnerIn(classId);
      const sub = await subject();
      await created("/assessments", { class_id: classId, subject_id: sub, term_id: termId, title: "AR busy exam", kind: "exam", max_score: 50 }, "assessment");
      const reg = await call("POST", "/attendance-registers", admin, { learner_id: learnerId, class_id: classId, term_id: termId, taken_on: today, mark: "present" });
      expect(reg.statusCode, reg.body).toBe(200);
      await created("/homework-items", { class_id: classId, subject_id: sub, term_id: termId, title: "AR busy homework", due_on: "2030-01-01", body: "Read" }, "homework");
      await created("/competency-ratings", { term_id: termId, learner_id: learnerId, kind: "competency", item: "communication", level_code: "ME" }, "rating");
      const comments = await call("PUT", "/report-card-comments", admin, { class_id: classId, term_id: termId, comments: [{ learner_id: learnerId, teacher_comment: "AR busy" }] });
      expect(comments.statusCode, comments.body).toBe(200);
      const res = await call("POST", `/academic-terms/${termId}/archive`, admin);
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error.message).toContain("(exams and marks, attendance, homework, competency ratings and more)");
      expect((await termRow(termId)).archived_at).toBeNull();
    });

    it("archives a term nothing is recorded against: archived_at set, hidden from the list unless asked, still readable by id, audited", async () => {
      const s = await scene();
      const res = await call("POST", `/academic-terms/${s.termId}/archive`, admin);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().term.id).toBe(s.termId);
      expect(typeof res.json().term.archived_at).toBe("string");
      expect(res.json().term.is_current).toBe(false);

      const live = await call("GET", `/academic-terms?academicYearId=${s.yearId}`, admin);
      expect(live.json().terms).toEqual([]);
      const all = await call("GET", `/academic-terms?academicYearId=${s.yearId}&include_archived=true`, admin);
      expect(all.json().terms.map((t: Json) => t.id)).toEqual([s.termId]);
      const everywhere = await call("GET", `/academic-terms`, admin);
      expect(everywhere.json().terms.map((t: Json) => t.id)).not.toContain(s.termId);
      const byId = await call("GET", `/academic-terms/${s.termId}`, admin);
      expect(byId.statusCode).toBe(200);
      expect(byId.json().term.archived_at).toBe(res.json().term.archived_at);

      expect(await auditCount("academics.term.archived", "termId", s.termId)).toBe(1);
      expect(await auditDetail("academics.term.archived", "termId", s.termId)).toEqual({ termId: s.termId, academicYearId: s.yearId, index: 1 });
    });

    it("an archived term is refused every further use: archive again, edit, make current, a register, a timetable publication", async () => {
      const s = await scene();
      const learnerId = await learnerIn(s.classId);
      expect((await call("POST", `/academic-terms/${s.termId}/archive`, admin)).statusCode).toBe(200);
      const again = await call("POST", `/academic-terms/${s.termId}/archive`, admin);
      expect(again.statusCode, again.body).toBe(400);
      expect(again.json().error.message).toBe("Term is already archived");
      expect((await call("PATCH", `/academic-terms/${s.termId}`, admin, { label: "Renamed" })).statusCode).toBe(400);
      const current = await call("POST", `/academic-terms/${s.termId}/set-current`, admin);
      expect(current.statusCode, current.body).toBe(400);
      expect((await termRow(s.termId)).is_current).toBe(false);
      const register = await call("POST", "/attendance-registers", admin, { learner_id: learnerId, class_id: s.classId, term_id: s.termId, taken_on: `${s.year}-02-01`, mark: "present" });
      expect(register.statusCode, register.body).toBe(400);
      const publication = await call("POST", "/timetable-publications", admin, { class_id: s.classId, term_id: s.termId });
      expect(publication.statusCode, publication.body).toBe(400);
      // the current term was untouched by all of this
      expect((await termRow(mainTerm)).is_current).toBe(true);
    });

    it("gives the slot back: the same index can be made again, and archived again, in the same year", async () => {
      const s = await scene();
      expect((await call("POST", `/academic-terms/${s.termId}/archive`, admin)).statusCode).toBe(200);
      const year = s.year;
      const again = await call("POST", "/academic-terms", admin, { academic_year_id: s.yearId, index: 1, label: "Made again", starts_on: `${year}-01-05`, ends_on: `${year}-04-05` });
      expect(again.statusCode, again.body).toBe(201);
      // while the live one holds the slot, a third is still a clash
      const clash = await call("POST", "/academic-terms", admin, { academic_year_id: s.yearId, index: 1, label: "Clash", starts_on: `${year}-01-05`, ends_on: `${year}-04-05` });
      expect(clash.statusCode, clash.body).toBe(409);
      // and two archived terms may share an index
      expect((await call("POST", `/academic-terms/${again.json().term.id}/archive`, admin)).statusCode).toBe(200);
      const list = await call("GET", `/academic-terms?academicYearId=${s.yearId}&include_archived=true`, admin);
      expect(list.json().terms).toHaveLength(2);
    });

    it("rejects an include_archived that is not true or false", async () => {
      const res = await call("GET", "/academic-terms?include_archived=maybe", admin);
      expect(res.statusCode, res.body).toBe(400);
    });

    it("a repeat with the same Idempotency-Key replays the answer and audits once", async () => {
      const s = await scene();
      const key = `arch-term-${s.termId}`;
      const first = await call("POST", `/academic-terms/${s.termId}/archive`, admin, undefined, key);
      expect(first.statusCode, first.body).toBe(200);
      const second = await call("POST", `/academic-terms/${s.termId}/archive`, admin, undefined, key);
      expect(second.statusCode, second.body).toBe(200);
      expect(second.headers["idempotent-replayed"]).toBe("true");
      expect(second.json().term.archived_at).toBe(first.json().term.archived_at);
      expect(await auditCount("academics.term.archived", "termId", s.termId)).toBe(1);
      // the same key for another term is a reuse, not a replay
      const other = await scene();
      const reused = await call("POST", `/academic-terms/${other.termId}/archive`, admin, undefined, key);
      expect(reused.statusCode, reused.body).toBe(422);
      expect((await termRow(other.termId)).archived_at).toBeNull();
    });

    it("two archives at once: one succeeds, the other is told it is already archived, one audit event", async () => {
      const s = await scene();
      const [a, b] = await Promise.all([call("POST", `/academic-terms/${s.termId}/archive`, admin), call("POST", `/academic-terms/${s.termId}/archive`, admin)]);
      expect([a.statusCode, b.statusCode].sort()).toEqual([200, 400]);
      expect(await auditCount("academics.term.archived", "termId", s.termId)).toBe(1);
    });

    it("an archive racing a set-current: exactly one wins, and a term is never both archived and current", async () => {
      const s = await scene();
      const [archived, current] = await Promise.all([
        call("POST", `/academic-terms/${s.termId}/archive`, admin),
        call("POST", `/academic-terms/${s.termId}/set-current`, admin),
      ]);
      const outcomes = [archived.statusCode, current.statusCode];
      expect(outcomes.filter((c) => c === 200)).toHaveLength(1);
      const row = await termRow(s.termId);
      expect(row.archived_at !== null && row.is_current).toBe(false);
      // put the main term back as the current one for the tests that follow
      expect((await call("POST", `/academic-terms/${mainTerm}/set-current`, admin)).statusCode).toBe(200);
    });

    it("the database itself refuses an archived term that is current", async () => {
      const s = await scene();
      expect((await call("POST", `/academic-terms/${s.termId}/archive`, admin)).statusCode).toBe(200);
      await expect(ctx.pool.query(`UPDATE academic_terms SET is_current = true WHERE id = $1`, [s.termId])).rejects.toMatchObject({ code: "23514" });
    });

    it("TERM_RECORD_SOURCES names every table that holds a foreign key to academic_terms (a new one fails here until it is added)", async () => {
      const res = await ctx.pool.query<{ tbl: string; col: string }>(
        `SELECT c.conrelid::regclass::text AS tbl, a.attname AS col
           FROM pg_constraint c
           JOIN LATERAL unnest(c.conkey) AS k(attnum) ON true
           JOIN pg_attribute a ON a.attrelid = c.conrelid AND a.attnum = k.attnum
          WHERE c.contype = 'f' AND c.confrelid = 'public.academic_terms'::regclass AND a.attname <> 'tenant_id'`,
      );
      const inDatabase = res.rows.map((r) => `${r.tbl}.${r.col}`).sort();
      const named = TERM_RECORD_SOURCES.map((s) => `${s.table}.${s.column}`).sort();
      expect(named).toEqual(inDatabase);
    });
  });

  // ──────────────────────────────────────────────────────────────── subjects
  describe("POST /subjects/:subjectId/archive", () => {
    it("refuses a teacher and a parent and changes nothing", async () => {
      const id = await subject();
      for (const token of [teacher, parent]) {
        const res = await call("POST", `/subjects/${id}/archive`, token);
        expect(res.statusCode, res.body).toBe(403);
      }
      const row = (await ctx.pool.query(`SELECT active, archived_at FROM subjects WHERE id = $1`, [id])).rows[0];
      expect(row).toEqual({ active: true, archived_at: null });
      expect(await auditCount("academics.subject.archived", "subjectId", id)).toBe(0);
    });

    it("answers 404 for an unknown subject, 400 for an id that is not a uuid, 404 for another school's subject (left untouched)", async () => {
      expect((await call("POST", `/subjects/00000000-0000-4000-8000-0000000000bb/archive`, admin)).statusCode).toBe(404);
      expect((await call("POST", `/subjects/nope/archive`, admin)).statusCode).toBe(400);
      const otherId = (await ctx.pool.query(`INSERT INTO subjects (tenant_id, code, name) VALUES ($1, 'BSUB', 'B subject') RETURNING id`, [ids.tenantB])).rows[0].id as string;
      const res = await call("POST", `/subjects/${otherId}/archive`, admin);
      expect(res.statusCode, res.body).toBe(404);
      expect((await ctx.pool.query(`SELECT active FROM subjects WHERE id = $1`, [otherId])).rows[0].active).toBe(true);
    });

    it("ends the subject's teaching assignments and timetable periods in every class, keeps everything else, and audits what it ended", async () => {
      const s = await scene();
      const other = (await created("/classes", { academic_year_id: s.yearId, name: `AR second ${seq}`, form_level: 2 }, "school_class")).id as string;
      const target = await subject("ART");
      const bystander = await subject("ARB");
      const teacherStaff = await staff();
      const a1 = (await created("/teaching-assignments", { staff_member_id: teacherStaff, class_id: s.classId, subject_id: target }, "assignment")).id as string;
      const a2 = (await created("/teaching-assignments", { staff_member_id: teacherStaff, class_id: other, subject_id: target }, "assignment")).id as string;
      const keep = (await created("/teaching-assignments", { staff_member_id: teacherStaff, class_id: s.classId, subject_id: bystander }, "assignment")).id as string;
      const slot1 = (await created("/timetable-slots", { class_id: s.classId, subject_id: target, teaching_assignment_id: a1, day_of_week: 1, starts_at: "08:00", ends_at: "08:40" }, "slot")).id as string;
      const slot2 = (await created("/timetable-slots", { class_id: other, subject_id: target, day_of_week: 1, starts_at: "08:00", ends_at: "08:40" }, "slot")).id as string;
      const keepSlot = (await created("/timetable-slots", { class_id: s.classId, subject_id: bystander, teaching_assignment_id: keep, day_of_week: 2, starts_at: "08:00", ends_at: "08:40" }, "slot")).id as string;
      const exam = (await created("/assessments", { class_id: s.classId, subject_id: target, term_id: s.termId, title: "AR kept exam", kind: "exam", max_score: 50 }, "assessment")).id as string;
      const homework = (await created("/homework-items", { class_id: s.classId, subject_id: target, term_id: s.termId, title: "AR kept homework", due_on: `${s.year}-02-01`, body: "Read" }, "homework")).id as string;

      const res = await call("POST", `/subjects/${target}/archive`, admin);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().subject.active).toBe(false);
      expect(typeof res.json().subject.archived_at).toBe("string");

      const states = async (table: string, rows: string[]) =>
        (await ctx.pool.query(`SELECT id, active FROM ${table} WHERE id = ANY($1::uuid[]) ORDER BY id`, [rows])).rows.map((r) => `${r.id}:${r.active}`).sort();
      expect(await states("teaching_assignments", [a1, a2, keep])).toEqual([`${a1}:false`, `${a2}:false`, `${keep}:true`].sort());
      expect(await states("timetable_slots", [slot1, slot2, keepSlot])).toEqual([`${slot1}:false`, `${slot2}:false`, `${keepSlot}:true`].sort());
      // the records that name the subject are kept, and still read
      expect((await ctx.pool.query(`SELECT count(*)::int AS n FROM assessments WHERE id = $1 AND subject_id = $2`, [exam, target])).rows[0].n).toBe(1);
      expect((await ctx.pool.query(`SELECT count(*)::int AS n FROM homework_items WHERE id = $1 AND subject_id = $2`, [homework, target])).rows[0].n).toBe(1);
      const exams = await call("GET", `/assessments?classId=${s.classId}`, admin);
      expect(JSON.stringify(exams.json())).toContain(exam);

      const detail = await auditDetail("academics.subject.archived", "subjectId", target);
      expect(detail.endedTeachingAssignmentIds.sort()).toEqual([a1, a2].sort());
      expect(detail.endedTimetableSlotIds.sort()).toEqual([slot1, slot2].sort());

      const archivedList = await call("GET", "/subjects?active=false", admin);
      expect(archivedList.json().subjects.map((x: Json) => x.id)).toContain(target);
      const liveList = await call("GET", "/subjects?active=true", admin);
      expect(liveList.json().subjects.map((x: Json) => x.id)).not.toContain(target);
    });

    it("an archived subject keeps its code taken, and cannot be edited, given a teacher, or timetabled", async () => {
      const s = await scene();
      const staffId = await staff();
      const code = `ARK${++seq}`;
      const id = (await created("/subjects", { code, name: "AR code subject" }, "subject")).id as string;
      const bystander = await subject("ARX");
      const slot = (await created("/timetable-slots", { class_id: s.classId, subject_id: bystander, day_of_week: 3, starts_at: "09:00", ends_at: "09:40" }, "slot")).id as string;
      expect((await call("POST", `/subjects/${id}/archive`, admin)).statusCode).toBe(200);

      const sameCode = await call("POST", "/subjects", admin, { code: ` ${code.toLowerCase()} `, name: "AR clash" });
      expect(sameCode.statusCode, sameCode.body).toBe(409);
      const edit = await call("PATCH", `/subjects/${id}`, admin, { name: "Renamed" });
      expect(edit.statusCode, edit.body).toBe(400);
      const assign = await call("POST", "/teaching-assignments", admin, { staff_member_id: staffId, class_id: s.classId, subject_id: id });
      expect(assign.statusCode, assign.body).toBe(400);
      const period = await call("POST", "/timetable-slots", admin, { class_id: s.classId, subject_id: id, day_of_week: 4, starts_at: "08:00", ends_at: "08:40" });
      expect(period.statusCode, period.body).toBe(400);
      const move = await call("PATCH", `/timetable-slots/${slot}`, admin, { subject_id: id });
      expect(move.statusCode, move.body).toBe(400);
      expect((await ctx.pool.query(`SELECT subject_id FROM timetable_slots WHERE id = $1`, [slot])).rows[0].subject_id).toBe(bystander);
      expect((await ctx.pool.query(`SELECT count(*)::int AS n FROM teaching_assignments WHERE subject_id = $1`, [id])).rows[0].n).toBe(0);
    });

    it("a subject that is already archived is refused (400), with no second audit event", async () => {
      const id = await subject();
      expect((await call("POST", `/subjects/${id}/archive`, admin)).statusCode).toBe(200);
      const again = await call("POST", `/subjects/${id}/archive`, admin);
      expect(again.statusCode, again.body).toBe(400);
      expect(again.json().error.message).toBe("Subject is already archived");
      expect(await auditCount("academics.subject.archived", "subjectId", id)).toBe(1);
    });

    it("a teacher no longer sees an archived subject of their class (their read scope follows the active assignments)", async () => {
      const s = await scene();
      const target = await subject("ARR");
      const mine = (await created("/staff", { full_name: "AR linked teacher", classification: "teacher", userId: ids.teacherA }, "staff")).id as string;
      const stays = await subject("ARY");
      await created("/teaching-assignments", { staff_member_id: mine, class_id: s.classId, subject_id: target }, "assignment");
      await created("/teaching-assignments", { staff_member_id: mine, class_id: s.classId, subject_id: stays }, "assignment");
      const before = await call("GET", "/subjects", teacher);
      expect(before.statusCode, before.body).toBe(200);
      expect(before.json().subjects.map((x: Json) => x.id).sort()).toEqual([target, stays].sort());
      expect((await call("POST", `/subjects/${target}/archive`, admin)).statusCode).toBe(200);
      const after = await call("GET", "/subjects", teacher);
      expect(after.statusCode, after.body).toBe(200);
      expect(after.json().subjects.map((x: Json) => x.id)).toEqual([stays]);
    });

    it("a repeat with the same Idempotency-Key replays the answer; two at once: one 200 and one 400", async () => {
      const id = await subject();
      const key = `arch-subject-${id}`;
      const first = await call("POST", `/subjects/${id}/archive`, admin, undefined, key);
      expect(first.statusCode, first.body).toBe(200);
      const second = await call("POST", `/subjects/${id}/archive`, admin, undefined, key);
      expect(second.statusCode, second.body).toBe(200);
      expect(second.headers["idempotent-replayed"]).toBe("true");
      expect(await auditCount("academics.subject.archived", "subjectId", id)).toBe(1);

      const racing = await subject();
      const [a, b] = await Promise.all([call("POST", `/subjects/${racing}/archive`, admin), call("POST", `/subjects/${racing}/archive`, admin)]);
      expect([a.statusCode, b.statusCode].sort()).toEqual([200, 400]);
      expect(await auditCount("academics.subject.archived", "subjectId", racing)).toBe(1);
    });
  });

  // ────────────────────────────────────────────────────────────────── classes
  describe("POST /classes/:classId/restore", () => {
    async function archivedClass(): Promise<{ s: Awaited<ReturnType<typeof scene>>; name: string }> {
      const s = await scene();
      const name = `AR class ${seq}`;
      expect((await call("POST", `/classes/${s.classId}/archive`, admin)).statusCode).toBe(200);
      return { s, name };
    }

    it("refuses a teacher and a parent and leaves the class archived", async () => {
      const { s } = await archivedClass();
      for (const token of [teacher, parent]) {
        const res = await call("POST", `/classes/${s.classId}/restore`, token);
        expect(res.statusCode, res.body).toBe(403);
      }
      expect((await ctx.pool.query(`SELECT active FROM classes WHERE id = $1`, [s.classId])).rows[0].active).toBe(false);
      expect(await auditCount("academics.class.restored", "classId", s.classId)).toBe(0);
    });

    it("answers 404 for an unknown class, 400 for an id that is not a uuid, 404 for another school's archived class (left archived)", async () => {
      expect((await call("POST", `/classes/00000000-0000-4000-8000-0000000000cc/restore`, admin)).statusCode).toBe(404);
      expect((await call("POST", `/classes/nope/restore`, admin)).statusCode).toBe(400);
      const yearB = (await ctx.pool.query(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, 'B year 2', '2060-01-01', '2060-12-31') RETURNING id`, [ids.tenantB])).rows[0].id as string;
      const classB = (
        await ctx.pool.query(`INSERT INTO classes (tenant_id, academic_year_id, name, active, archived_at) VALUES ($1, $2, 'B class', false, now()) RETURNING id`, [ids.tenantB, yearB])
      ).rows[0].id as string;
      const res = await call("POST", `/classes/${classB}/restore`, admin);
      expect(res.statusCode, res.body).toBe(404);
      expect((await ctx.pool.query(`SELECT active FROM classes WHERE id = $1`, [classB])).rows[0].active).toBe(false);
    });

    it("a class that is not archived is refused (400), unchanged and not audited", async () => {
      const s = await scene();
      const res = await call("POST", `/classes/${s.classId}/restore`, admin);
      expect(res.statusCode, res.body).toBe(400);
      expect(res.json().error.message).toBe("Class is not archived");
      expect(await auditCount("academics.class.restored", "classId", s.classId)).toBe(0);
    });

    it("brings the class back as the class row only: lists, edits and audit work again; assignments and memberships stay ended; its name stays taken", async () => {
      const s = await scene();
      const learnerId = await learnerIn(s.classId);
      const sub = await subject();
      const staffId = await staff();
      await created("/teaching-assignments", { staff_member_id: staffId, class_id: s.classId, subject_id: sub }, "assignment");
      const slot = (await created("/timetable-slots", { class_id: s.classId, subject_id: sub, day_of_week: 1, starts_at: "08:00", ends_at: "08:40" }, "slot")).id as string;
      // the learner leaves the class (the archive refuses while one is in it), the period is dropped so the assignment can end with the class
      const membership = (await ctx.pool.query(`SELECT id FROM class_memberships WHERE class_id = $1 AND learner_id = $2`, [s.classId, learnerId])).rows[0].id as string;
      expect((await call("POST", `/class-memberships/${membership}/archive`, admin, {})).statusCode).toBe(200);
      expect((await call("POST", `/timetable-slots/${slot}/archive`, admin)).statusCode).toBe(200);
      const archived = await call("POST", `/classes/${s.classId}/archive`, admin);
      expect(archived.statusCode, archived.body).toBe(200);
      const name = archived.json().school_class.name as string;
      // while it is archived the name is still taken, so nobody can make a second class of that name: the restore below can never clash (409 at the creation, not a 500 at the restore)
      const takenWhileArchived = await call("POST", "/classes", admin, { academic_year_id: s.yearId, name, form_level: 1 });
      expect(takenWhileArchived.statusCode, takenWhileArchived.body).toBe(409);

      const res = await call("POST", `/classes/${s.classId}/restore`, admin);
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().school_class.active).toBe(true);
      expect(res.json().school_class.archived_at).toBeNull();
      expect(res.json().school_class.name).toBe(name);

      const live = await call("GET", `/classes?academicYearId=${s.yearId}&active=true`, admin);
      expect(live.json().classes.map((c: Json) => c.id)).toEqual([s.classId]);
      const gone = await call("GET", `/classes?academicYearId=${s.yearId}&active=false`, admin);
      expect(gone.json().classes).toEqual([]);

      // what archiving ended stays ended
      expect((await ctx.pool.query(`SELECT count(*)::int AS n FROM teaching_assignments WHERE class_id = $1 AND active = true`, [s.classId])).rows[0].n).toBe(0);
      expect((await ctx.pool.query(`SELECT count(*)::int AS n FROM class_memberships WHERE class_id = $1 AND active = true`, [s.classId])).rows[0].n).toBe(0);

      // it can be edited, given learners and archived again; the name was never free, so a new class of that name still clashes
      expect((await call("PATCH", `/classes/${s.classId}`, admin, { room: "Restored room" })).statusCode).toBe(200);
      const placed = await call("POST", "/class-memberships", admin, { learner_id: learnerId, class_id: s.classId });
      expect(placed.statusCode, placed.body).toBe(201);
      const clash = await call("POST", "/classes", admin, { academic_year_id: s.yearId, name, form_level: 1 });
      expect(clash.statusCode, clash.body).toBe(409);

      expect(await auditCount("academics.class.restored", "classId", s.classId)).toBe(1);
      expect(await auditDetail("academics.class.restored", "classId", s.classId)).toEqual({ classId: s.classId });
    });

    it("restoring twice: the second is refused (400); archive, restore and archive again all work", async () => {
      const { s } = await archivedClass();
      expect((await call("POST", `/classes/${s.classId}/restore`, admin)).statusCode).toBe(200);
      const again = await call("POST", `/classes/${s.classId}/restore`, admin);
      expect(again.statusCode, again.body).toBe(400);
      expect((await call("POST", `/classes/${s.classId}/archive`, admin)).statusCode).toBe(200);
      expect((await call("POST", `/classes/${s.classId}/restore`, admin)).statusCode).toBe(200);
      expect(await auditCount("academics.class.restored", "classId", s.classId)).toBe(2);
    });

    it("a repeat with the same Idempotency-Key replays the answer; two at once: one 200 and one 400", async () => {
      const { s } = await archivedClass();
      const key = `restore-class-${s.classId}`;
      const first = await call("POST", `/classes/${s.classId}/restore`, admin, undefined, key);
      expect(first.statusCode, first.body).toBe(200);
      const second = await call("POST", `/classes/${s.classId}/restore`, admin, undefined, key);
      expect(second.statusCode, second.body).toBe(200);
      expect(second.headers["idempotent-replayed"]).toBe("true");
      expect(await auditCount("academics.class.restored", "classId", s.classId)).toBe(1);

      const { s: racing } = await archivedClass();
      const [a, b] = await Promise.all([call("POST", `/classes/${racing.classId}/restore`, admin), call("POST", `/classes/${racing.classId}/restore`, admin)]);
      expect([a.statusCode, b.statusCode].sort()).toEqual([200, 400]);
      expect(await auditCount("academics.class.restored", "classId", racing.classId)).toBe(1);
    });
  });
});
