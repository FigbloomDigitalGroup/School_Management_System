import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { createTestApp, type FixtureIds } from "./support.js";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";
import { STRUCTURE_REQUEST_SCHEMAS } from "../src/http/routes/academicsStructure.js";
import { ASSESSMENT_REQUEST_SCHEMAS } from "../src/http/routes/academicsAssessments.js";
import { CBE_REQUEST_SCHEMAS } from "../src/http/routes/academicsCbe.js";
import { HIGHER_REQUEST_SCHEMAS } from "../src/http/routes/academicsHigher.js";
import { ATTENDANCE_REQUEST_SCHEMAS } from "../src/http/routes/attendance.js";
import { COMPLETION_REQUEST_SCHEMAS } from "../src/http/routes/modulesCompletion.js";
import { HOLIDAY_REQUEST_SCHEMAS } from "../src/http/routes/holidays.js";

/**
 * OA-1 drift guard for the Stage 9/10 contract (both directions):
 *  1. every runtime request schema equals the spec's request body (generated from zod, so any later
 *     change to either side fails here);
 *  2. every Stage 9/10 operation documents a 2xx response schema and a $ref request body;
 *  3. a tour calls EVERY Stage 9/10 operation and validates each success body against the documented
 *     schema (undocumented properties fail), and asserts the tour covered them all.
 */
type Json = any;

const spec = loadSpec();
const REGISTRY: Record<string, z.ZodType> = {
  ...STRUCTURE_REQUEST_SCHEMAS,
  ...ASSESSMENT_REQUEST_SCHEMAS,
  ...CBE_REQUEST_SCHEMAS,
  ...HIGHER_REQUEST_SCHEMAS,
  ...ATTENDANCE_REQUEST_SCHEMAS,
  ...COMPLETION_REQUEST_SCHEMAS,
  ...HOLIDAY_REQUEST_SCHEMAS,
};

function stage910Ops(): string[] {
  const out: string[] = [];
  for (const [p, item] of Object.entries<Json>(spec.paths)) {
    for (const [m, op] of Object.entries<Json>(item)) {
      if (op?.tags?.some((t: string) => t === "academics" || t === "attendance")) out.push(`${m.toUpperCase()} ${p}`);
    }
  }
  return out.sort();
}

describe("OA-1 static contract", () => {
  it("every runtime request schema equals its OpenAPI request body", () => {
    const drift: string[] = [];
    for (const [key, schema] of Object.entries(REGISTRY)) {
      const [method, path] = key.split(" ") as [string, string];
      const body = spec.paths[path]?.[method.toLowerCase()]?.requestBody?.content?.["application/json"]?.schema;
      if (!body?.$ref) {
        drift.push(`${key}: no $ref request body`);
        continue;
      }
      const documented = String(body.$ref).slice(2).split("/").reduce((cur: Json, k: string) => cur?.[k], spec);
      const runtime = z.toJSONSchema(schema, { unrepresentable: "any" }) as Json;
      delete runtime.$schema;
      if (!isDeepStrictEqual(documented, runtime)) drift.push(`${key}: spec and runtime schemas differ`);
    }
    expect(drift).toEqual([]);
  });

  it("every Stage 9/10 operation has a 2xx schema, and every body-taking one a registered request schema", () => {
    const bad: string[] = [];
    for (const key of stage910Ops()) {
      const [method, path] = key.split(" ") as [string, string];
      const op = spec.paths[path][method.toLowerCase()];
      const ok = Object.entries<Json>(op.responses).filter(([c]) => c.startsWith("2"));
      if (ok.length === 0 || !ok.every(([, r]) => r.content?.["application/json"]?.schema)) bad.push(`${key}: 2xx schema missing`);
      const rb = op.requestBody?.content?.["application/json"]?.schema;
      if (rb && !REGISTRY[key]) bad.push(`${key}: request body has no runtime schema registration`);
      if (rb && rb.additionalProperties === true) bad.push(`${key}: request body allows arbitrary properties`);
    }
    expect(bad).toEqual([]);
    // 84 + migration 101: PATCH subject, PATCH class, class archive, PATCH teaching assignment, its archive; + migration 107: PATCH he-section;
    // + migration 110: publish an online exam paper; + migration 125: PATCH and archive homework;
    // + migration 127: PATCH, publish, unpublish and archive a learning material;
    // + migration 128: PATCH and archive an online exam paper;
    // + migration 129: PATCH (rename) and archive an exam (assessment);
    // + W1.9 (no migration; 029 grants): PATCH and archive a timetable slot;
    // + W1.10c (migration 134): DELETE (clear) a competency rating;
    // + migration 132 (W1.8): PATCH he-course, list/add a section meeting, PATCH/archive a meeting, withdraw an enrolment;
    // + W2.15 (no migration): promote a class;
    // + the promotion roster read (no migration): everything the Promote window needs about a class;
    // + W2.9 (migration 153): list, save and clear the report card comments of a class and term (+3);
    // + migration 156 (W2.12): GET one online exam paper with its typed body;
    // + migration 160 (modulesCompletion.ts): link a subject to a learning area, list/create a higher-ed section assessment, list/save its marks,
    //   list/create/cancel period-level timetable cover (+8);
    // + migrations 159 (W2.10/W2.13, academicsHigher.ts and the report-card routes): list a paper's attempts, mark an attempt, override an attempt,
    //   release results, send results to the gradebook, send a report card (+6);
    // + the school calendar (migration 167): list the shared holidays and the school's days off, add a day off, archive a day off (+3).
    // + FIG-1872 (Wave 1+2): PATCH academic-terms/{termId}, POST attendance-registers/bulk, POST assessments/{assessmentId}/marks/bulk (+3).
    // + archive of a term, archive of a subject and restore of a class (migration 192 adds academic_terms.archived_at) (+3).
    expect(stage910Ops().length).toBe(139);
  });
});

describe("OA-1 runtime conformance tour", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  let token: string;
  const covered = new Set<string>();
  const problems: string[] = [];

  async function call(method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE", template: string, vars: Record<string, string>, payload?: unknown, query = "") {
    const url = template.replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? `MISSING_${k}`) + query;
    const res = await ctx.app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}`, "x-tenant-id": ids.tenantA },
      ...(payload === undefined ? {} : { payload: payload as Json }),
    });
    const key = `${method} ${template}`;
    if (res.statusCode >= 200 && res.statusCode < 300) {
      const schema = responseSchema(spec, method, template, res.statusCode);
      if (typeof schema === "string") problems.push(schema);
      else {
        const errs = validate(spec, schema, res.json());
        if (errs.length) problems.push(`${key} ${res.statusCode}: ${errs.slice(0, 5).join("; ")}`);
        else covered.add(key);
      }
    } else {
      problems.push(`${key}: unexpected ${res.statusCode} ${res.body.slice(0, 200)}`);
    }
    return res.json() as Json;
  }

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const login = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/login/email",
      payload: { email: "admin-a@example.com", password: "correct-horse-battery" },
    });
    token = login.json().token as string;
    await ctx.pool.query(
      `INSERT INTO school_profiles (tenant_id, institution_type) VALUES ($1, 'higher_ed')
       ON CONFLICT (tenant_id) DO UPDATE SET institution_type = 'higher_ed'`,
      [ids.tenantA],
    );
  }, 120_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("every Stage 9/10 operation answers with a body that matches its documented schema", async () => {
    const T = "/v1/tenants/{tenantId}";
    const v: Record<string, string> = { tenantId: ids.tenantA };
    const day = await ctx.pool.query<{ d: string }>(
      `SELECT (now() AT TIME ZONE COALESCE(t.timezone, 'Africa/Nairobi'))::date::text AS d FROM tenants t WHERE t.id = $1`,
      [ids.tenantA],
    );
    const today = day.rows[0]!.d;

    // structure
    v.academicYearId = (await call("POST", `${T}/academic-years`, v, { label: "Tour", starts_on: "2020-01-01", ends_on: "2035-12-31" })).academic_year.id;
    await call("GET", `${T}/academic-years`, v);
    await call("GET", `${T}/academic-years/{academicYearId}`, v);
    await call("POST", `${T}/academic-years/{academicYearId}/set-current`, v, {});
    v.termId = (await call("POST", `${T}/academic-terms`, v, { academic_year_id: v.academicYearId, index: 1, label: "Tour T1", starts_on: "2020-01-01", ends_on: "2035-12-31" })).term.id;
    await call("GET", `${T}/academic-terms`, v);
    await call("GET", `${T}/academic-terms/{termId}`, v);
    await call("PATCH", `${T}/academic-terms/{termId}`, v, { label: "Tour T1 edited" });
    await call("POST", `${T}/academic-terms/{termId}/set-current`, v, {});
    // migration 192: a spare term nothing is recorded against, archived at once (the response carries archived_at)
    const spareTermId = (await call("POST", `${T}/academic-terms`, v, { academic_year_id: v.academicYearId, index: 3, label: "Tour spare term", starts_on: "2020-01-01", ends_on: "2020-02-01" })).term.id as string;
    await call("POST", `${T}/academic-terms/{termId}/archive`, { ...v, termId: spareTermId });
    await call("GET", `${T}/academic-terms`, v, undefined, "?include_archived=true");
    v.subjectId =(await call("POST", `${T}/subjects`, v, { code: "TOUR", name: "Tour subject" })).subject.id;
    await call("GET", `${T}/subjects`, v);
    await call("PATCH", `${T}/subjects/{subjectId}`, v, { education_level: "secondary", min_form_level: 1, max_form_level: 4, is_core: false });
    // migration 180: a Playgroup subject, so the Subject response enum is checked against a Playgroup value (create, then the list)
    await call("POST", `${T}/subjects`, v, { code: "TOURPG", name: "Tour playgroup subject", education_level: "playgroup", min_form_level: 1, max_form_level: 1 });
    // the archive of a subject: a spare one nothing uses, then the list shows it archived
    const spareSubjectId = (await call("POST", `${T}/subjects`, v, { code: "TOURSPARE", name: "Tour spare subject" })).subject.id as string;
    await call("POST", `${T}/subjects/{subjectId}/archive`, { ...v, subjectId: spareSubjectId });
    await call("GET", `${T}/subjects`, v, undefined, "?active=false");
    await call("GET", `${T}/subjects`, v);
    v.classId = (await call("POST", `${T}/classes`, v, { academic_year_id: v.academicYearId, name: "Tour class", form_level: 1, stream: "East", room: "Tour room" })).school_class.id;
    await call("GET", `${T}/classes`, v);
    await call("GET", `${T}/classes/{classId}`, v);
    await call("PATCH", `${T}/classes/{classId}`, v, { room: "Tour lab", class_teacher_staff_id: null });
    // migration 180: a Playgroup class (create, patch, and the list/read below carry it), so the SchoolClass response enum sees it
    const playgroupClass = await call("POST", `${T}/classes`, v, { academic_year_id: v.academicYearId, name: "Tour playgroup", form_level: 1, education_level: "playgroup" });
    await call("PATCH", `${T}/classes/{classId}`, { ...v, classId: playgroupClass.school_class.id }, { room: "Tour sandpit" });
    await call("GET", `${T}/classes`, v);
    const learner = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/learners`,
      headers: { authorization: `Bearer ${token}`, "x-tenant-id": ids.tenantA },
      payload: { admission_no: "TOUR1", full_name: "Tour Learner", gender: "female" },
    });
    v.learnerId = learner.json().learner.id;
    v.membershipId = (await call("POST", `${T}/class-memberships`, v, { learner_id: v.learnerId, class_id: v.classId })).membership.id;
    await call("GET", `${T}/class-memberships`, v);
    const staff = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/staff`,
      headers: { authorization: `Bearer ${token}`, "x-tenant-id": ids.tenantA },
      payload: { full_name: "Tour Teacher", classification: "teacher", userId: ids.teacherA },
    });
    const assignmentId = (await call("POST", `${T}/teaching-assignments`, v, { staff_member_id: staff.json().staff.id, class_id: v.classId, subject_id: v.subjectId })).assignment.id;
    v.assignmentId = assignmentId;
    await call("GET", `${T}/teaching-assignments`, v);
    const secondStaff = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/staff`,
      headers: { authorization: `Bearer ${token}`, "x-tenant-id": ids.tenantA },
      payload: { full_name: "Tour Teacher Two", classification: "teacher" },
    });
    await call("PATCH", `${T}/teaching-assignments/{assignmentId}`, v, { staff_member_id: secondStaff.json().staff.id });
    v.slotId = (await call("POST", `${T}/timetable-slots`, v, { class_id: v.classId, subject_id: v.subjectId, teaching_assignment_id: assignmentId, day_of_week: 2, starts_at: "08:00", ends_at: "08:40", room: "Lab" })).slot.id;
    await call("GET", `${T}/timetable-slots`, v, undefined, `?classId=${v.classId}`);
    await call("PATCH", `${T}/timetable-slots/{slotId}`, v, { room: "Lab 2", starts_at: "08:05", ends_at: "08:45" });
    // migration 160 (W2.21): period-level cover for a slot
    v.coverageId = (await call("POST", `${T}/timetable-coverage`, v, { slot_id: v.slotId, cover_date: "2030-01-07", absent_staff_id: staff.json().staff.id, note: "Tour cover" })).coverage.id;
    await call("GET", `${T}/timetable-coverage`, v, undefined, "?from=2030-01-01&to=2030-12-31");
    await call("POST", `${T}/timetable-coverage/{coverageId}/cancel`, v);

    // assessments
    v.assessmentId = (await call("POST", `${T}/assessments`, v, { class_id: v.classId, subject_id: v.subjectId, term_id: v.termId, title: "Tour exam", kind: "exam", max_score: 50, components: [{ name: "Paper 1", max_score: 50 }] })).assessment.id;
    await call("GET", `${T}/assessments`, v);
    await call("POST", `${T}/assessments/{assessmentId}/marks`, v, { learner_id: v.learnerId, score: 20, grade: "C" });
    await call("POST", `${T}/assessments/{assessmentId}/marks/bulk`, v, { marks: [{ learner_id: v.learnerId, score: 20, grade: "C", row_version: 1 }] });
    await call("GET", `${T}/assessments/{assessmentId}/marks`, v);
    await call("POST", `${T}/assessments/{assessmentId}/publish`, v, {});
    // the bulk write above updated the mark (version 1 -> 2), so the correction must name version 2
    await call("POST", `${T}/assessments/{assessmentId}/mark-corrections`, v, { learner_id: v.learnerId, score: 22, grade: "C", reason: "Tour correction", row_version: 2 });
    await call("POST", `${T}/assessments/{assessmentId}/close`, v);
    await call("GET", `${T}/assessments/{assessmentId}/mark-corrections`, v);
    await call("PATCH", `${T}/assessments/{assessmentId}`, v, { title: "Tour exam, renamed" }); // migration 129
    await call("POST", `${T}/assessments/{assessmentId}/archive`, v);
    v.homeworkId = (await call("POST", `${T}/homework-items`, v, { class_id: v.classId, subject_id: v.subjectId, term_id: v.termId, title: "Tour homework", due_on: "2030-01-01", body: "Read" })).homework.id;
    await call("PATCH", `${T}/homework-items/{homeworkId}`, v, { body: "" });
    await call("GET", `${T}/homework-items`, v);
    await call("POST", `${T}/homework-items/{homeworkId}/archive`, v);
    v.materialId = (await call("POST", `${T}/learning-materials`, v, { title: "Tour notes", description: "Notes", class_id: v.classId, subject_id: v.subjectId })).material.id;
    await call("PATCH", `${T}/learning-materials/{materialId}`, v, { title: "Tour notes, edited" });
    await call("POST", `${T}/learning-materials/{materialId}/publish`, v);
    await call("POST", `${T}/learning-materials/{materialId}/unpublish`, v);
    await call("GET", `${T}/learning-materials`, v);
    await call("POST", `${T}/learning-materials/{materialId}/archive`, v);
    await call("POST", `${T}/grading-schemes`, v, { name: "Tour scheme", rules: { bands: [{ min: 0, max: 50, grade: "D" }, { min: 50, max: 100, grade: "A" }] } });
    await call("GET", `${T}/grading-schemes`, v);
    await call("POST", `${T}/report-cards`, v, { term_id: v.termId, class_id: v.classId });
    await call("GET", `${T}/report-cards`, v, undefined, `?classId=${v.classId}&termId=${v.termId}`);
    // W2.9: report card options and comments (migration 153)
    await call("POST", `${T}/report-cards`, v, { term_id: v.termId, class_id: v.classId, assessment_ids: [], options: { show_position: true, next_term_begins: "2031-01-06" } });
    // W2.10: a draft card stays hidden from families until it is sent
    v.reportCardId = (await call("POST", `${T}/report-cards`, v, { term_id: v.termId, class_id: v.classId, draft: true })).report_card.id;
    await call("POST", `${T}/report-cards/{reportCardId}/send`, v);
    await call("PUT", `${T}/report-card-comments`, v, { class_id: v.classId, term_id: v.termId, comments: [{ learner_id: v.learnerId, teacher_comment: "Tour comment" }] });
    await call("GET", `${T}/report-card-comments`, v, undefined, `?classId=${v.classId}&termId=${v.termId}`);
    await call("DELETE", `${T}/report-card-comments`, v, undefined, `?classId=${v.classId}&termId=${v.termId}`);

    // CBC/CBE
    v.provenanceId = (await call("POST", `${T}/curriculum-provenance`, v, { source_kind: "school_configured", source_label: "Tour notes", source_uri: "https://example.org/x", notes: "School configured" })).provenance.id;
    await call("GET", `${T}/curriculum-provenance`, v);
    v.areaId = (await call("POST", `${T}/learning-areas`, v, {
      provenance_id: v.provenanceId,
      code: "TA",
      name: "Tour area",
      education_level: "junior_secondary",
      min_grade: 7,
      max_grade: 9,
      is_core: true,
    })).learning_area.id;
    // migration 180: a Playgroup learning area, so the LearningArea response enum sees a Playgroup value
    await call("POST", `${T}/learning-areas`, v, { provenance_id: v.provenanceId, code: "TPG", name: "Tour playgroup area", education_level: "playgroup", min_grade: 1, max_grade: 1 });
    await call("GET", `${T}/learning-areas`, v);
    // migration 160 (W2.16a): link a subject to a learning area, then clear the link
    await call("PUT", `${T}/subjects/{subjectId}/learning-area`, v, { learning_area_id: v.areaId });
    await call("PUT", `${T}/subjects/{subjectId}/learning-area`, v, { learning_area_id: null });
    v.strandId = (await call("POST", `${T}/strands`, v, { learning_area_id: v.areaId, code: "TS", name: "Tour strand" })).strand.id;
    await call("GET", `${T}/strands`, v);
    v.subStrandId = (await call("POST", `${T}/sub-strands`, v, { strand_id: v.strandId, code: "TSS", name: "Tour sub" })).sub_strand.id;
    await call("GET", `${T}/sub-strands`, v);
    await call("POST", `${T}/learning-outcomes`, v, { sub_strand_id: v.subStrandId, code: "TO", statement: "Can tour" });
    await call("GET", `${T}/learning-outcomes`, v);
    v.rubricId = (await call("POST", `${T}/rubric-configs`, v, { name: "Tour rubric", descriptors: [{ level_code: "ME", label: "Meets", points: 3 }, { level_code: "EE", label: "Exceeds", points: 4 }] })).rubric_config.id;
    await call("GET", `${T}/rubric-configs`, v);
    await call("GET", `${T}/curriculum-reference`, v);
    v.cbeAssessmentId = (await call("POST", `${T}/cbe-assessments`, v, { class_id: v.classId, learning_area_id: v.areaId, term_id: v.termId, title: "Tour CBE", rubric_config_id: v.rubricId })).cbe_assessment.id;
    await call("GET", `${T}/cbe-assessments`, v);
    await call("GET", `${T}/cbe-assessments/{cbeAssessmentId}`, v);
    await call("POST", `${T}/cbe-assessments/{cbeAssessmentId}/results`, v, { learner_id: v.learnerId, strand_id: v.strandId, level_code: "ME", points: 3 });
    await call("POST", `${T}/cbe-assessments/{cbeAssessmentId}/results`, v, { learner_id: v.learnerId, strand_id: v.strandId, level_code: "EE", points: 4, row_version: 1, reason: "Tour revision" });
    await call("GET", `${T}/cbe-assessments/{cbeAssessmentId}/results`, v);
    await call("POST", `${T}/cbe-assessments/{cbeAssessmentId}/publish`, v);
    await call("POST", `${T}/cbe-assessments/{cbeAssessmentId}/close`, v);
    await call("GET", `${T}/learners/{learnerId}/cbe-progress`, v, undefined, `?termId=${v.termId}`);
    const ratingId = (await call("POST", `${T}/competency-ratings`, v, { term_id: v.termId, learner_id: v.learnerId, kind: "competency", item: "communication", level_code: "ME" })).rating.id as string;
    await call("GET", `${T}/competency-ratings`, v, undefined, `?termId=${v.termId}`);
    await call("DELETE", `${T}/competency-ratings/{ratingId}`, { ...v, ratingId });
    await call("POST", `${T}/evidence-assets`, v, { provenance_id: v.provenanceId, title: "Tour evidence", learner_id: v.learnerId });
    await call("GET", `${T}/evidence-assets`, v);

    // higher education + online assessment
    const courseId = (await call("POST", `${T}/he-courses`, v, { code: "TOUR101", title: "Tour course", credit_hours: 3 })).course.id;
    await call("GET", `${T}/he-courses`, v);
    v.courseId = courseId;
    await call("PATCH", `${T}/he-courses/{courseId}`, v, { department: "Computer Science" });
    const sectionId = (await call("POST", `${T}/he-sections`, v, { course_id: courseId, term_id: v.termId, label: "A", instructor_staff_id: null })).section.id;
    v.sectionId = sectionId;
    await call("GET", `${T}/he-sections`, v);
    await call("PATCH", `${T}/he-sections/{sectionId}`, v, { instructor_staff_id: staff.json().staff.id, room: "LH 3", capacity: 40 });
    // migration 160 (W2.16b): the section's own assessments and their marks (the GPA gradebook)
    const sectionAssessmentId = (await call("POST", `${T}/he-sections/{sectionId}/assessments`, v, { title: "Tour CAT", kind: "cat", weight: 30, max_score: 50 })).assessment.id as string;
    await call("GET", `${T}/he-sections/{sectionId}/assessments`, v);
    await call("PUT", `${T}/he-section-assessments/{assessmentId}/marks`, { ...v, assessmentId: sectionAssessmentId }, { marks: [{ learner_id: v.learnerId, score: 41.5 }] });
    await call("GET", `${T}/he-section-assessments/{assessmentId}/marks`, { ...v, assessmentId: sectionAssessmentId });
    v.meetingId = (await call("POST", `${T}/he-sections/{sectionId}/meetings`, v, { day_of_week: 2, starts_at: "09:00", ends_at: "11:00", label: "Lecture", room: "LH 3" })).meeting.id;
    await call("GET", `${T}/he-sections/{sectionId}/meetings`, v);
    await call("PATCH", `${T}/he-section-meetings/{meetingId}`, v, { ends_at: "10:30" });
    await call("POST", `${T}/he-section-meetings/{meetingId}/archive`, v);
    v.enrolmentId = (await call("POST", `${T}/he-enrolments`, v, { section_id: sectionId, learner_id: v.learnerId })).enrolment.id;
    await call("GET", `${T}/he-enrolments`, v);
    await call("POST", `${T}/he-enrolments/{enrolmentId}/grade`, v, { score: 60, grade: "B" });
    await call("GET", `${T}/he-enrolments/{enrolmentId}/grade`, v);
    await call("POST", `${T}/he-enrolments/{enrolmentId}/grade-corrections`, v, { score: 65, grade: "B", reason: "Tour correction", row_version: 1 });
    await call("GET", `${T}/he-enrolments/{enrolmentId}/grade-revisions`, v);
    await call("POST", `${T}/he-enrolments/{enrolmentId}/withdraw`, v);
    // W2.13: the paper is linked to a draft exam of the same class, subject and (current) term, so its scores can be sent there
    const linkedExamId = (await call("POST", `${T}/assessments`, v, { class_id: v.classId, subject_id: v.subjectId, term_id: v.termId, title: "Tour linked exam", kind: "exam", max_score: 50 })).assessment.id as string;
    v.paperId = (await call("POST", `${T}/online-exam-papers`, v, {
      class_id: v.classId,
      subject_id: v.subjectId,
      title: "Tour paper",
      max_score: 20,
      assessment_id: linkedExamId,
      questions: [
        { id: "q1", prompt: "Capital of Kenya?", kind: "mcq", options: ["Nairobi", "Mombasa"], correct_answer: "Nairobi", points: 5 },
        { id: "q2", prompt: "Explain the tour.", kind: "long_answer", model_answer: "A walk through every operation.", points: 15 },
      ],
    })).paper.id;
    await call("GET", `${T}/online-exam-papers`, v);
    await call("POST", `${T}/online-exam-papers/{paperId}/publish`, v); // migration 110 (docs/STUDENT-ACCOUNTS.md)
    v.attemptId =(await call("POST", `${T}/online-exam-papers/{paperId}/attempts`, v, { learner_id: v.learnerId })).attempt.id;
    await call("POST", `${T}/online-exam-attempts/{attemptId}/submit`, v, { score: 15 });
    // W2.13 (migration 159): the scripts of the paper: list, mark, extend, release, send to the Gradebook (the linked draft exam)
    await call("GET", `${T}/online-exam-papers/{paperId}/attempts`, v);
    await call("POST", `${T}/online-exam-attempts/{attemptId}/mark`, v, { manual_marks: { q2: 11 }, feedback: { q2: "Good" }, final_score: 16 });
    await call("POST", `${T}/online-exam-papers/{paperId}/attempts/{attemptId}/override`, v, { extended_until: "2030-01-01T10:00:00Z", excused: false, excuse_reason: "Tour extension" });
    await call("POST", `${T}/online-exam-papers/{paperId}/release`, v);
    await call("POST", `${T}/online-exam-papers/{paperId}/send-to-gradebook`, v);
    await call("GET", `${T}/online-exam-papers/{paperId}/attempts`, v); // again: now marked, extended, released and sent
    await call("GET", `${T}/online-exam-papers/{paperId}`, v); // W2.12 (the paper with its typed body)
    await call("PATCH", `${T}/online-exam-papers/{paperId}`, v, { title: "Tour paper, edited" }); // migration 128 (a title may change after attempts)
    await call("POST", `${T}/online-exam-papers/{paperId}/archive`, v);

    // attendance
    await call("GET", `${T}/attendance-settings`, v);
    await call("PUT", `${T}/attendance-settings`, v, { afternoon_enabled: true, percentage_mode: "session" });
    await call("POST", `${T}/attendance-registers`, v, { learner_id: v.learnerId, class_id: v.classId, term_id: v.termId, taken_on: today, mark: "present", note: "On time" });
    await call("POST", `${T}/attendance-registers/bulk`, v, { class_id: v.classId, term_id: v.termId, taken_on: today, entries: [{ learner_id: v.learnerId, mark: "present", note: "On time" }] });
    await call("GET", `${T}/attendance-registers`, v);
    await call("GET", `${T}/attendance-counted`, v, undefined, `?termId=${v.termId}`);
    v.signOutId = (await call("POST", `${T}/early-sign-outs`, v, { learner_id: v.learnerId, reason: "Clinic", collected_by_name: "Tour Parent", collected_by_relationship: "Mother", id_number: "TOUR123", phone: "+254700000111", authorised_by: "Office", note: "Tour" })).sign_out.id;
    await call("GET", `${T}/early-sign-outs`, v);
    await call("GET", `${T}/early-sign-outs/{signOutId}`, v);
    await call("POST", `${T}/early-sign-outs/{signOutId}/void`, v, { reason: "Entered in error" });
    await call("POST", `${T}/class-memberships/{membershipId}/archive`, v, {});
    // W2.15: promote the class's learner into a class of a later year (needs the learner placed again first)
    {
      const nextYear = await call("POST", `${T}/academic-years`, v, { label: "Tour next year", starts_on: "2036-01-01", ends_on: "2036-12-31" });
      const nextClass = await call("POST", `${T}/classes`, v, { academic_year_id: nextYear.academic_year.id, name: "Tour next class", form_level: 2 });
      await call("POST", `${T}/class-memberships`, v, { learner_id: v.learnerId, class_id: v.classId });
      // migration 180: a Playgroup class among the roster's targets, so the PromotionRosterClass enum sees a Playgroup value
      await call("POST", `${T}/classes`, v, { academic_year_id: nextYear.academic_year.id, name: "Tour next playgroup", form_level: 1, education_level: "playgroup" });
      await call("GET", `${T}/classes/{classId}/promotion-roster`, v);
      await call("POST", `${T}/classes/{classId}/promotion`, v, { moves: [{ to_class_id: nextClass.school_class.id, learner_ids: [v.learnerId] }] });
    }
    // the school calendar: the shared public holidays with the school's own days off
    await call("GET", `${T}/holidays`, v);
    v.dayOffId = (await call("POST", `${T}/holidays/days-off`, v, { starts_on: "2036-04-01", ends_on: "2036-04-05", name: "Tour break", kind: "mid_term" })).day_off.id;
    await call("POST", `${T}/holidays/days-off/{dayOffId}/archive`, v);
    // W1.9: archive the timetable slot before ending the assignment and class
    await call("POST", `${T}/timetable-slots/{slotId}/archive`, v);
    // migration 101: end the assignment, then archive the class (its only learner has just left it)
    await call("POST", `${T}/teaching-assignments/{assignmentId}/archive`, v);
    await call("POST", `${T}/classes/{classId}/archive`, v);
    // the class comes back (only the class row: the assignment and the membership stay ended)
    await call("POST", `${T}/classes/{classId}/restore`, v);

    expect(problems).toEqual([]);
    const missing = stage910Ops().filter((k) => !covered.has(k));
    expect(missing).toEqual([]);
  });
});
