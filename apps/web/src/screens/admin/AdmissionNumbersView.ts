import { nextAdmissionNoFrom, type AdmissionNumbering } from "@figbloom/shared";

/**
 * The words of automatic admission numbers (API migration 208) on the screens: School settings (the card), the Add learner form and
 * the CSV import. Pure, so the sentences are tested without a browser.
 */

/** The Add learner form's admission number field: blank is allowed only while the school gives numbers automatically. */
export function admissionFieldHint(numbering: AdmissionNumbering | null | undefined): { auto: boolean; placeholder: string; help: string | null } {
  if (!numbering?.enabled) return { auto: false, placeholder: "e.g. 4501", help: null };
  const next = numbering.next_admission_no;
  return {
    auto: true,
    placeholder: next ? `Automatic: ${next}` : "Automatic",
    help: next
      ? `Leave it blank and the learner gets ${next}, the school's next number. Or type their own number (a transfer, an old number).`
      : "Leave it blank for the school's next number, or type their own number.",
  };
}

/** The success line after adding a learner: the number is named when the school gave it. */
export function addedLine(name: string, givenNo: string | null): string {
  return givenNo ? `${name} added, admission number ${givenNo}.` : `${name} added.`;
}

/** The import's note on the rows that got automatic numbers ("" when none did). They are given in file order. */
export function numberedNote(numbered: readonly { admissionNo: string }[]): string {
  if (numbered.length === 0) return "";
  if (numbered.length === 1) return `1 got an automatic admission number: ${numbered[0]!.admissionNo}.`;
  return `${numbered.length} got automatic admission numbers, ${numbered[0]!.admissionNo} to ${numbered[numbered.length - 1]!.admissionNo}.`;
}

/** The CSV import window's extra sentence while the school gives numbers automatically. */
export function importBlurbNote(numbering: AdmissionNumbering | null | undefined): string {
  if (!numbering?.enabled) return "";
  const next = numbering.next_admission_no;
  return ` Leave admission_no blank and the learner gets the school's next admission number${next ? ` (next: ${next})` : ""}.`;
}

/** The card's status line: what happens now when a learner is added without a number. */
export function statusLine(n: AdmissionNumbering): string {
  if (n.enabled) {
    return n.next_admission_no
      ? `On. The next learner added without a number gets ${n.next_admission_no}.`
      : "On, but no number is left in this format: change the last admission number below.";
  }
  if (n.configured && n.last_admission_no) return `Off. Turned back on, numbers carry on after ${n.last_admission_no}.`;
  return "Off. The office types every learner's admission number.";
}

/** What the roster's numbers look like, so the administrator can carry on from them ("" when they do not end in a number). */
export function rosterLine(n: AdmissionNumbering): string {
  const p = n.roster_pattern;
  if (!p) return "";
  const one = p.learners === 1;
  const who = one ? "1 learner's number" : `${p.learners} learners' numbers`;
  return p.prefix
    ? `${who} start${one ? "s" : ""} with ${p.prefix}; the highest is ${p.highest_admission_no}.`
    : `${who} ${one ? "is a plain number" : "are plain numbers"}; the highest is ${p.highest_admission_no}.`;
}

/**
 * Said while typing the example: the next number it gives, or why it cannot be used, and a warning when the school's own learners
 * already go past it (those numbers are skipped, so nothing breaks, but the school probably meant the higher one).
 */
export function examplePreview(lastAdmissionNo: string, n: AdmissionNumbering | null | undefined): { ok: boolean; line: string; warning: string | null } {
  const out = nextAdmissionNoFrom(lastAdmissionNo);
  if ("error" in out) return { ok: false, line: out.error, warning: null };
  const p = n?.roster_pattern;
  const typedNumber = Number(/(\d+)$/.exec(lastAdmissionNo.trim())?.[1] ?? "0");
  const behind = p && p.prefix.toLowerCase() === out.prefix.toLowerCase() && typedNumber < p.highest_number;
  return {
    ok: true,
    line: `The next learner gets ${out.next}.`,
    warning: behind
      ? `Your learners already go up to ${p.highest_admission_no}. Numbers already taken are skipped, but you may want to carry on from ${p.highest_admission_no}.`
      : null,
  };
}
