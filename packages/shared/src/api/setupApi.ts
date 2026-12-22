import { LEVELS, parseSchoolLevel, subjectOffered, yearSortKey } from "../levels";
import type { ClassGroup, ClassLevel, Subject, Tenant, Term } from "../types";
import { planNextYear, type NewClassProposal, type NextYearRow } from "../nextYearPlan";
import { PROMOTION_MAX_CLASSES, PROMOTION_MAX_LEARNERS, promotionWindowFromRoster, type PromotionTargetYear, type PromotionWindowData } from "../promotion";
import type { PromotionRosterRow } from "../schoolSetup";
import { apiClient } from "./client";
import { isApiError, userMessage } from "./errors";
import { apiSetSubjectLearningArea } from "./modulesApi";
import { API_PAGE_LIMIT, listAllPages } from "./paging";
import type { components } from "./schema";
import { permissionCodes } from "./sessionApi";

/**
 * Setting a school up on the API (FIG-1890): the API side of schoolSetup.ts. The screens call the same functions; they land here.
 * The API's model differs in places, and the differences are handled here, not in the screens:
 *
 *  - A class belongs to an academic year, and a term to a year. "The classes" here means the
 *    classes of the current year; making a class needs a current year (School settings -> Start a term makes one).
 *  - A teacher is a staff record, not a login. Every teacher id on this side is a staff id, kept opaque by the screens.
 *  - A subject is a code, a name, a level, a year range and a core flag. It has no link to a KICD learning area.
 *  - A class and a subject can be changed (migration 101: `PATCH`), and a class's teacher, room and subjects' teachers can be set and
 *    cleared. A class is ARCHIVED, not deleted: the API refuses while an active learner is in it, and a class can be restored. A subject can be
 *    archived too, and a term made by mistake (nothing recorded against it, not the current one), neither with a restore. A teaching
 *    assignment keeps its id when its teacher changes, and is archived to clear it.
 *  - What the API cannot do throws NotOnApiError, and the screen does not offer it (capabilities.ts).
 *  - A write that names no school (a class's teacher, a subject's code) goes to the school the tab is in.
 */

type SchoolClass = components["schemas"]["SchoolClass"];
type AcademicYear = components["schemas"]["AcademicYear"];
type AcademicTerm = components["schemas"]["AcademicTerm"];
type ApiSubject = components["schemas"]["Subject"];
type StaffMember = components["schemas"]["StaffMember"];

export interface TeacherOption { id: string; full_name: string }

/** The school a write is for when it was not told one (the shared functions that change a class or a subject take only its id). */
function activeTenantId(): string {
  const id = apiClient().activeTenant();
  if (!id) throw new Error("No active school selected.");
  return id;
}

// ---------------------------------------------------------------- reading the lists (every page)

export function listAcademicYears(tenantId: string): Promise<AcademicYear[]> {
  return listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/academic-years", { path: { tenantId }, query: { limit: API_PAGE_LIMIT, cursor }, tenantId });
    return { items: r.academic_years, page: r.page };
  });
}

export function listAcademicTerms(tenantId: string, academicYearId?: string): Promise<AcademicTerm[]> {
  return listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/academic-terms", { path: { tenantId }, query: { academicYearId, limit: API_PAGE_LIMIT, cursor }, tenantId });
    return { items: r.terms, page: r.page };
  });
}

export async function listClasses(tenantId: string, academicYearId?: string): Promise<SchoolClass[]> {
  return listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/classes", { path: { tenantId }, query: { academicYearId, active: true, limit: API_PAGE_LIMIT, cursor }, tenantId });
    return { items: r.classes, page: r.page };
  });
}

/**
 * The school's subjects, the active ones. `includeArchived` adds the archived ones too: a screen that only NAMES a subject on a record
 * (an exam, homework, a report card) asks for them, so the record keeps showing the subject's name after the subject is archived. A screen
 * that PICKS a subject leaves it out.
 */
export async function listApiSubjects(tenantId: string, opts: { includeArchived?: boolean } = {}): Promise<ApiSubject[]> {
  const all = await listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/subjects", { path: { tenantId }, query: { limit: API_PAGE_LIMIT, cursor }, tenantId });
    return { items: r.subjects, page: r.page };
  });
  return opts.includeArchived ? all : all.filter((s) => s.active);
}

/** The school's archived subjects only (`active=false`): the Subjects page lists them apart, so a code that is still taken can be explained. */
export async function listArchivedApiSubjects(tenantId: string): Promise<ApiSubject[]> {
  return listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/subjects", { path: { tenantId }, query: { active: false, limit: API_PAGE_LIMIT, cursor }, tenantId });
    return { items: r.subjects, page: r.page };
  });
}

/** The classes of an academic year that were archived (`active=false`), for the Classes page's "Archived classes" list. */
export async function listArchivedClasses(tenantId: string, academicYearId?: string): Promise<SchoolClass[]> {
  return listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/classes", { path: { tenantId }, query: { academicYearId, active: false, limit: API_PAGE_LIMIT, cursor }, tenantId });
    return { items: r.classes, page: r.page };
  });
}

/** The school's teachers, by name. A person who may not read the staff list (a teacher holding only Academics) gets an empty list, not an error: the screens then show every teacher as unassigned. */
export async function listTeachers(tenantId: string): Promise<TeacherOption[]> {
  try {
    const staff: StaffMember[] = await listAllPages(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/staff", { path: { tenantId }, query: { active: true, limit: API_PAGE_LIMIT, cursor }, tenantId });
      return { items: r.staff, page: r.page };
    });
    return staff.filter((s) => s.classification === "teacher").map((s) => ({ id: s.id, full_name: s.full_name })).sort((a, b) => a.full_name.localeCompare(b.full_name));
  } catch (err) {
    if (isApiError(err) && err.code === "forbidden") return [];
    throw err;
  }
}

/**
 * The ids of the school's active learners, or null when the person may not read learners. Archiving a learner does NOT end their
 * class membership in the API (it stays active, and restoring them needs nothing done), so a class's headcount must count only the
 * memberships of learners who are active.
 */
export async function listActiveLearnerIds(tenantId: string): Promise<Set<string> | null> {
  try {
    const rows = await listAllPages(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/learners", { path: { tenantId }, query: { active: true, limit: API_PAGE_LIMIT, cursor }, tenantId });
      return { items: r.learners, page: r.page };
    });
    return new Set(rows.map((l) => l.id));
  } catch (err) {
    // A teacher holding only Academics reads classes but not learners: the count then includes archived learners, never fails.
    if (isApiError(err) && err.code === "forbidden") return null;
    throw err;
  }
}

async function countByClass(tenantId: string): Promise<Map<string, number>> {
  const [rows, active] = await Promise.all([
    listAllPages(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/class-memberships", { path: { tenantId }, query: { active: true, limit: API_PAGE_LIMIT, cursor }, tenantId });
      return { items: r.memberships, page: r.page };
    }),
    listActiveLearnerIds(tenantId),
  ]);
  const counts = new Map<string, number>();
  for (const m of rows) {
    if (active && !active.has(m.learner_id)) continue;
    counts.set(m.class_id, (counts.get(m.class_id) ?? 0) + 1);
  }
  return counts;
}

// ---------------------------------------------------------------- shaping what the screens expect

/** The year a year row stands for as a number: the calendar year it starts in. */
export function yearNumberOf(y: Pick<AcademicYear, "starts_on" | "label">): number {
  const fromDate = Number(y.starts_on.slice(0, 4));
  if (Number.isInteger(fromDate) && fromDate > 1900) return fromDate;
  const fromLabel = Number(/\d{4}/.exec(y.label)?.[0]);
  return Number.isInteger(fromLabel) ? fromLabel : new Date().getFullYear();
}

export function classGroupFromApi(c: SchoolClass, tenantId: string): ClassGroup {
  const level: ClassLevel = c.education_level ?? "secondary";
  return {
    id: c.id, tenant_id: tenantId, name: c.name, level,
    // A class that never said its year is read as the first of its level: sorted and labelled, never a made-up 0.
    form_level: c.form_level ?? LEVELS[level].min,
    pathway: c.pathway, stream: c.stream, class_teacher_id: c.class_teacher_staff_id, room: c.room ?? null,
  };
}

export function termFromApi(t: AcademicTerm, year: AcademicYear | undefined, tenantId: string): Term {
  const n = Math.min(Math.max(t.index, 1), 3) as 1 | 2 | 3;
  return {
    id: t.id, tenant_id: tenantId, name: t.label, year: year ? yearNumberOf(year) : Number(t.starts_on.slice(0, 4)),
    index: n, starts_on: t.starts_on, ends_on: t.ends_on, is_current: t.is_current, academic_year_id: t.academic_year_id,
  };
}

export function subjectFromApi(s: ApiSubject, tenantId: string): Subject {
  return {
    id: s.id, tenant_id: tenantId, name: s.name, code: s.code, is_core: s.is_core ?? true,
    level: s.education_level ?? null, min_form_level: s.min_form_level ?? null, max_form_level: s.max_form_level ?? null,
    // The KICD learning area the subject is linked to; null when it is not linked (or the API is older than the field).
    learning_area_id: s.learning_area_id ?? null,
  };
}

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);

/** Youngest year first (PP1 ... Grade 12, then Form 1 ... 4), then by name: the order the screens always showed. */
export const byYear = (a: ClassGroup, b: ClassGroup) => yearSortKey(a.level, a.form_level) - yearSortKey(b.level, b.form_level) || a.name.localeCompare(b.name);

// ---------------------------------------------------------------- classes

export async function currentAcademicYear(tenantId: string): Promise<AcademicYear | null> {
  return (await listAcademicYears(tenantId)).find((y) => y.is_current) ?? null;
}

export interface ApiClassesOverview {
  classes: ClassGroup[];
  teachers: TeacherOption[];
  subjects: { id: string; name: string }[];
  studentCountByClass: Map<string, number>;
}

/** The current year's classes (every active class when no year is current yet), the teachers, the subjects, and each class's learner count. */
export async function apiFetchClassesOverview(tenantId: string): Promise<ApiClassesOverview> {
  const year = await currentAcademicYear(tenantId);
  const [classes, teachers, subjects, counts] = await Promise.all([
    listClasses(tenantId, year?.id), listTeachers(tenantId), listApiSubjects(tenantId), countByClass(tenantId),
  ]);
  const shown = new Set(classes.map((c) => c.id));
  const studentCountByClass = new Map([...counts].filter(([id]) => shown.has(id)));
  return {
    classes: classes.map((c) => classGroupFromApi(c, tenantId)).sort(byYear),
    teachers,
    subjects: subjects.map((s) => ({ id: s.id, name: s.name })).sort(byName),
    studentCountByClass,
  };
}

export interface ApiNewClass {
  name: string; level: ClassLevel; formLevel: number; pathway: ClassGroup["pathway"]; stream: string | null; room: string | null; classTeacherId: string | null;
}

async function requireCurrentYear(tenantId: string): Promise<AcademicYear> {
  const year = await currentAcademicYear(tenantId);
  if (!year) throw new Error("The school has no current academic year yet. Start a term under School settings first.");
  return year;
}

function classBody(yearId: string, c: ApiNewClass) {
  return {
    academic_year_id: yearId, name: c.name, form_level: c.formLevel, education_level: c.level,
    pathway: c.pathway ?? null, stream: c.stream, room: blankToNull(c.room), class_teacher_staff_id: c.classTeacherId,
  };
}

export async function apiCreateClass(tenantId: string, c: ApiNewClass): Promise<void> {
  const year = await requireCurrentYear(tenantId);
  await apiClient().post("/v1/tenants/{tenantId}/classes", { path: { tenantId }, body: classBody(year.id, c), tenantId });
}

/**
 * The API has no batch, so these go one at a time and stop at the first the API refuses, so
 * the classes before the refused one exist, and the message says how many (running it again with the rest is safe: a name
 * already used is refused, not duplicated).
 */
export async function apiCreateClasses(tenantId: string, classes: ApiNewClass[]): Promise<void> {
  const year = await requireCurrentYear(tenantId);
  let made = 0;
  for (const c of classes) {
    try {
      await apiClient().post("/v1/tenants/{tenantId}/classes", { path: { tenantId }, body: classBody(year.id, c), tenantId });
      made++;
    } catch (err) {
      throw partialFailure("classes", made, classes.length, c.name, err);
    }
  }
}

/** Gives a class another teacher, or takes the teacher off with null. The new teacher must be an active member of staff of the school (400 otherwise). */
export async function apiSetClassTeacher(classId: string, teacherId: string | null): Promise<void> {
  const tenantId = activeTenantId();
  await apiClient().patch("/v1/tenants/{tenantId}/classes/{classId}", { path: { tenantId, classId }, body: { class_teacher_staff_id: teacherId }, tenantId });
}

/** Sets a class's room, or clears it when blank or null. */
export async function apiSetClassRoom(classId: string, room: string | null): Promise<void> {
  const tenantId = activeTenantId();
  await apiClient().patch("/v1/tenants/{tenantId}/classes/{classId}", { path: { tenantId, classId }, body: { room: blankToNull(room) }, tenantId });
}

/**
 * Archives a class (what the screens call deleting one). The API refuses with 409 while an active learner is in it, ends the class's
 * teaching assignments, and keeps its timetable and history. `apiRestoreClass` brings the class back. The ApiError's message is the API's
 * own sentence, written for the person ("The class still has 2 learners. Move them to another class first.").
 */
export async function apiArchiveClass(classId: string): Promise<void> {
  const tenantId = activeTenantId();
  await apiClient().post("/v1/tenants/{tenantId}/classes/{classId}/archive", { path: { tenantId, classId }, tenantId });
}

/**
 * Restores an archived class (`POST .../classes/{classId}/restore`). Only the class comes back: the teachers and the learners archiving ended
 * are not put back (give the teachers the class again, and place the learners in it again).
 */
export async function apiRestoreClass(classId: string): Promise<void> {
  const tenantId = activeTenantId();
  await apiClient().post("/v1/tenants/{tenantId}/classes/{classId}/restore", { path: { tenantId, classId }, tenantId });
}

/**
 * The current year's archived classes, youngest year first, for the Classes page's "Archived classes" list (every archived class when no year
 * is current yet). Read when the person opens that list, not with the classes.
 */
export async function apiFetchArchivedClasses(tenantId: string): Promise<ClassGroup[]> {
  const year = await currentAcademicYear(tenantId);
  return (await listArchivedClasses(tenantId, year?.id)).map((c) => classGroupFromApi(c, tenantId)).sort(byYear);
}

/** The error for a batch that stopped part-way. Nothing made yet: the API's own error, untouched. Otherwise a message saying how far it got. */
function partialFailure(nouns: string, made: number, total: number, which: string, err: unknown): Error {
  if (made === 0) return err instanceof Error ? err : new Error(userMessage(err));
  return new Error(`${made} of ${total} ${nouns} were added. "${which}" was not: ${userMessage(err)}`);
}

// ---------------------------------------------------------------- the term and the school's details

/**
 * The terms of the current academic year, by number, for the "Terms" card in School settings (none when no year is current). An archived
 * term is not listed: the API leaves it out unless asked.
 */
export async function apiFetchCurrentYearTerms(tenantId: string): Promise<Term[]> {
  const year = await currentAcademicYear(tenantId);
  if (!year) return [];
  const terms = await listAcademicTerms(tenantId, year.id);
  return terms.map((t) => termFromApi(t, year, tenantId)).sort((a, b) => a.index - b.index);
}

/**
 * Archives a term made by mistake (`POST .../academic-terms/{termId}/archive`). The API refuses (409) the current term and a term anything is
 * recorded against (fees, invoices, registers, marks, homework, report cards), and says which in its own sentence. There is no restore.
 */
export async function apiArchiveTerm(tenantId: string, termId: string): Promise<void> {
  await apiClient().post("/v1/tenants/{tenantId}/academic-terms/{termId}/archive", { path: { tenantId, termId }, tenantId });
}

export interface ApiTermSetup {
  term: Term | null;
  classes: Pick<ClassGroup, "id" | "name" | "level" | "form_level" | "class_teacher_id">[];
  subjectsCount: number;
  /** The term's active fee items, or null when the person may not read them (the setup screen says so: it is never shown as 0). */
  feeItemsCount: number | null;
  teacherOptions: TeacherOption[];
  activeStudents: number;
}

/**
 * How many fee items the term has: `GET .../finance/fee-items?termId=&active=true`, every page. An archived item is not part of the
 * structure, so it is not counted. The read needs `resource.finance.read` (school administrators and the Fees area): a person without
 * it gets null, not 0, because 0 would say "no fee structure" about something they were not allowed to look at. Any other failure is
 * raised. No term: nothing to count (0), nothing asked.
 */
export async function apiCountFeeItems(tenantId: string, termId: string | null): Promise<number | null> {
  if (!termId) return 0;
  try {
    const items = await listAllPages(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/finance/fee-items", { path: { tenantId }, query: { termId, active: true, limit: API_PAGE_LIMIT, cursor }, tenantId });
      return { items: r.fee_items, page: r.page };
    });
    return items.length;
  } catch (err) {
    if (isApiError(err) && err.code === "forbidden") return null;
    throw err;
  }
}

export async function apiFetchTermSetup(tenantId: string): Promise<ApiTermSetup> {
  const [years, terms, classes, subjects, teachers, counts] = await Promise.all([
    listAcademicYears(tenantId), listAcademicTerms(tenantId), listClasses(tenantId), listApiSubjects(tenantId), listTeachers(tenantId), countByClass(tenantId),
  ]);
  const current = terms.find((t) => t.is_current);
  const currentYear = years.find((y) => y.is_current);
  // The checklist counts the current year's classes and the learners placed in them.
  const yearClasses = currentYear ? classes.filter((c) => c.academic_year_id === currentYear.id) : classes;
  const ids = new Set(yearClasses.map((c) => c.id));
  let activeStudents = 0;
  for (const [id, n] of counts) if (ids.has(id)) activeStudents += n;
  const feeItemsCount = await apiCountFeeItems(tenantId, current?.id ?? null);
  return {
    term: current ? termFromApi(current, years.find((y) => y.id === current.academic_year_id), tenantId) : null,
    classes: yearClasses.map((c) => classGroupFromApi(c, tenantId)).sort(byYear),
    subjectsCount: subjects.length,
    feeItemsCount,
    teacherOptions: teachers,
    activeStudents,
  };
}

/**
 * Starts a term and makes it the current one, with its year. The API has no "start a term" call, so this finds or makes the
 * year (the calendar year, 1 January to 31 December), makes the term, and sets both current. A step the API refuses stops it
 * there; what was made stays (a year with no term is harmless, and starting again reuses it).
 */
export async function apiStartTerm(input: { tenantId: string; year: number; index: 1 | 2 | 3; startsOn: string; endsOn: string }): Promise<void> {
  const { tenantId } = input;
  const c = apiClient();
  const years = await listAcademicYears(tenantId);
  let year = years.find((y) => yearNumberOf(y) === input.year);
  if (!year) {
    const made = await c.post("/v1/tenants/{tenantId}/academic-years", { path: { tenantId }, tenantId, body: yearBody(input.year) });
    year = made.academic_year;
  }
  if (!year.is_current) await c.post("/v1/tenants/{tenantId}/academic-years/{academicYearId}/set-current", { path: { tenantId, academicYearId: year.id }, tenantId });

  const existing = (await listAcademicTerms(tenantId, year.id)).find((t) => t.index === input.index);
  const term = existing ?? (await c.post("/v1/tenants/{tenantId}/academic-terms", {
    path: { tenantId }, tenantId,
    body: { academic_year_id: year.id, index: input.index, label: `Term ${input.index}, ${input.year}`, starts_on: input.startsOn, ends_on: input.endsOn },
  })).term;
  if (!term.is_current) await c.post("/v1/tenants/{tenantId}/academic-terms/{termId}/set-current", { path: { tenantId, termId: term.id }, tenantId });
}

/** Updates an existing academic term's label and/or dates (`PATCH /v1/tenants/{tenantId}/academic-terms/{termId}`). */
export async function apiUpdateTerm(input: {
  tenantId: string;
  termId: string;
  label?: string;
  startsOn?: string;
  endsOn?: string;
}): Promise<Term> {
  const { tenantId, termId } = input;
  const body: { label?: string; starts_on?: string; ends_on?: string } = {};
  if (input.label !== undefined) body.label = input.label.trim();
  if (input.startsOn !== undefined) body.starts_on = input.startsOn;
  if (input.endsOn !== undefined) body.ends_on = input.endsOn;
  const { term } = await apiClient().patch("/v1/tenants/{tenantId}/academic-terms/{termId}", {
    path: { tenantId, termId },
    body,
    tenantId,
  });
  return termFromApi(term, undefined, tenantId);
}

// ---------------------------------------------------------------- setting up next year (classes in a later academic year)

/** The body for a calendar year's academic year: labelled with the number, 1 January to 31 December. Not current (`is_current` is left out: the API's default is false). */
function yearBody(year: number) {
  return { label: String(year), starts_on: `${year}-01-01`, ends_on: `${year}-12-31` };
}

/**
 * The academic year of a calendar year number, made when the school has none, and NEVER made current (the one difference from `apiStartTerm`,
 * which makes its year current). Idempotent: a second call finds the year the first made. When the API says 409 to the write (another tab made
 * it a moment ago) the year is read again and reused. Any other refusal reaches the person in the API's own words.
 */
export async function apiEnsureAcademicYear(tenantId: string, yearNumber: number): Promise<{ year: AcademicYear; created: boolean }> {
  const find = async () => (await listAcademicYears(tenantId)).find((y) => yearNumberOf(y) === yearNumber);
  const existing = await find();
  if (existing) return { year: existing, created: false };
  try {
    const made = await apiClient().post("/v1/tenants/{tenantId}/academic-years", { path: { tenantId }, tenantId, body: yearBody(yearNumber) });
    return { year: made.academic_year, created: true };
  } catch (err) {
    if (isApiError(err) && err.status === 409) {
      const again = await find();
      if (again) return { year: again, created: false };
    }
    throw err;
  }
}

/**
 * Makes classes in a CHOSEN academic year (the current year is not required, and nothing is made current). The API has no batch, so they go one
 * at a time and stop at the first the API refuses; the error then says how many were made (`partialFailure`). Running it again with the rest
 * is safe: a name already used in the year is refused, not duplicated. `onProgress` is told after each class is made. Returns how many were made.
 */
export async function apiCreateClassesInYear(
  tenantId: string, academicYearId: string, classes: ApiNewClass[], onProgress?: (made: number, total: number) => void,
): Promise<number> {
  let made = 0;
  for (const c of classes) {
    try {
      await apiClient().post("/v1/tenants/{tenantId}/classes", { path: { tenantId }, body: classBody(academicYearId, c), tenantId });
      made++;
      onProgress?.(made, classes.length);
    } catch (err) {
      throw partialFailure("classes", made, classes.length, c.name, err);
    }
  }
  return made;
}

/** The year next year's classes go in: always the calendar year after the current year's. `yearId` is null while the school has no such year (it is made on Apply). */
export interface NextYearTarget { number: number; label: string; startsOn: string; endsOn: string; yearId: string | null }

export interface ApiNextYearSetup {
  /** The current academic year, or null: with none there is no "next" year and nothing to propose (start a term first). */
  currentYear: { id: string; label: string; number: number } | null;
  target: NextYearTarget | null;
  /** One row per active class of the current year (`planNextYear`). */
  rows: NextYearRow[];
  /** The names of every active class the target year already has (a name used twice in a year is refused). */
  madeNames: string[];
  /** How many active classes the target year already has (0 when the year does not exist yet). */
  madeCount: number;
}

/**
 * What the "Set up next year" window shows. Reads the academic years, then the active classes of the current year and of the target year (the
 * calendar year after the current one, when the school already has it): the plan is made from what the API answers, never from a guess.
 * `schoolLevels` are the levels the school teaches (`levelsForTenant`): a class whose next year-group is outside them gets no proposal.
 */
export async function apiFetchNextYearSetup(tenantId: string, schoolLevels: ClassLevel[]): Promise<ApiNextYearSetup> {
  const years = await listAcademicYears(tenantId);
  const current = years.find((y) => y.is_current);
  if (!current) return { currentYear: null, target: null, rows: [], madeNames: [], madeCount: 0 };
  const number = yearNumberOf(current) + 1;
  const existing = years.find((y) => yearNumberOf(y) === number);
  const [sources, made] = await Promise.all([listClasses(tenantId, current.id), existing ? listClasses(tenantId, existing.id) : Promise.resolve([])]);
  const body = yearBody(number);
  return {
    currentYear: { id: current.id, label: current.label, number: yearNumberOf(current) },
    target: { number, label: existing?.label ?? body.label, startsOn: existing?.starts_on ?? body.starts_on, endsOn: existing?.ends_on ?? body.ends_on, yearId: existing?.id ?? null },
    rows: planNextYear(sources.map((c) => classGroupFromApi(c, tenantId)), made.map((c) => classGroupFromApi(c, tenantId)), schoolLevels),
    madeNames: made.map((c) => c.name),
    madeCount: made.length,
  };
}

export interface NextYearResult { year: AcademicYear; yearMade: boolean; classesMade: number }

/**
 * What `apiSetUpNextYear` is given for the ticked proposals (`classesToMake`): the name as edited, the level, year-group, pathway, stream and room,
 * and NEVER a class teacher, whichever way the class was proposed (the year-group above, new intake, or for learners who repeat).
 */
export function newClassesFromProposals(proposals: NewClassProposal[]): ApiNewClass[] {
  return proposals.map((c) => ({ name: c.name, level: c.level, formLevel: c.formLevel, pathway: c.pathway, stream: c.stream, room: c.room, classTeacherId: null }));
}

/**
 * Applies "Set up next year": finds or makes the year (not current), then makes the classes one by one. A refusal of the year stops it before any
 * class; a refusal of a class says how many were made (the year and those classes stay, and running it again proposes only the rest).
 * No learner, teacher, subject or timetable is touched, and the current year is not changed.
 */
export async function apiSetUpNextYear(
  tenantId: string, yearNumber: number, classes: ApiNewClass[], onProgress?: (made: number, total: number) => void,
): Promise<NextYearResult> {
  const { year, created } = await apiEnsureAcademicYear(tenantId, yearNumber);
  const classesMade = await apiCreateClassesInYear(tenantId, year.id, classes, onProgress);
  return { year, yearMade: created, classesMade };
}

// ---------------------------------------------------------------- promoting a class (W2.15)

export type ApiPromotion = components["schemas"]["ClassPromotion"];
export interface ApiPromotionInput {
  moves?: { to_class_id: string; learner_ids: string[] }[]; leavers?: string[]; graduates?: string[];
  /** Tell the families (each guardian account and the learner's own login) in the app, in the same transaction (`notify_families`, migration 149). Sent only when true. */
  notifyFamilies?: boolean;
}

/**
 * Promotes a class in ONE call (`POST .../classes/{classId}/promotion`, apps/api/docs/CLASS-PROMOTION.md): the learners named in
 * `moves` get a place in a class of a LATER academic year, `leavers` (withdrawn from the school, stored as reason `left`) and `graduates`
 * (completed the last class, stored as `graduated`) are taken off the roll (archived), everyone else stays in the class. All or nothing. `idempotencyKey` is made per click of Apply and sent again, with the same body, on a retry after an answer
 * that never came: the API then answers the first result again instead of refusing because the learners have already moved.
 * An empty list is left out of the body, so a call that names no graduates is the call an API from before `graduates` accepts; likewise `notify_families` is in the
 * body ONLY when `notifyFamilies` is true, so a call without it is byte for byte the call it was and an API from before the notices (migration 149) still accepts it.
 * The answer carries `notices: { sent }` only when the families were asked for (and an API from before the notices never sends it). The limits the API enforces (500 learners, 50 classes, something named) are said in words here
 * before a request is made. The API's own sentence reaches the person for everything else (400 a target it will not take, 403, 409).
 */
export async function apiPromoteClass(tenantId: string, classId: string, input: ApiPromotionInput, idempotencyKey: string): Promise<ApiPromotion> {
  const moves = (input.moves ?? []).filter((m) => m.learner_ids.length > 0);
  const leavers = input.leavers ?? [];
  const graduates = input.graduates ?? [];
  const total = leavers.length + graduates.length + moves.reduce((n, m) => n + m.learner_ids.length, 0);
  if (total === 0) throw new Error("Choose at least one learner to move up or take off the roll.");
  if (total > PROMOTION_MAX_LEARNERS) throw new Error(`At most ${PROMOTION_MAX_LEARNERS} learners can be promoted at a time. Leave some at Stay and promote them next.`);
  if (moves.length > PROMOTION_MAX_CLASSES) throw new Error(`Learners can be moved into at most ${PROMOTION_MAX_CLASSES} classes at a time.`);
  const r = await apiClient().post("/v1/tenants/{tenantId}/classes/{classId}/promotion", {
    path: { tenantId, classId }, tenantId, idempotencyKey,
    body: {
      ...(moves.length ? { moves } : {}), ...(leavers.length ? { leavers } : {}), ...(graduates.length ? { graduates } : {}),
      ...(input.notifyFamilies === true ? { notify_families: true } : {}),
    },
  });
  return r.promotion;
}

/**
 * Everything the Promote window needs about ONE class, in ONE call (`GET .../classes/{classId}/promotion-roster`, "The roster read" in
 * apps/api/docs/CLASS-PROMOTION.md): the class, its active learners, the later academic years and the active classes in them. It answers the
 * people who may promote the class (a holder of the Academics right, and the class teacher of THIS class) and nobody else, so it works for an
 * Academics-only administrator (no People right) and for a class teacher (who sees no other teacher's class in `GET /classes`). The API's own
 * refusal (403, 404, 400) is raised and shown, never an empty window. `truncated` says the lists were cut short: the window then offers no Apply.
 */
export async function apiFetchPromotionRosterRead(tenantId: string, classId: string): Promise<PromotionWindowData> {
  const r = await apiClient().get("/v1/tenants/{tenantId}/classes/{classId}/promotion-roster", { path: { tenantId, classId }, tenantId });
  return promotionWindowFromRoster(r.promotion_roster, tenantId);
}

/**
 * Whether the signed-in person may take learners off the roll (`resource.learner.write`, the People right: archiving a learner needs it, and so
 * does naming leavers or graduates in a promotion, a class teacher included, until the owner decides otherwise). Read from the person's own
 * permission list (`GET /v1/rbac/permissions`); when it cannot be read the answer is NO, so Graduating and Leaving stay hidden rather than
 * offered and refused. Only what the screen shows: the API decides.
 */
export async function apiMayTakeLearnersOffRoll(tenantId: string): Promise<boolean> {
  try {
    return (await permissionCodes(tenantId)).includes("resource.learner.write");
  } catch {
    return false;
  }
}

/**
 * Not used by the Promote window any more (it reads `apiFetchPromotionRosterRead`). The class's active learners, by name: the API side of `fetchPromotionRoster`. A learner who was archived keeps an ACTIVE membership
 * (archiving does not end it), and the promotion refuses such a learner, so only learners who are active themselves are listed.
 * Reading the names needs `resource.learner.read` (the People area): without it the API's own refusal is raised and shown, never an
 * empty roster. `profile_id` is null here: it only served the notices, which the API call does not send.
 */
export async function apiFetchPromotionRoster(classId: string): Promise<PromotionRosterRow[]> {
  const tenantId = activeTenantId();
  const [memberships, learners] = await Promise.all([
    listAllPages(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/class-memberships", { path: { tenantId }, query: { classId, active: true, limit: API_PAGE_LIMIT, cursor }, tenantId });
      return { items: r.memberships, page: r.page };
    }),
    listAllPages(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/learners", { path: { tenantId }, query: { active: true, limit: API_PAGE_LIMIT, cursor }, tenantId });
      return { items: r.learners, page: r.page };
    }),
  ]);
  const members = new Set(memberships.map((m) => m.learner_id));
  return learners
    .filter((l) => l.active && members.has(l.id))
    .map((l): PromotionRosterRow => ({ id: l.id, full_name: l.full_name, admission_no: l.admission_no, profile_id: null }))
    .sort((a, b) => a.full_name.localeCompare(b.full_name));
}

/**
 * Not used by the Promote window any more (it reads `apiFetchPromotionRosterRead`). Where a class's learners may go: the school's active classes in academic years that START AFTER the class's own year (the API's rule),
 * grouped by year, earliest year first, a year with no active class left out. Empty when the school has no later year or no class in
 * one: the screen then says so. The class must be one of the school's active classes (an archived class has nobody to promote).
 */
export async function apiFetchPromotionTargets(tenantId: string, classId: string): Promise<PromotionTargetYear[]> {
  const [classes, years] = await Promise.all([listClasses(tenantId), listAcademicYears(tenantId)]);
  const own = classes.find((c) => c.id === classId);
  const ownYear = own ? years.find((y) => y.id === own.academic_year_id) : undefined;
  if (!own || !ownYear) throw new Error("This class is not on the school's list of classes any more. Close this window and reload the page.");
  return years
    .filter((y) => y.starts_on > ownYear.starts_on)
    .sort((a, b) => a.starts_on.localeCompare(b.starts_on))
    .map((y) => ({
      id: y.id, label: y.label, starts_on: y.starts_on,
      classes: classes.filter((c) => c.academic_year_id === y.id).map((c) => classGroupFromApi(c, tenantId)).sort(byYear),
    }))
    .filter((y) => y.classes.length > 0);
}

const blankToNull = (s: string | null): string | null => (s === null || s.trim() === "" ? null : s.trim());

export async function apiSaveSchoolDetails(tenantId: string, d: { name: string; county: string; moeRegistration: string }): Promise<void> {
  await apiClient().patch("/v1/tenants/{tenantId}/school-profile", {
    path: { tenantId }, tenantId, body: { name: d.name.trim(), county: blankToNull(d.county), moe_registration: blankToNull(d.moeRegistration) },
  });
}

export async function apiSaveSchoolAccent(tenantId: string, accent: string): Promise<void> {
  await apiClient().patch("/v1/tenants/{tenantId}/school-profile", { path: { tenantId }, tenantId, body: { accent } });
}

/**
 * Saves the school's kind (`level` on the profile): "primary", "secondary" or "combined". The API stores any short word, so the check is made here:
 * a stray value saved would read back as "not set". Only a school administrator may write the profile (the API says 403 to anyone else).
 */
export async function apiSaveSchoolLevel(tenantId: string, level: Tenant["level"]): Promise<void> {
  if (parseSchoolLevel(level) !== level) throw new Error("Choose primary, secondary or combined.");
  await apiClient().patch("/v1/tenants/{tenantId}/school-profile", { path: { tenantId }, tenantId, body: { level } });
}

/** The same limits the API enforces (W2.20, apps/api/docs/SCHOOL-PAYMENT-DETAILS.md), so a slip is said in words before anything is sent. */
const PAYMENT_NUMBER = /^[0-9]{5,7}$/;
const PAYMENT_TEXT_MAX = 500;
/** The paybill's account number: 1 to 40 characters, no control character (migration 181). */
const PAYMENT_ACCOUNT_MAX = 40;
const hasControlCharacter = (s: string): boolean => Array.from(s).some((ch) => { const c = ch.charCodeAt(0); return c < 0x20 || c === 0x7f; });

/**
 * Saves how the school asks to be paid: paybill, the account number that goes with it, till, bank details and a note (W2.20, migration 181). A
 * blank clears the value. Only a school administrator may (the API says 403 to anyone else) and it asks for the password again (the client
 * prompts and retries by itself). Everything the form shows is sent every time, so the form always saves exactly what it shows; `paybillAccount`
 * is left out of the request when the caller does not pass it, and the API then keeps the account number unless the paybill changes (which
 * clears it, so a new paybill is never left with the old one's account).
 */
export async function apiSaveSchoolPaymentMethods(
  tenantId: string, m: { paybill: string; till: string; bankDetails: string; notes: string; paybillAccount?: string },
): Promise<void> {
  const paybill = blankToNull(m.paybill);
  const till = blankToNull(m.till);
  const bankDetails = blankToNull(m.bankDetails);
  const notes = blankToNull(m.notes);
  const paybillAccount = m.paybillAccount === undefined ? undefined : blankToNull(m.paybillAccount);
  if (paybill !== null && !PAYMENT_NUMBER.test(paybill)) throw new Error("The paybill number is 5 to 7 digits, with no spaces or letters.");
  if (paybillAccount != null) {
    if (paybillAccount.length > PAYMENT_ACCOUNT_MAX) throw new Error(`Keep the account number to ${PAYMENT_ACCOUNT_MAX} characters or fewer.`);
    if (hasControlCharacter(paybillAccount)) throw new Error("The account number cannot have line breaks or other control characters in it.");
    if (paybill === null) throw new Error("Add the paybill number first: an account number goes with a paybill.");
  }
  if (till !== null && !PAYMENT_NUMBER.test(till)) throw new Error("The till number is 5 to 7 digits, with no spaces or letters.");
  if (bankDetails !== null && bankDetails.length > PAYMENT_TEXT_MAX) throw new Error(`Keep the bank details to ${PAYMENT_TEXT_MAX} characters or fewer.`);
  if (notes !== null && notes.length > PAYMENT_TEXT_MAX) throw new Error(`Keep the note to ${PAYMENT_TEXT_MAX} characters or fewer.`);
  await apiClient().patch("/v1/tenants/{tenantId}/school-profile", {
    path: { tenantId }, tenantId,
    body: {
      payment_paybill: paybill,
      ...(paybillAccount !== undefined ? { payment_paybill_account: paybillAccount } : {}),
      payment_till: till, payment_bank_details: bankDetails, payment_notes: notes,
    },
  });
}

// ---------------------------------------------------------------- subjects, and who teaches them

export async function apiFetchSubjects(tenantId: string): Promise<Subject[]> {
  return (await listApiSubjects(tenantId)).map((s) => subjectFromApi(s, tenantId)).sort(byName);
}

/** The archived subjects, by name (the Subjects page's "Archived subjects" list). */
export async function apiFetchArchivedSubjects(tenantId: string): Promise<Subject[]> {
  return (await listArchivedApiSubjects(tenantId)).map((s) => subjectFromApi(s, tenantId)).sort(byName);
}

/**
 * Archives a subject (`POST .../subjects/{subjectId}/archive`): it stops being taught. Its teachers' assignments (in every class) and its
 * timetable periods end; exams, marks, homework, materials and report cards that name it are kept. Its code stays taken. There is no restore.
 */
export async function apiArchiveSubject(subjectId: string): Promise<void> {
  const tenantId = activeTenantId();
  await apiClient().post("/v1/tenants/{tenantId}/subjects/{subjectId}/archive", { path: { tenantId, subjectId }, tenantId });
}

/** A subject to make. `level` is left out of the request when it is undefined, so the API's own default applies; null means any level. */
export interface ApiNewSubject {
  name: string; code: string; isCore: boolean; level?: ClassLevel | null; minFormLevel: number | null; maxFormLevel: number | null;
  /** The school's own learning area (its id on the API) the subject is linked to once it is made, with a second call: the create route takes no link. */
  learningAreaId?: string;
}

function subjectBody(s: ApiNewSubject) {
  return {
    code: s.code, name: s.name, is_core: s.isCore,
    ...(s.level !== undefined ? { education_level: s.level } : {}),
    min_form_level: s.minFormLevel, max_form_level: s.maxFormLevel,
  };
}

/** The subject was made but linking it to its learning area was refused: the subject exists, so it counts as made. */
export class SubjectLinkError extends Error {}

/** Makes one subject and, when it came from a learning area, links it to that area. */
async function createOneSubject(tenantId: string, s: ApiNewSubject): Promise<void> {
  const made = await apiClient().post("/v1/tenants/{tenantId}/subjects", { path: { tenantId }, tenantId, body: subjectBody(s) });
  if (s.learningAreaId === undefined) return;
  try {
    await apiSetSubjectLearningArea(made.subject.id, s.learningAreaId, tenantId);
  } catch (err) {
    throw new SubjectLinkError(`${s.name} was added, but linking it to its learning area did not work (${userMessage(err)}). Choose its learning area on the Subjects page to link it.`);
  }
}

export async function apiCreateSubject(tenantId: string, s: ApiNewSubject): Promise<void> {
  await createOneSubject(tenantId, s);
}

/** One at a time (the API has no batch): see apiCreateClasses for what a refusal part-way leaves. */
export async function apiCreateSubjects(tenantId: string, subjects: ApiNewSubject[]): Promise<void> {
  let made = 0;
  for (const s of subjects) {
    try {
      await createOneSubject(tenantId, s);
      made++;
    } catch (err) {
      if (err instanceof SubjectLinkError) throw new Error(`${made + 1} of ${subjects.length} subjects were added. ${err.message}`);
      throw partialFailure("subjects", made, subjects.length, s.name, err);
    }
  }
}

/**
 * Changes a subject. The years and the name and code are always sent (a null year clears it); the level and the core flag only when given.
 * The API refuses a code another subject has (409), years outside the level (400), and a subject that was archived (400): its own
 * sentences reach the person.
 */
export async function apiUpdateSubject(
  subjectId: string,
  f: { name: string; code: string; minFormLevel: number | null; maxFormLevel: number | null; level?: ClassLevel | null; isCore?: boolean },
): Promise<void> {
  const tenantId = activeTenantId();
  await apiClient().patch("/v1/tenants/{tenantId}/subjects/{subjectId}", {
    path: { tenantId, subjectId }, tenantId,
    body: {
      name: f.name, code: f.code, min_form_level: f.minFormLevel, max_form_level: f.maxFormLevel,
      ...(f.level !== undefined ? { education_level: f.level } : {}),
      ...(f.isCore !== undefined ? { is_core: f.isCore } : {}),
    },
  });
}

export interface ApiClassSubjects {
  rows: { subject: Subject; teacherId: string | null }[];
  qualifiedTeacherIdsBySubject: Map<string, Set<string>>;
}

async function listAssignments(tenantId: string, classId: string) {
  return listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/teaching-assignments", { path: { tenantId }, query: { classId, active: true, limit: API_PAGE_LIMIT, cursor }, tenantId });
    return { items: r.assignments, page: r.page };
  });
}

/**
 * The subjects a class takes, with who teaches each in this class. A subject whose level or years leave this class out is not listed
 * (Subjects > "which forms offer it"), unless it already has a teacher here: that one stays so the teacher can be changed
 * or cleared. The API keeps no list of which teacher "teaches" which subject, so none is marked qualified.
 */
export async function apiFetchClassSubjects(tenantId: string, classId: string, classLevel: ClassLevel, formLevel: number): Promise<ApiClassSubjects> {
  const [subjects, assignments] = await Promise.all([listApiSubjects(tenantId), listAssignments(tenantId, classId)]);
  const teacherBySubject = new Map(assignments.map((a) => [a.subject_id, a.staff_member_id]));
  const rows = subjects
    .map((s) => ({ subject: subjectFromApi(s, tenantId), teacherId: teacherBySubject.get(s.id) ?? null }))
    .filter((r) => r.teacherId !== null || subjectOffered(r.subject, { level: classLevel, year: formLevel }))
    .sort((a, b) => byName(a.subject, b.subject));
  return { rows, qualifiedTeacherIdsBySubject: new Map() };
}

/**
 * Names, changes or clears a subject's teacher in a class. A subject with none gets a new assignment. One that has a teacher keeps its
 * assignment (the same id, so its timetable slots keep their link) and is given the new one; clearing archives it. The new teacher must
 * be an active member of staff of the school (400 otherwise).
 */
export async function apiSetClassSubjectTeacher(input: { tenantId: string; classId: string; subjectId: string; teacherId: string | null }): Promise<void> {
  const { tenantId, classId, subjectId, teacherId } = input;
  const existing = (await listAssignments(tenantId, classId)).find((a) => a.subject_id === subjectId);
  if (!teacherId) {
    if (!existing) return;
    await apiClient().post("/v1/tenants/{tenantId}/teaching-assignments/{assignmentId}/archive", { path: { tenantId, assignmentId: existing.id }, tenantId });
    return;
  }
  if (existing) {
    if (existing.staff_member_id === teacherId) return;
    await apiClient().patch("/v1/tenants/{tenantId}/teaching-assignments/{assignmentId}", { path: { tenantId, assignmentId: existing.id }, body: { staff_member_id: teacherId }, tenantId });
    return;
  }
  await apiClient().post("/v1/tenants/{tenantId}/teaching-assignments", { path: { tenantId }, tenantId, body: { staff_member_id: teacherId, class_id: classId, subject_id: subjectId } });
}
