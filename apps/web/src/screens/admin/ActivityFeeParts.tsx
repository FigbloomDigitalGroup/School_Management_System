import { useMemo } from "react";
import { Link } from "react-router-dom";
import { apiListFees, formatMoney, listAcademicYears, type ApiFee } from "@figbloom/shared";
import { Button } from "../../components/ui/Button";
import { SelectField, TextField } from "../../components/ui/Field";
import { useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import {
  ACTIVITY_FEE_NOTE, MOVE_INVOICE_NOTE, activityFeesOf, feeAmountHint, type ActivityFeeForm, type MoveOffer,
} from "./ActivityFeesView";
import { pickYear, sortYears } from "./FeePeriodPick";

const feesKey = (tenantId: string, ...parts: string[]) => [tenantId, "activities", "fees", ...parts].join(":");

export interface ActivityFeeList {
  /** Every fee of the current academic year, as the API lists them; null until read, or when it could not be read. */
  fees: ApiFee[] | null;
  /** Why the fees could not be read (usually: no Finance read right); null when they were. */
  error: Error | null;
  loading: boolean;
}

/**
 * The school's fees for its current academic year, for the Activities screen (API build). Reading needs the Finance read right: without it the
 * API refuses and `error` says so, and the screen shows the activities as they are with the fee fields switched off. `enabled` false reads nothing.
 */
export function useActivityFeeList(enabled: boolean): ActivityFeeList {
  const { tenant } = useTenantSession();
  const yearsQ = useQuery(enabled ? feesKey(tenant.id, "years") : null, () => listAcademicYears(tenant.id), { staleTime: 60_000 });
  const year = pickYear(sortYears(yearsQ.data ?? []), null);
  const feesQ = useQuery(enabled && year ? feesKey(tenant.id, "list", year.id) : null, () => apiListFees(year!.id, tenant.id), { staleTime: 30_000 });
  const yearsDone = enabled && !yearsQ.loading && !yearsQ.error;
  return {
    // no academic year yet: there are no fees to pick, which is an answer, not a failure
    fees: enabled ? feesQ.data ?? (yearsDone && year === null ? [] : null) : null,
    error: enabled ? yearsQ.error ?? feesQ.error : null,
    loading: enabled && (yearsQ.loading || (year !== null && feesQ.loading)),
  };
}

/**
 * The fee and the price of an activity, in the activity editor (admin, API build): pick the activity fee to bill the members under and, if the
 * activity charges its own price, type it; blank charges the fee's own amount. Setting either needs the Fees write right, which the API checks
 * and says plainly when it is missing.
 */
export function ActivityFeeFields({ form, onChange, disabled, list, linkedFeeId }: {
  form: ActivityFeeForm;
  onChange: (next: ActivityFeeForm) => void;
  disabled: boolean;
  list: ActivityFeeList;
  /** The fee the activity is linked to now, so it is shown even when the list cannot be read or no longer holds it. */
  linkedFeeId: string | null;
}) {
  const { tenant } = useTenantSession();
  const money = (minor: number) => formatMoney(minor, tenant.country);
  const choices = useMemo(() => activityFeesOf(list.fees ?? []), [list.fees]);
  const chosen = choices.find((f) => f.id === form.feeId) ?? null;
  const options = [
    { value: "", label: "Not billed" },
    ...choices.map((f) => ({ value: f.id, label: f.name })),
    ...(linkedFeeId && !choices.some((f) => f.id === linkedFeeId) ? [{ value: linkedFeeId, label: "The fee it is linked to now" }] : []),
  ];
  const cannotRead = list.error !== null;
  const noFeeYet = list.fees !== null && choices.length === 0 && !linkedFeeId;

  return (
    <fieldset className="grid gap-3 rounded-lg border border-line-soft bg-page px-3 py-3">
      <legend className="px-1 text-small font-semibold">Billing</legend>
      <div className="grid gap-3.5" style={{ gridTemplateColumns: "1.4fr 1fr" }}>
        <SelectField
          id="act-fee"
          label="Fee"
          value={form.feeId}
          disabled={disabled || cannotRead || list.loading}
          onChange={(e) => onChange({ feeId: e.target.value, priceText: e.target.value === "" ? "" : form.priceText })}
          options={options}
          hint={chosen ? `Fee amount: ${feeAmountHint(chosen, money)}.` : undefined}
        />
        <TextField
          id="act-price"
          label="Price for each member (optional)"
          placeholder="The fee's amount"
          inputMode="numeric"
          value={form.priceText}
          disabled={disabled || cannotRead || form.feeId === ""}
          onChange={(e) => onChange({ ...form, priceText: e.target.value })}
        />
      </div>
      {cannotRead ? (
        <p className="text-[11.5px] leading-snug text-warn-ink">Could not read the fees: {list.error!.message} You can still change the other details.</p>
      ) : noFeeYet ? (
        <p className="text-[11.5px] leading-snug text-ink-faint">
          The school has no activity fee yet. Add one in <Link to={`/s/${tenant.slug}/admin/fee-structure`} className="font-semibold text-forest hover:underline">Fee structure</Link>, then link the activity to it here.
        </p>
      ) : (
        <p className="text-[11.5px] leading-snug text-ink-faint">{ACTIVITY_FEE_NOTE}</p>
      )}
    </fieldset>
  );
}

/**
 * Shown when the API refused to add learners because they are already in another activity of the same fee: who and where, whether the others of
 * the batch were added, and the choice to move them instead (add again with `replace: true`) or to leave them where they are.
 */
export function MoveOfferPanel({ offer, busy, onMove, onDismiss }: {
  offer: MoveOffer;
  busy: boolean;
  onMove: () => void;
  onDismiss: () => void;
}) {
  return (
    <div role="alert" className="mb-3 grid gap-2 rounded-lg border border-warn-ink/30 bg-warn-ink/5 p-3 text-[12.5px] leading-snug">
      <p className="font-semibold text-warn-ink">{offer.heading}</p>
      <ul className="grid gap-0.5">
        {offer.lines.map((line, i) => <li key={i}>{line}</li>)}
      </ul>
      {offer.addedNote && <p>{offer.addedNote}</p>}
      <p className="text-ink-muted">{MOVE_INVOICE_NOTE}</p>
      <div className="flex flex-wrap justify-end gap-2">
        <Button disabled={busy} onClick={onDismiss}>Leave them where they are</Button>
        <Button variant="primary" disabled={busy} onClick={onMove}>{busy ? "Moving…" : offer.moveLabel}</Button>
      </div>
    </div>
  );
}
