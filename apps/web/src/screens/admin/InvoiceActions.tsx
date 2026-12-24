import { Fragment, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import {
  apiAddInvoiceCharge, apiAddMissedFees, apiChangeInvoiceLineAmount, apiChangeInvoiceTotal, apiCreateFee, apiFetchInvoiceDetail, apiInvoiceRights,
  apiListFeeCategories, apiMaySendInvoices, apiSetInvoiceDueDate, apiVoidInvoice, formatMoney, formatShortDate, newIdempotencyKey, parseShillings, userMessage,
  voidFeeCharge, type ApiFeeCategory, type PayableInvoice,
} from "@figbloom/shared";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { confirmDialog, promptDialog } from "../../components/ui/Confirm";
import { Mono } from "../../components/ui/DataTable";
import { SelectField, TextField } from "../../components/ui/Field";
import { Modal } from "../../components/ui/Modal";
import { Skeleton } from "../../components/ui/Skeleton";
import { invalidate, useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import type { FeeStatementLink } from "./FeeStatementReport";
import { categoryChoices } from "./FeeStructureView";
import { SendInvoicesModal } from "./SendInvoicesModal";
import {
  VOID_NOTE, actionFingerprint, adjustmentLine, availableActions, customFeeNameTaken, chargeAddedMessage, chargeCancelledMessage, chargeEntry, chargeRows, dayLabel,
  dueDateEntry, dueDateMessage, feeEditEntry, feeEditPreview, feeEditedMessage, invoiceVoidedMessage, keyForAction, lineGroups, lineNameMap, mayCancelCharges,
  mayEditFees, reasonEntry, statusView, takenOffLineIds, totalChangeNote,
  totalChangedMessage, totalEntry, totalFloorNote, totalRows, voidCheck, type ActionKey, type InvoiceActionKind,
} from "./InvoiceActionsView";
import { DiscountForm } from "./InvoiceDiscount";
import { PrintInvoiceModal } from "./InvoicePrint";

/** Starts with `${tenantId}:fees:` so the Fees page's own refresh() reads the invoice again too. */
const invoiceKey = (tenantId: string, ...parts: string[]) => [tenantId, "fees", "invoice", ...parts].join(":");

/**
 * One learner's invoice (opened from a learner's name or the Invoice button on the Fees page, and from a learner's name on the fee reports and
 * the People page): what it is made of, fee by fee, what has been paid, a way to the learner's fee statement across all terms, and the changes
 * an office may make to it: a new amount for one of its fees (Edit, next to the fee: no reason, and the fee simply shows the new amount, owner
 * decision 23 Dec 2026), a new due date, an extra charge, cancelling a charge, a new total (a waiver, a discount or a correction) and voiding it. Each change shows only to a person who holds the right for it, and says in a line when it will be refused. "Send to
 * parents" (a person who may write to Fees, and not for a voided invoice) opens the send window over this one: e-mail, text and the rest, with what
 * really happened said afterwards. There is no
 * delete: a voided invoice stays on record, marked void with the reason, and the next Bill learners run bills the learner again. A fee taken off
 * the invoice (Fees page, "Take a fee off invoices") is deleted from it for good since migration 212 (owner decision, 24 Dec 2026), so it is
 * simply not listed. Only a voided invoice can still hold a fee taken off the old way (before migration 212): that one stays in the list of
 * fees, struck through and marked "Taken off", is not in the fees figure the headings and the discount are worked out from, and the change of
 * the total that took it off is listed with the others.
 *
 * Sending twice by accident is safe: one Idempotency-Key is kept for as long as a request is unchanged and is dropped once a change went through.
 */
export function InvoiceModal({ invoice, termName, tenantId, country, onClose, onChanged, onRecordPayment }: {
  /** `admissionNo`, when the list knows it, goes with the learner to their fee statement. */
  invoice: { id: string; studentName: string; cls: string; admissionNo?: string | null };
  termName: string;
  tenantId: string;
  country: string;
  onClose: () => void;
  /** After any change: the Fees page behind reads its figures again and says the message. The window stays open. */
  onChanged: (message: string) => void;
  /**
   * Record a payment against this invoice, offered while it has a balance (the usual next step after looking a learner up). The page closes
   * this window and opens its payment window on the invoice. Absent where the page has no payment window: the button is not shown.
   */
  onRecordPayment?: (invoice: PayableInvoice) => void;
}) {
  const { tenant } = useTenantSession();
  const navigate = useNavigate();
  const detailQ = useQuery(invoiceKey(tenantId, invoice.id), () => apiFetchInvoiceDetail(tenantId, invoice.id), { staleTime: 0 });
  const rightsQ = useQuery(invoiceKey(tenantId, "rights"), () => apiInvoiceRights(tenantId), { staleTime: 60_000 });
  const maySendQ = useQuery(invoiceKey(tenantId, "may-send"), () => apiMaySendInvoices(tenantId), { staleTime: 60_000 });

  const [active, setActive] = useState<InvoiceActionKind | null>(null);
  // the school's headings, read only once "Add custom fee" is open (under the key Fee structure reads them with)
  const categoriesQ = useQuery(active === "custom_fee" ? `${tenantId}:fee-structure:headings` : null, () => apiListFeeCategories(tenantId), { staleTime: 60_000 });
  // the send and print windows are shown instead of this one (not over it), so Escape closes only the window in front
  const [sending, setSending] = useState(false);
  const [printing, setPrinting] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [dueText, setDueText] = useState("");
  const [customFeeName, setCustomFeeName] = useState("");
  const [customFeeAmount, setCustomFeeAmount] = useState("");
  const [customFeeCategory, setCustomFeeCategory] = useState("");
  const [chargeAmount, setChargeAmount] = useState("");
  const [chargeReason, setChargeReason] = useState("");
  const [totalText, setTotalText] = useState("");
  const [totalReason, setTotalReason] = useState("");
  const [voidReason, setVoidReason] = useState("");
  // the fee being edited, and its amount as typed (whole shillings)
  const [feeEdit, setFeeEdit] = useState<{ lineId: string; text: string } | null>(null);
  const keyRef = useRef<ActionKey | null>(null);
  // set at once, before the next render, so a second click on the same frame cannot send a second request
  const inFlight = useRef(false);
  const bannerRef = useRef<HTMLDivElement>(null);

  const money = (cents: number) => formatMoney(cents, country);
  const detail = detailQ.data;
  const inv = detail?.invoice ?? null;
  const rights = rightsQ.data ?? null;
  const voided = inv?.status === "voided";
  const choices = inv && rights ? availableActions(inv, rights) : [];
  const voidState = inv ? voidCheck(inv, money) : null;

  // a message that appears while the person is further down the window is brought into view
  useEffect(() => {
    if (failure || notice) bannerRef.current?.scrollIntoView?.({ block: "nearest" });
  }, [failure, notice]);

  function toggle(kind: InvoiceActionKind) {
    if (!inv) return;
    setFailure(null);
    setNotice(null);
    if (active === kind) { setActive(null); return; }
    if (kind === "due") setDueText(inv.due_on);
    setActive(kind);
  }

  /** One change: the same key while it is unchanged, a message and a fresh read of the invoice when it went through, the refusal in words when not. */
  async function perform<T>(busyId: string, fingerprint: string, call: (idempotencyKey: string) => Promise<T>, said: (after: T) => string, reset: () => void) {
    if (busy || inFlight.current) return;
    inFlight.current = true;
    setFailure(null);
    setNotice(null);
    setBusy(busyId);
    keyRef.current = keyForAction(keyRef.current, fingerprint, newIdempotencyKey);
    try {
      const after = await call(keyRef.current.key);
      keyRef.current = null;
      const message = said(after);
      setNotice(message);
      reset();
      invalidate(invoiceKey(tenantId, invoice.id));
      onChanged(message);
    } catch (err) {
      setFailure(userMessage(err));
      // the figures on screen may be the reason (the total changed meanwhile): read them again
      detailQ.retry();
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
  }

  function submitDue(e: FormEvent) {
    e.preventDefault();
    if (!inv) return;
    const entry = dueDateEntry(dueText, inv.due_on);
    if (!entry.ok) { setFailure(entry.message); return; }
    void perform("due", actionFingerprint("due", inv.id, [entry.dueOn]), () => apiSetInvoiceDueDate(tenantId, inv.id, entry.dueOn), () => dueDateMessage(entry.dueOn), () => setActive(null));
  }

  async function submitCustomFee(e: FormEvent) {
    e.preventDefault();
    if (!inv || busy || inFlight.current) return;
    const name = customFeeName.trim();
    if (!name) { setFailure("Give the fee a name, for example Tuition fee."); return; }
    if (name.length > 120) { setFailure("Keep the fee name to 120 characters."); return; }
    const taken = detail ? customFeeNameTaken(detail.lines, name) : null;
    if (taken) { setFailure(taken); return; }
    const parsed = parseShillings(customFeeAmount);
    if (!parsed.ok) { setFailure(parsed.message); return; }
    if (parsed.cents <= 0) { setFailure("Enter an amount above zero, in whole shillings."); return; }
    inFlight.current = true;
    setFailure(null);
    setNotice(null);
    setBusy("custom_fee");
    try {
      const created = await apiCreateFee({
        name,
        categoryId: customFeeCategory || null,
        // one amount, this term's: billed on this invoice, once (Fee structure can give it other terms and bill it every term)
        frequency: "one_off",
        appliesTo: "learner",
        learnerId: inv.learner_id,
        amounts: [{ termId: inv.term_id, amountCents: parsed.cents }],
      }, tenantId);
      let message = `${name} (${money(parsed.cents)}) saved for ${invoice.studentName}.`;
      try {
        const run = await apiAddMissedFees({ termId: inv.term_id, feeIds: [created.id] }, tenantId);
        if (run.lines_added > 0) {
          message = `${name} (${money(parsed.cents)}) added to this invoice.`;
        } else if (run.same_name_skipped > 0) {
          message = `${name} saved for ${invoice.studentName}, but this invoice already has a line named "${name}", so it was not added twice. Use a different name (like "Additional tuition") or change the invoice total.`;
        }
      } catch (err) {
        message = `${name} was saved for ${invoice.studentName}, but could not be added to this invoice automatically: ${userMessage(err)} Use Add missed fees on the Fees page.`;
      }
      setNotice(message);
      setCustomFeeName("");
      setCustomFeeAmount("");
      setCustomFeeCategory("");
      setActive(null);
      invalidate(invoiceKey(tenantId, invoice.id));
      invalidate(`${tenantId}:fee-structure:`);
      onChanged(message);
    } catch (err) {
      setFailure(userMessage(err));
    } finally {
      inFlight.current = false;
      setBusy(null);
    }
  }

  function submitCharge(e: FormEvent) {
    e.preventDefault();
    if (!inv) return;
    const entry = chargeEntry(chargeAmount, chargeReason);
    if (!entry.ok) { setFailure(entry.message); return; }
    void perform(
      "charge", actionFingerprint("charge", inv.id, [entry.amountCents, entry.reason]),
      (key) => apiAddInvoiceCharge(tenantId, inv.id, { amountCents: entry.amountCents, reason: entry.reason, idempotencyKey: key }),
      (after) => chargeAddedMessage(entry.amountCents, after.total_minor, money),
      () => { setChargeAmount(""); setChargeReason(""); setActive(null); },
    );
  }

  function submitTotal(e: FormEvent) {
    e.preventDefault();
    if (!inv) return;
    const entry = totalEntry(totalText, totalReason, inv, money);
    if (!entry.ok) { setFailure(entry.message); return; }
    void perform(
      "total", actionFingerprint("total", inv.id, [entry.expectedTotalCents, entry.newTotalCents, entry.reason]),
      (key) => apiChangeInvoiceTotal(tenantId, inv.id, { expectedTotalCents: entry.expectedTotalCents, newTotalCents: entry.newTotalCents, reason: entry.reason, idempotencyKey: key }),
      (after) => totalChangedMessage(after.total_minor, money),
      () => { setTotalText(""); setTotalReason(""); setActive(null); },
    );
  }

  function startFeeEdit(lineId: string) {
    const line = detail?.lines.find((l) => l.id === lineId);
    if (!line || busy) return;
    setFailure(null);
    setNotice(null);
    setFeeEdit({ lineId, text: String(line.amount_minor / 100) });
  }

  function submitFeeEdit(e: FormEvent) {
    e.preventDefault();
    if (!inv || !feeEdit) return;
    const line = detail?.lines.find((l) => l.id === feeEdit.lineId);
    if (!line) return;
    const entry = feeEditEntry(feeEdit.text, line.amount_minor, inv, money);
    if (!entry.ok) { setFailure(entry.message); return; }
    void perform(
      "fee", actionFingerprint("fee", inv.id, [line.id, entry.expectedAmountCents, entry.newAmountCents]),
      (key) => apiChangeInvoiceLineAmount(tenantId, inv.id, line.id, { expectedAmountCents: entry.expectedAmountCents, newAmountCents: entry.newAmountCents, idempotencyKey: key }),
      (after) => feeEditedMessage(line.name, entry.newAmountCents, after.total_minor, money),
      () => setFeeEdit(null),
    );
  }

  async function submitVoid(e: FormEvent) {
    e.preventDefault();
    if (!inv || busy) return;
    const entry = reasonEntry(voidReason, "the invoice is being voided");
    if (!entry.ok) { setFailure(entry.message); return; }
    const sure = await confirmDialog({
      title: `Void ${invoice.studentName}'s invoice?`,
      body: VOID_NOTE,
      confirmLabel: "Void invoice",
      danger: true,
    });
    if (!sure) return;
    await perform(
      "void", actionFingerprint("void", inv.id, [entry.reason]),
      (key) => apiVoidInvoice(tenantId, inv.id, { reason: entry.reason, idempotencyKey: key }),
      () => invoiceVoidedMessage(invoice.studentName),
      () => { setVoidReason(""); setActive(null); },
    );
  }

  async function cancelCharge(chargeId: string, label: string, amountMinor: number) {
    if (!inv || busy) return;
    setFailure(null);
    setNotice(null);
    const answer = await promptDialog({
      title: `Cancel the charge "${label}"?`,
      body: "The amount comes off the invoice. The charge stays on record, marked cancelled.",
      label: "Why is it being cancelled?",
      placeholder: "e.g. Charged by mistake",
      confirmLabel: "Cancel charge",
      required: true,
    });
    if (answer === null) return;
    const entry = reasonEntry(answer, "the charge is being cancelled");
    if (!entry.ok) { setFailure(entry.message); return; }
    await perform(
      `cancel:${chargeId}`, actionFingerprint("cancel", inv.id, [chargeId, entry.reason]),
      (key) => voidFeeCharge(chargeId, entry.reason, inv.id, key),
      () => chargeCancelledMessage(label, amountMinor, money),
      () => {},
    );
  }

  const loadError = detailQ.error;
  const takenOff = detail ? takenOffLineIds(detail.adjustments) : new Set<string>();
  const lineNames = detail ? lineNameMap(detail.lines) : undefined;
  const groups = detail ? lineGroups(detail.lines, takenOff) : [];
  const charges = detail ? chargeRows(detail.charges) : [];
  const status = inv ? statusView(inv) : null;
  const mayCancel = inv && rights ? mayCancelCharges(inv, rights) : false;
  const mayEdit = inv && rights ? mayEditFees(inv, rights) : false;
  const editedLine = feeEdit && detail ? detail.lines.find((l) => l.id === feeEdit.lineId) ?? null : null;
  const feePreview = inv && feeEdit && editedLine ? feeEditPreview(feeEdit.text, editedLine.amount_minor, inv, money) : "";
  const typedTotal = totalText.trim() === "" ? null : parseShillings(totalText);
  const totalPreview = inv && typedTotal?.ok ? totalChangeNote(typedTotal.cents, inv.total_minor, money) : "";

  return (
    <>
    <Modal
      open={!sending && !printing}
      onClose={onClose}
      eyebrow="Invoice"
      title={invoice.studentName}
      blurb={`${invoice.cls && invoice.cls !== "—" ? `${invoice.cls} · ` : ""}${termName}`}
      width={740}
      actions={
        <>
          {inv && !voided && maySendQ.data === true && <Button onClick={() => setSending(true)}>Send to parents</Button>}
          {inv && (
            <Button onClick={() => setPrinting(true)}>Print invoice</Button>
          )}
          {inv && (
            <Button
              onClick={() => {
                const state: FeeStatementLink = { learner: { id: inv.learner_id, name: invoice.studentName, admissionNo: invoice.admissionNo ?? null } };
                navigate(`/s/${tenant.slug}/admin/fee-statement`, { state });
              }}
            >
              Fee statement, every term
            </Button>
          )}
          <Button onClick={onClose}>Close</Button>
          {inv && !voided && inv.balance_minor > 0 && onRecordPayment && (
            <Button
              variant="accent"
              onClick={() => onRecordPayment({ id: inv.id, studentName: invoice.studentName, cls: invoice.cls, balanceCents: inv.balance_minor })}
            >
              Record payment
            </Button>
          )}
        </>
      }
    >
      <div className="grid gap-4">
        {(failure || notice) && (
          <div ref={bannerRef} className="sticky top-0 z-10 grid gap-2 bg-white">
            {failure && <p role="alert" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] leading-relaxed text-warn-ink">{failure}</p>}
            {notice && <p role="status" className="rounded-lg border border-line bg-sunken px-3 py-2.5 text-[12.5px] leading-relaxed">{notice}</p>}
          </div>
        )}

        {loadError && !detail && (
          <p role="alert" className="text-[12.5px] text-warn-ink">
            Could not load the invoice: {loadError.message.replace(/\.?$/, ".")} <Button onClick={() => detailQ.retry()}>Try again</Button>
          </p>
        )}
        {!loadError && !detail && <Skeleton className="h-40 w-full" />}

        {inv && status && (
          <>
            <div className="grid gap-3 rounded-lg border border-line bg-page px-4 py-3" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(110px, 1fr))" }}>
              <Fact label="Status"><Badge tone={status.tone}>{status.label}</Badge></Fact>
              <Fact label="Due">{dayLabel(inv.due_on)}</Fact>
              <Fact label="Billed"><Mono>{money(inv.total_minor)}</Mono></Fact>
              <Fact label="Paid"><Mono>{money(inv.paid_minor)}</Mono></Fact>
              {!voided && <Fact label="Balance"><Mono>{money(inv.balance_minor)}</Mono></Fact>}
            </div>

            {voided && (
              <p role="note" className="rounded-lg border border-line bg-sunken px-3 py-2.5 text-[12.5px] leading-relaxed">
                This invoice was voided on {dayLabel(inv.voided_at)}. Reason: {inv.void_reason ?? "none given"}. It stays on record and can't be changed.
              </p>
            )}

            <section aria-label="What the invoice is made of" className="grid gap-2">
              <h3 className="text-small font-semibold">Fees on this invoice</h3>
              {groups.length === 0 ? (
                <p className="text-[12.5px] text-ink-muted">There are no fee lines on this invoice.</p>
              ) : (
                <div className="overflow-hidden rounded-lg border border-line">
                  <table className="w-full border-collapse text-left text-[13px]">
                    <tbody>
                      {groups.map((g) => (
                        <GroupRows
                          key={g.heading}
                          heading={g.heading}
                          subtotal={money(g.subtotalMinor)}
                          lines={g.lines.map((l) => ({ id: l.id, name: l.name, amount: money(l.amount_minor), takenOff: takenOff.has(l.id), editable: mayEdit && !takenOff.has(l.id) }))}
                          editingId={editedLine?.id ?? null}
                          editDisabled={busy !== null}
                          onEdit={startFeeEdit}
                          editor={feeEdit && editedLine && (
                            <form onSubmit={submitFeeEdit} className="grid gap-2">
                              <TextField
                                id="inv-fee-amount"
                                label={`New amount for ${editedLine.name}`}
                                inputMode="decimal"
                                mono
                                placeholder="e.g. 12000"
                                value={feeEdit.text}
                                onChange={(e) => setFeeEdit({ lineId: feeEdit.lineId, text: e.target.value })}
                                hint={feePreview}
                                autoFocus
                              />
                              <div className="flex justify-end gap-2">
                                <Button type="button" onClick={() => setFeeEdit(null)} disabled={busy === "fee"}>Cancel</Button>
                                <Button type="submit" variant="accent" disabled={busy !== null}>{busy === "fee" ? "Saving…" : "Save"}</Button>
                              </div>
                            </form>
                          )}
                        />
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
              <dl className="grid justify-items-end gap-1 pt-1 text-[13px]">
                {totalRows(inv, detail?.adjustments ?? []).map((r) => (
                  <div key={r.label} className="flex w-full max-w-xs justify-between gap-6" style={r.strong ? { fontWeight: 600 } : undefined}>
                    <dt className="text-ink-muted">{r.label}</dt>
                    <dd className={`font-mono ${r.tone === "warn" ? "text-warn-ink" : ""}`}>{money(r.amountMinor)}</dd>
                  </div>
                ))}
              </dl>
            </section>

            {charges.length > 0 && (
              <section aria-label="Charges" className="grid gap-2 border-t border-line-soft pt-3">
                <h3 className="text-small font-semibold">Charges added to this invoice</h3>
                <ul className="grid gap-1.5">
                  {charges.map((c) => (
                    <li key={c.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-line-soft px-3 py-2 text-[13px]">
                      <span className="min-w-0 flex-1" style={c.cancelled ? { textDecoration: "line-through", opacity: 0.7 } : undefined}>
                        {c.reason}
                        <span className="ml-2 text-[12px] text-ink-faint">{formatShortDate(c.addedAt)}</span>
                      </span>
                      <span className="font-mono" style={c.cancelled ? { textDecoration: "line-through", opacity: 0.7 } : undefined}>{money(c.amountMinor)}</span>
                      {c.cancelled
                        ? <Badge>{c.cancelReason ? `Cancelled: ${c.cancelReason}` : "Cancelled"}</Badge>
                        : mayCancel && <Button onClick={() => void cancelCharge(c.id, c.reason, c.amountMinor)} disabled={busy !== null}>{busy === `cancel:${c.id}` ? "Cancelling…" : "Cancel charge"}</Button>}
                    </li>
                  ))}
                </ul>
              </section>
            )}

            {detail && detail.adjustments.length > 0 && (
              <section aria-label="Changes to the total" className="grid gap-1.5 border-t border-line-soft pt-3">
                <h3 className="text-small font-semibold">Changes to the total</h3>
                <ul className="grid gap-1 text-[12.5px] text-ink-muted">
                  {detail.adjustments.map((a) => <li key={a.id}>{dayLabel(a.created_at)}: {adjustmentLine(a, money, lineNames)}</li>)}
                </ul>
              </section>
            )}

            {!voided && (
              <section aria-label="Change this invoice" className="grid gap-3 border-t border-line-soft pt-3">
                <h3 className="text-small font-semibold">Change this invoice</h3>
                {!rights ? (
                  rightsQ.error
                    ? <p className="text-[12.5px] text-ink-muted">Could not check what you may change here. Close this window and open it again.</p>
                    : <Skeleton className="h-8 w-64" />
                ) : choices.length === 0 ? (
                  <p className="text-[12.5px] text-ink-muted">You can look at this invoice but not change it. Ask someone who manages Fees.</p>
                ) : (
                  <>
                    <div className="flex flex-wrap gap-2">
                      {choices.map((c) => (
                        <Button
                          key={c.kind}
                          aria-pressed={active === c.kind}
                          variant={active === c.kind ? "primary" : "secondary"}
                          disabled={busy !== null || (c.kind === "void" && voidState !== null && !voidState.allowed)}
                          onClick={() => toggle(c.kind)}
                        >
                          {c.label}
                        </Button>
                      ))}
                    </div>
                    {voidState && !voidState.allowed && rights.administer && (
                      <p className="text-[12px] leading-relaxed text-ink-muted">Void invoice isn't available: {voidState.why}</p>
                    )}

                    {active === "custom_fee" && (
                      <form onSubmit={(e) => void submitCustomFee(e)} className="grid gap-3 rounded-lg border border-line bg-page px-4 py-3.5">
                        <p className="text-[12.5px] leading-relaxed text-ink-muted">
                          Add a fee with a custom amount for {invoice.studentName} only (for example tuition or extra coaching). It is added straight to this invoice under its heading, once, and saved in Fee structure as a one-off fee for {invoice.studentName}. To bill it every term, give it other terms' amounts there and set Billed to Every term.
                        </p>
                        <TextField id="inv-custom-fee-name" label="Fee name" maxLength={120} placeholder="e.g. Tuition fee" value={customFeeName} onChange={(e) => setCustomFeeName(e.target.value)} autoFocus />
                        <div className="grid gap-3 sm:grid-cols-2">
                          <SelectField
                            id="inv-custom-fee-category"
                            label="Heading"
                            value={customFeeCategory}
                            options={categoryChoices((categoriesQ.data ?? []) as ApiFeeCategory[], "")}
                            onChange={(e) => setCustomFeeCategory(e.target.value)}
                          />
                          <TextField id="inv-custom-fee-amount" label="Custom amount" inputMode="decimal" mono placeholder="e.g. 12500" hint="Whole shillings." value={customFeeAmount} onChange={(e) => setCustomFeeAmount(e.target.value)} />
                        </div>
                        <FormButtons busy={busy === "custom_fee"} label="Add custom fee" busyLabel="Adding…" />
                      </form>
                    )}

                    {active === "due" && (
                      <form onSubmit={submitDue} className="grid gap-3 rounded-lg border border-line bg-page px-4 py-3.5">
                        <TextField id="inv-due" label="New due date" type="date" value={dueText} onChange={(e) => setDueText(e.target.value)} autoFocus />
                        <FormButtons busy={busy === "due"} label="Change due date" busyLabel="Saving…" />
                      </form>
                    )}

                    {active === "charge" && (
                      <form onSubmit={submitCharge} className="grid gap-3 rounded-lg border border-line bg-page px-4 py-3.5">
                        <p className="text-[12.5px] leading-relaxed text-ink-muted">An extra amount on this invoice, for something not in the fee structure. It goes on this term's invoice only, and the family pays it with the rest.</p>
                        <TextField id="inv-charge-amount" label="Amount" inputMode="decimal" mono placeholder="e.g. 500" value={chargeAmount} onChange={(e) => setChargeAmount(e.target.value)} autoFocus />
                        <TextField id="inv-charge-reason" label="What is it for?" maxLength={200} placeholder="e.g. School trip" value={chargeReason} onChange={(e) => setChargeReason(e.target.value)} />
                        <FormButtons busy={busy === "charge"} label="Add charge" busyLabel="Adding…" />
                      </form>
                    )}

                    {active === "discount" && detail && (
                      <DiscountForm
                        tenantId={tenantId}
                        inv={inv}
                        adjustments={detail.adjustments}
                        money={money}
                        busy={busy === "discount"}
                        perform={perform}
                        onProblem={(message) => { setNotice(null); setFailure(message); }}
                        onDone={() => setActive(null)}
                      />
                    )}

                    {active === "total" && (
                      <form onSubmit={submitTotal} className="grid gap-3 rounded-lg border border-line bg-page px-4 py-3.5">
                        <p className="text-[12.5px] leading-relaxed text-ink-muted">Use this for a waiver, a bursary or a correction; for a discount on the fees, use Give a discount. The invoice now comes to {money(inv.total_minor)}.</p>
                        <TextField id="inv-total" label="New total" inputMode="decimal" mono placeholder="e.g. 20000" value={totalText} onChange={(e) => setTotalText(e.target.value)}
                          hint={[totalPreview, totalFloorNote(inv, money)].filter(Boolean).join(". ")} autoFocus />
                        <TextField id="inv-total-reason" label="Why is it being changed?" maxLength={300} placeholder="e.g. Bursary granted" value={totalReason} onChange={(e) => setTotalReason(e.target.value)} />
                        <FormButtons busy={busy === "total"} label="Change total" busyLabel="Saving…" />
                      </form>
                    )}

                    {active === "void" && voidState?.allowed && (
                      <form onSubmit={(e) => void submitVoid(e)} className="grid gap-3 rounded-lg border border-line bg-page px-4 py-3.5">
                        <p className="text-[12.5px] leading-relaxed text-ink-muted">{VOID_NOTE}</p>
                        <TextField id="inv-void-reason" label="Why is it being voided?" maxLength={300} placeholder="e.g. Billed in the wrong class" value={voidReason} onChange={(e) => setVoidReason(e.target.value)} autoFocus />
                        <FormButtons busy={busy === "void"} label="Void invoice" busyLabel="Voiding…" danger />
                      </form>
                    )}
                  </>
                )}
              </section>
            )}
          </>
        )}
      </div>
    </Modal>
    {printing && detail && (
      <PrintInvoiceModal
        invoice={invoice}
        termName={termName}
        detail={detail}
        onClose={() => setPrinting(false)}
      />
    )}
    {inv && !voided && <SendInvoicesModal open={sending} onClose={() => setSending(false)} invoiceId={inv.id} />}
    </>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="min-w-0">
      <div className="text-[11px] text-ink-faint">{label}</div>
      <div className="mt-0.5 text-[13px] font-medium">{children}</div>
    </div>
  );
}

function FormButtons({ busy, label, busyLabel, danger }: { busy: boolean; label: string; busyLabel: string; danger?: boolean }) {
  return (
    <div className="flex justify-end">
      <Button type="submit" variant={danger ? "danger" : "accent"} disabled={busy}>{busy ? busyLabel : label}</Button>
    </div>
  );
}

const TAKEN_OFF_STYLE = { textDecoration: "line-through", opacity: 0.7 } as const;

/**
 * A heading's lines. A fee taken off the invoice is struck through, with a "Taken off" badge, as a cancelled charge is. An editable fee has an Edit
 * button after its amount; the fee being edited has the editor (its new amount, Save and Cancel) in a row under it.
 */
function GroupRows({ heading, subtotal, lines, editingId, editDisabled, onEdit, editor }: {
  heading: string;
  subtotal: string;
  lines: { id: string; name: string; amount: string; takenOff: boolean; editable: boolean }[];
  editingId: string | null;
  editDisabled: boolean;
  onEdit: (lineId: string) => void;
  editor: ReactNode;
}) {
  return (
    <>
      <tr className="border-b border-line bg-sunken">
        <th scope="colgroup" colSpan={2} className="px-3 py-1.5 text-left text-[12px] font-semibold">
          <span className="flex items-center justify-between gap-3"><span>{heading}</span><span className="font-mono font-medium text-ink-muted">{subtotal}</span></span>
        </th>
      </tr>
      {lines.map((l) => (
        <Fragment key={l.id}>
          <tr className="border-b border-line-soft last:border-0">
            <td className="px-3 py-2 pl-5">
              <span style={l.takenOff ? TAKEN_OFF_STYLE : undefined}>{l.name}</span>
              {l.takenOff && <span className="ml-2"><Badge>Taken off</Badge></span>}
            </td>
            <td className="px-3 py-2 text-right">
              <span className="inline-flex items-center justify-end gap-3">
                <span className="font-mono" style={l.takenOff ? TAKEN_OFF_STYLE : undefined}>{l.amount}</span>
                {l.editable && editingId !== l.id && (
                  <button type="button" onClick={() => onEdit(l.id)} disabled={editDisabled} aria-label={`Edit ${l.name}`} className="text-[12px] font-semibold text-forest hover:underline disabled:cursor-not-allowed disabled:opacity-50">Edit</button>
                )}
              </span>
            </td>
          </tr>
          {editingId === l.id && editor && (
            <tr className="border-b border-line-soft bg-page last:border-0">
              <td colSpan={2} className="px-3 py-3 pl-5">{editor}</td>
            </tr>
          )}
        </Fragment>
      ))}
    </>
  );
}
