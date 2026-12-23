import { useEffect, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  MIN_SEARCH_LENGTH, apiBillUniformOrders, apiListUniformItems, apiListUniformOrders, apiPutUniformOrders, fetchSchoolYearGroups, formatMoney, learnerLine, newIdempotencyKey,
  searchLearners, searchText, userMessage, type FoundLearner,
} from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { confirmDialog } from "../../components/ui/Confirm";
import { SectionError } from "../../components/ui/SectionError";
import { Skeleton, TableSkeleton } from "../../components/ui/Skeleton";
import { useToast } from "../../components/ui/Toast";
import { invalidate, useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { UNIFORM_INVOICE_NOTE, filterItems, itemAudience, itemLabel, splitByActive, uniformKey } from "./UniformPricesView";
import { EMPTY_DRAFT, bumped, draftLines, draftSummary, withQuantity, type QuantityDraft } from "./UniformSaleView";
import {
  ORDERS_NOTE, ORDER_MAX_QUANTITY, billedMessage, cancelledMessage, draftChanged, draftFromOrders, groupStatus, groupSummary, orderGroups, orderHint, saveLabel, savedMessage,
  type OrderGroup,
} from "./UniformOrdersView";

/** The text once it has stood still for `ms`: a search is sent when the person pauses, not on every key. */
function useSettled(value: string, ms: number): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return settled;
}

/**
 * Uniform orders (admin/uniform-orders, API build; opened from Fees): choose the uniform a learner is to be billed, before it is billed. Find the
 * learner, set a quantity for each item of the price list, Save. Nothing goes on an invoice yet: the order is billed ONCE, by the next Bill term run
 * for the current term, or at once with "Add to invoice now" for a learner who already has an invoice this term (a term run skips them). Below it,
 * every learner's waiting order, with what it comes to at today's prices. The API checks everything (the item is on the list and sold to the
 * learner's year group) and its refusal is shown as said. Choosing, billing and cancelling need the Finance write right: the bursar and the administrator.
 */
export function UniformOrders() {
  const toast = useToast();
  const navigate = useNavigate();
  const { tenant } = useTenantSession();
  const money = (cents: number) => formatMoney(cents, tenant.country);

  const itemsQ = useQuery(uniformKey(tenant.id, "items"), () => apiListUniformItems({}, tenant.id), { staleTime: 0 });
  const ordersQ = useQuery(uniformKey(tenant.id, "orders", "waiting"), () => apiListUniformOrders({ status: "waiting" }, tenant.id), { staleTime: 0 });
  const groupsQ = useQuery(uniformKey(tenant.id, "year-groups"), () => fetchSchoolYearGroups(tenant.id), { staleTime: 10 * 60_000 });

  const [typed, setTyped] = useState("");
  const [picked, setPicked] = useState<{ id: string; name: string; admissionNo: string; className: string | null } | null>(null);
  const [search, setSearch] = useState("");
  const [editState, setEditState] = useState<{ learnerId: string; draft: QuantityDraft } | null>(null);
  const [saving, setSaving] = useState(false);
  const [working, setWorking] = useState<string | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const billKeys = useRef(new Map<string, string>());

  const text = searchText(useSettled(typed, 300));
  const searching = picked === null && text.length >= MIN_SEARCH_LENGTH;
  const foundQ = useQuery(searching ? uniformKey(tenant.id, "learner-search", text.toLowerCase()) : null, () => searchLearners(tenant.id, text), { staleTime: 30_000 });

  const orders = useMemo(() => ordersQ.data ?? [], [ordersQ.data]);
  const waiting = useMemo(() => orderGroups(orders), [orders]);
  const split = useMemo(() => splitByActive(itemsQ.data ?? []), [itemsQ.data]);
  const onSale = split.onSale;
  const yearGroups = groupsQ.data ?? [];

  // the picker shows the learner's saved order until they change it; another learner starts from their own
  const saved = useMemo(() => (picked ? draftFromOrders(orders, picked.id) : EMPTY_DRAFT), [orders, picked]);
  // an item taken off the list that is still on this learner's order stays in the picker, so it can be set to 0
  const switchedOff = useMemo(() => split.offList.filter((i) => saved.has(i.id)), [split.offList, saved]);
  const shown = useMemo(() => filterItems([...onSale, ...switchedOff], search), [onSale, switchedOff, search]);
  const draft = picked && editState?.learnerId === picked.id ? editState.draft : saved;
  const setDraft = (next: (d: QuantityDraft) => QuantityDraft) => picked && setEditState({ learnerId: picked.id, draft: next(draft) });
  const lines = useMemo(() => draftLines(draft, onSale), [draft, onSale]);
  const dirty = picked !== null && draftChanged(draft, orders, picked.id);
  const hint = failure ? orderHint(failure) : null;

  function refresh() {
    invalidate(uniformKey(tenant.id, ""));
  }

  function choose(l: { id: string; name: string; admissionNo: string; className: string | null }) {
    setFailure(null);
    setEditState(null);
    setPicked(l);
  }

  async function save() {
    if (!picked || saving || !dirty) return;
    setFailure(null);
    setSaving(true);
    try {
      // the picker holds the whole set the learner is to have: an item left out is cancelled, so the lines are every ticked item
      const kept = [...draft].filter(([, q]) => q > 0).map(([uniformItemId, quantity]) => ({ uniformItemId, quantity }));
      const out = await apiPutUniformOrders({ learnerId: picked.id, lines: kept }, tenant.id);
      setEditState(null);
      refresh();
      toast(savedMessage(picked.name, out.reduce((n, o) => n + o.quantity, 0), out.reduce((n, o) => n + o.total_minor, 0), out[0]?.invoiced_this_term ?? false, money));
    } catch (err) {
      setFailure(userMessage(err));
    } finally {
      setSaving(false);
    }
  }

  async function billNow(g: OrderGroup) {
    setFailure(null);
    setWorking(g.learnerId);
    // the same key while this click is unanswered: a double click or a retry cannot bill twice
    const key = billKeys.current.get(g.learnerId) ?? newIdempotencyKey();
    billKeys.current.set(g.learnerId, key);
    try {
      const out = await apiBillUniformOrders(g.learnerId, { idempotencyKey: key }, tenant.id);
      billKeys.current.delete(g.learnerId);
      refresh();
      toast(billedMessage(g.name, out.uniform_sales.length, out.invoice.total_minor, money));
    } catch (err) {
      billKeys.current.delete(g.learnerId);
      setFailure(userMessage(err));
    } finally {
      setWorking(null);
    }
  }

  async function cancelAll(g: OrderGroup) {
    setFailure(null);
    const ok = await confirmDialog({
      title: `Cancel ${g.name}'s uniform order?`,
      body: `${groupSummary(g)} will not be billed. Nothing has been put on an invoice, so no invoice changes.`,
      confirmLabel: "Cancel order",
      cancelLabel: "Keep it",
      danger: true,
    });
    if (!ok) return;
    setWorking(g.learnerId);
    try {
      await apiPutUniformOrders({ learnerId: g.learnerId, lines: [] }, tenant.id);
      if (picked?.id === g.learnerId) setEditState(null);
      refresh();
      toast(cancelledMessage("The uniform order", g.name));
    } catch (err) {
      setFailure(userMessage(err));
    } finally {
      setWorking(null);
    }
  }

  const error = itemsQ.error ?? ordersQ.error;
  const loading = itemsQ.loading || ordersQ.loading;

  return (
    <>
      <PageHead
        eyebrow="Fees"
        title="Uniform orders"
        blurb="Uniform chosen for a learner before it is billed."
        actions={
          <>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/fees`)}>Back to Fees</Button>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/uniform-prices`)}>Uniform prices</Button>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/uniform-report`)}>Uniform report</Button>
          </>
        }
      />

      <div className="grid gap-5 px-7 py-6">
        <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">{ORDERS_NOTE} {UNIFORM_INVOICE_NOTE}</p>

        {failure && (
          <p role="alert" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] leading-relaxed text-warn-ink">
            {failure}{hint ? ` ${hint}` : ""}
          </p>
        )}
        {error && <SectionError boxed what="load the uniform orders" error={error} onRetry={() => { itemsQ.retry(); ordersQ.retry(); }} />}
        {!error && loading && <TableSkeleton rows={6} />}

        {!error && !loading && (
          <section aria-label="Choose uniform for a learner" className="grid gap-3">
            <h2 className="text-small font-semibold">Choose uniform for a learner</h2>
            {picked === null ? (
              <div className="grid max-w-[560px] gap-2">
                <label className="grid gap-1.5 text-[12.5px]">
                  <span className="font-semibold">Find a learner</span>
                  <input
                    type="search"
                    value={typed}
                    onChange={(e) => setTyped(e.target.value)}
                    placeholder="Name or admission number"
                    className="rounded-md border border-[#D3DAD5] bg-white px-3 py-2 text-[13px]"
                  />
                </label>
                <p className="text-[12px] text-ink-muted">Learners on the active roll are searched. Type at least {MIN_SEARCH_LENGTH} letters or digits.</p>
                {foundQ.error && <SectionError boxed what="search for learners" error={foundQ.error} onRetry={foundQ.retry} />}
                {searching && foundQ.loading && <Skeleton className="h-16 w-full" />}
                {searching && !foundQ.loading && !foundQ.error && foundQ.data && foundQ.data.length === 0 && (
                  <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px]">No learner on the roll matches “{text}”.</p>
                )}
                {searching && foundQ.data && foundQ.data.length > 0 && (
                  <ul className="overflow-hidden rounded-lg border border-line bg-white">
                    {foundQ.data.map((l: FoundLearner) => (
                      <li key={l.id} className="border-b border-line-soft last:border-0">
                        <button type="button" onClick={() => choose(l)} className="block w-full px-4 py-2.5 text-left hover:bg-sunken">
                          <span className="block text-[13px] font-semibold">{l.name}</span>
                          <span className="block text-[12px] text-ink-muted">{learnerLine({ admissionNo: l.admissionNo, className: l.className, boarding: l.boarding })}</span>
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            ) : (
              <>
                <div className="flex flex-wrap items-center gap-3 text-[13px]">
                  <span><span className="font-semibold">{picked.name}</span> · Adm no {picked.admissionNo}{picked.className ? ` · ${picked.className}` : ""}</span>
                  <Button onClick={() => { setPicked(null); setTyped(""); setEditState(null); setFailure(null); }}>Choose another learner</Button>
                </div>

                {onSale.length === 0 ? (
                  <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">
                    Nothing is on the uniform price list yet. Add the items the school sells under Uniform prices first.
                  </p>
                ) : (
                  <>
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <p className="text-[12.5px] text-ink-muted">Set a quantity for each item {picked.name} is to be billed. Leave an item at 0 to take it off the order.</p>
                      <input
                        value={search}
                        onChange={(e) => setSearch(e.target.value)}
                        placeholder="Search items"
                        aria-label="Search items"
                        className="w-44 rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-small outline-none"
                      />
                    </div>
                    <div className="max-h-[42vh] overflow-auto rounded-lg border border-line">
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
                                <th scope="row" className="px-3 py-2 text-left font-normal">
                                  {itemLabel(it)}
                                  {!it.active && <span className="ml-2"><Badge tone="warn">Switched off</Badge></span>}
                                </th>
                                <td className="px-3 py-2 text-right font-mono">{money(it.price_minor)}</td>
                                <td className="px-3 py-2 text-ink-muted">{itemAudience(it, yearGroups)}</td>
                                <td className="px-3 py-2">
                                  <span className="flex items-center justify-end gap-1">
                                    <button type="button" aria-label={`One fewer ${itemLabel(it)}`} disabled={q === 0} onClick={() => setDraft((d) => bumped(d, it.id, -1))}
                                      className="hit h-7 w-7 rounded-md border border-[#D3DAD5] bg-white disabled:opacity-40">−</button>
                                    <input
                                      type="number"
                                      min={0}
                                      max={ORDER_MAX_QUANTITY}
                                      inputMode="numeric"
                                      aria-label={`Quantity of ${itemLabel(it)}`}
                                      value={q === 0 ? "" : q}
                                      placeholder="0"
                                      onChange={(e) => setDraft((d) => withQuantity(d, it.id, e.target.value))}
                                      className="w-14 rounded-md border border-[#D3DAD5] px-2 py-1 text-center font-mono text-[13px] outline-none focus:border-forest"
                                    />
                                    <button type="button" aria-label={`One more ${itemLabel(it)}`} disabled={q >= ORDER_MAX_QUANTITY} onClick={() => setDraft((d) => bumped(d, it.id, 1))}
                                      className="hit h-7 w-7 rounded-md border border-[#D3DAD5] bg-white disabled:opacity-40">+</button>
                                  </span>
                                </td>
                              </tr>
                            );
                          })}
                          {shown.length === 0 && <tr><td colSpan={4} className="px-3 py-4 text-center text-ink-muted">No item matches that search.</td></tr>}
                        </tbody>
                      </table>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-3">
                      <p className="text-[13px] font-semibold" aria-live="polite">{draftSummary(lines, money)}</p>
                      <Button variant="accent" onClick={() => void save()} disabled={saving || !dirty}>
                        {saveLabel(draft, orders, picked.id, saving)}
                      </Button>
                    </div>
                  </>
                )}
              </>
            )}
          </section>
        )}

        {!error && !loading && (
          <section aria-label="Uniform waiting to be billed" className="grid gap-2 border-t border-line-soft pt-4">
            <h2 className="text-small font-semibold">Waiting to be billed</h2>
            <p className="text-[12.5px] text-ink-muted">
              {waiting.length === 0
                ? "No learner has uniform waiting."
                : `${waiting.length.toLocaleString()} learner${waiting.length === 1 ? " has" : "s have"} uniform waiting. Amounts are at today's prices.`}
            </p>
            {waiting.length > 0 && (
              <ul className="grid gap-2">
                {waiting.map((g) => (
                  <li key={g.learnerId} className="grid gap-1.5 rounded-lg border border-line-soft px-3.5 py-3 text-[13px]">
                    <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                      <span className="font-semibold">{g.name}</span>
                      <span className="text-[12px] text-ink-muted">Adm no {g.admissionNo}{g.className ? ` · ${g.className}` : ""}</span>
                      <span className="ml-auto font-mono">{money(g.totalMinor)}</span>
                      {g.hasSwitchedOff ? <Badge tone="warn">Item switched off</Badge> : g.invoicedThisTerm ? <Badge tone="info">Invoiced this term</Badge> : <Badge tone="ok">Next Bill term run</Badge>}
                    </div>
                    <p>{groupSummary(g)}</p>
                    <p className="text-[12px] text-ink-muted">{groupStatus(g)}</p>
                    <div className="flex flex-wrap gap-2">
                      {g.invoicedThisTerm && !g.hasSwitchedOff && (
                        <Button variant="accent" onClick={() => void billNow(g)} disabled={working !== null}>
                          {working === g.learnerId ? "Adding…" : "Add to invoice now"}
                        </Button>
                      )}
                      <Button onClick={() => choose({ id: g.learnerId, name: g.name, admissionNo: g.admissionNo, className: g.className })} disabled={working !== null}>Change</Button>
                      <Button onClick={() => void cancelAll(g)} disabled={working !== null}>Cancel order</Button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </section>
        )}
      </div>
    </>
  );
}
