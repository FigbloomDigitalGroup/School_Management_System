import { LEARNER_UPDATES_COLUMNS, LEARNER_UPDATES_MAX_CHANGES, type LearnerUpdatesGroup, type LearnerUpdatesImportPreview, type LearnerUpdatesImportResult } from "@figbloom/shared";
import type { OldFileKind } from "../../lib/oldSystem/oldSystemFiles";

/**
 * The words of the "Update learners from CSV" and "Import bus riders" dialog, apart from the dialog so they can be tested. Everything
 * here describes what the API's check (`POST .../imports/learner-updates/preview`) found; nothing is decided on this side. Which rows
 * are right, what is a change and what is only a notice is the API's (apps/api/docs/LEARNER-UPDATES-CSV-IMPORT.md). The one thing the
 * dialog looks at itself is the file's header: one of the old system's own exports is pointed to Import from the old system instead of
 * being checked, and a refused column is said in plain words.
 */

/** "all" is the People page's import of any learner information; "bus" is the Fleet page's, which offers only the bus columns. */
export type LearnerUpdatesMode = "all" | "bus";

type Counts = LearnerUpdatesImportPreview["summary"];
type Line = LearnerUpdatesImportPreview["errors"][number];

const plural = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** The limits of one file, as the dialogs say them (the number of changes is the shared client's, which is the API's). */
const LIMITS = `at most 1,000 rows and ${LEARNER_UPDATES_MAX_CHANGES.toLocaleString()} changes per file`;

interface ModeText {
  eyebrow: string;
  title: string;
  blurb: string;
  templateFile: string;
  /** Said on the button before there is anything to apply. */
  idleApply: string;
  rules: string[];
}

const MODE: Record<LearnerUpdatesMode, ModeText> = {
  all: {
    eyebrow: "Students",
    title: "Update learners from CSV",
    blurb: "Change what the school knows about learners who are already on the roster: their details, class, bus route and stop, activities and boarding house. One row is one learner, found by admission number. The file is checked first; nothing is changed until every row is right.",
    templateFile: "learner-updates-template.csv",
    idleApply: "Update learners",
    rules: [
      "admission_no is required, plus the columns you want to fill in (download the template to see them all). Leave a cell blank to leave that detail as it is: nothing is ever cleared.",
      "The learners must already be in the school. To add new learners, use Import from CSV.",
      "Routes, stops, classes, activities and houses must already exist, spelled as on their screens. The import never makes one.",
      "A class and a boarding house are given only to a learner who has none; a learner who already has one is left as they are, and the check says so.",
      "Activities are only added, never removed.",
      "Boarders are not put on a bus.",
      "Health information is not imported.",
      `There can be ${LIMITS} (a change is a learner's details, a class place, a bus assignment, each activity added, or a bed). A bigger file is refused: split it, for example one file per class.`,
    ],
  },
  bus: {
    eyebrow: "Fleet",
    title: "Import bus riders",
    blurb: "Put learners who are already on the roster on a bus route and stop. One row is one learner, found by admission number. The file is checked first; nothing is changed until every row is right.",
    templateFile: "bus-riders-template.csv",
    idleApply: "Import bus riders",
    rules: [
      "Columns: admission_no, route, stop and trip (two way or one way; blank keeps the rider's trip, and a new rider is two way). A route needs its stop, and a stop its route. Leave a cell blank to leave it as it is.",
      "The learners must already be in the school. To add new learners, use Import from CSV on the People page.",
      "The route and stop must already exist, spelled as on this page. The import never makes one.",
      "Boarders are not put on a bus.",
      "A stop with no fare band can't be billed transport: set its band under Transport prices.",
      `There can be ${LIMITS} (each rider put on a bus is one change). A bigger file is refused: split it, for example one file per route.`,
    ],
  },
};

/** The title, blurb, template file name and rules of a mode. */
export function modeText(mode: LearnerUpdatesMode): ModeText {
  return MODE[mode];
}

/** What the columns of a group are called in a sentence about the file. */
const GROUP_LABEL: Record<LearnerUpdatesGroup, string> = {
  details: "learner details",
  class: "class",
  bus: "bus",
  activities: "activities",
  house: "boarding house",
};

const list = (items: string[]) => (items.length <= 1 ? items.join("") : `${items.slice(0, -1).join(", ")} and ${items[items.length - 1]}`);

/** What the file has columns for, in the order of the groups. */
export function groupsLine(p: LearnerUpdatesImportPreview): string {
  const order: LearnerUpdatesGroup[] = ["details", "class", "bus", "activities", "house"];
  const has = order.filter((g) => p.groups.includes(g)).map((g) => GROUP_LABEL[g]);
  return has.length === 0 ? "The file has no columns to update." : `The file has columns for ${list(has)}.`;
}

/** In the bus dialog: the file also has columns the bus page does not ask for. They are applied (and shown in the summary), not ignored. */
export function otherGroupsNote(mode: LearnerUpdatesMode, p: LearnerUpdatesImportPreview): string | null {
  if (mode !== "bus") return null;
  const others = p.groups.filter((g) => g !== "bus");
  if (others.length === 0) return null;
  return `This file also has columns for ${list(others.map((g) => GROUP_LABEL[g]))}. Those are updated too, as the list below says.`;
}

/** What an import of the counts would change, a short phrase for each thing that is not zero ("12 learners' details", "30 put on a bus"). */
export function summaryLines(s: Counts | LearnerUpdatesImportResult): string[] {
  const lines: string[] = [];
  if (s.details_changed > 0) lines.push(`${s.details_changed.toLocaleString()} ${s.details_changed === 1 ? "learner's" : "learners'"} details`);
  if (s.class_placed > 0) lines.push(`${s.class_placed.toLocaleString()} placed in a class`);
  if (s.bus_set > 0) lines.push(`${s.bus_set.toLocaleString()} put on a bus`);
  if (s.activities_added > 0) lines.push(`${plural(s.activities_added, "activity place", "activity places")}`);
  if (s.houses_allocated > 0) lines.push(`${s.houses_allocated.toLocaleString()} given a bed`);
  return lines;
}

/** "N of M rows ready", and what is left to fix. */
export function readyLine(p: LearnerUpdatesImportPreview): string {
  const rows = plural(p.row_count, "row", "rows");
  if (p.error_count === 0) return `All ${rows} ready to import.`;
  return `${p.valid_count.toLocaleString()} of ${rows} ready · ${p.error_count.toLocaleString()} need fixing (fix the file and choose it again; nothing is changed until every row is right).`;
}

/** The headline of a file that can be imported: how many learners change, and how many rows change nothing. */
export function changesLine(p: LearnerUpdatesImportPreview): string | null {
  const s = p.summary;
  if (p.error_count > 0 || s.learners_changed === 0) return null;
  const same = s.unchanged_rows > 0 ? ` ${plural(s.unchanged_rows, "row has", "rows have")} nothing to change.` : "";
  return `${plural(s.learners_changed, "learner", "learners")} will be updated.${same}`;
}

/** One problem or notice as a line: "Line 7: ...", and "Whole file: ..." for line 0 (a note about the file, not a row). */
export function messageLine(m: Line): string {
  return m.line === 0 ? `Whole file: ${m.message}` : `Line ${m.line}: ${m.message}`;
}

/** The problems, one line each. */
export function errorLines(p: LearnerUpdatesImportPreview): string[] {
  return p.errors.map(messageLine);
}

/** Things to know that do not stop the import, one line each. */
export function noticeLines(p: LearnerUpdatesImportPreview): string[] {
  return p.notices.map(messageLine);
}

/** The note under a long list of problems: the API lists the first ones only. */
export function errorsNote(p: LearnerUpdatesImportPreview): string | null {
  if (!p.errors_truncated && p.errors.length >= p.error_count) return null;
  return `Showing the first ${p.errors.length.toLocaleString()} of ${p.error_count.toLocaleString()} problems.`;
}

/** The note under a long list of notices (the API does not say how many there are in all). */
export function noticesNote(p: LearnerUpdatesImportPreview): string | null {
  if (!p.notices_truncated) return null;
  return `Showing the first ${p.notices.length.toLocaleString()} notices; there are more.`;
}

/** The note under the first rows: the API sends the first 20 learners that change. */
export function sampleNote(p: LearnerUpdatesImportPreview): string | null {
  if (p.summary.learners_changed <= p.sample.length) return null;
  return `The first ${p.sample.length.toLocaleString()} of ${p.summary.learners_changed.toLocaleString()} learners that change are shown.`;
}

/** The apply button is on only for a file with no problems that changes something. */
export function canImport(p: LearnerUpdatesImportPreview | null): boolean {
  return !!p && p.error_count === 0 && p.summary.learners_changed > 0;
}

/** What to say when the file is right but there is nothing to do. */
export function nothingToChange(p: LearnerUpdatesImportPreview): string | null {
  if (p.error_count > 0 || p.summary.learners_changed > 0) return null;
  return "Every row is already as the file says: there is nothing to change.";
}

/** The text of the apply button. */
export function applyLabel(mode: LearnerUpdatesMode, p: LearnerUpdatesImportPreview | null, working: boolean): string {
  if (working) return mode === "bus" ? "Importing…" : "Updating…";
  if (!p || !canImport(p)) return MODE[mode].idleApply;
  // A bus file with other columns too changes more than riders, so it is named as an update of learners.
  if (mode === "bus" && p.groups.every((g) => g === "bus")) return `Import ${plural(p.summary.bus_set, "bus rider", "bus riders")}`;
  return `Update ${plural(p.summary.learners_changed, "learner", "learners")}`;
}

/** Said while a file is being applied: a big one can take a while, and the page must not be closed. */
export const APPLYING_NOTE = "Working. A big file can take up to two minutes; please keep this window open.";

/** What to show when applying failed: a 409 means the school moved on since the check (or the check expired), so the check is useless. */
export function applyFailureText(mode: LearnerUpdatesMode, status: number | null, message: string): string {
  if (status === 409) {
    return "The school's records changed since the file was checked (or the check ran out), so nothing was updated. Choose the file again to check it again.";
  }
  return `${mode === "bus" ? "Import" : "Update"} failed: ${message}`;
}

// ---------------------------------------------------------------- a file this import cannot read as it is

/** Every column the import reads: admission_no and each group's (the shared client's list, which is the API's). */
const KNOWN_COLUMNS: ReadonlySet<string> = new Set(["admission_no", ...Object.values(LEARNER_UPDATES_COLUMNS).flat()]);

/** The most column names said in one sentence; the rest are counted. */
const MAX_NAMED_COLUMNS = 8;

/**
 * The API refuses a file with a column it does not read, naming only the first, in lower case ("Unsupported CSV header column: student
 * name"). This says it in plain words, with every such column of the file as the file spells it, so they can all be deleted at once.
 * `header` is the file's first row; any other message comes back as it is.
 */
export function unknownColumnsText(mode: LearnerUpdatesMode, header: readonly string[], message: string): string {
  const m = /^Unsupported CSV header column: (.+?)(?: \((.+)\))?$/.exec(message.trim());
  if (!m) return message;
  const fromFile = header.map((h) => h.replace(/^\uFEFF/, "").trim()).filter((h) => h !== "" && !KNOWN_COLUMNS.has(h.toLowerCase()));
  const unknown = fromFile.length > 0 ? fromFile : [m[1]!];
  const named = unknown.slice(0, MAX_NAMED_COLUMNS).map((c) => `"${c}"`);
  if (unknown.length > MAX_NAMED_COLUMNS) named.push(`${(unknown.length - MAX_NAMED_COLUMNS).toLocaleString()} more`);
  const one = unknown.length === 1;
  const which = `This file has ${one ? "a column" : "columns"} this import doesn't read: ${list(named)}.`;
  const health = m[2] && /health/i.test(m[2]) ? " Health information is not imported." : "";
  const reads = mode === "bus"
    ? " It reads admission_no, route, stop and trip (the template has them)."
    : " Download the template to see the columns it reads.";
  return `${which}${health}${reads} Delete the other ${one ? "column" : "columns"} and choose the file again. Nothing was changed.`;
}

/** What each of the old system's exports holds that Import from the old system brings in, when it is chosen here instead. */
const OLD_FILE_TEXT: Record<OldFileKind, string> = {
  transport:
    "This is the old system's transport report. Its \"Route / Stage\" is a fare stage (a list of areas), not one of the school's routes and stops, so it can't be imported here as it is. Import from the old system reads it as it is: you match each stage to a route and stop once, and its riders are put on the bus.",
  students:
    "This is the old system's students and parents list, which can't be imported here as it is. Import from the old system reads it as it is: it adds the learners who are not in yet, their parents and guardians, and details such as religion and date of birth.",
  ledger:
    "This is the old system's invoice ledger, which can't be imported here. Import from the old system reads it as it is: the activities and bus charges on it, and (with the students and parents list) the balances owed from before this term.",
};

/**
 * A file that is one of the old system's own exports (recognised by its header, lib/oldSystem/oldSystemFiles.ts) is not sent to the check:
 * the dialog says what it is and where it is read. `canOpen`: the person may open Import from the old system (it is a People page).
 */
export function oldSystemFileText(kind: OldFileKind, canOpen: boolean): string {
  const where = canOpen
    ? " Nothing was changed."
    : " Nothing was changed. Import from the old system is on the People page: ask an administrator who can open People.";
  return `${OLD_FILE_TEXT[kind]}${where}`;
}

/** The toast after an import. */
export function resultMessage(r: LearnerUpdatesImportResult): string {
  if (r.replayed) return "This file was already imported.";
  if (r.learners_changed === 0) return "Nothing needed changing.";
  const parts = summaryLines(r);
  return `Updated ${plural(r.learners_changed, "learner", "learners")}${parts.length > 0 ? `: ${parts.join(", ")}` : ""}.`;
}
