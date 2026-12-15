import { LEVEL_ORDER, hasYearBelow, levelsRun, nextYear, yearLabel, yearSortKey, type Pathway } from "./levels";
import type { ClassGroup, ClassLevel } from "./types";

/**
 * "Set up next year" (the follow-up to W2.15 class promotion): the parts that need no network. On the API a class belongs to ONE academic
 * year and a learner can only be promoted into a class of a LATER year, so a school makes next year's classes before it promotes anyone.
 * This proposes them from this year's classes; the screen lets the person untick and rename, and the shared API functions make them.
 *
 * What is carried over: the year-group one up (across levels: Playgroup to PP1, PP2 to Grade 1, Grade 6 to Grade 7, Grade 9 to Grade 10), the stream, the
 * pathway and the room. What is NOT: the class teacher, the subjects and their teachers, the timetable.
 *
 * A class one year-group up feeds only the years above the school's first. So the plan also proposes the SAME year-group again, for every class
 * of this year that nothing else will make next year (`NewClassProposal.purpose` "intake" or "repeat"): new learners join the entry year-group
 * (Form 1, PP1, Grade 7 of a junior school) and a learner who repeats has to find a class of their own year-group, which the Promote window's
 * Repeat looks for in next year (`repeatTargetFor`).
 */

/** The API's longest class name (`ClassBody`, apps/api/src/http/routes/academicsStructure.ts). */
export const CLASS_NAME_MAX = 64;

type SourceClass = Pick<ClassGroup, "id" | "name" | "level" | "form_level" | "pathway" | "stream" | "room">;
type MadeClassShape = Pick<ClassGroup, "name" | "level" | "form_level" | "pathway" | "stream">;

/**
 * Why a class is proposed. `above`: the year-group one up from the source (the learners who move up). `intake`: the SAME year-group as the source,
 * because no year-group below it is taught at this school, so no class feeds it and new learners join there. `repeat`: the same year-group as the
 * source, because no class feeding it is proposed or made (learners who repeat need it).
 */
export type NewClassPurpose = "above" | "intake" | "repeat";

/** A class to make in next year. `name` is the proposal; the person may change it. */
export interface NewClassProposal {
  kind: "new";
  /** Names the row inside one plan. Two rows can share a `sourceId` (the one up, and the same year-group again), so the screens key the person's
   *  ticks and names by this: the source's id for `above`, and the source's id plus ":again" for `intake` and `repeat`. */
  key: string;
  purpose: NewClassPurpose;
  sourceId: string;
  sourceName: string;
  name: string;
  level: ClassLevel;
  formLevel: number;
  pathway: Pathway | null;
  stream: string | null;
  room: string | null;
}

/** A class that next year already has for this one (same year-group and stream, or the same name): nothing to make. */
export interface AlreadyMadeClass {
  kind: "already";
  key: string;
  sourceId: string;
  sourceName: string;
  /** The name of the class that exists. */
  name: string;
  level: ClassLevel;
  formLevel: number;
  stream: string | null;
}

/**
 * A class with no class above it, so none is proposed. `top`: the last year of the school system (Grade 12, Form 4). `outside`: there is a year
 * above, but not one this school teaches (the last year of a primary school's Grade 9).
 */
export interface NoClassAbove {
  kind: "graduating";
  key: string;
  sourceId: string;
  sourceName: string;
  level: ClassLevel;
  formLevel: number;
  stream: string | null;
  reason: "top" | "outside";
  /** The year-group above, for the words ("Grade 10"), null at the top. */
  aboveLabel: string | null;
}

export type NextYearRow = NewClassProposal | AlreadyMadeClass | NoClassAbove;

const norm = (s: string | null | undefined): string => (s ?? "").trim().toLowerCase();

/** One class's identity for "is it already there": level, year-group, pathway and stream (without regard to case or spaces), never the name. */
const shapeKey = (level: ClassLevel, year: number, pathway: Pathway | null | undefined, stream: string | null | undefined): string =>
  `${level}:${year}:${pathway ?? ""}:${norm(stream)}`;

/** The name the Classes page's "Bulk add" gives a class: the year-group, then the stream ("Form 3 East", "Grade 4", "PP1 Red"). */
export function standardClassName(level: ClassLevel, formLevel: number, stream: string | null): string {
  const s = (stream ?? "").trim();
  return `${yearLabel(level, formLevel)}${s ? ` ${s}` : ""}`;
}

const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * The name of next year's class for `source`. A school that names its classes the way the Classes page does ("Form 2 East") gets "Form 3 East".
 * A school with its own pattern keeps it where the old year-group can be found in the name: a name that carries "Grade 4" becomes "Grade 5" with
 * the rest unchanged ("Grade 4 Sunflower" -> "Grade 5 Sunflower"). A name that says nothing about the year-group (and is not the standard one,
 * like "Blue Class") gets the standard name for the new year-group and the same stream.
 */
export function nextClassName(source: Pick<SourceClass, "name" | "level" | "form_level" | "stream">, above: { level: ClassLevel; year: number }): string {
  const standardNext = standardClassName(above.level, above.year, source.stream);
  const oldLabel = yearLabel(source.level, source.form_level);
  const name = source.name.trim();
  if (norm(name) === norm(standardClassName(source.level, source.form_level, source.stream))) return standardNext;
  // The old year-group as a whole word: "Grade 1" must not match inside "Grade 10" or "Grade 12".
  const found = new RegExp(`(^|[^\\p{L}\\p{N}])${escapeRegExp(oldLabel)}(?![\\p{L}\\p{N}])`, "iu").exec(name);
  if (!found) return standardNext;
  const start = found.index + found[1]!.length;
  return `${name.slice(0, start)}${yearLabel(above.level, above.year)}${name.slice(start + oldLabel.length)}`;
}

/**
 * What to propose for next year, youngest year-group first. `sources` are this year's ACTIVE classes, `made` the ACTIVE classes next year already
 * has (read from the API, never guessed), `schoolLevels` the levels the school's kind teaches (an optional level, Playgroup, counts as taught for
 * the entry-year question below only when the school really has a class at it: `levelsRun`). Each class of this year gets a row for the year-group
 * ABOVE it, and then, only where nothing else makes it, a second row for its OWN year-group again.
 *  - The year above is `nextYear(level, form_level)`. None (the top of the school): "graduating", no class proposed.
 *  - The year above is a level the school does not teach: also no class proposed ("outside").
 *  - A class next year with the same year-group, pathway and stream, or the same name: "already", not proposed again.
 *  - Otherwise "new" (purpose "above"): the same stream, pathway and room, the class teacher NOT copied, and a name from `nextClassName`.
 *  - The same year-group again (purpose "intake" when the school teaches no year-group below it, else "repeat"), unless next year already has a
 *    class with this level, year-group, pathway and stream, or another row of this plan makes exactly that class (the usual case: the class one
 *    year-group below feeds it, so only the entry year-group, and a stream or pathway with no counterpart below, get one). Two classes of this
 *    year with the same shape share one row. No "already" row is shown for these: a class that is there is simply not proposed.
 * Run again after some classes were made, the same function proposes only the ones still missing.
 */
export function planNextYear(sources: SourceClass[], made: MadeClassShape[], schoolLevels: ClassLevel[] = LEVEL_ORDER): NextYearRow[] {
  // Which year-group is the school's ENTRY year (where new learners join) depends on what the school RUNS, not on what its kind allows: a primary
  // school with no Playgroup class still takes its new learners into PP1.
  const run = levelsRun(schoolLevels, [...sources, ...made]);
  const ordered = [...sources].sort((a, b) => yearSortKey(a.level, a.form_level) - yearSortKey(b.level, b.form_level) || a.name.localeCompare(b.name));
  const oneUp = ordered.map((c): NextYearRow => {
    const base = { key: c.id, sourceId: c.id, sourceName: c.name };
    const above = nextYear(c.level, c.form_level);
    if (!above) return { ...base, kind: "graduating", level: c.level, formLevel: c.form_level, stream: c.stream, reason: "top", aboveLabel: null };
    if (!schoolLevels.includes(above.level)) {
      return { ...base, kind: "graduating", level: c.level, formLevel: c.form_level, stream: c.stream, reason: "outside", aboveLabel: yearLabel(above.level, above.year) };
    }
    const name = nextClassName(c, above);
    const pathway = c.pathway ?? null;
    const existing = made.find((m) => (
      (m.level === above.level && m.form_level === above.year && (m.pathway ?? null) === pathway && norm(m.stream) === norm(c.stream)) || norm(m.name) === norm(name)
    ));
    if (existing) return { ...base, kind: "already", name: existing.name, level: above.level, formLevel: above.year, stream: c.stream };
    return { ...base, kind: "new", purpose: "above", name, level: above.level, formLevel: above.year, pathway, stream: c.stream, room: c.room?.trim() ? c.room.trim() : null };
  });

  // What next year will have once the rows above are made: what it has, and the classes the "new" rows above make.
  const covered = new Set(made.map((m) => shapeKey(m.level, m.form_level, m.pathway, m.stream)));
  for (const r of oneUp) if (r.kind === "new") covered.add(shapeKey(r.level, r.formLevel, r.pathway, r.stream));

  const rows: NextYearRow[] = [];
  ordered.forEach((c, i) => {
    rows.push(oneUp[i]!);
    const pathway = c.pathway ?? null;
    const shape = shapeKey(c.level, c.form_level, pathway, c.stream);
    if (covered.has(shape)) return;
    covered.add(shape);
    rows.push({
      kind: "new", key: `${c.id}:again`, purpose: hasYearBelow(c.level, c.form_level, run) ? "repeat" : "intake",
      sourceId: c.id, sourceName: c.name, name: nextClassName(c, { level: c.level, year: c.form_level }),
      level: c.level, formLevel: c.form_level, pathway, stream: c.stream, room: c.room?.trim() ? c.room.trim() : null,
    });
  });
  return rows;
}

/** What the person did to a proposed row (by `NextYearRow.key`): a new name, and whether it is ticked. */
export interface NextYearChoice { name: string; checked: boolean }

/**
 * The sentence for each ticked class that cannot be made as it stands, by row key: blank, too long, taken by a class next year
 * already has (`takenNames`: every active class of that year, not only the "already" rows), or named like another ticked row. A row with
 * no sentence is fine. The API refuses a name used twice in the year, so this says it before anything is made.
 */
export function nextYearNameProblems(rows: NextYearRow[], choices: Map<string, NextYearChoice>, takenNames: string[], yearLabelText: string): Map<string, string> {
  const taken = new Set(takenNames.map(norm));
  const problems = new Map<string, string>();
  const seen = new Map<string, string>();
  for (const r of rows) {
    if (r.kind !== "new") continue;
    const choice = choices.get(r.key) ?? { name: r.name, checked: true };
    if (!choice.checked) continue;
    const name = choice.name.trim();
    if (!name) { problems.set(r.key, "Give the class a name."); continue; }
    if (name.length > CLASS_NAME_MAX) { problems.set(r.key, `Keep the name to ${CLASS_NAME_MAX} characters or fewer.`); continue; }
    if (taken.has(norm(name))) { problems.set(r.key, `${yearLabelText} already has a class called ${name}.`); continue; }
    if (seen.has(norm(name))) { problems.set(r.key, `Another class below is also called ${name}. Change one of the names.`); continue; }
    seen.set(norm(name), r.key);
  }
  return problems;
}

/** The classes to make: the ticked "new" rows with the names as edited, in the order shown. */
export function classesToMake(rows: NextYearRow[], choices: Map<string, NextYearChoice>): NewClassProposal[] {
  const out: NewClassProposal[] = [];
  for (const r of rows) {
    if (r.kind !== "new") continue;
    const choice = choices.get(r.key) ?? { name: r.name, checked: true };
    if (choice.checked) out.push({ ...r, name: choice.name.trim() });
  }
  return out;
}
