import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp } from "./support.js";

/**
 * W2.13 (migration 159): the scripts of an online exam paper. Staff list the attempts, mark them, release the results (N17),
 * give an extension or an excusal, and send the scores into the linked term exam's marks (mark_entries). A learner sees
 * their own score only once the results are released. Every query here once named a table the schema does not have
 * (online_exam_answers, online_exam_marks, marks): these tests run each statement against the real tables.
 */
const PASSWORD = "correct-horse-battery";
const OWN_PW = "my-own-passw0rd-1";

type Ctx = Awaited<ReturnType<typeof createTestApp>>;
const QUESTIONS = [
  { id: "q1", prompt: "Capital of Kenya?", kind: "mcq", options: ["Nairobi", "Mombasa"], correct_answer: "Nairobi", points: 2 },
  { id: "q2", prompt: "Explain photosynthesis.", kind: "long_answer", model_answer: "Plants make sugar from light.", points: 8 },
];

describe("online exam scripts, release and send to the Gradebook (W2.13)", () => {
  let ctx: Ctx;
  const A = () => ctx.ids.tenantA;
  const owner = async (sql: string, p: unknown[] = []) => (await ctx.pool.query(sql, p)).rows;
  const t = (path: string) => `/v1/tenants/${A()}${path}`;
  const call = (method: "GET" | "POST" | "PUT" | "PATCH", url: string, token: string, payload?: unknown) =>
    ctx.app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}`, "x-tenant-id": A() },
      ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
    });
  async function login(body: Record<string, unknown>): Promise<string> {
    const r = await ctx.app.inject({ method: "POST", url: body.email ? "/v1/auth/login/email" : "/v1/auth/login/login-id", payload: body });
    expect(r.statusCode, r.body).toBe(200);
    return r.json().token as string;
  }

  let admin: string;
  let teacher: string;
  let parent: string;
  let year: string;
  let term: string;
  let cls: string;
  let maths: string;
  let sitter: { token: string; learnerId: string };

  async function newLearner(name: string): Promise<string> {
    const id = (await owner(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [A(), "S" + randomUUID().slice(0, 8), name]))[0].id as string;
    await owner(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4)`, [A(), id, cls, year]);
    return id;
  }
  async function signedIn(learnerId: string): Promise<string> {
    const made = await call("POST", t(`/learners/${learnerId}/student-account`), admin);
    expect(made.statusCode, made.body).toBe(201);
    const acct = made.json().account as { login_id: string; one_time_password: string };
    const token = await login({ tenantId: A(), loginId: acct.login_id, password: acct.one_time_password });
    const ch = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/password/change",
      headers: { authorization: `Bearer ${token}` },
      payload: { currentPassword: acct.one_time_password, newPassword: OWN_PW },
    });
    expect(ch.statusCode, ch.body).toBe(200);
    return token;
  }
  const assessment = async (status = "draft", max = 100): Promise<string> =>
    (await owner(
      `INSERT INTO assessments (tenant_id, class_id, subject_id, term_id, title, kind, max_score, status, published_at)
       VALUES ($1, $2, $3, $4, 'Linked exam', 'exam', $5, $6, CASE WHEN $6 = 'draft' THEN NULL ELSE now() END) RETURNING id`,
      [A(), cls, maths, term, max, status],
    ))[0].id as string;
  /** A published paper of the class, optionally linked to an exam. */
  async function paper(over: Record<string, unknown> = {}): Promise<string> {
    const r = await call("POST", t("/online-exam-papers"), admin, { class_id: cls, subject_id: maths, title: "Scripts paper", max_score: 10, questions: QUESTIONS, ...over });
    expect(r.statusCode, r.body).toBe(201);
    const id = r.json().paper.id as string;
    const pub = await call("POST", t(`/online-exam-papers/${id}/publish`), admin);
    expect(pub.statusCode, pub.body).toBe(200);
    return id;
  }
  /** The office starts an attempt for a learner and hands it in with answers (auto-marked) or a score. */
  async function submitted(paperId: string, learnerId: string, body: Record<string, unknown>): Promise<string> {
    const start = await call("POST", t(`/online-exam-papers/${paperId}/attempts`), admin, { learner_id: learnerId });
    expect(start.statusCode, start.body).toBe(201);
    const id = start.json().attempt.id as string;
    const done = await call("POST", t(`/online-exam-attempts/${id}/submit`), admin, body);
    expect(done.statusCode, done.body).toBe(200);
    return id;
  }

  beforeAll(async () => {
    ctx = await createTestApp();
    admin = await login({ email: "admin-a@example.com", password: PASSWORD });
    teacher = await login({ tenantId: A(), loginId: "TC-0001", password: PASSWORD });
    parent = await login({ tenantId: A(), loginId: "PT-0001", password: PASSWORD });
    const day = (n: number) => new Date(Date.now() + n * 86_400_000).toISOString().slice(0, 10);
    year = (await owner(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, 'W213 year', $2, $3, true) RETURNING id`, [A(), day(-200), day(160)]))[0].id as string;
    term = (await owner(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on, is_current) VALUES ($1, $2, 2, 'Term 2', $3, $4, true) RETURNING id`, [A(), year, day(-60), day(30)]))[0].id as string;
    cls = (await owner(`INSERT INTO classes (tenant_id, academic_year_id, name, form_level, stream) VALUES ($1, $2, 'W213 Form 1 A', 1, 'A') RETURNING id`, [A(), year]))[0].id as string;
    const sub = await call("POST", t("/subjects"), admin, { code: "W3M", name: "W213 Mathematics" });
    expect(sub.statusCode, sub.body).toBe(201);
    maths = sub.json().subject.id as string;
    const learnerId = await newLearner("W213 Sitter");
    sitter = { token: await signedIn(learnerId), learnerId };
  }, 180_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("a parent, a learner and a teacher with no academics permission are refused every script route", async () => {
    const id = await paper();
    const att = await submitted(id, await newLearner("W213 Refused"), { answers: { q1: "Nairobi" } });
    for (const who of [parent, sitter.token, teacher]) {
      expect((await call("GET", t(`/online-exam-papers/${id}/attempts`), who)).statusCode).toBe(403);
      expect((await call("POST", t(`/online-exam-attempts/${att}/mark`), who, { final_score: 5 })).statusCode).toBe(403);
      expect((await call("POST", t(`/online-exam-papers/${id}/release`), who)).statusCode).toBe(403);
      expect((await call("POST", t(`/online-exam-papers/${id}/attempts/${att}/override`), who, { excused: true })).statusCode).toBe(403);
      expect((await call("POST", t(`/online-exam-papers/${id}/send-to-gradebook`), who)).statusCode).toBe(403);
    }
    const row = (await owner(`SELECT final_score, excused, sent_to_gradebook_at FROM online_exam_attempts WHERE id = $1`, [att]))[0];
    expect(row).toEqual({ final_score: null, excused: false, sent_to_gradebook_at: null });
    expect((await owner(`SELECT results_released_at FROM online_exam_papers WHERE id = $1`, [id]))[0].results_released_at).toBeNull();
  });

  it("lists the scripts with the saved answers and the automatic score, marks one, and an unknown id is 404", async () => {
    const id = await paper();
    const bee = await submitted(id, await newLearner("W213 Bee"), { answers: { q1: "Nairobi", q2: "Light makes sugar." } });
    const ant = await submitted(id, await newLearner("W213 Ant"), { answers: { q1: "Mombasa" } });
    const listed = await call("GET", t(`/online-exam-papers/${id}/attempts`), admin);
    expect(listed.statusCode, listed.body).toBe(200);
    const body = listed.json() as { paper: { id: string; results_released_at: string | null; questions: unknown[] }; attempts: Array<Record<string, any>> };
    expect(body.paper.id).toBe(id);
    expect(body.paper.results_released_at).toBeNull();
    expect(body.paper.questions).toHaveLength(2);
    expect(body.attempts.map((a) => a.id)).toEqual([ant, bee]); // by learner name
    expect(body.attempts[0]).toMatchObject({ status: "submitted", answers: { q1: "Mombasa" }, auto_score: 0, final_score: 0 });
    expect(body.attempts[1]).toMatchObject({ answers: { q1: "Nairobi", q2: "Light makes sugar." }, auto_score: 2, final_score: 2, manual_marks: {}, feedback: {}, excused: false });

    const marked = await call("POST", t(`/online-exam-attempts/${bee}/mark`), admin, { manual_marks: { q2: 6 }, feedback: { q2: "Good" }, final_score: 8 });
    expect(marked.statusCode, marked.body).toBe(200);
    expect(marked.json().attempt).toMatchObject({ id: bee, final_score: 8 });
    const again = ((await call("GET", t(`/online-exam-papers/${id}/attempts`), admin)).json() as { attempts: Array<Record<string, any>> }).attempts.find((a) => a.id === bee)!;
    expect(again).toMatchObject({ auto_score: 2, final_score: 8, manual_marks: { q2: 6 }, feedback: { q2: "Good" } });
    expect(again.marked_at).toEqual(expect.any(String));

    expect((await call("POST", t(`/online-exam-attempts/${randomUUID()}/mark`), admin, { final_score: 1 })).statusCode).toBe(404);
    expect((await call("POST", t(`/online-exam-attempts/${bee}/mark`), admin, { final_score: -1 })).statusCode).toBe(400);
    expect((await call("GET", t(`/online-exam-papers/${randomUUID()}/attempts`), admin)).statusCode).toBe(404);
  });

  it("a learner's score appears only once the results are released; releasing twice keeps the first time", async () => {
    const id = await paper();
    await submitted(id, sitter.learnerId, { answers: { q1: "Nairobi" } }); // the office submits for the learner: auto score 2
    const mine = async () => {
      const r = await call("GET", t(`/me/learner/online-exams/${id}`), sitter.token);
      expect(r.statusCode, r.body).toBe(200);
      return r.json().paper as { results_released: boolean; attempts: Array<{ score?: number }> };
    };
    const before = await mine();
    expect(before.results_released).toBe(false);
    expect(before.attempts).toHaveLength(1);
    expect(before.attempts[0]).not.toHaveProperty("score");

    const first = await call("POST", t(`/online-exam-papers/${id}/release`), admin);
    expect(first.statusCode, first.body).toBe(200);
    const second = await call("POST", t(`/online-exam-papers/${id}/release`), admin);
    expect(second.json().results_released_at).toBe(first.json().results_released_at);

    const after = await mine();
    expect(after.results_released).toBe(true);
    expect(after.attempts[0]!.score).toBe(2);
    const list = await call("GET", t("/me/learner/online-exams"), sitter.token);
    expect(list.statusCode, list.body).toBe(200);
    expect((list.json().papers as Array<{ id: string; attempts: Array<{ score?: number }> }>).find((p) => p.id === id)!.attempts[0]!.score).toBe(2);
    expect((await call("POST", t(`/online-exam-papers/${randomUUID()}/release`), admin)).statusCode).toBe(404);
  });

  it("an extension or an excusal is stored, and the attempt must belong to the paper", async () => {
    const id = await paper();
    const other = await paper({ title: "Another paper" });
    const att = await submitted(id, await newLearner("W213 Excused"), { answers: { q1: "Nairobi" } });
    const until = new Date(Date.now() + 3_600_000).toISOString();
    const done = await call("POST", t(`/online-exam-papers/${id}/attempts/${att}/override`), admin, { extended_until: until, excused: true, excuse_reason: "Sick" });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json().attempt).toMatchObject({ id: att, excused: true, excuse_reason: "Sick" });
    expect(new Date(done.json().attempt.extended_until).toISOString()).toBe(until);
    expect((await call("POST", t(`/online-exam-papers/${other}/attempts/${att}/override`), admin, { excused: false })).statusCode).toBe(404);
  });

  describe("send to the Gradebook", () => {
    it("needs a linked exam", async () => {
      const id = await paper();
      const r = await call("POST", t(`/online-exam-papers/${id}/send-to-gradebook`), admin);
      expect(r.statusCode, r.body).toBe(400);
      expect(r.json().error.message).toMatch(/Link this paper/);
      expect((await call("POST", t(`/online-exam-papers/${randomUUID()}/send-to-gradebook`), admin)).statusCode).toBe(404);
    });

    it("writes one mark per submitted, not excused script into mark_entries, replaces it on a second send, and skips the excused", async () => {
      const exam = await assessment();
      const id = await paper({ assessment_id: exam, max_score: 10 });
      const one = await newLearner("W213 Sent one");
      const two = await newLearner("W213 Sent two");
      const three = await newLearner("W213 Excused too");
      const a1 = await submitted(id, one, { answers: { q1: "Nairobi" } }); // auto 2
      await submitted(id, two, { score: 7 });
      const a3 = await submitted(id, three, { score: 9 });
      await call("POST", t(`/online-exam-papers/${id}/attempts/${a3}/override`), admin, { excused: true });
      await call("POST", t(`/online-exam-attempts/${a1}/mark`), admin, { final_score: 5 }); // a teacher's mark wins over the auto score

      const sent = await call("POST", t(`/online-exam-papers/${id}/send-to-gradebook`), admin);
      expect(sent.statusCode, sent.body).toBe(200);
      expect(sent.json()).toEqual({ ok: true, assessment_id: exam, written: 2 });
      const rows = await owner(`SELECT learner_id, score::text AS score, row_version, absence, marked_by FROM mark_entries WHERE assessment_id = $1 ORDER BY score`, [exam]);
      expect(rows.map((r) => [r.learner_id, r.score, r.row_version])).toEqual([[one, "5", 1], [two, "7", 1]]);
      expect(rows.every((r) => r.absence === null && r.marked_by)).toBe(true);
      expect((await owner(`SELECT count(*)::int AS n FROM online_exam_attempts WHERE paper_id = $1 AND sent_to_gradebook_at IS NOT NULL`, [id]))[0].n).toBe(2);

      // Marked again, sent again: the mark is replaced and its version steps by one; an absence flag is cleared.
      await call("POST", t(`/online-exam-attempts/${a1}/mark`), admin, { final_score: 6 });
      await owner(`UPDATE mark_entries SET score = NULL, absence = 'missed', row_version = row_version + 1 WHERE assessment_id = $1 AND learner_id = $2`, [exam, two]);
      const again = await call("POST", t(`/online-exam-papers/${id}/send-to-gradebook`), admin);
      expect(again.statusCode, again.body).toBe(200);
      expect(again.json().written).toBe(2);
      const after = await owner(`SELECT learner_id, score::text AS score, row_version, absence FROM mark_entries WHERE assessment_id = $1 ORDER BY score`, [exam]);
      expect(after.map((r) => [r.learner_id, r.score, r.row_version, r.absence])).toEqual([[one, "6", 2, null], [two, "7", 3, null]]);
    });

    it("refuses a score above the exam's total, and a published exam, and writes nothing", async () => {
      const small = await assessment("draft", 5);
      const id = await paper({ assessment_id: small, max_score: 10 });
      await submitted(id, await newLearner("W213 Too high"), { score: 8 });
      const high = await call("POST", t(`/online-exam-papers/${id}/send-to-gradebook`), admin);
      expect(high.statusCode, high.body).toBe(400);
      expect((await owner(`SELECT count(*)::int AS n FROM mark_entries WHERE assessment_id = $1`, [small]))[0].n).toBe(0);

      const exam = await assessment();
      const linked = await paper({ assessment_id: exam, max_score: 10 });
      await submitted(linked, await newLearner("W213 Locked"), { score: 4 });
      await owner(`UPDATE assessments SET status = 'published', published_at = now() WHERE id = $1`, [exam]);
      const locked = await call("POST", t(`/online-exam-papers/${linked}/send-to-gradebook`), admin);
      expect(locked.statusCode, locked.body).toBe(409);
      expect((await owner(`SELECT count(*)::int AS n FROM mark_entries WHERE assessment_id = $1`, [exam]))[0].n).toBe(0);
    });
  });
});
