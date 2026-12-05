import { isApiError, userMessage } from "./api/errors";
import { nextYear } from "./levels";
import type { ClassGroup } from "./types";

/**
 * Promoting a class at the year's end, the parts that need no network (W2.15, apps/api/docs/CLASS-PROMOTION.md). The API's
 * model differs from Supabase's: a class belongs to ONE academic year, so a learner moves to a class of a LATER year, a
 * learner who is not named simply stays where they are, and there is no "repeat" row. The screen (admin/PromoteClass) keeps
 * the Supabase rules on Supabase and uses these on the API build.
 */

/** The choice values a row of the screen can hold besides a class id. A class id is a move; the source class's own id means "stay, not moved". */
export const PROMOTION_GRADUATE = "GRADUATE";
export const PROMOTION_WITHDRAWN = "WITHDRAWN";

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
  leavers: string[];
  /** Learners sent to a class of a later year. */
  moved: number;
  /** Learners not named in the call: they stay in the class. */
  staying: number;
}

const isLeaving = (target: string) => target === PROMOTION_GRADUATE || target === PROMOTION_WITHDRAWN;

/**
 * Where a class's learners go unless the person says otherwise. SAFE: it never sends a class off the roll because next year's
 * classes were not made yet.
 *  - The top of the school (`nextYear` is null: Grade 12, Form 4): Graduating.
 *  - Otherwise the class of the next year-group (across levels: PP2 to Grade 1, Grade 6 to Grade 7, Grade 9 to Grade 10) in the
 *    EARLIEST later academic year that has one, the same stream first, else the first by name.
 *  - Otherwise (there is a next year-group but no class for it yet): stay, not moved (the source class's own id).
 */
export function defaultPromotionTarget(
  source: Pick<ClassGroup, "id" | "level" | "form_level" | "stream">,
  years: PromotionTargetYear[],
): string {
  const next = nextYear(source.level, source.form_level);
  if (!next) return PROMOTION_GRADUATE;
  for (const year of [...years].sort((a, b) => a.starts_on.localeCompare(b.starts_on))) {
    const atNext = year.classes.filter((c) => c.level === next.level && c.form_level === next.year);
    if (atNext.length > 0) return (atNext.find((c) => c.stream === source.stream) ?? atNext[0]!).id;
  }
  return source.id;
}

/**
 * The one call a screen sends: movers grouped by target class (in the order each class first appears), Graduating and Leaving as
 * leavers, and the rest are not named. The same rows always give the same plan, in the same order, so a retry sends the same body.
 */
export function planPromotion(sourceId: string, rows: PromotionChoice[]): PromotionPlan {
  const byClass = new Map<string, string[]>();
  const leavers: string[] = [];
  let staying = 0;
  for (const r of rows) {
    if (isLeaving(r.target)) leavers.push(r.id);
    else if (r.target === sourceId) staying++;
    else byClass.set(r.target, [...(byClass.get(r.target) ?? []), r.id]);
  }
  const moves = [...byClass].map(([to_class_id, learner_ids]) => ({ to_class_id, learner_ids }));
  return { moves, leavers, moved: moves.reduce((n, m) => n + m.learner_ids.length, 0), staying };
}

/** Whether a failed call may have been applied: no answer came back, or the server failed. Only then is the same key sent again. */
export function promotionOutcomeUnknown(err: unknown): boolean {
  return isApiError(err) && (err.status === 0 || err.status >= 500);
}

/**
 * What the person is told when the call fails, in the API's own words (a 400 is its sentence, untouched) with what to do next.
 * `sentLeavers` is true when the call took learners off the roll: that needs the People right as well as the Academics right.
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
