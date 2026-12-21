import {
  apiFetchPromotionRoster, apiArchiveClass, apiCreateClass, apiCreateClasses, apiCreateSubject, apiCreateSubjects, apiFetchClassSubjects, apiFetchClassesOverview, apiFetchSubjects,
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
 * On an API build (`onApi()`) each function answers from apps/api (api/setupApi.ts). What the API cannot do yet throws
 * NotOnApiError, and the screen does not offer it (capabilities.ts `setupCapabilities`).
 */

interface TeacherOption { id: string; full_name: string }

/**
 * The levels a person may pick when adding a class or a subject on THIS backend: the school's (`levelsForSchool`) less the ones the backend cannot
 * store. Playgroup is API only (`setupCapabilities().playgroupLevel`): the old Supabase database has no such level, so that build never offers it.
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

/** Adds several classes in one request: all of them or none. */
export async function createClasses(tenantId: string, classes: NewClass[]): Promise<void> {
  return apiCreateClasses(tenantId, classes);
}

/** Gives a class its class teacher, or takes the teacher off with null. On the API the teacher must be an active member of staff. */
export async function setClassTeacher(classId: string, teacherId: string | null): Promise<void> {
  return apiSetClassTeacher(classId, teacherId);
}

/**
 * Sets a class's room, or clears it with null. The screens offer it only where `setupCapabilities().editClassRoom` is on (the API
 * build): the Supabase screens never edited a room once the class was made, and keep not doing so.
 */
export async function setClassRoom(classId: string, room: string | null): Promise<void> {
  return apiSetClassRoom(classId, room);
}

/**
 * Takes a class off the list. On Supabase it is deleted. On the API it is ARCHIVED, not deleted: the API refuses (409, "The class still has
 * N learners. Move them to another class first.") while an active learner is in the class, ends the class's teaching assignments, keeps its
 * timetable and history, and has no restore. The screens word it "Archive" on the API build.
 */
export async function deleteClass(classId: string): Promise<void> {
  return apiArchiveClass(classId);
}

// ---------------------------------------------------------------- the term and the school's details

export type SetupClassRow = Pick<ClassGroup, "id" | "name" | "level" | "form_level" | "class_teacher_id">;

/** What the setup checklist counts. */
export interface TermSetupData {
  term: Term | null;
  classes: SetupClassRow[];
  subjectsCount: number;
  /** Null (API only) when the person may not read fee items: the checklist says it cannot check, and never shows a 0. */
  feeItemsCount: number | null;
  teacherOptions: Pick<Profile, "id" | "full_name">[];
  activeStudents: number;
}

/**
 * The setup checklist's figures. On Supabase a part that cannot be read counts as nothing (no error is raised), as the screen
 * always did. On the API the fee items are counted from the term's own list (`apiCountFeeItems`); where the person may not read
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
 * `paybillAccount` (the account number to give with the paybill) exists on the API build only (apps/api migration 181): the Supabase function has no
 * such parameter, so it is not sent there. Leave it out and the API keeps what it holds, unless the paybill itself changes (then it is cleared).
 */
export async function saveSchoolPaymentMethods(
  tenantId: string,
  methods: { paybill: string; till: string; bankDetails: string; notes: string; paybillAccount?: string },
): Promise<void> {
  return apiSaveSchoolPaymentMethods(tenantId, methods);
}

export async function saveSchoolLogo(tenantId: string, logoUrl: string): Promise<void> {
  throw new NotOnApiError("The school crest");
}

export async function saveSchoolAccent(tenantId: string, accent: string): Promise<void> {
  return apiSaveSchoolAccent(tenantId, accent);
}

/** Sets the school's kind (primary, secondary or combined). API only (`setupCapabilities().schoolLevel`): Supabase has no call for it. */
export async function saveSchoolLevel(tenantId: string, level: Tenant["level"]): Promise<void> {
  return apiSaveSchoolLevel(tenantId, level);
}

// ---------------------------------------------------------------- promoting a class

export interface PromotionRosterRow { id: string; full_name: string; admission_no: string; profile_id: string | null }

/**
 * The class's active learners, by name. On the API (W2.15) it is the class's active memberships of active learners; `profile_id` is
 * null there. The rest of this section is Supabase's three separate writes: on the API a class is promoted by ONE call, `apiPromoteClass`
 * (api/setupApi.ts), which the screen makes itself, so the functions below say what they cannot do there.
 */
export async function fetchPromotionRoster(classId: string): Promise<PromotionRosterRow[]> {
  return apiFetchPromotionRoster(classId);
}

/**
 * Each learner's mean across every subject of the most recently published exam: what "promote if passing" judges
 * against. A learner with no marks on record has no entry, so the bulk action leaves them untouched rather than guessing.
 */
export async function fetchLatestExamMeans(tenantId: string, studentIds: string[]): Promise<Map<string, number>> {
  throw new NotOnApiError("Promoting by exam mean");


}

/** Takes learners off the roll (graduated, or withdrawn). A plain update: no archive stamp, as before (FIG-1420). */
export async function markLearnersLeft(studentIds: string[]): Promise<void> {
  throw new NotOnApiError("Taking learners off the roll in a separate step");
}

/** Moves learners to another class. */
export async function moveLearnersToClass(classId: string, studentIds: string[]): Promise<void> {
  throw new NotOnApiError("Moving learners to another class in a separate step");
}

/** Every guardian's profile id, by learner. */
export async function fetchGuardianProfileIds(studentIds: string[]): Promise<Map<string, string[]>> {
  throw new NotOnApiError("Finding the guardians to notify");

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
  /** The KICD learning area it was added from: a `learning_areas` id on Supabase, the school's own learning area's id on the API (linked once the subject is made). */
  learningAreaId?: string;
}

export async function createSubject(tenantId: string, subject: NewSubject): Promise<void> {
  return apiCreateSubject(tenantId, subject);
}

/** Adds several subjects in one request: all of them or none. */
export async function createSubjects(tenantId: string, subjects: NewSubject[]): Promise<void> {
  return apiCreateSubjects(tenantId, subjects);
}

/**
 * Changes a subject's name, code and year range. `level` (null = any level) and `isCore` are changed only when given: the Supabase screens
 * never give them, the API screens do (`setupCapabilities().editSubjectLevelAndCore`). On the API a code another subject has is refused
 * (409), years outside the level are refused (400), and a subject that was archived cannot be changed.
 */
export async function updateSubject(
  subjectId: string,
  fields: { name: string; code: string; minFormLevel: number | null; maxFormLevel: number | null; level?: ClassLevel | null; isCore?: boolean },
): Promise<void> {
  return apiUpdateSubject(subjectId, fields);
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
