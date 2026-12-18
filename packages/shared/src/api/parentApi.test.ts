import { afterEach, describe, expect, it, vi } from "vitest";
import { loadLearnerActivities } from "../activities";
import { initBackend } from "../backend";
import { loadPublishedCbeResults } from "../cbeData";
import { NotOnApiError, parentCapabilities } from "../capabilities";
import { fetchChildrenEarlySignOuts } from "../earlySignOut";
import { fetchExamAbsences } from "../examExtensions";
import { fetchExamSubjects } from "../examResults";
import { loadParentHomework, setHomeworkDone } from "../homework";
import { fetchLearnerInventory } from "../inventory";
import { fetchChildMedical } from "../medical";
import { fetchMpesaPromptAvailable, fetchPaymentMethods, mpesaPromptState, payWithMpesa } from "../mpesaPay";
import { fetchParentUnreadCount, loadParentData, markMessageRead } from "../parentData";
import { fetchChildLogins, fetchOpenPasswordResetRequests } from "../passwordReset";
import { PAYMENT_PROOF_FILE_NOT_ON_API, listPaymentProofs, sendPaymentProof } from "../paymentProofs";
import { parsePaymentSms } from "../paymentSms";
import { fetchSignableAttachmentIds } from "../signatures";
import { BASE, createFakeApi, type FakeApi, type FakeReply, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import {
  apiFetchChildMaterials, apiFetchChildReportCards, apiFetchChildren, examAbsencesFromMarks, groupExams, levelOfChildClass, receiptsFromInvoices, subjectFromMark,
} from "./parentApi";
import { apiAnswerMedicationConsent, dayAndTime } from "./parentHealthApi";
import { apiFetchFamilyRides, apiFetchTransportNotifications, apiMarkTransportNotificationRead, ridesFromTransport, rideStatusText } from "./parentBusApi";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const K1 = "a1111111-1111-4111-8111-111111111111";
const K2 = "a2222222-2222-4222-8222-222222222222";
const CLS1 = "c1111111-1111-4111-8111-111111111111";
const INV1 = "b1111111-1111-4111-8111-111111111111";
const INV_OLD = "b2222222-2222-4222-8222-222222222222";
const TERM1 = "d1111111-1111-4111-8111-111111111111";
const TERM2 = "d2222222-2222-4222-8222-222222222222";
const SUBJ_MATH = "e1111111-1111-4111-8111-111111111111";
const SUBJ_ENG = "e2222222-2222-4222-8222-222222222222";
const PAY1 = "f1111111-1111-4111-8111-111111111111";
const PAY2 = "f2222222-2222-4222-8222-222222222222";

const P = `/v1/tenants/${T}`;
const kid = (learner = K1, name = "Amina Ochieng", adm = "ADM-1001", cls: unknown = { id: CLS1, name: "Form 2 West", form_level: 2, stream: "West", academic_year_id: "y" }) => ({
  learner_id: learner, full_name: name, admission_no: adm, boarding: false, relationship: "mother", is_primary_payer: true, class: cls,
});
const term = (id = TERM1, label = "Term 1, 2026") => ({ id, label });
const mark = (o: Record<string, unknown> = {}) => ({
  assessment_id: "as-1", title: "Mid-term", kind: "exam", status: "published", published_at: "2026-11-10T08:00:00Z", max_score: "100", score: "72", absence: null,
  grade: "B", class_mean: "60.50", subject: { id: SUBJ_MATH, name: "Mathematics" }, term: term(), ...o,
});
const invoice = (o: Record<string, unknown> = {}) => ({
  id: INV1, term: term(), currency: "KES", due_on: "2026-12-15", status: "part_paid", lines_minor: 4_500_000, charges_minor: 50_000, adjustments_minor: 0,
  total_minor: 4_550_000, paid_minor: 1_000_000, balance_minor: 3_550_000, created_at: "2026-11-01T08:00:00Z", voided_at: null,
  lines: [{ name: "Tuition", amount_minor: 4_000_000 }, { name: "Boarding", amount_minor: 500_000 }],
  charges: [{ amount_minor: 50_000, reason: "Lost textbook", created_at: "2026-11-05T08:00:00Z" }],
  payments: [
    { id: PAY1, amount_minor: 1_000_000, method: "mpesa", status: "success", mpesa_receipt: "SKX1234", reference: null, failure_reason: null, created_at: "2026-11-02T08:00:00Z", completed_at: "2026-11-02T08:01:00Z" },
    { id: PAY2, amount_minor: 500_000, method: "mpesa", status: "failed", mpesa_receipt: null, reference: null, failure_reason: "cancelled", created_at: "2026-11-03T08:00:00Z", completed_at: null },
  ],
  proofs: [{ id: "pr-1", status: "rejected", txn_code: "QAB1", txn_amount_minor: 500_000, note: null, file_name: null, rejection_reason: "Wrong amount", created_at: "2026-11-04T08:00:00Z" }],
  ...o,
});
const attendance = (o: Record<string, unknown> = {}) => ({
  from: "2026-09-01", to: "2026-11-24",
  marks: [
    { date: "2026-11-02", session: "morning", mark: "present" },
    { date: "2026-11-03", session: "morning", mark: "absent" },
    { date: "2026-11-04", session: "morning", mark: "late" },
    { date: "2026-11-05", session: "morning", mark: "present" },
  ],
  counts: { morning: {}, afternoon: {} }, early_sign_outs: [], ...o,
});
const emptyResults = { marks: [], cbe_results: [] };

let api: FakeApi;
function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: "u-parent" }));
  setApiActiveTenant(T);
  return api;
}
const ok = (body: unknown): FakeReply => ({ body });
const refused = (status: number, code: string): FakeReply => ({ status, body: { error: { code, message: "no" } } });
const per = (learner: string, tail: string) => `GET ${P}/me/children/${learner}/${tail}`;

afterEach(() => {
  vi.unstubAllGlobals();
  resetApiClient();
  initBackend({ kind: "supabase" });
});

describe("the class level of a child", () => {
  it("reads the class name first, then an unambiguous year, then what the child has results in", () => {
    expect(levelOfChildClass({ name: "Form 2 West", form_level: 2 })).toBe("secondary");
    expect(levelOfChildClass({ name: "PP1 Blue", form_level: 1 })).toBe("pre_primary");
    // Year 1 is also Form 1 and Grade 1, so only the name can say Playgroup.
    expect(levelOfChildClass({ name: "Playgroup", form_level: 1 })).toBe("playgroup");
    expect(levelOfChildClass({ name: "Play group Bees", form_level: 1 })).toBe("playgroup");
    expect(levelOfChildClass({ name: "PLAYGROUP red", form_level: 1 })).toBe("playgroup");
    expect(levelOfChildClass({ name: "Grade 4 East", form_level: 4 })).toBe("primary");
    expect(levelOfChildClass({ name: "East", form_level: 8 })).toBe("junior_secondary");
    expect(levelOfChildClass({ name: "East", form_level: 11 })).toBe("senior_school");
    expect(levelOfChildClass({ name: "East", form_level: 5 })).toBe("primary");
    expect(levelOfChildClass({ name: "2 East", form_level: 2 }, { cbe: true, marks: false })).toBe("primary");
    expect(levelOfChildClass({ name: "2 East", form_level: 2 }, { cbe: true, marks: true })).toBe("secondary");
    expect(levelOfChildClass({ name: "2 East", form_level: 2 })).toBe("secondary");
    expect(levelOfChildClass(null)).toBe("secondary");
  });
});

describe("marks and exams", () => {
  it("turns a mark into a percentage and keeps what the teacher wrote and the school's own grade", () => {
    expect(subjectFromMark(mark({ max_score: "50", score: "40", class_mean: "30", grade: "A" }) as never)).toEqual({
      name: "Mathematics", score: 80, classMean: 60, grade: "A", rawScore: 40, maxScore: 50,
    });
    expect(subjectFromMark(mark({ class_mean: null }) as never)).toMatchObject({ score: 72, classMean: null });
  });

  it("groups assessments of one title and term into an exam, newest first, and names two terms apart", () => {
    const marks = [
      mark({ subject: { id: SUBJ_MATH, name: "Mathematics" } }),
      mark({ assessment_id: "as-2", subject: { id: SUBJ_ENG, name: "English" }, published_at: "2026-11-11T08:00:00Z" }),
      mark({ assessment_id: "as-3", title: "Opener", term: term(TERM2, "Term 2, 2026"), published_at: "2026-05-01T08:00:00Z" }),
    ];
    const groups = groupExams(marks as never);
    expect(groups.map((g) => [g.exam.name, g.exam.subjectCount])).toEqual([["Mid-term, Term 1, 2026", 2], ["Opener, Term 2, 2026", 1]]);
    expect(groups[0]!.subjects.map((s) => s.name)).toEqual(["English", "Mathematics"]);
    expect(groupExams([mark()] as never)[0]!.exam.name).toBe("Mid-term");
  });

  it("lists the receipts that succeeded, newest first, never a voided invoice's", () => {
    const rows = receiptsFromInvoices([invoice(), invoice({ id: INV_OLD, voided_at: "2026-10-01T00:00:00Z" })] as never);
    expect(rows).toEqual([{ id: PAY1, amount: 1_000_000, when: "2 Nov", ref: "SKX1234" }]);
  });
});

const emptyInbox = { announcements: [], page: { limit: 200, next_cursor: null } };

describe("loadParentData on the API", () => {
  it("builds each child from the family reads only, with money in cents", async () => {
    boot({
      [`GET ${P}/me/children`]: ok({ children: [kid(K2, "Zawadi Ochieng", "ADM-1002"), kid()] }),
      [`GET ${P}/communications/announcements/inbox`]: ok({
        announcements: [
          {
            id: "ann-1", tenant_id: T, author_id: "staff-1", subject: "Mid-term break",
            body: "School closes Friday.", audience: { kind: "whole_school" }, channels: ["in_app"],
            published_at: "2026-11-10T08:00:00Z", created_at: "2026-11-10T07:55:00Z", read_at: "2026-11-10T09:00:00Z",
          },
          {
            id: "ann-2", tenant_id: T, author_id: "staff-2", subject: "Algebra quiz",
            body: "Bring geometry sets.", audience: { kind: "class", class_id: CLS1 }, channels: ["in_app"],
            published_at: "2026-11-12T09:00:00Z", created_at: "2026-11-12T08:50:00Z", read_at: null,
          },
        ],
        page: { limit: 200, next_cursor: null },
      }),
      [per(K1, "fees")]: ok({ invoices: [invoice({ id: INV_OLD, voided_at: "2026-11-30T00:00:00Z", status: "voided" }), invoice(), invoice({ id: "older", term: term(TERM2, "Term 3, 2025"), payments: [] })] }),
      [per(K1, "attendance")]: ok({ attendance: attendance() }),
      [per(K1, "results")]: ok({ marks: [mark(), mark({ assessment_id: "as-2", subject: { id: SUBJ_ENG, name: "English" }, score: "80", class_mean: null, grade: "A" })], cbe_results: [] }),
      [per(K2, "fees")]: ok({ invoices: [] }),
      [per(K2, "attendance")]: ok({ attendance: attendance({ marks: [] }) }),
      [per(K2, "results")]: ok(emptyResults),
    });
    const data = await loadParentData("profile-id");
    expect(api.calls.every((c) => c.path.startsWith(`${P}/me/children`) || c.path === `${P}/communications/announcements/inbox`)).toBe(true);
    expect(data.children.map((c) => c.adm)).toEqual(["ADM-1001", "ADM-1002"]);
    expect(data.termLabel).toBe("Term 1, 2026");
    const [amina, zawadi] = data.children;
    expect(amina).toMatchObject({
      id: K1, first: "Amina", cls: "Form 2 West", classId: CLS1, classLevel: "secondary", formLevel: 2, invoiceId: INV1, balance: 3_550_000, billed: 4_550_000,
      dueOn: "2026-12-15", attendancePct: 75, absentDates: ["2026-11-03"], mean: 76, examName: "Mid-term",
    });
    expect(amina!.feeLines).toEqual([{ id: `${INV1}:line:0`, name: "Tuition", amountCents: 4_000_000 }, { id: `${INV1}:line:1`, name: "Boarding", amountCents: 500_000 }]);
    expect(amina!.charges).toMatchObject([{ invoiceId: INV1, studentId: K1, amountCents: 50_000, reason: "Lost textbook", voidedAt: null }]);
    expect(amina!.receipts).toHaveLength(1);
    expect(amina!.proofs).toMatchObject([{ id: "pr-1", invoice_id: INV1, status: "rejected", rejection_reason: "Wrong amount", file_path: null, txn_amount_cents: 500_000 }]);
    expect(amina!.subjects.map((s) => [s.name, s.score, s.classMean, s.grade])).toEqual([["English", 80, null, "A"], ["Mathematics", 72, 60.5, "B"]]);
    expect(zawadi).toMatchObject({ invoiceId: null, balance: 0, billed: 0, attendancePct: null, mean: null, examId: null, exams: [], receipts: [], feeLines: [] });
    expect(data.messages).toMatchObject([
      { id: "ann-2", who: "teacher", from: "Class teacher", subject: "Algebra quiz", unread: true, body: "Bring geometry sets." },
      { id: "ann-1", who: "school", from: "School office", subject: "Mid-term break", unread: false, body: "School closes Friday." },
    ]);
    expect(data.feeItems).toEqual([]);
  });

  it("leaves an afternoon absence after an early sign-out out of the figures", async () => {
    boot({
      [`GET ${P}/me/children`]: ok({ children: [kid()] }),
      [`GET ${P}/communications/announcements/inbox`]: ok(emptyInbox),
      [per(K1, "fees")]: ok({ invoices: [] }),
      [per(K1, "attendance")]: ok({
        attendance: attendance({
          marks: [
            { date: "2026-11-02", session: "morning", mark: "present" },
            { date: "2026-11-02", session: "afternoon", mark: "absent" },
            { date: "2026-11-03", session: "morning", mark: "present" },
            { date: "2026-11-03", session: "afternoon", mark: "present" },
          ],
          early_sign_outs: [{ id: "so-1", date: "2026-11-02", signed_out_at: "2026-11-02T10:00:00Z", reason: "Clinic", collected_by_name: "Mary", collected_by_relationship: "mother" }],
        }),
      }),
      [per(K1, "results")]: ok(emptyResults),
    });
    const [child] = (await loadParentData("p")).children;
    expect(child).toMatchObject({ attendancePct: 100, absentDates: [] });
  });

  it("carries the heading each invoice line was billed under, when the API says, and leaves it off when it does not", async () => {
    const grouped = invoice({
      lines: [
        { name: "School fees", amount_minor: 1_250_000, category_name: "Compulsory", category_order: 10 },
        { name: "Karate", amount_minor: 150_000, category_name: "Optional", category_order: 20 },
        { name: "Diary", amount_minor: 50_000, category_name: null, category_order: 0 },
      ],
    });
    boot({
      [`GET ${P}/me/children`]: ok({ children: [kid()] }),
      [`GET ${P}/communications/announcements/inbox`]: ok(emptyInbox),
      [per(K1, "fees")]: ok({ invoices: [grouped] }),
      [per(K1, "attendance")]: ok({ attendance: attendance() }),
      [per(K1, "results")]: ok(emptyResults),
    });
    const [child] = (await loadParentData("p")).children;
    expect(child!.feeLines).toEqual([
      { id: `${INV1}:line:0`, name: "School fees", amountCents: 1_250_000, categoryName: "Compulsory", categoryOrder: 10 },
      { id: `${INV1}:line:1`, name: "Karate", amountCents: 150_000, categoryName: "Optional", categoryOrder: 20 },
      { id: `${INV1}:line:2`, name: "Diary", amountCents: 50_000, categoryName: null, categoryOrder: 0 },
    ]);
    // an older server sends no heading: the lines carry none (the screen then shows a plain list)
    boot({
      [`GET ${P}/me/children`]: ok({ children: [kid()] }),
      [`GET ${P}/communications/announcements/inbox`]: ok(emptyInbox),
      [per(K1, "fees")]: ok({ invoices: [invoice()] }),
      [per(K1, "attendance")]: ok({ attendance: attendance() }),
      [per(K1, "results")]: ok(emptyResults),
    });
    const [plain] = (await loadParentData("p")).children;
    expect(JSON.stringify(plain!.feeLines)).not.toMatch(/category/);
  });

  it("answers no children, and makes no per-child call, when the link has been revoked", async () => {
    boot({
      [`GET ${P}/me/children`]: ok({ children: [] }),
      [`GET ${P}/communications/announcements/inbox`]: ok(emptyInbox),
    });
    expect((await loadParentData("p")).children).toEqual([]);
    expect(api.calls.map((c) => c.path).sort()).toEqual([`${P}/communications/announcements/inbox`, `${P}/me/children`]);
  });

  it("reads a child with no class as having none", async () => {
    boot({
      [`GET ${P}/me/children`]: ok({ children: [kid(K1, "Amina Ochieng", "ADM-1001", null)] }),
      [`GET ${P}/communications/announcements/inbox`]: ok(emptyInbox),
      [per(K1, "fees")]: ok({ invoices: [] }),
      [per(K1, "attendance")]: ok({ attendance: attendance({ marks: [] }) }),
      [per(K1, "results")]: ok(emptyResults),
    });
    expect((await loadParentData("p")).children[0]).toMatchObject({ cls: "", classId: "", formLevel: 1, classLevel: "secondary" });
  });

  it("fails the load when one of a child's reads is refused", async () => {
    boot({
      [`GET ${P}/me/children`]: ok({ children: [kid()] }),
      [`GET ${P}/communications/announcements/inbox`]: ok(emptyInbox),
      [per(K1, "fees")]: refused(404, "not_found"),
      [per(K1, "attendance")]: ok({ attendance: attendance() }),
      [per(K1, "results")]: ok(emptyResults),
    });
    await expect(loadParentData("p")).rejects.toMatchObject({ status: 404 });
  });

  it("reads one exam's subjects again for the exam switcher", async () => {
    boot({ [per(K1, "results")]: ok({ marks: [mark(), mark({ title: "Opener", assessment_id: "as-9", term: term(TERM2, "Term 2, 2026"), score: "50" })], cbe_results: [] }) });
    const exam = groupExams([mark(), mark({ title: "Opener", term: term(TERM2, "Term 2, 2026") })] as never).find((g) => g.exam.name.startsWith("Opener"))!;
    expect(await fetchExamSubjects(K1, CLS1, exam.exam.id)).toEqual([{ name: "Mathematics", score: 50, classMean: 60.5 }]);
    expect(await fetchExamSubjects(K1, CLS1, "no-such-exam")).toEqual([]);
  });

  describe("missed and excused papers (W2.14)", () => {
    const MID_TERM = `${TERM1}|exam|Mid-term`;
    const absent = (o: Record<string, unknown>) => mark({ score: null, grade: null, class_mean: null, ...o });
    const results = {
      marks: [
        mark(),
        absent({ assessment_id: "as-2", subject: { id: SUBJ_ENG, name: "English" }, absence: "missed" }),
        absent({ assessment_id: "as-3", subject: { id: "e3333333-3333-4333-8333-333333333333", name: "Biology" }, absence: "excused" }),
        absent({ assessment_id: "as-9", title: "Opener", subject: { id: SUBJ_ENG, name: "English" }, absence: "missed" }),
      ],
      cbe_results: [],
    };

    it("lists, by subject name, the subjects of one exam with no score and why, and never a scored one or another exam's", async () => {
      expect(examAbsencesFromMarks(results.marks as never, MID_TERM)).toEqual([{ name: "Biology", absence: "excused" }, { name: "English", absence: "missed" }]);
      expect(examAbsencesFromMarks(results.marks as never, `${TERM1}|exam|Opener`)).toEqual([{ name: "English", absence: "missed" }]);
      expect(examAbsencesFromMarks(results.marks as never, "no-such-exam")).toEqual([]);
      expect(examAbsencesFromMarks([mark()] as never, MID_TERM)).toEqual([]);
    });

    it("reads them from the child's family results through fetchExamAbsences", async () => {
      boot({ [per(K1, "results")]: ok(results) });
      expect(await fetchExamAbsences(K1, MID_TERM)).toEqual([{ name: "Biology", absence: "excused" }, { name: "English", absence: "missed" }]);
      expect(api.callsTo(per(K1, "results"))).toHaveLength(1);
    });

    it("keeps an absence out of the exam's subjects and its count: it is not a score, and never a 0", async () => {
      expect(groupExams(results.marks as never).map((g) => [g.exam.name, g.exam.subjectCount, g.subjects.map((s) => s.name)])).toEqual([["Mid-term", 1, ["Mathematics"]]]);
      boot({ [per(K1, "results")]: ok(results) });
      expect(await fetchExamSubjects(K1, CLS1, MID_TERM)).toEqual([{ name: "Mathematics", score: 72, classMean: 60.5 }]);
    });
  });
});

describe("CBE results on the API", () => {
  const strand = (id: string, name: string) => ({ id, name });
  const cbe = (o: Record<string, unknown>) => ({
    cbe_assessment_id: "cb-1", title: "Number work", status: "published", published_at: "2026-11-01T08:00:00Z", assessment_date: "2026-10-30",
    learning_area: { id: "la-1", name: "Mathematics" }, strand: strand("s-1", "Numbers"), level_code: "ME", points: "3", teacher_feedback: null, term: term(), ...o,
  });

  it("keeps the latest assessment of each learning area, with its strands and the teacher's words", async () => {
    boot({
      [`GET ${P}/me/children`]: ok({ children: [kid(K1, "Amina Ochieng", "ADM-1001", { id: CLS1, name: "Grade 4 East", form_level: 4, stream: null, academic_year_id: "y" })] }),
      [per(K1, "results")]: ok({
        marks: [],
        cbe_results: [
          cbe({ cbe_assessment_id: "cb-old", assessment_date: "2026-05-01", level_code: "BE" }),
          cbe({}),
          cbe({ strand: strand("s-2", "Geometry"), level_code: "EE", teacher_feedback: "Keep going" }),
          cbe({ cbe_assessment_id: "cb-2", title: "Reading", learning_area: { id: "la-2", name: "English" }, strand: null, level_code: "AE" }),
        ],
      }),
    });
    const out = (await loadPublishedCbeResults([K1], "KE")).get(K1)!;
    expect(out.map((a) => [a.subjectName, a.assessmentTitle, a.assessedOn, a.comment])).toEqual([["English", "Reading", "2026-10-30", null], ["Mathematics", "Number work", "2026-10-30", "Keep going"]]);
    expect(out[1]!.strands.map((s) => [s.name, s.code])).toEqual([["Geometry", "EE"], ["Numbers", "ME"]]);
    expect(out[1]!.overall?.code).toBe("EE");
    expect(out[1]!.strands[0]!.label).toBe("Exceeding expectations");
    expect(out[0]!.strands[0]!.name).toBe("Overall");
  });

  it("answers nothing for a learner who is not the caller's child", async () => {
    boot({ [`GET ${P}/me/children`]: ok({ children: [] }) });
    expect((await loadPublishedCbeResults([K1], "KE")).size).toBe(0);
    expect(api.callsTo(`GET ${P}/me/children/${K1}/results`)).toHaveLength(0);
  });
});

describe("homework, materials, activities, items", () => {
  const hwItem = (id: string, over: Record<string, unknown> = {}) => ({
    id, title: `Work ${id}`, body: "Page 20", due_on: "2026-11-30", term_id: TERM1, subject: { id: SUBJ_MATH, name: "Mathematics" }, hand_in: "in_person",
    parent_guide: { about: "Fractions", needs: ["Exercise book"], minutes: 15 }, teacher_name: "Miriam Wanjiku", created_at: "2026-11-20T08:00:00Z",
    done: false, done_by: null, ...over,
  });

  it("lists homework with whether each piece is done and by whom, from the parent's side", async () => {
    boot({
      [per(K1, "homework")]: ok({ from: "2026-11-03", parent_may_mark_done: true, homework: [
        hwItem("hw-1", { done: true, done_by: "you" }), hwItem("hw-2", { done: true, done_by: "learner" }),
        hwItem("hw-3", { done: true, done_by: "family" }), hwItem("hw-4", { done: true, done_by: "school" }), hwItem("hw-5"),
      ] }),
    });
    const out = await loadParentHomework("p", [K1]);
    expect(out[K1]!.parentMarksDone).toBe(true);
    expect(out[K1]!.items.map((i) => [i.id, i.done, i.doneBy, i.hasFile])).toEqual([
      ["hw-1", true, "you", false], ["hw-2", true, "child", false], ["hw-3", true, "school", false], ["hw-4", true, "school", false], ["hw-5", false, null, false],
    ]);
    expect(out[K1]!.items[4]).toMatchObject({ subject: "Mathematics", teacher: "Miriam Wanjiku", handIn: "in_person", guide: { about: "Fractions", needs: ["Exercise book"], minutes: 15 }, dueOn: "2026-11-30" });
  });

  it("says a parent may not mark work for an older learner, as the server decides", async () => {
    boot({ [per(K1, "homework")]: ok({ from: "2026-11-03", parent_may_mark_done: false, homework: [hwItem("hw-1")] }) });
    expect((await loadParentHomework("p", [K1]))[K1]!.parentMarksDone).toBe(false);
  });

  it("marks one piece of homework done and takes it back with one PUT each, each with its own idempotency key", async () => {
    const route = `PUT ${P}/me/children/${K1}/homework/hw-1/done`;
    boot({ [route]: (call) => ok({ homework_id: "hw-1", learner_id: K1, done: (call.body as { done: boolean }).done, done_by: "you", marked_at: "2026-12-01T08:00:00Z" }) });
    await setHomeworkDone("hw-1", K1, true);
    await setHomeworkDone("hw-1", K1, false);

    const calls = api.callsTo(route);
    expect(calls.map((c) => c.body)).toEqual([{ done: true }, { done: false }]);
    const keys = calls.map((c) => c.headers["idempotency-key"]);
    expect(keys[0]).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("passes on the server's refusal when a parent of an older learner tries to mark work (403)", async () => {
    boot({ [`PUT ${P}/me/children/${K1}/homework/hw-1/done`]: { status: 403, body: { error: { code: "forbidden", message: "Homework for older learners is marked by the learner" } } } });
    const err = await setHomeworkDone("hw-1", K1, true).catch((e) => e);
    expect(err).toMatchObject({ status: 403 });
    expect((err as Error).message).toContain("older learners");
  });

  it("lists a child's materials by subject, with files unavailable", async () => {
    boot({
      [per(K1, "materials")]: ok({ materials: [
        { id: "m-1", title: "Notes", description: null, subject: { id: SUBJ_MATH, name: "Mathematics" }, storage_status: "metadata_only", created_at: "2026-11-01T00:00:00Z", published_at: "2026-11-05T09:00:00Z" },
        { id: "m-2", title: "Revision", description: "Read it", subject: null, storage_status: "available", created_at: "2026-11-02T00:00:00Z" },
      ] }),
    });
    expect(await apiFetchChildMaterials(K1)).toEqual([
      { id: "m-1", title: "Notes", description: null, subject: "Mathematics", createdAt: "2026-11-01T00:00:00Z", sharedAt: "2026-11-05T09:00:00Z", fileAvailable: false },
      { id: "m-2", title: "Revision", description: "Read it", subject: "General", createdAt: "2026-11-02T00:00:00Z", sharedAt: "2026-11-02T00:00:00Z", fileAvailable: true },
    ]);
  });

  it("lists clubs and teams only", async () => {
    boot({
      [per(K1, "activities")]: ok({ activities: [
        { activity_id: "ac-2", name: "Chess", category: "mystery", description: "", meeting_schedule: "Thursdays", active: true, role: "Captain", joined_on: "2026-02-01", patrons: ["Mr Kamau"] },
        { activity_id: "ac-1", name: "Athletics", category: "sport", description: "", meeting_schedule: "", active: false, role: null, joined_on: "2026-01-20", patrons: [] },
      ] }),
    });
    const out = await loadLearnerActivities(T, K1);
    expect(out.clubs.map((c) => [c.activity.name, c.activity.category, c.activity.active, c.role])).toEqual([["Athletics", "sport", false, null], ["Chess", "other", true, "Captain"]]);
    expect(out.clubs[1]!.activity.patrons).toEqual([{ id: "Mr Kamau", name: "Mr Kamau" }]);
    expect(out.upcoming).toEqual([]);
    expect(out.achievements).toEqual([]);
  });

  it("lists issued items of the caller's own children, newest first, and none for another child", async () => {
    boot({
      [`GET ${P}/me/children`]: ok({ children: [kid()] }),
      [per(K1, "items")]: ok({ items: [
        { id: "i-1", item: { name: "Biology Form 2", category: "textbooks", asset_tag: "BIO-1" }, quantity: 1, issued_at: "2026-02-01T08:00:00Z", due_on: "2026-12-01", status: "out", condition_out: "good", returned_condition: null, closed_at: null },
        { id: "i-2", item: { name: "Atlas", category: "unheard-of", asset_tag: null }, quantity: 1, issued_at: "2026-03-01T08:00:00Z", due_on: null, status: "returned", condition_out: "good", returned_condition: "fair", closed_at: "2026-06-01T00:00:00Z" },
      ] }),
    });
    const rows = await fetchLearnerInventory([K1, K2]);
    expect(rows.map((r) => [r.itemName, r.itemCategory, r.status, r.returned_condition, r.holderName, r.holderDetail])).toEqual([
      ["Atlas", "other", "returned", "fair", "Amina Ochieng", "ADM ADM-1001"],
      ["Biology Form 2", "textbooks", "out", null, "Amina Ochieng", "ADM ADM-1001"],
    ]);
    expect(api.callsTo(`GET ${P}/me/children/${K2}/items`)).toHaveLength(0);
  });
});

describe("early sign-outs and report cards", () => {
  it("shows today's sign-outs of the children, with no collector ID or phone", async () => {
    boot({
      [`GET ${P}/me/children`]: ok({ children: [kid()] }),
      [per(K1, "attendance")]: (call) => ok({
        attendance: attendance({
          marks: [], from: call.query.get("from"), to: call.query.get("to"),
          early_sign_outs: [
            { id: "so-1", date: "2026-11-24", signed_out_at: "2026-11-24T09:30:00Z", reason: "Clinic", collected_by_name: "Mary Ochieng", collected_by_relationship: "mother" },
            { id: "so-0", date: "2026-11-23", signed_out_at: "2026-11-23T09:30:00Z", reason: "Dentist", collected_by_name: "Mary Ochieng", collected_by_relationship: "mother" },
          ],
        }),
      }),
    });
    const rows = await fetchChildrenEarlySignOuts([K1], "2026-11-24");
    expect(api.callsTo(per(K1, "attendance").replace("GET ", "GET "))[0]!.query.get("from")).toBe("2026-11-24");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: "so-1", student_id: K1, student_name: "Amina Ochieng", reason: "Clinic", collected_by_name: "Mary Ochieng", voided_at: null });
    expect(JSON.stringify(rows[0])).not.toMatch(/phone|id_number/);
    expect(await fetchChildrenEarlySignOuts([], "2026-11-24")).toEqual([]);
  });

  it("maps report cards to the child's own summary, newest first", async () => {
    boot({
      [per(K1, "report-cards")]: ok({ report_cards: [
        { id: "rc-1", published_at: "2026-04-01T00:00:00Z", term: term(), class: { id: CLS1, name: "Form 2 West" }, method: "mean", grading_scheme_name: "KCSE", summary: { sum: "450", count: 6, average: "75", grade: "B+" }, cbe_results: [], competencies: [] },
        { id: "rc-2", published_at: "2026-08-01T00:00:00Z", term: term(TERM2, "Term 2, 2026"), class: { id: CLS1, name: "Form 2 West" }, method: null, grading_scheme_name: null, summary: null,
          cbe_results: [{ cbe_assessment_id: "c", title: "Number work", level_code: "ME1", points: "6", teacher_feedback: "Good" }], competencies: [{ kind: "value", item: "Respect", level_code: "ME" }] },
      ] }),
    });
    const cards = await apiFetchChildReportCards(K1);
    expect(cards.map((c) => c.id)).toEqual(["rc-2", "rc-1"]);
    expect(cards[1]).toMatchObject({ termLabel: "Term 1, 2026", className: "Form 2 West", summary: { sum: 450, count: 6, average: 75, grade: "B+" } });
    expect(cards[0]).toMatchObject({ summary: null, cbe: [{ title: "Number work", levelCode: "ME1", points: 6, feedback: "Good" }], competencies: [{ kind: "value", item: "Respect", levelCode: "ME" }] });
  });
});

describe("health on the API", () => {
  const health = {
    profile: { blood_group: "O+", allergies: ["Peanuts"], chronic_conditions: [], dietary_notes: null, emergency_notes: "Call mum", updated_at: "2026-11-01T00:00:00Z" },
    medication_authorizations: [
      { id: "au-1", medication_name: "Amoxicillin", dosage_instruction: "250mg", frequency_instruction: "Twice a day", route: "oral", start_date: "2026-11-10", end_date: "2026-11-20", status: "approved", guardian_consent_status: "granted", guardian_consent_at: "2026-11-09T08:00:00Z", rejection_reason: null, created_at: "2026-11-08T08:00:00Z" },
      { id: "au-2", medication_name: "Ibuprofen", dosage_instruction: "200mg", frequency_instruction: "If needed", route: "oral", start_date: "2026-11-24", end_date: "2026-11-30", status: "pending_consent", guardian_consent_status: "pending", guardian_consent_at: null, rejection_reason: null, created_at: "2026-11-23T08:00:00Z" },
    ],
    medication_schedules: [{ id: "sc-1", authorization_id: "au-1", schedule_times: ["08:00", "16:00"], window_minutes: 30 }],
    medication_administrations: [
      { id: "ma-1", authorization_id: "au-1", scheduled_for: "2026-11-11T05:00:00Z", administered_at: "2026-11-11T05:02:00Z", outcome: "administered", exception_reason: null },
      { id: "ma-2", authorization_id: "au-1", scheduled_for: "2026-11-12T05:00:00Z", administered_at: null, outcome: "held", exception_reason: "Child unwell" },
    ],
    sick_bay_visits: [{ id: "v-1", time_in: "2026-11-12T07:00:00Z", time_out: null, complaint: "Headache", temperature_c: "37.8", pulse_bpm: 80, observations: null, assessment: "Mild", treatment: "Rest", outcome: "rest", referred_to: null, follow_up: null }],
  };

  it("maps visits, schedules and doses onto the Health page's types and keeps the profile and consent requests", async () => {
    boot({ [per(K1, "health")]: ok({ health }) });
    const m = await fetchChildMedical(K1);
    expect(m.visits).toMatchObject([{ id: "v-1", complaint: "Headache", temperature_c: 37.8, outcome: "rest", student_id: K1, tenant_id: T }]);
    expect(m.schedules).toMatchObject([{ id: "sc-1", drug: "Amoxicillin", dose: "250mg", times: ["08:00", "16:00"], starts_on: "2026-11-10", ends_on: "2026-11-20", stopped_at: null }]);
    expect(m.doses.map((d) => [d.due_on, d.due_time, d.status, d.label, d.note])).toEqual([
      ["2026-11-12", "08:00", "missed", "Held", "Child unwell"],
      ["2026-11-11", "08:00", "given", "Given", null],
    ]);
    expect(m.notices).toEqual([]);
    expect(m.requests).toEqual([]);
    expect(m.family?.profile).toMatchObject({ bloodGroup: "O+", allergies: ["Peanuts"], emergencyNotes: "Call mum" });
    expect(m.family?.authorizations.map((a) => [a.id, a.consent, a.status])).toEqual([["au-1", "granted", "approved"], ["au-2", "pending", "pending_consent"]]);
  });

  it("gives the school's time of day, not the browser's", () => {
    expect(dayAndTime("2026-11-11T21:30:00Z")).toEqual({ day: "2026-11-12", time: "00:30" });
  });

  it("answers a medicine's consent request with the existing consent endpoint", async () => {
    boot({ [`POST ${P}/health/medications/authorizations/au-2/consent`]: ok({}) });
    await apiAnswerMedicationConsent("au-2", "granted");
    await apiAnswerMedicationConsent("au-2", "declined", "Not now");
    const calls = api.callsTo(`POST ${P}/health/medications/authorizations/au-2/consent`);
    expect(calls.map((c) => c.body)).toEqual([{ decision: "granted" }, { decision: "declined", note: "Not now" }]);
  });
});

describe("buses on the API", () => {
  const row = (o: Record<string, unknown> = {}) => ({
    learner_id: K1, learner_name: "Amina Ochieng", assigned: true, route: { id: "r-1", name: "Route A" }, stop: { id: "st-1", name: "Gate 3" }, vehicle_plate: "KDA 123A",
    driver_first_name: "Peter", active_trip: { id: "t-1", direction: "to_school", started_at: "2026-11-24T04:30:00Z", learner_status: "boarded", learner_status_at: "2026-11-24T04:50:00Z" },
    location: { status: "live", lat: -1.28, lng: 36.82, recorded_at: "2026-11-24T05:00:00Z", age_seconds: 12 }, ...o,
  });

  it("reads the transport answer defensively", () => {
    const rides = ridesFromTransport({ children: [row(), { nothing: true }, row({ learner_id: K2, assigned: false, route: null, stop: null, vehicle_plate: null, driver_first_name: null, active_trip: null, location: null })] });
    expect(rides).toHaveLength(2);
    expect(rides[0]).toMatchObject({ learnerId: K1, route: { name: "Route A" }, stop: { name: "Gate 3" }, vehiclePlate: "KDA 123A", driverFirstName: "Peter", trip: { status: "boarded" }, location: { status: "live", lat: -1.28 } });
    expect(rides[1]).toMatchObject({ assigned: false, route: null, trip: null, location: null });
    expect(ridesFromTransport(null)).toEqual([]);
    expect(ridesFromTransport({ children: [row({ active_trip: { id: "t", learner_status: "odd" }, location: { status: "elsewhere" } })] })[0]).toMatchObject({ trip: { status: "waiting" }, location: { status: "unavailable", lat: null } });
  });

  it("says in words where the child is", async () => {
    boot({ [`GET ${P}/me/transport`]: ok({ children: [row(), row({ learner_id: K2, active_trip: null, location: null })] }) });
    const rides = await apiFetchFamilyRides();
    expect(rideStatusText(rides[0]!)).toMatch(/^On the bus \(got on at/);
    expect(rideStatusText(rides[1]!)).toBe("The bus is not on a trip right now.");
  });

  it("reads the guardian's notifications across pages and marks only the chosen notification read", async () => {
    const notificationId = "f3333333-3333-4333-8333-333333333333";
    let page = 0;
    boot({
      [`GET ${P}/me/transport/notifications`]: () => {
        page += 1;
        return ok({
          notifications: page === 1
            ? [{ id: notificationId, kind: "trip_started", title: "Bus left school", body: "Amina's bus is on the road.", learner_id: K1, delivery_status: "in_app_only", in_app_read_at: null, created_at: "2026-11-25T08:00:00Z" }]
            : [{ id: "f4444444-4444-4444-8444-444444444444", title: "Second update", body: "", learner_id: K2, delivery_status: "queued", in_app_read_at: "2026-11-25T08:01:00Z", created_at: "2026-11-25T08:01:00Z" }],
          page: { limit: 200, next_cursor: page === 1 ? "next-page" : null },
        });
      },
      [`POST ${P}/me/transport/notifications/${notificationId}/read`]: ok({ notification: { id: notificationId, in_app_read_at: "2026-11-25T08:05:00Z" } }),
    });

    const notifications = await apiFetchTransportNotifications();
    expect(notifications).toHaveLength(2);
    expect(notifications[0]).toMatchObject({ id: notificationId, title: "Bus left school", learnerId: K1, deliveryStatus: "in_app_only", inAppReadAt: null });
    expect(api.callsTo(`GET ${P}/me/transport/notifications`)).toHaveLength(2);
    expect(api.callsTo(`GET ${P}/me/transport/notifications`)[1]!.query.get("cursor")).toBe("next-page");

    await apiMarkTransportNotificationRead(notificationId);
    expect(api.callsTo(`POST ${P}/me/transport/notifications/${notificationId}/read`)).toHaveLength(1);
  });
});

describe("paying by M-Pesa from a parent's account", () => {
  const started = (o: Record<string, unknown> = {}) => ({ payment: { id: PAY1, status: "pending", ...o }, reused: false });
  const feesWith = (status: string, extra: Record<string, unknown> = {}) => ok({ invoices: [invoice({ payments: [{ ...invoice().payments[0], id: PAY1, status, ...extra }] })] });
  const input = { invoiceId: INV1, amountCents: 100_000, msisdn: "254712345678", learnerId: K1 };
  const fast = { intervalMs: 1, timeoutMs: 500 };

  it("asks for the prompt in cents and reads the result back from the child's fees", async () => {
    let reads = 0;
    boot({
      [`POST ${P}/finance/mpesa/prompts`]: { status: 201, body: started() },
      [per(K1, "fees")]: () => (++reads < 3 ? { body: { invoices: [invoice({ payments: [{ ...invoice().payments[0], id: PAY1, status: "pending", mpesa_receipt: null }] })] } } : { body: { invoices: [invoice({ payments: [{ ...invoice().payments[0], id: PAY1, status: "success", mpesa_receipt: "SKX9999" }] })] } }),
    });
    const prompted = vi.fn();
    expect(await payWithMpesa(input, { ...fast, onPrompted: prompted })).toEqual({ kind: "success", receipt: "SKX9999" });
    expect(prompted).toHaveBeenCalledOnce();
    expect(api.callsTo(`POST ${P}/finance/mpesa/prompts`)[0]!.body).toEqual({ invoice_id: INV1, amount_minor: 100_000, msisdn: "254712345678" });
    expect(api.callsTo(`GET ${P}/finance/payments/${PAY1}`)).toHaveLength(0);
  });

  it("reports a failed prompt with its reason, and no money moved", async () => {
    boot({ [`POST ${P}/finance/mpesa/prompts`]: { status: 201, body: started() }, [per(K1, "fees")]: feesWith("failed", { failure_reason: "insufficient" }) });
    expect(await payWithMpesa(input, fast)).toEqual({ kind: "failed", reason: "insufficient" });
  });

  it("says unconfirmed, not failed, when no answer comes in time", async () => {
    boot({ [`POST ${P}/finance/mpesa/prompts`]: { status: 201, body: started() }, [per(K1, "fees")]: feesWith("pending", { mpesa_receipt: null }) });
    expect(await payWithMpesa(input, { intervalMs: 1, timeoutMs: 20 })).toEqual({ kind: "unconfirmed" });
  });

  it("finds the child by the invoice when the caller did not say", async () => {
    boot({
      [`GET ${P}/me/children`]: ok({ children: [kid(K2, "Zawadi", "ADM-1002"), kid()] }),
      [`POST ${P}/finance/mpesa/prompts`]: { status: 201, body: started() },
      [per(K2, "fees")]: ok({ invoices: [] }),
      [per(K1, "fees")]: feesWith("success"),
    });
    expect(await payWithMpesa({ ...input, learnerId: undefined }, fast)).toMatchObject({ kind: "success" });
  });

  it("is unavailable when M-Pesa is not set up, a refusal when the server says no, a failure when the provider refuses", async () => {
    boot({ [`POST ${P}/finance/mpesa/prompts`]: refused(503, "service_unavailable") });
    expect(await payWithMpesa(input, fast)).toEqual({ kind: "unavailable" });
    api.on(`POST ${P}/finance/mpesa/prompts`, refused(409, "conflict"));
    expect(await payWithMpesa(input, fast)).toMatchObject({ kind: "rejected" });
    api.on(`POST ${P}/finance/mpesa/prompts`, refused(403, "forbidden"));
    expect(await payWithMpesa(input, fast)).toMatchObject({ kind: "rejected" });
    api.on(`POST ${P}/finance/mpesa/prompts`, { status: 502, body: { payment: { id: PAY1, status: "failed" }, reused: false } });
    expect(await payWithMpesa(input, fast)).toEqual({ kind: "failed", reason: "unreachable" });
  });

  it("stops watching when the screen is closed, and the payment carries on", async () => {
    boot({ [`POST ${P}/finance/mpesa/prompts`]: { status: 201, body: started() }, [per(K1, "fees")]: feesWith("pending", { mpesa_receipt: null }) });
    const controller = new AbortController();
    const pending = payWithMpesa(input, { intervalMs: 5, timeoutMs: 5_000, signal: controller.signal });
    setTimeout(() => controller.abort(), 15);
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
  });
});

describe("sending a payment proof from a parent's account (the pasted message only)", () => {
  const SMS = "SJQ4ABC12D Confirmed. Ksh15,000.00 sent to ST MARYS SCHOOL for account ADM-1001 on 26/10/26 at 10:15 AM New M-PESA balance is Ksh1,000.00.";
  const ROUTE = `POST ${P}/finance/proofs`;
  const created = { status: 201, body: { proof: { id: "pr-new", status: "pending" } } };
  const send = (over: Partial<Parameters<typeof sendPaymentProof>[0]> = {}) =>
    sendPaymentProof({ tenantId: T, invoiceId: INV1, uploadedBy: "profile-1", sms: { text: SMS, parsed: parsePaymentSms(SMS) }, ...over });
  const said = async (p: Promise<unknown>) => (await p.then(() => null, (e: unknown) => e) as Error | null);

  it("posts the message and what was read from it, with no file and no name for the sender", async () => {
    boot({ [ROUTE]: created });
    await send({ note: "  Paid at the bank  " });
    const [call] = api.callsTo(ROUTE);
    expect(call!.body).toEqual({
      invoice_id: INV1, note: "Paid at the bank", sms_text: SMS, txn_source: "mpesa", txn_code: "SJQ4ABC12D", txn_amount_minor: 1_500_000,
      txn_at: "2026-10-26T10:15:00+03:00", txn_payee: "ST MARYS SCHOOL", txn_account: "ADM-1001",
    });
    // No file (the API keeps none), and who sent it is the server's to say, not ours.
    expect(call!.body).not.toHaveProperty("file");
    expect(JSON.stringify(call!.body)).not.toMatch(/uploaded_by|profile-1/);
    expect(call!.headers).toMatchObject({ authorization: "Bearer tok", "x-tenant-id": T });
  });

  it("leaves out the note when it is blank, and what the message did not say", async () => {
    boot({ [ROUTE]: created });
    const text = "Ref: FT24300ABC12 received for school fees, thank you.";
    await send({ note: "   ", sms: { text, parsed: parsePaymentSms(text) } });
    expect(api.callsTo(ROUTE)[0]!.body).toEqual({ invoice_id: INV1, sms_text: text, txn_source: "unknown", txn_code: "FT24300ABC12" });
  });

  it("uses a fresh idempotency key for each send, of a shape the API accepts", async () => {
    boot({ [ROUTE]: created });
    await send();
    await send();
    const keys = api.callsTo(ROUTE).map((c) => c.headers["idempotency-key"]);
    expect(keys).toHaveLength(2);
    for (const k of keys) expect(k).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);
    expect(keys[0]).not.toBe(keys[1]);
  });

  it("says the server's own words when it refuses, as an Error the form can show", async () => {
    const words: [number, string, string][] = [
      [403, "forbidden", "This account is not linked to the learner as a guardian."],
      [409, "conflict", "A proof with this transaction code is already waiting for review"],
      [409, "conflict", "That transaction is already recorded as a payment"],
      [409, "conflict", "The invoice is voided"],
      [400, "validation_error", "The transaction code does not appear in the message"],
    ];
    for (const [status, code, message] of words) {
      boot({ [ROUTE]: { status, body: { error: { code, message } } } });
      const err = await said(send());
      expect(err, message).toBeInstanceOf(Error);
      expect(err!.message).toBe(message);
    }
  });

  it("says it in our words when the server could not be reached or the session ended", async () => {
    boot({ [ROUTE]: { networkError: true } });
    expect((await said(send()))!.message).toBe("Can't reach the server. Check your connection and try again.");
    boot({ [ROUTE]: { status: 401, body: { error: { code: "unauthorized", message: "x" } } } });
    expect((await said(send()))!.message).toBe("Your session has ended. Sign in again.");
  });

  it("sends nothing for what can be told at once: no code, a message too short or too long, a note too long, a file", async () => {
    boot({ [ROUTE]: created });
    const noCode = "Thank you for your payment of Ksh 1,000";
    expect((await said(send({ sms: { text: noCode, parsed: parsePaymentSms(noCode) } })))!.message).toBe("There is no transaction code in that message.");
    expect((await said(send({ sms: { text: "ABC1234567", parsed: { ...parsePaymentSms(SMS), code: "AB1" } } })))!.message).toMatch(/not one the school can accept/);
    expect((await said(send({ sms: { text: "SJQ4ABC12", parsed: parsePaymentSms("SJQ4ABC12D Confirmed.") } })))!.message).toMatch(/too short/);
    const long = `${SMS} ${"x".repeat(2000)}`;
    expect((await said(send({ sms: { text: long, parsed: parsePaymentSms(SMS) } })))!.message).toMatch(/too long/);
    expect((await said(send({ note: "n".repeat(501) })))!.message).toMatch(/note is too long/);
    expect((await said(send({ file: { uri: "x", name: "slip.png", type: "image/png", size: 10 } as never })))!.message).toBe(PAYMENT_PROOF_FILE_NOT_ON_API);
    expect((await said(send({ sms: undefined })))!.message).toBe("Add a photo or paste the confirmation message.");
    expect(api.callsTo(ROUTE)).toHaveLength(0);
  });
});

describe("what a parent can do on each backend", () => {
  it("hides on the API only what it still has no endpoint for", () => {
    initBackend({ kind: "supabase" });
    const sb = parentCapabilities();
    expect(sb).toMatchObject({ homeworkDone: true, paymentProofSubmit: true, paymentProofFiles: true, mpesaPrompt: true, schoolPaymentDetails: true, signatures: true, calls: true, childLogins: true, familyReportCards: false, medicationConsent: false, timetablePage: false });
    initBackend({ kind: "api", apiUrl: BASE });
    const on = parentCapabilities();
    // File storage, the child's profile (bio, home, health), exam papers and the report card PDF are on the API now. Signatures, calls, live classes, medicine requests and learner logins are not. M-Pesa prompts are offered by the API, but per school (fetchMpesaPromptAvailable).
    // The school's payment details are read from the school record, which every member may read (W2.20).
    expect(on).toMatchObject({
      inbox: true, homeworkDone: true, homeworkFiles: true, materialFiles: true, paymentProofSubmit: true, paymentProofFiles: true, mpesaPrompt: true, schoolPaymentDetails: true, signatures: false, calls: false,
      liveClasses: false, medicationRequests: false, childProfile: true, childLogins: false, examPapers: true, examAbsences: true, reportCardPdf: true, familyReportCards: true, medicationConsent: true, timetablePage: true,
    });
    // Every flag the API turns on is supported on the API build.
    expect(Object.entries(on).filter(([, v]) => v).map(([k]) => k).sort()).toEqual([
      "activityEvents", "busUpdates", "childProfile", "examAbsences", "examPapers", "familyReportCards", "homeworkDone", "homeworkFiles", "inbox", "materialFiles", "medicationConsent",
      "mpesaPrompt", "paymentProofFiles", "paymentProofSubmit", "progressOverTime", "reportCardPdf", "schoolPaymentDetails", "sickBayNotices", "timetablePage",
    ]);
  });

  it("refuses Supabase-only learner login and password-reset queries on the API build", async () => {
    boot({});
    await expect(fetchChildLogins([K1])).rejects.toBeInstanceOf(NotOnApiError);
    await expect(fetchOpenPasswordResetRequests(T)).rejects.toBeInstanceOf(NotOnApiError);
    expect(api.calls).toHaveLength(0);
  });

  it("acknowledges read inbox messages and short-circuits unread/signature reads on API", async () => {
    boot({ [`POST ${P}/communications/announcements/ann-1/read`]: ok({ ok: true }) });
    await markMessageRead("profile-id", "ann-1");
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`POST ${P}/communications/announcements/ann-1/read`]);
    expect(await fetchParentUnreadCount("profile-id")).toBe(0);
    expect(await fetchSignableAttachmentIds("ann-1")).toEqual([]);
  });

  it("does not call the family endpoints off the API build", async () => {
    initBackend({ kind: "api", apiUrl: BASE });
    boot({ [`GET ${P}/me/children`]: ok({ children: [] }) });
    expect(await apiFetchChildren()).toEqual([]);
  });
});

describe("the school's own ways to pay, on the API", () => {
  const school = (o: Record<string, unknown> = {}) => ({
    id: T, name: "Alliance", slug: "alliance", status: "active", timezone: "Africa/Nairobi", organizationId: "o-1",
    paymentPaybill: "522522", paymentTill: null, paymentBankDetails: "Equity 0123", paymentNotes: "Account = admission number", ...o,
  });

  it("reads the details from the school record, as a parent may (a school with no account number gives null for it)", async () => {
    boot({ [`GET ${P}`]: ok(school()) });
    expect(await fetchPaymentMethods(T)).toEqual({ paybill: "522522", paybillAccount: null, till: null, bank: "Equity 0123", notes: "Account = admission number" });
    expect(api.callsTo(`GET ${P}`)).toHaveLength(1);
    // The profile is for administrators: a parent is never asked for it.
    expect(api.callsTo(`GET ${P}/school-profile`)).toHaveLength(0);
  });

  it("carries the account number that goes with the paybill, and reads an API that sends none (from before migration 181) as no account number", async () => {
    boot({ [`GET ${P}`]: ok(school({ paymentPaybillAccount: "SCHOOL-FEES" })) });
    expect(await fetchPaymentMethods(T)).toMatchObject({ paybill: "522522", paybillAccount: "SCHOOL-FEES" });
    boot({ [`GET ${P}`]: ok(school({ paymentPaybillAccount: null })) });
    expect((await fetchPaymentMethods(T))?.paybillAccount).toBeNull();
    // the key missing altogether (school() has none)
    boot({ [`GET ${P}`]: ok(school()) });
    expect((await fetchPaymentMethods(T))?.paybillAccount).toBeNull();
  });

  it("reads the record again each time, so a changed paybill is never shown stale", async () => {
    let paybill = "522522";
    boot({ [`GET ${P}`]: () => ok(school({ paymentPaybill: paybill })) });
    expect((await fetchPaymentMethods(T))?.paybill).toBe("522522");
    paybill = "400200";
    expect((await fetchPaymentMethods(T))?.paybill).toBe("400200");
  });

  it("is null when the school has set no paybill, till or bank, even with a note, or sends none of the fields", async () => {
    boot({ [`GET ${P}`]: ok(school({ paymentPaybill: null, paymentBankDetails: null, paymentNotes: "Pay at the office" })) });
    expect(await fetchPaymentMethods(T)).toBeNull();
    boot({ [`GET ${P}`]: ok({ id: T, name: "Alliance" }) });
    expect(await fetchPaymentMethods(T)).toBeNull();
  });

  it("shows a till on its own", async () => {
    boot({ [`GET ${P}`]: ok(school({ paymentPaybill: null, paymentBankDetails: null, paymentTill: "123456", paymentNotes: null })) });
    expect(await fetchPaymentMethods(T)).toEqual({ paybill: null, paybillAccount: null, till: "123456", bank: null, notes: null });
  });

  it("is null when the school cannot be read by this person, and throws on any other failure", async () => {
    boot({ [`GET ${P}`]: refused(403, "forbidden") });
    expect(await fetchPaymentMethods(T)).toBeNull();
    boot({ [`GET ${P}`]: refused(404, "not_found") });
    expect(await fetchPaymentMethods(T)).toBeNull();
    boot({ [`GET ${P}`]: refused(500, "internal_error") });
    await expect(fetchPaymentMethods(T)).rejects.toMatchObject({ status: 500 });
  });
});

describe("whether the school can send this family an M-Pesa prompt", () => {
  const school = (o: Record<string, unknown> = {}) => ({ id: T, name: "Alliance", slug: "alliance", status: "active", timezone: "Africa/Nairobi", organizationId: "o-1", ...o });

  it("on the API is the school's own flag, read from the school record a parent may read (no profile, no connection details)", async () => {
    boot({ [`GET ${P}`]: ok(school({ mpesaPromptAvailable: true })) });
    expect(await fetchMpesaPromptAvailable(T, true)).toBe(true);
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`GET ${P}`]);
    expect(api.calls[0]!.headers["x-tenant-id"]).toBe(T);
  });

  it("is false when the school has not connected and tested its own paybill, and when an older API says nothing", async () => {
    boot({ [`GET ${P}`]: ok(school({ mpesaPromptAvailable: false })) });
    expect(await fetchMpesaPromptAvailable(T, true)).toBe(false);
    boot({ [`GET ${P}`]: ok(school()) });
    expect(await fetchMpesaPromptAvailable(T, true)).toBe(false);
    // only a real true counts: a truthy string from a confused server does not turn the button on
    boot({ [`GET ${P}`]: ok(school({ mpesaPromptAvailable: "true" })) });
    expect(await fetchMpesaPromptAvailable(T, true)).toBe(false);
  });

  it("reads the record again each time, so a school that has just connected or disconnected is not shown a stale button", async () => {
    let on = false;
    boot({ [`GET ${P}`]: () => ok(school({ mpesaPromptAvailable: on })) });
    expect(await fetchMpesaPromptAvailable(T, true)).toBe(false);
    on = true;
    expect(await fetchMpesaPromptAvailable(T, true)).toBe(true);
    on = false;
    expect(await fetchMpesaPromptAvailable(T, true)).toBe(false);
  });

  it("is false when this person cannot read the school, and throws on any other failure (the screens then show How to pay)", async () => {
    boot({ [`GET ${P}`]: refused(403, "forbidden") });
    expect(await fetchMpesaPromptAvailable(T, true)).toBe(false);
    boot({ [`GET ${P}`]: refused(404, "not_found") });
    expect(await fetchMpesaPromptAvailable(T, true)).toBe(false);
    boot({ [`GET ${P}`]: refused(500, "internal_error") });
    await expect(fetchMpesaPromptAvailable(T, true)).rejects.toMatchObject({ status: 500 });
  });

  it("is false without asking when the backend does not offer prompts at all", async () => {
    boot({ [`GET ${P}`]: ok(school({ mpesaPromptAvailable: true })) });
    expect(await fetchMpesaPromptAvailable(T, false)).toBe(false);
    expect(api.calls).toHaveLength(0);
  });

  it("on Supabase is the capability alone, with no call: its one platform-wide setup answers 503 to the attempt where a school is not set up", async () => {
    initBackend({ kind: "supabase" });
    expect(await fetchMpesaPromptAvailable(T, true)).toBe(true);
    expect(await fetchMpesaPromptAvailable(T, false)).toBe(false);
  });

  it("what the button shows: the capability alone on Supabase (right the first time), and on the API How to pay until the school's own answer is in", () => {
    initBackend({ kind: "supabase" });
    expect(mpesaPromptState(true, undefined)).toEqual({ offered: true, known: true });
    expect(mpesaPromptState(true, false)).toEqual({ offered: true, known: true }); // the answer is not asked for on Supabase
    expect(mpesaPromptState(false, true)).toEqual({ offered: false, known: true });
    initBackend({ kind: "api", apiUrl: BASE });
    expect(mpesaPromptState(true, undefined)).toEqual({ offered: false, known: false });
    expect(mpesaPromptState(true, null)).toEqual({ offered: false, known: false });
    expect(mpesaPromptState(true, true)).toEqual({ offered: true, known: true });
    expect(mpesaPromptState(true, false)).toEqual({ offered: false, known: true });
    // a backend that offers no prompts is never turned on by an answer
    expect(mpesaPromptState(false, true)).toEqual({ offered: false, known: true });
  });
});

describe("a family's payment proofs for an invoice, on the API", () => {
  const proof = (id: string, createdAt: string, o: Record<string, unknown> = {}) => ({
    id, status: "pending", txn_code: `CODE${id}`, txn_amount_minor: 250_000, note: null, file_name: null, rejection_reason: null, created_at: createdAt, ...o,
  });
  const fees = (learner: string) => per(learner, "fees");

  it("finds the invoice among the children and lists its proofs newest first, as the card shows them", async () => {
    boot({
      [`GET ${P}/me/children`]: ok({ children: [kid(K1, "Amina"), kid(K2, "Brian", "ADM-1002")] }),
      [fees(K1)]: ok({ invoices: [invoice({ id: INV_OLD, proofs: [proof("other", "2026-10-01T08:00:00Z")] })] }),
      [fees(K2)]: ok({ invoices: [invoice({ id: INV1, proofs: [
        proof("p-old", "2026-11-01T08:00:00Z", { status: "rejected", rejection_reason: "Wrong amount" }),
        proof("p-new", "2026-11-20T08:00:00Z", { note: "Paid by my aunt", txn_amount_minor: null }),
        proof("p-mid", "2026-11-10T08:00:00Z", { status: "confirmed", file_name: "slip.pdf" }),
      ] })] }),
    });
    const proofs = await listPaymentProofs(INV1);
    expect(proofs.map((p) => p.id)).toEqual(["p-new", "p-mid", "p-old"]);
    expect(proofs[0]).toEqual({
      id: "p-new", invoice_id: INV1, file_path: null, file_name: null, note: "Paid by my aunt", status: "pending", uploaded_at: "2026-11-20T08:00:00Z",
      txn_code: "CODEp-new", txn_amount_cents: null, rejection_reason: null,
    });
    expect(proofs[1]).toMatchObject({ status: "confirmed", file_name: "slip.pdf", file_path: null, txn_amount_cents: 250_000 });
    expect(proofs[2]).toMatchObject({ status: "rejected", rejection_reason: "Wrong amount" });
  });

  it("is empty for an invoice that is not one of the caller's own children's", async () => {
    boot({
      [`GET ${P}/me/children`]: ok({ children: [kid(K1, "Amina")] }),
      [fees(K1)]: ok({ invoices: [invoice({ id: INV_OLD })] }),
    });
    expect(await listPaymentProofs(INV1)).toEqual([]);
  });

  it("reads again each time, so a proof just sent is in the list", async () => {
    let proofs: unknown[] = [];
    boot({
      [`GET ${P}/me/children`]: ok({ children: [kid(K1, "Amina")] }),
      [fees(K1)]: () => ok({ invoices: [invoice({ proofs })] }),
    });
    expect(await listPaymentProofs(INV1)).toEqual([]);
    proofs = [proof("p-1", "2026-11-21T08:00:00Z")];
    expect((await listPaymentProofs(INV1)).map((p) => p.id)).toEqual(["p-1"]);
    expect(api.callsTo(fees(K1))).toHaveLength(2);
  });

  it("fails when the fees cannot be read, so the card can say so", async () => {
    boot({
      [`GET ${P}/me/children`]: ok({ children: [kid(K1, "Amina")] }),
      [fees(K1)]: refused(500, "internal_error"),
    });
    await expect(listPaymentProofs(INV1)).rejects.toMatchObject({ status: 500 });
  });
});
