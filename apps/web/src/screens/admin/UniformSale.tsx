import { useMemo, useRef, useState } from "react";
import {
  apiFetchInvoiceForSale, apiListUniformItems, apiListUniformSales, apiSellUniform, apiVoidUniformSale, fetchSchoolYearGroups, formatMoney, formatShortDate,
  newIdempotencyKey, userMessage,
} from "@figbloom/shared";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { promptDialog } from "../../components/ui/Confirm";
import { Modal } from "../../components/ui/Modal";
import { Skeleton } from "../../components/ui/Skeleton";
import { invalidate, useQuery } from "../../lib/queryCache";
import { UNIFORM_INVOICE_NOTE, filterItems, itemAudience, itemLabel, splitByActive, uniformKey } from "./UniformPricesView";
import {
  EMPTY_DRAFT, bumped, draftLines, draftSummary, keyForSale, refusalHint, saleFingerprint, saleRequestLines, saleRows, salesSummary, sellLabel, soldMessage,
  voidedMessage, withQuantity, type QuantityDraft, type SaleKey,
} from "./UniformSaleView";

/**
 * Sell uniform (API build; opened from a learner's row on the Fees page): pick items and sizes from the school's price list and a quantity for
 * each, see what they come to, and add them to the learner's invoice for the current term. The amount is the price list's price times the quantity:
 * nobody types one. Below it, the uniform already sold on this invoice, each with Cancel sale. The API's refusals are shown as they are said,
 * above all "Bill the term for this learner first" (the learner has no invoice for the term yet).
 *
 * Sending twice by accident is safe: one Idempotency-Key is kept for as long as the lines are unchanged, so a double click or a retry after the
 * network dropped answers the same sale instead of selling again.
 */
export function SellUniformModal({ invoice, tenantId, country, onClose, onChanged }: {
  invoice: { id: string; studentName: string; cls: string };
  tenantId: string;
  country: string;
  onClose: () => void;
  /** After a sale or a cancelled sale: the Fees page behind reads its figures again. The window stays open. */
  onChanged: () => void;
}) {
  const itemsQ = useQuery(uniformKey(tenantId, "items"), () => apiListUniformItems({}, tenantId), { staleTime: 0 });
  const invoiceQ = useQuery(uniformKey(tenantId, "invoice", invoice.id), () => apiFetchInvoiceForSale(invoice.id, tenantId), { staleTime: 0 });
  const salesQ = useQuery(uniformKey(tenantId, "sales", invoice.id), () => apiListUniformSales({ invoiceId: invoice.id }, tenantId), { staleTime: 0 });
  const groupsQ = useQuery(uniformKey(tenantId, "year-groups"), () => fetchSchoolYearGroups(tenantId), { staleTime: 10 * 60_000 });

  const [draft, setDraft] = useState<QuantityDraft>(EMPTY_DRAFT);
  const [search, setSearch] = useState("");
  const [saving, setSaving] = useState(false);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const keyRef = useRef<SaleKey | null>(null);

  const money = (cents: number) => formatMoney(cents, country);
  const onSale = useMemo(() => splitByActive(itemsQ.data ?? []).onSale, [itemsQ.data]);
  const shown = useMemo(() => filterItems(onSale, search), [onSale, search]);
  const lines = useMemo(() => draftLines(draft, onSale), [draft, onSale]);
  const rows = useMemo(() => saleRows(salesQ.data ?? []), [salesQ.data]);
  const learnerId = invoiceQ.data?.learner_id ?? null;
  const groups = groupsQ.data ?? [];
  const hint = failure ? refusalHint(failure) : null;
  const loadError = itemsQ.error ?? invoiceQ.error ?? salesQ.error;

  /** After a sale or a cancel: every uniform read again (this window, the price list, the report), and the Fees page behind it. */
  function changed() {
    invalidate(uniformKey(tenantId, ""));
    onChanged();
  }

  async function sell() {
    if (!learnerId || lines.length === 0 || saving) return;
    setFailure(null);
    setNotice(null);
    setSaving(true);
    // the same key while the lines are unchanged: a double click or a retry cannot sell twice
    keyRef.current = keyForSale(keyRef.current, saleFingerprint(learnerId, lines), newIdempotencyKey);
    try {
      const out = await apiSellUniform({ learnerId, lines: saleRequestLines(lines), idempotencyKey: keyRef.current.key }, tenantId);
      setNotice(soldMessage(lines, out.invoice.total_minor, money));
      setDraft(EMPTY_DRAFT);
      keyRef.current = null;
      changed();
    } catch (err) {
      setFailure(userMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function cancelSale(id: string, label: string) {
    setFailure(null);
    setNotice(null);
    const reason = await promptDialog({
      title: `Cancel ${label}?`,
      body: "The amount comes off the learner's invoice. The sale stays on record, marked cancelled.",
      label: "Why is it being cancelled?",
      placeholder: "e.g. Wrong size, returned",
      confirmLabel: "Cancel sale",
      required: true,
    });
    if (reason === null) return;
    setCancelling(id);
    try {
      const out = await apiVoidUniformSale(id, reason, tenantId);
      setNotice(voidedMessage(label, out.invoice.total_minor, money));
      changed();
    } catch (err) {
      setFailure(userMessage(err));
    } finally {
      setCancelling(null);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Uniform"
      title={`Sell uniform to ${invoice.studentName}`}
      blurb={`${invoice.cls && invoice.cls !== "—" ? `${invoice.cls}. ` : ""}${UNIFORM_INVOICE_NOTE}`}
      width={760}
      footNote={invoiceQ.data ? `Invoice now: ${money(invoiceQ.data.total_minor)} billed, ${money(invoiceQ.data.paid_minor)} paid` : undefined}
      actions={
        <>
          <Button onClick={onClose}>Close</Button>
          <Button variant="accent" onClick={() => void sell()} disabled={saving || lines.length === 0 || !learnerId}>
            {saving ? "Selling…" : sellLabel(lines, money)}
          </Button>
        </>
      }
    >
      <div className="grid gap-4">
        {failure && (
          <p role="alert" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] leading-relaxed text-warn-ink">
            {failure}{hint ? ` ${hint}` : ""}
          </p>
        )}
        {notice && <p role="status" className="rounded-lg border border-line bg-sunken px-3 py-2.5 text-[12.5px] leading-relaxed">{notice}</p>}

        {loadError && (
          <p role="alert" className="text-[12.5px] text-warn-ink">
            Could not load the uniform: {loadError.message.replace(/\.?$/, ".")}{" "}
            <Button onClick={() => { itemsQ.retry(); invoiceQ.retry(); salesQ.retry(); }}>Try again</Button>
          </p>
        )}

        {!loadError && (itemsQ.loading || invoiceQ.loading) && <Skeleton className="h-40 w-full" />}

        {!loadError && !itemsQ.loading && (
          <section aria-label="Price list" className="grid gap-2">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-small font-semibold">Choose items</h3>
              <input
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="Search items"
                aria-label="Search items"
                className="w-44 rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-small outline-none"
              />
            </div>
            {onSale.length === 0 ? (
              <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">
                Nothing is on the uniform price list yet. Add the items the school sells under Uniform prices on the Fees page.
              </p>
            ) : (
              <div className="max-h-[38vh] overflow-auto rounded-lg border border-line">
                <table className="w-full min-w-[520px] border-collapse text-left text-[13px]">
                  <thead>
                    <tr className="sticky top-0 border-b border-line bg-sunken text-[11.5px] font-semibold text-ink-muted">
                      <th scope="col" className="px-3 py-2">Item</th>
                      <th scope="col" className="px-3 py-2 text-right">Price</th>
                      <th scope="col" className="px-3 py-2">Who it is for</th>
                      <th scope="col" className="px-3 py-2 text-right">Quantity</th>
                    </tr>
                  </thead>
                  <tbody>
                    {shown.map((it) => {
                      const q = draft.get(it.id) ?? 0;
                      return (
                        <tr key={it.id} className="border-b border-line-soft last:border-0" style={q > 0 ? { background: "#F3F8F4" } : undefined}>
                          <th scope="row" className="px-3 py-2 text-left font-normal">{itemLabel(it)}</th>
                          <td className="px-3 py-2 text-right font-mono">{money(it.price_minor)}</td>
                          <td className="px-3 py-2 text-ink-muted">{itemAudience(it, groups)}</td>
                          <td className="px-3 py-2">
                            <span className="flex items-center justify-end gap-1">
                              <button type="button" aria-label={`One fewer ${itemLabel(it)}`} disabled={q === 0} onClick={() => setDraft((d) => bumped(d, it.id, -1))}
                                className="hit h-7 w-7 rounded-md border border-[#D3DAD5] bg-white disabled:opacity-40">−</button>
                              <input
                                type="number"
                                min={0}
                                max={20}
                                inputMode="numeric"
                                aria-label={`Quantity of ${itemLabel(it)}`}
                                value={q === 0 ? "" : q}
                                placeholder="0"
                                onChange={(e) => setDraft((d) => withQuantity(d, it.id, e.target.value))}
                                className="w-14 rounded-md border border-[#D3DAD5] px-2 py-1 text-center font-mono text-[13px] outline-none focus:border-forest"
                              />
                              <button type="button" aria-label={`One more ${itemLabel(it)}`} disabled={q >= 20} onClick={() => setDraft((d) => bumped(d, it.id, 1))}
                                className="hit h-7 w-7 rounded-md border border-[#D3DAD5] bg-white disabled:opacity-40">+</button>
                            </span>
                          </td>
                        </tr>
                      );
                    })}
                    {shown.length === 0 && (
                      <tr><td colSpan={4} className="px-3 py-4 text-center text-ink-muted">No item matches that search.</td></tr>
                    )}
                  </tbody>
                </table>
              </div>
            )}
            <p className="text-[13px] font-semibold" aria-live="polite">{draftSummary(lines, money)}</p>
          </section>
        )}

        {!loadError && !salesQ.loading && (
          <section aria-label="Uniform already sold" className="grid gap-2 border-t border-line-soft pt-3">
            <h3 className="text-small font-semibold">Uniform already sold on this invoice</h3>
            <p className="text-[12.5px] text-ink-muted">{salesSummary(rows, money)}</p>
            {rows.length > 0 && (
              <ul className="grid gap-1.5">
                {rows.map((r) => (
                  <li key={r.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 rounded-lg border border-line-soft px-3 py-2 text-[13px]">
                    <span className="min-w-0 flex-1" style={r.cancelled ? { textDecoration: "line-through", opacity: 0.7 } : undefined}>
                      {r.label} × {r.quantity}
                      <span className="ml-2 text-[12px] text-ink-faint">{formatShortDate(r.soldAt)}</span>
                    </span>
                    <span className="font-mono">{money(r.totalMinor)}</span>
                    {r.cancelled
                      ? <Badge>{r.cancelReason ? `Cancelled: ${r.cancelReason}` : "Cancelled"}</Badge>
                      : <Button onClick={() => void cancelSale(r.id, r.label)} disabled={cancelling !== null}>{cancelling === r.id ? "Cancelling…" : "Cancel sale"}</Button>}
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </div>
    </Modal>
  );
}
