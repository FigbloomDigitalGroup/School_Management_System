import type { GuardianImportPreview, GuardianImportResult, GuardianImportRow } from "@figbloom/shared";

/**
 * The words of the guardian import dialog, apart from the dialog so they can be tested. Everything here describes what the API's
 * check (`POST .../imports/guardians/preview`) found; nothing is decided on this side.
 */

const plural = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** The badge on a row of the checked file. */
export function outcomeBadge(outcome: GuardianImportRow["outcome"]): { label: string; tone: "ok" | "info" | "muted" } {
  switch (outcome) {
    case "create": return { label: "New guardian", tone: "ok" };
    case "link_new": return { label: "Same guardian, another learner", tone: "ok" };
    case "link_existing": return { label: "Guardian on file", tone: "info" };
    case "already_linked": return { label: "Already linked", tone: "muted" };
  }
}

/** What an import of this file would do, a sentence for each thing that is not zero. */
export function planLines(p: GuardianImportPreview): string[] {
  const s = p.summary;
  const lines: string[] = [];
  if (s.guardians_to_create > 0) lines.push(`${plural(s.guardians_to_create, "new guardian", "new guardians")} will be added.`);
  if (s.links_to_create > 0) lines.push(`${plural(s.links_to_create, "link", "links")} between guardians and learners will be made.`);
  if (s.existing_guardians_linked > 0) {
    lines.push(`${plural(s.existing_guardians_linked, "guardian already on file gets", "guardians already on file get")} another learner; their details are not changed.`);
  }
  if (s.already_linked > 0) {
    lines.push(`${plural(s.already_linked, "row is", "rows are")} already there and left as ${s.already_linked === 1 ? "it is" : "they are"}.`);
  }
  return lines;
}

/** Things to know that do not stop the import. */
export function noticeLines(p: GuardianImportPreview): string[] {
  const s = p.summary;
  const lines: string[] = [];
  if (s.without_email > 0) {
    lines.push(`${plural(s.without_email, "new guardian has", "new guardians have")} no e-mail address, so cannot be invited by e-mail.`);
  }
  if (s.without_any_contact > 0) {
    lines.push(`${plural(s.without_any_contact, "new guardian has", "new guardians have")} neither an e-mail address nor a phone number.`);
  }
  return lines;
}

/** "N of M rows ready", and what is left to fix. */
export function readyLine(p: GuardianImportPreview): string {
  const rows = plural(p.row_count, "row", "rows");
  if (p.error_count === 0) return `All ${rows} ready to import.`;
  return `${p.valid_count.toLocaleString()} of ${rows} ready · ${p.error_count.toLocaleString()} need fixing (fix the file and choose it again; nothing is imported until every row is right).`;
}

/** The note under a long list of problems: the API lists the first ones only. */
export function errorsNote(p: GuardianImportPreview): string | null {
  if (!p.errors_truncated && p.errors.length >= p.error_count) return null;
  return `Showing the first ${p.errors.length.toLocaleString()} of ${p.error_count.toLocaleString()} problems.`;
}

/** The import button is on only for a file with no problems that has something to add. */
export function canImport(p: GuardianImportPreview | null): boolean {
  return !!p && p.error_count === 0 && p.summary.links_to_create > 0;
}

/** What to say when there is nothing to do. */
export function nothingToAdd(p: GuardianImportPreview): string | null {
  if (p.error_count > 0 || p.summary.links_to_create > 0) return null;
  return "Every row is already there: there is nothing to add.";
}

/** The toast after an import. */
export function resultMessage(r: GuardianImportResult): string {
  if (r.replayed) return "This file was already imported.";
  const guardians = r.guardians_created > 0 ? `${plural(r.guardians_created, "new guardian", "new guardians")} and ` : "";
  return `Imported ${guardians}${plural(r.links_created, "link", "links")} to learners.`;
}
