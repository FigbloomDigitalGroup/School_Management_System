import type { ClassLevel, Subject } from "../types";
import { apiClient } from "./client";
import { apiSetSubjectLearningArea } from "./modulesApi";
import { API_PAGE_LIMIT, listAllPages } from "./paging";
import { activeTenantId } from "./peopleApi";
import type { components } from "./schema";

/**
 * Linking a subject to a KICD learning area on the API (what the Subjects page's "Learning area" choice calls).
 *
 * A school has no learning areas until it makes them (owner decision D6: each school keeps its own catalogue), and a CBE
 * assessment belongs to a learning area, not to a subject, so a subject has to be linked before the CBE gradebook can find its
 * strands. Everything here uses routes that already exist:
 *   GET  /learning-areas                      (Academics read)
 *   POST /curriculum-provenance               (Academics write)  where a school-made area says it came from
 *   POST /learning-areas                      (Academics write)
 *   PUT  /subjects/{subjectId}/learning-area  (Academics write)  `apiSetSubjectLearningArea`
 */

type ApiLearningArea = components["schemas"]["LearningArea"];
type ApiProvenance = components["schemas"]["CurriculumProvenance"];

/** A learning area of the school, as the Subjects page lists it. */
export interface SchoolLearningArea {
  id: string;
  code: string;
  name: string;
  level: ClassLevel | null;
}

/** Said on every learning area the Subjects page makes, so the school can tell them from ones it imported. */
export const SUBJECTS_PAGE_PROVENANCE_LABEL = "Added from the Subjects page";

const byName = (a: { name: string }, b: { name: string }) => a.name.localeCompare(b.name);

function areaFromApi(a: Pick<ApiLearningArea, "id" | "code" | "name" | "education_level">): SchoolLearningArea {
  return { id: a.id, code: a.code, name: a.name, level: (a.education_level ?? null) as ClassLevel | null };
}

/** Every learning area of the school, by name. Needs Academics read: a refusal reaches the caller. */
export async function apiListSchoolLearningAreas(tenantId = activeTenantId()): Promise<SchoolLearningArea[]> {
  const areas = await listAllPages<ApiLearningArea>(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/learning-areas", { path: { tenantId }, query: { limit: API_PAGE_LIMIT, cursor }, tenantId });
    return { items: r.learning_areas, page: r.page };
  });
  return areas.map(areaFromApi).sort(byName);
}

/** The school's own provenance record with this label (school_configured, never official): found, or made the first time. */
export async function apiSchoolProvenanceId(tenantId: string, label: string): Promise<string> {
  const all = await listAllPages<ApiProvenance>(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/curriculum-provenance", { path: { tenantId }, query: { limit: API_PAGE_LIMIT, cursor }, tenantId });
    return { items: r.provenance, page: r.page };
  });
  const found = all.find((p) => p.source_kind === "school_configured" && p.source_label === label);
  if (found) return found.id;
  const made = await apiClient().post("/v1/tenants/{tenantId}/curriculum-provenance", {
    path: { tenantId }, tenantId, body: { source_kind: "school_configured", source_label: label },
  });
  return made.provenance.id;
}

/**
 * Makes a learning area from a subject (its code, name, level and core flag) and links the subject to it, so a school with no
 * learning areas can start from the subjects it already has. The API refuses a code another area has (409): its own sentence
 * reaches the person. If the area is made but the link is refused, the error says so and the area is already in the list.
 */
export async function apiCreateLearningAreaForSubject(
  subject: Pick<Subject, "id" | "code" | "name" | "level" | "is_core">,
  tenantId = activeTenantId(),
): Promise<SchoolLearningArea> {
  const provenanceId = await apiSchoolProvenanceId(tenantId, SUBJECTS_PAGE_PROVENANCE_LABEL);
  const made = await apiClient().post("/v1/tenants/{tenantId}/learning-areas", {
    path: { tenantId }, tenantId,
    body: {
      provenance_id: provenanceId, code: subject.code, name: subject.name,
      education_level: subject.level ?? null, is_core: subject.is_core,
    },
  });
  const area = areaFromApi(made.learning_area);
  try {
    await apiSetSubjectLearningArea(subject.id, area.id, tenantId);
  } catch (err) {
    throw new Error(`The learning area "${area.name}" was made, but linking ${subject.name} to it did not work (${err instanceof Error ? err.message : "unknown error"}). Choose it from the list to link it.`);
  }
  return area;
}

/** Links a subject to one of the school's learning areas, or unlinks it (null). */
export async function apiLinkSubjectToLearningArea(subjectId: string, learningAreaId: string | null, tenantId = activeTenantId()): Promise<void> {
  await apiSetSubjectLearningArea(subjectId, learningAreaId, tenantId);
}
