import {
  apiAddDefaultBehaviourCategories,
  apiFetchBehaviourCategories,
  apiFetchBehaviourClasses,
  apiFetchBehaviourEntriesPage,
  apiFetchBehaviourPoints,
  apiFetchBehaviourRecorders,
  apiFetchBehaviourSettings,
  apiFetchClassLearners,
  apiFetchFamilyBehaviour,
  apiFetchLearnerBehaviour,
  apiFetchSchoolLearners,
  apiRecordBehaviour,
  apiSaveBehaviourCategory,
  apiSaveBehaviourSettings,
  apiSetBehaviourCategoryArchived,
  apiSetBehaviourIncident,
  apiVoidBehaviourEntry,
} from "./api/behaviourApi";

/**
 * Behaviour and discipline log with merit / demerit points (20261124400000_behaviour_log).
 *
 * Each school sets its points up (behaviour_settings): on or off; the mode (merits_only: merits add;
 * demerits_only: demerits take away from a starting balance; both); when points start again (term /
 * year / never); its own categories; thresholds shown as badges; and what families see (merits and the
 * total always, demerits and incidents only when the school turns them on, staff-only notes never).
 *
 * The database is the authority for points (behaviour_points); behaviourPeriod and pointsBalance below
 * are the same rules in TypeScript, for the tests and for a timeline already on screen.
 */

export type BehaviourMode = "merits_only" | "demerits_only" | "both";
export type BehaviourReset = "term" | "year" | "never";
export type BehaviourKind = "merit" | "demerit" | "incident";
export type BehaviourSeverity = "minor" | "major" | "serious";
export type IncidentAction = "warning" | "detention" | "parent_called" | "parent_meeting" | "suspension" | "counsellor" | "other";
export type FollowUpStatus = "open" | "resolved";

export interface BehaviourThreshold { points: number; label: string }

export interface BehaviourSettings {
  tenant_id: string;
  points_enabled: boolean;
  mode: BehaviourMode;
  starting_points: number;
  reset: BehaviourReset;
  max_points_per_entry: number;
  thresholds: BehaviourThreshold[];
  parents_see_demerits: boolean;
  parents_see_incidents: boolean;
}

export interface BehaviourCategory {
  id: string;
  tenant_id: string;
  kind: "merit" | "demerit";
  name: string;
  points: number;
  severity: BehaviourSeverity | null;
  sort_order: number;
  archived_at: string | null;
}

export interface BehaviourEntry {
  id: string;
  tenant_id: string;
  student_id: string;
  category_id: string | null;
  kind: BehaviourKind;
  points: number;
  severity: BehaviourSeverity | null;
  note: string | null;
  occurred_on: string;
  class_id: string | null;
  subject_id: string | null;
  recorded_by: string | null;
  created_at: string;
  voided_at: string | null;
  void_reason: string | null;
  action_taken: IncidentAction | null;
  follow_up_status: FollowUpStatus | null;
  resolved_at: string | null;
  parent_notified_at: string | null;
}

/** An entry with the names a list shows. staffNote is null for families (RLS never returns it to them). */
export interface BehaviourEntryRow extends BehaviourEntry {
  studentName: string;
  admissionNo: string | null;
  categoryName: string | null;
  className: string | null;
  recorderName: string | null;
  staffNote: string | null;
}

export interface LearnerPoints {
  student_id: string;
  period_start: string | null;
  period_end: string | null;
  merit_points: number;
  demerit_points: number;
  /** null when the school has points turned off. */
  balance: number | null;
}

export const BEHAVIOUR_MODE_LABEL: Record<BehaviourMode, string> = {
  merits_only: "Merits only (merits add points)",
  demerits_only: "Demerits only (demerits take points away from a starting balance)",
  both: "Both (merits add, demerits take away)",
};
export const BEHAVIOUR_RESET_LABEL: Record<BehaviourReset, string> = {
  term: "Every term", year: "Every school year", never: "Never",
};
export const BEHAVIOUR_KIND_LABEL: Record<BehaviourKind, string> = { merit: "Merit", demerit: "Demerit", incident: "Incident" };
export const SEVERITY_LABEL: Record<BehaviourSeverity, string> = { minor: "Minor", major: "Major", serious: "Serious" };
export const INCIDENT_ACTION_LABEL: Record<IncidentAction, string> = {
  warning: "Warning", detention: "Detention", parent_called: "Parent called", parent_meeting: "Parent meeting",
  suspension: "Suspension", counsellor: "Referred to counsellor", other: "Other",
};

export const DEFAULT_BEHAVIOUR_SETTINGS: Omit<BehaviourSettings, "tenant_id"> = {
  points_enabled: true,
  mode: "both",
  starting_points: 100,
  reset: "term",
  max_points_per_entry: 10,
  thresholds: [{ points: -15, label: "Parent meeting" }, { points: 30, label: "Certificate" }],
  parents_see_demerits: false,
  parents_see_incidents: false,
};

// ---------------------------------------------------------------- the rules

export interface TermDates { year: number; starts_on: string }
export interface Period { start: string | null; end: string | null }

const dayBefore = (d: string) => new Date(Date.parse(`${d}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);

/** The points period holding `on` (YYYY-MM-DD). The same rule as behaviour_period in the migration. */
export function behaviourPeriod(reset: BehaviourReset, terms: readonly TermDates[], on: string): Period {
  if (reset === "never") return { start: null, end: null };
  const sorted = [...terms].sort((a, b) => a.starts_on.localeCompare(b.starts_on));
  const cur = [...sorted].reverse().find((t) => t.starts_on <= on) ?? null;
  const year = cur?.year ?? Number(on.slice(0, 4));
  if (reset === "term") {
    const next = sorted.find((t) => t.starts_on > on) ?? null;
    return { start: cur?.starts_on ?? `${year}-01-01`, end: next ? dayBefore(next.starts_on) : null };
  }
  const firstOf = (y: number) => sorted.find((t) => t.year === y)?.starts_on ?? null;
  return { start: firstOf(year) ?? `${year}-01-01`, end: dayBefore(firstOf(year + 1) ?? `${year + 1}-01-01`) };
}

export interface PointsResult { merit_points: number; demerit_points: number; balance: number | null }

/**
 * A learner's points from their entries (any order), in the period holding `on`, as behaviour_points
 * counts them: voided entries and those after `on` don't count; the mode picks what the balance adds.
 */
export function pointsBalance(
  entries: readonly Pick<BehaviourEntry, "points" | "occurred_on" | "voided_at">[],
  settings: Pick<BehaviourSettings, "points_enabled" | "mode" | "starting_points" | "reset">,
  terms: readonly TermDates[],
  on: string,
): PointsResult {
  const { start, end } = behaviourPeriod(settings.reset, terms, on);
  let merit = 0;
  let demerit = 0;
  for (const e of entries) {
    if (e.voided_at || e.occurred_on > on) continue;
    if (start && e.occurred_on < start) continue;
    if (end && e.occurred_on > end) continue;
    if (e.points > 0) merit += e.points; else demerit += e.points;
  }
  const balance = !settings.points_enabled ? null
    : settings.mode === "merits_only" ? merit
    : settings.mode === "demerits_only" ? settings.starting_points + demerit
    : merit + demerit;
  return { merit_points: merit, demerit_points: demerit, balance };
}

/** The thresholds a learner has reached: a negative one by their demerits, a positive one by their merits. */
export function thresholdsReached(p: Pick<PointsResult, "merit_points" | "demerit_points">, thresholds: readonly BehaviourThreshold[]): BehaviourThreshold[] {
  return thresholds.filter((t) => (t.points < 0 ? p.demerit_points <= t.points : p.merit_points >= t.points));
}

/** Whether a mode's balance moves with this kind of entry ("doesn't change points" otherwise). */
export function kindCounts(mode: BehaviourMode, kind: BehaviourKind): boolean {
  if (kind === "merit") return mode !== "demerits_only";
  return mode !== "merits_only";
}

/** "+2", "−3", "0". */
export function formatPoints(n: number): string {
  return n > 0 ? `+${n}` : n < 0 ? `−${Math.abs(n)}` : "0";
}

/** What the settings form refuses, or null. */
export function settingsProblem(s: Omit<BehaviourSettings, "tenant_id">): string | null {
  if (!Number.isInteger(s.starting_points) || s.starting_points < 0 || s.starting_points > 10000) return "The starting balance is a whole number from 0 to 10,000.";
  if (!Number.isInteger(s.max_points_per_entry) || s.max_points_per_entry < 1 || s.max_points_per_entry > 100) return "The most points for one entry is a whole number from 1 to 100.";
  if (s.thresholds.length > 10) return "At most 10 thresholds.";
  for (const t of s.thresholds) {
    if (!Number.isInteger(t.points) || t.points === 0 || Math.abs(t.points) > 10000) return "Each threshold needs a whole number of points other than 0 (negative for demerits).";
    const label = t.label.trim();
    if (label.length < 1 || label.length > 60) return "Each threshold needs a label of up to 60 characters.";
  }
  return null;
}

/** Families' wording of a kind they may see (the school's settings). */
export function familySees(s: Pick<BehaviourSettings, "parents_see_demerits" | "parents_see_incidents">): BehaviourKind[] {
  return ["merit", ...(s.parents_see_demerits ? ["demerit" as const] : []), ...(s.parents_see_incidents ? ["incident" as const] : [])];
}

// ---------------------------------------------------------------- reading and writing

export async function fetchBehaviourSettings(tenantId: string): Promise<BehaviourSettings> {
  return apiFetchBehaviourSettings(tenantId);
}

export async function saveBehaviourSettings(s: BehaviourSettings): Promise<void> {
  return apiSaveBehaviourSettings(s);
}

export async function fetchBehaviourCategories(tenantId: string): Promise<BehaviourCategory[]> {
  return apiFetchBehaviourCategories(tenantId);
}

export async function saveBehaviourCategory(tenantId: string, c: Pick<BehaviourCategory, "kind" | "name" | "points" | "severity">, id?: string): Promise<void> {
  return apiSaveBehaviourCategory(tenantId, c, id);
}

export async function setBehaviourCategoryArchived(id: string, archived: boolean): Promise<void> {
  return apiSetBehaviourCategoryArchived(id, archived);
}

export async function addDefaultBehaviourCategories(tenantId: string): Promise<number> {
  return apiAddDefaultBehaviourCategories(tenantId);
}

export interface RecordBehaviourInput {
  studentIds: string[];
  kind: BehaviourKind;
  categoryId: string | null;
  /** The size, 1..max (signed by the kind); null for the category's default. */
  points: number | null;
  note: string;
  staffNote: string;
  occurredOn: string;
  severity?: BehaviourSeverity | null;
}

export async function recordBehaviour(i: RecordBehaviourInput): Promise<number> {
  return apiRecordBehaviour(i);
}

export async function voidBehaviourEntry(id: string, reason: string): Promise<void> {
  return apiVoidBehaviourEntry(id, reason);
}

export async function setBehaviourIncident(id: string, action: IncidentAction | null, status: FollowUpStatus, parentNotified: boolean): Promise<void> {
  return apiSetBehaviourIncident(id, action, status, parentNotified);
}

export function friendlyBehaviourError(message: string): string {
  if (/row-level security|42501/.test(message)) return "You can only record behaviour for learners you teach.";
  return message;
}

/** Points for these learners, or (null) every current learner the caller may see at their school. */
export async function fetchBehaviourPoints(studentIds: string[] | null, on?: string): Promise<Map<string, LearnerPoints>> {
  return apiFetchBehaviourPoints(studentIds, on);
}

export interface EntryFilters {
  classId?: string | null;
  kind?: BehaviourKind | null;
  categoryId?: string | null;
  recordedBy?: string | null;
  studentId?: string | null;
  from?: string | null;
  to?: string | null;
  /** Serious ones still open. */
  openOnly?: boolean;
  /** Serious ones (open or resolved). */
  seriousOnly?: boolean;
  includeVoided?: boolean;
}

/** One page of the log, newest first, with the total for the pager. RLS decides whose entries come back. */
export async function fetchBehaviourEntriesPage(tenantId: string, f: EntryFilters, offset: number, limit: number): Promise<{ rows: BehaviourEntryRow[]; total: number }> {
  return apiFetchBehaviourEntriesPage(tenantId, f, offset, limit);
}

/** A learner's whole log, newest first (what the caller may see of it). */
export async function fetchLearnerBehaviour(studentId: string, includeVoided = false): Promise<BehaviourEntryRow[]> {
  return apiFetchLearnerBehaviour(studentId, includeVoided);
}

export interface BehaviourLearner { id: string; full_name: string; admission_no: string | null; class_id: string | null }

/** The current learners of a class, for the record form's picker. */
export async function fetchClassLearners(classId: string): Promise<BehaviourLearner[]> {
  return apiFetchClassLearners(classId);
}

/** The staff who have recorded something (the log's teacher filter). */
export async function fetchBehaviourRecorders(tenantId: string): Promise<{ id: string; full_name: string }[]> {
  return apiFetchBehaviourRecorders(tenantId);
}

/** The school's classes, for the office's filters and the record form's class picker. */
export async function fetchBehaviourClasses(tenantId: string): Promise<{ id: string; name: string }[]> {
  return apiFetchBehaviourClasses(tenantId);
}

/** Every current learner at the school with their class name (the office's points list). */
export async function fetchSchoolLearners(tenantId: string): Promise<(BehaviourLearner & { className: string | null })[]> {
  return apiFetchSchoolLearners(tenantId);
}

/** What the school shares with a learner's family: the display settings, the entries a family may see, and the points. */
export async function fetchFamilyBehaviour(studentId: string, tenantId: string): Promise<{ settings: BehaviourSettings; entries: BehaviourEntryRow[]; points: LearnerPoints | undefined }> {
  return apiFetchFamilyBehaviour(studentId);
}

/**
 * The display settings and the points of one learner, for the card on a family's home page. On the API a parent may not read the
 * school's behaviour settings or points lists (the office and teachers do), so it is the one family read (`fetchFamilyBehaviour`'s);
 * elsewhere it is the two reads the card has always made.
 */
export async function fetchChildBehaviourSummary(studentId: string, tenantId: string): Promise<{ settings: BehaviourSettings; points: LearnerPoints | undefined }> {
  const { settings, points } = await apiFetchFamilyBehaviour(studentId);
  return { settings, points };
}
