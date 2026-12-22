import {
  apiFetchPromotionRoster, apiArchiveClass, apiArchiveSubject, apiArchiveTerm, apiFetchArchivedClasses, apiFetchArchivedSubjects, apiFetchCurrentYearTerms, apiRestoreClass, apiCreateClass, apiCreateClasses, apiCreateSubject, apiCreateSubjects, apiFetchClassSubjects, apiFetchClassesOverview, apiFetchSubjects,
  apiFetchTermSetup, apiSaveSchoolAccent, apiSaveSchoolDetails, apiSaveSchoolLevel, apiSaveSchoolPaymentMethods, apiSetClassRoom, apiSetClassSubjectTeacher, apiSetClassTeacher, apiStartTerm,
  apiUpdateSubject, apiUpdateTerm,
} from "./api/setupApi";
import { NotOnApiError, setupCapabilities } from "./capabilities";
import { levelsForSchool, type Pathway } from "./levels";
import type { ClassGroup, ClassLevel, Profile, Subject, Tenant, Term } from "./types";

/**
 * Setting a school up (FIG-1897): its classes, its term and details, promoting a class at the year's end, its subjects
 * and who teaches them. The admin's setup screens used to query the database themselves; they call these instead, so
 * moving the apps to the new API (FIG-1890) changes this module and not the screens.
 *
 * Nothing here changes what the apps do. Each function is the call a screen made before, with the same filters, the same
 * order and the same errors: a call that threw the database's own error still does, and one that threw
 * `new Error(message)` still does.
 *
 * Each function answers from apps/api (api/setupApi.ts). What the API cannot do yet throws
 * NotOnApiError, and the screen does not offer it (capabilities.ts `setupCapabilities`).
 */

interface TeacherOption { id: string; full_name: string }

/**
 * The levels a person may pick when adding a class or a subject: the school's (`levelsForSchool`) less the ones the API cannot
 * store. Playgroup is offered only where `setupCapabilities().playgroupLevel` is on.
 */
export function pickableLevels(school: Pick<Tenant, "level" | "level_known">): ClassLevel[] {
  const caps = setupCapabilities();
  return levelsForSchool(school).filter((l) => l !== "playgroup" || caps.playgroupLevel);
}

// ---------------------------------------------------------------- classes

export interface ClassesOverview {
  /** Youngest year first (Playgroup, PP1 … Grade 12, then Form 1 … 4), then by name. */
  classes: ClassGroup[];
  teachers: TeacherOption[];
  subjects: { id: string; name: string }[];
  /** Active learners on each class's roll, by class id. */
  studentCountByClass: Map<string, number>;
}

/** Everything the Classes screen shows: the classes, the school's teachers and subjects, and how many learners each class has. */
export async function fetchClassesOverview(tenantId: string): Promise<ClassesOverview> {
  return apiFetchClassesOverview(tenantId);


  // Youngest first: PP1 … Grade 12, then Form 1 … 4. form_level alone cannot order a school that runs more than one
  // level (Grade 1 and Form 1 are both 1).
}

/** A class to create. */
export interface NewClass {
  name: string;
  level: ClassLevel;
  formLevel: number;
  /** Senior school only. */
  pathway: Pathway | null;
  stream: string | null;
  room: string | null;
  classTeacherId: string | null;
}

/** Adds one class. Throws the database's answer when it refuses. */
export async function createClass(tenantId: string, c: NewClass): Promise<void> {
  return apiCreateClass(tenantId, c);
}

/** Adds several classes, one request each: it stops at the first the API refuses and says how many were made (running it again with the rest is safe). */
export async function createClasses(tenantId: string, classes: NewClass[]): Promise<void> {
  return apiCreateClasses(tenantId, classes);
}

/** Gives a class its class teacher, or takes the teacher off with null. On the API the teacher must be an active member of staff. */
export async function setClassTeacher(classId: string, teacherId: string | null): Promise<void> {
  return apiSetClassTeacher(classId, teacherId);
}

/**
 * Sets a class's room, or clears it with null. The screens offer it only where `setupCapabilities().editClassRoom` is on.
 */
export async function setClassRoom(classId: string, room: string | null): Promise<void> {
  return apiSetClassRoom(classId, room);
}

/**
 * Takes a class off the list. It is ARCHIVED, not deleted: the API refuses (409, "The class still has
 * N learners. Move them to another class first.") while an active learner is in the class, ends the class's teaching assignments, keeps its
 * timetable and history. `restoreClass` brings it back. The screens word it "Archive".
 */
export async function deleteClass(classId: string): Promise<void> {
  return apiArchiveClass(classId);
}

/**
 * Brings an archived class back (`setupCapabilities().restoreClass`). Only the class returns: its teachers and learners that archiving ended are not
 * put back, so the screen says so.
 */
export async function restoreClass(classId: string): Promise<void> {
  return apiRestoreClass(classId);
}

/** The current year's archived classes (the Classes page's "Archived classes" list), youngest year first. */
export async function fetchArchivedClasses(tenantId: string): Promise<ClassGroup[]> {
  return apiFetchArchivedClasses(tenantId);
}

// ---------------------------------------------------------------- the term and the school's details

/** The terms of the current academic year, by number; an archived term is not in the list (`setupCapabilities().archiveTerm`). */
export async function fetchCurrentYearTerms(tenantId: string): Promise<Term[]> {
  return apiFetchCurrentYearTerms(tenantId);
}

/**
 * Archives a term made by mistake. Refused by the API (409, in its own words) for the current term and for a term anything is recorded against
 * (fees, invoices, registers, marks, homework, report cards). The term leaves the lists and its number can be used again. There is no restore.
 */
export async function archiveTerm(tenantId: string, termId: string): Promise<void> {
  return apiArchiveTerm(tenantId, termId);
}

export type SetupClassRow = Pick<ClassGroup, "id" | "name" | "level" | "form_level" | "class_teacher_id">;

/** What the setup checklist counts. */
export interface TermSetupData {
  term: Term | null;
  classes: SetupClassRow[];
  subjectsCount: number;
  /** Null when the person may not read fee items: the checklist says it cannot check, and never shows a 0. */
  feeItemsCount: number | null;
  teacherOptions: Pick<Profile, "id" | "full_name">[];
  activeStudents: number;
}

/**
 * The setup checklist's figures. The fee items are counted from the term's own list (`apiCountFeeItems`); where the person may not read
 * them the count is null, which the screen words as "cannot be checked here", never as 0.
 */
export async function fetchTermSetup(tenantId: string): Promise<TermSetupData> {
  return apiFetchTermSetup(tenantId);


}

/**
 * Starts a term and makes it the current one. One database call: it switches the current term off and starts this one
 * together, so a term the database refuses leaves the school with the term it had (FIG-1427).
 */
export async function startTerm(input: { tenantId: string; year: number; index: 1 | 2 | 3; startsOn: string; endsOn: string }): Promise<void> {
  return apiStartTerm(input);
}

/** Updates an existing term's label and/or dates. */
export async function updateTerm(input: {
  tenantId: string;
  termId: string;
  label?: string;
  startsOn?: string;
  endsOn?: string;
}): Promise<Term | void> {
  return apiUpdateTerm(input);
}

export async function saveSchoolDetails(tenantId: string, details: { name: string; county: string; moeRegistration: string }): Promise<void> {
  return apiSaveSchoolDetails(tenantId, details);
}

/**
 * `paybillAccount` (the account number to give with the paybill) was added in apps/api migration 181. Leave it out and the API keeps what it
 * holds, unless the paybill itself changes (then it is cleared).
 */
export async function saveSchoolPaymentMethods(
  tenantId: string,
  methods: { paybill: string; till: string; bankDetails: string; notes: string; paybillAccount?: string },
): Promise<void> {
  return apiSaveSchoolPaymentMethods(tenantId, methods);
}

export async function saveSchoolLogo(_tenantId: string, _logoUrl: string): Promise<void> {
  throw new NotOnApiError("The school crest");
}

export async function saveSchoolAccent(tenantId: string, accent: string): Promise<void> {
  return apiSaveSchoolAccent(tenantId, accent);
}

/** Sets the school's kind (primary, secondary or combined). */
export async function saveSchoolLevel(tenantId: string, level: Tenant["level"]): Promise<void> {
  return apiSaveSchoolLevel(tenantId, level);
}

// ---------------------------------------------------------------- promoting a class

export interface PromotionRosterRow { id: string; full_name: string; admission_no: string; profile_id: string | null }

/**
 * The class's active learners, by name (W2.15): the class's active memberships of active learners; `profile_id` is
 * null. A class is promoted by ONE call, `apiPromoteClass` (api/setupApi.ts), which the screen makes itself, so the functions
 * below say what they cannot do.
 */
export async function fetchPromotionRoster(classId: string): Promise<PromotionRosterRow[]> {
  return apiFetchPromotionRoster(classId);
}

/** One in-app notice to one person. */
export interface InAppNotice { userId: string; subject: string; body: string }

/** Sends each person their notice in the app (no SMS or email), published now. Sends nothing for an empty list. */
export async function sendInAppNotices(input: { tenantId: string; authorId: string; notices: InAppNotice[] }): Promise<void> {
  if (input.notices.length === 0) return;
  throw new NotOnApiError("Sending notices");
}

// ---------------------------------------------------------------- subjects, and who teaches them

/** The school's subjects, by name. */
export async function fetchSubjects(tenantId: string): Promise<Subject[]> {
  return apiFetchSubjects(tenantId);
}

/** A subject to add. `level` and `learningAreaId` are only sent when given. */
export interface NewSubject {
  name: string;
  code: string;
  isCore: boolean;
  /** The level the year bounds are read within; null = any level. Left out, the database's own default applies. */
  level?: ClassLevel | null;
  minFormLevel: number | null;
  maxFormLevel: number | null;
  /** The KICD learning area it was added from: the school's own learning area's id (linked once the subject is made). */
  learningAreaId?: string;
}

export async function createSubject(tenantId: string, subject: NewSubject): Promise<void> {
  return apiCreateSubject(tenantId, subject);
}

/** Adds several subjects, one request each: it stops at the first the API refuses and says how many were made (running it again with the rest is safe). */
export async function createSubjects(tenantId: string, subjects: NewSubject[]): Promise<void> {
  return apiCreateSubjects(tenantId, subjects);
}

/**
 * Changes a subject's name, code and year range. `level` (null = any level) and `isCore` are changed only when given (`setupCapabilities().editSubjectLevelAndCore`). A code another subject has is refused
 * (409), years outside the level are refused (400), and a subject that was archived cannot be changed.
 */
export async function updateSubject(
  subjectId: string,
  fields: { name: string; code: string; minFormLevel: number | null; maxFormLevel: number | null; level?: ClassLevel | null; isCore?: boolean },
): Promise<void> {
  return apiUpdateSubject(subjectId, fields);
}

/** The archived subjects, by name (the Subjects page's "Archived subjects" list). */
export async function fetchArchivedSubjects(tenantId: string): Promise<Subject[]> {
  return apiFetchArchivedSubjects(tenantId);
}

/**
 * Archives a subject (`setupCapabilities().archiveSubject`): it stops being taught. Its teachers' assignments in every class and its timetable
 * periods end; the exams, marks, homework, materials and report cards that name it are kept. Its code stays taken. There is no restore.
 */
export async function archiveSubject(subjectId: string): Promise<void> {
  return apiArchiveSubject(subjectId);
}

export interface ClassSubjectsData {
  rows: { subject: Subject; teacherId: string | null }[];
  /** The teachers who say they teach each subject (a teacher's own subject list), by subject id. */
  qualifiedTeacherIdsBySubject: Map<string, Set<string>>;
}

/** The subjects a class takes and who teaches each, with which teachers are qualified for which subject. */
export async function fetchClassSubjects(tenantId: string, classId: string, classLevel: ClassLevel, formLevel: number): Promise<ClassSubjectsData> {
  return apiFetchClassSubjects(tenantId, classId, classLevel, formLevel);

  // A subject applies here unless it is explicitly bounded to a form/grade range that excludes this class: "Computer
  // Studies" set to Form 1-2 only does not show up for a Form 3 class at all.



}

/** Names the teacher of one subject in one class, or clears it with null. This is the only place teaching assignments are made. */
export async function setClassSubjectTeacher(input: { tenantId: string; classId: string; subjectId: string; teacherId: string | null }): Promise<void> {
  return apiSetClassSubjectTeacher(input);
}
