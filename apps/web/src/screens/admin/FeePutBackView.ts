import { FEE_REMOVAL_MAX_LINES, type ApiFeeRemovalLine, type ApiFeeRemovalPreview, type ApiFeeRestoreRun } from "@figbloom/shared";
import { lineState } from "./FeeRemovalView";

/**
 * The logic of the "Put a fee back" window (FeePutBack.tsx), free of React so it can be tested on its own. It reads the same preview as
 * "Take a fee off" (`GET /terms/{termId}/fee-removal-preview`, migration 205): the lines with `blocked: "removed"` are the ones taken off now,
 * and only those are listed and can be ticked. The window groups, ticks, orders and words them; the server (`POST .../fee-restorations`,
 * migration 210) decides again. Amounts are minor units (cents).
 */

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;
const words = (text: string) => text.trim().replace(/\s+/g, " ");

/** One fee the school can choose: every fee of that name under the same heading (a school has one fee per year group, with the same name). */
export interface FeePutBackChoice {
  /** Name and heading, trimmed and lower-cased: what makes two fees one choice (as in Take a fee off). */
  key: string;
  name: string;
  /** The fee's heading on the fee sheet; null = no heading ("Other"). */
  heading: string | null;
  /** Every fee of the group: the preview of the choice asks for all of them. */
  feeIds: string[];
  /** Lines taken off now, across the group. */
  takenOff: number;
  yearGroups: number;
  /** Optional now in every fee of the group (billed only to the learners who chose it). */
  optional: boolean;
}

/** The fees to choose from: the preview's fees grouped by name and heading, in the server's order, keeping only those with a line taken off now. */
export function putBackChoices(preview: Pick<ApiFeeRemovalPreview, "fees">): FeePutBackChoice[] {
  const groups = new Map<string, FeePutBackChoice>();
  for (const f of preview.fees) {
    const key = `${words(f.name).toLowerCase()}|${words(f.category_name ?? "").toLowerCase()}`;
    const g = groups.get(key);
    if (g) {
      g.feeIds.push(f.fee_id);
      g.takenOff += f.removed;
      g.yearGroups += 1;
      g.optional = g.optional && f.optional;
    } else {
      groups.set(key, { key, name: words(f.name), heading: f.category_name, feeIds: [f.fee_id], takenOff: f.removed, yearGroups: 1, optional: f.optional });
    }
  }
  return [...groups.values()].filter((c) => c.takenOff > 0);
}

/** What the choice's line says under its name. */
export function choiceDetail(c: Pick<FeePutBackChoice, "takenOff" | "yearGroups" | "optional">): string {
  const parts = [`Taken off ${plural(c.takenOff, "invoice")}`];
  if (c.optional) parts.push("Optional");
  if (c.yearGroups > 1) parts.push(`${c.yearGroups.toLocaleString("en-US")} year groups`);
  return parts.join(" · ");
}

/** A line can be put back only while it is taken off. */
export const isTakenOff = (line: Pick<ApiFeeRemovalLine, "blocked">): boolean => line.blocked === "removed";

/** The lines the window lists: those taken off now, in the server's order (by year group and class, then learner). */
export function takenOffLines<L extends Pick<ApiFeeRemovalLine, "blocked">>(lines: readonly L[]): L[] {
  return lines.filter(isTakenOff);
}

/** What is ticked at first: every line taken off (the usual case is a fee taken off by mistake, going back on everyone). */
export function defaultTicks(lines: readonly Pick<ApiFeeRemovalLine, "line_id" | "blocked">[]): Set<string> {
  return new Set(takenOffLines(lines).map((l) => l.line_id));
}

/** A tick list's next state: the line ticked or unticked. A new Set, so React sees the change. A line not taken off is never ticked. */
export function toggled(ticked: ReadonlySet<string>, lines: readonly Pick<ApiFeeRemovalLine, "line_id" | "blocked">[], lineId: string, on: boolean): Set<string> {
  const next = new Set(ticked);
  const line = lines.find((l) => l.line_id === lineId);
  if (on && line && isTakenOff(line)) next.add(lineId);
  else next.delete(lineId);
  return next;
}

/** The ticked lines as the request sends them: only lines still listed and still taken off, in the listed order. */
export function tickedIds(lines: readonly Pick<ApiFeeRemovalLine, "line_id" | "blocked">[], ticked: ReadonlySet<string>): string[] {
  return lines.filter((l) => isTakenOff(l) && ticked.has(l.line_id)).map((l) => l.line_id);
}

/** What the ticks come to: lines, the invoices they are on, their amounts, and how many of those learners did not choose the fee. */
export function tickedSummary(
  lines: readonly Pick<ApiFeeRemovalLine, "line_id" | "invoice_id" | "amount_minor" | "blocked" | "chose">[], ticked: ReadonlySet<string>,
): { lines: number; invoices: number; totalMinor: number; notChosen: number } {
  const on = lines.filter((l) => isTakenOff(l) && ticked.has(l.line_id));
  return {
    lines: on.length,
    invoices: new Set(on.map((l) => l.invoice_id)).size,
    totalMinor: on.reduce((n, l) => n + l.amount_minor, 0),
    notChosen: on.filter((l) => !l.chose).length,
  };
}

/** One row of the table: who, which class, how much, and when and why it was taken off. */
export interface FeePutBackRow {
  key: string;
  name: string;
  admissionNo: string;
  className: string;
  amountMinor: number;
  state: string | null;
  chose: boolean;
}

export function lineRows(lines: readonly ApiFeeRemovalLine[], money: (minor: number) => string): FeePutBackRow[] {
  return takenOffLines(lines).map((l) => ({
    key: l.line_id,
    name: l.full_name,
    admissionNo: l.admission_no,
    className: l.class_name ?? "No class",
    amountMinor: l.amount_minor,
    state: lineState(l, money),
    chose: l.chose,
  }));
}

/** The button: what pressing it puts back. */
export function putBackButtonLabel(lines: number, totalMinor: number, saving: boolean, money: (minor: number) => string): string {
  if (saving) return "Putting back…";
  if (lines === 0) return "Put back fees";
  return `Put back ${plural(lines, "fee")} · ${money(totalMinor)}`;
}

/** The question asked before the run. */
export function confirmWords(feeName: string, invoices: number, totalMinor: number, money: (minor: number) => string): { title: string; body: string } {
  return {
    title: `Put ${feeName} back on ${plural(invoices, "invoice")}?`,
    body: `${money(totalMinor)} is added to what families owe. If you already billed it again another way (a charge or a custom fee), cancel that first so it is not billed twice.`,
  };
}

const NOT_PUT_BACK: Record<ApiFeeRestoreRun["skipped"][number]["why"], string> = {
  not_removed: "not taken off any more",
  voided: "on invoices that were voided meanwhile",
};

/** The lines the run did not put back, by why, in one sentence. Null when it put back every one. */
export function skippedSentence(skipped: ApiFeeRestoreRun["skipped"]): string | null {
  if (skipped.length === 0) return null;
  const parts = (Object.keys(NOT_PUT_BACK) as Array<keyof typeof NOT_PUT_BACK>)
    .map((why) => ({ why, n: skipped.filter((s) => s.why === why).length }))
    .filter((p) => p.n > 0)
    .map((p) => `${p.n.toLocaleString("en-US")} ${NOT_PUT_BACK[p.why]}`);
  return `Not put back: ${parts.join("; ")}.`;
}

/** The toast after a run. */
export function doneMessage(run: Pick<ApiFeeRestoreRun, "invoices_changed" | "lines_restored" | "total_minor" | "skipped">, feeName: string, money: (minor: number) => string): string {
  const left = skippedSentence(run.skipped);
  if (run.lines_restored === 0) return ["Nothing was put back.", left].filter((s): s is string => s !== null).join(" ");
  return [`Put ${feeName} back on ${plural(run.invoices_changed, "invoice")} (${money(run.total_minor)}).`, left].filter((s): s is string => s !== null).join(" ");
}

/** What to tell the office about the chosen fee and the ticks. */
export function putBackNotes(
  choice: Pick<FeePutBackChoice, "name" | "optional">, preview: Pick<ApiFeeRemovalPreview, "lines_cut">, notChosenTicked: number,
): string[] {
  const notes: string[] = [];
  if (choice.optional && notChosenTicked > 0) {
    notes.push(
      `${choice.name} is optional and ${plural(notChosenTicked, "ticked learner")} did not choose it. It goes back on this term's invoices only: to bill them next term too, tick them in Optional fees.`,
    );
  }
  if (preview.lines_cut) notes.push(`Only the first ${FEE_REMOVAL_MAX_LINES.toLocaleString("en-US")} fees are listed. Run this again afterwards to put back the rest.`);
  return notes;
}
