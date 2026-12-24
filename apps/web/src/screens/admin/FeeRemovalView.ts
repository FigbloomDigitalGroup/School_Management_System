import { FEE_REMOVAL_MAX_LINES, type ApiFeeRemovalLine, type ApiFeeRemovalPreview, type ApiFeeRemovalRun } from "@figbloom/shared";

/**
 * The logic of the "Take a fee off" window (FeeRemoval.tsx), free of React so it can be tested on its own. Every figure is the server's:
 * `GET /terms/{termId}/fee-removal-preview` lists the fees on the term's invoices and, for the fee asked, each line with its learner and whether
 * it can come off (`blocked` says why not); the window only groups, ticks, orders and words it. Amounts are minor units (cents).
 */

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

/** One fee the school can choose: every fee of that name under the same heading (a school has one fee per year group, with the same name). */
export interface FeeRemovalChoice {
  /** Name and heading, trimmed and lower-cased: what makes two fees one choice. */
  key: string;
  /** The name as the first of its fees spells it. */
  name: string;
  /** The fee's heading on the fee sheet; null = no heading ("Other"). */
  heading: string | null;
  /** Every fee of the group: the preview of the choice asks for all of them. */
  feeIds: string[];
  /** Lines still on the invoices (taken off ones are not counted). */
  learners: number;
  /** What those lines come to. */
  totalMinor: number;
  /** How many fees the choice is: one for each year group the fee is set up for. */
  yearGroups: number;
  /** Optional now in every fee of the group (billed only to the learners who chose it). */
  optional: boolean;
  /** Every line of the group is already taken off. */
  nothingLeft: boolean;
}

const words = (text: string) => text.trim().replace(/\s+/g, " ");

/**
 * The fees to choose from: the preview's fees grouped by name and heading (case does not matter), in the server's order, with the ones that have
 * nothing left to take off last.
 */
export function feeChoices(preview: Pick<ApiFeeRemovalPreview, "fees">): FeeRemovalChoice[] {
  const groups = new Map<string, FeeRemovalChoice>();
  for (const f of preview.fees) {
    const key = `${words(f.name).toLowerCase()}|${words(f.category_name ?? "").toLowerCase()}`;
    const left = f.lines - f.removed;
    const g = groups.get(key);
    if (g) {
      g.feeIds.push(f.fee_id);
      g.learners += left;
      g.totalMinor += f.total_minor;
      g.yearGroups += 1;
      g.optional = g.optional && f.optional;
    } else {
      groups.set(key, {
        key, name: words(f.name), heading: f.category_name, feeIds: [f.fee_id], learners: left, totalMinor: f.total_minor,
        yearGroups: 1, optional: f.optional, nothingLeft: false,
      });
    }
  }
  const choices = [...groups.values()].map((c) => ({ ...c, nothingLeft: c.learners === 0 }));
  return [...choices.filter((c) => !c.nothingLeft), ...choices.filter((c) => c.nothingLeft)];
}

/** What the choice's line says about its learners: how many, and what they come to. */
export function choiceDetail(c: Pick<FeeRemovalChoice, "learners" | "yearGroups" | "optional" | "nothingLeft">): string {
  if (c.nothingLeft) return "Already taken off everywhere";
  const parts = [c.optional ? "Optional" : "Billed to everyone it is for"];
  if (c.yearGroups > 1) parts.push(`${c.yearGroups.toLocaleString("en-US")} year groups`);
  return parts.join(" · ");
}

/** A line can be ticked only while it can come off. */
export const isTickable = (line: Pick<ApiFeeRemovalLine, "blocked">): boolean => line.blocked === null;

/** What is ticked at first: every line that can come off, except the learners who chose the fee. */
export function defaultTicks(lines: readonly Pick<ApiFeeRemovalLine, "line_id" | "blocked" | "chose">[]): Set<string> {
  return new Set(lines.filter((l) => l.blocked === null && !l.chose).map((l) => l.line_id));
}

/** Every line that can come off (the "Tick all" button). */
export function allTicks(lines: readonly Pick<ApiFeeRemovalLine, "line_id" | "blocked">[]): Set<string> {
  return new Set(lines.filter(isTickable).map((l) => l.line_id));
}

/** A tick list's next state: the line ticked or unticked. A new Set, so React sees the change. A line that cannot come off is never ticked. */
export function toggled(ticked: ReadonlySet<string>, lines: readonly Pick<ApiFeeRemovalLine, "line_id" | "blocked">[], lineId: string, on: boolean): Set<string> {
  const next = new Set(ticked);
  const line = lines.find((l) => l.line_id === lineId);
  if (on && line && isTickable(line)) next.add(lineId);
  else next.delete(lineId);
  return next;
}

/** The ticked lines as the request sends them: only lines still listed and still able to come off, in the listed order. */
export function tickedIds(lines: readonly Pick<ApiFeeRemovalLine, "line_id" | "blocked">[], ticked: ReadonlySet<string>): string[] {
  return lines.filter((l) => isTickable(l) && ticked.has(l.line_id)).map((l) => l.line_id);
}

/** What the ticks come to: lines, the invoices they are on, and their amounts added up (for the button and the question; the server decides again). */
export function tickedSummary(
  lines: readonly Pick<ApiFeeRemovalLine, "line_id" | "invoice_id" | "amount_minor" | "blocked">[], ticked: ReadonlySet<string>,
): { lines: number; invoices: number; totalMinor: number } {
  const on = lines.filter((l) => isTickable(l) && ticked.has(l.line_id));
  return { lines: on.length, invoices: new Set(on.map((l) => l.invoice_id)).size, totalMinor: on.reduce((n, l) => n + l.amount_minor, 0) };
}

/** A day on the school's clock (Kenya), as "23 Dec 2026". */
function dayOf(iso: string): string {
  const d = new Date(iso);
  return Number.isFinite(d.getTime()) ? d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "Africa/Nairobi" }) : "";
}

/** What a line's row says about it, or null when there is nothing to say: why it cannot be ticked, or that the learner chose the fee. */
export function lineState(
  line: Pick<ApiFeeRemovalLine, "blocked" | "chose" | "removed_at" | "removed_reason" | "paid_minor" | "charges_minor">, money: (minor: number) => string,
): string | null {
  switch (line.blocked) {
    case "removed": {
      const day = line.removed_at ? dayOf(line.removed_at) : "";
      const when = day ? `Taken off on ${day}` : "Taken off";
      return line.removed_reason ? `${when}: ${line.removed_reason}` : when;
    }
    case "paid":
      return `${money(line.paid_minor)} paid: taking it off would leave them overpaid`;
    case "charges":
      return `${money(line.charges_minor)} of charges on the invoice: it would come to less than the charges`;
    case "not_whole":
      return "The amount is not in whole shillings: change the total on the invoice instead";
    default:
      return line.chose ? "Chose this fee" : null;
  }
}

/** One row of the table: who, which class, how much, and what the row says. */
export interface FeeRemovalRow {
  key: string;
  name: string;
  admissionNo: string;
  className: string;
  amountMinor: number;
  state: string | null;
  tickable: boolean;
}

export function lineRows(lines: readonly ApiFeeRemovalLine[], money: (minor: number) => string): FeeRemovalRow[] {
  return lines.map((l) => ({
    key: l.line_id,
    name: l.full_name,
    admissionNo: l.admission_no,
    className: l.class_name ?? "No class",
    amountMinor: l.amount_minor,
    state: lineState(l, money),
    tickable: isTickable(l),
  }));
}

/** The button: what pressing it takes off. */
export function takeOffButtonLabel(lines: number, totalMinor: number, saving: boolean, money: (minor: number) => string): string {
  if (saving) return "Taking off…";
  if (lines === 0) return "Take off fees";
  return `Take off ${plural(lines, "fee")} · ${money(totalMinor)}`;
}

/**
 * The reason the run sends. The API still asks for one (3-300 characters), as it always has; since migration 212 a fee taken off is deleted
 * from the invoice and nothing keeps the reason, so the window no longer asks the person for it (as Edit a fee asks none, owner decision).
 */
export const TAKE_OFF_REASON = "Taken off the invoice for good";

/** The question asked before the run. */
export function confirmWords(feeName: string, invoices: number, totalMinor: number, money: (minor: number) => string): { title: string; body: string } {
  return {
    title: `Take ${feeName} off ${plural(invoices, "invoice")}?`,
    body: `${money(totalMinor)} comes off what families owe. The fee is removed from each invoice for good: nothing of it stays on the invoice. To bill it again later, use Add missed fees.`,
  };
}

const LEFT_ON: Record<ApiFeeRemovalRun["skipped"][number]["why"], string> = {
  removed: "already taken off",
  paid: "where the family has paid more than the invoice would come to",
  charges: "where the charges on the invoice would come to more than its total",
  not_whole: "where the amount is not in whole shillings",
  voided: "on invoices that were voided meanwhile",
};

/** The lines the run left on their invoices, by why, in one sentence. Null when it left none. */
export function skippedSentence(skipped: ApiFeeRemovalRun["skipped"]): string | null {
  if (skipped.length === 0) return null;
  const parts = (Object.keys(LEFT_ON) as Array<keyof typeof LEFT_ON>)
    .map((why) => ({ why, n: skipped.filter((s) => s.why === why).length }))
    .filter((p) => p.n > 0)
    .map((p) => `${p.n.toLocaleString("en-US")} ${LEFT_ON[p.why]}`);
  return `Left on their invoices: ${parts.join("; ")}.`;
}

/** The toast after a run. */
export function doneMessage(
  run: Pick<ApiFeeRemovalRun, "invoices_changed" | "lines_removed" | "total_minor" | "paid_invoices_changed" | "skipped">, feeName: string, money: (minor: number) => string,
): string {
  const left = skippedSentence(run.skipped);
  if (run.lines_removed === 0) return ["Nothing was taken off.", left].filter((s): s is string => s !== null).join(" ");
  const paid = run.paid_invoices_changed > 0
    ? `${plural(run.paid_invoices_changed, "of them already had", "of them already had")} money paid: ${run.paid_invoices_changed === 1 ? "its" : "their"} balance went down.`
    : null;
  return [`Took ${feeName} off ${plural(run.invoices_changed, "invoice")} (${money(run.total_minor)}).`, paid, left].filter((s): s is string => s !== null).join(" ");
}

/** What to tell the office about the chosen fee and its list. */
export function removalNotes(
  choice: Pick<FeeRemovalChoice, "name" | "optional">, preview: Pick<ApiFeeRemovalPreview, "lines_cut" | "totals">,
): string[] {
  const notes: string[] = [];
  if (!choice.optional) {
    notes.push(`${choice.name} is still billed to every learner it is for. Mark it optional in Fee structure (and tick who takes it in Optional fees), or Add missed fees will offer it again and the next billing will charge it again.`);
  } else if (preview.totals.can_remove_chose > 0) {
    notes.push(`${plural(preview.totals.can_remove_chose, "learner")} chose it: they are left unticked.`);
  }
  if (preview.lines_cut) notes.push(`Only the first ${FEE_REMOVAL_MAX_LINES.toLocaleString("en-US")} fees are listed. Run this again afterwards to take off the rest.`);
  return notes;
}
