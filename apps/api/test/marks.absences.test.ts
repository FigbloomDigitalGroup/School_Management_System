import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";
import { createTestApp } from "./support.js";

/**
 * W2.14 — Absent or excused marks (apps/api/docs/EXAM-ABSENCES.md, migration 141).
 * Negative authorization and validation tests first, then draft lifecycle, OD-1 published lock
 * and corrections, family + learner reads, class mean exclusion, and report-card exclusion.
 */
const PASSWORD = "correct-horse-battery";

describe("absent or excused marks (W2.14)", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  const spec = loadSpec();
  let adminToken: string;
  let teacherToken: string;
  let parentToken: string;
  let otherParentToken: string;
  let studentToken: string;
  let adminBToken: string;

  let yearId: string;
  let termId: string;
  let classId: string;
  let subjectMath: string;
  let subjectEng: string;
  let learner1: string;
  let learner2: string;
  let learner3: string;
  let learner4: string;
  let learner5: string;

  const A = () => ctx.ids.tenantA;
  const B = () => ctx.ids.tenantB;
  const owner = async (sql: string, p: unknown[] = []) => (await ctx.pool.query(sql, p)).rows;

  async function login(body: Record<string, unknown>): Promise<string> {
    const r = await ctx.app.inject({
      method: "POST",
      url: body.email ? "/v1/auth/login/email" : "/v1/auth/login/login-id",
      payload: body,
    });
    expect(r.statusCode, JSON.stringify(r.json())).toBe(200);
    return r.json().token as string;
  }

  const call = (
    method: "GET" | "POST" | "PATCH",
    url: string,
    token: string,
    payload?: unknown,
    tenant = A(),
    key?: string,
  ) =>
    ctx.app.inject({
      method,
      url,
      headers: {
        authorization: `Bearer ${token}`,
        "x-tenant-id": tenant,
        ...(key ? { "idempotency-key": key } : {}),
      },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });

  function conforms(method: "GET" | "POST", specPath: string, status: number, body: unknown) {
    const schema = responseSchema(spec, method, specPath, status);
    expect(typeof schema, `${method} ${specPath} ${status}`).toBe("object");
    const errs = validate(spec, schema, body);
    expect(errs, `${method} ${specPath} ${status}: ${errs.join("; ")}`).toEqual([]);
  }

  async function makeLearner(name: string): Promise<string> {
    const id = (
      await owner(
        `INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`,
        [A(), "ABS-" + randomUUID().slice(0, 8), name],
      )
    )[0].id as string;
    await owner(
      `INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id, active) VALUES ($1, $2, $3, $4, true)`,
      [A(), id, classId, yearId],
    );
    return id;
  }

  async function makeParent(learnerId: string, loginId: string): Promise<string> {
    const gId = (
      await owner(
        `INSERT INTO guardians (tenant_id, full_name, phone) VALUES ($1, 'Parent', '0712345678') RETURNING id`,
        [A()],
      )
    )[0].id as string;
    await owner(
      `INSERT INTO guardian_links (tenant_id, guardian_id, learner_id, relationship, is_primary_payer) VALUES ($1, $2, $3, 'mother', true)`,
      [A(), gId, learnerId],
    );
    const userId = randomUUID();
    const hash = (await owner(`SELECT password_hash AS h FROM users WHERE id = $1`, [ctx.ids.adminA]))[0].h as string;
    await owner(
      `INSERT INTO users (id, email, password_hash, full_name, status) VALUES ($1, NULL, $2, 'Parent User', 'active')`,
      [userId, hash],
    );
    await owner(
      `INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'parent', $3)`,
      [userId, A(), loginId],
    );
    const inv = (
      await owner(
        `INSERT INTO guardian_invitations (tenant_id, guardian_id, learner_id, contact_method, contact_value, token_hash, status, expires_at,
                                           accepted_at, accepted_by, contact_verification, closed_at)
         VALUES ($1, $2, $3, 'sms', '0712345678', $4, 'accepted', now() + interval '1 day', now(), $5, 'token_and_contact_echo', now()) RETURNING id`,
        [A(), gId, learnerId, createHash("sha256").update(randomBytes(16)).digest("hex"), userId],
      )
    )[0].id as string;
    await owner(
      `INSERT INTO guardian_accounts (tenant_id, guardian_id, user_id, invitation_id) VALUES ($1, $2, $3, $4)`,
      [A(), gId, userId, inv],
    );
    return login({ tenantId: A(), loginId, password: PASSWORD });
  }

  async function makeStudentLogin(learnerId: string): Promise<string> {
    const created = await call("POST", `/v1/tenants/${A()}/learners/${learnerId}/student-account`, adminToken, {});
    expect(created.statusCode, JSON.stringify(created.json())).toBe(201);
    const { login_id, one_time_password } = created.json().account as { login_id: string; one_time_password: string };
    const first = await login({ tenantId: A(), loginId: login_id, password: one_time_password });
    const changed = await call(
      "POST",
      "/v1/auth/password/change",
      first,
      { currentPassword: one_time_password, newPassword: "student-new-pass9" },
      A(),
    );
    expect(changed.statusCode, JSON.stringify(changed.json())).toBe(200);
    return login({ tenantId: A(), loginId: login_id, password: "student-new-pass9" });
  }

  beforeAll(async () => {
    ctx = await createTestApp();
    adminToken = await login({ email: "admin-a@example.com", password: PASSWORD });
    teacherToken = await login({ tenantId: A(), loginId: "TC-0001", password: PASSWORD });
    adminBToken = await login({ tenantId: B(), loginId: "TC-0001", password: PASSWORD });

    const yRes = await call(
      "POST",
      `/v1/tenants/${A()}/academic-years`,
      adminToken,
      { label: "2026", starts_on: "2020-01-01", ends_on: "2035-12-31", is_current: true },
      A(),
      "w214-year-1",
    );
    expect(yRes.statusCode).toBe(201);
    yearId = yRes.json().academic_year.id as string;

    const tRes = await call(
      "POST",
      `/v1/tenants/${A()}/academic-terms`,
      adminToken,
      { academic_year_id: yearId, index: 1, label: "Term 1, 2026", starts_on: "2020-01-01", ends_on: "2035-12-31", is_current: true },
      A(),
      "w214-term-1",
    );
    expect(tRes.statusCode).toBe(201);
    termId = tRes.json().term.id as string;

    const cRes = await call(
      "POST",
      `/v1/tenants/${A()}/classes`,
      adminToken,
      { academic_year_id: yearId, name: "Form 2 North", form_level: 2 },
      A(),
      "w214-class-1",
    );
    expect(cRes.statusCode).toBe(201);
    classId = cRes.json().school_class.id as string;

    const s1 = await call("POST", `/v1/tenants/${A()}/subjects`, adminToken, { code: "MAT", name: "Mathematics" }, A(), "w214-sub-1");
    expect(s1.statusCode).toBe(201);
    subjectMath = s1.json().subject.id as string;

    const s2 = await call("POST", `/v1/tenants/${A()}/subjects`, adminToken, { code: "ENG", name: "English" }, A(), "w214-sub-2");
    expect(s2.statusCode).toBe(201);
    subjectEng = s2.json().subject.id as string;

    // Link teacher-a to a staff record teaching ONLY Mathematics in Form 2 North.
    const staffId = (
      await owner(
        `INSERT INTO staff_members (tenant_id, user_id, full_name, classification)
         VALUES ($1, $2, 'Teacher A', 'teacher') RETURNING id`,
        [A(), ctx.ids.teacherA],
      )
    )[0].id as string;
    await owner(
      `INSERT INTO teaching_assignments (tenant_id, staff_member_id, class_id, subject_id, active)
       VALUES ($1, $2, $3, $4, true)`,
      [A(), staffId, classId, subjectMath],
    );

    learner1 = await makeLearner("Amina One");
    learner2 = await makeLearner("Brian Two");
    learner3 = await makeLearner("Clara Three");
    learner4 = await makeLearner("David Four");
    learner5 = await makeLearner("Eva Five");

    parentToken = await makeParent(learner1, "PT-2141");
    otherParentToken = await makeParent(learner2, "PT-2142");
    studentToken = await makeStudentLogin(learner1);
  }, 120_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  async function makeAssessment(subjectId: string, title: string): Promise<string> {
    const r = await call(
      "POST",
      `/v1/tenants/${A()}/assessments`,
      adminToken,
      { class_id: classId, subject_id: subjectId, term_id: termId, title, kind: "exam", max_score: 100 },
    );
    expect(r.statusCode, JSON.stringify(r.json())).toBe(201);
    return r.json().assessment.id as string;
  }

  describe("negative authorization & validation", () => {
    it("refuses parents, students, cross-tenant admins and wrong-subject teachers from writing an absence mark", async () => {
      const engPaper = await makeAssessment(subjectEng, "Auth Test Exam");

      // Parent cannot write marks
      const byParent = await call("POST", `/v1/tenants/${A()}/assessments/${engPaper}/marks`, parentToken, {
        learner_id: learner1,
        absence: "missed",
      });
      expect(byParent.statusCode).toBe(403);

      // Student cannot write marks
      const byStudent = await call("POST", `/v1/tenants/${A()}/assessments/${engPaper}/marks`, studentToken, {
        learner_id: learner1,
        absence: "excused",
      });
      expect(byStudent.statusCode).toBe(403);

      // Teacher who teaches Math (not English) in the same class cannot write English absence marks
      const byWrongTeacher = await call("POST", `/v1/tenants/${A()}/assessments/${engPaper}/marks`, teacherToken, {
        learner_id: learner1,
        absence: "missed",
      });
      expect(byWrongTeacher.statusCode).toBe(403);

      // Cross-tenant admin cannot write marks into tenant A
      const byOtherTenant = await call("POST", `/v1/tenants/${A()}/assessments/${engPaper}/marks`, adminBToken, {
        learner_id: learner1,
        absence: "missed",
      }, B());
      expect(byOtherTenant.statusCode).toBe(403);
    });

    it("refuses invalid score/absence combinations and grades on absence marks", async () => {
      const paper = await makeAssessment(subjectMath, "Validation Exam");

      // Neither score nor absence
      const neither = await call("POST", `/v1/tenants/${A()}/assessments/${paper}/marks`, teacherToken, {
        learner_id: learner1,
      });
      expect(neither.statusCode).toBe(400);

      // Both score and absence
      const both = await call("POST", `/v1/tenants/${A()}/assessments/${paper}/marks`, teacherToken, {
        learner_id: learner1,
        score: 50,
        absence: "missed",
      });
      expect(both.statusCode).toBe(400);

      // Absence with a grade
      const withGrade = await call("POST", `/v1/tenants/${A()}/assessments/${paper}/marks`, teacherToken, {
        learner_id: learner1,
        absence: "excused",
        grade: "E",
      });
      expect(withGrade.statusCode).toBe(400);

      // Unknown absence value
      const badEnum = await call("POST", `/v1/tenants/${A()}/assessments/${paper}/marks`, teacherToken, {
        learner_id: learner1,
        absence: "sick",
      });
      expect(badEnum.statusCode).toBe(400);
    });

    it("hides draft absences from parents and students, and hides another child's published absences", async () => {
      const draftPaper = await makeAssessment(subjectMath, "Draft Absence Exam");
      const m = await call("POST", `/v1/tenants/${A()}/assessments/${draftPaper}/marks`, teacherToken, {
        learner_id: learner1,
        absence: "missed",
      });
      expect(m.statusCode, JSON.stringify(m.json())).toBe(201);

      const parentDraft = await call("GET", `/v1/tenants/${A()}/me/children/${learner1}/results`, parentToken);
      expect(parentDraft.statusCode).toBe(200);
      expect(parentDraft.json().marks.some((x: { assessment_id: string }) => x.assessment_id === draftPaper)).toBe(false);

      const studentDraft = await call("GET", `/v1/tenants/${A()}/me/children/${learner1}/results`, studentToken);
      expect(studentDraft.statusCode).toBe(200);
      expect(studentDraft.json().marks.some((x: { assessment_id: string }) => x.assessment_id === draftPaper)).toBe(false);

      // Another parent gets 404 for learner1
      const otherParent = await call("GET", `/v1/tenants/${A()}/me/children/${learner1}/results`, otherParentToken);
      expect(otherParent.statusCode).toBe(404);
    });
  });

  describe("draft lifecycle, published lock, corrections, family reads and averages", () => {
    it("supports draft absence -> score -> excused transitions with optimistic concurrency", async () => {
      const paper = await makeAssessment(subjectMath, "Transitions Exam");

      const created = await call("POST", `/v1/tenants/${A()}/assessments/${paper}/marks`, teacherToken, {
        learner_id: learner1,
        absence: "missed",
      });
      expect(created.statusCode).toBe(201);
      conforms("POST", "/v1/tenants/{tenantId}/assessments/{assessmentId}/marks", 201, created.json());
      expect(created.json().mark).toMatchObject({ score: null, absence: "missed", grade: null, row_version: 1 });

      // Stale version fails 409
      const stale = await call("POST", `/v1/tenants/${A()}/assessments/${paper}/marks`, teacherToken, {
        learner_id: learner1,
        absence: "excused",
        row_version: 99,
      });
      expect(stale.statusCode).toBe(409);

      // Absence -> numeric score clears absence
      const scored = await call("POST", `/v1/tenants/${A()}/assessments/${paper}/marks`, teacherToken, {
        learner_id: learner1,
        score: 78,
        grade: "A-",
        row_version: 1,
      });
      expect(scored.statusCode).toBe(200);
      expect(scored.json().mark).toMatchObject({ score: "78", absence: null, grade: "A-", row_version: 2 });

      // Numeric score -> excused clears score and grade
      const excused = await call("POST", `/v1/tenants/${A()}/assessments/${paper}/marks`, teacherToken, {
        learner_id: learner1,
        score: null,
        absence: "excused",
        row_version: 2,
      });
      expect(excused.statusCode).toBe(200);
      expect(excused.json().mark).toMatchObject({ score: null, absence: "excused", grade: null, row_version: 3 });

      const list = await call("GET", `/v1/tenants/${A()}/assessments/${paper}/marks`, teacherToken);
      expect(list.statusCode).toBe(200);
      conforms("GET", "/v1/tenants/{tenantId}/assessments/{assessmentId}/marks", 200, list.json());
      expect(list.json().marks[0]).toMatchObject({ learner_id: learner1, score: null, absence: "excused", grade: null });
    });

    it("excludes absences from class_mean and report cards, exposes them to parent & student, and locks them on publish (OD-1)", async () => {
      const mathPaper = await makeAssessment(subjectMath, "End of Term 1");
      const engPaper = await makeAssessment(subjectEng, "End of Term 1");

      // Math: learner1 missed, learner2 & learner3 scored (only 2 scored -> class_mean MUST be null even though 3 rows exist!)
      await call("POST", `/v1/tenants/${A()}/assessments/${mathPaper}/marks`, adminToken, { learner_id: learner1, absence: "missed" });
      await call("POST", `/v1/tenants/${A()}/assessments/${mathPaper}/marks`, adminToken, { learner_id: learner2, score: 80 });
      await call("POST", `/v1/tenants/${A()}/assessments/${mathPaper}/marks`, adminToken, { learner_id: learner3, score: 60 });

      // English: learner1 scored 90, learner2 excused, learner3 scored 70, learner4 scored 80 (3 scored -> class_mean = 80.00, excused NOT counted as 0!)
      await call("POST", `/v1/tenants/${A()}/assessments/${engPaper}/marks`, adminToken, { learner_id: learner1, score: 90, grade: "A" });
      await call("POST", `/v1/tenants/${A()}/assessments/${engPaper}/marks`, adminToken, { learner_id: learner2, absence: "excused" });
      await call("POST", `/v1/tenants/${A()}/assessments/${engPaper}/marks`, adminToken, { learner_id: learner3, score: 70 });
      await call("POST", `/v1/tenants/${A()}/assessments/${engPaper}/marks`, adminToken, { learner_id: learner4, score: 80 });

      expect((await call("POST", `/v1/tenants/${A()}/assessments/${mathPaper}/publish`, adminToken)).statusCode).toBe(200);
      expect((await call("POST", `/v1/tenants/${A()}/assessments/${engPaper}/publish`, adminToken)).statusCode).toBe(200);

      // Parent reads learner1 results: Math is missed (score null, class_mean null), English is 90 (class_mean 80.00, excluding learner2's excused)
      const parentRes = await call("GET", `/v1/tenants/${A()}/me/children/${learner1}/results?termId=${termId}`, parentToken);
      expect(parentRes.statusCode).toBe(200);
      conforms("GET", "/v1/tenants/{tenantId}/me/children/{learnerId}/results", 200, parentRes.json());
      const pMarks = parentRes.json().marks as Array<{ assessment_id: string; score: string | null; absence: string | null; class_mean: string | null }>;
      expect(pMarks.find((x) => x.assessment_id === mathPaper)).toMatchObject({ score: null, absence: "missed", class_mean: null });
      expect(pMarks.find((x) => x.assessment_id === engPaper)).toMatchObject({ score: "90", absence: null, class_mean: "80.00" });

      // Student reads own results: exact same view
      const studentRes = await call("GET", `/v1/tenants/${A()}/me/children/${learner1}/results?termId=${termId}`, studentToken);
      expect(studentRes.statusCode).toBe(200);
      conforms("GET", "/v1/tenants/{tenantId}/me/children/{learnerId}/results", 200, studentRes.json());
      const sMarks = studentRes.json().marks as Array<{ assessment_id: string; score: string | null; absence: string | null; class_mean: string | null }>;
      expect(sMarks.find((x) => x.assessment_id === mathPaper)).toMatchObject({ score: null, absence: "missed", class_mean: null });
      expect(sMarks.find((x) => x.assessment_id === engPaper)).toMatchObject({ score: "90", absence: null, class_mean: "80.00" });

      // Other parent reads learner2: Math has only 2 scored marks (even though 3 mark_entries exist), so class_mean MUST be null!
      const otherParentRes = await call("GET", `/v1/tenants/${A()}/me/children/${learner2}/results?termId=${termId}`, otherParentToken);
      expect(otherParentRes.statusCode).toBe(200);
      const oMarks = otherParentRes.json().marks as Array<{ assessment_id: string; score: string | null; absence: string | null; class_mean: string | null }>;
      expect(oMarks.find((x) => x.assessment_id === mathPaper)).toMatchObject({ score: "80", absence: null, class_mean: null });
      expect(oMarks.find((x) => x.assessment_id === engPaper)).toMatchObject({ score: null, absence: "excused", class_mean: null });

      // Report card excludes absent/excused rows from sum, count and average
      const rc = await call("POST", `/v1/tenants/${A()}/report-cards`, adminToken, { term_id: termId, class_id: classId });
      expect(rc.statusCode).toBe(201);
      const rcLearners = rc.json().report_card.figures.learners as Array<{ learner_id: string; sum: string; count: number; average: string }>;
      expect(rcLearners.find((l) => l.learner_id === learner1)).toMatchObject({ sum: "90", count: 1, average: "90.00" });
      expect(rcLearners.find((l) => l.learner_id === learner2)).toMatchObject({ sum: "80", count: 1, average: "80.00" });

      // Published absence mark is locked: ordinary POST /marks is refused with 409
      const directEdit = await call("POST", `/v1/tenants/${A()}/assessments/${mathPaper}/marks`, adminToken, {
        learner_id: learner1,
        score: 75,
        row_version: 1,
      });
      expect(directEdit.statusCode).toBe(409);

      // Teacher without academics.write cannot record a correction
      const teacherCorr = await call("POST", `/v1/tenants/${A()}/assessments/${mathPaper}/mark-corrections`, teacherToken, {
        learner_id: learner1,
        score: 75,
        reason: "Learner sat makeup paper",
        row_version: 1,
      });
      expect(teacherCorr.statusCode).toBe(403);

      // No-op correction (missed -> missed) is refused 400
      const noopCorr = await call("POST", `/v1/tenants/${A()}/assessments/${mathPaper}/mark-corrections`, adminToken, {
        learner_id: learner1,
        absence: "missed",
        reason: "No actual change here",
        row_version: 1,
      });
      expect(noopCorr.statusCode).toBe(400);

      // Correction: missed -> excused
      const c1 = await call("POST", `/v1/tenants/${A()}/assessments/${mathPaper}/mark-corrections`, adminToken, {
        learner_id: learner1,
        absence: "excused",
        reason: "Doctor note received by office",
        row_version: 1,
      });
      expect(c1.statusCode, JSON.stringify(c1.json())).toBe(201);
      conforms("POST", "/v1/tenants/{tenantId}/assessments/{assessmentId}/mark-corrections", 201, c1.json());
      expect(c1.json().correction).toMatchObject({
        previous_score: null,
        previous_absence: "missed",
        new_score: null,
        new_absence: "excused",
        resulting_row_version: 2,
      });
      expect(c1.json().mark).toMatchObject({ score: null, absence: "excused", row_version: 2 });

      // Correction: excused -> numeric score
      const c2 = await call("POST", `/v1/tenants/${A()}/assessments/${mathPaper}/mark-corrections`, adminToken, {
        learner_id: learner1,
        score: 85,
        grade: "A",
        reason: "Makeup exam marked and verified",
        row_version: 2,
      });
      expect(c2.statusCode, JSON.stringify(c2.json())).toBe(201);
      expect(c2.json().correction).toMatchObject({
        previous_score: null,
        previous_absence: "excused",
        new_score: "85",
        new_absence: null,
        new_grade: "A",
        resulting_row_version: 3,
      });
      expect(c2.json().mark).toMatchObject({ score: "85", absence: null, grade: "A", row_version: 3 });

      // Correction: numeric score -> excused (clears score & grade)
      const c3 = await call("POST", `/v1/tenants/${A()}/assessments/${mathPaper}/mark-corrections`, adminToken, {
        learner_id: learner1,
        absence: "excused",
        reason: "Paper entered against wrong learner",
        row_version: 3,
      });
      expect(c3.statusCode, JSON.stringify(c3.json())).toBe(201);
      expect(c3.json().correction).toMatchObject({
        previous_score: "85",
        previous_grade: "A",
        previous_absence: null,
        new_score: null,
        new_grade: null,
        new_absence: "excused",
        resulting_row_version: 4,
      });

      // Correction adding a first absence mark for learner5 (row_version 0)
      const c4 = await call("POST", `/v1/tenants/${A()}/assessments/${mathPaper}/mark-corrections`, adminToken, {
        learner_id: learner5,
        absence: "missed",
        reason: "Learner was absent on exam day",
        row_version: 0,
      });
      expect(c4.statusCode, JSON.stringify(c4.json())).toBe(201);
      expect(c4.json().mark).toMatchObject({ learner_id: learner5, score: null, absence: "missed", row_version: 1 });

      const listedCorr = await call("GET", `/v1/tenants/${A()}/assessments/${mathPaper}/mark-corrections`, adminToken);
      expect(listedCorr.statusCode).toBe(200);
      conforms("GET", "/v1/tenants/{tenantId}/assessments/{assessmentId}/mark-corrections", 200, listedCorr.json());
    });
  });
});
