import { apiClient } from "./api/client";
import {
  apiAddLearner, apiAdmitLearner, apiFetchPeopleRoster, apiUpdateLearnerDetails, apiUpdateStaffDetails,
} from "./api/peopleApi";
import { NotOnApiError } from "./capabilities";
import type { ClassGroup, Profile, Student, Subject } from "./types";

/**
 * The admin People screen's roster and the edits made from it: learners, staff, their current-term fee balances and the
 * subjects teachers are qualified for. These reads and writes were inline in the web's admin/People screen; they live here
 * so screens ask for people data by name and never query the tables themselves (one place to change when the backend
 * behind them does).
 *
 * Every function throws on a failed query: a read that failed must not look like an empty roster.
 *
 * Each answers from apps/api (api/peopleApi.ts). What the API cannot do yet throws NotOnApiError, and the
 * screen does not offer it (capabilities.ts `peopleCapabilities`).
 */

/** A learner on the roster. `login_id` comes from their profile, when they have one. */
export type RosterLearner = Pick<Student, "id" | "admission_no" | "full_name" | "class_id" | "boarding" | "gender"> & {
  avatar_url: string | null;
  profile_id: string | null;
  login_id: string | null;
  archived_at?: string | null;
  /** Ticked for a learner new to the school (the new-comers-only fees are charged once, then it is cleared). */
  new_admission?: boolean;
};

/** A staff member on the roster: school admins, teachers, drivers and other staff. */
export type RosterStaff = Pick<Profile, "id" | "full_name" | "role" | "staff_title" | "email" | "phone" | "login_id" | "photo_changed_at" | "handles_visitors"> & {
  avatar_url: string | null;
  /** The sign-in this record is linked to, if any (staff are directory records). */
  user_id?: string | null;
};

export interface PeopleRoster {
  classes: Pick<ClassGroup, "id" | "name">[];
  students: RosterLearner[];
  staff: RosterStaff[];
  /** Current-term invoice per learner, in cents; a learner with none is missing. */
  feeByStudent: Map<string, { total: number; paid: number }>;
  /** False when this API user cannot read both Finance and the current academic term. */
  feesReadable: boolean;
  subjects: Subject[];
  subjectIdsByTeacher: Map<string, string[]>;
}

/** Everyone in the school, with what the People screen shows beside them. */
export async function fetchPeopleRoster(tenantId: string): Promise<PeopleRoster> {
  return apiFetchPeopleRoster(tenantId);

  // A failed read must say so, not show up as an empty list: a column the database doesn't have yet (a migration not
  // pushed) otherwise looks like "no staff".




}

export interface LearnerDetailsChange {
  fullName: string;
  admissionNo: string;
  gender: "male" | "female" | null;
  /** The class to put them in; null takes them out of it; left out, their class is left as it is (nothing about it is read or written). */
  classId?: string | null;
  boarding: boolean;
  /** The "new admission" tick (the new-comers-only fees are charged once). Left out, the tick is left as it is. */
  newAdmission?: boolean;
}

export interface NewLearner {
  tenantId: string;
  /** Blank: the school's next automatic admission number, when the school gives them (else the API refuses it). */
  admissionNo: string;
  fullName: string;
  gender: "male" | "female";
  classId: string;
  boarding: boolean;
  /** New to the school: the new-comers-only fees are charged once at the next billing run. Left out, not ticked. */
  newAdmission?: boolean;
  /** yyyy-mm-dd, or null when not known. */
  dateOfBirth: string | null;
  home: { address: string | null; landmark: string | null; lat: number | null; lng: number | null };
}

/** Admit a learner. Gives the new learner's id. */
export async function addLearner(input: NewLearner): Promise<string> {
  return apiAddLearner(input);
}

/** Admit a learner. Gives the new learner's id and the admission number they got (the automatic one when it was left blank). */
export async function admitLearner(input: NewLearner): Promise<{ id: string; admissionNo: string }> {
  return apiAdmitLearner(input);
}

/** A learner's details. `classId` left out (undefined) leaves their class as it is; null takes them out of it. */
export async function updateLearnerDetails(studentId: string, change: LearnerDetailsChange): Promise<void> {
  return apiUpdateLearnerDetails(studentId, change);
}

export async function updateStaffDetails(profileId: string, change: { fullName: string; staffTitle: string | null; phone: string | null }): Promise<void> {
  return apiUpdateStaffDetails(profileId, change);
}

/**
 * An admin's answer to a photo a staff member changed themselves: keep it (clears the flag) or take it down (removing the
 * photo clears the flag too, guard_profile_self_edit).
 */
export async function reviewStaffPhoto(_profileId: string, _remove: boolean): Promise<void> {
  throw new NotOnApiError("Reviewing a staff photo");
}

/** Mark a teacher qualified, or no longer qualified, to teach a subject. */
export async function setTeacherQualified(input: { tenantId: string; teacherId: string; subjectId: string; qualified: boolean }): Promise<void> {
  const cur = await apiClient().get("/v1/tenants/{tenantId}/staff/{staffId}/subjects", {
    path: { tenantId: input.tenantId, staffId: input.teacherId },
    tenantId: input.tenantId,
  });
  const next = new Set(cur.subject_ids);
  if (input.qualified) next.add(input.subjectId);
  else next.delete(input.subjectId);
  await apiClient().put("/v1/tenants/{tenantId}/staff/{staffId}/subjects", {
    path: { tenantId: input.tenantId, staffId: input.teacherId },
    tenantId: input.tenantId,
    body: { subject_ids: [...next] },
  });
  return;
}
