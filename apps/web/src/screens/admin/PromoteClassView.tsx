import {
  PROMOTION_GRADUATE, PROMOTION_MAX_LEARNERS, PROMOTION_OFFICE_ONLY, PROMOTION_REPEAT_UNAVAILABLE, PROMOTION_REPEAT_UNAVAILABLE_VALUE, PROMOTION_TRUNCATED,
  PROMOTION_NOTICES_NOT_TOLD, PROMOTION_NOTICES_TOLD, PROMOTION_WITHDRAWN,
  describePromotionSummary, planPromotion, repeatTargetFor,
  type ClassGroup, type PromotionTargetYear,
} from "@figbloom/shared";
import { Button } from "../../components/ui/Button";

/** The words under the title on the API build: what moving a learner does there, who is told in the app (the call sends the notices itself), and what it does not do. */
export const PROMOTE_BLURB_API =
  "Pick where each learner goes next. A likely choice is already made for every row: check it, don't just trust it. "
  + "Learners you move are placed in a class of a later academic year. "
  + `${PROMOTION_NOTICES_TOLD} ${PROMOTION_NOTICES_NOT_TOLD} `
  + "The current academic year is changed separately.";

export interface PromoteViewRow { id: string; full_name: string; admission_no: string; target: string }

/**
 * The body of the Promote window on the API build (PromoteClassOnApi). It only draws: the roster, the choices and what Apply would send are
 * the parent's. "Repeat" is a choice of next year's class of the SAME year-group (`repeatTargetFor`): its value is that class's id, so it sets
 * the very row value that picking the class from the list sets (and the select shows it as Repeat, being the first option with that value).
 * With no such class it is shown disabled with the reason, and no other year-group is offered in its place. There is no exam-mean control
 * here (the API has none); a learner who stays is simply not moved.
 * `mayTakeOffRoll` is whether the person may take learners off the roll (the People right). Without it Graduating and Leaving are not offered,
 * and one line says the school office does them. `truncated` (the roster read was cut short) shows the reason instead of the learners.
 */
export function PromoteClassView({ sourceClass, years, rows, mayTakeOffRoll, truncated, onTarget, onReset }: {
  sourceClass: ClassGroup;
  years: PromotionTargetYear[];
  rows: PromoteViewRow[];
  mayTakeOffRoll: boolean;
  truncated: boolean;
  onTarget: (learnerId: string, target: string) => void;
  onReset: () => void;
}) {
  if (truncated) {
    return <p role="alert" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] text-warn-ink">{PROMOTION_TRUNCATED}</p>;
  }
  const plan = planPromotion(sourceClass.id, rows, { mayTakeOffRoll });
  const named = plan.moved + plan.offRoll;
  const repeat = repeatTargetFor(sourceClass, years);
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
      <div className="flex flex-wrap items-center gap-4 text-[12px] text-ink-muted">
        {describePromotionSummary(plan).map((s) => (
          <span key={s.label}><strong className="text-ink">{s.count}</strong> {s.label}</span>
        ))}
      </div>

      {years.length === 0 && (
        <p role="note" className="rounded-lg border border-line-soft bg-sunken px-3 py-2.5 text-[12.5px] text-ink-muted">
          There are no classes in a later academic year yet, so nobody can be moved up from here. Press Set up next year on the Classes page to make
          next year&apos;s classes first.{mayTakeOffRoll ? " You can still take learners off the roll." : ""}
        </p>
      )}
      {!mayTakeOffRoll && (
        <p role="note" className="rounded-lg border border-line-soft bg-sunken px-3 py-2.5 text-[12.5px] text-ink-muted">{PROMOTION_OFFICE_ONLY}</p>
      )}
      {named > PROMOTION_MAX_LEARNERS && (
        <p role="alert" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] text-warn-ink">
          {named} learners are chosen, and at most {PROMOTION_MAX_LEARNERS} can be promoted at a time. Leave some at Stay and promote them in a second round.
        </p>
      )}

      <div className="flex flex-wrap items-center gap-2 rounded-lg bg-sunken px-3 py-2.5">
        <span className="text-[11.5px] font-semibold text-ink-muted">Bulk</span>
        <Button onClick={onReset}>Reset to suggested</Button>
        <span className="ml-auto max-w-[360px] text-[11.5px] text-ink-muted">
          {repeat
            ? `Repeat puts a learner in ${repeat.class_name} (${repeat.year_label}), the same year-group again.`
            : `Repeat is not available: ${PROMOTION_REPEAT_UNAVAILABLE}`}
        </span>
      </div>

      <ul className="grid grid-cols-[minmax(0,1fr)] gap-1.5">
        {rows.map((r) => (
          <li key={r.id} className="flex items-center gap-3 rounded-lg border border-line-soft px-3 py-2">
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[13px] font-medium">{r.full_name}</span>
              <span className="block font-mono text-[11px] text-ink-faint">ADM {r.admission_no}</span>
            </span>
            <select
              value={r.target}
              onChange={(e) => onTarget(r.id, e.target.value)}
              aria-label={`Where ${r.full_name} goes next`}
              className="min-w-0 max-w-[55%] rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-small"
            >
              <option value={sourceClass.id}>Stay in {sourceClass.name} (not moved)</option>
              {repeat ? (
                <option value={repeat.class_id}>{`Repeat — same year-group next year (${repeat.class_name}, ${repeat.year_label})`}</option>
              ) : (
                <option value={PROMOTION_REPEAT_UNAVAILABLE_VALUE} disabled title={PROMOTION_REPEAT_UNAVAILABLE}>
                  Repeat — same year-group next year (not available)
                </option>
              )}
              {years.map((y) => (
                <optgroup key={y.id} label={y.label}>
                  {y.classes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </optgroup>
              ))}
              {mayTakeOffRoll && <option value={PROMOTION_GRADUATE}>Graduating — completed {sourceClass.name}</option>}
              {mayTakeOffRoll && <option value={PROMOTION_WITHDRAWN}>Leaving — withdrawn from school</option>}
            </select>
          </li>
        ))}
      </ul>
    </div>
  );
}
