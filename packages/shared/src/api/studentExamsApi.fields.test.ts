import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "../backend";
import { ExamRefusal, EXAM_REFUSAL_MESSAGE, fetchPaperText, fetchSittingQuestions, saveExamAttempt, startExamAttempt, timeLeftAnnouncement } from "../examPapers";
import { attemptTimeUp, canStartPaper, loadStudentPapers, paperStanding, studentNow, type StudentPaper } from "../studentExams";
import { BASE, createFakeApi, type FakeApi, type FakeReply, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { forgetOwnLearner, setApiActiveRole } from "./ownLearner";
import { examRefusalOf, forgetSittings, paperFromStudentExam, skewFromWindowState, stateFromStudentExam } from "./studentExamsApi";
import { ApiError } from "./errors";
import { createMemoryTokenStore } from "./tokenStore";

/** W2.12 on the learner's side: the window, the time allowed, the deadline, instructions and read-only papers, and the server's refusals in words. */

const T = "11111111-1111-4111-8111-111111111111";
const L = "a1111111-1111-4111-8111-111111111111";
const CLS = "c1111111-1111-4111-8111-111111111111";
const SUBJ = "e1111111-1111-4111-8111-111111111111";
const PAPER = "b1111111-1111-4111-8111-111111111111";
const READ = "b2222222-2222-4222-8222-222222222222";
const ATT = "f1111111-1111-4111-8111-111111111111";
const P = `/v1/tenants/${T}`;

const questions = [{ id: "q1", prompt: "2 + 2 = ?", kind: "mcq", options: ["3", "4", "5"], points: 2 }];
const exam = (over: Record<string, unknown> = {}) => ({
  id: PAPER, title: "Algebra quiz", max_score: "2", class: { id: CLS, name: "Form 1 East" }, subject: { id: SUBJ, name: "Mathematics" },
  published_at: "2026-11-20T08:00:00.000Z", question_count: 1, attempts: [],
  kind: "exam", mode: "online", instructions: "", opens_at: null, closes_at: null, duration_minutes: null, window_state: "open", ...over,
});
const attempt = (over: Record<string, unknown> = {}) => ({
  id: ATT, status: "in_progress", started_at: "2026-11-25T09:00:00.000Z", submitted_at: null, answers: {}, deadline: null,
  paper: { id: PAPER, title: "Algebra quiz", max_score: "2", instructions: "Answer all.", duration_minutes: 30, subject: { id: SUBJ, name: "Mathematics" }, questions }, ...over,
});

let api: FakeApi;
function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: "u-student" }));
  setApiActiveTenant(T);
  setApiActiveRole("student");
  return api;
}
const ok = (body: unknown): FakeReply => ({ body });
const conflict = (code: string | null, message = "no"): FakeReply => ({
  status: 409, body: { error: { code: "conflict", message, ...(code ? { details: [{ field: "paper", code, message }] } : {}) } },
});
const LEARNER = `GET ${P}/me/learner`;
const learnerRoute = ok({ learner: { learner_id: L, full_name: "Amina Ochieng", admission_no: "ADM-1001", boarding: false, login_id: "ST-0001", class: { id: CLS, name: "Form 1 East", form_level: 1, stream: "East", academic_year_id: "y" } } });
const EXAMS = `GET ${P}/me/learner/online-exams`;
const START = `POST ${P}/online-exam-papers/${PAPER}/attempts`;
const ATTEMPT = `GET ${P}/me/learner/online-exam-attempts/${ATT}`;
const ANSWERS = `PUT ${P}/me/learner/online-exam-attempts/${ATT}/answers`;
const SUBMIT = `POST ${P}/online-exam-attempts/${ATT}/submit`;

afterEach(() => {
  vi.unstubAllGlobals();
  vi.useRealTimers();
  setApiActiveRole(null);
  forgetOwnLearner();
  forgetSittings();
  resetApiClient();
  initBackend({ kind: "supabase" });
});

describe("a paper with a window and a time allowed, as the Exams screen reads it", () => {
  it("maps the kind, instructions, window and time allowed, and the deadline of an attempt under way", () => {
    const p = exam({ kind: "assessment", instructions: "Silence", opens_at: "2026-11-25T08:00:00Z", closes_at: "2026-11-25T10:00:00Z", duration_minutes: 45 });
    expect(paperFromStudentExam(p as never)).toMatchObject({
      kind: "assessment", mode: "online", instructions: "Silence", opensAt: "2026-11-25T08:00:00Z", closesAt: "2026-11-25T10:00:00Z", durationMinutes: 45,
    });
    const mid = stateFromStudentExam({ ...p, attempts: [{ id: ATT, status: "in_progress", started_at: "2026-11-25T09:00:00Z", submitted_at: null, deadline: "2026-11-25T09:45:00Z" }] } as never);
    expect(mid).toMatchObject({ status: "in_progress", deadline: "2026-11-25T09:45:00Z", terms: { opensAt: "2026-11-25T08:00:00Z", closesAt: "2026-11-25T10:00:00Z" } });
    const done = stateFromStudentExam({ ...p, attempts: [{ id: ATT, status: "submitted", started_at: "2026-11-25T09:00:00Z", submitted_at: "2026-11-25T09:20:00Z", deadline: null }] } as never);
    expect(done).toMatchObject({ status: "submitted", deadline: null });
  });

  it("opens a paper with no opening time when it was published (every paper made before migration 156)", () => {
    const old: Record<string, unknown> = exam();
    for (const k of ["kind", "mode", "instructions", "opens_at", "closes_at", "duration_minutes", "window_state"]) delete old[k];
    expect(paperFromStudentExam(old as never)).toMatchObject({ kind: "exam", mode: "online", instructions: "", opensAt: "2026-11-20T08:00:00.000Z", closesAt: null, durationMinutes: null });
  });

  it("keeps a read-only paper (it has no questions by design) and still leaves out an online paper with none", async () => {
    boot({ [EXAMS]: ok({ papers: [exam(), exam({ id: READ, title: "Reading", mode: "read", question_count: 0 }), exam({ id: "x", title: "Empty", question_count: 0 })] }) });
    const papers = await loadStudentPapers(CLS, L);
    expect(papers.map((p) => p.paper.title)).toEqual(["Algebra quiz", "Reading"]);
    expect(papers[1]).toMatchObject({ paper: { mode: "read" }, state: undefined });
    const now = Date.parse("2026-11-25T10:00:00Z");
    expect(canStartPaper(papers[1]!, now)).toBe(false);
    expect(paperStanding(papers[1]!, now)).toMatchObject({ label: "Open", done: false });
  });
});

describe("upcoming, open and closed, by the server's judgement", () => {
  const window = (o: Record<string, unknown>) => exam({ opens_at: "2026-11-25T08:00:00Z", closes_at: "2026-11-25T10:00:00Z", ...o });
  const at = (iso: string) => Date.parse(iso);

  /** The list as read when this device's clock says `device` and the server says `state`. */
  async function loadAt(device: string, state: string, over: Record<string, unknown> = {}): Promise<StudentPaper> {
    vi.setSystemTime(new Date(device));
    api.on(EXAMS, ok({ papers: [window({ window_state: state, ...over })] }));
    return (await loadStudentPapers(CLS, L))[0]!;
  }

  it("shows each state, and allows a start only while open", async () => {
    vi.useFakeTimers();
    boot({});
    const early = await loadAt("2026-11-25T07:00:00Z", "upcoming");
    expect(paperStanding(early, at("2026-11-25T07:00:00Z"))).toMatchObject({ label: "Coming up", done: false });
    expect(canStartPaper(early, at("2026-11-25T07:00:00Z"))).toBe(false);

    const open = await loadAt("2026-11-25T09:00:00Z", "open");
    expect(paperStanding(open, at("2026-11-25T09:00:00Z"))).toMatchObject({ label: "Open now", done: false });
    expect(canStartPaper(open, at("2026-11-25T09:00:00Z"))).toBe(true);

    const late = await loadAt("2026-11-25T11:00:00Z", "closed");
    expect(paperStanding(late, at("2026-11-25T11:00:00Z"))).toMatchObject({ label: "Closed", done: true });
    expect(canStartPaper(late, at("2026-11-25T11:00:00Z"))).toBe(false);
  });

  it("says Closed, never Missed (the API records no 'missed'), for a paper nobody started", async () => {
    vi.useFakeTimers();
    boot({});
    const v = await loadAt("2026-11-25T11:00:00Z", "closed");
    expect(paperStanding(v, at("2026-11-25T11:00:00Z")).label).toBe("Closed");
    // Supabase's wording is unchanged: with no API rules on the paper it is Missed.
    const plain: StudentPaper = { ...v, apiRules: undefined };
    expect(paperStanding(plain, at("2026-11-25T11:00:00Z")).label).toBe("Missed");
  });

  it("follows the server's clock when the device is slow, as far as the answer proves", async () => {
    vi.useFakeTimers();
    boot({});
    // The device says 07:58, two minutes before it opens, but the server says it is open: the device is shifted to the opening time.
    const slowDevice = at("2026-11-25T07:58:00Z");
    const v = await loadAt("2026-11-25T07:58:00Z", "open");
    expect(v.apiRules!.skewMs).toBe(2 * 60_000);
    expect(paperStanding(v, slowDevice)).toMatchObject({ label: "Open now" });
    expect(canStartPaper(v, slowDevice)).toBe(true);
    expect(studentNow(v, slowDevice)).toBe(at("2026-11-25T08:00:00Z"));
  });

  it.each([
    ["upcoming", "2026-11-25T07:00:00Z", 0],
    ["upcoming", "2026-11-25T09:00:00Z", -(60 * 60_000 + 1)],
    ["open", "2026-11-25T09:00:00Z", 0],
    ["open", "2026-11-25T07:59:00Z", 60_000],
    ["open", "2026-11-25T10:30:00Z", -(30 * 60_000 + 1)],
    ["closed", "2026-11-25T10:30:00Z", 0],
    ["closed", "2026-11-25T09:00:00Z", 60 * 60_000],
  ] as const)("skew for a server saying %s while the device says %s is %i ms", (state, device, expected) => {
    expect(skewFromWindowState(state, "2026-11-25T08:00:00Z", "2026-11-25T10:00:00Z", Date.parse(device))).toBe(expected);
  });

  it("makes no claim for a paper with no window, or an answer that does not fit it", () => {
    expect(skewFromWindowState("open", null, null, Date.now())).toBe(0);
    expect(skewFromWindowState("closed", null, null, Date.now())).toBe(0);
    expect(skewFromWindowState(undefined as never, "2026-11-25T08:00:00Z", null, Date.now())).toBe(0);
  });

  it("calls an attempt left under way past its deadline and the grace Time's up, and one inside the grace still in progress", async () => {
    vi.useFakeTimers();
    boot({});
    const v = await loadAt("2026-11-25T09:31:00Z", "open", {
      closes_at: "2026-11-25T12:00:00Z", duration_minutes: 30,
      attempts: [{ id: ATT, status: "in_progress", started_at: "2026-11-25T09:00:00Z", submitted_at: null, deadline: "2026-11-25T09:30:00Z" }],
    });
    const inGrace = at("2026-11-25T09:31:00Z");
    const past = at("2026-11-25T09:32:01Z");
    expect(attemptTimeUp(v, inGrace)).toBe(false);
    expect(paperStanding(v, inGrace)).toMatchObject({ label: "In progress", done: false });
    expect(attemptTimeUp(v, past)).toBe(true);
    expect(paperStanding(v, past)).toMatchObject({ label: "Time's up", done: true });
    // A handed-in attempt is Handed in, never Time's up.
    const done = { ...v, state: { ...v.state!, status: "submitted" as const, submittedAt: "2026-11-25T09:20:00Z", deadline: null } };
    expect(paperStanding(done, past)).toMatchObject({ label: "Handed in" });
  });
});

describe("what the server refuses, in plain sentences", () => {
  it.each([
    ["exam_read_only", "This paper is read on screen. It isn't sat online, so there is nothing to start."],
    ["exam_not_open", "This paper hasn't opened yet. Come back when it opens."],
    ["exam_closed", "This paper has closed, so it can't be started now."],
    ["exam_time_up", "Time is up for this paper. The answers you saved before the time ran out are kept, but nothing more can be saved."],
  ] as const)("turns %s into a sentence for the learner", (code, sentence) => {
    expect(EXAM_REFUSAL_MESSAGE[code]).toBe(sentence);
    const err = new ApiError({ status: 409, code: "conflict", message: "raw server words", details: [{ field: "paper", code, message: "raw" }] });
    const refusal = examRefusalOf(err);
    expect(refusal).toBeInstanceOf(ExamRefusal);
    expect(refusal!.code).toBe(code);
    expect(refusal!.message).toBe(sentence);
  });

  it("does not mistake other refusals for these four", () => {
    const other = new ApiError({ status: 409, code: "conflict", message: "x", details: [{ field: "paper", code: "something_else", message: "x" }] });
    expect(examRefusalOf(other)).toBeNull();
    expect(examRefusalOf(new ApiError({ status: 409, code: "conflict", message: "x" }))).toBeNull();
    expect(examRefusalOf(new ApiError({ status: 403, code: "forbidden", message: "x", details: [{ field: "paper", code: "exam_closed", message: "x" }] }))).toBeNull();
    expect(examRefusalOf(new Error("exam_closed"))).toBeNull();
  });

  it.each([
    ["exam_not_open", "This paper hasn't opened yet. Come back when it opens."],
    ["exam_closed", "This paper has closed, so it can't be started now."],
    ["exam_read_only", "This paper is read on screen. It isn't sat online, so there is nothing to start."],
  ])("a start refused with %s says so, and makes no second attempt record", async (code, sentence) => {
    boot({ [EXAMS]: ok({ papers: [exam()] }), [LEARNER]: learnerRoute, [START]: conflict(code) });
    const err = await startExamAttempt(PAPER).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExamRefusal);
    expect((err as Error).message).toBe(sentence);
    expect(api.callsTo(START)).toHaveLength(1);
  });

  it("still carries on when a second start finds the attempt already there (a 409 with no reason)", async () => {
    const withAttempt = exam({ attempts: [{ id: ATT, status: "in_progress", started_at: "2026-11-25T09:00:00Z", submitted_at: null, deadline: null }] });
    let listed = 0;
    boot({
      [EXAMS]: () => ok({ papers: [listed++ === 0 ? exam() : withAttempt] }),
      [LEARNER]: learnerRoute, [START]: conflict(null, "This learner already has an attempt in progress on this paper"), [ATTEMPT]: ok({ attempt: attempt() }),
    });
    const s = await startExamAttempt(PAPER);
    expect(s.id).toBe(ATT);
  });
});

describe("sitting against the clock", () => {
  it("gives the session the attempt's deadline, and a skew worked out from the start time of a fresh attempt", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-11-25T09:00:00Z")); // the device's clock
    boot({
      [EXAMS]: ok({ papers: [exam({ duration_minutes: 30 })] }), [LEARNER]: learnerRoute,
      // the server's "now" is 2 minutes ahead of the device
      [START]: { status: 201, body: { attempt: attempt({ started_at: "2026-11-25T09:02:00Z", deadline: "2026-11-25T09:32:00Z" }) } },
    });
    const s = await startExamAttempt(PAPER);
    expect(s.deadline).toBe("2026-11-25T09:32:00Z");
    expect(s.skewMs).toBe(2 * 60_000);
  });

  it("carries the deadline of an attempt picked up again, with no skew it cannot know", async () => {
    boot({
      [EXAMS]: ok({ papers: [exam({ attempts: [{ id: ATT, status: "in_progress", started_at: "2026-11-25T09:00:00Z", submitted_at: null, deadline: "2026-11-25T09:30:00Z" }] })] }),
      [ATTEMPT]: ok({ attempt: attempt({ deadline: "2026-11-25T09:30:00Z" }) }),
    });
    const s = await startExamAttempt(PAPER);
    expect(s).toMatchObject({ deadline: "2026-11-25T09:30:00Z", skewMs: 0 });
  });

  it("says time is up when a save is refused after the grace, and keeps what was saved before", async () => {
    boot({
      [EXAMS]: ok({ papers: [exam({ attempts: [{ id: ATT, status: "in_progress", started_at: "2026-11-25T09:00:00Z", submitted_at: null, deadline: "2026-11-25T09:30:00Z" }] })] }),
      [ATTEMPT]: ok({ attempt: attempt({ answers: { q1: "4" } }) }),
      [ANSWERS]: conflict("exam_time_up"),
    });
    const s = await startExamAttempt(PAPER);
    expect(s.answers).toEqual({ q1: 1 });
    const err = await saveExamAttempt(PAPER, { q1: 2 }, false).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExamRefusal);
    expect((err as ExamRefusal).code).toBe("exam_time_up");
    expect((err as Error).message).toMatch(/^Time is up for this paper\. The answers you saved before the time ran out are kept/);
    // The refused save changed nothing on the server's side: the screen still has the questions it was sitting.
    expect((await fetchSittingQuestions(PAPER)).length).toBe(1);
    expect(api.callsTo(ANSWERS)).toHaveLength(1);
  });

  it("says time is up when the hand-in is refused too, and leaves the sitting open for the screen to close", async () => {
    boot({
      [EXAMS]: ok({ papers: [exam({ attempts: [{ id: ATT, status: "in_progress", started_at: "2026-11-25T09:00:00Z", submitted_at: null, deadline: "2026-11-25T09:30:00Z" }] })] }),
      [ATTEMPT]: ok({ attempt: attempt() }),
      [SUBMIT]: conflict("exam_time_up"),
    });
    await startExamAttempt(PAPER);
    const err = await saveExamAttempt(PAPER, { q1: 1 }, true).catch((e: unknown) => e);
    expect((err as ExamRefusal).code).toBe("exam_time_up");
    expect(api.callsTo(SUBMIT)[0]!.body).toEqual({ answers: { q1: "4" } });
  });

  it("lets any other failure through as it was (a lost connection is not 'time is up')", async () => {
    boot({
      [EXAMS]: ok({ papers: [exam({ attempts: [{ id: ATT, status: "in_progress", started_at: "2026-11-25T09:00:00Z", submitted_at: null, deadline: null }] })] }),
      [ATTEMPT]: ok({ attempt: attempt() }),
      [ANSWERS]: { networkError: true },
    });
    await startExamAttempt(PAPER);
    const err = await saveExamAttempt(PAPER, { q1: 1 }, false).catch((e: unknown) => e);
    expect(err).not.toBeInstanceOf(ExamRefusal);
  });

  it("announces the clock three times only: 5 minutes, 1 minute, time up", () => {
    expect(timeLeftAnnouncement(20 * 60_000)).toBe("");
    expect(timeLeftAnnouncement(5 * 60_000 + 1)).toBe("");
    expect(timeLeftAnnouncement(5 * 60_000)).toBe("Five minutes left.");
    expect(timeLeftAnnouncement(61_000)).toBe("Five minutes left.");
    expect(timeLeftAnnouncement(60_000)).toBe("One minute left.");
    expect(timeLeftAnnouncement(1)).toBe("One minute left.");
    expect(timeLeftAnnouncement(0)).toBe("Time is up.");
  });
});

describe("reading a read-only paper", () => {
  const DETAIL = `GET ${P}/me/learner/online-exams/${READ}`;
  it("reads its text from the paper's own read, empty before it has opened", async () => {
    boot({ [DETAIL]: ok({ paper: exam({ id: READ, mode: "read", question_count: 0, body: "Read chapter 3." }) }) });
    expect(await fetchPaperText(READ)).toBe("Read chapter 3.");
    api.on(DETAIL, ok({ paper: exam({ id: READ, mode: "read", question_count: 0, body: null, window_state: "upcoming" }) }));
    expect(await fetchPaperText(READ)).toBe("");
  });
});
