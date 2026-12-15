import { apiAddSubjectsFromKicd, apiFetchKicdChoices } from "./api/kicdApi";
import { onApi } from "./backend";
import { fetchLearningAreas, type LearningArea } from "./curriculum";
import { createSubjects, type NewSubject } from "./schoolSetup";

/**
 * "Add from KICD" on the Subjects page: pick KICD learning areas and make a subject for each, linked to its learning area so the CBE
 * gradebook can find its strands.
 *
 * Supabase: the catalogue rows (`learning_areas`) are the learning areas, and a subject links to one directly.
 * API: there is no shared catalogue to link to (owner decision D6: each school keeps its own learning areas). The picker lists the KICD
 * reference list the API serves (`GET /curriculum-reference?entryKind=learning_area`, small, unverified, titles only), and adding one makes
 * the SCHOOL'S OWN learning area from the entry (unless it has one already) and then the subject, linked to it.
 */

/** One learning area the picker offers. */
export interface KicdChoice extends LearningArea {
  /**
   * The learning area of this school the subject links to. Supabase: the catalogue row itself (so its id). API: the school's own area made from
   * (or matching) this entry earlier, or null while it has none (it is made when the subject is added). The picker shows a choice as "added"
   * when a subject is already linked to this area.
   */
  schoolAreaId: string | null;
  /** API only: the reference entry's code, kept on the school's own area made from it. */
  referenceCode?: string;
}

/** A learning area to turn into a subject, with the subject to make. */
export interface KicdSubjectToAdd {
  choice: KicdChoice;
  subject: NewSubject;
}

export async function fetchKicdChoices(): Promise<KicdChoice[]> {
  if (onApi()) return apiFetchKicdChoices();
  return (await fetchLearningAreas()).map((a) => ({ ...a, schoolAreaId: a.id }));
}

/** Makes the subjects (and, on the API, the learning areas they need) one at a time; a refusal part-way says how many were made. */
export async function addSubjectsFromKicd(tenantId: string, items: KicdSubjectToAdd[]): Promise<void> {
  if (onApi()) return apiAddSubjectsFromKicd(tenantId, items);
  await createSubjects(tenantId, items.map(({ choice, subject }) => ({ ...subject, learningAreaId: choice.id })));
}
