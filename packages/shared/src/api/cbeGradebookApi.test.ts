import { afterEach, describe, expect, it, vi } from "vitest";
import {
  addSchoolStrand, createCbeAssessment, fetchCbeAssessments, fetchCbeEntries, fetchStrandsForGrade, publishCbeAssessment, saveCbeEntries,
} from "../cbeData";
import { initBackend } from "../backend";
import { NotOnApiError } from "../capabilities";
import { WriteError } from "../queue";
import { BASE, createFakeApi, type FakeApi, type FakeCall, type FakeReply, type FakeRoute } from "../testing/fakeApi";
import { CBE_REVISION_REASON, strandCodeFromName } from "./cbeGradebookApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { isApiError } from "./errors";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const CLASS = "c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1";
const TERM = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TERM2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbb22";
const SUBJ = "5b000001-1111-4111-8111-111111111111";
const AREA = "a0000001-1111-4111-8111-111111111111";
const AREA2 = "a0000002-1111-4111-8111-111111111111";
const A1 = "ca000001-1111-4111-8111-111111111111";
const A2 = "ca000002-1111-4111-8111-111111111111";
const A3 = "ca000003-1111-4111-8111-111111111111";
const S1 = "51000001-1111-4111-8111-111111111111";
const S2 = "51000002-1111-4111-8111-111111111111";
const S3 = "51000003-1111-4111-8111-111111111111";
const SS1 = "55000001-1111-4111-8111-111111111111";
const L1 = "10000001-1111-4111-8111-111111111111";
const L2 = "10000002-1111-4111-8111-111111111111";
const U1 = "30000001-1111-4111-8111-111111111111";
const RUB = "ee000001-1111-4111-8111-111111111111";

const P = `/v1/tenants/${T}`;
const page = (next: string | null = null) => ({ limit: 200, next_cursor: next });
const list = (key: string, items: unknown[], next: string | null = null): FakeReply => ({ body: { [key]: items, page: page(next) } });
const refused = (code: string, status: number, message = "no"): FakeReply => ({ status, body: { error: { code, message } } });

const assessment = (o: Record<string, unknown> = {}) => ({
  id: A1, tenantId: T, class_id: CLASS, learning_area_id: AREA, term_id: TERM, rubric_config_id: null, title: "End of term",
  status: "draft", instrument_type: "rubric", assessment_date: "2026-05-10", instructions: null, strand_id: null, sub_strand_id: null,
  learning_outcome_id: null, curriculum_version_label: null, published_at: null, closed_at: null, row_version: 1,
  created_at: "2026-05-01T08:00:00Z", ...o,
});
const result = (o: Record<string, unknown> = {}) => ({
  id: "r1", tenantId: T, cbe_assessment_id: A1, learner_id: L1, strand_id: S1, learning_outcome_id: null, level_code: "ME",
  points: "3", observation: null, teacher_feedback: null, evidence_asset_id: null, completion_status: "recorded",
  marked_at: "2026-05-10T08:00:00Z", marked_by: U1, row_version: 1, criterion_scores: null, ...o,
});
const strand = (o: Record<string, unknown> = {}) => ({ id: S1, tenantId: T, learning_area_id: AREA, code: "1.0", name: "Numbers", created_at: "2026-01-01T00:00:00Z", ...o });
const subStrand = (o: Record<string, unknown> = {}) => ({ id: SS1, tenantId: T, strand_id: S1, code: "1.1", name: "Whole numbers", created_at: "2026-01-01T00:00:00Z", ...o });
const subject = (o: Record<string, unknown> = {}) => ({
  id: SUBJ, tenantId: T, code: "MATH", name: "Mathematics", education_level: "primary", min_form_level: 1, max_form_level: 6, is_core: true,
  active: true, archived_at: null, created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", learning_area_id: AREA, ...o,
});

let api: FakeApi;
function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi({ [`GET ${P}/subjects`]: list("subjects", [subject()]), ...routes });
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: U1 }));
  setApiActiveTenant(T);
  return api;
}
afterEach(() => {
  vi.unstubAllGlobals();
  resetApiClient();
  initBackend({ kind: "supabase" });
});

const RESULTS = `POST ${P}/cbe-assessments/${A1}/results`;
const posts = () => api.callsTo(RESULTS);
const bodies = () => posts().map((c) => c.body as Record<string, unknown>);
const echo = (call: FakeCall): FakeReply => ({ status: 201, body: { result: result({ ...(call.body as object) }), outcome: "created" } });
const writeError = async (run: () => Promise<unknown>): Promise<WriteError> => {
  try { await run(); } catch (e) { expect(e).toBeInstanceOf(WriteError); return e as WriteError; }
  throw new Error("expected the write to fail");
};
const input = (o: Partial<Parameters<typeof saveCbeEntries>[0]> = {}) => ({
  tenantId: T, assessmentId: A1, enteredBy: U1, results: [], cleared: [], comments: [], ...o,
});

describe("fetchCbeAssessments on the API", () => {
  it("keeps this class, term and learning area, newest first, as the shared CbeAssessment", async () => {
    boot({
      [`GET ${P}/cbe-assessments`]: list("cbe_assessments", [
        assessment({ id: A1, title: "Older", assessment_date: "2026-04-01" }),
        assessment({ id: A2, title: "Newer", assessment_date: "2026-05-20", published_at: "2026-05-21T09:00:00Z" }),
        assessment({ id: A3, title: "Other term", term_id: TERM2 }),
        assessment({ id: "ca000004-1111-4111-8111-111111111111", title: "Other area", learning_area_id: AREA2 }),
        assessment({ id: "ca000005-1111-4111-8111-111111111111", title: "Undated", assessment_date: null, created_at: "2026-05-15T08:00:00Z" }),
      ]),
    });
    const rows = await fetchCbeAssessments(CLASS, SUBJ, TERM);
    expect(rows.map((r) => r.title)).toEqual(["Newer", "Undated", "Older"]);
    expect(rows[0]).toEqual({
      id: A2, tenant_id: T, term_id: TERM, class_id: CLASS, subject_id: AREA, title: "Newer", kind: "summative",
      assessed_on: "2026-05-20", published_at: "2026-05-21T09:00:00Z", created_by: null, created_at: "2026-05-01T08:00:00Z",
    });
    expect(rows[1]!.assessed_on).toBe("2026-05-15");
    expect(api.callsTo(`GET ${P}/cbe-assessments`)[0]!.query.get("classId")).toBe(CLASS);
  });

  it("follows the pages of the list", async () => {
    boot({});
    let n = 0;
    api.on(`GET ${P}/cbe-assessments`, () => (n++ === 0 ? list("cbe_assessments", [assessment({ id: A1 })], "cur2") : list("cbe_assessments", [assessment({ id: A2 })])));
    expect((await fetchCbeAssessments(CLASS, SUBJ, TERM)).map((r) => r.id).sort()).toEqual([A1, A2].sort());
    expect(api.callsTo(`GET ${P}/cbe-assessments`)[1]!.query.get("cursor")).toBe("cur2");
  });

  it("is a NotOnApiError while the API's subject read does not say its learning area, and says so when it is not linked", async () => {
    const { learning_area_id: _drop, ...noField } = subject();
    boot({ [`GET ${P}/subjects`]: list("subjects", [noField]), [`GET ${P}/cbe-assessments`]: list("cbe_assessments", []) });
    await expect(fetchCbeAssessments(CLASS, SUBJ, TERM)).rejects.toBeInstanceOf(NotOnApiError);
    api.on(`GET ${P}/subjects`, list("subjects", [subject({ learning_area_id: null })]));
    await expect(fetchCbeAssessments(CLASS, SUBJ, TERM)).rejects.toThrow(/isn't linked to a KICD learning area/);
    api.on(`GET ${P}/subjects`, list("subjects", []));
    await expect(fetchCbeAssessments(CLASS, SUBJ, TERM)).rejects.toThrow(/subject was not found/);
  });
});

describe("createCbeAssessment on the API", () => {
  it("creates it under the subject's learning area with today's date and an idempotency key", async () => {
    boot({ [`POST ${P}/cbe-assessments`]: (c) => ({ status: 201, body: { cbe_assessment: assessment({ id: A2, title: (c.body as { title: string }).title }) } }) });
    const made = await createCbeAssessment({ tenantId: T, termId: TERM, classId: CLASS, subjectId: SUBJ, title: "Project", kind: "formative", createdBy: U1 });
    const call = api.callsTo(`POST ${P}/cbe-assessments`)[0]!;
    expect(call.body).toEqual({ class_id: CLASS, learning_area_id: AREA, term_id: TERM, title: "Project", assessment_date: expect.stringMatching(/^\d{4}-\d{2}-\d{2}$/) });
    expect(call.headers["idempotency-key"]).toBeTruthy();
    expect(made).toMatchObject({ id: A2, title: "Project", kind: "summative", class_id: CLASS, term_id: TERM, published_at: null });
  });

  it("passes the API's refusal on in its own words", async () => {
    boot({ [`POST ${P}/cbe-assessments`]: refused("forbidden", 403, "Missing resource.academics.write") });
    const err = await createCbeAssessment({ tenantId: T, termId: TERM, classId: CLASS, subjectId: SUBJ, title: "x", kind: "summative", createdBy: U1 }).catch((e) => e);
    expect(isApiError(err) && err.status).toBe(403);
  });
});

describe("fetchStrandsForGrade on the API", () => {
  it("returns the learning area's strands by name with their sub-strands, and carries the grade it was asked for", async () => {
    boot({
      [`GET ${P}/strands`]: list("strands", [
        strand({ id: S2, name: "Measurement", code: "2.0" }),
        strand({ id: S1, name: "Algebra" }),
        strand({ id: S3, name: "Elsewhere", learning_area_id: AREA2 }),
      ]),
      [`GET ${P}/sub-strands`]: list("sub_strands", [
        subStrand({ id: "55000002-1111-4111-8111-111111111111", strand_id: S1, name: "Patterns" }),
        subStrand({ id: SS1, strand_id: S1, name: "Equations" }),
        subStrand({ id: "55000003-1111-4111-8111-111111111111", strand_id: S3, name: "Not ours" }),
      ]),
    });
    const nodes = await fetchStrandsForGrade(AREA, 5);
    expect(nodes.map((n) => n.name)).toEqual(["Algebra", "Measurement"]);
    expect(nodes[0]).toMatchObject({ id: S1, tenant_id: T, learning_area_id: AREA, grade: 5, parent_id: null, code: "1.0", sort_order: 10 });
    expect(nodes[0]!.subStrands.map((s) => [s.name, s.parent_id, s.grade])).toEqual([["Equations", S1, 5], ["Patterns", S1, 5]]);
    expect(nodes[1]!.subStrands).toEqual([]);
  });

  it("is empty for a learning area with no strands", async () => {
    boot({ [`GET ${P}/strands`]: list("strands", [strand({ learning_area_id: AREA2 })]), [`GET ${P}/sub-strands`]: list("sub_strands", []) });
    expect(await fetchStrandsForGrade(AREA, 5)).toEqual([]);
  });
});

describe("addSchoolStrand on the API", () => {
  it("makes the strand a code from its name and returns it as a shared Strand", async () => {
    boot({ [`POST ${P}/strands`]: (c) => ({ status: 201, body: { strand: strand({ id: S3, ...(c.body as object) }) } }) });
    const made = await addSchoolStrand(T, AREA, 7, "  Plants & animals ");
    expect(api.callsTo(`POST ${P}/strands`)[0]!.body).toEqual({ learning_area_id: AREA, code: "PLANTS-ANIMALS", name: "Plants & animals" });
    expect(made).toMatchObject({ id: S3, tenant_id: T, learning_area_id: AREA, grade: 7, parent_id: null, name: "Plants & animals" });
  });

  it("derives a code that fits (32 characters, never empty)", () => {
    expect(strandCodeFromName("x".repeat(40))).toHaveLength(32);
    expect(strandCodeFromName("a".repeat(31) + " b")).toBe("A".repeat(31));
    expect(strandCodeFromName("???")).toBe("STRAND");
  });

  it("passes on a duplicate code as the API words it", async () => {
    boot({ [`POST ${P}/strands`]: refused("conflict", 409, "A strand with this code already exists in the learning area") });
    await expect(addSchoolStrand(T, AREA, 7, "Numbers")).rejects.toThrow(/already exists/);
  });
});

describe("fetchCbeEntries on the API", () => {
  it("gives each learner's level per strand and the comment kept as feedback; an unscored strand has no entry", async () => {
    boot({
      [`GET ${P}/cbe-assessments/${A1}/results`]: list("results", [
        result({ id: "r1", learner_id: L1, strand_id: S1, level_code: "EE", teacher_feedback: "Good work", marked_at: "2026-05-10T08:00:00Z" }),
        result({ id: "r2", learner_id: L1, strand_id: S2, level_code: "AE", teacher_feedback: "Good work, improving", marked_at: "2026-05-11T08:00:00Z" }),
        result({ id: "r3", learner_id: L2, strand_id: S1, level_code: "BE" }),
        result({ id: "r4", learner_id: "10000003-1111-4111-8111-111111111111", strand_id: null, learning_outcome_id: "lo1", level_code: "ME" }),
      ]),
    });
    const entries = await fetchCbeEntries(A1);
    expect(entries).toEqual({
      [L1]: { levels: { [S1]: "EE", [S2]: "AE" }, comment: "Good work, improving" },
      [L2]: { levels: { [S1]: "BE" }, comment: "" },
    });
    expect(entries[L2]!.levels[S2]).toBeUndefined();
  });

  it("is empty when nothing has been recorded", async () => {
    boot({ [`GET ${P}/cbe-assessments/${A1}/results`]: list("results", []) });
    expect(await fetchCbeEntries(A1)).toEqual({});
  });
});

describe("saveCbeEntries on the API", () => {
  const assessmentRoute = (o: Record<string, unknown> = {}): Record<string, FakeRoute> => ({
    [`GET ${P}/cbe-assessments/${A1}`]: { body: { cbe_assessment: assessment(o) } },
  });

  it("records a new judgement with its points from the CBC table, one request each, with an idempotency key and no row_version", async () => {
    boot({ ...assessmentRoute(), [`GET ${P}/cbe-assessments/${A1}/results`]: list("results", []), [RESULTS]: echo });
    await saveCbeEntries(input({ results: [{ studentId: L1, strandId: S1, code: "EE" }, { studentId: L2, strandId: S1, code: "BE" }] }));
    expect(posts()).toHaveLength(2);
    expect(bodies().find((b) => b.learner_id === L1)).toMatchObject({ strand_id: S1, level_code: "EE", points: 4, teacher_feedback: null, observation: null });
    expect(bodies().find((b) => b.learner_id === L2)).toMatchObject({ level_code: "BE", points: 1 });
    for (const b of bodies()) expect(b).not.toHaveProperty("row_version");
    for (const c of posts()) expect(c.headers["idempotency-key"]).toBeTruthy();
  });

  it("uses the 8-level table for a junior-school code", async () => {
    boot({ ...assessmentRoute(), [`GET ${P}/cbe-assessments/${A1}/results`]: list("results", []), [RESULTS]: echo });
    await saveCbeEntries(input({ results: [{ studentId: L1, strandId: S1, code: "ME2" }] }));
    expect(bodies()[0]).toMatchObject({ level_code: "ME2", points: 5 });
  });

  it("takes the points from the assessment's rubric when one is attached, and refuses a code it does not have", async () => {
    boot({
      ...assessmentRoute({ rubric_config_id: RUB }),
      [`GET ${P}/rubric-configs`]: list("rubric_configs", [{ id: RUB, tenantId: T, name: "School", version: 1, scoring_mode: "numerical", descriptors: [{ level_code: "A", label: "Top", points: 90 }, { level_code: "B", label: "Mid", points: 60 }], created_at: "2026-01-01T00:00:00Z" }]),
      [`GET ${P}/cbe-assessments/${A1}/results`]: list("results", []),
      [RESULTS]: echo,
    });
    await saveCbeEntries(input({ results: [{ studentId: L1, strandId: S1, code: "B" }] }));
    expect(bodies()[0]).toMatchObject({ level_code: "B", points: 60 });
    const err = await writeError(() => saveCbeEntries(input({ results: [{ studentId: L1, strandId: S2, code: "EE" }] })));
    expect(err.retryable).toBe(false);
    expect(err.message).toMatch(/not a level of this assessment's rubric/);
    expect(posts()).toHaveLength(1);
  });

  it("changes an existing result with its row_version and a reason, keeping what else was recorded; leaves an unchanged one alone", async () => {
    boot({
      ...assessmentRoute(),
      [`GET ${P}/cbe-assessments/${A1}/results`]: list("results", [
        result({ id: "r1", learner_id: L1, strand_id: S1, level_code: "ME", points: "3", row_version: 4, observation: "Seen in class", teacher_feedback: "Keep going", completion_status: "reviewed", evidence_asset_id: "e1e1e1e1-1111-4111-8111-111111111111" }),
        result({ id: "r2", learner_id: L1, strand_id: S2, level_code: "AE", points: "2", row_version: 1, teacher_feedback: "Keep going" }),
      ]),
      [RESULTS]: echo,
    });
    await saveCbeEntries(input({ results: [{ studentId: L1, strandId: S1, code: "EE" }, { studentId: L1, strandId: S2, code: "AE" }] }));
    expect(posts()).toHaveLength(1);
    expect(bodies()[0]).toEqual({
      learner_id: L1, strand_id: S1, level_code: "EE", points: 4, teacher_feedback: "Keep going", observation: "Seen in class",
      evidence_asset_id: "e1e1e1e1-1111-4111-8111-111111111111", completion_status: "reviewed", criterion_scores: null,
      row_version: 4, reason: CBE_REVISION_REASON,
    });
    expect(CBE_REVISION_REASON.length).toBeGreaterThanOrEqual(5);
  });

  it("sends nothing when nothing changed", async () => {
    boot({ ...assessmentRoute(), [`GET ${P}/cbe-assessments/${A1}/results`]: list("results", [result()]), [RESULTS]: echo });
    await saveCbeEntries(input({ results: [{ studentId: L1, strandId: S1, code: "ME" }] }));
    expect(posts()).toHaveLength(0);
  });

  it("keeps a learner's comment as the feedback on all of their strand results, and a blank comment removes it", async () => {
    boot({
      ...assessmentRoute(),
      [`GET ${P}/cbe-assessments/${A1}/results`]: list("results", [
        result({ id: "r1", learner_id: L1, strand_id: S1, level_code: "ME", points: "3", row_version: 2 }),
        result({ id: "r2", learner_id: L1, strand_id: S2, level_code: "AE", points: "2", row_version: 3, teacher_feedback: "old" }),
        result({ id: "r3", learner_id: L2, strand_id: S1, level_code: "BE", points: "1", row_version: 1, teacher_feedback: "To remove" }),
      ]),
      [RESULTS]: echo,
    });
    await saveCbeEntries(input({ results: [{ studentId: L1, strandId: S3, code: "EE" }], comments: [{ studentId: L1, comment: "  Well done  " }, { studentId: L2, comment: "   " }] }));
    const byKey = new Map(bodies().map((b) => [`${b.learner_id}|${b.strand_id}`, b]));
    expect(byKey.size).toBe(4);
    expect(byKey.get(`${L1}|${S3}`)).toMatchObject({ level_code: "EE", teacher_feedback: "Well done" });
    expect(byKey.get(`${L1}|${S3}`)).not.toHaveProperty("row_version");
    expect(byKey.get(`${L1}|${S1}`)).toMatchObject({ level_code: "ME", points: 3, teacher_feedback: "Well done", row_version: 2 });
    expect(byKey.get(`${L1}|${S2}`)).toMatchObject({ level_code: "AE", points: 2, teacher_feedback: "Well done", row_version: 3 });
    expect(byKey.get(`${L2}|${S1}`)).toMatchObject({ level_code: "BE", teacher_feedback: null, row_version: 1 });
  });

  it("refuses a cleared cell before sending anything, as something the new system cannot do yet", async () => {
    boot({ ...assessmentRoute(), [`GET ${P}/cbe-assessments/${A1}/results`]: list("results", []), [RESULTS]: echo });
    const err = await writeError(() => saveCbeEntries(input({
      results: [{ studentId: L1, strandId: S1, code: "EE" }], cleared: [{ studentId: L2, strandId: S1 }],
    })));
    expect(err.retryable).toBe(false);
    expect(err.message).toBe(new NotOnApiError("Clearing a judged strand back to blank").message);
    expect(api.calls).toHaveLength(0);
  });

  it("refuses a comment for a learner with no strand judged, before sending anything", async () => {
    boot({ ...assessmentRoute(), [`GET ${P}/cbe-assessments/${A1}/results`]: list("results", []), [RESULTS]: echo });
    const err = await writeError(() => saveCbeEntries(input({
      results: [{ studentId: L1, strandId: S1, code: "EE" }], comments: [{ studentId: L2, comment: "Hello" }],
    })));
    expect(err.retryable).toBe(false);
    expect(err.message).toMatch(/not on the new system yet/);
    expect(posts()).toHaveLength(0);
  });

  it("turns the API's refusal of a write into a WriteError that is not retried", async () => {
    boot({
      ...assessmentRoute(), [`GET ${P}/cbe-assessments/${A1}/results`]: list("results", []),
      [RESULTS]: refused("forbidden", 403, "Missing resource.academics.write"),
    });
    const err = await writeError(() => saveCbeEntries(input({ results: [{ studentId: L1, strandId: S1, code: "EE" }] })));
    expect(err.retryable).toBe(false);
    expect(err.status).toBe(403);
    expect(err.message).toBe("Missing resource.academics.write");
  });

  it("reports a partly saved grid, and retries only when a fault was the server's or the network's", async () => {
    boot({
      ...assessmentRoute(), [`GET ${P}/cbe-assessments/${A1}/results`]: list("results", []),
      [RESULTS]: (c) => ((c.body as { learner_id: string }).learner_id === L2 ? refused("conflict", 409, "Closed CBE assessments do not accept result changes") : echo(c)),
    });
    const err = await writeError(() => saveCbeEntries(input({ results: [{ studentId: L1, strandId: S1, code: "EE" }, { studentId: L2, strandId: S1, code: "BE" }] })));
    expect(err.message).toBe("Saved 1 of 2 judgements (1 failed: Closed CBE assessments do not accept result changes)");
    expect(err.retryable).toBe(false);
    api.on(RESULTS, { networkError: true });
    expect((await writeError(() => saveCbeEntries(input({ results: [{ studentId: L1, strandId: S1, code: "EE" }] })))).retryable).toBe(true);
  });

  it("fails as a WriteError when the assessment cannot be read", async () => {
    boot({ [`GET ${P}/cbe-assessments/${A1}`]: refused("not_found", 404, "CBE assessment not found"), [`GET ${P}/cbe-assessments/${A1}/results`]: refused("not_found", 404, "CBE assessment not found") });
    const err = await writeError(() => saveCbeEntries(input({ results: [{ studentId: L1, strandId: S1, code: "EE" }] })));
    expect(err.message).toBe("CBE assessment not found");
    expect(err.retryable).toBe(false);
  });
});

describe("publishCbeAssessment on the API", () => {
  it("publishes with an idempotency key", async () => {
    boot({ [`POST ${P}/cbe-assessments/${A1}/publish`]: { body: { cbe_assessment: assessment({ status: "published", published_at: "2026-05-21T09:00:00Z" }) } } });
    await expect(publishCbeAssessment(A1)).resolves.toBeUndefined();
    expect(api.callsTo(`POST ${P}/cbe-assessments/${A1}/publish`)[0]!.headers["idempotency-key"]).toBeTruthy();
  });

  it("does not check that the grid is complete (the API does not); a published one is refused in the API's words", async () => {
    boot({ [`POST ${P}/cbe-assessments/${A1}/publish`]: refused("conflict", 409, "Only a draft CBE assessment can be published") });
    await expect(publishCbeAssessment(A1)).rejects.toThrow("Only a draft CBE assessment can be published");
    expect(api.calls.filter((c) => c.method === "GET" && c.path.includes("/results"))).toHaveLength(0);
  });
});
