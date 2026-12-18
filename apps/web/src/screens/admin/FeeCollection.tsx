import { useEffect, useState } from "react";
import {
  PAYMENT_METHODS, apiFetchBillingPreview, billTerm, fetchBillingInputs, formatMoney, learnerNameOf, onApi, paymentFormStart, planTermBilling, readPaymentEntry, recordPayment,
  searchPayableInvoices, today, userMessage,
  type FeeItem, type PayableInvoice, type PaymentMethodValue, type ProofToConfirm, type Term,
} from "@figbloom/shared";
import { Button } from "../../components/ui/Button";
import { Modal } from "../../components/ui/Modal";
import { SelectField, TextField } from "../../components/ui/Field";
import { Skeleton } from "../../components/ui/Skeleton";
import { useAsync } from "../../lib/useAsync";
import { BillingPreviewPanel } from "./BillingPreviewPanel";
import { billButtonLabel, previewView } from "./BillingPreviewView";

// ---------------------------------------------------------------- billing run

/** Fees are due on opening day; billing after that gives families two weeks rather than an instant "overdue". */
function defaultDueOn(term: Term, timeZone?: string): string {
  const inTwoWeeks = today(timeZone, new Date(Date.now() + 14 * 86400_000));
  return term.starts_on > inTwoWeeks ? term.starts_on : inTwoWeeks;
}

interface BillTermModalProps {
  term: Term; feeItems: FeeItem[]; tenantId: string; country: string;
  onClose: () => void; onBilled: (message: string) => void;
}

/**
 * The Bill learners window. On the API build the server plans the run (ApiBillTermModal: the invoices, totals and problems come from its
 * billing preview); on the Supabase build the browser plans it (LegacyBillTermModal, unchanged).
 */
export function BillTermModal(props: BillTermModalProps) {
  return onApi() ? <ApiBillTermModal {...props} /> : <LegacyBillTermModal {...props} />;
}

/**
 * API build. Shows what the server's own planner says billing the term would do now (`GET .../billing-preview`, which writes nothing) and
 * bills with the same planner (`billTerm`). Nothing is worked out in the browser: the invoices, the total, the totals per heading and per fee,
 * the new comers charged and the problems are the server's. When the server lists a problem the run is switched off, because it would refuse.
 */
function ApiBillTermModal({ term, tenantId, country, onClose, onBilled }: BillTermModalProps) {
  const [reload, setReload] = useState(0);
  const { data, loading, error } = useAsync(() => apiFetchBillingPreview(term.id, tenantId), [tenantId, term.id, reload], { cache: false });
  const [dueOn, setDueOn] = useState(() => defaultDueOn(term));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");

  const view = data ? previewView(data) : null;

  async function bill() {
    if (!view?.canBill || !dueOn) return;
    setSaving(true);
    setSaveError("");
    try {
      // the API client sends only the term and the due date: the server plans the invoices itself, so none are sent from here
      const { created, alreadyBilled: already } = await billTerm({ termId: term.id, dueOn, invoices: [] });
      onBilled(
        `${created.toLocaleString()} invoice${created === 1 ? "" : "s"} created for ${term.name}`
        + (already > 0 ? ` (${already.toLocaleString()} already billed by someone else)` : ""),
      );
    } catch (err) {
      // Nothing was saved: the run is one transaction, so it can simply be tried again (the preview below may now say why it was refused).
      setSaveError(userMessage(err));
      setReload((n) => n + 1);
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Fees"
      title={`Bill learners for ${term.name}`}
      blurb="One invoice per active learner, totalling the fees that apply to them. This is what the school's fee structure bills now."
      footNote="Changing the fee structure later doesn't change invoices already created. Learners who opt in to an optional fee after this run are charged by the next one."
      width={680}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="accent" disabled={!view?.canBill || !dueOn || saving} onClick={() => void bill()}>
            {billButtonLabel(view?.wouldCreate ?? 0, saving)}
          </Button>
        </>
      }
    >
      {error ? (
        <div className="grid gap-2">
          <p className="text-[13px] text-warn-ink">Could not check what billing would do: {userMessage(error)}</p>
          <div><Button onClick={() => setReload((n) => n + 1)}>Try again</Button></div>
        </div>
      ) : loading || !view ? (
        <div className="grid gap-2"><Skeleton className="h-4 w-64" /><Skeleton className="h-4 w-48" /><Skeleton className="h-4 w-56" /></div>
      ) : (
        <div className="grid gap-4">
          <BillingPreviewPanel view={view} country={country} />
          <TextField id="bill-due" label="Due date" type="date" value={dueOn} onChange={(e) => setDueOn(e.target.value)} error={saveError || undefined} />
        </div>
      )}
    </Modal>
  );
}

/**
 * Supabase build. Creates this term's invoices from its fee items, one per active learner,
 * with the same itemsForStudent() maths the parent's bill breakdown uses.
 * Learners already invoiced for the term are left alone, so running it again
 * after admitting new learners only bills the new ones.
 */
function LegacyBillTermModal({ term, feeItems, tenantId, country, onClose, onBilled }: BillTermModalProps) {
  const { data, loading, error } = useAsync(() => fetchBillingInputs(tenantId, term.id), [tenantId, term.id]);
  const [dueOn, setDueOn] = useState(() => defaultDueOn(term));
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");

  const plan = data ? planTermBilling(data.students, feeItems, data.invoiced) : null;

  async function bill() {
    if (!plan || !dueOn) return;
    setSaving(true);
    setSaveError("");
    try {
      const { created, alreadyBilled: already } = await billTerm({
        termId: term.id,
        dueOn,
        invoices: plan.invoices.map((i) => ({ student_id: i.student_id, total_cents: i.total_cents })),
      });
      onBilled(
        `${created.toLocaleString()} invoice${created === 1 ? "" : "s"} created for ${term.name}`
        + (already > 0 ? ` (${already.toLocaleString()} already billed by someone else)` : ""),
      );
    } catch (err) {
      // Nothing was saved: the run is one transaction, so it can simply be tried again.
      setSaveError(err instanceof Error ? err.message : "Could not create the invoices.");
    } finally {
      setSaving(false);
    }
  }

  const count = plan?.invoices.length ?? 0;

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Fees"
      title={`Bill learners for ${term.name}`}
      blurb="One invoice per active learner, totalling the fee items that apply to them."
      footNote="Editing fee items later doesn't change invoices already created."
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="accent" disabled={!plan || count === 0 || !dueOn || saving} onClick={() => void bill()}>
            {saving ? "Creating…" : `Create ${count.toLocaleString()} invoice${count === 1 ? "" : "s"}`}
          </Button>
        </>
      }
    >
      {error ? (
        <p className="text-[13px] text-warn-ink">Could not load learners: {error.message}</p>
      ) : loading || !plan ? (
        <div className="grid gap-2"><Skeleton className="h-4 w-64" /><Skeleton className="h-4 w-48" /><Skeleton className="h-4 w-56" /></div>
      ) : (
        <div className="grid gap-4">
          {feeItems.length === 0 ? (
            <p className="text-[13px] text-warn-ink">This term has no fee items yet. Add them first, then bill.</p>
          ) : (
            <ul className="grid gap-1.5 text-[13px] leading-relaxed">
              <li>
                <span className="font-semibold">{count.toLocaleString()}</span> learner{count === 1 ? "" : "s"} will be billed,{" "}
                <span className="font-mono font-medium">{formatMoney(plan.totalCents, country)}</span> in total.
              </li>
              {plan.alreadyBilled > 0 && (
                <li className="text-ink-muted">{plan.alreadyBilled.toLocaleString()} already have an invoice for this term and are left as they are.</li>
              )}
              {plan.nothingApplies > 0 && (
                <li className="text-ink-muted">{plan.nothingApplies.toLocaleString()} have no fee items that apply to them, so get no invoice.</li>
              )}
            </ul>
          )}
          <TextField id="bill-due" label="Due date" type="date" value={dueOn} onChange={(e) => setDueOn(e.target.value)} error={saveError || undefined} />
        </div>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------- record a payment

/**
 * The one way the office credits an invoice outside the M-Pesa prompt: cash
 * at the bursar's window, a bank slip, a cheque, or M-Pesa paid straight to
 * the school's paybill. Goes through record_payment(), which writes a real
 * payment (so the balance moves the same way an M-Pesa prompt moves it),
 * confirms the parent's uploaded proof when it came from one, and logs it.
 */
export function RecordPaymentModal({ termId, country, invoice: preset, proof, onClose, onRecorded }: {
  termId: string;
  country: string;
  invoice?: PayableInvoice;
  /** Recording the payment a parent's uploaded proof shows; confirms the proof too. */
  proof?: ProofToConfirm;
  onClose: () => void;
  onRecorded: (message: string) => void;
}) {
  const [invoice, setInvoice] = useState<PayableInvoice | undefined>(preset);
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<PayableInvoice[]>([]);
  const [searching, setSearching] = useState(false);
  // A pasted SMS fills the form in; never more than the balance, which record_payment would refuse anyway.
  const start = paymentFormStart(proof, preset?.balanceCents);
  const [amount, setAmount] = useState(start.amount);
  const [method, setMethod] = useState<PaymentMethodValue>(start.method);
  const [reference, setReference] = useState(start.reference);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");

  useEffect(() => {
    if (invoice) return;
    const q = query.trim();
    if (q.length < 2) { setResults([]); return; }
    setSearching(true);
    const timer = setTimeout(() => {
      searchPayableInvoices(termId, q).then(setResults).catch(() => setResults([])).finally(() => setSearching(false));
    }, 250);
    return () => clearTimeout(timer);
  }, [query, invoice, termId]);

  const m = PAYMENT_METHODS.find((x) => x.value === method)!;

  async function save() {
    if (!invoice) return;
    setError("");
    // whole shillings (FIG-1334), except exactly what's still owed, so a balance left with cents can be cleared
    const entry = readPaymentEntry({ amount, method, reference, balanceCents: invoice.balanceCents, country });
    if (!entry.ok) { setError(entry.message); return; }
    setSaving(true);
    try {
      await recordPayment({ invoiceId: invoice.id, cents: entry.cents, method, reference, proofId: proof?.id });
      onRecorded(`${formatMoney(entry.cents, country)} recorded for ${learnerNameOf(invoice.studentName)}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not record the payment.");
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Fees"
      title={proof ? "Confirm payment proof" : "Record a payment"}
      blurb={proof
        ? proof.smsText
          ? "Find this code on the school's M-Pesa or bank statement before confirming. The balance only moves once the payment is recorded."
          : `Check ${proof.fileName ?? "the proof"} and enter what it shows. The balance only moves once the payment is recorded.`
        : "For money received outside the M-Pesa prompt in the app."}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="accent" disabled={!invoice || saving} onClick={() => void save()}>
            {saving ? "Recording…" : proof ? "Confirm and record" : "Record payment"}
          </Button>
        </>
      }
      width={540}
    >
      <div className="grid gap-3.5">
        {invoice ? (
          <div className="flex items-start justify-between gap-3 rounded-lg border border-line bg-page px-3.5 py-3">
            <div className="min-w-0">
              <div className="truncate text-[13.5px] font-semibold">{invoice.studentName}</div>
              <div className="text-[12px] text-ink-faint">{invoice.cls}</div>
            </div>
            <div className="text-right">
              <div className="text-[11px] text-ink-faint">Balance</div>
              <div className="font-mono text-[13px] font-medium">{formatMoney(invoice.balanceCents, country)}</div>
              {!preset && (
                <button type="button" onClick={() => { setInvoice(undefined); setQuery(""); }} className="mt-1 text-[12px] font-semibold text-forest hover:underline">Change</button>
              )}
            </div>
          </div>
        ) : (
          <div>
            <TextField id="pay-search" label="Learner" placeholder="Name or admission number" value={query} onChange={(e) => setQuery(e.target.value)}
              hint={searching ? "Searching…" : query.trim().length >= 2 && results.length === 0 ? "No invoice this term matches." : undefined} />
            {results.length > 0 && (
              <ul className="mt-1.5 overflow-hidden rounded-lg border border-line">
                {results.map((r) => (
                  <li key={r.id}>
                    <button type="button" onClick={() => setInvoice(r)}
                      className="flex w-full items-center justify-between gap-3 border-b border-line-soft px-3.5 py-2.5 text-left last:border-0 hover:bg-page">
                      <span className="min-w-0"><span className="block truncate text-[13px] font-medium">{r.studentName}</span><span className="text-[11.5px] text-ink-faint">{r.cls}</span></span>
                      <span className="font-mono text-[12.5px]">{formatMoney(r.balanceCents, country)}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}

        {proof?.smsText && (
          <div>
            <span className="mb-1 block text-[12px] font-semibold">Message the parent pasted</span>
            <pre className="whitespace-pre-wrap rounded-md bg-sunken px-3 py-2 font-mono text-[12px] text-ink-muted">{proof.smsText}</pre>
          </div>
        )}
        {proof?.note && <p className="rounded-md bg-sunken px-3 py-2 text-[12.5px] text-ink-muted">Parent's note: {proof.note}</p>}

        <TextField id="pay-amount" label="Amount received" inputMode="decimal" mono placeholder="e.g. 15000" value={amount} onChange={(e) => setAmount(e.target.value)} />
        <SelectField id="pay-method" label="How it was paid" value={method} onChange={(e) => setMethod(e.target.value as PaymentMethodValue)}
          options={PAYMENT_METHODS.map((x) => ({ value: x.value, label: x.label }))} />
        <TextField id="pay-ref" label={m.refLabel} mono value={reference} onChange={(e) => setReference(e.target.value)} hint={error ? undefined : m.refHint} error={error || undefined} />
      </div>
    </Modal>
  );
}
