import { apiClient } from "./api/client";
import { apiFetchActiveLearnerOptions } from "./api/coursesApi";
import { apiActiveRole } from "./api/ownLearner";
import { apiFetchChildren } from "./api/parentApi";
import { activeTenantId, apiArchiveLearners, apiFetchArchivedLearners, apiRestoreLearners } from "./api/peopleApi";
import { NotOnApiError } from "./capabilities";

/**
 * A learner who has left is archived, not deleted: students.active goes false
 * (rosters, attendance, billing and dashboards already honour that) and nothing
 * they own is removed. Only a learner with no records at all (added by mistake,
 * or a bad import) can be deleted outright; the database refuses the rest.
 */

export interface ArchivedLearner {
  id: string;
  admission_no: string;
  full_name: string;
  class_id: string | null;
  boarding: boolean;
  gender: string | null;
  avatar_url: string | null;
  profile_id: string | null;
  archived_at: string | null;
}

/** "1 learner", "3 learners". */
export const learnerCount = (n: number): string => `${n.toLocaleString()} learner${n === 1 ? "" : "s"}`;

/** Takes the learners off class lists, attendance and billing, keeping every record. Returns how many changed. */
export async function archiveLearners(ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  return apiArchiveLearners(ids);
}

/** Puts archived learners back. Returns how many changed. */
export async function restoreLearners(ids: string[]): Promise<number> {
  if (ids.length === 0) return 0;
  return apiRestoreLearners(ids);
}

/**
 * Removes learners for good. The database refuses any learner who has
 * attendance, marks, fee records or other history, and says which, so the
 * message is shown as it is. Everything or nothing: one refusal removes none.
 */
export async function deleteLearners(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  throw new NotOnApiError("Deleting a learner");
  // Row-level security turns a delete it doesn't allow into "0 rows" instead of an error.
}

/** Learners who have left, most recently archived first. */
export async function fetchArchivedLearners(tenantId: string): Promise<ArchivedLearner[]> {
  return apiFetchArchivedLearners(tenantId);
}

export interface LearnerHomeDetails {
  home_address: string | null;
  home_landmark: string | null;
  home_lat: number | null;
  home_lng: number | null;
}

/** A learner's saved home address, landmark, and map coordinates. */
export async function fetchLearnerHome(studentId: string): Promise<LearnerHomeDetails | null> {
  if (apiActiveRole() === "student") return null;
  const child = (await apiFetchChildren()).find((c) => c.learner_id === studentId);
  if (!child) return null;
  return {
    home_address: child.home_address ?? null,
    home_landmark: child.home_landmark ?? null,
    home_lat: child.home_lat ?? null,
    home_lng: child.home_lng ?? null,
  };
}

export interface ActiveLearnerOption {
  id: string;
  full_name: string;
  admission_no: string;
}

/** Active learners at a school (id, name, admission number) for pickers and chat oversight filters. */
export async function fetchActiveLearnerOptions(tenantId: string): Promise<ActiveLearnerOption[]> {
  return apiFetchActiveLearnerOptions(tenantId);
}

export interface BulkStudentImportRow {
  admission_no: string;
  full_name: string;
  gender: "male" | "female" | null;
  class_id: string;
  boarding: boolean;
  date_of_birth: string | null;
  home_address: string | null;
  home_landmark: string | null;
  home_lat: number | null;
  home_lng: number | null;
  allergies: string[];
  medical_conditions: string[];
  health_consent: { signedBy: string; formDate: string } | null;
}

/**
 * Inserts a batch of imported learners into `students` and, for rows with allergies or conditions,
 * records their signed health consent forms and upserts `student_health`. Still on Supabase (the API
 * path uses `apiImportLearners` in `api/peopleApi.ts`).
 */
export async function bulkInsertStudentsWithHealth(tenantId: string, rows: BulkStudentImportRow[]): Promise<number> {
  throw new NotOnApiError("This learner read");
}

/** A profile's full name and role, e.g. for "last updated by" stamps. */
export async function fetchProfileDisplayName(profileId: string): Promise<{ full_name: string; role: string } | null> {
  throw new NotOnApiError("This learner read");
}

export interface LearnerHomeAndTransport {
  home: LearnerHomeDetails & { boarding: boolean };
  transport: { route_id: string; stop_id: string | null } | null;
}

/** A learner's saved home details (with boarding flag) and current bus assignment, for Manage learner. */
export async function fetchLearnerHomeAndTransport(studentId: string): Promise<LearnerHomeAndTransport> {
  const tenantId = activeTenantId();
  const { learner } = await apiClient().get("/v1/tenants/{tenantId}/learners/{learnerId}", {
    path: { tenantId, learnerId: studentId },
    tenantId,
  });
  return {
    home: {
      home_address: learner.home_address ?? null,
      home_landmark: learner.home_landmark ?? null,
      home_lat: learner.home_lat ?? null,
      home_lng: learner.home_lng ?? null,
      boarding: learner.boarding,
    },
    transport: null,
  };
}
