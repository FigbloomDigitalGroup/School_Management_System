import { isApiError, userMessage } from "./api/errors";
import { nextYear } from "./levels";
import type { ClassGroup } from "./types";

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
 *  - The top of the school (`nextYear` is null: Grade 12, Form 4): Graduating.
 *  - Otherwise the class of the next year-group (across levels: PP2 to Grade 1, Grade 6 to Grade 7, Grade 9 to Grade 10) in the
 *    EARLIEST later academic year that has one, the same stream first, else the first of the list.
 *  - Otherwise (there is a next year-group but no class for it yet): stay, not moved (the source class's own id).
 */
export function defaultPromotionTarget(
  source: Pick<ClassGroup, "id" | "level" | "form_level" | "stream">,
  years: PromotionTargetYear[],
): string {
  const next = nextYear(source.level, source.form_level);
  if (!next) return PROMOTION_GRADUATE;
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
 * same body.
 */
export function planPromotion(sourceId: string, rows: PromotionChoice[]): PromotionPlan {
  const byClass = new Map<string, string[]>();
  const leavers: string[] = [];
  const graduates: string[] = [];
  let staying = 0;
  for (const r of rows) {
    if (r.target === PROMOTION_GRADUATE) graduates.push(r.id);
    else if (r.target === PROMOTION_WITHDRAWN) leavers.push(r.id);
    else if (r.target === sourceId) staying++;
    else byClass.set(r.target, [...(byClass.get(r.target) ?? []), r.id]);
  }
  const moves = [...byClass].map(([to_class_id, learner_ids]) => ({ to_class_id, learner_ids }));
  return { moves, leavers, graduates, moved: moves.reduce((n, m) => n + m.learner_ids.length, 0), offRoll: leavers.length + graduates.length, staying };
}

/**
 * What identifies one Apply: the exact lists the call would send. A retry with the same lists reuses the Idempotency-Key; changing any
 * learner's choice (a learner moved from Leaving to Graduating included, which the API reads as a different request) starts a new one.
 */
export function promotionSignature(plan: Pick<PromotionPlan, "moves" | "leavers" | "graduates">): string {
  return JSON.stringify({ moves: plan.moves, leavers: plan.leavers, graduates: plan.graduates });
}

/**
 * The sentence in the confirm window. With nobody graduating it is the sentence it always was ("Move 2 up, take 1 off the roll. 3 stay.");
 * with graduates it says graduating and leaving apart ("Move 2 up, graduate 1, take 1 off the roll as leaving the school. 3 stay.").
 */
export function describePromotionConfirm(plan: Pick<PromotionPlan, "moved" | "leavers" | "graduates" | "staying">): string {
  if (plan.graduates.length === 0) return `Move ${plan.moved} up, take ${plan.leavers.length} off the roll. ${plan.staying} stay.`;
  const parts = [`Move ${plan.moved} up`, `graduate ${plan.graduates.length}`];
  if (plan.leavers.length > 0) parts.push(`take ${plan.leavers.length} off the roll as leaving the school`);
  return `${parts.join(", ")}. ${plan.staying} stay.`;
}

/**
 * The toast after a successful call, from what the API answered. `departures` is what the API says about the reasons (an older API leaves it
 * out): with graduates it is "2 moved up, 1 graduated, 1 left the school."; otherwise the sentence it always was ("2 moved up, 1 taken off the roll.").
 */
export function describePromotionDone(done: { moved: number; left: number; departures?: { graduated: number; left: number } }): string {
  const graduated = done.departures?.graduated ?? 0;
  if (graduated === 0) return `${done.moved} moved up, ${done.left} taken off the roll.`;
  const left = done.departures?.left ?? 0;
  const parts = [`${done.moved} moved up`, `${graduated} graduated`];
  if (left > 0) parts.push(`${left} left the school`);
  return `${parts.join(", ")}.`;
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
