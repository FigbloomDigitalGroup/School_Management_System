import { supabase } from "./supabase";
import { onApi } from "./backend";
import { NotOnApiError } from "./capabilities";
import {
  apiFetchClassReportCards, apiFetchReportCardSetup, apiFetchTermExams, apiFetchUnpublishedMarks, apiSaveReportCardComments, apiSaveReportCards,
  apiSendReportCards,
  type ApiReportCardChoice,
} from "./api/reportCardsApi";
import { activeTenantId } from "./api/peopleApi";
import { fetchAllPages } from "./paging";
import { gradeFor, pointsFor, summarise } from "./grading";
import { gradingSchemeFor, rubricFor, type GradingSchemeId } from "./gradingSchemes";
import { loadPublishedCbeResults } from "./cbeData";
import { fetchCompetencyRatings, ratedItems, type RatedItem } from "./competencies";
import { loadTermActivities, type TermActivities } from "./activities";
import { countAttendance, fetchAttendanceSettings, fetchSessionEntries, fetchSignOutDays } from "./attendanceSession";
import type { ClassLevel } from "./types";

/**
 * Report cards: one per learner per term, issued by the school.
 *
 * The office prepares a class: it picks the term's exams that count, and
 * every learner's card is worked out here from the whole class's marks —
 * average and grade per subject, class means, position — and stored as a
 * snapshot (report_cards.data). Families read the snapshot, never the marks
 * behind it: position and class means need classmates' marks, which RLS
 * rightly hides from them. See supabase/migrations/20261026000000_report_cards.sql.
 *
 * buildReportCards() is pure (tested in reportCards.test.ts); the rest load
 * and save. reportCardPdf.ts turns the snapshot into the PDF.
 */

// ------------------------------------------------------------------ the snapshot

export interface ReportCardSubject {
  name: string;
  code: string;
  /** Percentage per exam, in the same order as ReportCardData.exams; null = no mark. */
  scores: (number | null)[];
  /** Mean of the exams sat, as a whole percentage; null when none were. */
  average: number | null;
  grade: string | null;
  points: number | null;
  /** The class's mean of this subject's averages. */
  classMean: number | null;
}

export interface ReportCardCbeArea {
  area: string;
  assessment: string;
  /** Rubric code, e.g. "ME" or "EE2"; null when not judged. */
  level: string | null;
  label: string | null;
  comment: string | null;
  /** Each strand's level. Optional: cards prepared before strands were printed don't have it. */
  strands?: { name: string; level: string; label: string }[];
}

export interface ReportCardData {
  version: 1;
  school: { name: string; county: string | null; country: string; logoUrl: string | null; accent: string };
  learner: { id: string; name: string; admissionNo: string; className: string };
  term: { name: string; year: number; startsOn: string; endsOn: string };
  scheme: GradingSchemeId;
  exams: { id: string; name: string }[];
  subjects: ReportCardSubject[];
  summary: {
    subjectsSat: number;
    /** Sum of the subject averages. */
    total: number | null;
    mean: number | null;
    grade: string | null;
    points: number | null;
    /** Null when position is switched off, or the learner sat nothing. Ties share a place. */
    position: number | null;
    /** Learners with a mean, i.e. "out of". */
    ranked: number;
  };
  cbe: ReportCardCbeArea[];
  /** Core competencies and values the class teacher rated (CBC classes). Optional for older cards. */
  competencies?: RatedItem[];
  /** The rubric the levels on this card are read against, for the key; null for 8-4-4 classes. */
  rubric?: { code: string; label: string }[] | null;
  attendance: { present: number; days: number } | null;
  fees: { billedCents: number; paidCents: number } | null;
  /**
   * Clubs and achievements in the term (activities.ts termActivities).
   * Absent on older cards and null for a learner with neither: no section then.
   */
  activities?: TermActivities | null;
  classTeacher: string | null;
  nextTermBegins: string | null;
  preparedOn: string;
}

export interface ReportCardOptions {
  showPosition: boolean;
  showAttendance: boolean;
  showFees: boolean;
  /** Clubs and achievements in the term; a learner with none gets no section either way. */
  showActivities: boolean;
  /** YYYY-MM-DD, or null to leave it off. */
  nextTermBegins: string | null;
}

/** Position is common on 8-4-4 report cards and discouraged under CBC, so it starts off there. */
export function defaultReportCardOptions(scheme: GradingSchemeId): ReportCardOptions {
  return { showPosition: scheme === "kcse", showAttendance: true, showFees: false, showActivities: true, nextTermBegins: null };
}

// ------------------------------------------------------------------ working it out (pure)

export interface ReportCardInput {
  school: ReportCardData["school"];
  term: ReportCardData["term"];
  className: string;
  classTeacher: string | null;
  scheme: GradingSchemeId;
  /** In the order they should appear as columns. */
  exams: { id: string; name: string; outOf: number }[];
  learners: { id: string; name: string; admissionNo: string }[];
  marks: { studentId: string; examId: string; subjectId: string; subjectName: string; subjectCode: string; score: number | null }[];
  cbe?: Map<string, ReportCardCbeArea[]>;
  competencies?: Map<string, RatedItem[]>;
  rubric?: { code: string; label: string }[] | null;
  attendance?: Map<string, { present: number; days: number }>;
  fees?: Map<string, { billedCents: number; paidCents: number }>;
  activities?: Map<string, TermActivities>;
  options: ReportCardOptions;
  today: string;
}

const pct = (score: number, outOf: number) => (outOf > 0 ? (score / outOf) * 100 : 0);
const round = (n: number) => Math.round(n);

/**
 * Ranks by mean, highest first; equal means share a place and the next place
 * is skipped (1, 2, 2, 4), the way schools write it. Unranked (null) stays null.
 */
export function rankByMean(means: Map<string, number | null>): Map<string, number | null> {
  const ranked = [...means.entries()].filter((e): e is [string, number] => e[1] !== null).sort((a, b) => b[1] - a[1]);
  const out = new Map<string, number | null>([...means.keys()].map((k) => [k, null]));
  ranked.forEach(([id, mean], i) => {
    const prev = ranked[i - 1];
    out.set(id, prev && prev[1] === mean ? out.get(prev[0])! : i + 1);
  });
  return out;
}

/** Every learner's card for one class. A subject appears on a card only if the learner has a mark for it in one of the exams. */
export function buildReportCards(input: ReportCardInput): ReportCardData[] {
  const examIndex = new Map(input.exams.map((e, i) => [e.id, i]));
  const outOf = new Map(input.exams.map((e) => [e.id, e.outOf]));

  // learner -> subject -> per-exam percentages
  type Row = { name: string; code: string; scores: (number | null)[] };
  const grid = new Map<string, Map<string, Row>>();
  for (const m of input.marks) {
    const i = examIndex.get(m.examId);
    if (i === undefined || m.score === null) continue;
    const subjects = grid.get(m.studentId) ?? new Map<string, Row>();
    const row = subjects.get(m.subjectId) ?? { name: m.subjectName, code: m.subjectCode, scores: input.exams.map(() => null) };
    row.scores[i] = pct(m.score, outOf.get(m.examId) ?? 100);
    subjects.set(m.subjectId, row);
    grid.set(m.studentId, subjects);
  }

  const averageOf = (scores: (number | null)[]) => {
    const sat = scores.filter((s): s is number => s !== null);
    return sat.length ? round(sat.reduce((a, b) => a + b, 0) / sat.length) : null;
  };

  // class mean per subject, over the learners who sat it
  const subjectTotals = new Map<string, { sum: number; n: number }>();
  for (const subjects of grid.values()) {
    for (const [subjectId, row] of subjects) {
      const avg = averageOf(row.scores);
      if (avg === null) continue;
      const t = subjectTotals.get(subjectId) ?? { sum: 0, n: 0 };
      t.sum += avg; t.n += 1;
      subjectTotals.set(subjectId, t);
    }
  }

  const cards = input.learners.map((l) => {
    const subjects: ReportCardSubject[] = [...(grid.get(l.id) ?? new Map<string, Row>()).entries()]
      .map(([subjectId, row]) => {
        const average = averageOf(row.scores);
        const t = subjectTotals.get(subjectId);
        return {
          name: row.name,
          code: row.code,
          scores: row.scores.map((s) => (s === null ? null : round(s))),
          average,
          grade: average === null ? null : gradeFor(average, input.scheme),
          points: average === null ? null : pointsFor(average, input.scheme),
          classMean: t ? round(t.sum / t.n) : null,
        };
      })
      .sort((a, b) => a.name.localeCompare(b.name));
    const s = summarise(subjects.map((x) => ({ subject: x.name, score: x.average })), input.scheme);
    const card: ReportCardData = {
      version: 1,
      school: input.school,
      learner: { id: l.id, name: l.name, admissionNo: l.admissionNo, className: input.className },
      term: input.term,
      scheme: input.scheme,
      exams: input.exams.map((e) => ({ id: e.id, name: e.name })),
      subjects,
      summary: {
        subjectsSat: s.entered,
        total: s.entered ? subjects.reduce((a, x) => a + (x.average ?? 0), 0) : null,
        mean: s.meanScore,
        grade: s.meanGrade,
        points: s.entered ? s.totalPoints : null,
        position: null,
        ranked: 0,
      },
      cbe: input.cbe?.get(l.id) ?? [],
      competencies: input.competencies?.get(l.id) ?? [],
      rubric: input.rubric ?? null,
      attendance: input.options.showAttendance ? (input.attendance?.get(l.id) ?? null) : null,
      fees: input.options.showFees ? (input.fees?.get(l.id) ?? null) : null,
      activities: input.options.showActivities ? (input.activities?.get(l.id) ?? null) : null,
      classTeacher: input.classTeacher,
      nextTermBegins: input.options.nextTermBegins,
      preparedOn: input.today,
    };
    return card;
  });

  if (input.options.showPosition) {
    // Ranked on the mean the card prints, so two cards both reading "61" share the place.
    const positions = rankByMean(new Map(cards.map((c) => [c.learner.id, c.summary.mean])));
    const ranked = cards.filter((c) => c.summary.mean !== null).length;
    for (const c of cards) {
      c.summary.position = positions.get(c.learner.id) ?? null;
      c.summary.ranked = ranked;
    }
  }
  return cards;
}

// ------------------------------------------------------------------ comments

const COMMENT_BANDS: { test: (grade: string) => boolean; teacher: string; principal: string }[] = [
  { test: (g) => /^(A|A-|EE\d?)$/.test(g), teacher: "Excellent work this term. {first} is focused and consistent. Keep it up.", principal: "An excellent result. Well done." },
  { test: (g) => /^(B\+|B|B-|ME1)$/.test(g), teacher: "Good work. {first} understands most topics well and can reach the top with a little more practice.", principal: "A good result. Aim higher next term." },
  { test: (g) => /^(C\+|C|C-|ME2|ME)$/.test(g), teacher: "Fair work. {first} is capable of more with regular revision and asking for help early.", principal: "A fair result. More effort will be rewarded." },
  { test: () => true, teacher: "{first} needs a lot more effort and support. Let us work on this together with home.", principal: "Below expectations. We will support {first} closely next term." },
];

/** A starting comment from the mean grade, for the office to edit. Empty when there's no grade. */
export function suggestComment(grade: string | null, firstName: string, who: "teacher" | "principal"): string {
  if (!grade) return "";
  const band = COMMENT_BANDS.find((b) => b.test(grade))!;
  return band[who].replace(/\{first\}/g, firstName);
}

// ------------------------------------------------------------------ loading the class (staff)

export interface PrepareInput {
  tenantId: string;
  school: ReportCardData["school"];
  termId: string;
  classId: string;
  examIds: string[];
  options: ReportCardOptions;
}

/** Works out every active learner's card for one class and term. Reads only — saveReportCards() stores them. */
export async function prepareClassReportCards(p: PrepareInput): Promise<ReportCardData[]> {
  if (onApi()) throw new NotOnApiError("Preparing draft report cards");
  const sb = supabase();
  const [{ data: term, error: tErr }, { data: cls, error: cErr }, { data: learners, error: lErr }, { data: exams, error: eErr }, { data: pubs, error: pErr }] = await Promise.all([
    sb.from("terms").select("name, year, starts_on, ends_on").eq("id", p.termId).single<{ name: string; year: number; starts_on: string; ends_on: string }>(),
    sb.from("classes").select("name, level, class_teacher:profiles!classes_class_teacher_id_fkey(full_name)").eq("id", p.classId)
      .single<{ name: string; level: ClassLevel; class_teacher: { full_name: string } | null }>(),
    sb.from("students").select("id, full_name, admission_no").eq("class_id", p.classId).eq("active", true).order("full_name")
      .returns<{ id: string; full_name: string; admission_no: string }[]>(),
    p.examIds.length
      ? sb.from("exams").select("id, name, out_of, published_at").eq("term_id", p.termId).in("id", p.examIds)
          .returns<{ id: string; name: string; out_of: number; published_at: string | null }[]>()
      : Promise.resolve({ data: [] as { id: string; name: string; out_of: number; published_at: string | null }[], error: null }),
    // Which of the chosen exams' subjects have been published to THIS class (publishing is per exam, class and subject).
    p.examIds.length
      ? sb.from("mark_publications").select("exam_id, subject_id").eq("class_id", p.classId).in("exam_id", p.examIds)
          .returns<{ exam_id: string; subject_id: string }[]>()
      : Promise.resolve({ data: [] as { exam_id: string; subject_id: string }[], error: null }),
  ]);
  for (const e of [tErr, cErr, lErr, eErr, pErr]) if (e) throw new Error(e.message);
  // A card holds one term's marks. An exam of another term (a selection left over from the term that was on screen before, FIG-1387) is
  // refused, not dropped: a card must never be stored with marks the office did not choose for this term.
  if ((exams ?? []).length !== new Set(p.examIds).size) throw new Error("One of the chosen exams is not in this term. Choose this term's exams again.");
  const ids = (learners ?? []).map((l) => l.id);
  const scheme = gradingSchemeFor(p.school.country, cls!.level);
  // CBE classes are judged on a rubric (null for 8-4-4 Forms): their cards carry its key and the core competencies.
  const rubric = rubricFor(p.school.country, cls!.level);

  const [marks, cbe, attendance, fees, ratings, activities] = await Promise.all([
    p.examIds.length && ids.length
      ? fetchAllPages<{ student_id: string; exam_id: string; subject_id: string; score: number | null; subjects: { name: string; code: string } | null }>((from, to) =>
          sb.from("marks").select("student_id, exam_id, subject_id, score, subjects(name, code)")
            .in("exam_id", p.examIds).in("student_id", ids)
            .order("exam_id").order("student_id").order("subject_id").range(from, to)
            .returns<{ student_id: string; exam_id: string; subject_id: string; score: number | null; subjects: { name: string; code: string } | null }[]>())
      : Promise.resolve([]),
    loadClassCbe(ids, p.school.country, p.termId),
    p.options.showAttendance ? loadAttendance(p.tenantId, ids, p.termId) : Promise.resolve(new Map()),
    p.options.showFees ? loadFees(ids, p.termId) : Promise.resolve(new Map()),
    rubric ? fetchCompetencyRatings(p.termId, ids) : Promise.resolve(new Map<string, Map<string, string>>()),
    p.options.showActivities
      ? loadTermActivities(p.tenantId, ids, { startsOn: term!.starts_on, endsOn: term!.ends_on })
      : Promise.resolve(new Map<string, TermActivities>()),
  ]);

  // A card counts only the marks published to the class for that subject, the same rule as the family's Results screen: a card that went
  // out must not give families a mark their marks screen still hides, nor a mean or position worked out from it (FIG-1388).
  const publishedPairs = new Set((pubs ?? []).map((r) => `${r.exam_id}|${r.subject_id}`));
  const counted = marks.filter((m) => publishedPairs.has(`${m.exam_id}|${m.subject_id}`));

  // Columns in the order the exams went out, unpublished last, then by name.
  const ordered = [...(exams ?? [])].sort((a, b) =>
    (a.published_at ?? "~").localeCompare(b.published_at ?? "~") || a.name.localeCompare(b.name));

  return buildReportCards({
    school: p.school,
    term: { name: term!.name, year: term!.year, startsOn: term!.starts_on, endsOn: term!.ends_on },
    className: cls!.name,
    classTeacher: cls!.class_teacher?.full_name ?? null,
    scheme,
    exams: ordered.map((e) => ({ id: e.id, name: e.name, outOf: e.out_of })),
    learners: (learners ?? []).map((l) => ({ id: l.id, name: l.full_name, admissionNo: l.admission_no })),
    marks: counted.map((m) => ({
      studentId: m.student_id, examId: m.exam_id, subjectId: m.subject_id,
      subjectName: m.subjects?.name ?? "Subject", subjectCode: m.subjects?.code ?? "", score: m.score,
    })),
    cbe,
    competencies: new Map([...ratings.entries()].map(([id, levels]) => [id, ratedItems(levels)])),
    rubric: rubric?.map((l) => ({ code: l.code, label: l.label })) ?? null,
    attendance,
    fees,
    activities,
    options: p.options,
    today: new Date().toISOString().slice(0, 10),
  });
}

async function loadClassCbe(studentIds: string[], country: string, termId: string): Promise<Map<string, ReportCardCbeArea[]>> {
  const results = await loadPublishedCbeResults(studentIds, country, { termId });
  return new Map([...results.entries()].map(([id, areas]) => [id, areas.map((a) => ({
    area: a.subjectName, assessment: a.assessmentTitle, level: a.overall?.code ?? null, label: a.overall?.label ?? null, comment: a.comment,
    strands: a.strands.map((st) => ({ name: st.name, level: st.code, label: st.label })),
  }))]));
}

/**
 * Each learner's attendance for the term, counted in the school's current mode (FIG-1514): both registers, an afternoon absence of a
 * learner signed out early left out. `days` is the number of counted units: register entries by session, learner-days by day.
 */
export async function loadAttendance(tenantId: string, studentIds: string[], termId: string): Promise<Map<string, { present: number; days: number }>> {
  if (!studentIds.length) return new Map();
  const [settings, entries, signOuts] = await Promise.all([
    fetchAttendanceSettings(tenantId),
    fetchSessionEntries({ studentIds, termId }),
    fetchSignOutDays({ studentIds }),
  ]);
  const out = new Map<string, { present: number; days: number }>();
  for (const u of countAttendance(entries, settings.percentage_mode, signOuts)) {
    const a = out.get(u.student_id) ?? { present: 0, days: 0 };
    a.days += 1;
    if (u.here) a.present += 1;
    out.set(u.student_id, a);
  }
  return out;
}

async function loadFees(studentIds: string[], termId: string): Promise<Map<string, { billedCents: number; paidCents: number }>> {
  if (!studentIds.length) return new Map();
  const { data, error } = await supabase().from("fee_invoices").select("student_id, total_cents, paid_cents")
    .eq("term_id", termId).in("student_id", studentIds)
    .returns<{ student_id: string; total_cents: number; paid_cents: number }[]>();
  if (error) throw new Error(error.message);
  return new Map((data ?? []).map((f) => [f.student_id, { billedCents: f.total_cents, paidCents: f.paid_cents }]));
}

// ------------------------------------------------------------------ stored cards

export interface StoredReportCard {
  id: string;
  termId: string;
  studentId: string;
  classId: string | null;
  data: ReportCardData;
  teacherComment: string | null;
  principalComment: string | null;
  publishedAt: string | null;
  preparedAt: string;
  /**
   * API build only (W2.9): whether the newest published card holds these comments. null = nothing published yet, true = it does,
   * false = changed since it was sent (they reach families with the next publication). Left out on Supabase.
   */
  onPublishedCard?: boolean | null;
}

interface CardRow {
  id: string; term_id: string; student_id: string; class_id: string | null; data: ReportCardData;
  teacher_comment: string | null; principal_comment: string | null; published_at: string | null; prepared_at: string;
}
const CARD_COLS = "id, term_id, student_id, class_id, data, teacher_comment, principal_comment, published_at, prepared_at";
const toCard = (r: CardRow): StoredReportCard => ({
  id: r.id, termId: r.term_id, studentId: r.student_id, classId: r.class_id, data: r.data,
  teacherComment: r.teacher_comment, principalComment: r.principal_comment, publishedAt: r.published_at, preparedAt: r.prepared_at,
});

/** One class's cards for a term, as staff see them (drafts included), by learner name. */
export async function fetchClassReportCards(termId: string, classId: string): Promise<StoredReportCard[]> {
  if (onApi()) return apiFetchClassReportCards(termId, classId);
  const { data, error } = await supabase().from("report_cards").select(CARD_COLS)
    .eq("term_id", termId).eq("class_id", classId).returns<CardRow[]>();
  if (error) throw new Error(error.message);
  return (data ?? []).map(toCard).sort((a, b) => a.data.learner.name.localeCompare(b.data.learner.name));
}

/**
 * Stores freshly prepared cards. Comments already written stay. A card that
 * has gone out to the family is left exactly as issued: withdraw it first to
 * re-prepare it. Returns how many were saved and how many were skipped.
 */
export async function saveReportCards(
  tenantId: string, termId: string, classId: string, cards: ReportCardData[], choice?: ApiReportCardChoice,
): Promise<{ saved: number; skippedPublished: number }> {
  if (onApi()) return apiSaveReportCards(tenantId, termId, classId, choice);
  const existing = await fetchClassReportCards(termId, classId);
  const published = new Set(existing.filter((c) => c.publishedAt).map((c) => c.studentId));
  const rows = cards.filter((c) => !published.has(c.learner.id)).map((c) => ({
    tenant_id: tenantId, term_id: termId, student_id: c.learner.id, class_id: classId, data: c, prepared_at: new Date().toISOString(),
  }));
  if (rows.length) {
    const { error } = await supabase().from("report_cards").upsert(rows, { onConflict: "term_id,student_id" });
    if (error) throw new Error(error.message);
  }
  return { saved: rows.length, skippedPublished: cards.length - rows.length };
}

/**
 * On the API build a card is one learner of a class-level publication (its id is `publication:learner`), and comments are kept per
 * learner, class and term, so the card's class and term say where to write (W2.9).
 */
async function saveOnApi(id: string, card: Pick<StoredReportCard, "termId" | "classId"> | undefined, texts: { teacher?: string | null; principal?: string | null }): Promise<void> {
  const learnerId = id.split(":")[1];
  if (!card?.classId || !learnerId) throw new Error("This report card is missing its class or term. Reload the page and try again.");
  await apiSaveReportCardComments(activeTenantId(), card.termId, card.classId, [{ learnerId, ...texts }]);
}

/** Admins write both comments directly. On the API build pass the card as the third argument. */
export async function saveReportCardComments(
  id: string, comments: { teacher?: string | null; principal?: string | null }, card?: Pick<StoredReportCard, "termId" | "classId">,
): Promise<void> {
  if (onApi()) return saveOnApi(id, card, comments);
  const patch: Record<string, string | null> = {};
  if (comments.teacher !== undefined) patch.teacher_comment = comments.teacher?.trim() || null;
  if (comments.principal !== undefined) patch.principal_comment = comments.principal?.trim() || null;
  const { data, error } = await supabase().from("report_cards").update(patch).eq("id", id).select("id");
  if (error) throw new Error(error.message);
  if (!data?.length) throw new Error("Only the school office can change this report card.");
}

/** The class teacher's comment, for a class teacher (admins may use it too). On the API build it sends the class teacher's text only, and pass the card as the third argument. */
export async function saveTeacherComment(id: string, comment: string, card?: Pick<StoredReportCard, "termId" | "classId">): Promise<void> {
  if (onApi()) return saveOnApi(id, card, { teacher: comment });
  const { error } = await supabase().rpc("set_report_card_teacher_comment", { p_card_id: id, p_comment: comment });
  if (error) throw new Error(error.message);
}

/** Sends cards out to families (or withdraws them on Supabase; withdrawing published cards is refused on the API per N11). */
export async function setReportCardsPublished(ids: string[], published: boolean): Promise<void> {
  if (onApi()) {
    if (!published) throw new NotOnApiError("Withdrawing published report cards");
    if (!ids.length) return;
    await apiSendReportCards(activeTenantId(), ids);
    return;
  }
  if (!ids.length) return;
  const { error } = await supabase().from("report_cards")
    .update({ published_at: published ? new Date().toISOString() : null }).in("id", ids);
  if (error) throw new Error(error.message);
}

/** A family's (or learner's) published cards, newest term first. RLS returns only their own. */
export async function fetchMyReportCards(studentIds: string[]): Promise<StoredReportCard[]> {
  if (onApi()) throw new NotOnApiError("Family report cards");
  if (!studentIds.length) return [];
  const { data, error } = await supabase().from("report_cards").select(CARD_COLS)
    .in("student_id", studentIds).not("published_at", "is", null).returns<CardRow[]>();
  if (error) throw new Error(error.message);
  return (data ?? []).map(toCard)
    .sort((a, b) => b.data.term.startsOn.localeCompare(a.data.term.startsOn));
}

/** "Term 2 2026 report card — Amani Otieno.pdf", safe as a file name. */
export function reportCardFileName(d: Pick<ReportCardData, "term" | "learner">): string {
  return `${d.term.name} report card - ${d.learner.name}`.replace(/[\\/:*?"<>|]+/g, " ").replace(/\s+/g, " ").trim() + ".pdf";
}

// ------------------------------------------------------------------ choosing what to prepare

export interface ReportCardSetup {
  terms: { id: string; name: string; isCurrent: boolean }[];
  classes: { id: string; name: string; level: ClassLevel }[];
}

/** Terms newest first, and the classes this person prepares or comments on: every class for the office, their own for a class teacher. */
export async function fetchReportCardSetup(tenantId: string, classTeacherId?: string): Promise<ReportCardSetup> {
  if (onApi()) return apiFetchReportCardSetup(tenantId, classTeacherId);
  let classes = supabase().from("classes").select("id, name, level, form_level").eq("tenant_id", tenantId);
  if (classTeacherId) classes = classes.eq("class_teacher_id", classTeacherId);
  const [{ data: terms, error: tErr }, { data: cls, error: cErr }] = await Promise.all([
    supabase().from("terms").select("id, name, is_current, starts_on").eq("tenant_id", tenantId).order("starts_on", { ascending: false })
      .returns<{ id: string; name: string; is_current: boolean }[]>(),
    classes.order("form_level").order("name").returns<{ id: string; name: string; level: ClassLevel }[]>(),
  ]);
  if (tErr) throw new Error(tErr.message);
  if (cErr) throw new Error(cErr.message);
  return {
    terms: (terms ?? []).map((t) => ({ id: t.id, name: t.name, isCurrent: t.is_current })),
    classes: (cls ?? []).map((c) => ({ id: c.id, name: c.name, level: c.level })),
  };
}

/** A term's exams, oldest first, marking which have any results out. */
/**
 * The marks a class has entered that its families cannot see yet (FIG-1388): for each chosen exam, the subjects with a score for this
 * class's learners that has not been published to the class. A report card counts only published marks, so these are left off; the Report
 * cards screen lists them so the office can ask for them to be published and prepare again. A missed paper (no score) is not a mark.
 */
export async function fetchUnpublishedMarks(classId: string, examIds: string[]): Promise<{ examId: string; examName: string; subjectId: string; subjectName: string }[]> {
  if (onApi()) return apiFetchUnpublishedMarks(classId, examIds);
  if (!examIds.length) return [];
  const sb = supabase();
  const { data: learners, error: lErr } = await sb.from("students").select("id").eq("class_id", classId).eq("active", true).returns<{ id: string }[]>();
  if (lErr) throw new Error(lErr.message);
  const ids = (learners ?? []).map((l) => l.id);
  if (!ids.length) return [];
  const [marks, pubs, exams] = await Promise.all([
    fetchAllPages<{ exam_id: string; subject_id: string; subjects: { name: string } | null }>((from, to) =>
      sb.from("marks").select("exam_id, subject_id, subjects(name)").in("exam_id", examIds).in("student_id", ids).not("score", "is", null)
        .order("exam_id").order("student_id").order("subject_id").range(from, to)
        .returns<{ exam_id: string; subject_id: string; subjects: { name: string } | null }[]>()),
    sb.from("mark_publications").select("exam_id, subject_id").eq("class_id", classId).in("exam_id", examIds).returns<{ exam_id: string; subject_id: string }[]>(),
    sb.from("exams").select("id, name").in("id", examIds).returns<{ id: string; name: string }[]>(),
  ]);
  if (pubs.error) throw new Error(pubs.error.message);
  if (exams.error) throw new Error(exams.error.message);
  const published = new Set((pubs.data ?? []).map((r) => `${r.exam_id}|${r.subject_id}`));
  const examName = new Map((exams.data ?? []).map((e) => [e.id, e.name] as const));
  const left = new Map<string, { examId: string; examName: string; subjectId: string; subjectName: string }>();
  for (const m of marks) {
    const key = `${m.exam_id}|${m.subject_id}`;
    if (published.has(key) || left.has(key)) continue;
    left.set(key, { examId: m.exam_id, examName: examName.get(m.exam_id) ?? "Exam", subjectId: m.subject_id, subjectName: m.subjects?.name ?? "Subject" });
  }
  return [...left.values()].sort((a, b) => a.examName.localeCompare(b.examName) || a.subjectName.localeCompare(b.subjectName));
}

/**
 * One exam of the choice list. On the API build an exam is every assessment of the class that shares a title, so it also carries the
 * assessments behind it: `assessmentIds` all of them (for the unpublished-marks check), `publishedAssessmentIds` those that can count on a
 * card (what `POST /report-cards` takes). Supabase exams carry neither: the exam's own id is the id.
 */
export interface ExamChoice {
  id: string;
  name: string;
  outOf: number;
  published: boolean;
  assessmentIds?: string[];
  publishedAssessmentIds?: string[];
}

/** The ids behind the chosen exams: the ones that count on a card (`counted`), or all of them (`all`, for checking unpublished marks). */
export function assessmentIdsOf(exams: ExamChoice[], chosen: string[], which: "counted" | "all"): string[] {
  const want = new Set(chosen);
  const ids = exams.filter((e) => want.has(e.id)).flatMap((e) => (which === "counted" ? e.publishedAssessmentIds : e.assessmentIds) ?? [e.id]);
  return [...new Set(ids)];
}

/** `classId` narrows the API build's list to that class and groups it by title; Supabase exams are not per class, so it is ignored there. */
export async function fetchTermExams(termId: string, classId?: string): Promise<ExamChoice[]> {
  if (onApi()) return apiFetchTermExams(termId, classId);
  const { data, error } = await supabase().from("exams").select("id, name, out_of, published_at").eq("term_id", termId)
    .returns<{ id: string; name: string; out_of: number; published_at: string | null }[]>();
  if (error) throw new Error(error.message);
  return (data ?? [])
    .sort((a, b) => (a.published_at ?? "~").localeCompare(b.published_at ?? "~") || a.name.localeCompare(b.name))
    .map((e) => ({ id: e.id, name: e.name, outOf: e.out_of, published: !!e.published_at }));
}
