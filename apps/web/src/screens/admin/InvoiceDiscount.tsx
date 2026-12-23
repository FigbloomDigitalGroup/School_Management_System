import { useState, type FormEvent } from "react";
import { apiGiveInvoiceDiscount, type ApiInvoiceAdjustment, type ApiInvoiceView } from "@figbloom/shared";
import { Button } from "../../components/ui/Button";
import { TextField } from "../../components/ui/Field";
import {
  actionFingerprint, discountEntry, discountGivenMessage, discountNote, discountPreview, discountsGivenMinor, takenOffMinor, type DiscountInvoice, type DiscountMode,
} from "./InvoiceActionsView";

/** The invoice window's one way of sending a change (InvoiceActions.tsx `perform`): the same Idempotency-Key while unchanged, a message after. */
type Perform = <T>(busyId: string, fingerprint: string, call: (idempotencyKey: string) => Promise<T>, said: (after: T) => string, reset: () => void) => Promise<void>;

const MODES: ReadonlyArray<{ value: DiscountMode; label: string }> = [
  { value: "percent", label: "A percentage of the fees" },
  { value: "amount", label: "An amount" },
];

/**
 * "Give a discount" in the invoice window (InvoiceActions.tsx): a discount on this term's school fees, as a percentage of the fees or as an
 * amount, with a reason. Only shown to a person who may administer Fees (a school administrator). It checks what it can before sending
 * (discountEntry) and sends it through the window's own `perform`, so a retry reuses the window's Idempotency-Key and the window says the
 * answer and reads the invoice again. The figures it works from are the invoice as the window last read it; the API checks them again. "The fees"
 * are the invoice's lines less any taken off (migration 205), as the API takes them.
 */
export function DiscountForm({ tenantId, inv, adjustments, money, busy, perform, onProblem, onDone }: {
  tenantId: string;
  inv: ApiInvoiceView;
  adjustments: readonly ApiInvoiceAdjustment[];
  money: (cents: number) => string;
  busy: boolean;
  perform: Perform;
  onProblem: (message: string) => void;
  /** After the discount went through: the window closes the form. */
  onDone: () => void;
}) {
  const [mode, setMode] = useState<DiscountMode>("percent");
  const [value, setValue] = useState("");
  const [reason, setReason] = useState("");
  const given = discountsGivenMinor(adjustments);
  const base: DiscountInvoice = { ...inv, takenOffMinor: takenOffMinor(adjustments) };
  const preview = discountPreview(mode, value, base, money);

  function submit(e: FormEvent) {
    e.preventDefault();
    const entry = discountEntry(mode, value, reason, base, given, money);
    if (!entry.ok) { onProblem(entry.message); return; }
    const how = "percent" in entry.given ? `percent:${entry.given.percent}` : `amount:${entry.given.amountCents}`;
    void perform(
      "discount", actionFingerprint("discount", inv.id, [entry.expectedTotalCents, how, entry.reason]),
      (key) => apiGiveInvoiceDiscount(tenantId, inv.id, { expectedTotalCents: entry.expectedTotalCents, given: entry.given, reason: entry.reason, idempotencyKey: key }),
      (after) => discountGivenMessage(entry.discountCents, after.total_minor, money),
      onDone,
    );
  }

  return (
    <form onSubmit={submit} className="grid gap-3 rounded-lg border border-line bg-page px-4 py-3.5">
      <p className="text-[12.5px] leading-relaxed text-ink-muted">{discountNote(base, given, money)}</p>
      <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="How is the discount given?">
        {MODES.map((m) => (
          <button
            key={m.value}
            type="button"
            role="radio"
            aria-checked={mode === m.value}
            onClick={() => { if (mode !== m.value) { setMode(m.value); setValue(""); } }}
            className="rounded-full border px-3 py-1 text-[12px] font-medium"
            style={{ borderColor: mode === m.value ? "var(--accent)" : "#D3DAD5", background: mode === m.value ? "#FFF8F6" : "#fff" }}
          >
            {m.label}
          </button>
        ))}
      </div>
      <TextField
        id="inv-discount-value"
        label={mode === "percent" ? "Percentage of the fees" : "Discount"}
        inputMode="decimal"
        mono
        placeholder={mode === "percent" ? "e.g. 10" : "e.g. 1500"}
        value={value}
        onChange={(e) => setValue(e.target.value)}
        hint={preview || (mode === "percent" ? "Up to two decimals, for example 12.5. It is worked out to the nearest shilling." : "In whole shillings.")}
        autoFocus
      />
      <TextField id="inv-discount-reason" label="Why is it being given?" maxLength={300} placeholder="e.g. Second child in the school" value={reason} onChange={(e) => setReason(e.target.value)} />
      <div className="flex justify-end">
        <Button type="submit" variant="accent" disabled={busy}>{busy ? "Giving…" : "Give discount"}</Button>
      </div>
    </form>
  );
}
