import type { ReportColumn, ReportGroup, ReportSpec } from "../../lib/reportOutput";

/**
 * Class lists: a numbered list of the learners in a class, or one list per class. It lists what the People screen already shows an administrator
 * for each learner (admission number, name, gender, day or boarder) and nothing more: no date of birth, no guardian or contact details, no fee
 * status, no login. A learner is in the class the People screen shows them in (their active class this year). Pure, so it is tested without a
 * browser (ClassListReportView.test.ts); the page (ClassListReport.tsx) only loads the roster and hands it here.
 */

/** The part of a People roster learner a class list reads. */
export interface ClassListLearner {
  id: string;
  admission_no: string;
  full_name: string;
  class_id: string | null;
  gender: "male" | "female" | null;
  boarding: boolean;
}

export interface ClassListClass { id: string; name: string }

export interface ClassListRow {
  admissionNo: string;
  name: string;
  /** "Male", "Female", or "Not set" (a record that has no gender). */
  gender: string;
  /** "Day" or "Boarder". */
  residence: string;
}

/** The choices of the class picker besides a class: every class, and the learners who have no class. */
export const ALL_CLASSES = "all";
export const NO_CLASS = "none";
export const NO_CLASS_HEADING = "No class";

export const genderLabel = (g: "male" | "female" | null): string => (g === "male" ? "Male" : g === "female" ? "Female" : "Not set");
export const residenceLabel = (boarding: boolean): string => (boarding ? "Boarder" : "Day");

/** Names in reading order, then admission numbers (numbers as numbers: "9" before "10"). */
export function compareLearners(a: Pick<ClassListLearner, "full_name" | "admission_no">, b: Pick<ClassListLearner, "full_name" | "admission_no">): number {
  return (
    a.full_name.trim().toLowerCase().localeCompare(b.full_name.trim().toLowerCase()) ||
    a.admission_no.localeCompare(b.admission_no, undefined, { numeric: true })
  );
}

export function classListRow(l: ClassListLearner): ClassListRow {
  return { admissionNo: l.admission_no, name: l.full_name.trim(), gender: genderLabel(l.gender), residence: residenceLabel(l.boarding) };
}

/** "32 learners" / "1 learner". */
export const learnersText = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "learner" : "learners"}`;

/** "15 male · 17 female" (and "· 2 not set" when some have no gender). */
export function genderCountText(rows: readonly Pick<ClassListRow, "gender">[]): string {
  const count = (g: string) => rows.filter((r) => r.gender === g).length;
  const parts = [`${count("Male")} male`, `${count("Female")} female`];
  const unset = count("Not set");
  if (unset > 0) parts.push(`${unset} not set`);
  return parts.join(" · ");
}

const COLUMNS: ReportColumn<ClassListRow>[] = [
  { key: "adm", header: "Admission no", text: (r) => r.admissionNo },
  { key: "name", header: "Learner", text: (r) => r.name },
  { key: "gender", header: "Gender", text: (r) => r.gender },
  { key: "residence", header: "Residence", text: (r) => r.residence },
];

function group(heading: string, learners: readonly ClassListLearner[]): ReportGroup<ClassListRow> {
  const rows = [...learners].sort(compareLearners).map(classListRow);
  return {
    heading,
    rows,
    // one closing line: the count under the name column, the gender split under the gender column
    totals: rows.length === 0 ? undefined : ["", learnersText(rows.length), genderCountText(rows), ""],
  };
}

export interface ClassListInput {
  /** The school's classes in the order they are shown (youngest year first). */
  classes: readonly ClassListClass[];
  /** The learners on the roll. */
  learners: readonly ClassListLearner[];
  /** ALL_CLASSES, NO_CLASS, or a class id. */
  pick: string;
}

/** The learners whose class is not one of the school's classes (none yet, or one the reader may not see). */
export function learnersWithoutClass(classes: readonly ClassListClass[], learners: readonly ClassListLearner[]): ClassListLearner[] {
  const known = new Set(classes.map((c) => c.id));
  return learners.filter((l) => l.class_id === null || !known.has(l.class_id));
}

/**
 * The report for the pick: one class (an empty one gives an empty list, which the page words), the learners with no class, or every class with
 * learners in it, one group each (the printed sheet starts each on a new page).
 */
export function classListSpec({ classes, learners, pick }: ClassListInput): ReportSpec<ClassListRow> {
  const base = { title: "Class list", columns: COLUMNS, rowNoun: ["learner", "learners"] as const };
  const note = "Learners on the roll with the class they are in this year. Archived learners are not listed.";
  if (pick === NO_CLASS) {
    const g = group(NO_CLASS_HEADING, learnersWithoutClass(classes, learners));
    return { ...base, subtitle: `${NO_CLASS_HEADING} · ${learnersText(g.rows.length)}`, groups: [g], note };
  }
  if (pick !== ALL_CLASSES) {
    const cls = classes.find((c) => c.id === pick);
    if (!cls) return { ...base, groups: [], note };
    const g = group(cls.name, learners.filter((l) => l.class_id === cls.id));
    return { ...base, subtitle: `${cls.name} · ${learnersText(g.rows.length)}`, groups: [g], note };
  }
  const groups = classes.map((c) => group(c.name, learners.filter((l) => l.class_id === c.id))).filter((g) => g.rows.length > 0);
  const loose = learnersWithoutClass(classes, learners);
  if (loose.length > 0) groups.push(group(NO_CLASS_HEADING, loose));
  const total = groups.reduce((n, g) => n + g.rows.length, 0);
  return { ...base, subtitle: `All classes · ${learnersText(total)}`, groups, note };
}
