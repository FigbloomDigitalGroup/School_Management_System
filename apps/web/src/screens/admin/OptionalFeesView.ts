import { yearSortKey, type ApiFee, type ApiFeeChoice, type ClassLevel, type YearGroup } from "@figbloom/shared";
import { feeReaches } from "./FeeStructurePrintView";
import { listOf, yearWords } from "./FeeStructureView";

/**
 * The logic of the Optional fees screen (OptionalFees.tsx), free of React so it can be tested on its own: which fees a class can be opted in
 * to, the class roster with each learner's tick, what a save would add and remove, and the words. A choice stays until it is removed, and it
 * only matters to the NEXT billing run: the API decides who is charged, nothing here works out an amount.
 *
 * Since fees became one per year group (migration 187), a fee the school added for nine year groups is nine fees with one name. The screen
 * therefore starts from the class: it lists only the fees invoices charge that class (`feesForClass`, by the rule billing uses), each once, and
 * a fee keeps its name from class to class (`pickFeeForClass`). Ticking a learner under another year group's fee would save but charge
 * nothing, so that cannot be done here, and a tick saved that way before is pointed out (`tickedElsewhere`).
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
  /** The other year groups whose fee of this name the learner is opted in to, which invoices do not charge this class (see `tickedElsewhere`). */
  elsewhere: string[];
}

/** A class as the Class picker knows it: its year group is its level and its year (`form_level`). */
export interface ClassChoice { id: string; name: string; level: ClassLevel; form_level: number }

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

const groupOf = (cls: Pick<ClassChoice, "level" | "form_level">) => ({ level: cls.level, year: cls.form_level });

/**
 * The optional fees a learner of the class can be charged, in the list's order: a fee for every learner, for boarders or for day scholars, and a
 * year-group fee for the class's own year group (`feeReaches`, the rule invoices are written with). None without a class.
 */
export function feesForClass(fees: readonly ApiFee[], cls: Pick<ClassChoice, "level" | "form_level"> | null): ApiFee[] {
  return cls === null ? [] : fees.filter((f) => feeReaches(f, groupOf(cls)));
}

/** A fee's name as it is matched across year groups: case and spacing ignored, so "Book fund " is "Book Fund". */
export const feeNameKey = (name: string): string => name.trim().replace(/\s+/g, " ").toLowerCase();

/** The fee the person last picked from the Optional fee list. */
export interface PickedFee { id: string; name: string }

/**
 * The fee shown for the class: the fee picked when the class is charged it, else the class's fee of the same name (the same fee for this class's
 * year group, so going from PP1 to PP2 stays on Book Fund), else the first. `missing` is the name picked when the class has no fee by that
 * name, so the screen can say why another fee is shown.
 */
export function pickFeeForClass(classFees: readonly ApiFee[], picked: PickedFee | null): { fee: ApiFee | null; missing: string | null } {
  if (picked !== null) {
    const exact = classFees.find((f) => f.id === picked.id);
    if (exact) return { fee: exact, missing: null };
    const same = classFees.find((f) => feeNameKey(f.name) === feeNameKey(picked.name));
    if (same) return { fee: same, missing: null };
  }
  const fee = classFees[0] ?? null;
  return { fee, missing: picked !== null && fee !== null ? picked.name : null };
}

/** Who a fee is for, in a word or two: "Every learner", "Boarders", "Day scholars", the year group ("PP1", "Grade 5"), or a learner's name. */
export function feeFor(fee: Pick<ApiFee, "applies_to" | "form_level" | "education_level" | "learner_name">, groups: readonly YearGroup[]): string {
  switch (fee.applies_to) {
    case "all": return "Every learner";
    case "boarders": return "Boarders";
    case "day": return "Day scholars";
    case "form_level": return yearWords({ formLevel: fee.form_level, educationLevel: fee.education_level ?? null }, groups) ?? "One year group";
    case "learner": return fee.learner_name?.trim() || "One learner";
  }
}

/**
 * What the fee costs, as the list says it: "KSh 300 a term", "KSh 1,000 once a year", "KSh 1,000 one-off", or "KSh 300 to KSh 500 a term" where the terms differ.
 * Null when it has no amount in the year shown.
 */
export function feeAmountWords(fee: Pick<ApiFee, "items" | "frequency">, money: (minor: number) => string): string | null {
  if (fee.items.length === 0) return null;
  const amounts = fee.items.map((i) => i.amount_minor);
  const low = Math.min(...amounts);
  const high = Math.max(...amounts);
  const per = fee.frequency === "one_off" ? "one-off" : fee.frequency === "year" ? "once a year" : "a term";
  return low === high ? `${money(low)} ${per}` : `${money(low)} to ${money(high)} ${per}`;
}

/** Who among the class is charged, where it is not everyone ticked: ticking anyone else charges nothing. */
export function feeLimits(fee: Pick<ApiFee, "applies_to" | "new_learners_only">): string[] {
  return [
    ...(fee.applies_to === "boarders" ? ["boarders only"] : fee.applies_to === "day" ? ["day scholars only"] : []),
    ...(fee.new_learners_only ? ["new comers only"] : []),
  ];
}

export interface FeeOption { id: string; label: string }
export interface FeeOptionGroup { key: string; title: string; options: FeeOption[] }

/**
 * The Optional fee list for one class, under the school's fee headings in their order (no heading: "Other", as in Fee structure): each fee once,
 * with what it costs and, where it is not every learner ticked, who pays it. Where two fees with one name both reach the class (one for every
 * learner and one for the year group), each also says who it is for, so they can be told apart.
 */
export function feeOptionGroups(classFees: readonly ApiFee[], money: (minor: number) => string, groups: readonly YearGroup[]): FeeOptionGroup[] {
  const named = new Map<string, number>();
  for (const f of classFees) named.set(feeNameKey(f.name), (named.get(feeNameKey(f.name)) ?? 0) + 1);
  const out: FeeOptionGroup[] = [];
  for (const f of classFees) {
    const key = f.category_id ?? "other";
    let group = out.find((g) => g.key === key);
    if (!group) {
      group = { key, title: f.category_name ?? "Other", options: [] };
      out.push(group);
    }
    const clash = (named.get(feeNameKey(f.name)) ?? 0) > 1;
    const who = clash && f.applies_to === "all" ? ["every learner"] : clash && f.applies_to === "form_level" ? [`${feeFor(f, groups)} only`] : [];
    group.options.push({ id: f.id, label: [f.name, feeAmountWords(f, money) ?? "no amount yet", ...feeLimits(f), ...who].join(" · ") });
  }
  return out;
}

/**
 * The same fee for every year group: the optional fees with its name (case and spacing ignored). A fee for every learner, boarders or day
 * scholars first, then by year group, youngest first.
 */
export function sameFeeEveryYearGroup(fees: readonly ApiFee[], fee: Pick<ApiFee, "name">): ApiFee[] {
  const key = feeNameKey(fee.name);
  // year sort keys start below zero (Playgroup is -2), so a fee for no one year group goes before every one of them
  const rank = (f: ApiFee) => (f.applies_to !== "form_level" || f.form_level == null ? Number.NEGATIVE_INFINITY : yearSortKey(f.education_level ?? "secondary", f.form_level));
  return fees.filter((f) => feeNameKey(f.name) === key).sort((a, b) => rank(a) - rank(b) || a.id.localeCompare(b.id));
}

/** Said when the fee picked is not charged to the class picked, so another fee is shown. */
export const notForClassNote = (picked: string, className: string, shown: string): string =>
  `${picked} is not an optional fee for ${className}, so ${shown} is shown.`;

/** Said when no optional fee is charged to the class at all. */
export const noFeeForClassNote = (className: string, yearLabel: string): string =>
  `No optional fee is charged to ${className} in ${yearLabel}. Tick Optional on a fee for ${className}, or for every learner, in Fee structure, and it will appear here.`;

/** A warning when ticking learners cannot charge anything yet: the fee has no amount in the academic year shown. Null otherwise. */
export function noAmountWarning(fee: Pick<ApiFee, "name" | "items">, yearLabel: string): string | null {
  if (fee.items.length > 0) return null;
  return `${fee.name} has no amount in ${yearLabel}, so nothing is charged yet. Set its amount in Fee structure.`;
}

// ---------------------------------------------------------------- ticks

const byName = (a: { name: string; admissionNo: string }, b: { name: string; admissionNo: string }) =>
  a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.admissionNo.localeCompare(b.admissionNo);

/**
 * The class by name with each learner's tick: what is saved, changed by what the person has ticked or unticked since, and, from
 * `tickedElsewhere`, any other year group's fee of this name the learner is opted in to.
 */
export function classRows(
  roster: readonly RosterLearner[], chosen: ReadonlySet<string>, edits: TickEdits, elsewhere: ReadonlyMap<string, string[]> = new Map(),
): ClassRow[] {
  return roster
    .map((l): ClassRow => ({
      learnerId: l.id,
      admissionNo: l.admission_no,
      name: l.full_name,
      ticked: edits.has(l.id) ? edits.get(l.id)! : chosen.has(l.id),
      changed: edits.has(l.id),
      elsewhere: elsewhere.get(l.id) ?? [],
    }))
    .sort(byName);
}

/**
 * The learners of the class opted in to this fee under a year group that is not theirs (learner id -> those year groups, in `siblings` order).
 * Invoices charge a year-group fee to that year group alone, so such a tick charges nothing: it was saved before this screen listed only the
 * class's own fees, when nine "Book Fund"s looked alike. `siblings` is `sameFeeEveryYearGroup`; a fee the class is charged is never counted.
 */
export function tickedElsewhere(
  roster: readonly RosterLearner[],
  cls: Pick<ClassChoice, "level" | "form_level">,
  siblings: readonly ApiFee[],
  choicesByFee: ReadonlyMap<string, readonly ApiFeeChoice[]>,
  groups: readonly YearGroup[],
): Map<string, string[]> {
  const inClass = new Set(roster.map((l) => l.id));
  const out = new Map<string, string[]>();
  for (const f of siblings) {
    if (feeReaches(f, groupOf(cls))) continue;
    for (const c of choicesByFee.get(f.id) ?? []) {
      if (inClass.has(c.learner_id)) out.set(c.learner_id, [...(out.get(c.learner_id) ?? []), feeFor(f, groups)]);
    }
  }
  return out;
}

/** Beside such a learner in the class: "under Grade 5, not charged". */
export const elsewhereTag = (where: readonly string[]): string => `under ${listOf([...where])}, not charged`;

/**
 * Said above the class when some of it is opted in under another year group: "2 learners in PP1 are opted in to the Grade 5 Book Fund, which is
 * not charged to PP1. ..." Null when nobody is.
 */
export function tickedElsewhereNote(elsewhere: ReadonlyMap<string, string[]>, feeName: string, className: string): string | null {
  if (elsewhere.size === 0) return null;
  const where = listOf([...new Set([...elsewhere.values()].flat())]);
  const who = elsewhere.size === 1 ? `1 learner in ${className} is` : `${elsewhere.size.toLocaleString()} learners in ${className} are`;
  return `${who} opted in to the ${where} ${feeName}, which is not charged to ${className}. Tick them here and save, then remove them under ${where} on the right.`;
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

export interface OptedInSection { feeId: string; title: string; learners: { learnerId: string; admissionNo: string; name: string }[] }

/**
 * Everyone opted in to the fee in any year group: a section per fee of that name (`sameFeeEveryYearGroup`, in its order) titled by who it is
 * for, by name inside it, and none for a fee nobody has opted in to. `count` is how many learners that is (one opted in twice counts once).
 */
export function optedInSections(
  siblings: readonly ApiFee[], choicesByFee: ReadonlyMap<string, readonly ApiFeeChoice[]>, groups: readonly YearGroup[],
): { sections: OptedInSection[]; count: number } {
  const sections = siblings
    .map((f) => ({ feeId: f.id, title: feeFor(f, groups), learners: optedInList(choicesByFee.get(f.id) ?? []) }))
    .filter((s) => s.learners.length > 0);
  return { sections, count: new Set(sections.flatMap((s) => s.learners.map((l) => l.learnerId))).size };
}

/** The count above the list: "3 learners have opted in to Karate." */
export function optedInHeading(count: number, feeName: string): string {
  if (count === 0) return `Nobody has opted in to ${feeName} yet.`;
  return `${count.toLocaleString()} learner${count === 1 ? " has" : "s have"} opted in to ${feeName}.`;
}
