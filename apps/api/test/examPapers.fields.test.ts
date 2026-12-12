import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ATTEMPT_GRACE_SECONDS, attemptDeadline, windowState } from "../src/modules/academics/examWindow.js";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";
import { createTestApp } from "./support.js";

/**
 * W2.12 (migration 156, apps/api/docs/EXAM-PAPERS.md "W2.12 and W2.13"): the optional fields of an online exam paper (kind, mode,
 * instructions, typed body, the window, the time allowed, the link to an assessment) and where they are enforced on a learner's
 * attempt. Negative authorisation first; then each rule; then the cross-school checks; then the pure window rules.
 */
const PASSWORD = "correct-horse-battery";
const OWN_PW = "my-own-passw0rd-1";

type Ctx = Awaited<ReturnType<typeof createTestApp>>;
const QUESTIONS = [
  { id: "q1", prompt: "Capital of Kenya?", kind: "mcq", options: ["Nairobi", "Mombasa"], correct_answer: "Nairobi", points: 2 },
  { id: "q2", prompt: "The sun is a star.", kind: "true_false", correct_answer: "true", points: 1 },
];
const inMs = (ms: number) => new Date(Date.now() + ms).toISOString();
const HOUR = 3_600_000;

describe("online exam paper fields (W2.12)", () => {
  let ctx: Ctx;
  const spec = loadSpec();
  const A = () => ctx.ids.tenantA;
  const B = () => ctx.ids.tenantB;
  const owner = async (sql: string, p: unknown[] = []) => (await ctx.pool.query(sql, p)).rows;
  const t = (path: string, tenant = A()) => `/v1/tenants/${tenant}${path}`;
  const call = (method: "GET" | "POST" | "PUT" | "PATCH", url: string, token: string | undefined, payload?: unknown, tenant: string | null = A()) =>
    ctx.app.inject({
      method,
      url,
      headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(tenant ? { "x-tenant-id": tenant } : {}) },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  function conforms(method: string, specPath: string, status: number, body: unknown) {
    const schema = responseSchema(spec, method, specPath, status);
    expect(typeof schema, `${method} ${specPath} ${status}`).toBe("object");
    const errs = validate(spec, schema, body);
    expect(errs, `${specPath} ${status}: ${errs.join("; ")}`).toEqual([]);
  }
  async function login(body: Record<string, unknown>): Promise<string> {
    const r = await ctx.app.inject({ method: "POST", url: body.email ? "/v1/auth/login/email" : "/v1/auth/login/login-id", payload: body });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().token as string;
  }

  let admin: string;
  let teacher: string; // TC-0001: teaches maths in 1A only
  let outsider: string; // a teacher who teaches nothing
  let parent: string;
  let adminB: string;
  let year: string;
  let termNow: string;
  let termOld: string;
  let class1A: string;
  let class2B: string;
  let maths: string;
  let english: string;
  let sitter: { token: string; learnerId: string };

  async function newLearner(tenant: string, name: string, cls?: string): Promise<string> {
    const id = (await owner(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'male') RETURNING id`, [tenant, "W" + randomUUID().slice(0, 8), name]))[0].id as string;
    if (cls) await owner(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4)`, [tenant, id, cls, year]);
    return id;
  }
  async function member(tenant: string, role: string, loginId: string, name: string): Promise<string> {
    const userId = randomUUID();
    const hash = (await owner(`SELECT password_hash AS h FROM users WHERE id = $1`, [ctx.ids.adminA]))[0].h as string;
    await owner(`INSERT INTO users (id, email, password_hash, full_name, status) VALUES ($1, NULL, $2, $3, 'active')`, [userId, hash, name]);
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, $3, $4)`, [userId, tenant, role, loginId]);
    return userId;
  }
  async function signedIn(learnerId: string): Promise<string> {
    const made = await call("POST", t(`/learners/${learnerId}/student-account`), admin);
    expect(made.statusCode, made.body).toBe(201);
    const acct = made.json().account as { login_id: string; one_time_password: string };
    const token = await login({ tenantId: A(), loginId: acct.login_id, password: acct.one_time_password });
    const ch = await call("POST", "/v1/auth/password/change", token, { currentPassword: acct.one_time_password, newPassword: OWN_PW }, null);
    expect(ch.statusCode, ch.body).toBe(200);
    return token;
  }
  const assessment = async (cls: string, subject: string, over: Record<string, unknown> = {}, tenant = A()): Promise<string> => {
    const row = { kind: "exam", status: "draft", term: termNow, ...over };
    return (await owner(
      `INSERT INTO assessments (tenant_id, class_id, subject_id, term_id, title, kind, max_score, status, published_at, archived_at)
       VALUES ($1, $2, $3, $4, 'Linked exam', $5, 100, $6, CASE WHEN $6 = 'draft' THEN NULL ELSE now() END, $7) RETURNING id`,
      [tenant, cls, subject, row.term, row.kind, row.status, over.archived_at ?? null],
    ))[0].id as string;
  };
  /** A paper made by the school administrator; returns its id. */
  async function makePaper(over: Record<string, unknown> = {}, token = admin): Promise<string> {
    const r = await call("POST", t("/online-exam-papers"), token, { class_id: class1A, subject_id: maths, title: "W2.12 paper", max_score: 3, questions: QUESTIONS, ...over });
    expect(r.statusCode, r.body).toBe(201);
    return r.json().paper.id as string;
  }
  async function publish(id: string) {
    const r = await call("POST", t(`/online-exam-papers/${id}/publish`), admin);
    expect(r.statusCode, r.body).toBe(200);
  }
  const refusalCode = (r: { json: () => any }) => r.json().error.details?.[0]?.code as string | undefined;

  beforeAll(async () => {
    ctx = await createTestApp();
    admin = await login({ email: "admin-a@example.com", password: PASSWORD });
    teacher = await login({ tenantId: A(), loginId: "TC-0001", password: PASSWORD });
    parent = await login({ tenantId: A(), loginId: "PT-0001", password: PASSWORD });
    await member(A(), "teacher", "TC-0888", "Teacher Outsider");
    await member(B(), "school_admin", "AD-0903", "Admin Bee");
    adminB = await login({ tenantId: B(), loginId: "AD-0903", password: PASSWORD });
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    year = (await owner(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, 'W212 year', $2, $3, true) RETURNING id`, [A(), day(-200), day(160)]))[0].id as string;
    termNow = (await owner(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on, is_current) VALUES ($1, $2, 2, 'Term 2', $3, $4, true) RETURNING id`, [A(), year, day(-60), day(30)]))[0].id as string;
    termOld = (await owner(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on, is_current) VALUES ($1, $2, 1, 'Term 1', $3, $4, false) RETURNING id`, [A(), year, day(-190), day(-70)]))[0].id as string;
    class1A = (await owner(`INSERT INTO classes (tenant_id, academic_year_id, name, form_level, stream) VALUES ($1, $2, 'W212 Form 1 A', 1, 'A') RETURNING id`, [A(), year]))[0].id as string;
    class2B = (await owner(`INSERT INTO classes (tenant_id, academic_year_id, name, form_level, stream) VALUES ($1, $2, 'W212 Form 2 B', 2, 'B') RETURNING id`, [A(), year]))[0].id as string;
    const sub = async (code: string, name: string) => {
      const r = await call("POST", t("/subjects"), admin, { code, name });
      expect(r.statusCode, r.body).toBe(201);
      return r.json().subject.id as string;
    };
    maths = await sub("W2M", "W212 Mathematics");
    english = await sub("W2E", "W212 English");
    const staff = await call("POST", t("/staff"), admin, { full_name: "Teacher Tia", classification: "teacher", userId: ctx.ids.teacherA });
    expect(staff.statusCode, staff.body).toBe(201);
    const ta = await call("POST", t("/teaching-assignments"), admin, { staff_member_id: staff.json().staff.id, class_id: class1A, subject_id: maths });
    expect(ta.statusCode, ta.body).toBe(201);
    outsider = await login({ tenantId: A(), loginId: "TC-0888", password: PASSWORD });
    const learnerId = await newLearner(A(), "W212 Sitter", class1A);
    sitter = { token: await signedIn(learnerId), learnerId };
  }, 180_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  describe("who may write or read the new fields", () => {
    it("a parent, a learner, an unassigned teacher, a teacher of another class and another school's administrator are refused; nothing is stored", async () => {
      const before = (await owner(`SELECT count(*)::int AS n FROM online_exam_papers WHERE tenant_id = $1`, [A()]))[0].n as number;
      const body = { class_id: class1A, subject_id: maths, title: "Refused", max_score: 5, mode: "read", body: "Typed", instructions: "x", kind: "assessment" };
      const mine = await makePaper();
      for (const [who, tenant] of [[parent, A()], [sitter.token, A()], [outsider, A()], [adminB, A()]] as const) {
        expect((await call("POST", t("/online-exam-papers", tenant), who, body, tenant)).statusCode).toBe(403);
        expect((await call("PATCH", t(`/online-exam-papers/${mine}`, tenant), who, { instructions: "mine now" }, tenant)).statusCode).toBe(403);
        expect((await call("GET", t(`/online-exam-papers/${mine}`, tenant), who, undefined, tenant)).statusCode).toBe(403);
      }
      // The teacher teaches maths in 1A: not English in 1A, not maths in 2B. The same 403 for a missing id.
      for (const other of [{ ...body, subject_id: english }, { ...body, class_id: class2B }]) {
        expect((await call("POST", t("/online-exam-papers"), teacher, other)).statusCode).toBe(403);
      }
      const englishPaper = await makePaper({ subject_id: english, title: "English paper" });
      expect((await call("GET", t(`/online-exam-papers/${englishPaper}`), teacher)).statusCode).toBe(403);
      expect((await call("PATCH", t(`/online-exam-papers/${englishPaper}`), teacher, { instructions: "no" })).statusCode).toBe(403);
      expect((await call("GET", t(`/online-exam-papers/${randomUUID()}`), teacher)).statusCode).toBe(403);
      expect((await owner(`SELECT count(*)::int AS n FROM online_exam_papers WHERE tenant_id = $1`, [A()]))[0].n).toBe(before + 2); // only the two this test made
      expect((await owner(`SELECT instructions FROM online_exam_papers WHERE id = $1`, [mine]))[0].instructions).toBe("");
    });

    it("the learner's paper detail is for a learner with a login only, and only for a published paper of their own class", async () => {
      const paper = await makePaper();
      for (const who of [admin, parent, teacher]) expect((await call("GET", t(`/me/learner/online-exams/${paper}`), who)).statusCode).toBe(403);
      expect((await call("GET", t(`/me/learner/online-exams/${paper}`), sitter.token)).statusCode).toBe(404); // not published
      await publish(paper);
      const other = await makePaper({ class_id: class2B });
      await publish(other);
      expect((await call("GET", t(`/me/learner/online-exams/${other}`), sitter.token)).statusCode).toBe(404); // another class
      expect((await call("GET", t(`/me/learner/online-exams/${randomUUID()}`), sitter.token)).statusCode).toBe(404);
      expect((await call("GET", t(`/me/learner/online-exams/not-a-uuid`), sitter.token)).statusCode).toBe(400);
      expect((await call("GET", t(`/me/learner/online-exams/${paper}`), sitter.token)).statusCode).toBe(200);
      await call("POST", t(`/online-exam-papers/${paper}/archive`), admin);
      expect((await call("GET", t(`/me/learner/online-exams/${paper}`), sitter.token)).statusCode).toBe(404); // archived
    });

    it("an assigned teacher may write the fields of their own class and subject, link an exam of it, and read the body back", async () => {
      const exam = await assessment(class1A, maths);
      const r = await call("POST", t("/online-exam-papers"), teacher, {
        class_id: class1A, subject_id: maths, title: "Teacher's read paper", max_score: 20, mode: "read", body: "  Section A. Answer all.  ", kind: "assessment",
        instructions: " Pens only ", opens_at: inMs(HOUR), closes_at: inMs(3 * HOUR), assessment_id: exam,
      });
      expect(r.statusCode, r.body).toBe(201);
      const id = r.json().paper.id as string;
      const read = await call("GET", t(`/online-exam-papers/${id}`), teacher);
      expect(read.statusCode, read.body).toBe(200);
      expect(read.json().paper).toMatchObject({ id, mode: "read", kind: "assessment", instructions: "Pens only", body: "Section A. Answer all.", has_body: true, assessment_id: exam, duration_minutes: null });
      conforms("GET", "/v1/tenants/{tenantId}/online-exam-papers/{paperId}", 200, read.json());
    });
  });

  describe("the fields and the rules that tie them together", () => {
    it("a paper made the old way reads back as an online exam with no window, no limit and no link, and is sat as before", async () => {
      const id = await makePaper(); // the body the API took before this change
      const list = await call("GET", t("/online-exam-papers"), admin);
      conforms("GET", "/v1/tenants/{tenantId}/online-exam-papers", 200, list.json());
      expect(list.json().papers.find((p: { id: string }) => p.id === id)).toMatchObject({
        kind: "exam", mode: "online", instructions: "", has_body: false, opens_at: null, closes_at: null, duration_minutes: null, assessment_id: null,
      });
      expect(list.body).not.toContain('"body"'); // the list never carries a body
      await publish(id);
      const mine = await call("GET", t("/me/learner/online-exams"), sitter.token);
      conforms("GET", "/v1/tenants/{tenantId}/me/learner/online-exams", 200, mine.json());
      expect(mine.json().papers.find((p: { id: string }) => p.id === id)).toMatchObject({ kind: "exam", mode: "online", window_state: "open", opens_at: null, closes_at: null, duration_minutes: null, attempts: [] });
      const learnerId = sitter.learnerId;
      const start = await call("POST", t(`/online-exam-papers/${id}/attempts`), sitter.token, { learner_id: learnerId });
      expect(start.statusCode, start.body).toBe(201);
      conforms("POST", "/v1/tenants/{tenantId}/online-exam-papers/{paperId}/attempts", 201, start.json());
      expect(start.json().attempt).toMatchObject({ deadline: null, paper: { instructions: "", duration_minutes: null } });
      const attemptId = start.json().attempt.id as string;
      await owner(`UPDATE online_exam_attempts SET created_at = now() - interval '400 days' WHERE id = $1`, [attemptId]);
      expect((await call("PUT", t(`/me/learner/online-exam-attempts/${attemptId}/answers`), sitter.token, { answers: { q1: "Nairobi" } })).statusCode).toBe(200); // no limit, however late
      expect((await call("POST", t(`/online-exam-attempts/${attemptId}/submit`), sitter.token, { answers: { q1: "Nairobi", q2: "true" } })).statusCode).toBe(200);
    });

    it("refuses a paper whose fields do not fit together", async () => {
      const bad = async (over: Record<string, unknown>, status = 400) => {
        const r = await call("POST", t("/online-exam-papers"), admin, { class_id: class1A, subject_id: maths, title: "Bad", max_score: 5, ...over });
        expect(r.statusCode, JSON.stringify(over) + " " + r.body).toBe(status);
      };
      await bad({ mode: "read" }); // a read-only paper needs its text
      await bad({ mode: "read", body: "   " });
      await bad({ mode: "read", body: "Text", questions: QUESTIONS }); // and has no online questions
      await bad({ mode: "read", body: "Text", duration_minutes: 30 }); // and no time limit
      await bad({ body: "Text" }); // an online paper has no typed body
      await bad({ mode: "online", body: "Text" });
      await bad({ opens_at: inMs(2 * HOUR), closes_at: inMs(HOUR) }); // closes before it opens
      await bad({ opens_at: inMs(HOUR), closes_at: inMs(HOUR) });
      await bad({ duration_minutes: 0 });
      await bad({ duration_minutes: 601 });
      await bad({ duration_minutes: 1.5 });
      await bad({ kind: "quiz" });
      await bad({ mode: "audio" });
      await bad({ instructions: "x".repeat(4001) });
      await bad({ opens_at: "tomorrow" });
      await bad({ mystery: 1 });
      const ok = await call("POST", t("/online-exam-papers"), admin, { class_id: class1A, subject_id: maths, title: "Edge", max_score: 5, mode: "read", body: "x".repeat(50000), instructions: "y".repeat(4000) });
      expect(ok.statusCode, ok.body).toBe(201); // the largest allowed
      const paper = await makePaper();
      const patch = (b: Record<string, unknown>) => call("PATCH", t(`/online-exam-papers/${paper}`), admin, b);
      expect((await patch({ closes_at: inMs(-HOUR), opens_at: inMs(HOUR) })).statusCode).toBe(400);
      expect((await patch({ body: "Text" })).statusCode).toBe(400); // online paper
      expect((await patch({ mode: "read", body: "Text" })).statusCode).toBe(400); // it still has questions
      expect((await patch({ mode: "read" })).statusCode).toBe(400);
      expect((await patch({ duration_minutes: 0 })).statusCode).toBe(400);
      // A window can be set with only one end, and the other end is checked against what is stored.
      expect((await patch({ opens_at: inMs(2 * HOUR) })).statusCode).toBe(200);
      expect((await patch({ closes_at: inMs(HOUR) })).statusCode).toBe(400);
      expect((await patch({ closes_at: inMs(3 * HOUR) })).statusCode).toBe(200);
      expect((await patch({ opens_at: null, closes_at: null, duration_minutes: 45 })).statusCode).toBe(200);
      const read = await call("GET", t(`/online-exam-papers/${paper}`), admin);
      expect(read.json().paper).toMatchObject({ opens_at: null, closes_at: null, duration_minutes: 45 });
      // A read-only paper cannot lose its text; a switch to read needs the questions gone in the same request.
      const typed = await makePaper({ mode: "read", body: "Typed paper", questions: null });
      expect((await call("PATCH", t(`/online-exam-papers/${typed}`), admin, { body: null })).statusCode).toBe(400);
      expect((await call("PATCH", t(`/online-exam-papers/${typed}`), admin, { body: "  " })).statusCode).toBe(400);
      expect((await call("PATCH", t(`/online-exam-papers/${typed}`), admin, { body: "Retyped" })).statusCode).toBe(200);
      expect((await call("PATCH", t(`/online-exam-papers/${typed}`), admin, { questions: QUESTIONS })).statusCode).toBe(400);
      expect((await call("PATCH", t(`/online-exam-papers/${typed}`), admin, { mode: "online" })).statusCode).toBe(400); // the typed text would be left with an online paper
      expect((await call("PATCH", t(`/online-exam-papers/${typed}`), admin, { mode: "online", body: null, questions: QUESTIONS })).statusCode).toBe(200);
      const flipped = await call("PATCH", t(`/online-exam-papers/${paper}`), admin, { mode: "read", body: "Now typed", questions: null });
      expect(flipped.statusCode, flipped.body).toBe(400); // the 45 minutes set above would be left on a read-only paper
      const flippedOk = await call("PATCH", t(`/online-exam-papers/${paper}`), admin, { mode: "read", body: "Now typed", questions: null, duration_minutes: null });
      expect(flippedOk.statusCode, flippedOk.body).toBe(200);
      expect(flippedOk.json().paper).toMatchObject({ mode: "read", has_body: true, duration_minutes: null });
      conforms("PATCH", "/v1/tenants/{tenantId}/online-exam-papers/{paperId}", 200, flippedOk.json());
    });

    it("the database refuses the same impossible papers even when written around the API", async () => {
      const ins = (cols: string, vals: string) =>
        owner(`INSERT INTO online_exam_papers (tenant_id, class_id, subject_id, title, max_score, ${cols}) VALUES ('${A()}', '${class1A}', '${maths}', 'raw', 5, ${vals})`);
      await expect(ins("body", "'typed on an online paper'")).rejects.toMatchObject({ code: "23514" });
      await expect(ins("mode, body, duration_minutes", "'read', 'x', 10")).rejects.toMatchObject({ code: "23514" });
      await expect(ins("opens_at, closes_at", "now(), now()")).rejects.toMatchObject({ code: "23514" });
      await expect(ins("duration_minutes", "601")).rejects.toMatchObject({ code: "23514" });
      await expect(ins("kind", "'quiz'")).rejects.toMatchObject({ code: "23514" });
      await expect(ins("assessment_id", `'${randomUUID()}'`)).rejects.toMatchObject({ code: "23503" });
    });

    it("the mode cannot change once a learner has started, but the window, instructions, kind and link still can", async () => {
      const id = await makePaper();
      await publish(id);
      const start = await call("POST", t(`/online-exam-papers/${id}/attempts`), sitter.token, { learner_id: sitter.learnerId });
      expect(start.statusCode, start.body).toBe(201);
      const patch = (b: Record<string, unknown>) => call("PATCH", t(`/online-exam-papers/${id}`), admin, b);
      expect((await patch({ mode: "read", body: "Text", questions: null })).statusCode).toBe(409);
      expect((await patch({ mode: "online" })).statusCode).toBe(200); // not a change
      const exam = await assessment(class1A, maths);
      const later = await patch({ kind: "assessment", instructions: "New rules", duration_minutes: 90, closes_at: inMs(5 * HOUR), assessment_id: exam });
      expect(later.statusCode, later.body).toBe(200);
      expect(later.json().paper).toMatchObject({ kind: "assessment", instructions: "New rules", duration_minutes: 90, assessment_id: exam });
      expect((await patch({ assessment_id: null })).json().paper.assessment_id).toBeNull();
    });
  });

  describe("the link to an assessment", () => {
    const link = (id: string, assessment_id: string | null, token = admin) => call("PATCH", t(`/online-exam-papers/${id}`), token, { assessment_id });

    it("only an exam of the same school, class and subject, still a draft, of the current term, not archived", async () => {
      const id = await makePaper();
      const refused = async (aid: string, status: number, why: string) => {
        const r = await link(id, aid);
        expect(r.statusCode, `${why}: ${r.body}`).toBe(status);
        expect((await owner(`SELECT assessment_id FROM online_exam_papers WHERE id = $1`, [id]))[0].assessment_id, why).toBeNull();
      };
      await refused(await assessment(class2B, maths), 400, "another class");
      await refused(await assessment(class1A, english), 400, "another subject");
      await refused(await assessment(class1A, maths, { kind: "homework" }), 400, "not an exam");
      await refused(await assessment(class1A, maths, { archived_at: new Date().toISOString() }), 409, "archived");
      await refused(await assessment(class1A, maths, { status: "published" }), 409, "published");
      await refused(await assessment(class1A, maths, { status: "closed" }), 409, "closed");
      await refused(await assessment(class1A, maths, { term: termOld }), 409, "not the current term");
      await refused(randomUUID(), 400, "unknown id");
      // another school's assessment: the same 400 as an unknown id, and the same words
      const bYear = (await owner(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, 'B year', '2020-01-01', '2035-12-31', true) RETURNING id`, [B()]))[0].id as string;
      const bTerm = (await owner(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on, is_current) VALUES ($1, $2, 1, 'B term', '2020-01-01', '2035-12-31', true) RETURNING id`, [B(), bYear]))[0].id as string;
      const bClass = (await owner(`INSERT INTO classes (tenant_id, academic_year_id, name, form_level) VALUES ($1, $2, 'B class', 1) RETURNING id`, [B(), bYear]))[0].id as string;
      const bSubject = (await owner(`INSERT INTO subjects (tenant_id, code, name) VALUES ($1, 'BSUB', 'B subject') RETURNING id`, [B()]))[0].id as string;
      const bAssessment = (await owner(`INSERT INTO assessments (tenant_id, class_id, subject_id, term_id, title, kind, max_score) VALUES ($1, $2, $3, $4, 'B exam', 'exam', 100) RETURNING id`, [B(), bClass, bSubject, bTerm]))[0].id as string;
      const cross = await link(id, bAssessment);
      const unknown = await link(id, randomUUID());
      expect(cross.statusCode).toBe(400);
      expect(cross.json().error.message).toBe(unknown.json().error.message);
      // and the database itself refuses a cross-school link written around the API (the composite key)
      await expect(owner(`UPDATE online_exam_papers SET assessment_id = $1 WHERE id = $2`, [bAssessment, id])).rejects.toMatchObject({ code: "23503" });
      // a teacher cannot link an exam of a class and subject they do not teach (the paper is not theirs either)
      const mathsExam2B = await assessment(class2B, maths);
      expect((await link(id, mathsExam2B, teacher)).statusCode).toBe(400);
      // creating with a bad link stores nothing
      const before = (await owner(`SELECT count(*)::int AS n FROM online_exam_papers WHERE tenant_id = $1`, [A()]))[0].n as number;
      expect((await call("POST", t("/online-exam-papers"), admin, { class_id: class1A, subject_id: maths, title: "Bad link", max_score: 5, assessment_id: mathsExam2B })).statusCode).toBe(400);
      expect((await owner(`SELECT count(*)::int AS n FROM online_exam_papers WHERE tenant_id = $1`, [A()]))[0].n).toBe(before);
    });

    it("a good link is stored, shown everywhere the paper is read, can be changed and cleared", async () => {
      const exam = await assessment(class1A, maths);
      const exam2 = await assessment(class1A, maths);
      const id = await makePaper({ assessment_id: exam });
      expect((await owner(`SELECT assessment_id FROM online_exam_papers WHERE id = $1`, [id]))[0].assessment_id).toBe(exam);
      const list = await call("GET", t("/online-exam-papers"), admin);
      expect(list.json().papers.find((p: { id: string }) => p.id === id).assessment_id).toBe(exam);
      const mineTeaching = await call("GET", t("/me/teaching/online-exam-papers"), teacher);
      expect(mineTeaching.statusCode, mineTeaching.body).toBe(200);
      expect(mineTeaching.json().papers.find((p: { id: string }) => p.id === id)?.assessment_id).toBe(exam);
      expect((await link(id, exam2)).json().paper.assessment_id).toBe(exam2);
      expect((await link(id, exam2)).statusCode).toBe(200); // the same link again is not re-checked against the exam's later state
      expect((await link(id, null)).json().paper.assessment_id).toBeNull();
    });
  });

  describe("where the window and the time allowed are enforced on a learner's attempt", () => {
    const startOf = (id: string, token = sitter.token) => call("POST", t(`/online-exam-papers/${id}/attempts`), token, { learner_id: sitter.learnerId });

    it("refuses a start before the paper opens and after it closes, with the reason in details; the list says which", async () => {
      const future = await makePaper({ opens_at: inMs(HOUR), closes_at: inMs(2 * HOUR), instructions: "Bring a calculator", duration_minutes: 30 });
      const past = await makePaper({ opens_at: inMs(-3 * HOUR), closes_at: inMs(-HOUR) });
      for (const id of [future, past]) await publish(id);
      const listed = (await call("GET", t("/me/learner/online-exams"), sitter.token)).json().papers as Array<{ id: string; window_state: string; instructions: string; duration_minutes: number | null }>;
      expect(listed.find((p) => p.id === future)).toMatchObject({ window_state: "upcoming", instructions: "Bring a calculator", duration_minutes: 30 });
      expect(listed.find((p) => p.id === past)?.window_state).toBe("closed");
      const early = await startOf(future);
      expect(early.statusCode, early.body).toBe(409);
      expect(refusalCode(early)).toBe("exam_not_open");
      expect(early.json().error.message).toMatch(/has not opened yet/);
      const late = await startOf(past);
      expect(late.statusCode, late.body).toBe(409);
      expect(refusalCode(late)).toBe("exam_closed");
      expect((await owner(`SELECT count(*)::int AS n FROM online_exam_attempts WHERE paper_id = ANY($1::uuid[])`, [[future, past]]))[0].n).toBe(0);
      // the boundary moves with the window: open it now and the same learner may start
      await owner(`UPDATE online_exam_papers SET opens_at = now() - interval '1 minute' WHERE id = $1`, [future]);
      const ok = await startOf(future);
      expect(ok.statusCode, ok.body).toBe(201);
      expect(ok.json().attempt.paper).toMatchObject({ instructions: "Bring a calculator", duration_minutes: 30 });
      const deadline = new Date(ok.json().attempt.deadline).getTime();
      const startedAt = new Date(ok.json().attempt.started_at).getTime();
      expect(deadline - startedAt).toBe(30 * 60_000); // start + 30 minutes (the closing time is later)
      // a learner who already started is told so, not "closed"
      await owner(`UPDATE online_exam_papers SET closes_at = now() - interval '1 second' WHERE id = $1`, [future]);
      const again = await startOf(future);
      expect(again.statusCode).toBe(409);
      expect(refusalCode(again)).toBeUndefined();
      expect(again.json().error.message).toMatch(/already started/);
    });

    it("a paper read on screen cannot be sat, by a learner or by the office", async () => {
      const id = await makePaper({ mode: "read", body: "The paper text", questions: null });
      await publish(id);
      for (const r of [await startOf(id), await call("POST", t(`/online-exam-papers/${id}/attempts`), admin, { learner_id: sitter.learnerId })]) {
        expect(r.statusCode, r.body).toBe(409);
        expect(refusalCode(r)).toBe("exam_read_only");
      }
      expect((await owner(`SELECT count(*)::int AS n FROM online_exam_attempts WHERE paper_id = $1`, [id]))[0].n).toBe(0);
    });

    it("answers are refused after the time allowed plus two minutes' grace, and a closing time is a hard stop for an attempt in progress", async () => {
      const id = await makePaper({ duration_minutes: 20 });
      await publish(id);
      const start = await startOf(id);
      expect(start.statusCode, start.body).toBe(201);
      const attemptId = start.json().attempt.id as string;
      const save = (answers: Record<string, string>) => call("PUT", t(`/me/learner/online-exam-attempts/${attemptId}/answers`), sitter.token, { answers });
      const backdate = (seconds: number) => owner(`UPDATE online_exam_attempts SET created_at = now() - make_interval(secs => $2) WHERE id = $1`, [attemptId, seconds]);
      expect((await save({ q1: "Nairobi" })).statusCode).toBe(200);
      await backdate(20 * 60 - 30); // 30 seconds left
      expect((await save({ q1: "Nairobi" })).statusCode).toBe(200);
      await backdate(20 * 60 + ATTEMPT_GRACE_SECONDS - 10); // 10 seconds of grace left
      expect((await save({ q1: "Mombasa" })).statusCode).toBe(200);
      await backdate(20 * 60 + ATTEMPT_GRACE_SECONDS + 5); // 5 seconds past the grace
      const late = await save({ q1: "Nairobi", q2: "true" });
      expect(late.statusCode, late.body).toBe(409);
      expect(refusalCode(late)).toBe("exam_time_up");
      // Late submit after grace accepts nothing new, and auto-submits the previously saved answers ("Mombasa") as of deadline.
      const lateSubmit = await call("POST", t(`/online-exam-attempts/${attemptId}/submit`), sitter.token, { answers: { q1: "Nairobi" } });
      expect(lateSubmit.statusCode, lateSubmit.body).toBe(200);
      expect(lateSubmit.json().attempt.status).toBe("submitted");
      const row = (await owner(`SELECT status, answers, submitted_at FROM online_exam_attempts WHERE id = $1`, [attemptId]))[0];
      expect(row).toMatchObject({ status: "submitted", answers: { q1: "Mombasa" } }); // what was saved in time is kept, nothing new taken
      expect((await call("GET", t(`/me/learner/online-exam-attempts/${attemptId}`), sitter.token)).statusCode).toBe(200);
      // the closing time: an attempt with plenty of time left is still due by closes_at
      const other = await newLearner(A(), "W212 Second sitter", class1A);
      const second = await signedIn(other);
      const id2 = await makePaper({ duration_minutes: 120, closes_at: inMs(2 * HOUR) });
      await publish(id2);
      const start2 = await call("POST", t(`/online-exam-papers/${id2}/attempts`), second, { learner_id: other });
      expect(start2.statusCode, start2.body).toBe(201);
      const att2 = start2.json().attempt.id as string;
      expect(new Date(start2.json().attempt.deadline).getTime()).toBeLessThan(Date.now() + 2 * HOUR + 5_000); // the closing time, not start + 120 minutes... equal here
      await owner(`UPDATE online_exam_papers SET closes_at = now() - make_interval(secs => $2) WHERE id = $1`, [id2, ATTEMPT_GRACE_SECONDS + 5]);
      const closed = await call("POST", t(`/online-exam-attempts/${att2}/submit`), second, { answers: { q1: "Nairobi" } });
      expect(closed.statusCode, closed.body).toBe(200);
      expect((await owner(`SELECT status, answers FROM online_exam_attempts WHERE id = $1`, [att2]))[0]).toMatchObject({
        status: "submitted",
        answers: {}, // late payload ignored after grace; previously saved answers (empty) submitted
      });
      // Inside the 120-second grace window, new answers ARE still accepted on submit
      const third = await newLearner(A(), "W212 Third sitter", class1A);
      const thirdToken = await signedIn(third);
      const id3 = await makePaper({ duration_minutes: 120, closes_at: inMs(2 * HOUR) });
      await publish(id3);
      const start3 = await call("POST", t(`/online-exam-papers/${id3}/attempts`), thirdToken, { learner_id: third });
      expect(start3.statusCode, start3.body).toBe(201);
      const att3 = start3.json().attempt.id as string;
      await owner(`UPDATE online_exam_papers SET closes_at = now() - make_interval(secs => $2) WHERE id = $1`, [id3, 5]); // inside the grace
      expect((await call("POST", t(`/online-exam-attempts/${att3}/submit`), thirdToken, { answers: { q1: "Nairobi" } })).statusCode).toBe(200);
      expect((await owner(`SELECT answers FROM online_exam_attempts WHERE id = $1`, [att3]))[0]).toMatchObject({ answers: { q1: "Nairobi" } });
    });

    it("an office submission with a score is not held to the learner's clock", async () => {
      const id = await makePaper({ duration_minutes: 5 });
      await publish(id);
      const other = await newLearner(A(), "W212 Office sitter", class1A);
      const start = await call("POST", t(`/online-exam-papers/${id}/attempts`), admin, { learner_id: other });
      expect(start.statusCode, start.body).toBe(201);
      await owner(`UPDATE online_exam_attempts SET created_at = now() - interval '3 hours' WHERE id = $1`, [start.json().attempt.id]);
      const done = await call("POST", t(`/online-exam-attempts/${start.json().attempt.id}/submit`), admin, { score: 2 });
      expect(done.statusCode, done.body).toBe(200);
    });
  });

  describe("what a learner reads of a read-only paper", () => {
    it("the typed text only from the moment it opens (and after it closes); never in the list; never for an online paper", async () => {
      const upcoming = await makePaper({ mode: "read", body: "Secret until open", questions: null, opens_at: inMs(HOUR), instructions: "Silence" });
      const open = await makePaper({ mode: "read", body: "Open text", questions: null });
      const closed = await makePaper({ mode: "read", body: "Closed text", questions: null, opens_at: inMs(-3 * HOUR), closes_at: inMs(-HOUR) });
      const online = await makePaper();
      for (const id of [upcoming, open, closed, online]) await publish(id);
      const get = async (id: string) => {
        const r = await call("GET", t(`/me/learner/online-exams/${id}`), sitter.token);
        expect(r.statusCode, r.body).toBe(200);
        conforms("GET", "/v1/tenants/{tenantId}/me/learner/online-exams/{paperId}", 200, r.json());
        return r.json().paper as { body: string | null; window_state: string; mode: string; instructions: string };
      };
      expect(await get(upcoming)).toMatchObject({ body: null, window_state: "upcoming", mode: "read", instructions: "Silence" });
      expect(await get(open)).toMatchObject({ body: "Open text", window_state: "open" });
      expect(await get(closed)).toMatchObject({ body: "Closed text", window_state: "closed" });
      expect((await get(online)).body).toBeNull();
      const list = await call("GET", t("/me/learner/online-exams"), sitter.token);
      expect(list.body).not.toMatch(/Secret until open|Open text|Closed text/);
      expect(list.body).not.toContain("correct_answer");
    });
  });

  describe("the window rules themselves", () => {
    const now = new Date("2026-12-07T10:00:00.000Z");
    it("upcoming before opens_at, closed from closes_at, open otherwise, always open with no window", () => {
      expect(windowState({ opens_at: null, closes_at: null }, now)).toBe("open");
      expect(windowState({ opens_at: "2026-12-07T10:00:01.000Z", closes_at: null }, now)).toBe("upcoming");
      expect(windowState({ opens_at: "2026-12-07T10:00:00.000Z", closes_at: null }, now)).toBe("open");
      expect(windowState({ opens_at: null, closes_at: "2026-12-07T10:00:00.000Z" }, now)).toBe("closed");
      expect(windowState({ opens_at: null, closes_at: "2026-12-07T10:00:00.001Z" }, now)).toBe("open");
    });
    it("the deadline is the earlier of start + time allowed and the closing time, or null with neither", () => {
      const start = "2026-12-07T09:00:00.000Z";
      expect(attemptDeadline(start, { duration_minutes: null, closes_at: null })).toBeNull();
      expect(attemptDeadline(start, { duration_minutes: 30, closes_at: null })?.toISOString()).toBe("2026-12-07T09:30:00.000Z");
      expect(attemptDeadline(start, { duration_minutes: null, closes_at: "2026-12-07T11:00:00.000Z" })?.toISOString()).toBe("2026-12-07T11:00:00.000Z");
      expect(attemptDeadline(start, { duration_minutes: 30, closes_at: "2026-12-07T09:10:00.000Z" })?.toISOString()).toBe("2026-12-07T09:10:00.000Z");
      expect(attemptDeadline(start, { duration_minutes: 30, closes_at: "2026-12-07T11:00:00.000Z" })?.toISOString()).toBe("2026-12-07T09:30:00.000Z");
    });
  });
});
