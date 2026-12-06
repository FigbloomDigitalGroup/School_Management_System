import { isApiError, userMessage } from "./api/errors";
import { LEVELS, nextYear } from "./levels";
import type { ClassGroup, ClassLevel } from "./types";

/**
 * Promoting a class at the year's end, the parts that need no network (W2.15, apps/api/docs/CLASS-PROMOTION.md). The API's
 * model differs from Supabase's: a class belongs to ONE academic year, so a learner moves to a class of a LATER year and a
 * learner who is not named simply stays where they are. A learner who repeats the year is a move into next year's class of the SAME
 * year-group (`repeatTargetFor`). The screen (admin/PromoteClass) keeps the Supabase rules on Supabase and uses these on the API build.
 */

/** The choice values a row of the screen can hold besides a class id. A class id is a move; the source class's own id means "stay, not moved". */
export const PROMOTION_GRADUATE = "GRADUATE";
export const PROMOTION_WITHDRAWN = "WITHDRAWN";
/** The value of the Repeat option while it cannot be chosen (disabled, never a row's target). A usable Repeat has the class's own id as its value. */
export const PROMOTION_REPEAT_UNAVAILABLE_VALUE = "REPEAT_UNAVAILABLE";

/** The one line shown when the Repeat choice is disabled: next year has no class of this year-group. */
export const PROMOTION_REPEAT_UNAVAILABLE = "Next year has no class for this year-group yet. Set up next year first.";

/** Shown to someone who may move learners but may not take them off the roll (a class teacher without the People right): why Graduating and Leaving are not offered. */
export const PROMOTION_OFFICE_ONLY = "Graduating and leaving are done by the school office.";

/** Shown instead of the learners when the roster read was cut short: a list that is cut short would leave learners out of the call. */
export const PROMOTION_TRUNCATED =
  "This class cannot be promoted from here. The school has more learners in this class (over 500), more classes next year (over 500) or more academic years later on (over 100) than one promotion can hold, "
  + "and promoting from a cut-short list would leave learners out. Nothing has been changed. Ask the school office for help.";

/** The API's limits for one call (`PromotionBody`, apps/api/src/http/routes/academicsStructure.ts). */
export const PROMOTION_MAX_LEARNERS = 500;
export const PROMOTION_MAX_CLASSES = 50;

/** An academic year later than the class's own, with the school's active classes in it. */
export interface PromotionTargetYear { id: string; label: string; starts_on: string; classes: ClassGroup[] }

/** One learner's choice on the screen. */
export interface PromotionChoice { id: string; target: string }

/** What one call to the API holds. */
export interface PromotionPlan {
  moves: { to_class_id: string; learner_ids: string[] }[];
  /** Leaving rows (withdrawn from the school): taken off the roll, stored as reason `left`. */
  leavers: string[];
  /** Graduating rows (completed the last class): taken off the roll, stored as reason `graduated`. */
  graduates: string[];
  /** Learners sent to a class of a later year. */
  moved: number;
  /** Learners taken off the roll, graduating and leaving together. */
  offRoll: number;
  /** Learners not named in the call: they stay in the class. */
  staying: number;
}

/** The first class of year-group (`level`, `year`) in the EARLIEST of the later years that has one, and the year it is in. */
function firstClassOf(
  years: PromotionTargetYear[], level: ClassGroup["level"], year: number, pick: (atYear: ClassGroup[]) => ClassGroup,
): { cls: ClassGroup; year: PromotionTargetYear } | null {
  for (const y of [...years].sort((a, b) => a.starts_on.localeCompare(b.starts_on))) {
    const atYear = y.classes.filter((c) => c.level === level && c.form_level === year);
    if (atYear.length > 0) return { cls: pick(atYear), year: y };
  }
  return null;
}

/**
 * Where a class's learners go unless the person says otherwise. SAFE: it never sends a class off the roll because next year's
 * classes were not made yet.
 *  - The top of the school (`nextYear` is null: Grade 12, Form 4): Graduating, or Stay for someone who may not take learners off the roll.
 *  - Otherwise the class of the next year-group (across levels: PP2 to Grade 1, Grade 6 to Grade 7, Grade 9 to Grade 10) in the
 *    EARLIEST later academic year that has one, the same stream first, else the first of the list.
 *  - Otherwise (there is a next year-group but no class for it yet): stay, not moved (the source class's own id).
 */
export function defaultPromotionTarget(
  source: Pick<ClassGroup, "id" | "level" | "form_level" | "stream">,
  years: PromotionTargetYear[],
  /** False for someone who may move learners but not take them off the roll: the top of the school is then Stay, never Graduating. */
  mayTakeOffRoll = true,
): string {
  const next = nextYear(source.level, source.form_level);
  if (!next) return mayTakeOffRoll ? PROMOTION_GRADUATE : source.id;
  const found = firstClassOf(years, next.level, next.year, (atNext) => atNext.find((c) => c.stream === source.stream) ?? atNext[0]!);
  return found ? found.cls.id : source.id;
}

/** Next year's class for a learner who repeats: what the Repeat choice puts in the row, and how the window names it. */
export interface PromotionRepeatTarget { class_id: string; class_name: string; year_label: string }

/**
 * The class a learner who repeats the year goes to: a class of the SAME year-group (the same level and year, not the next one) in the
 * EARLIEST later academic year that has one, found the way `defaultPromotionTarget` finds the next year-group's class: the same stream
 * first, else the first of the list. On top of that, among classes of the same year-group a senior-school class keeps its pathway when
 * it can (same stream and pathway, then same stream, then the first). Works at the top of the school too (Form 4 repeats Form 4).
 * Null when no later year has a class of this year-group: the window then shows Repeat disabled, and NEVER offers another year-group
 * instead. The class being promoted is never its own target. The value a row takes is `class_id`, exactly what picking that class from
 * the list would set, so the plan, the call and the idempotency key behave the same.
 */
export function repeatTargetFor(
  source: Pick<ClassGroup, "id" | "level" | "form_level" | "stream" | "pathway">,
  years: PromotionTargetYear[],
): PromotionRepeatTarget | null {
  const others = years.map((y) => ({ ...y, classes: y.classes.filter((c) => c.id !== source.id) }));
  const found = firstClassOf(others, source.level, source.form_level, (same) => (
    same.find((c) => c.stream === source.stream && (c.pathway ?? null) === (source.pathway ?? null))
    ?? same.find((c) => c.stream === source.stream)
    ?? same[0]!
  ));
  return found ? { class_id: found.cls.id, class_name: found.cls.name, year_label: found.year.label } : null;
}

/**
 * The one call a screen sends: movers grouped by target class (in the order each class first appears), Graduating rows as `graduates` and
 * Leaving rows as `leavers`, and the rest are not named. The same rows always give the same plan, in the same order, so a retry sends the
 * same body. With `mayTakeOffRoll: false` (a class teacher without the People right) no row is ever sent as a leaver or a graduate.
 */
export function planPromotion(sourceId: string, rows: PromotionChoice[], options: { mayTakeOffRoll?: boolean } = {}): PromotionPlan {
  const mayTakeOffRoll = options.mayTakeOffRoll ?? true;
  const byClass = new Map<string, string[]>();
  const leavers: string[] = [];
  const graduates: string[] = [];
  let staying = 0;
  for (const r of rows) {
    // Someone who may not take learners off the roll never sends `leavers` or `graduates`: a row that somehow holds either stays (not named).
    if (!mayTakeOffRoll && (r.target === PROMOTION_GRADUATE || r.target === PROMOTION_WITHDRAWN)) staying++;
    else if (r.target === PROMOTION_GRADUATE) graduates.push(r.id);
    else if (r.target === PROMOTION_WITHDRAWN) leavers.push(r.id);
    else if (r.target === sourceId) staying++;
    else byClass.set(r.target, [...(byClass.get(r.target) ?? []), r.id]);
  }
  const moves = [...byClass].map(([to_class_id, learner_ids]) => ({ to_class_id, learner_ids }));
  return { moves, leavers, graduates, moved: moves.reduce((n, m) => n + m.learner_ids.length, 0), offRoll: leavers.length + graduates.length, staying };
}

/**
 * What one call of the Promote window on the API build sends: the plan's lists and the family notices. The window ALWAYS asks for the notices
 * (`notifyFamilies: true`): the owner chose "the same notices as Supabase" (apps/api/docs/CLASS-PROMOTION.md, "Family notices") and Supabase's
 * window always told the families, so there is no opt-out. It is a function, not a literal in the screen, so a test can prove what a window call carries.
 */
export function promotionCallInput(plan: Pick<PromotionPlan, "moves" | "leavers" | "graduates">): {
  moves: PromotionPlan["moves"]; leavers: string[]; graduates: string[]; notifyFamilies: true;
} {
  return { moves: plan.moves, leavers: plan.leavers, graduates: plan.graduates, notifyFamilies: true };
}

/**
 * What identifies one Apply: the exact lists the call would send, and whether it asks for the family notices. A retry with the same choices
 * reuses the Idempotency-Key; changing any learner's choice (a learner moved from Leaving to Graduating included, which the API reads as a
 * different request) starts a new one. The API fingerprints `notify_families` only when it is true (same key, same body but for the notices
 * is a 422), so it is in the signature only when true: a plan alone has the signature it always had, a window call (`promotionCallInput`) another.
 */
export function promotionSignature(plan: Pick<PromotionPlan, "moves" | "leavers" | "graduates"> & { notifyFamilies?: boolean }): string {
  return JSON.stringify({ moves: plan.moves, leavers: plan.leavers, graduates: plan.graduates, ...(plan.notifyFamilies === true ? { notifyFamilies: true } : {}) });
}

/** The two lines under the title, before Apply: who is told and who is not (the words of apps/api/docs/CLASS-PROMOTION.md, "Family notices"). */
export const PROMOTION_NOTICES_TOLD =
  "Families are told in the app: each guardian and the learner's own login gets a notice. A learner moved into a class of the same year-group (a repeat) is announced as repeating.";
export const PROMOTION_NOTICES_NOT_TOLD = "A learner left at Stay is not named, and is not told anything.";

/** What the toast says when the call told the families but nobody could be reached (no guardian or learner login linked, or none that can sign in). */
export const PROMOTION_NOBODY_REACHED = "No one could be reached with a notice (no guardian or learner login linked).";

/**
 * The sentence in the confirm window. With nobody graduating it is the sentence it always was ("Move 2 up, take 1 off the roll. 3 stay.");
 * with graduates it says graduating and leaving apart ("Move 2 up, graduate 1, take 1 off the roll as leaving the school. 3 stay.").
 */
export function describePromotionConfirm(
  plan: Pick<PromotionPlan, "moved" | "leavers" | "graduates" | "staying">,
  /** With `notifyFamilies` (the API window, which always asks for them) the sentence ends by saying that the families are told. */
  options: { notifyFamilies?: boolean } = {},
): string {
  const told = options.notifyFamilies ? " Each guardian and each learner's own login will get a notice in the app." : "";
  if (plan.graduates.length === 0) return `Move ${plan.moved} up, take ${plan.leavers.length} off the roll. ${plan.staying} stay.${told}`;
  const parts = [`Move ${plan.moved} up`, `graduate ${plan.graduates.length}`];
  if (plan.leavers.length > 0) parts.push(`take ${plan.leavers.length} off the roll as leaving the school`);
  return `${parts.join(", ")}. ${plan.staying} stay.${told}`;
}

/**
 * The toast after a successful call, from what the API answered. `departures` is what the API says about the reasons (an older API leaves it
 * out): with graduates it is "2 moved up, 1 graduated, 1 left the school."; otherwise the sentence it always was ("2 moved up, 1 taken off the roll.").
 * `notices` is what the API says about the family notices (only when the call asked for them; an API from before they existed leaves it out and
 * the sentence is exactly the one above): "... 7 notices sent." / "... 1 notice sent." and, for 0, the plain "No one could be reached..." line, which is
 * not an error (the promotion happened; nobody had a linked login to tell).
 */
export function describePromotionDone(done: { moved: number; left: number; departures?: { graduated: number; left: number }; notices?: { sent: number } }): string {
  return `${describePromotionCounts(done)}${describePromotionNotices(done.notices)}`;
}

function describePromotionCounts(done: { moved: number; left: number; departures?: { graduated: number; left: number } }): string {
  const graduated = done.departures?.graduated ?? 0;
  if (graduated === 0) return `${done.moved} moved up, ${done.left} taken off the roll.`;
  const left = done.departures?.left ?? 0;
  const parts = [`${done.moved} moved up`, `${graduated} graduated`];
  if (left > 0) parts.push(`${left} left the school`);
  return `${parts.join(", ")}.`;
}

function describePromotionNotices(notices: { sent: number } | undefined): string {
  if (!notices) return "";
  if (notices.sent <= 0) return ` ${PROMOTION_NOBODY_REACHED}`;
  return notices.sent === 1 ? " 1 notice sent." : ` ${notices.sent} notices sent.`;
}

/** The counts above the list: "2 moving up", "1 staying", and the roll either as one count ("1 leaving the roll") or, once someone graduates, as "graduating" and "leaving the school". */
export function describePromotionSummary(plan: Pick<PromotionPlan, "moved" | "staying" | "leavers" | "graduates">): { count: number; label: string }[] {
  const out = [{ count: plan.moved, label: "moving up" }, { count: plan.staying, label: "staying" }];
  if (plan.graduates.length === 0) return [...out, { count: plan.leavers.length, label: "leaving the roll" }];
  return [...out, { count: plan.graduates.length, label: "graduating" }, { count: plan.leavers.length, label: "leaving the school" }];
}

/** Whether a failed call may have been applied: no answer came back, or the server failed. Only then is the same key sent again. */
export function promotionOutcomeUnknown(err: unknown): boolean {
  return isApiError(err) && (err.status === 0 || err.status >= 500);
}

/**
 * What the person is told when the call fails, in the API's own words (a 400 is its sentence, untouched) with what to do next.
 * `sentLeavers` is true when the call took learners off the roll, as leavers or as graduates: that needs the People right as well as the
 * Academics right.
 */
export function describePromotionError(err: unknown, sentLeavers: boolean): string {
  if (!isApiError(err)) return err instanceof Error && err.message ? err.message : "Could not promote this class.";
  const words = userMessage(err);
  if (err.status === 409) return `${words} Close this window and open the class again, then check who is still in it.`;
  if (err.status === 403) return sentLeavers ? `${words} Taking learners off the roll needs the People right as well as the Academics right.` : words;
  if (err.status === 422) return "That request was already used for different choices. Press Apply again to send what is on the screen now.";
  if (promotionOutcomeUnknown(err)) return `${words} Press Apply again to try once more. Nothing is applied twice.`;
  return words;
}

// ---------------------------------------------------------------- the roster read

/** What `GET .../classes/{classId}/promotion-roster` answers, as far as the window uses it (the generated `ClassPromotionRoster` fits). */
export interface PromotionRosterClassInput {
  id: string; name: string; academic_year_id: string;
  education_level: ClassLevel | null; form_level: number | null; pathway: NonNullable<ClassGroup["pathway"]> | null; stream: string | null; room: string | null;
}
export interface PromotionRosterInput {
  class: PromotionRosterClassInput;
  current_academic_year_id: string | null;
  years: { id: string; label: string; starts_on: string; ends_on: string; is_current: boolean }[];
  targets: PromotionRosterClassInput[];
  learners: { id: string; full_name: string; admission_no: string }[];
  truncated: boolean;
}

/** Everything the Promote window on the API build needs about one class, from that one read. */
export interface PromotionWindowData {
  sourceClass: ClassGroup;
  /** The school's current academic year, or null when none is set. */
  currentAcademicYearId: string | null;
  /** Later years, earliest first, each with its active classes; a year with no active class is left out. The class itself is never among them. */
  years: PromotionTargetYear[];
  learners: { id: string; full_name: string; admission_no: string }[];
  /** True when the read was cut short (over 500 learners, 500 target classes or 100 years): the window then offers no Apply. */
  truncated: boolean;
}

/** The screen's class model from the read's class: a class that never said its level or year is read as the first of its level, never a made-up 0 (as `classGroupFromApi`). */
function classGroupOfRoster(c: PromotionRosterClassInput, tenantId: string): ClassGroup {
  const level: ClassLevel = c.education_level ?? "secondary";
  return {
    id: c.id, tenant_id: tenantId, name: c.name, level, form_level: c.form_level ?? LEVELS[level].min,
    pathway: c.pathway, stream: c.stream, class_teacher_id: null, room: c.room ?? null,
  };
}

/**
 * The roster read as the window uses it: years sorted by start date (the API sends them earliest first; this does not rely on it), the
 * target classes grouped under their year in the order the API listed them, the class itself never a target (the API never lists it; a
 * class of an unknown year is dropped, not guessed), learners by name. Nothing here asks for anything else.
 */
export function promotionWindowFromRoster(roster: PromotionRosterInput, tenantId: string): PromotionWindowData {
  const sourceClass = classGroupOfRoster(roster.class, tenantId);
  const years: PromotionTargetYear[] = [...roster.years]
    .sort((a, b) => a.starts_on.localeCompare(b.starts_on) || a.id.localeCompare(b.id))
    .map((y) => ({
      id: y.id, label: y.label, starts_on: y.starts_on,
      classes: roster.targets.filter((c) => c.academic_year_id === y.id && c.id !== sourceClass.id).map((c) => classGroupOfRoster(c, tenantId)),
    }))
    .filter((y) => y.classes.length > 0);
  return {
    sourceClass, currentAcademicYearId: roster.current_academic_year_id, years,
    learners: roster.learners.map((l) => ({ id: l.id, full_name: l.full_name, admission_no: l.admission_no })),
    truncated: roster.truncated,
  };
}

/** Whether Apply is offered: never for a read that was cut short, and only with at least one learner named and no more than one call holds. */
export function promotionMayApply(state: { truncated: boolean; named: number }): boolean {
  return !state.truncated && state.named > 0 && state.named <= PROMOTION_MAX_LEARNERS;
}
