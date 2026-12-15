import type { ClassLevel, Tenant } from "./types";

/**
 * Class levels and the years inside them — the one place that knows Playgroup
 * comes before PP1, PP1 before Grade 1, that Grade 6 moves up into junior
 * school, and that Form 4 leaves. Mirrors level_year_valid() in
 * supabase/migrations/20260924030000_cbe_level_keys.sql; keep the two in step,
 * EXCEPT Playgroup: the old Supabase database keeps its levels in an enum that
 * has no such value, so only the API build offers it (`setupCapabilities().playgroupLevel`).
 * The API database enforces the same pairs with CHECK constraints (apps/api/migrations 079, 101, 180).
 *
 * A class's year is (level, form_level), never form_level alone: Grade 1,
 * Form 1, PP1 and Playgroup are all form_level 1.
 */

export type Track = "cbe" | "844";
export type Pathway = "stem" | "social_sciences" | "arts_sports";

export interface LevelInfo {
  /** Section heading, e.g. "Junior school". */
  label: string;
  /** For narrow table cells. */
  short: string;
  /** What a single year is called: "PP1", "Grade 7", "Form 3". Null for a level with ONE year, which is called by the level's own label ("Playgroup"), not by a number. */
  prefix: "PP" | "Grade" | "Form" | null;
  min: number;
  max: number;
  track: Track;
}

export const LEVELS: Record<ClassLevel, LevelInfo> = {
  playgroup: { label: "Playgroup", short: "Playgroup", prefix: null, min: 1, max: 1, track: "cbe" },
  pre_primary: { label: "Pre-primary", short: "Pre-primary", prefix: "PP", min: 1, max: 2, track: "cbe" },
  primary: { label: "Primary", short: "Primary", prefix: "Grade", min: 1, max: 6, track: "cbe" },
  junior_secondary: { label: "Junior school", short: "Junior school", prefix: "Grade", min: 7, max: 9, track: "cbe" },
  senior_school: { label: "Senior school", short: "Senior school", prefix: "Grade", min: 10, max: 12, track: "cbe" },
  secondary: { label: "Secondary (8-4-4)", short: "8-4-4", prefix: "Form", min: 1, max: 4, track: "844" },
};

/** Youngest to oldest, CBE first, then the 8-4-4 track. */
export const LEVEL_ORDER: ClassLevel[] = ["playgroup", "pre_primary", "primary", "junior_secondary", "senior_school", "secondary"];

/**
 * Levels a school may run or may not: it is offered to a primary or combined school, but most do not run it. Year planning counts such a level
 * only once the school has a class at it (`levelsRun`), so adding one to the kind's list never changes what a school without it is told.
 */
export const OPTIONAL_LEVELS: ClassLevel[] = ["playgroup"];

/**
 * The levels a school RUNS, for deciding which year-group is its entry year: its kind's levels (`schoolLevels`), but an optional level (Playgroup) only
 * when one of `classes` is at it. Without this a school with no Playgroup class would see PP1 turn from "new intake" into "repeat" in Set up next year,
 * because PP1 would have a year-group below it that the school does not teach.
 */
export function levelsRun(schoolLevels: ClassLevel[], classes: { level: ClassLevel }[]): ClassLevel[] {
  const used = new Set(classes.map((c) => c.level));
  return schoolLevels.filter((l) => !OPTIONAL_LEVELS.includes(l) || used.has(l));
}

export const PATHWAY_LABEL: Record<Pathway, string> = {
  stem: "STEM",
  social_sciences: "Social Sciences",
  arts_sports: "Arts & Sports Science",
};

/** "PP1", "Grade 7", "Form 3", and "Playgroup" for the one year of that level. */
export function yearLabel(level: ClassLevel, year: number): string {
  const { prefix, label } = LEVELS[level];
  if (prefix === null) return label;
  return prefix === "PP" ? `PP${year}` : `${prefix} ${year}`;
}

/** "Grade 4–6", "PP1–PP2", "Form 3", "Playgroup" — a span within one level. */
export function yearRangeLabel(level: ClassLevel, from: number, to: number): string {
  if (from === to || LEVELS[level].prefix === null) return yearLabel(level, from);
  return LEVELS[level].prefix === "PP" ? `${yearLabel(level, from)}–${yearLabel(level, to)}` : `${yearLabel(level, from)}–${to}`;
}

export function yearsFor(level: ClassLevel): number[] {
  const { min, max } = LEVELS[level];
  return Array.from({ length: max - min + 1 }, (_, i) => min + i);
}

export function isValidYear(level: ClassLevel, year: number): boolean {
  const { min, max } = LEVELS[level];
  return Number.isInteger(year) && year >= min && year <= max;
}

/** A subject's first year after its last (Form 4 to Form 1) falls on no class. A blank end means no limit on that side, so only a range with
 *  both ends can run backwards. The database refuses it too (subjects_years_in_order); this is for the screens to say so first, in words. */
export function yearsBackwards(from: number | null | undefined, to: number | null | undefined): boolean {
  return from != null && to != null && from > to;
}

/** The levels a school of this kind can create classes at. A secondary school
 *  runs junior and senior CBE alongside its last 8-4-4 Forms. A primary or
 *  combined school may also run Playgroup, the year before PP1 (an optional level: `OPTIONAL_LEVELS`). */
export function levelsForTenant(tenantLevel: Tenant["level"]): ClassLevel[] {
  if (tenantLevel === "primary") return ["playgroup", "pre_primary", "primary", "junior_secondary"];
  if (tenantLevel === "secondary") return ["junior_secondary", "senior_school", "secondary"];
  return LEVEL_ORDER;
}

/**
 * The levels to offer when someone picks one for a class or a subject. Normally the school kind's (`levelsForTenant`). A school whose kind is
 * not on record (`level_known === false`: nothing was ever saved, the saved word is not one of ours, or this person may not read the school's
 * profile) is offered every level: hiding a level because we do not know is how a primary school ended up with no Primary to pick.
 * The year-by-year planning (next year, entry years) keeps using `levelsForTenant`, which still answers for an unknown kind as secondary.
 */
export function levelsForSchool(school: Pick<Tenant, "level" | "level_known">): ClassLevel[] {
  return school.level_known === false ? LEVEL_ORDER : levelsForTenant(school.level);
}

/** The school-kind choice at onboarding, spelled out in the years each one covers (levelsForTenant). */
export const SCHOOL_LEVEL_OPTIONS: { value: Tenant["level"]; label: string }[] = [
  { value: "secondary", label: "Secondary — junior & senior school (CBE) and 8-4-4 Forms" },
  { value: "primary", label: "Primary — Playgroup, PP1 to Grade 9 (CBE)" },
  { value: "combined", label: "Combined — every level" },
];

/**
 * A school kind as stored, or null when it is not one of the three. Capital letters and stray spaces are forgiven ("Primary " is primary);
 * nothing else is guessed, so "Mixed day" or a blank is null and the caller says so instead of quietly choosing for the school.
 */
export function parseSchoolLevel(value: unknown): Tenant["level"] | null {
  if (typeof value !== "string") return null;
  const v = value.trim().toLowerCase();
  return SCHOOL_LEVEL_OPTIONS.some((o) => o.value === v) ? (v as Tenant["level"]) : null;
}

/** Pre-selected level when adding a class — unchanged from before CBE levels existed. */
export function defaultLevelForTenant(tenantLevel: Tenant["level"]): ClassLevel {
  return tenantLevel === "primary" ? "primary" : "secondary";
}

// CBE years on one line: Playgroup = -2, PP1 = -1, PP2 = 0, Grade n = n.
function cbeIndex(level: ClassLevel, year: number): number {
  if (level === "playgroup") return year - 3;
  return level === "pre_primary" ? year - 2 : year;
}

function fromCbeIndex(i: number): { level: ClassLevel; year: number } | null {
  if (i === -2) return { level: "playgroup", year: 1 };
  if (i <= 0) return i >= -1 ? { level: "pre_primary", year: i + 2 } : null;
  if (i <= 6) return { level: "primary", year: i };
  if (i <= 9) return { level: "junior_secondary", year: i };
  if (i <= 12) return { level: "senior_school", year: i };
  return null;
}

/** The year a class moves up into, or null when its learners leave the school
 *  system (Grade 12, Form 4). Crosses levels: Playgroup → PP1, PP2 → Grade 1,
 *  Grade 6 → Grade 7, Grade 9 → Grade 10. */
export function nextYear(level: ClassLevel, year: number): { level: ClassLevel; year: number } | null {
  if (LEVELS[level].track === "844") return year < LEVELS.secondary.max ? { level, year: year + 1 } : null;
  return fromCbeIndex(cbeIndex(level, year) + 1);
}

/** The year a class's learners come from: the year-group one below, or null at the bottom of its track (Playgroup, Form 1). Crosses levels the other
 *  way round: PP1 follows Playgroup, Grade 1 follows PP2, Grade 7 follows Grade 6, Grade 10 follows Grade 9. The 8-4-4 track and the CBE track do
 *  not join: Form 1 has nothing below it, and neither does Playgroup. Whether the SCHOOL teaches that year-group is `hasYearBelow`. */
export function previousYear(level: ClassLevel, year: number): { level: ClassLevel; year: number } | null {
  if (LEVELS[level].track === "844") return year > LEVELS.secondary.min ? { level, year: year - 1 } : null;
  return fromCbeIndex(cbeIndex(level, year) - 1);
}

/** Whether a school that teaches `schoolLevels` has a year-group below this one. False for the entry year-group of a school: Playgroup, else PP1 (or
 *  Grade 1 for a school with no pre-primary), Grade 7 for a school that stops below Grade 6, Form 1 always. A school's new learners join there.
 *  Pass the levels the school RUNS (`levelsRun`), not its kind's levels, so a school with no Playgroup class keeps PP1 as its entry year. */
export function hasYearBelow(level: ClassLevel, year: number, schoolLevels: ClassLevel[] = LEVEL_ORDER): boolean {
  const below = previousYear(level, year);
  return below !== null && schoolLevels.includes(below.level);
}

/** Orders classes youngest first: Playgroup, PP1 … Grade 12, then Form 1 … Form 4. */
export function yearSortKey(level: ClassLevel, year: number): number {
  return LEVELS[level].track === "844" ? 100 + year : cbeIndex(level, year);
}

export interface YearGroup { key: string; level: ClassLevel; year: number }

export const yearGroupKey = (level: ClassLevel, year: number) => `${level}:${year}`;

/** The distinct year groups a set of classes covers, youngest first. */
export function yearGroupsOf(classes: { level: ClassLevel; form_level: number }[]): YearGroup[] {
  const byKey = new Map<string, YearGroup>();
  for (const c of classes) byKey.set(yearGroupKey(c.level, c.form_level), { key: yearGroupKey(c.level, c.form_level), level: c.level, year: c.form_level });
  return [...byKey.values()].sort((a, b) => yearSortKey(a.level, a.year) - yearSortKey(b.level, b.year));
}

/** Label for a row aimed at a year whose level may be unknown (written before levels were recorded). */
export function targetYearLabel(level: ClassLevel | null | undefined, year: number): string {
  return level ? yearLabel(level, year) : `Form ${year}`;
}

/** Whether a class offers a subject: its level (when the subject names one)
 *  and its min/max year bounds, read within that level. */
export function subjectOffered(
  subject: { level?: ClassLevel | null; min_form_level: number | null; max_form_level: number | null },
  cls: { level: ClassLevel; year: number },
): boolean {
  if (subject.level && subject.level !== cls.level) return false;
  return (subject.min_form_level == null || subject.min_form_level <= cls.year)
    && (subject.max_form_level == null || subject.max_form_level >= cls.year);
}

/**
 * Whether something aimed at a year (a fee item, a form-wide announcement, a
 * subject's range) applies to a class. A null target level is a row written
 * before levels were recorded; it keeps its old meaning — any class with that
 * form_level.
 */
export function yearMatches(
  target: { level: ClassLevel | null | undefined; year: number },
  cls: { level: ClassLevel | null | undefined; year: number },
): boolean {
  if (target.year !== cls.year) return false;
  return !target.level || !cls.level || target.level === cls.level;
}

// ---------------------------------------------------------------- pickers: Playgroup is listed under Pre-primary

/**
 * Playgroup is stored as a level of its own (one year, called "Playgroup"), but a person adding a class thinks of it as the year before PP1
 * inside Pre-primary. A picker therefore lists levels under HEADINGS: one "Pre-primary" heading whose years read Playgroup, PP1, PP2.
 * Everything that is stored or sent still uses the (level, year) pair of the choice made.
 */
const HEADING_OF: Partial<Record<ClassLevel, ClassLevel>> = { playgroup: "pre_primary" };

/** The level a level is listed under in a picker: itself, except Playgroup, which is listed under Pre-primary. */
export function levelHeading(level: ClassLevel): ClassLevel {
  return HEADING_OF[level] ?? level;
}

/** The headings to list for the levels on offer, in order, each once (Playgroup and Pre-primary make one "Pre-primary"). */
export function levelHeadings(offered: ClassLevel[]): ClassLevel[] {
  return [...new Set(offered.map(levelHeading))];
}

/** One year a person can pick under a heading. `optional`: a year most schools do not run (Playgroup), so it is neither pre-selected nor ticked for them. */
export interface YearChoice { key: string; level: ClassLevel; year: number; optional: boolean }

/** The years listed under a heading, youngest first, from the levels on offer: Pre-primary gives Playgroup, PP1, PP2. */
export function yearChoicesFor(heading: ClassLevel, offered: ClassLevel[]): YearChoice[] {
  return offered
    .filter((l) => levelHeading(l) === heading)
    .flatMap((l) => yearsFor(l).map((year) => ({ key: yearGroupKey(l, year), level: l, year, optional: OPTIONAL_LEVELS.includes(l) })))
    .sort((a, b) => yearSortKey(a.level, a.year) - yearSortKey(b.level, b.year));
}

/** The year a picker starts on: the first one that is not optional (PP1, not Playgroup), else the first. */
export function defaultYearChoice(choices: YearChoice[]): YearChoice | undefined {
  return choices.find((c) => !c.optional) ?? choices[0];
}

/** "Playgroup, PP1–PP2" or "Grade 1–6": the years under a heading, for the text of an option in a Level list. */
export function headingYearsLabel(heading: ClassLevel, offered: ClassLevel[]): string {
  return offered
    .filter((l) => levelHeading(l) === heading)
    .sort((a, b) => yearSortKey(a, LEVELS[a].min) - yearSortKey(b, LEVELS[b].min))
    .map((l) => yearRangeLabel(l, LEVELS[l].min, LEVELS[l].max))
    .join(", ");
}
