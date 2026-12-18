import type { ApiFee, ApiFeeChoice } from "@figbloom/shared";

/**
 * The logic of the Optional fees screen (OptionalFees.tsx), free of React so it can be tested on its own: which fees can be opted in to,
 * the class roster with each learner's tick, what a save would add and remove, and the words. A choice stays until it is removed, and it
 * only matters to the NEXT billing run: the API decides who is charged, nothing here works out an amount.
 */

/** Said on the screen, once, beside the ticks. */
export const NEXT_RUN_NOTE =
  "Opting in affects the next billing run. Learners already invoiced this term are not changed.";

/** A learner of the class: what the roster needs. */
export interface RosterLearner { id: string; admission_no: string; full_name: string }

export interface ClassRow {
  learnerId: string;
  admissionNo: string;
  name: string;
  /** Ticked now: the server's choice, or what the person has ticked or unticked since. */
  ticked: boolean;
  /** Differs from what is saved. */
  changed: boolean;
}

/** Which tick was changed from what the server holds: learner id -> ticked now. Only learners whose tick differs from the saved one are in it. */
export type TickEdits = ReadonlyMap<string, boolean>;

// ---------------------------------------------------------------- which fees

/** The fees a learner can opt in to: active and optional, in the school's heading order (no heading last), then by name. */
export function optionalFeesOf(fees: readonly ApiFee[]): ApiFee[] {
  const order = (f: ApiFee) => (f.category_order === null ? Number.POSITIVE_INFINITY : f.category_order);
  return fees
    .filter((f) => f.optional && f.active && f.archived_at === null)
    .sort((a, b) => {
      const x = order(a);
      const y = order(b);
      return x === y ? a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id) : x < y ? -1 : 1;
    });
}

/** The fee picked: the one chosen (when it is still on the list), else the first. Null when there is none. */
export function pickOptionalFee(fees: readonly ApiFee[], pickedId: string | null): ApiFee | null {
  return fees.find((f) => f.id === pickedId) ?? fees[0] ?? null;
}

/** A warning when ticking learners cannot charge anything yet: the fee has no amount in the academic year shown. Null otherwise. */
export function noAmountWarning(fee: Pick<ApiFee, "name" | "items">, yearLabel: string): string | null {
  if (fee.items.length > 0) return null;
  return `${fee.name} has no amount in ${yearLabel}, so nothing is charged yet. Set its amount in Fee structure.`;
}

// ---------------------------------------------------------------- ticks

const byName = (a: { name: string; admissionNo: string }, b: { name: string; admissionNo: string }) =>
  a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.admissionNo.localeCompare(b.admissionNo);

/** The class by name with each learner's tick: what is saved, changed by what the person has ticked or unticked since. */
export function classRows(roster: readonly RosterLearner[], chosen: ReadonlySet<string>, edits: TickEdits): ClassRow[] {
  return roster
    .map((l): ClassRow => ({
      learnerId: l.id,
      admissionNo: l.admission_no,
      name: l.full_name,
      ticked: edits.has(l.id) ? edits.get(l.id)! : chosen.has(l.id),
      changed: edits.has(l.id),
    }))
    .sort(byName);
}

/** The edits with one learner ticked or unticked. A tick that matches what is saved is not an edit, so ticking and unticking again leaves nothing to save. */
export function withTick(edits: TickEdits, chosen: ReadonlySet<string>, learnerId: string, ticked: boolean): Map<string, boolean> {
  const next = new Map(edits);
  if (chosen.has(learnerId) === ticked) next.delete(learnerId);
  else next.set(learnerId, ticked);
  return next;
}

/** The edits with the whole class ticked, or the whole class unticked. */
export function withAllTicked(edits: TickEdits, roster: readonly RosterLearner[], chosen: ReadonlySet<string>, ticked: boolean): Map<string, boolean> {
  let next = new Map(edits);
  for (const l of roster) next = withTick(next, chosen, l.id, ticked);
  return next;
}

export interface ChoiceChanges { add: string[]; remove: string[] }

/** What a save would send: those newly ticked, and those newly unticked, among the class's learners, in roster order. */
export function planChoiceChanges(roster: readonly RosterLearner[], chosen: ReadonlySet<string>, edits: TickEdits): ChoiceChanges {
  const add: string[] = [];
  const remove: string[] = [];
  for (const l of roster) {
    if (!edits.has(l.id)) continue;
    const ticked = edits.get(l.id)!;
    if (ticked && !chosen.has(l.id)) add.push(l.id);
    else if (!ticked && chosen.has(l.id)) remove.push(l.id);
  }
  return { add, remove };
}

/** Whether there is anything to save. */
export const hasChanges = (c: ChoiceChanges) => c.add.length > 0 || c.remove.length > 0;

/** "Add 3, remove 1" for the save button's side; null when there is nothing to save. */
export function changeSummary(c: ChoiceChanges): string | null {
  const parts = [c.add.length > 0 ? `add ${c.add.length.toLocaleString()}` : null, c.remove.length > 0 ? `remove ${c.remove.length.toLocaleString()}` : null].filter((p): p is string => p !== null);
  if (parts.length === 0) return null;
  const text = parts.join(", ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

/** What was saved, for the toast: what the API reports it added and removed. */
export function savedMessage(feeName: string, added: number, removed: number): string {
  const parts = [added > 0 ? `${added.toLocaleString()} opted in` : null, removed > 0 ? `${removed.toLocaleString()} removed` : null].filter((p): p is string => p !== null);
  return parts.length === 0 ? `No change to ${feeName}.` : `${feeName}: ${parts.join(", ")}. Takes effect at the next billing run.`;
}

/** "12 of 30 in this class" */
export function classCount(rows: readonly ClassRow[]): string {
  return `${rows.filter((r) => r.ticked).length.toLocaleString()} of ${rows.length.toLocaleString()} in this class`;
}

// ---------------------------------------------------------------- who has opted in

/** Everyone who has opted in to the fee, by name. */
export function optedInList(choices: readonly ApiFeeChoice[]): { learnerId: string; admissionNo: string; name: string }[] {
  return choices.map((c) => ({ learnerId: c.learner_id, admissionNo: c.admission_no, name: c.full_name })).sort(byName);
}

/** The count above the list: "3 learners have opted in to Karate." */
export function optedInHeading(count: number, feeName: string): string {
  if (count === 0) return `Nobody has opted in to ${feeName} yet.`;
  return `${count.toLocaleString()} learner${count === 1 ? " has" : "s have"} opted in to ${feeName}.`;
}
