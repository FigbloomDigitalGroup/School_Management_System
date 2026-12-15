import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "../backend";
import { reportCardsCapabilities } from "../capabilities";
import { commentEdits, overlongComments, REPORT_CARD_COMMENT_MAX } from "../reportCardCommentEdits";
import {
  assessmentIdsOf, defaultReportCardOptions, fetchClassReportCards, fetchTermExams, saveReportCardComments, saveReportCards, saveTeacherComment,
  type ReportCardOptions,
} from "../reportCards";
import { BASE, createFakeApi, type FakeApi, type FakeReply, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import {
  apiFetchReportCardComments, apiPublishClassReportCard, apiReportCardRights, apiSaveReportCardComments, reportCardPostBody,
  resetCompetencyRatingVersions, COMMENT_PUT_LIMIT,
} from "./reportCardsApi";
import { createMemoryTokenStore } from "./tokenStore";

// W2.9: report card options, per-learner comments and the sections the API now puts on a card (apps/api/docs/REPORT-CARDS-OPTIONS.md).

const T = "11111111-1111-4111-8111-111111111111";
const Y1 = "22222222-2222-4222-8222-222222222222";
const TERM1 = "33333333-3333-4333-8333-333333333333";
const CLS1 = "55555555-5555-4555-8555-555555555555";
const MAT = "77777777-7777-4777-8777-777777777777";
const ENG = "78787878-7878-4787-8787-787878787878";
const L1 = "88888888-8888-4888-8888-888888888888";
const L2 = "99999999-9999-4999-8999-999999999999";
const A_MAT_MID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const A_ENG_MID = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const A_MAT_END = "cccccccc-cccc-4ccc-8ccc-cccccccccccc";
const A_ENG_END = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
const A_DRAFT = "eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee";
const A_ARCHIVED = "ffffffff-ffff-4fff-8fff-ffffffffffff";
const RC1 = "13131313-1313-4313-8313-131313131313";
const U_ADMIN = "14141414-1414-4414-8414-141414141414";

const P = `/v1/tenants/${T}`;
const page = (next: string | null = null) => ({ limit: 200, next_cursor: next });
const list = (key: string, items: unknown[], next: string | null = null): FakeReply => ({ body: { [key]: items, page: page(next) } });
const refusal = (status: number, code: string, message: string): FakeReply => ({ status, body: { error: { code, message } } });

const assessment = (o: Record<string, unknown>) => ({
  id: A_MAT_MID, tenantId: T, class_id: CLS1, subject_id: MAT, term_id: TERM1, title: "Mid Term", kind: "exam", max_score: "100.00",
  status: "published", published_at: "2026-02-20T10:00:00Z", archived_at: null, marks_entered: 2, version: 1,
  created_at: "2026-02-01T08:00:00Z", updated_at: "2026-02-20T10:00:00Z", ...o,
});
const comment = (learner: string, o: Record<string, unknown> = {}) => ({
  learner_id: learner, class_id: CLS1, term_id: TERM1, teacher_comment: null, principal_comment: null, updated_by: U_ADMIN,
  updated_at: "2026-03-01T10:00:00Z", on_published_card: null, ...o,
});

let api: FakeApi;
function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  resetCompetencyRatingVersions();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: U_ADMIN }));
  setApiActiveTenant(T);
  return api;
}
afterEach(() => {
  vi.unstubAllGlobals();
  resetApiClient();
  initBackend({ kind: "supabase" });
});

const chosen = (o: Partial<ReportCardOptions> = {}): ReportCardOptions => ({ ...defaultReportCardOptions("kcse"), ...o });

describe("the POST /report-cards body", () => {
  it("is the three-field body when nothing was chosen (older callers are unchanged)", () => {
    expect(reportCardPostBody(TERM1, CLS1)).toEqual({ term_id: TERM1, class_id: CLS1 });
  });

  it("sends assessment_ids and the options in snake_case, a false option as false, and never show_activities", () => {
    const body = reportCardPostBody(TERM1, CLS1, {
      assessmentIds: [A_MAT_MID, A_ENG_MID, A_MAT_MID],
      options: chosen({ showPosition: true, showAttendance: false, showFees: true, showActivities: true, nextTermBegins: "2026-05-04" }),
    });
    expect(body).toEqual({
      term_id: TERM1,
      class_id: CLS1,
      assessment_ids: [A_MAT_MID, A_ENG_MID],
      options: { show_position: true, show_attendance: false, show_fees: true, next_term_begins: "2026-05-04" },
    });
    expect(JSON.stringify(body)).not.toContain("activities");
  });

  it("leaves next_term_begins out when there is no date, and sends an empty exam list as an empty list", () => {
    const body = reportCardPostBody(TERM1, CLS1, { assessmentIds: [], options: chosen({ nextTermBegins: null }) });
    expect(body.assessment_ids).toEqual([]);
    expect(body.options).toEqual({ show_position: true, show_attendance: true, show_fees: false });
    expect(body.options).not.toHaveProperty("next_term_begins");
  });

  it("goes to the API through apiPublishClassReportCard and saveReportCards with the choice", async () => {
    const posted: unknown[] = [];
    boot({
      [`POST ${P}/report-cards`]: (req) => {
        posted.push(req.body);
        return {
          status: 201,
          body: { report_card: { id: RC1, tenantId: T, term_id: TERM1, class_id: CLS1, published_at: "2026-04-02T12:00:00Z", published_by: U_ADMIN,
            figures: { method: "sum_and_mean_of_published_scores", assessment_ids: [A_MAT_MID], learners: [{ learner_id: L1, sum: "80", count: 1, average: "80", grade: "A", assessment_ids: [A_MAT_MID] }],
              cbe: { assessment_ids: [], learners: [] }, competencies: { learners: [] } } } },
        };
      },
    });
    const choice = { assessmentIds: [A_MAT_MID], options: chosen({ showPosition: false, showAttendance: true }) };
    expect(await apiPublishClassReportCard(T, TERM1, CLS1, choice)).toEqual({ reportCardId: RC1, learnerCount: 1 });
    expect(await saveReportCards(T, TERM1, CLS1, [], choice)).toEqual({ saved: 1, skippedPublished: 0 });
    for (const body of posted) {
      expect(body).toEqual({
        term_id: TERM1, class_id: CLS1, assessment_ids: [A_MAT_MID],
        options: { show_position: false, show_attendance: true, show_fees: false },
      });
    }
    expect(posted).toHaveLength(2);
  });

  it("answers the API's refusals of a publish in plain words", async () => {
    let answer: FakeReply = refusal(403, "forbidden", "Missing permission");
    boot({ [`POST ${P}/report-cards`]: () => answer });
    const choice = { assessmentIds: [A_MAT_MID], options: chosen() };

    await expect(apiPublishClassReportCard(T, TERM1, CLS1, choice)).rejects.toThrow(/Only staff with Academics access can publish report cards/);
    await expect(apiPublishClassReportCard(T, TERM1, CLS1, choice)).rejects.toThrow(/Attendance access.*Finance access/);

    answer = refusal(400, "validation_error", "One of the chosen assessments is not published for this class and term");
    await expect(apiPublishClassReportCard(T, TERM1, CLS1, choice)).rejects.toThrow("One of the chosen exams is no longer published for this class and term. Reload the page and choose the exams again.");

    answer = refusal(400, "validation_error", "options.next_term_begins must be a date (YYYY-MM-DD)");
    await expect(apiPublishClassReportCard(T, TERM1, CLS1, choice)).rejects.toThrow("options.next_term_begins must be a date (YYYY-MM-DD)");

    answer = refusal(404, "not_found", "Class not found");
    await expect(apiPublishClassReportCard(T, TERM1, CLS1, choice)).rejects.toThrow("This class or term was not found. Reload the page and try again.");
  });
});

describe("the exams of a class on the API build", () => {
  const routes = (): Record<string, FakeRoute> => ({
    [`GET ${P}/assessments`]: (req) => {
      expect(req.query.get("classId")).toBe(CLS1);
      expect(req.query.get("termId")).toBe(TERM1);
      return list("assessments", [
        assessment({ id: A_MAT_END, subject_id: MAT, title: "End Term", published_at: "2026-04-01T10:00:00Z" }),
        assessment({ id: A_ENG_END, subject_id: ENG, title: "End Term", published_at: "2026-04-01T11:00:00Z", max_score: "50.00" }),
        assessment({ id: A_MAT_MID, subject_id: MAT, title: "Mid Term" }),
        assessment({ id: A_ENG_MID, subject_id: ENG, title: "Mid term " }),
        assessment({ id: A_DRAFT, subject_id: MAT, title: "CAT 2", status: "draft", published_at: null }),
        assessment({ id: A_ARCHIVED, subject_id: ENG, title: "Old CAT", archived_at: "2026-03-01T00:00:00Z" }),
      ]);
    },
  });

  it("groups the class's assessments by title: one exam per title, with the assessments behind it, and leaves archived ones out", async () => {
    boot(routes());
    const exams = await fetchTermExams(TERM1, CLS1);
    expect(exams.map((e) => [e.name, e.published])).toEqual([["Mid Term", true], ["End Term", true], ["CAT 2", false]]);
    const mid = exams[0]!;
    expect(mid.assessmentIds).toEqual([A_MAT_MID, A_ENG_MID]);
    expect(mid.publishedAssessmentIds).toEqual([A_MAT_MID, A_ENG_MID]);
    const draft = exams[2]!;
    expect(draft.assessmentIds).toEqual([A_DRAFT]);
    expect(draft.publishedAssessmentIds).toEqual([]);
    expect(exams.flatMap((e) => e.assessmentIds ?? [])).not.toContain(A_ARCHIVED);
  });

  it("does not count a closed assessment: POST /report-cards refuses it", async () => {
    boot({ [`GET ${P}/assessments`]: () => list("assessments", [assessment({ id: A_MAT_END, title: "End Term", status: "closed" })]) });
    const [exam] = await fetchTermExams(TERM1, CLS1);
    expect(exam).toMatchObject({ name: "End Term", published: false, assessmentIds: [A_MAT_END], publishedAssessmentIds: [] });
  });

  it("turns chosen exams into the assessment ids to send (counted) or to check for unpublished marks (all)", async () => {
    boot(routes());
    const exams = await fetchTermExams(TERM1, CLS1);
    const ids = exams.map((e) => e.id);
    expect(assessmentIdsOf(exams, [ids[0]!, ids[2]!], "counted")).toEqual([A_MAT_MID, A_ENG_MID]);
    expect(assessmentIdsOf(exams, [ids[0]!, ids[2]!], "all")).toEqual([A_MAT_MID, A_ENG_MID, A_DRAFT]);
    expect(assessmentIdsOf(exams, [], "counted")).toEqual([]);
  });

  it("keeps a Supabase-style exam (no assessment ids behind it) as its own id", () => {
    const exams = [{ id: "e1", name: "End", outOf: 100, published: true }];
    expect(assessmentIdsOf(exams, ["e1"], "counted")).toEqual(["e1"]);
    expect(assessmentIdsOf(exams, ["e1"], "all")).toEqual(["e1"]);
  });
});

describe("a published card read back", () => {
  const snapshot = (o: Record<string, unknown> = {}) => ({
    id: RC1, tenantId: T, term_id: TERM1, class_id: CLS1, published_at: "2026-04-02T12:00:00Z", published_by: U_ADMIN,
    figures: {
      method: "sum_and_mean_of_published_scores",
      assessment_ids: [A_MAT_MID, A_ENG_MID, A_MAT_END, A_ENG_END],
      learners: [
        { learner_id: L1, sum: "0", count: 0, average: null, grade: null, assessment_ids: [] },
        { learner_id: L2, sum: "0", count: 0, average: null, grade: null, assessment_ids: [] },
      ],
      cbe: { assessment_ids: [], learners: [] },
      competencies: { learners: [] },
      ...o,
    },
  });
  const setup = (figures: Record<string, unknown>, comments: FakeRoute) => ({
    [`GET ${P}/report-cards`]: () => list("report_cards", [snapshot(figures)]),
    [`GET ${P}`]: () => ({ body: { id: T, name: "Alliance High" } }),
    [`GET ${P}/school-profile`]: () => ({ body: { schoolProfile: { tenantId: T, name: "Alliance High", county: "Kiambu", country: "KE", accent: "#17402A" } } }),
    [`GET ${P}/academic-years`]: () => list("academic_years", [{ id: Y1, tenantId: T, label: "2026", starts_on: "2026-01-01", ends_on: "2026-12-31", is_current: true }]),
    [`GET ${P}/academic-terms`]: () => list("terms", [{ id: TERM1, tenantId: T, academic_year_id: Y1, label: "Term 1 2026", index: 1, starts_on: "2026-01-06", ends_on: "2026-04-03", is_current: true }]),
    [`GET ${P}/classes`]: () => list("classes", [{ id: CLS1, tenantId: T, academic_year_id: Y1, name: "Form 1 East", form_level: 1, education_level: "secondary", pathway: null, stream: "East", class_teacher_staff_id: null, active: true }]),
    [`GET ${P}/subjects`]: () => list("subjects", [
      { id: MAT, tenantId: T, code: "MAT", name: "Mathematics", active: true }, { id: ENG, tenantId: T, code: "ENG", name: "English", active: true },
    ]),
    [`GET ${P}/learners`]: () => list("learners", [
      { id: L1, tenantId: T, admission_no: "1001", full_name: "Amani Otieno", date_of_birth: null, gender: "female", boarding: "day", active: true },
      { id: L2, tenantId: T, admission_no: "1002", full_name: "Baraka Kamau", date_of_birth: null, gender: "male", boarding: "day", active: true },
    ]),
    [`GET ${P}/assessments`]: () => list("assessments", [
      assessment({ id: A_MAT_MID, subject_id: MAT, title: "Mid Term", max_score: "100.00", published_at: "2026-02-20T10:00:00Z" }),
      assessment({ id: A_ENG_MID, subject_id: ENG, title: "Mid Term", max_score: "50.00", published_at: "2026-02-20T10:30:00Z" }),
      assessment({ id: A_MAT_END, subject_id: MAT, title: "End Term", max_score: "100.00", published_at: "2026-04-01T10:00:00Z" }),
      assessment({ id: A_ENG_END, subject_id: ENG, title: "End Term", max_score: "50.00", published_at: "2026-04-01T10:30:00Z" }),
    ]),
    [`GET ${P}/assessments/${A_MAT_MID}/marks`]: () => list("marks", [mark(A_MAT_MID, L1, "60"), mark(A_MAT_MID, L2, "40")]),
    [`GET ${P}/assessments/${A_ENG_MID}/marks`]: () => list("marks", [mark(A_ENG_MID, L1, "40"), mark(A_ENG_MID, L2, "10")]),
    [`GET ${P}/assessments/${A_MAT_END}/marks`]: () => list("marks", [mark(A_MAT_END, L1, "80"), mark(A_MAT_END, L2, "50")]),
    [`GET ${P}/assessments/${A_ENG_END}/marks`]: () => list("marks", [mark(A_ENG_END, L1, "30"), mark(A_ENG_END, L2, "20")]),
    [`GET ${P}/report-card-comments`]: comments,
  });
  const mark = (assessmentId: string, learner: string, score: string) => ({
    id: `m-${assessmentId}-${learner}`, tenantId: T, assessment_id: assessmentId, learner_id: learner, score, grade: null,
    marked_at: "2026-04-01T10:00:00Z", marked_by: U_ADMIN, row_version: 1,
  });

  it("shows one column per exam, not per subject, and each score as a percentage of its own maximum", async () => {
    boot(setup({}, () => list("items", [])));
    const cards = await fetchClassReportCards(TERM1, CLS1);
    const amani = cards.find((c) => c.studentId === L1)!;
    expect(amani.data.exams.map((e) => e.name)).toEqual(["Mid Term", "End Term"]);
    const english = amani.data.subjects.find((s) => s.name === "English")!;
    expect(english.scores).toEqual([80, 60]); // 40/50 and 30/50
    const maths = amani.data.subjects.find((s) => s.name === "Mathematics")!;
    expect(maths.scores).toEqual([60, 80]);
    expect(amani.data.summary.mean).toBe(70);
  });

  it("maps position, attendance, fees and the next-term date from the snapshot", async () => {
    boot(setup({
      position: { method: "mean_of_subject_percent", ranked: 2, learners: [{ learner_id: L1, mean_percent: 70, position: 1 }, { learner_id: L2, mean_percent: 30, position: 2 }] },
      attendance: { mode: "day", learners: [{ learner_id: L1, present: 55, days: 60 }] },
      fees: { currency: "KES", learners: [{ learner_id: L1, billed_minor: 4500000, paid_minor: 2500000 }] },
      next_term_begins: "2026-05-04",
    }, () => list("items", [])));
    const cards = await fetchClassReportCards(TERM1, CLS1);
    const amani = cards.find((c) => c.studentId === L1)!;
    const baraka = cards.find((c) => c.studentId === L2)!;
    expect(amani.data.summary).toMatchObject({ position: 1, ranked: 2 });
    expect(baraka.data.summary).toMatchObject({ position: 2, ranked: 2 });
    expect(amani.data.attendance).toEqual({ present: 55, days: 60 });
    expect(baraka.data.attendance).toBeNull(); // not in the snapshot: nothing is invented
    expect(amani.data.fees).toEqual({ billedCents: 4500000, paidCents: 2500000 });
    expect(baraka.data.fees).toBeNull();
    expect(amani.data.nextTermBegins).toBe("2026-05-04");
    expect(amani.data.activities).toBeNull();
  });

  it("shows no position, attendance, fees or date when the card was published without them (a KCSE class too)", async () => {
    boot(setup({}, () => list("items", [])));
    const cards = await fetchClassReportCards(TERM1, CLS1);
    for (const c of cards) {
      expect(c.data.summary.position).toBeNull();
      expect(c.data.summary.ranked).toBe(0);
      expect(c.data.attendance).toBeNull();
      expect(c.data.fees).toBeNull();
      expect(c.data.nextTermBegins).toBeNull();
    }
  });

  it("fills the comments of each learner, reading every page, and carries on_published_card", async () => {
    boot(setup({}, (req) => {
      const cursor = req.query.get("cursor");
      expect(req.query.get("classId")).toBe(CLS1);
      expect(req.query.get("termId")).toBe(TERM1);
      return cursor === "next-1"
        ? list("items", [comment(L2, { principal_comment: "Aim higher.", on_published_card: true })])
        : list("items", [comment(L1, { teacher_comment: "Good work.", on_published_card: false })], "next-1");
    }));
    const cards = await fetchClassReportCards(TERM1, CLS1);
    const amani = cards.find((c) => c.studentId === L1)!;
    const baraka = cards.find((c) => c.studentId === L2)!;
    expect([amani.teacherComment, amani.principalComment, amani.onPublishedCard]).toEqual(["Good work.", null, false]);
    expect([baraka.teacherComment, baraka.principalComment, baraka.onPublishedCard]).toEqual([null, "Aim higher.", true]);
    expect(api.callsTo(`GET ${P}/report-card-comments`)).toHaveLength(2);
  });

  it("leaves the comments empty, and still shows the cards, when the caller may not read them", async () => {
    boot(setup({}, () => refusal(403, "forbidden", "Missing permission")));
    const cards = await fetchClassReportCards(TERM1, CLS1);
    expect(cards).toHaveLength(2);
    expect(cards.every((c) => c.teacherComment === null && c.principalComment === null && c.onPublishedCard === null)).toBe(true);
  });
});

describe("saving comments", () => {
  const putOk = (): FakeRoute => (req) => {
    const body = req.body as { comments: { learner_id: string; teacher_comment?: string | null; principal_comment?: string | null }[] };
    return {
      body: {
        items: body.comments.map((c) => comment(c.learner_id, {
          teacher_comment: c.teacher_comment ?? null, principal_comment: c.principal_comment ?? null, on_published_card: false,
        })),
      },
    };
  };
  const card = { termId: TERM1, classId: CLS1 };

  it("sends a class teacher's comment as teacher_comment ONLY, from saveTeacherComment", async () => {
    boot({ [`PUT ${P}/report-card-comments`]: putOk() });
    await saveTeacherComment(`${RC1}:${L1}`, "  Works hard.  ", card);
    const [call] = api.callsTo(`PUT ${P}/report-card-comments`);
    expect(call!.body).toEqual({ class_id: CLS1, term_id: TERM1, comments: [{ learner_id: L1, teacher_comment: "Works hard." }] });
    expect(JSON.stringify(call!.body)).not.toContain("principal");
  });

  it("sends both texts from saveReportCardComments for the office, and only the one that is named", async () => {
    boot({ [`PUT ${P}/report-card-comments`]: putOk() });
    await saveReportCardComments(`${RC1}:${L1}`, { teacher: "Good.", principal: "Well done." }, card);
    await saveReportCardComments(`${RC1}:${L2}`, { principal: "Aim higher." }, card);
    const calls = api.callsTo(`PUT ${P}/report-card-comments`);
    expect((calls[0]!.body as { comments: unknown[] }).comments).toEqual([{ learner_id: L1, teacher_comment: "Good.", principal_comment: "Well done." }]);
    expect((calls[1]!.body as { comments: unknown[] }).comments).toEqual([{ learner_id: L2, principal_comment: "Aim higher." }]);
  });

  it("clears with a blank or null text (sent as null) and never sends a key nobody named", async () => {
    boot({ [`PUT ${P}/report-card-comments`]: putOk() });
    await saveReportCardComments(`${RC1}:${L1}`, { teacher: "   ", principal: null }, card);
    const [call] = api.callsTo(`PUT ${P}/report-card-comments`);
    expect((call!.body as { comments: unknown[] }).comments).toEqual([{ learner_id: L1, teacher_comment: null, principal_comment: null }]);
  });

  it("needs the card's class and term, and sends nothing without them", async () => {
    boot({ [`PUT ${P}/report-card-comments`]: putOk() });
    await expect(saveTeacherComment(`${RC1}:${L1}`, "Good.")).rejects.toThrow("This report card is missing its class or term.");
    await expect(saveReportCardComments(RC1, { teacher: "Good." }, card)).rejects.toThrow("This report card is missing its class or term.");
    expect(api.calls).toHaveLength(0);
  });

  it("refuses a text over the limit before anything is sent, and sends it at exactly the limit", async () => {
    boot({ [`PUT ${P}/report-card-comments`]: putOk() });
    await expect(apiSaveReportCardComments(T, TERM1, CLS1, [{ learnerId: L1, teacher: "x".repeat(REPORT_CARD_COMMENT_MAX + 1) }]))
      .rejects.toThrow("A comment can be at most 600 characters. Shorten it and save again.");
    expect(api.calls).toHaveLength(0);
    await apiSaveReportCardComments(T, TERM1, CLS1, [{ learnerId: L1, teacher: "x".repeat(REPORT_CARD_COMMENT_MAX) }]);
    expect(api.callsTo(`PUT ${P}/report-card-comments`)).toHaveLength(1);
  });

  it("sends nothing for an empty list or for entries that name no text, and returns the saved rows with on_published_card", async () => {
    boot({ [`PUT ${P}/report-card-comments`]: putOk() });
    expect(await apiSaveReportCardComments(T, TERM1, CLS1, [])).toEqual([]);
    expect(await apiSaveReportCardComments(T, TERM1, CLS1, [{ learnerId: L1 }])).toEqual([]);
    expect(api.calls).toHaveLength(0);
    const saved = await apiSaveReportCardComments(T, TERM1, CLS1, [{ learnerId: L1, teacher: "Good." }]);
    expect(saved).toEqual([{ learnerId: L1, teacherComment: "Good.", principalComment: null, onPublishedCard: false }]);
  });

  it("splits more than 200 learners into requests of 200", async () => {
    boot({ [`PUT ${P}/report-card-comments`]: putOk() });
    const entries = Array.from({ length: COMMENT_PUT_LIMIT + 5 }, (_, i) => ({ learnerId: `00000000-0000-4000-8000-${String(i).padStart(12, "0")}`, teacher: `Comment ${i}` }));
    const saved = await apiSaveReportCardComments(T, TERM1, CLS1, entries);
    const calls = api.callsTo(`PUT ${P}/report-card-comments`);
    expect(calls.map((c) => (c.body as { comments: unknown[] }).comments.length)).toEqual([200, 5]);
    expect(saved).toHaveLength(205);
  });

  it("answers the API's refusals of a save in plain words (403, 409, 400, 404)", async () => {
    let answer: FakeReply = refusal(403, "forbidden", "Missing permission");
    boot({ [`PUT ${P}/report-card-comments`]: () => answer });
    const save = () => apiSaveReportCardComments(T, TERM1, CLS1, [{ learnerId: L1, teacher: "Good." }]);

    await expect(save()).rejects.toThrow("Only the class teacher of this class or the school office can write these comments. The principal's comment is written by the office.");

    answer = refusal(409, "conflict", "The report cards of this class have been published. Ask the office to change a comment.");
    await expect(save()).rejects.toThrow("The report cards of this class have already been published, so only the school office can change a comment now. Ask the office to change it; it reaches families with the next publication.");

    answer = refusal(400, "validation_error", "teacher_comment must be at most 600 characters");
    await expect(save()).rejects.toThrow("A comment can be at most 600 characters. Shorten it and save again.");

    answer = refusal(400, "validation_error", "One or more learners are not in this class");
    await expect(save()).rejects.toThrow("One of these learners is no longer in this class. Reload the page and try again.");

    answer = refusal(404, "not_found", "Class not found");
    await expect(save()).rejects.toThrow("This class or term was not found. Reload the page and try again.");
  });

  it("reads the stored comments of a class and term, every page", async () => {
    boot({
      [`GET ${P}/report-card-comments`]: (req) => req.query.get("cursor")
        ? list("items", [comment(L2, { teacher_comment: "B" })])
        : list("items", [comment(L1, { teacher_comment: "A", on_published_card: true })], "c2"),
    });
    expect(await apiFetchReportCardComments(T, TERM1, CLS1)).toEqual([
      { learnerId: L1, teacherComment: "A", principalComment: null, onPublishedCard: true },
      { learnerId: L2, teacherComment: "B", principalComment: null, onPublishedCard: null },
    ]);
  });
});

describe("what the caller may do", () => {
  it("reads Academics write, Attendance read and Finance read from the caller's permissions", async () => {
    boot({ "GET /v1/rbac/permissions": () => list("items", ["resource.academics.write", "resource.attendance.read"]) });
    expect(await apiReportCardRights(T)).toEqual({ office: true, attendance: true, fees: false });
    boot({ "GET /v1/rbac/permissions": () => list("items", ["resource.teaching.read"]) });
    expect(await apiReportCardRights(T)).toEqual({ office: false, attendance: false, fees: false });
  });
});

describe("working out what to send from edited boxes", () => {
  const before = new Map([
    [L1, { teacher: "Good.", principal: "Well done." }],
    [L2, { teacher: "", principal: "" }],
  ]);
  const same = new Map(before);

  it("sends nothing when nothing changed, ignoring spaces around a text", () => {
    expect(commentEdits(before, same, true)).toEqual([]);
    expect(commentEdits(before, new Map([[L1, { teacher: " Good. ", principal: "Well done.  " }]]), true)).toEqual([]);
  });

  it("sends only the field that changed, and a blank as a clear (null)", () => {
    const after = new Map([
      [L1, { teacher: "", principal: "Well done." }],
      [L2, { teacher: "New.", principal: "" }],
    ]);
    expect(commentEdits(before, after, true)).toEqual([{ learnerId: L1, teacher: null }, { learnerId: L2, teacher: "New." }]);
  });

  it("never reads the principal's text for a class teacher, even if its box was changed", () => {
    const after = new Map([[L1, { teacher: "Better.", principal: "Changed by someone." }], [L2, { teacher: "", principal: "Typed." }]]);
    expect(commentEdits(before, after, false)).toEqual([{ learnerId: L1, teacher: "Better." }]);
  });

  it("finds the learners with a text over the limit", () => {
    const after = new Map([[L1, { teacher: "x".repeat(601), principal: "" }], [L2, { teacher: "ok", principal: "y".repeat(601) }], ["c", { teacher: "fine", principal: "" }]]);
    expect(overlongComments(after)).toEqual([L1, L2]);
    expect(overlongComments(new Map([[L1, { teacher: "x".repeat(600), principal: "" }]]))).toEqual([]);
  });
});

describe("the Supabase build", () => {
  it("still offers every control, clubs and achievements included", () => {
    initBackend({ kind: "supabase" });
    const caps = reportCardsCapabilities();
    expect([caps.activitiesOption, caps.selectExamsAndOptions, caps.comments, caps.draftWorkflow]).toEqual([true, true, true, true]);
  });
});
