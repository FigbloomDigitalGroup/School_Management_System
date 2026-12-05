import {
  PROMOTION_GRADUATE, PROMOTION_MAX_LEARNERS, PROMOTION_WITHDRAWN, planPromotion,
  type ClassGroup, type PromotionTargetYear,
} from "@figbloom/shared";
import { Button } from "../../components/ui/Button";

/** The words under the title on the API build: what moving a learner does there, and what it does not. */
export const PROMOTE_BLURB_API =
  "Pick where each learner goes next. A likely choice is already made for every row: check it, don't just trust it. "
  + "Learners you move are placed in a class of a later academic year. Nobody is sent a notice from here. The current academic year is changed separately.";

export interface PromoteViewRow { id: string; full_name: string; admission_no: string; target: string }

/**
 * The body of the Promote window on the API build (PromoteClassOnApi). It only draws: the roster, the choices and what Apply would send are
 * the parent's. There is no "Repeat" row and no exam-mean control here (the API has neither); a learner who stays is simply not moved.
 */
export function PromoteClassView({ sourceClass, years, rows, onTarget, onReset }: {
  sourceClass: ClassGroup;
  years: PromotionTargetYear[];
  rows: PromoteViewRow[];
  onTarget: (learnerId: string, target: string) => void;
  onReset: () => void;
}) {
  const plan = planPromotion(sourceClass.id, rows);
  const named = plan.moved + plan.leavers.length;
  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-3">
      <div className="flex flex-wrap items-center gap-4 text-[12px] text-ink-muted">
        <span><strong className="text-ink">{plan.moved}</strong> moving up</span>
        <span><strong className="text-ink">{plan.staying}</strong> staying</span>
        <span><strong className="text-ink">{plan.leavers.length}</strong> leaving the roll</span>
      </div>

      {years.length === 0 && (
        <p role="note" className="rounded-lg border border-line-soft bg-sunken px-3 py-2.5 text-[12.5px] text-ink-muted">
          There are no classes in a later academic year yet, so nobody can be moved up from here. Press Set up next year on the Classes page to make
          next year&apos;s classes first. You can still take learners off the roll.
        </p>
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
          A learner who repeats the year goes to a class of the next year at the same level, or stays here, not moved.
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
              {years.map((y) => (
                <optgroup key={y.id} label={y.label}>
                  {y.classes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </optgroup>
              ))}
              <option value={PROMOTION_GRADUATE}>Graduating — completed {sourceClass.name}</option>
              <option value={PROMOTION_WITHDRAWN}>Leaving — withdrawn from school</option>
            </select>
          </li>
        ))}
      </ul>
    </div>
  );
}
