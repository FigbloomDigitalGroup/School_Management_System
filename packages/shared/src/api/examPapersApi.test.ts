import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "../backend";
import { NotOnApiError, canManageExamPapers, examPapersCapabilities } from "../capabilities";
import {
  createExamPaper, createOnlineExamPaper, deleteExamPaper, fetchCurrentTermExams, fetchExamPapers, fetchMyTeachingPairs,
  fetchPaperScripts, markExamAttempt, paperStatus, releaseExamResults, saveExamQuestions, savePaperBody,
  savedPaperPublishProblem, sendExamScoresToGradebook, setPaperFile, setPaperPublished, updateExamPaper, updateOnlineExamPaper,
  ExamPaperChangeRefused, type QuestionDraft,
} from "../examPapers";
import { fetchClassSizes } from "../homework";
import { fetchSchoolClassOptions, fetchSchoolSubjectOptions } from "../teacherData";
import { BASE, createFakeApi, type FakeApi, type FakeReply, type FakeRoute } from "../testing/fakeApi";
import { apiQuestionsFromDrafts } from "./examPapersApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { isApiError } from "./errors";
import { clearTeachingLookups } from "./teachingLookups";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const YEAR = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const C1 = "c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1";
const C2 = "c2c2c2c2-c2c2-4c2c-8c2c-c2c2c2c2c2c2";
const S1 = "s1s1s1s1-s1s1-4s1s-8s1s-s1s1s1s1s1s1";
const S2 = "s2s2s2s2-s2s2-4s2s-8s2s-s2s2s2s2s2s2";
const L1 = "10000001-1111-4111-8111-111111111111";
const L2 = "10000002-1111-4111-8111-111111111111";
const U1 = "30000001-1111-4111-8111-111111111111";

const stamp = { created_at: "2026-05-01T08:00:00Z", updated_at: "2026-05-01T08:00:00Z" };
const year = (o: Record<string, unknown> = {}) => ({
  id: YEAR, tenantId: T, label: "2026", starts_on: "2026-01-01", ends_on: "2026-12-31", is_current: true, ...stamp, ...o,
});
const clsRow = (o: Record<string, unknown> = {}) => ({
  id: C1, tenantId: T, academic_year_id: YEAR, name: "Form 2 East", form_level: 2, stream: "East",
  education_level: "secondary", class_teacher_staff_id: null, active: true, ...stamp, ...o,
});
const subRow = (o: Record<string, unknown> = {}) => ({
  id: S1, tenantId: T, code: "MATH", name: "Mathematics", active: true, ...stamp, ...o,
});
const learnerRow = (o: Record<string, unknown> = {}) => ({
  id: L1, tenantId: T, admission_no: "ADM001", full_name: "Amina Otieno", gender: "female",
  date_of_birth: "2010-03-01", boarding: false, active: true, archived_at: null, ...stamp, ...o,
});
const page = (next: string | null = null) => ({ limit: 200, next_cursor: next });
const list = (key: string, items: unknown[], next: string | null = null): FakeReply => ({ body: { [key]: items, page: page(next) } });
const refused = (code: string, status: number, message = "no") => ({ status, body: { error: { code, message } } });

const P = `/v1/tenants/${T}`;
let api: FakeApi;

// Someone who reads the whole school's academics and learners (a school admin) unless a test says otherwise.
const ADMIN_PERMS: FakeRoute = list("items", ["resource.academics.read", "resource.learner.read"]);

function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi({ "GET /v1/rbac/permissions": ADMIN_PERMS, ...routes });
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

const choiceDraft: QuestionDraft = {
  kind: "choice",
  prompt: "  Symbol for sodium?  ",
  options: [" Na ", " S "],
  points: 2,
  correctOption: 0,
  modelAnswer: "",
};

describe("apiQuestionsFromDrafts", () => {
  it("maps multiple-choice drafts to strict API mcq questions with correct_answer text", () => {
    expect(apiQuestionsFromDrafts([choiceDraft])).toEqual([
      { id: "q1", prompt: "Symbol for sodium?", kind: "mcq", options: ["Na", "S"], correct_answer: "Na", points: 2 },
    ]);
  });

  it("rejects written questions, long prompts/options, and missing correct option", () => {
    expect(() => apiQuestionsFromDrafts([{ ...choiceDraft, kind: "short" }])).toThrow("only multiple-choice");
    expect(() => apiQuestionsFromDrafts([{ ...choiceDraft, prompt: "x".repeat(1001) }])).toThrow("1000 characters");
    expect(() => apiQuestionsFromDrafts([{ ...choiceDraft, options: ["x".repeat(201), "b"] }])).toThrow("200 characters");
    expect(() => apiQuestionsFromDrafts([{ ...choiceDraft, correctOption: null }])).toThrow("pick the correct option");
  });
});

describe("fetchExamPapers and createOnlineExamPaper on API", () => {
  it("lists papers across pages and resolves class and subject names", async () => {
    boot({
      [`GET ${P}/online-exam-papers`]: (req) => (
        req.query.get("cursor")
          ? list("papers", [
              { id: "p2", tenantId: T, class_id: C2, subject_id: S2, title: "Paper 2", max_score: "50", created_at: "2026-05-02T08:00:00Z", questions: null },
            ])
          : list("papers", [
              { id: "p1", tenantId: T, class_id: C1, subject_id: S1, title: "Paper 1", max_score: "40", created_at: "2026-05-03T08:00:00Z", questions: [{}] },
            ], "next-1")
      ),
      [`GET ${P}/academic-years`]: list("academic_years", [year()]),
      [`GET ${P}/classes`]: list("classes", [clsRow({ id: C1, name: "Form 2 East" }), clsRow({ id: C2, name: "Form 1 West" })]),
      [`GET ${P}/subjects`]: list("subjects", [subRow({ id: S1, name: "Mathematics" }), subRow({ id: S2, name: "Biology" })]),
    });

    const rows = await fetchExamPapers(T);
    expect(rows.map((r) => ({ id: r.id, title: r.title, className: r.className, subjectName: r.subjectName, maxScore: r.maxScore, questionCount: r.questionCount }))).toEqual([
      { id: "p1", title: "Paper 1", className: "Form 2 East", subjectName: "Mathematics", maxScore: 40, questionCount: 1 },
      { id: "p2", title: "Paper 2", className: "Form 1 West", subjectName: "Biology", maxScore: 50, questionCount: 0 },
    ]);
  });

  it("reads a teacher's papers from /me/teaching when they lack the Academics area, never the school-wide list", async () => {
    const server = boot({
      "GET /v1/rbac/permissions": list("items", ["resource.teaching.read", "tenant.read"]),
      [`GET ${P}/me/teaching/online-exam-papers`]: list("papers", [
        { id: "p1", tenantId: T, class_id: C1, subject_id: S1, title: "Paper 1", max_score: "40", created_at: "2026-05-03T08:00:00Z", published_at: null },
      ]),
      [`GET ${P}/academic-years`]: list("academic_years", [year()]),
      [`GET ${P}/classes`]: list("classes", [clsRow({ id: C1, name: "Form 2 East" })]),
      [`GET ${P}/subjects`]: list("subjects", [subRow({ id: S1, name: "Mathematics" })]),
    });

    const rows = await fetchExamPapers(T);
    expect(rows.map((r) => [r.id, r.className, r.subjectName, r.publishedAt])).toEqual([["p1", "Form 2 East", "Mathematics", null]]);
    expect(server.callsTo(`GET ${P}/online-exam-papers`)).toEqual([]);
  });

  it("tolerates 403 on classes/subjects when listing papers", async () => {
    boot({
      [`GET ${P}/online-exam-papers`]: list("papers", [
        { id: "p1", tenantId: T, class_id: C1, subject_id: S1, title: "Paper 1", max_score: "100", created_at: "2026-05-03T08:00:00Z" },
      ]),
      [`GET ${P}/academic-years`]: refused("forbidden", 403),
      [`GET ${P}/classes`]: refused("forbidden", 403),
      [`GET ${P}/subjects`]: refused("forbidden", 403),
    });

    const rows = await fetchExamPapers(T);
    expect(rows[0]!.className).toBe("—");
    expect(rows[0]!.subjectName).toBe("—");
  });

  it("creates an online paper with inline questions or explicit maxScore", async () => {
    const server = boot({
      [`POST ${P}/online-exam-papers`]: {
        status: 201,
        body: { paper: { id: "new-1", tenantId: T, class_id: C1, subject_id: S1, title: "Mid-term", max_score: "2", created_at: "2026-05-03T08:00:00Z" } },
      },
    });

    const id1 = await createOnlineExamPaper(T, { classId: C1, subjectId: S1, title: "  Mid-term  ", maxScore: 100, questions: [choiceDraft] });
    expect(id1).toBe("new-1");
    expect(server.calls[0]!.body).toEqual({
      class_id: C1,
      subject_id: S1,
      title: "Mid-term",
      max_score: 2,
      questions: [{ id: "q1", prompt: "Symbol for sodium?", kind: "mcq", options: ["Na", "S"], correct_answer: "Na", points: 2 }],
    });

    await createOnlineExamPaper(T, { classId: C1, subjectId: S1, title: "Paper B", maxScore: 50, questions: [] });
    expect(server.calls[1]!.body).toEqual({
      class_id: C1,
      subject_id: S1,
      title: "Paper B",
      max_score: 50,
      questions: null,
    });
  });
});

describe("school options and class sizes on API", () => {
  it("lists sorted class/subject options and counts active learners per class", async () => {
    boot({
      [`GET ${P}/academic-years`]: list("academic_years", [year()]),
      [`GET ${P}/classes`]: list("classes", [clsRow({ id: C2, name: "Form 1 West" }), clsRow({ id: C1, name: "Form 2 East" })]),
      [`GET ${P}/subjects`]: list("subjects", [subRow({ id: S1, name: "Mathematics" }), subRow({ id: S2, name: "Biology" })]),
      [`GET ${P}/class-memberships`]: list("memberships", [
        { id: "m1", tenantId: T, learner_id: L1, class_id: C1, academic_year_id: YEAR, active: true, ...stamp },
        { id: "m2", tenantId: T, learner_id: L2, class_id: C1, academic_year_id: YEAR, active: true, ...stamp },
      ]),
      [`GET ${P}/learners`]: list("learners", [learnerRow({ id: L1 })]), // L2 archived/inactive
    });

    expect(await fetchSchoolClassOptions(T)).toEqual([
      { id: C2, name: "Form 1 West" },
      { id: C1, name: "Form 2 East" },
    ]);
    expect(await fetchSchoolSubjectOptions(T)).toEqual([
      { id: S2, name: "Biology" },
      { id: S1, name: "Mathematics" },
    ]);
    expect(await fetchClassSizes([C1, C2])).toEqual({ [C1]: 1, [C2]: 0 });
  });
});

describe("class sizes for a teacher who may not read the learner list", () => {
  it("counts the active learners of their classes from /me/teaching/learners, without reading /learners or the memberships", async () => {
    const server = boot({
      "GET /v1/rbac/permissions": list("items", ["resource.teaching.read", "tenant.read"]),
      [`GET ${P}/me/teaching/learners`]: list("learners", [
        { learner_id: L1, full_name: "Amina Otieno", admission_no: "ADM001", class_id: C1 },
        { learner_id: L2, full_name: "Brian Mutiso", admission_no: "ADM002", class_id: C1 },
        { learner_id: L1, full_name: "Amina Otieno", admission_no: "ADM001", class_id: C1 },
      ]),
    });

    expect(await fetchClassSizes([C1, C2])).toEqual({ [C1]: 2, [C2]: 0 });
    expect(server.callsTo(`GET ${P}/learners`)).toEqual([]);
    expect(server.callsTo(`GET ${P}/class-memberships`)).toEqual([]);
  });
});

describe("examPapersCapabilities and NotOnApiError guards", () => {
  it("hides unpublish on API and guards the Supabase-only mutations (the API build edits a paper through the online-paper calls)", async () => {
    // The Supabase build keeps every control it had: draft, publish AND unpublish, and the editor that saves in steps.
    expect(examPapersCapabilities()).toEqual({
      readMode: true, scheduling: true, fileAttachments: true, examLink: true, draftWorkflow: true, unpublishPaper: true,
      editPaper: true, deletePaper: true, writtenQuestions: true, scripts: true, promptMaxChars: 4000, oneStepCreate: false,
    });

    initBackend({ kind: "api", apiUrl: BASE });
    // W0.1: a paper is a draft until published (draftWorkflow is on), but there is no unpublish (unpublishPaper stays off).
    // W1.3: editPaper (PATCH) and deletePaper (which archives) are on. W2.12 (migration 156): read-only papers, the window and time allowed and the
    // exam link are on; a PDF (fileAttachments, F3) and the written questions and scripts (W2.13) are now on too.
    expect(examPapersCapabilities()).toEqual({
      readMode: true, scheduling: true, fileAttachments: true, examLink: true, draftWorkflow: true, unpublishPaper: false,
      editPaper: true, deletePaper: true, writtenQuestions: true, scripts: true, promptMaxChars: 1000, oneStepCreate: true,
    });
    expect(await fetchCurrentTermExams(T)).toEqual([]);

    const sampleInput = {
      kind: "exam" as const, title: "Test", instructions: "", classId: C1, subjectId: S1, examId: null,
      mode: "online" as const, body: "", opensAt: "2026-05-01T08:00:00Z", closesAt: null, durationMinutes: 60,
    };
    await expect(createExamPaper(T, sampleInput)).rejects.toThrow(NotOnApiError);
    await expect(updateExamPaper("p1", sampleInput)).rejects.toThrow(NotOnApiError);
    await expect(savePaperBody("p1", "body")).rejects.toThrow(NotOnApiError);
    await expect(setPaperFile("p1", null)).rejects.toThrow(NotOnApiError);
    await expect(saveExamQuestions("p1", [choiceDraft])).rejects.toThrow(NotOnApiError);
    await expect(setPaperPublished("p1", false)).rejects.toThrow(NotOnApiError);
    await expect(fetchPaperScripts({ id: "p1", classId: C1, mode: "online" })).rejects.toThrow(NotOnApiError);
    await expect(markExamAttempt("a1", {}, {}, "")).rejects.toThrow(NotOnApiError);
    await expect(releaseExamResults("p1", true)).rejects.toThrow(NotOnApiError);
    await expect(sendExamScoresToGradebook("p1")).rejects.toThrow(NotOnApiError);
  });

  it("loads teacher teaching pairs via /staff/me and checks canManageExamPapers", async () => {
    expect(canManageExamPapers([], "teacher")).toBe(true);

    const ST1 = "d1d1d1d1-d1d1-4d1d-8d1d-d1d1d1d1d1d1";
    const ST2 = "d2d2d2d2-d2d2-4d2d-8d2d-d2d2d2d2d2d2";
    boot({
      [`GET ${P}/staff/me`]: {
        body: { staff: { id: ST1, tenantId: T, userId: U1, full_name: "Teacher", classification: "teacher", staff_title: null, phone: null, active: true, archived_at: null, ...stamp } },
      },
      [`GET ${P}/staff`]: refused("forbidden", 403),
      [`GET ${P}/teaching-assignments`]: list("assignments", [
        { id: "a1", tenantId: T, class_id: C1, subject_id: S1, staff_member_id: ST1, active: true, ...stamp },
        { id: "a2", tenantId: T, class_id: C2, subject_id: S2, staff_member_id: ST1, active: false, ...stamp },
        { id: "a3", tenantId: T, class_id: C2, subject_id: S1, staff_member_id: ST2, active: true, ...stamp },
      ]),
    });

    const pairs = await fetchMyTeachingPairs(U1);
    expect([...pairs]).toEqual([`${C1}:${S1}`]);
    // A teacher manages the papers of the class and subject they are assigned to (the API checks the assignment on every write).
    expect(canManageExamPapers([], "teacher")).toBe(true);
    expect(canManageExamPapers([], "parent")).toBe(false);
    expect(canManageExamPapers(["academics"], "teacher")).toBe(true);
    expect(canManageExamPapers([], "school_admin")).toBe(true);

    boot({ [`GET ${P}/staff/me`]: refused("not_found", 404) });
    expect((await fetchMyTeachingPairs(U1)).size).toBe(0);
  });
});

describe("publishing an exam paper on API (W0.1)", () => {
  const paperRow = (o: Record<string, unknown> = {}) => ({
    id: "p1", tenantId: T, class_id: C1, subject_id: S1, title: "Paper 1", max_score: "40",
    created_at: "2026-05-03T08:00:00Z", published_at: null, ...o,
  });
  const lookups = {
    [`GET ${P}/academic-years`]: list("academic_years", [year()]),
    [`GET ${P}/classes`]: list("classes", [clsRow()]),
    [`GET ${P}/subjects`]: list("subjects", [subRow()]),
  };

  it("reads publishedAt from the API, never from the creation time (a new paper is a draft)", async () => {
    const noField: Record<string, unknown> = paperRow({ id: "old-server" });
    delete noField.published_at; // an API from before migration 110: still a draft, never "created_at"
    boot({
      [`GET ${P}/online-exam-papers`]: list("papers", [
        paperRow({ id: "draft", published_at: null }),
        paperRow({ id: "live", published_at: "2026-05-04T09:30:00Z" }),
        noField,
      ]),
      ...lookups,
    });
    const rows = await fetchExamPapers(T);
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect(byId.draft!.publishedAt).toBeNull();
    expect(byId.live!.publishedAt).toBe("2026-05-04T09:30:00Z");
    expect(byId["old-server"]!.publishedAt).toBeNull();
    // A paper with no `opens_at` opens when it is published (W2.12), so that is its opening time; a draft shows its creation time but says it was never set.
    expect(byId.live!.opensAt).toBe("2026-05-04T09:30:00Z");
    expect(byId.live!.opensWhenPublished).toBe(true);
    expect(byId.draft!.opensAt).toBe("2026-05-03T08:00:00Z");
  });

  it("shows Draft for an unpublished paper and not-Draft once it is published", async () => {
    boot({
      [`GET ${P}/online-exam-papers`]: list("papers", [paperRow({ id: "draft" }), paperRow({ id: "live", published_at: "2026-05-04T09:30:00Z" })]),
      ...lookups,
    });
    const [draft, live] = await fetchExamPapers(T);
    const now = Date.parse("2026-05-10T00:00:00Z");
    expect(paperStatus(draft!, now)).toEqual({ label: "Draft", tone: "muted" });
    expect(paperStatus(live!, now).label).not.toBe("Draft");
  });

  it("creating a paper does not publish it: one POST and no publish call", async () => {
    const server = boot({
      [`POST ${P}/online-exam-papers`]: {
        status: 201,
        body: { paper: { id: "new-1", tenantId: T, class_id: C1, subject_id: S1, title: "Mid-term", max_score: "2", created_at: "2026-05-03T08:00:00Z", published_at: null } },
      },
    });
    const id = await createOnlineExamPaper(T, { classId: C1, subjectId: S1, title: "Mid-term", maxScore: 2, questions: [choiceDraft] });
    expect(id).toBe("new-1");
    expect(server.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`POST ${P}/online-exam-papers`]);
  });

  it("publishing calls POST .../publish for the open school, with no body, and may be repeated", async () => {
    const server = boot({
      [`POST ${P}/online-exam-papers/p1/publish`]: { body: { paper: paperRow({ published_at: "2026-05-04T09:30:00Z" }) } },
    });
    await setPaperPublished("p1", true);
    await setPaperPublished("p1", true); // the API keeps the first time; a second press is harmless
    expect(server.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `POST ${P}/online-exam-papers/p1/publish`,
      `POST ${P}/online-exam-papers/p1/publish`,
    ]);
    expect(server.calls[0]!.body).toBeUndefined();
    expect(server.calls[0]!.headers["x-tenant-id"]).toBe(T);
  });

  it("there is no unpublish on the API: the request is refused before any call is made", async () => {
    const server = boot({});
    await expect(setPaperPublished("p1", false)).rejects.toThrow(NotOnApiError);
    expect(server.calls).toHaveLength(0);
    expect(examPapersCapabilities().unpublishPaper).toBe(false);
  });

  it("a refused publish reaches the screen as an error (no Academics write right, or a paper that is not here)", async () => {
    boot({
      [`POST ${P}/online-exam-papers/p1/publish`]: refused("forbidden", 403, "You do not have permission"),
      [`POST ${P}/online-exam-papers/gone/publish`]: refused("not_found", 404, "Exam paper not found"),
    });
    const forbidden = await setPaperPublished("p1", true).catch((e: unknown) => e);
    expect(isApiError(forbidden) && forbidden.code).toBe("forbidden");
    const missing = await setPaperPublished("gone", true).catch((e: unknown) => e);
    expect(isApiError(missing) && missing.code).toBe("not_found");
  });

  it("a created paper moves Draft to published in the list (create, list, publish, list)", async () => {
    let publishedAt: string | null = null;
    boot({
      [`POST ${P}/online-exam-papers`]: {
        status: 201,
        body: { paper: paperRow({ id: "n1", title: "ZZW01 paper", published_at: null }) },
      },
      [`GET ${P}/online-exam-papers`]: () => list("papers", [paperRow({ id: "n1", title: "ZZW01 paper", published_at: publishedAt })]),
      [`POST ${P}/online-exam-papers/n1/publish`]: () => {
        publishedAt ??= "2026-05-04T09:30:00Z";
        return { body: { paper: paperRow({ id: "n1", published_at: publishedAt }) } };
      },
      ...lookups,
    });
    const now = Date.parse("2026-05-10T00:00:00Z");
    const id = await createOnlineExamPaper(T, { classId: C1, subjectId: S1, title: "ZZW01 paper", maxScore: 2, questions: [choiceDraft] });
    expect(paperStatus((await fetchExamPapers(T))[0]!, now).label).toBe("Draft");
    await setPaperPublished(id, true);
    const after = (await fetchExamPapers(T))[0]!;
    expect(after.publishedAt).toBe("2026-05-04T09:30:00Z");
    expect(paperStatus(after, now).label).not.toBe("Draft");
  });

  it("savedPaperPublishProblem: the API list carries no questions, so it makes no claim (Supabase still checks)", async () => {
    const server = boot({});
    expect(await savedPaperPublishProblem({ id: "p1", mode: "online", filePath: null, questionCount: 0 })).toBeNull();
    expect(server.calls).toHaveLength(0);

    initBackend({ kind: "supabase" });
    expect(await savedPaperPublishProblem({ id: "p1", mode: "online", filePath: null, questionCount: 0 })).toBe("Add at least one question before publishing.");
    expect(await savedPaperPublishProblem({ id: "p1", mode: "online", filePath: null, questionCount: 3 })).toBeNull();
  });
});

describe("editing and archiving an exam paper on API (W1.3)", () => {
  const paperRow = (o: Record<string, unknown> = {}) => ({
    id: "p1", tenantId: T, class_id: C1, subject_id: S1, title: "Paper 1", max_score: "40",
    created_at: "2026-05-03T08:00:00Z", published_at: null, archived_at: null, ...o,
  });
  const KEY = /^[A-Za-z0-9._-]{8,64}$/;
  const patched = (o: Record<string, unknown> = {}) => ({ body: { paper: paperRow(o) } });
  const second: QuestionDraft = { kind: "choice", prompt: "Capital of Kenya?", options: ["Nairobi", "Mombasa", "Kisumu"], points: 3, correctOption: 0, modelAnswer: "" };

  it("sends only the title, tidied, and nothing else", async () => {
    const server = boot({ [`PATCH ${P}/online-exam-papers/p1`]: patched({ title: "Paper 1B" }) });
    await updateOnlineExamPaper("p1", { title: "  Paper   1B  " });
    const calls = server.callsTo(`PATCH ${P}/online-exam-papers/p1`);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ title: "Paper 1B" });
    expect(calls[0]!.headers["x-tenant-id"]).toBe(T);
  });

  it("sends the score ceiling alone as max_score", async () => {
    const server = boot({ [`PATCH ${P}/online-exam-papers/p1`]: patched({ max_score: "80" }) });
    await updateOnlineExamPaper("p1", { maxScore: 80 });
    expect(server.calls[0]!.body).toEqual({ max_score: 80 });
  });

  it("replaces the questions with the whole set and sets max_score to their total, whatever ceiling was given", async () => {
    const server = boot({ [`PATCH ${P}/online-exam-papers/p1`]: patched({ max_score: "5" }) });
    await updateOnlineExamPaper("p1", { title: "Paper 1", maxScore: 999, questions: [choiceDraft, second] });
    expect(server.calls[0]!.body).toEqual({
      title: "Paper 1",
      max_score: 5,
      questions: [
        { id: "q1", prompt: "Symbol for sodium?", kind: "mcq", options: ["Na", "S"], correct_answer: "Na", points: 2 },
        { id: "q2", prompt: "Capital of Kenya?", kind: "mcq", options: ["Nairobi", "Mombasa", "Kisumu"], correct_answer: "Nairobi", points: 3 },
      ],
    });
  });

  it("sends nothing when nothing is given", async () => {
    const server = boot({});
    await updateOnlineExamPaper("p1", {});
    expect(server.calls).toHaveLength(0);
  });

  it("checks the title, ceiling and questions before any request", async () => {
    const server = boot({});
    await expect(updateOnlineExamPaper("p1", { title: "   " })).rejects.toThrow("Give the paper a title");
    await expect(updateOnlineExamPaper("p1", { title: "x".repeat(161) })).rejects.toThrow("160 characters");
    await expect(updateOnlineExamPaper("p1", { maxScore: 0 })).rejects.toThrow("Total marks");
    await expect(updateOnlineExamPaper("p1", { maxScore: 10001 })).rejects.toThrow("Total marks");
    await expect(updateOnlineExamPaper("p1", { maxScore: Number.NaN })).rejects.toThrow("Total marks");
    await expect(updateOnlineExamPaper("p1", { questions: [] })).rejects.toThrow("at least one question");
    await expect(updateOnlineExamPaper("p1", { questions: [{ ...choiceDraft, kind: "short" }] })).rejects.toThrow("only multiple-choice");
    await expect(updateOnlineExamPaper("p1", { questions: [{ ...choiceDraft, correctOption: null }] })).rejects.toThrow("pick the correct option");
    expect(server.calls).toHaveLength(0);
  });

  it("says in words that a started paper keeps its marks and questions but not its title (409 'attempt')", async () => {
    boot({
      [`PATCH ${P}/online-exam-papers/p1`]: refused("conflict", 409, "Exam content cannot be changed after an attempt has started"),
    });
    const err = await updateOnlineExamPaper("p1", { maxScore: 90 }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExamPaperChangeRefused);
    expect((err as ExamPaperChangeRefused).reason).toBe("started");
    expect((err as Error).message).toBe("A learner has already started this paper, so its total marks, its questions and whether it is sat online or read only can no longer change. Everything else, such as the title, instructions and times, still can.");
  });

  it("says in words that an archived paper cannot be changed (409 'archived')", async () => {
    boot({ [`PATCH ${P}/online-exam-papers/p1`]: refused("conflict", 409, "Archived exam papers cannot be changed") });
    const err = await updateOnlineExamPaper("p1", { title: "New" }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ExamPaperChangeRefused);
    expect((err as ExamPaperChangeRefused).reason).toBe("archived");
    expect((err as Error).message).toBe("This paper has been archived, so it can't be changed.");
  });

  it("lets every other refusal through untouched: no Academics write right, a paper that is gone, any other conflict", async () => {
    boot({
      [`PATCH ${P}/online-exam-papers/p1`]: refused("forbidden", 403, "You do not have permission"),
      [`PATCH ${P}/online-exam-papers/gone`]: refused("not_found", 404, "Exam paper not found"),
      [`PATCH ${P}/online-exam-papers/odd`]: refused("conflict", 409, "Something else is wrong"),
    });
    const forbidden = await updateOnlineExamPaper("p1", { title: "T" }).catch((e: unknown) => e);
    expect(isApiError(forbidden) && forbidden.code).toBe("forbidden");
    const missing = await updateOnlineExamPaper("gone", { title: "T" }).catch((e: unknown) => e);
    expect(isApiError(missing) && missing.code).toBe("not_found");
    const odd = await updateOnlineExamPaper("odd", { title: "T" }).catch((e: unknown) => e);
    expect(odd).not.toBeInstanceOf(ExamPaperChangeRefused);
    expect(isApiError(odd) && odd.code).toBe("conflict");
  });

  it("is for the API build only: on Supabase it makes no request", async () => {
    initBackend({ kind: "supabase" });
    await expect(updateOnlineExamPaper("p1", { title: "T" })).rejects.toThrow("API build only");
  });

  it("'Delete' archives: POST archive with a fresh idempotency key, never DELETE, at any time", async () => {
    const server = boot({
      [`POST ${P}/online-exam-papers/p1/archive`]: { body: { paper: paperRow({ archived_at: "2026-05-04T08:00:00Z" }) } },
    });
    await deleteExamPaper("p1");
    await deleteExamPaper("p1"); // idempotent on the server: a second press is harmless
    expect(server.calls.map((c) => c.method)).toEqual(["POST", "POST"]);
    expect(server.calls.every((c) => c.path === `${P}/online-exam-papers/p1/archive`)).toBe(true);
    expect(server.calls[0]!.headers["idempotency-key"]).toMatch(KEY);
    expect(server.calls[0]!.headers["idempotency-key"]).not.toBe(server.calls[1]!.headers["idempotency-key"]);
    expect(server.calls[0]!.headers["x-tenant-id"]).toBe(T);
    expect(server.calls[0]!.body).toBeUndefined();
  });

  it("passes the API's refusal to archive through", async () => {
    boot({
      [`POST ${P}/online-exam-papers/p1/archive`]: refused("forbidden", 403, "no"),
      [`POST ${P}/online-exam-papers/gone/archive`]: refused("not_found", 404, "Exam paper not found"),
    });
    await expect(deleteExamPaper("p1")).rejects.toMatchObject({ code: "forbidden" });
    await expect(deleteExamPaper("gone")).rejects.toMatchObject({ code: "not_found" });
  });

  it("needs an open school for the calls that do not carry one", async () => {
    boot({});
    setApiActiveTenant(null);
    await expect(updateOnlineExamPaper("p1", { title: "T" })).rejects.toThrow("No school is open.");
    await expect(deleteExamPaper("p1")).rejects.toThrow("No school is open.");
  });

  it("a paper edited then listed shows the new title and the new ceiling (the list is what the API returns)", async () => {
    let title = "Paper 1";
    let maxScore = "40";
    boot({
      [`PATCH ${P}/online-exam-papers/p1`]: (req) => {
        const b = req.body as { title?: string; max_score?: number };
        if (b.title) title = b.title;
        if (b.max_score) maxScore = String(b.max_score);
        return patched({ title, max_score: maxScore });
      },
      [`GET ${P}/online-exam-papers`]: () => list("papers", [paperRow({ title, max_score: maxScore })]),
      [`GET ${P}/academic-years`]: list("academic_years", [year()]),
      [`GET ${P}/classes`]: list("classes", [clsRow()]),
      [`GET ${P}/subjects`]: list("subjects", [subRow()]),
    });
    await updateOnlineExamPaper("p1", { title: "Paper 1 (revised)", maxScore: 50 });
    const [row] = await fetchExamPapers(T);
    expect(row).toMatchObject({ title: "Paper 1 (revised)", maxScore: 50 });
  });
});
