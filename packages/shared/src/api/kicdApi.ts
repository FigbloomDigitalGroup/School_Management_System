import type { KicdChoice, KicdSubjectToAdd } from "../kicdChoices";
import { LEVELS, type Pathway } from "../levels";
import type { ClassLevel } from "../types";
import { apiClient } from "./client";
import { userMessage } from "./errors";
import { API_PAGE_LIMIT, listAllPages } from "./paging";
import { activeTenantId } from "./peopleApi";
import type { components } from "./schema";
import { SubjectLinkError, apiCreateSubject } from "./setupApi";
import { apiListSchoolLearningAreas, apiSchoolProvenanceId, type SchoolLearningArea } from "./subjectAreasApi";

/**
 * "Add from KICD" on the API (what `kicdChoices.ts` calls). The picker's list is the KICD reference list the API serves; adding a choice makes
 * the school's own learning area from it, then the subject, linked. Routes, all existing:
 *   GET  /curriculum-reference?entryKind=learning_area   (Academics read)
 *   GET  /learning-areas, GET and POST /curriculum-provenance, POST /learning-areas   (see subjectAreasApi.ts)
 *   POST /subjects and PUT /subjects/{subjectId}/learning-area   (see setupApi.ts)
 */

type ApiReferenceEntry = components["schemas"]["CurriculumReferenceEntry"];

/** Said on every learning area made from the KICD list, so the school can tell them from ones it made itself. */
export const KICD_PROVENANCE_LABEL = "Added from the KICD reference list (Subjects page)";

const LEVEL_KEYS = Object.keys(LEVELS) as ClassLevel[];

/** The years a reference entry covers, from its grade band ("PP1-PP2", "Grade 1-6", "Grade 7"); the level's own years when it has none. */
export function yearsOfGradeBand(band: string | null, level: ClassLevel): { min: number; max: number } {
  const nums = (band ?? "").match(/\d+/g)?.map(Number) ?? [];
  if (nums.length >= 2) return { min: Math.min(nums[0]!, nums[1]!), max: Math.max(nums[0]!, nums[1]!) };
  if (nums.length === 1) return { min: nums[0]!, max: nums[0]! };
  return { min: LEVELS[level].min, max: LEVELS[level].max };
}

/** A short subject code from a title: its first four letters, upper case ("Mathematics" -> "MATH"). The picker makes it unique among the school's subjects. */
export function shortCodeOf(title: string): string {
  return title.toUpperCase().replace(/[^A-Z]/g, "").slice(0, 4) || "AREA";
}

const norm = (s: string) => s.trim().toLowerCase();

/** The school's own learning area this entry was made into earlier: the one with its code, else one of the same name and level. */
function schoolAreaOf(entry: ApiReferenceEntry, level: ClassLevel, areas: SchoolLearningArea[]): SchoolLearningArea | undefined {
  return areas.find((a) => a.code === entry.code) ?? areas.find((a) => norm(a.name) === norm(entry.title) && (a.level === null || a.level === level));
}

/** The KICD learning areas the API lists, as the picker's choices. An entry with no level the school could run is left out. */
export async function apiFetchKicdChoices(tenantId = activeTenantId()): Promise<KicdChoice[]> {
  const entries = await listAllPages<ApiReferenceEntry>(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/curriculum-reference", {
      path: { tenantId }, query: { entryKind: "learning_area", limit: API_PAGE_LIMIT, cursor }, tenantId,
    });
    return { items: r.entries, page: r.page };
  });
  const areas = await apiListSchoolLearningAreas(tenantId);
  const choices: KicdChoice[] = [];
  for (const e of entries) {
    const level = e.education_level as ClassLevel | null;
    if (!level || !LEVEL_KEYS.includes(level)) continue;
    const { min, max } = yearsOfGradeBand(e.grade_band, level);
    choices.push({
      id: e.id, code: shortCodeOf(e.title), name: e.title, level, min_grade: min, max_grade: max, is_core: true,
      pathway: (e.pathway as Pathway | null) ?? null, track: null, sort_order: (choices.length + 1) * 10,
      source: e.source_title, verified_at: e.verification_status === "verified" ? e.created_at : null,
      schoolAreaId: schoolAreaOf(e, level, areas)?.id ?? null, referenceCode: e.code,
    });
  }
  return choices;
}

/** Makes the school's own learning area from a choice (under the school's KICD provenance record), and answers its id. */
async function makeSchoolArea(tenantId: string, choice: KicdChoice, provenanceId: string): Promise<string> {
  const made = await apiClient().post("/v1/tenants/{tenantId}/learning-areas", {
    path: { tenantId }, tenantId,
    body: {
      provenance_id: provenanceId, code: choice.referenceCode ?? choice.code, name: choice.name, education_level: choice.level,
      min_grade: choice.min_grade, max_grade: choice.max_grade, is_core: choice.is_core,
      ...(choice.pathway ? { pathway: choice.pathway } : {}),
    },
  });
  return made.learning_area.id;
}

/**
 * Makes the subjects and the learning areas they need, one at a time. A choice whose area the school already has is linked to that area (no
 * second one is made). A refusal part-way stops there and says how many were made; running it again picks up from the rest, because a choice
 * whose area was made is matched to it (by its code) the next time. If a subject is made but its link is refused, that is said.
 */
export async function apiAddSubjectsFromKicd(tenantId: string, items: KicdSubjectToAdd[]): Promise<void> {
  let provenanceId: string | null = null;
  let made = 0;
  for (const { choice, subject } of items) {
    try {
      let areaId = choice.schoolAreaId;
      if (!areaId) {
        provenanceId ??= await apiSchoolProvenanceId(tenantId, KICD_PROVENANCE_LABEL);
        areaId = await makeSchoolArea(tenantId, choice, provenanceId);
      }
      await apiCreateSubject(tenantId, { ...subject, learningAreaId: areaId });
      made++;
    } catch (err) {
      // The subject exists when only its link was refused (the error says so), so it counts as made.
      if (err instanceof SubjectLinkError) throw new Error(`${made + 1} of ${items.length} subjects were added. ${err.message}`);
      if (made === 0) throw err instanceof Error ? err : new Error(userMessage(err));
      throw new Error(`${made} of ${items.length} subjects were added. "${subject.name}" was not: ${userMessage(err)}`);
    }
  }
}
