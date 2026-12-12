import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "../backend";
import { examPapersCapabilities } from "../capabilities";
import {
  ExamPaperChangeRefused, createOnlineExamPaper, fetchExamPapers, fetchLinkableExams, fetchPaperContent, paperWhenLabel, updateOnlineExamPaper,
  windowLabel, type QuestionDraft,
} from "../examPapers";
import { BASE, createFakeApi, type FakeApi, type FakeReply, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { apiPaperFieldChanges, apiPaperFieldsProblem } from "./examPapersApi";
import { isApiError } from "./errors";
import { clearTeachingLookups } from "./teachingLookups";
import { createMemoryTokenStore } from "./tokenStore";

/** W2.12 (migration 156): the paper's kind, mode, instructions, typed text, window, time allowed and exam link, on the API build. */

const T = "11111111-1111-4111-8111-111111111111";
const YEAR = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const C1 = "c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1";
const S1 = "d1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1";
const S2 = "d2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2";
const U1 = "30000001-1111-4111-8111-111111111111";
const TERM = "e1e1e1e1-e1e1-4e1e-8e1e-e1e1e1e1e1e1";
const OLD_TERM = "e2e2e2e2-e2e2-4e2e-8e2e-e2e2e2e2e2e2";
const A1 = "f1f1f1f1-f1f1-4f1f-8f1f-f1f1f1f1f1f1";
const P = `/v1/tenants/${T}`;
const PAPERS = `${P}/online-exam-papers`;

const stamp = { created_at: "2026-05-01T08:00:00Z", updated_at: "2026-05-01T08:00:00Z" };
const page = (next: string | null = null) => ({ limit: 200, next_cursor: next });
const list = (key: string, items: unknown[]): FakeReply => ({ body: { [key]: items, page: page() } });
const refused = (code: string, status: number, message = "no"): FakeReply => ({ status, body: { error: { code, message } } });
const clsRow = { id: C1, tenantId: T, academic_year_id: YEAR, name: "Form 2 East", form_level: 2, stream: "East", education_level: "secondary", class_teacher_staff_id: null, active: true, ...stamp };
const subRow = { id: S1, tenantId: T, code: "MATH", name: "Mathematics", active: true, ...stamp };
const yearRow = { id: YEAR, tenantId: T, label: "2026", starts_on: "2026-01-01", ends_on: "2026-12-31", is_current: true, ...stamp };

const paperRow = (o: Record<string, unknown> = {}) => ({
  id: "p1", tenantId: T, class_id: C1, subject_id: S1, title: "Paper 1", max_score: "40", created_at: "2026-05-03T08:00:00Z", published_at: null, archived_at: null,
  kind: "exam", mode: "online", instructions: "", has_body: false, opens_at: null, closes_at: null, duration_minutes: null, assessment_id: null, ...o,
});
const lookups: Record<string, FakeRoute> = {
  [`GET ${P}/academic-years`]: list("academic_years", [yearRow]),
  [`GET ${P}/classes`]: list("classes", [clsRow]),
  [`GET ${P}/subjects`]: list("subjects", [subRow]),
};

let api: FakeApi;
function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi({ "GET /v1/rbac/permissions": list("items", ["resource.academics.read", "resource.learner.read"]), ...routes });
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  clearTeachingLookups();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: U1 }));
  setApiActiveTenant(T);
  return api;
}
afterEach(() => {
  vi.unstubAllGlobals();
  clearTeachingLookups();
  resetApiClient();
  initBackend({ kind: "supabase" });
});

const base = { classId: C1, subjectId: S1, title: "Mid-term", maxScore: 40, questions: [] as QuestionDraft[] };
const choice: QuestionDraft = { kind: "choice", prompt: "2 + 2?", options: ["3", "4"], points: 2, correctOption: 1, modelAnswer: "" };

describe("reading the new fields", () => {
  it("maps kind, mode, instructions, the window, the time allowed, the link and whether a text exists", async () => {
    boot({
      [`GET ${PAPERS}`]: list("papers", [paperRow({
        id: "r1", kind: "assessment", mode: "read", instructions: "Silence please", has_body: true, published_at: "2026-05-04T09:00:00Z",
        opens_at: "2026-05-05T08:00:00Z", closes_at: "2026-05-05T10:00:00Z", assessment_id: A1,
      })]),
      ...lookups,
    });
    const [row] = await fetchExamPapers(T);
    expect(row).toMatchObject({
      kind: "assessment", mode: "read", instructions: "Silence please", hasBody: true, examId: A1, durationMinutes: null,
      opensAt: "2026-05-05T08:00:00Z", closesAt: "2026-05-05T10:00:00Z", opensWhenPublished: false,
    });
  });

  it("reads a paper from an API that has none of them as an exam sat online with no window (every paper made before migration 156)", async () => {
    const old: Record<string, unknown> = paperRow({ id: "old" });
    for (const k of ["kind", "mode", "instructions", "has_body", "opens_at", "closes_at", "duration_minutes", "assessment_id"]) delete old[k];
    boot({ [`GET ${PAPERS}`]: list("papers", [old]), ...lookups });
    const [row] = await fetchExamPapers(T);
    expect(row).toMatchObject({
      kind: "exam", mode: "online", instructions: "", examId: null, closesAt: null, durationMinutes: null, hasBody: false, opensWhenPublished: true,
      opensAt: "2026-05-03T08:00:00Z",
    });
  });

  it("says a paper with no opening time opens when it is published, not a made-up date", () => {
    const draft = { opensAt: "2026-05-03T08:00:00Z", closesAt: null, publishedAt: null, opensWhenPublished: true };
    const now = Date.parse("2026-05-10T00:00:00Z");
    expect(paperWhenLabel(draft, now)).toBe("Opens when it is published");
    expect(paperWhenLabel({ ...draft, closesAt: "2026-05-20T10:00:00Z" }, now)).toMatch(/^Opens when it is published · closes /);
    // published, or given an opening time: the same words as the Supabase list
    const live = { ...draft, publishedAt: "2026-05-04T09:00:00Z" };
    expect(paperWhenLabel(live, now)).toBe(windowLabel(live, now));
    const set = { ...draft, opensWhenPublished: false };
    expect(paperWhenLabel(set, now)).toBe(windowLabel(set, now));
    expect(paperWhenLabel({ opensAt: "2026-05-03T08:00:00Z", closesAt: null, publishedAt: null }, now)).toBe(windowLabel(draft, now));
  });

  it("has the completed controls on and unpublishPaper off on the API build", () => {
    initBackend({ kind: "api", apiUrl: BASE });
    expect(examPapersCapabilities()).toMatchObject({
      readMode: true, scheduling: true, examLink: true, fileAttachments: true, writtenQuestions: true, scripts: true, unpublishPaper: false,
    });
    initBackend({ kind: "supabase" });
    expect(examPapersCapabilities()).toMatchObject({ readMode: true, scheduling: true, examLink: true, fileAttachments: true, writtenQuestions: true, scripts: true });
  });
});

describe("creating a paper with the new fields", () => {
  const created = { status: 201, body: { paper: paperRow({ id: "new" }) } };

  it("sends a plain paper exactly as before: nothing for a field left at its default", async () => {
    boot({ [`POST ${PAPERS}`]: created });
    await createOnlineExamPaper(T, { ...base, kind: "exam", mode: "online", instructions: "  ", body: "", opensAt: null, closesAt: null, durationMinutes: null, examId: null });
    expect(api.callsTo(`POST ${PAPERS}`)[0]!.body).toEqual({ class_id: C1, subject_id: S1, title: "Mid-term", max_score: 40, questions: null });
  });

  it("sends the kind, instructions, window, time allowed and link of an online paper", async () => {
    boot({ [`POST ${PAPERS}`]: created });
    await createOnlineExamPaper(T, {
      ...base, questions: [choice], kind: "assessment", instructions: "  Answer all.  ", opensAt: "2026-05-05T08:00:00.000Z", closesAt: "2026-05-05T10:00:00.000Z",
      durationMinutes: 45, examId: A1,
    });
    expect(api.callsTo(`POST ${PAPERS}`)[0]!.body).toEqual({
      class_id: C1, subject_id: S1, title: "Mid-term", max_score: 2,
      questions: [{ id: "q1", prompt: "2 + 2?", kind: "mcq", options: ["3", "4"], correct_answer: "4", points: 2 }],
      kind: "assessment", instructions: "Answer all.", opens_at: "2026-05-05T08:00:00.000Z", closes_at: "2026-05-05T10:00:00.000Z", duration_minutes: 45, assessment_id: A1,
    });
  });

  it("sends a read-only paper with its text, trimmed, and no questions and no time allowed", async () => {
    boot({ [`POST ${PAPERS}`]: created });
    await createOnlineExamPaper(T, { ...base, mode: "read", body: "  Read chapter 3.\n", durationMinutes: null, closesAt: "2026-05-05T10:00:00.000Z" });
    expect(api.callsTo(`POST ${PAPERS}`)[0]!.body).toEqual({
      class_id: C1, subject_id: S1, title: "Mid-term", max_score: 40, questions: null, mode: "read", body: "Read chapter 3.", closes_at: "2026-05-05T10:00:00.000Z",
    });
  });

  it.each([
    ["a read-only paper with no text", { mode: "read" as const, body: "   " }, "Type the paper in: a read-only paper needs its text."],
    ["a read-only paper with a time allowed", { mode: "read" as const, body: "Text", durationMinutes: 30 }, "The time allowed only applies to a paper sat online. Clear it, or choose Sit it online."],
    ["a read-only paper with questions", { mode: "read" as const, body: "Text", questions: [choice] }, "A read-only paper has no online questions. Remove them, or choose Sit it online."],
    ["a read-only paper over 50,000 characters", { mode: "read" as const, body: "x".repeat(50001) }, "The typed paper is too long. Keep it to 50000 characters or fewer."],
    ["a paper that closes before it opens", { opensAt: "2026-05-05T10:00:00Z", closesAt: "2026-05-05T08:00:00Z" }, "The paper has to close after it opens."],
    ["a paper that closes the moment it opens", { opensAt: "2026-05-05T10:00:00Z", closesAt: "2026-05-05T10:00:00Z" }, "The paper has to close after it opens."],
    ["a time allowed of 0", { durationMinutes: 0 }, "The time allowed must be a whole number of minutes, 1 to 600."],
    ["a time allowed of 601", { durationMinutes: 601 }, "The time allowed must be a whole number of minutes, 1 to 600."],
    ["a time allowed of 1.5", { durationMinutes: 1.5 }, "The time allowed must be a whole number of minutes, 1 to 600."],
    ["instructions over 4,000 characters", { instructions: "y".repeat(4001) }, "Keep the instructions to 4000 characters or fewer."],
  ])("refuses %s in words before any request", async (_name, extra, message) => {
    boot({ [`POST ${PAPERS}`]: created });
    await expect(createOnlineExamPaper(T, { ...base, ...extra })).rejects.toThrow(message);
    expect(api.calls).toHaveLength(0);
  });

  it("accepts the edges: 1 and 600 minutes, a closing time without an opening time, 4,000 characters of instructions and 50,000 of text", async () => {
    boot({ [`POST ${PAPERS}`]: created });
    await createOnlineExamPaper(T, { ...base, durationMinutes: 1, closesAt: "2026-05-05T10:00:00Z", instructions: "y".repeat(4000) });
    await createOnlineExamPaper(T, { ...base, durationMinutes: 600 });
    await createOnlineExamPaper(T, { ...base, mode: "read", body: "x".repeat(50000) });
    expect(api.callsTo(`POST ${PAPERS}`)).toHaveLength(3);
  });

  it("lets the API's own refusal of a link through in its words", async () => {
    boot({ [`POST ${PAPERS}`]: refused("conflict", 409, "That exam's marks are already published, so a paper cannot count towards it") });
    const err = await createOnlineExamPaper(T, { ...base, examId: A1 }).catch((e: unknown) => e);
    expect(isApiError(err) && err.message).toBe("That exam's marks are already published, so a paper cannot count towards it");
  });
});

describe("apiPaperFieldsProblem (one place for the rules)", () => {
  const ok = { mode: "online" as const, instructions: "", body: "", opensAt: null, closesAt: null, durationMinutes: null, questionCount: 0 };
  it("is null for a plain online paper and for a typed read-only paper", () => {
    expect(apiPaperFieldsProblem(ok)).toBeNull();
    expect(apiPaperFieldsProblem({ ...ok, mode: "read", body: "Text" })).toBeNull();
  });
  it("refuses typed text on an online paper (the create call leaves it out for one: only a read-only paper sends its text)", () => {
    expect(apiPaperFieldsProblem({ ...ok, body: "Text" })).toBe("Only a read-only paper has typed text. Clear it, or choose Read only.");
  });
  it("names an opening or closing time that is not a real time", () => {
    expect(apiPaperFieldsProblem({ ...ok, opensAt: "not a time" })).toBe("Pick a real opening time.");
    expect(apiPaperFieldsProblem({ ...ok, closesAt: "not a time" })).toBe("Pick a real closing time.");
  });
});

describe("changing a saved paper's new fields", () => {
  const patched = { body: { paper: paperRow() } };
  const PATCH = `PATCH ${PAPERS}/p1`;

  it("sends only the fields given, with null clearing an opening time, a closing time, the time allowed and the link", async () => {
    boot({ [PATCH]: patched });
    await updateOnlineExamPaper("p1", { instructions: "  New  ", opensAt: null, closesAt: "2026-05-05T10:00:00.000Z", durationMinutes: null, examId: null, kind: "assessment" });
    expect(api.callsTo(PATCH)[0]!.body).toEqual({
      instructions: "New", opens_at: null, closes_at: "2026-05-05T10:00:00.000Z", duration_minutes: null, assessment_id: null, kind: "assessment",
    });
  });

  it("sends a link and a time allowed, and nothing else", async () => {
    boot({ [PATCH]: patched });
    await updateOnlineExamPaper("p1", { durationMinutes: 90, examId: A1 });
    expect(api.callsTo(PATCH)[0]!.body).toEqual({ duration_minutes: 90, assessment_id: A1 });
  });

  it("switches to read only with the text, no questions and no time allowed", async () => {
    boot({ [PATCH]: patched });
    await updateOnlineExamPaper("p1", { mode: "read", body: "  The paper.  ", durationMinutes: null, clearQuestions: true });
    expect(api.callsTo(PATCH)[0]!.body).toEqual({ mode: "read", body: "The paper.", duration_minutes: null, questions: null });
  });

  it("switches back to online with the text cleared, and new questions replace the set and set the total", async () => {
    boot({ [PATCH]: patched });
    await updateOnlineExamPaper("p1", { mode: "online", body: "", questions: [choice] });
    expect(api.callsTo(PATCH)[0]!.body).toEqual({
      mode: "online", body: "", max_score: 2, questions: [{ id: "q1", prompt: "2 + 2?", kind: "mcq", options: ["3", "4"], correct_answer: "4", points: 2 }],
    });
  });

  it("sends nothing when nothing is given", async () => {
    boot({ [PATCH]: patched });
    await updateOnlineExamPaper("p1", {});
    expect(api.calls).toHaveLength(0);
  });

  it.each([
    ["a closing time at or before the opening time", { opensAt: "2026-05-05T10:00:00Z", closesAt: "2026-05-05T09:00:00Z" }, "The paper has to close after it opens."],
    ["a time allowed of 601", { durationMinutes: 601 }, "The time allowed must be a whole number of minutes, 1 to 600."],
    ["instructions over 4,000 characters", { instructions: "y".repeat(4001) }, "Keep the instructions to 4000 characters or fewer."],
    ["a read-only switch with no text", { mode: "read" as const, body: " " }, "Type the paper in: a read-only paper needs its text."],
  ])("refuses %s before any request", async (_name, changes, message) => {
    boot({ [PATCH]: patched });
    await expect(updateOnlineExamPaper("p1", changes)).rejects.toThrow(message);
    expect(api.calls).toHaveLength(0);
  });

  it("turns the mode lock after an attempt into 'started', and keeps the API's own words for a link it refuses", async () => {
    boot({ [PATCH]: refused("conflict", 409, "Exam content cannot be changed after an attempt has started") });
    const started = await updateOnlineExamPaper("p1", { mode: "read", body: "x", clearQuestions: true }).catch((e: unknown) => e);
    expect(started).toBeInstanceOf(ExamPaperChangeRefused);
    expect((started as ExamPaperChangeRefused).reason).toBe("started");
    expect((started as Error).message).toMatch(/whether it is sat online or read only/);

    for (const message of [
      "That exam is archived, so a paper cannot count towards it",
      "That exam's marks are already published, so a paper cannot count towards it",
      "That exam is not of the current term, so a paper cannot count towards it",
    ]) {
      api.on(PATCH, refused("conflict", 409, message));
      const err = await updateOnlineExamPaper("p1", { examId: A1 }).catch((e: unknown) => e);
      expect(err).not.toBeInstanceOf(ExamPaperChangeRefused);
      expect(isApiError(err) && err.message).toBe(message);
    }
    api.on(PATCH, refused("conflict", 409, "Archived exam papers cannot be changed"));
    const archived = await updateOnlineExamPaper("p1", { examId: A1 }).catch((e: unknown) => e);
    expect((archived as ExamPaperChangeRefused).reason).toBe("archived");
  });
});

describe("apiPaperFieldChanges (what the editor sends)", () => {
  const saved = {
    kind: "exam" as const, mode: "online" as const, instructions: "Be quick", opensAt: "2026-05-05T08:00:00.000Z", opensWhenPublished: false,
    closesAt: "2026-05-05T10:00:00.000Z", durationMinutes: 60, examId: null,
  };
  const same = { kind: "exam" as const, mode: "online" as const, instructions: "Be quick", body: "", opensAt: saved.opensAt, closesAt: saved.closesAt, durationMinutes: 60, examId: null };

  it("is empty when nothing changed, comparing times as instants and instructions without edge spaces", () => {
    expect(apiPaperFieldChanges(saved, "", same)).toEqual({});
    expect(apiPaperFieldChanges(saved, "", { ...same, opensAt: "2026-05-05T11:00:00+03:00", instructions: " Be quick " })).toEqual({});
  });

  it("names exactly what changed, and clears with null", () => {
    expect(apiPaperFieldChanges(saved, "", { ...same, kind: "assessment", instructions: "", closesAt: null, durationMinutes: null, examId: A1 })).toEqual({
      kind: "assessment", instructions: "", closesAt: null, durationMinutes: null, examId: A1,
    });
  });

  it("does not call a never-set opening time a change, and sets one when the person picks it", () => {
    const never = { ...saved, opensAt: "2026-05-03T08:00:00.000Z", opensWhenPublished: true };
    expect(apiPaperFieldChanges(never, "", { ...same, opensAt: null })).toEqual({});
    expect(apiPaperFieldChanges(never, "", { ...same, opensAt: "2026-05-06T08:00:00.000Z" })).toEqual({ opensAt: "2026-05-06T08:00:00.000Z" });
    expect(apiPaperFieldChanges(saved, "", { ...same, opensAt: null })).toEqual({ opensAt: null });
  });

  it("carries what the API needs when the mode switches: to read, the text, no questions and no time allowed; to online, no text", () => {
    expect(apiPaperFieldChanges(saved, "", { ...same, mode: "read", body: "The paper", durationMinutes: 60 })).toEqual({
      mode: "read", body: "The paper", clearQuestions: true, durationMinutes: null,
    });
    const read = { ...saved, mode: "read" as const, durationMinutes: null };
    expect(apiPaperFieldChanges(read, "The paper", { ...same, mode: "online", durationMinutes: 30 })).toEqual({ mode: "online", body: "", durationMinutes: 30 });
  });

  it("sends the text of a read-only paper only when it was edited", () => {
    const read = { ...saved, mode: "read" as const, durationMinutes: null };
    const edited = { ...same, mode: "read" as const, durationMinutes: null };
    expect(apiPaperFieldChanges(read, "The paper", { ...edited, body: "The paper \n" })).toEqual({});
    expect(apiPaperFieldChanges(read, "The paper", { ...edited, body: "The paper, changed" })).toEqual({ body: "The paper, changed" });
  });
});

describe("the text of a paper, and the exams it can count towards", () => {
  it("reads a paper's text from its own read (no list carries it), and never gets questions", async () => {
    boot({ [`GET ${PAPERS}/p1`]: { body: { paper: paperRow({ mode: "read", has_body: true, body: "Read chapter 3." }) } } });
    expect(await fetchPaperContent("p1")).toEqual({ body: "Read chapter 3.", questions: [] });
    api.on(`GET ${PAPERS}/p1`, { body: { paper: paperRow({ body: null }) } });
    expect(await fetchPaperContent("p1")).toEqual({ body: "", questions: [] });
  });

  const assessment = (o: Record<string, unknown>) => ({
    id: A1, tenantId: T, class_id: C1, subject_id: S1, term_id: TERM, title: "Mid-term", kind: "exam", max_score: "100", status: "draft", published_at: null,
    archived_at: null, marks_entered: 0, version: 1, ...stamp, ...o,
  });
  const term = (id: string, current: boolean) => ({ id, tenantId: T, academic_year_id: YEAR, index: 1, label: "Term", starts_on: "2026-01-05", ends_on: "2026-04-01", is_current: current, ...stamp });

  it("lists the DRAFT exams of this class and subject in the current term, by title, asking for just that class and term", async () => {
    boot({
      [`GET ${P}/academic-terms`]: list("terms", [term(OLD_TERM, false), term(TERM, true)]),
      [`GET ${P}/assessments`]: list("assessments", [
        assessment({ id: "a-zeta", title: "Zeta" }),
        assessment({ id: "a-alpha", title: "Alpha", max_score: "50" }),
        assessment({ id: "a-pub", title: "Published", status: "published" }),
        assessment({ id: "a-closed", title: "Closed", status: "closed" }),
        assessment({ id: "a-arch", title: "Archived", archived_at: "2026-05-01T00:00:00Z" }),
        assessment({ id: "a-hw", title: "Homework", kind: "homework" }),
        assessment({ id: "a-other", title: "Other subject", subject_id: S2 }),
      ]),
    });
    expect(await fetchLinkableExams(T, C1, S1)).toEqual([{ id: "a-alpha", name: "Alpha", outOf: 50 }, { id: "a-zeta", name: "Zeta", outOf: 100 }]);
    const q = api.callsTo(`GET ${P}/assessments`)[0]!.query;
    expect(q.get("classId")).toBe(C1);
    expect(q.get("termId")).toBe(TERM);
  });

  it("offers none without a current term, without a class or subject, or when the login may not read the Gradebook; other errors surface", async () => {
    boot({ [`GET ${P}/academic-terms`]: list("terms", [term(OLD_TERM, false)]) });
    expect(await fetchLinkableExams(T, C1, S1)).toEqual([]);
    expect(await fetchLinkableExams(T, "", S1)).toEqual([]);
    expect(await fetchLinkableExams(T, C1, "")).toEqual([]);
    api.on(`GET ${P}/academic-terms`, refused("forbidden", 403));
    expect(await fetchLinkableExams(T, C1, S1)).toEqual([]);
    api.on(`GET ${P}/academic-terms`, refused("internal_error", 500, "boom"));
    await expect(fetchLinkableExams(T, C1, S1)).rejects.toThrow("boom");
  });
});
