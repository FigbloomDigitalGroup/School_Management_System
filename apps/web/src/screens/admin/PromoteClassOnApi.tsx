import { useEffect, useRef, useState } from "react";
import {
  PROMOTION_MAX_LEARNERS, apiFetchPromotionRosterRead, apiMayTakeLearnersOffRoll, apiPromoteClass, defaultPromotionTarget, describePromotionConfirm,
  describePromotionDone, describePromotionError, newIdempotencyKey, planPromotion, promotionCallInput, promotionMayApply, promotionOutcomeUnknown, promotionSignature,
  type ClassGroup, type PromotionTargetYear,
} from "@figbloom/shared";
import { Button } from "../../components/ui/Button";
import { Modal } from "../../components/ui/Modal";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useToast } from "../../components/ui/Toast";
import { confirmDialog } from "../../components/ui/Confirm";
import { PROMOTE_BLURB_API, PromoteClassView, type PromoteViewRow } from "./PromoteClassView";

/**
 * The Promote window on the API build (W2.15, apps/api/docs/CLASS-PROMOTION.md). ONE call per class: learners are moved into classes of a
 * later academic year (a learner who repeats goes to next year's class of the same year-group: the row holds that class's id, exactly as if
 * the class had been picked from the list), Graduating rows are sent as `graduates` and Leaving rows as `leavers` (both taken off the roll,
 * the reason stored), and a learner left at "Stay" is not named at all. The call ALWAYS asks the API to tell the families (`notifyFamilies`,
 * `promotionCallInput`: each guardian account and the learner's own login gets an in-app notice, the same notices Supabase's window sends; the owner
 * chose that on 5 Dec 2026, so there is no opt-out) and the toast says how many notices were sent. There is no exam-mean control, because the API has
 * none. The Supabase window (PromoteClass.tsx) is unchanged and sends its notices its own way.
 *
 * It is built from ONE read, the class's promotion roster (`apiFetchPromotionRosterRead`), so it works for an Academics-only administrator and
 * for the class teacher of the class, neither of whom can build it from the lists of classes, memberships and learners. Someone without the
 * People right (`apiMayTakeLearnersOffRoll`: a class teacher by default) is not offered Graduating or Leaving, and the call never names
 * `leavers` or `graduates` for them. A roster the API cut short (`truncated`) is not promoted from here: no Apply.
 */
export function PromoteClassOnApi({ sourceClass, tenantId, onClose, onDone }: {
  sourceClass: ClassGroup;
  tenantId: string;
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [rows, setRows] = useState<PromoteViewRow[] | null>(null);
  const [years, setYears] = useState<PromotionTargetYear[]>([]);
  // The class as the roster read gives it (the authority for level, year and stream), and whether the read was cut short.
  const [cls, setCls] = useState<ClassGroup>(sourceClass);
  const [truncated, setTruncated] = useState(false);
  // False until the person's rights are known: Graduating and Leaving stay out of reach until they are known to be allowed.
  const [mayTakeOffRoll, setMayTakeOffRoll] = useState(false);
  const [error, setError] = useState<Error | null>(null);
  const [saving, setSaving] = useState(false);
  // The key of the last Apply, with what it sent. The same choices again (a retry after no answer) send the same key; any change of choice, and
  // any answer from the server that says the call was decided, starts a new one.
  const sent = useRef<{ key: string; signature: string } | null>(null);

  useEffect(() => {
    let alive = true;
    Promise.all([apiFetchPromotionRosterRead(tenantId, sourceClass.id), apiMayTakeLearnersOffRoll(tenantId)])
      .then(([roster, mayOffRoll]) => {
        if (!alive) return;
        const target = defaultPromotionTarget(roster.sourceClass, roster.years, mayOffRoll);
        setCls(roster.sourceClass);
        setYears(roster.years);
        setTruncated(roster.truncated);
        setMayTakeOffRoll(mayOffRoll);
        setRows(roster.learners.map((s) => ({ id: s.id, full_name: s.full_name, admission_no: s.admission_no, target })));
      })
      .catch((err: Error) => { if (alive) setError(err); });
    return () => { alive = false; };
  }, [sourceClass.id, tenantId]);

  function setTarget(learnerId: string, target: string) {
    setRows((rs) => (rs ?? []).map((r) => (r.id === learnerId ? { ...r, target } : r)));
  }

  function resetToSuggested() {
    const target = defaultPromotionTarget(cls, years, mayTakeOffRoll);
    setRows((rs) => (rs ?? []).map((r) => ({ ...r, target })));
  }

  const plan = planPromotion(cls.id, rows ?? [], { mayTakeOffRoll });
  const named = plan.moved + plan.offRoll;
  const mayApply = promotionMayApply({ truncated, named });

  async function submit() {
    if (!rows || truncated || named === 0) return;
    if (named > PROMOTION_MAX_LEARNERS) {
      toast(`At most ${PROMOTION_MAX_LEARNERS} learners can be promoted at a time. Leave some at Stay and promote them in a second round.`, "error");
      return;
    }
    if (!(await confirmDialog({
      title: `Apply this to ${sourceClass.name}?`,
      body: describePromotionConfirm(plan, { notifyFamilies: true }),
      confirmLabel: "Apply",
    }))) return;

    // The signature covers the notices too: the API reads the same key with different notices as a different request (422).
    const input = promotionCallInput(plan);
    const signature = promotionSignature(input);
    if (sent.current?.signature !== signature) sent.current = { key: newIdempotencyKey(), signature };
    setSaving(true);
    try {
      const done = await apiPromoteClass(tenantId, cls.id, input, sent.current.key);
      sent.current = null;
      toast(describePromotionDone(done));
      onDone();
    } catch (err) {
      // Only an answer that never came (or a server failure) may have been applied: the retry keeps the key. A decided refusal drops it.
      if (!promotionOutcomeUnknown(err)) sent.current = null;
      toast(describePromotionError(err, plan.offRoll > 0), "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Promote"
      title={`Promote · ${sourceClass.name}`}
      blurb={PROMOTE_BLURB_API}
      width={720}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          {!truncated && (
            <Button variant="accent" onClick={() => void submit()} disabled={!rows || !mayApply || saving}>
              {saving ? "Applying…" : "Apply"}
            </Button>
          )}
        </>
      }
    >
      {error ? (
        <p className="text-[12.5px] text-warn-ink">Could not load the class: {error.message}</p>
      ) : !rows ? (
        <TableSkeleton rows={6} />
      ) : rows.length === 0 && !truncated ? (
        <p className="text-[12.5px] text-ink-muted">No active learners in {sourceClass.name} right now.</p>
      ) : (
        <PromoteClassView sourceClass={cls} years={years} rows={rows} mayTakeOffRoll={mayTakeOffRoll} truncated={truncated} onTarget={setTarget} onReset={resetToSuggested} />
      )}
    </Modal>
  );
}
