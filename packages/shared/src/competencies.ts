import { apiFetchCompetencyRatings, apiSaveCompetencyRating } from "./api/reportCardsApi";
import { CBC_RUBRIC_4 } from "./gradingSchemes";

/**
 * Core competencies and values: what a CBC report card rates beside the
 * learning areas. The class teacher picks a level on the four-level rubric
 * (EE / ME / AE / BE) for each, once a term. Storage:
 * supabase/migrations/20261026010000_core_competencies.sql.
 *
 * The codes are stored, the labels are not, so wording can change here
 * without touching old ratings. Don't rename a code that has ratings.
 */

export type CompetencyKind = "competency" | "value";

export interface CompetencyItem { kind: CompetencyKind; code: string; label: string }

/** KICD's seven core competencies. */
export const CORE_COMPETENCIES: CompetencyItem[] = [
  { kind: "competency", code: "communication", label: "Communication and collaboration" },
  { kind: "competency", code: "critical_thinking", label: "Critical thinking and problem solving" },
  { kind: "competency", code: "creativity", label: "Creativity and imagination" },
  { kind: "competency", code: "citizenship", label: "Citizenship" },
  { kind: "competency", code: "digital_literacy", label: "Digital literacy" },
  { kind: "competency", code: "learning_to_learn", label: "Learning to learn" },
  { kind: "competency", code: "self_efficacy", label: "Self-efficacy" },
];

/** The national values CBC report cards rate. */
export const CORE_VALUES: CompetencyItem[] = [
  { kind: "value", code: "love", label: "Love" },
  { kind: "value", code: "responsibility", label: "Responsibility" },
  { kind: "value", code: "respect", label: "Respect" },
  { kind: "value", code: "unity", label: "Unity" },
  { kind: "value", code: "peace", label: "Peace" },
  { kind: "value", code: "patriotism", label: "Patriotism" },
  { kind: "value", code: "integrity", label: "Integrity" },
];

export const COMPETENCY_ITEMS: CompetencyItem[] = [...CORE_COMPETENCIES, ...CORE_VALUES];

/** EE / ME / AE / BE, best first. */
export const COMPETENCY_LEVELS = CBC_RUBRIC_4;

export const competencyKey = (kind: CompetencyKind, code: string) => `${kind}:${code}`;

/** A rating as it goes on a report card: in list order, with labels. Items not rated are left out. */
export interface RatedItem { kind: CompetencyKind; label: string; level: string; levelLabel: string }

export function ratedItems(levels: Map<string, string> | undefined): RatedItem[] {
  if (!levels) return [];
  return COMPETENCY_ITEMS.flatMap((it) => {
    const level = levels.get(competencyKey(it.kind, it.code));
    if (!level) return [];
    return [{ kind: it.kind, label: it.label, level, levelLabel: COMPETENCY_LEVELS.find((l) => l.code === level)?.label ?? level }];
  });
}

/** How many of a learner's items are rated, for "9 of 14 rated". */
export function ratedCount(levels: Map<string, string> | undefined): number {
  return COMPETENCY_ITEMS.filter((it) => levels?.has(competencyKey(it.kind, it.code))).length;
}

/** Every rating for these learners in a term: student id -> (kind:code -> level). */
export async function fetchCompetencyRatings(termId: string, studentIds: string[]): Promise<Map<string, Map<string, string>>> {
  return apiFetchCompetencyRatings(termId, studentIds);
}

/** Sets one rating, or clears it with level null. Only the class teacher or the office may. */
export async function saveCompetencyRating(
  tenantId: string, termId: string, studentId: string, kind: CompetencyKind, item: string, level: string | null,
): Promise<void> {
  return apiSaveCompetencyRating(tenantId, termId, studentId, kind, item, level);
}
