import { useEffect, useRef, useState } from "react";
import {
  PROMOTION_MAX_LEARNERS, apiFetchPromotionTargets, apiPromoteClass, defaultPromotionTarget, describePromotionConfirm, describePromotionDone,
  describePromotionError, fetchPromotionRoster, newIdempotencyKey, planPromotion, promotionOutcomeUnknown, promotionSignature,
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
 * the reason stored), and a learner left at "Stay" is not named at all. Nobody is sent a notice and there is no exam-mean control, because
 * the API has neither. The Supabase window (PromoteClass.tsx) is unchanged.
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
  const [error, setError] = useState<Error | null>(null);
  const [saving, setSaving] = useState(false);
  // The key of the last Apply, with what it sent. The same choices again (a retry after no answer) send the same key; any change of choice, and
  // any answer from the server that says the call was decided, starts a new one.
  const sent = useRef<{ key: string; signature: string } | null>(null);

  useEffect(() => {
    let alive = true;
    Promise.all([fetchPromotionRoster(sourceClass.id), apiFetchPromotionTargets(tenantId, sourceClass.id)])
      .then(([roster, targets]) => {
        if (!alive) return;
        const target = defaultPromotionTarget(sourceClass, targets);
        setYears(targets);
        setRows(roster.map((s) => ({ id: s.id, full_name: s.full_name, admission_no: s.admission_no, target })));
      })
      .catch((err: Error) => { if (alive) setError(err); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sourceClass.id, tenantId]);

  function setTarget(learnerId: string, target: string) {
    setRows((rs) => (rs ?? []).map((r) => (r.id === learnerId ? { ...r, target } : r)));
  }

  function resetToSuggested() {
    const target = defaultPromotionTarget(sourceClass, years);
    setRows((rs) => (rs ?? []).map((r) => ({ ...r, target })));
  }

  const plan = planPromotion(sourceClass.id, rows ?? []);
  const named = plan.moved + plan.offRoll;

  async function submit() {
    if (!rows || named === 0) return;
    if (named > PROMOTION_MAX_LEARNERS) {
      toast(`At most ${PROMOTION_MAX_LEARNERS} learners can be promoted at a time. Leave some at Stay and promote them in a second round.`, "error");
      return;
    }
    if (!(await confirmDialog({
      title: `Apply this to ${sourceClass.name}?`,
      body: describePromotionConfirm(plan),
      confirmLabel: "Apply",
    }))) return;

    const signature = promotionSignature(plan);
    if (sent.current?.signature !== signature) sent.current = { key: newIdempotencyKey(), signature };
    setSaving(true);
    try {
      const done = await apiPromoteClass(tenantId, sourceClass.id, { moves: plan.moves, leavers: plan.leavers, graduates: plan.graduates }, sent.current.key);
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
          <Button variant="accent" onClick={() => void submit()} disabled={!rows || named === 0 || named > PROMOTION_MAX_LEARNERS || saving}>
            {saving ? "Applying…" : "Apply"}
          </Button>
        </>
      }
    >
      {error ? (
        <p className="text-[12.5px] text-warn-ink">Could not load the class: {error.message}</p>
      ) : !rows ? (
        <TableSkeleton rows={6} />
      ) : rows.length === 0 ? (
        <p className="text-[12.5px] text-ink-muted">No active learners in {sourceClass.name} right now.</p>
      ) : (
        <PromoteClassView sourceClass={sourceClass} years={years} rows={rows} onTarget={setTarget} onReset={resetToSuggested} />
      )}
    </Modal>
  );
}
