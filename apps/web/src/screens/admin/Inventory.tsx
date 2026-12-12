import { useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import {
  chargeLearner, costInputFromCents, countryProfile, fetchIssueCharges, INVENTORY_ISSUE_NOTE_MAX, INVENTORY_NOTES_MAX, inventoryCapabilities, onApi, parseCostInput, suggestedCharge, voidFeeCharge, type FeeCharge,
  closeInventoryIssue, daysOverdue, endOfSchoolYear, fetchInventory, fetchInventoryIssues, fetchInventoryItem, fetchInventoryPeople,
  fetchInventorySummary, fetchIssuesPage, fetchItemIssues, fetchRegisterPage, formatMoney,
  formatQty, formatShortDate, INVENTORY_CATEGORY_LABEL, isOverdue, ISSUE_STATUS_LABEL, issueInventoryItem, issueInventoryToClass,
  issueMatches, issuesCsv, ITEM_CONDITION_LABEL, registerCsv, saveInventoryItem, setItemRetired, sortIssues,
  type InventoryCategory, type InventoryIssueRow, type InventoryItemInput, type InventoryItemRow,
  type IssueStatus, type ItemCondition, UNIT_SUGGESTIONS,
} from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { Badge, type Tone } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { Cell, DataTable, Mono } from "../../components/ui/DataTable";
import { SelectField, TextArea, TextField } from "../../components/ui/Field";
import { Modal } from "../../components/ui/Modal";
import { Pagination } from "../../components/ui/Pagination";
import { usePaging } from "../../components/ui/usePaging";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { StatRow } from "../../components/ui/StatCard";
import { useToast } from "../../components/ui/Toast";
import { invalidate, useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { MovementList, MovementModal, StockLevelCell, StockView, type MoveAction } from "./InventoryStock";
import { invalidateInventory, invKey, useCanChargeToFees } from "./inventoryStockData";

type Tab = "register" | "stock" | "out" | "overdue" | "history";
const TABS: { key: Tab; label: string }[] = [
  { key: "register", label: "Register" },
  { key: "stock", label: "Stock & kitchen" },
  { key: "out", label: "Out now" },
  { key: "overdue", label: "Overdue" },
  { key: "history", label: "History" },
];

const CONDITION_TONE: Record<ItemCondition, Tone> = { new: "ok", good: "ok", fair: "muted", poor: "warn", broken: "warn" };
const STATUS_TONE: Record<IssueStatus, Tone> = { out: "info", returned: "ok", damaged: "warn", lost: "warn" };

const CATEGORY_OPTIONS = (Object.keys(INVENTORY_CATEGORY_LABEL) as InventoryCategory[]).map((c) => ({ value: c, label: INVENTORY_CATEGORY_LABEL[c] }));
const CONDITION_OPTIONS = (Object.keys(ITEM_CONDITION_LABEL) as ItemCondition[]).map((c) => ({ value: c, label: ITEM_CONDITION_LABEL[c] }));

function downloadCsv(text: string, filename: string): void {
  const blob = new Blob([text], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

const issuedOn = (iso: string) => formatShortDate(iso.slice(0, 10));

/**
 * The school's inventory: the register of what it owns, and who has what.
 * Things go out to a learner or a member of staff (or, for textbooks, one
 * copy to everyone in a class) and come back returned, damaged, or lost;
 * nothing is deleted, so every item and every person keeps a full history.
 *
 * Every list reads one page at a time from the server (with its total), the
 * cards read only the columns they add up, the people list loads when Issue
 * opens, and an item's history when it is opened. All of it goes through the
 * query cache, so coming back to a tab is instant; a save refreshes it.
 */
export function AdminInventory() {
  const toast = useToast();
  const { tenant } = useTenantSession();
  const caps = inventoryCapabilities();
  // charging families, and showing what was charged: where the person may (on the API build, the Fees area)
  const canCharge = useCanChargeToFees(tenant.id);
  // The stock tab needs stock movements (on the API: apps/api/docs/INVENTORY-STOCK.md); History needs closed issues.
  const visibleTabs = TABS.filter((t) => (t.key !== "stock" || caps.stockMovements) && (t.key !== "history" || caps.issueHistory));
  const [params, setParams] = useSearchParams();
  const tab = (visibleTabs.find((t) => t.key === params.get("tab"))?.key ?? "register") as Tab;
  const openItemId = params.get("item");
  const setParam = (key: string, value: string | null) => {
    const next = new URLSearchParams(params);
    if (value == null) next.delete(key); else next.set(key, value);
    setParams(next, { replace: true });
  };
  const setTab = (t: Tab) => {
    const next = new URLSearchParams(params);
    if (t === "register") next.delete("tab"); else next.set("tab", t);
    setParams(next, { replace: true });
  };
  const [reloadKey, setReloadKey] = useState(0);
  /** After any save: everything inventory (and the fee lists a charge touches) refetches. */
  const reload = () => {
    invalidateInventory(tenant.id);
    invalidate(`${tenant.id}:fees:`);
    setReloadKey((k) => k + 1);
  };

  const [query, setQuery] = useState("");
  const [typed, setTyped] = useState("");
  const q = query.trim();
  const [charging, setCharging] = useState<InventoryIssueRow | null>(null);
  const [editing, setEditing] = useState<InventoryItemRow | "new" | null>(null);
  const [issuing, setIssuing] = useState<InventoryItemRow | null>(null);
  const [returning, setReturning] = useState<InventoryIssueRow | null>(null);
  const [moving, setMoving] = useState<{ item: InventoryItemRow; action: MoveAction } | null>(null);

  const summaryQ = useQuery(invKey(tenant.id, "summary"), () => fetchInventorySummary(tenant.id), { staleTime: 60_000 });
  const summary = summaryQ.data;

  // the register and the issue lists, one page at a time from the server
  const [total, setTotal] = useState(0);
  // the last page's error (a 416 when a filter left fewer pages) sends the list back to page 1
  const [pageError, setPageError] = useState<Error | null>(null);
  const paging = usePaging(total, `${tab}|${q}`, 25, pageError);
  const isIssues = tab === "out" || tab === "overdue" || tab === "history";
  const registerQ = useQuery(tab === "register" ? invKey(tenant.id, "register", q, paging.offset, paging.size) : null,
    () => fetchRegisterPage(tenant.id, { query: q, offset: paging.offset, limit: paging.size }), { staleTime: 60_000 });
  const issuesQ = useQuery(isIssues ? invKey(tenant.id, "issues", tab, q, paging.offset, paging.size) : null,
    () => fetchIssuesPage(tenant.id, { filter: tab === "history" ? "all" : (tab as "out" | "overdue"), query: q, offset: paging.offset, limit: paging.size }), { staleTime: 60_000 });
  const pageQ = tab === "register" ? registerQ : issuesQ;
  const pageTotal = pageQ.data?.total;
  if (pageTotal != null && pageTotal !== total) setTotal(pageTotal);
  if (pageQ.error !== pageError) setPageError(pageQ.error);
  // fee charges matter only where lost / damaged issues are listed
  const chargesQ = useQuery(tab === "history" && canCharge ? invKey(tenant.id, "charges") : null, () => fetchIssueCharges(tenant.id), { staleTime: 60_000 });

  function search(value: string) {
    setTyped(value);
    setQuery(value);
  }

  const [exporting, setExporting] = useState(false);
  async function exportCsv() {
    setExporting(true);
    try {
      if (tab === "register" || tab === "stock") {
        const all = await fetchInventory(tenant.id);
        downloadCsv(registerCsv(all), "inventory-register.csv");
      } else {
        const all = sortIssues(await fetchInventoryIssues(tenant.id));
        const rows = (tab === "out" ? all.filter((i) => i.status === "out") : tab === "overdue" ? all.filter((i) => isOverdue(i)) : all).filter((i) => issueMatches(i, q));
        downloadCsv(issuesCsv(rows), `inventory-${tab}.csv`);
      }
    } catch (err) {
      toast(err instanceof Error ? `Could not export: ${err.message}` : "Could not export.", "error");
    } finally {
      setExporting(false);
    }
  }

  /** A person's whole history: every issue to them, out and closed. */
  function showHolder(r: InventoryIssueRow) {
    setTab("history");
    search(r.holderName);
  }

  const money = (cents: number | null) => (cents == null ? "—" : formatMoney(cents, tenant.country));
  const registerRows = registerQ.data?.rows ?? [];
  const openItem = (i: InventoryItemRow) => setParam("item", i.id);

  return (
    <>
      <PageHead
        eyebrow="School"
        title="Inventory"
        blurb="What the school owns and who has it. Issue textbooks, equipment and uniforms to learners or staff and track what comes back; receive and use up kitchen food and other consumables."
        actions={
          <div className="flex gap-2">
            <Button onClick={() => void exportCsv()} disabled={exporting}>{exporting ? "Exporting…" : "Export CSV"}</Button>
            <Button variant="accent" onClick={() => setEditing("new")}>Add item</Button>
          </div>
        }
      />

      <div className="grid gap-5 px-7 py-6">
        <StatRow stats={[
          { label: "Items", value: summary ? summary.items.toLocaleString() : "", sub: summary ? `${summary.copiesOwned.toLocaleString()} copies in all` : undefined, loading: !summary },
          { label: "Out now", value: summary ? summary.out.toLocaleString() : "", sub: "copies with people", loading: !summary },
          { label: "Overdue", value: summary ? summary.overdue.toLocaleString() : "", sub: "past their return date", alarming: (summary?.overdue ?? 0) > 0, loading: !summary },
          ...(caps.issueHistory ? [{ label: "Lost", value: summary ? summary.lost.toLocaleString() : "", sub: "copies, all time", loading: !summary }] : []),
        ]} />

        <div className="flex flex-wrap items-center gap-3">
          <div role="group" aria-label="Show" className="flex flex-wrap rounded-md border border-[#D3DAD5] bg-white p-0.5">
            {visibleTabs.map((t) => (
              <button key={t.key} type="button" aria-pressed={tab === t.key} onClick={() => setTab(t.key)} className="rounded px-3 py-1.5 text-small"
                style={tab === t.key ? { background: "#17402A", color: "#fff", fontWeight: 600 } : {}}>
                {t.label}{t.key === "overdue" && summary?.overdue ? ` · ${summary.overdue}` : ""}
              </button>
            ))}
          </div>
          {tab !== "stock" && (
            <form className="flex gap-2" onSubmit={(e) => { e.preventDefault(); search(typed); }}>
              <input value={typed} onChange={(e) => setTyped(e.target.value)}
                placeholder={tab === "register" ? "Item, tag, location or category" : "Item, tag, name or admission number"}
                aria-label="Search inventory"
                className="w-64 rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-small outline-none" />
              <Button type="submit">Search</Button>
              {q && <Button onClick={() => search("")}>Clear</Button>}
            </form>
          )}
        </div>

        {tab === "stock" ? (
          <StockView onOpenItem={(id) => setParam("item", id)} />
        ) : pageQ.error ? (
          <SectionError what="load the inventory" error={pageQ.error} onRetry={pageQ.retry} boxed />
        ) : pageQ.loading ? (
          <TableSkeleton rows={8} />
        ) : tab === "register" ? (
          <DataTable
            pageSize={0}
            columns={[
              {
                key: "name", header: "Item", width: "1.8fr",
                render: (i: InventoryItemRow) => (
                  <Cell sub={[i.asset_tag, i.location].filter(Boolean).join(" · ") || undefined}>
                    <span className={i.retired_at ? "text-ink-faint line-through" : ""}>{i.name}</span>
                  </Cell>
                ),
              },
              { key: "category", header: "Category", render: (i: InventoryItemRow) => <span className="text-[13px]">{INVENTORY_CATEGORY_LABEL[i.category]}</span> },
              {
                key: "stock", header: "On the shelf",
                render: (i: InventoryItemRow) => i.retired_at ? <Badge>Written off</Badge>
                  : i.tracking === "asset" ? <Badge tone={i.out ? "info" : "ok"}>{i.out ? "Out" : "In store"}</Badge>
                  : i.consumable || i.unit || i.reorder_level != null ? <StockLevelCell item={i} />
                  : <span className="text-[13px]"><Mono>{i.available}</Mono> of {i.quantity}</span>,
              },
              { key: "condition", header: "Condition", render: (i: InventoryItemRow) => <Badge tone={CONDITION_TONE[i.condition]}>{ITEM_CONDITION_LABEL[i.condition]}</Badge> },
              ...(caps.itemCostAndNotes ? [{ key: "cost", header: "Unit cost", align: "right" as const, render: (i: InventoryItemRow) => <span className="text-[13px]">{money(i.unit_cost_cents)}</span> }] : []),
              {
                key: "actions", header: "", align: "right", width: "1.3fr",
                render: (i: InventoryItemRow) => (
                  <div className="flex justify-end gap-2" onClick={(e) => e.stopPropagation()}>
                    {caps.editItem && <Button onClick={() => setEditing(i)}>Edit</Button>}
                    {i.consumable ? (
                      <Button variant="accent" disabled={!!i.retired_at || i.quantity === 0} onClick={() => setMoving({ item: i, action: "used" })}>Use</Button>
                    ) : (
                      <Button variant="accent" disabled={!!i.retired_at || i.available === 0} onClick={() => setIssuing(i)}>Issue</Button>
                    )}
                  </div>
                ),
              },
            ]}
            rows={registerRows}
            rowKey={(i) => i.id}
            onRowClick={openItem}
            minWidth="880px"
            empty={q
              ? { title: "Nothing matches", body: "Try a different name, tag, location or category." }
              : { title: "The register is empty", body: "Add the school's textbooks, equipment and furniture to start tracking who has what.", action: <Button variant="accent" onClick={() => setEditing("new")}>Add item</Button> }}
          />
        ) : (
          <IssueTable
            rows={issuesQ.data?.rows ?? []}
            onReturn={setReturning}
            onHolder={caps.issueHistory ? showHolder : undefined}
            charges={canCharge ? (chargesQ.data ?? null) : null}
            onCharge={canCharge && tab === "history" ? setCharging : undefined}
            country={tenant.country}
            pageSize={0}
            empty={
              q ? { title: "Nothing matches", body: "Try a different item, name or admission number." }
              : tab === "overdue" ? { title: "Nothing overdue", body: "Everything that's out is still within its return date." }
              : tab === "out" ? { title: "Nothing is out", body: "Issue an item from the register and it shows up here." }
              : { title: "No history yet", body: "Every hand-out and return is kept here." }
            }
          />
        )}
        {tab !== "stock" && !pageQ.error && total > 0 && <Pagination {...paging.props} total={total} label={tab === "register" ? "items" : "issues"} />}
      </div>

      {editing && (
        <ItemModal
          item={editing === "new" ? null : editing}
          onClose={() => setEditing(null)}
          onSaved={(msg) => { setEditing(null); toast(msg); reload(); }}
        />
      )}
      {issuing && (
        <IssueModal
          item={issuing}
          onClose={() => setIssuing(null)}
          onIssued={(msg) => { setIssuing(null); toast(msg); reload(); }}
        />
      )}
      {returning && (
        <ReturnModal
          issue={returning}
          onClose={() => setReturning(null)}
          onDone={(msg) => { setReturning(null); toast(msg); reload(); }}
        />
      )}
      {charging && (
        <ChargeModal
          issue={charging}
          existing={chargesQ.data?.get(charging.id) ?? null}
          country={tenant.country}
          onClose={() => setCharging(null)}
          onDone={(msg) => { setCharging(null); toast(msg); reload(); }}
        />
      )}
      {moving && (
        <MovementModal
          item={moving.item}
          action={moving.action}
          onClose={() => setMoving(null)}
          onDone={(msg) => { setMoving(null); toast(msg); reload(); }}
        />
      )}
      {openItemId && !moving && !issuing && !returning && !editing && (
        <ItemHistoryModal
          itemId={openItemId}
          fallback={registerRows.find((i) => i.id === openItemId) ?? null}
          reloadKey={reloadKey}
          country={tenant.country}
          onMove={(item, action) => setMoving({ item, action })}
          onClose={() => setParam("item", null)}
          onIssue={(item) => { setIssuing(item); setParam("item", null); }}
          onReturn={(r) => setReturning(r)}
          onRetire={async (item, retired) => {
            try {
              await setItemRetired(item.id, retired);
              // The API's register list leaves a written-off item out, so its window stays open: it can be put back at once.
              const stay = retired && onApi();
              toast(retired ? `${item.name} written off.${stay ? " It is off the register list; put it back from this window if that was a mistake." : ""}` : `${item.name} is back on the register.`);
              if (!stay) setParam("item", null);
              reload();
            } catch (err) {
              toast(err instanceof Error ? `Could not save that: ${err.message}` : "Could not save that.", "error");
            }
          }}
        />
      )}
    </>
  );
}

function IssueTable({ rows, onReturn, onHolder, charges, onCharge, country, empty, compact, pageSize }: {
  rows: InventoryIssueRow[];
  onReturn?: (r: InventoryIssueRow) => void;
  onHolder?: (r: InventoryIssueRow) => void;
  /** Standing charges by issue; with onCharge, a learner's lost or damaged item offers "Charge to fees". */
  charges?: Map<string, FeeCharge> | null;
  onCharge?: (r: InventoryIssueRow) => void;
  country?: string;
  empty: { title: string; body: string };
  compact?: boolean;
  /** 0 when the caller pages on the server. */
  pageSize?: number;
}) {
  const chargeable = (r: InventoryIssueRow) => !!onCharge && r.holderKind === "learner" && (r.status === "lost" || r.status === "damaged");
  function action(r: InventoryIssueRow) {
    if (r.status === "out") return onReturn ? <Button onClick={(e) => { e.stopPropagation(); onReturn(r); }}>Return</Button> : null;
    if (!chargeable(r)) return null;
    const charge = charges?.get(r.id);
    return charge ? (
      <button type="button" className="text-[12.5px] text-ink-muted underline-offset-2 hover:underline"
        onClick={(e) => { e.stopPropagation(); onCharge!(r); }} title="See or cancel the charge">
        Charged {formatMoney(charge.amountCents, country ?? "KE")}
      </button>
    ) : (
      <Button onClick={(e) => { e.stopPropagation(); onCharge!(r); }}>Charge to fees</Button>
    );
  }
  return (
    <DataTable
      columns={[
        ...(compact ? [] : [{ key: "item", header: "Item", width: "1.5fr", render: (r: InventoryIssueRow) => <Cell sub={r.assetTag ?? undefined}>{r.itemName}{r.quantity > 1 ? ` × ${r.quantity}` : ""}</Cell> }]),
        {
          key: "holder", header: "With", width: "1.5fr",
          render: (r: InventoryIssueRow) => (
            <Cell sub={`${r.holderKind === "learner" ? "Learner" : "Staff"}${r.holderDetail ? ` · ${r.holderDetail}` : ""}`}>
              {onHolder ? (
                <button type="button" className="text-left underline-offset-2 hover:underline" onClick={(e) => { e.stopPropagation(); onHolder(r); }}
                  title={`Everything issued to ${r.holderName}`}>
                  {r.holderName}
                </button>
              ) : r.holderName}
              {compact && r.quantity > 1 ? ` × ${r.quantity}` : ""}
            </Cell>
          ),
        },
        { key: "issued", header: "Issued", render: (r: InventoryIssueRow) => <span className="text-[13px]">{issuedOn(r.issued_at)}</span> },
        {
          key: "due", header: "Due back",
          render: (r: InventoryIssueRow) => {
            if (r.status !== "out") return <span className="text-[13px] text-ink-faint">{r.closed_at ? `Closed ${issuedOn(r.closed_at)}` : "—"}</span>;
            const late = daysOverdue(r);
            return late > 0
              ? <Badge tone="warn">{late} day{late === 1 ? "" : "s"} overdue</Badge>
              : <span className="text-[13px]">{r.due_on ? formatShortDate(r.due_on) : "No date"}</span>;
          },
        },
        {
          key: "status", header: "Status",
          render: (r: InventoryIssueRow) => (
            <Badge tone={STATUS_TONE[r.status]}>
              {ISSUE_STATUS_LABEL[r.status]}{r.returned_condition && r.status !== "lost" ? ` · ${ITEM_CONDITION_LABEL[r.returned_condition].toLowerCase()}` : ""}
            </Badge>
          ),
        },
        ...(onReturn || onCharge ? [{
          key: "actions", header: "", align: "right" as const,
          render: action,
        }] : []),
      ]}
      rows={rows}
      rowKey={(r) => r.id}
      pageSize={pageSize ?? (compact ? 10 : undefined)}
      rowsLabel="issues"
      minWidth={compact ? "560px" : "880px"}
      empty={empty}
    />
  );
}

// ---------------------------------------------------------------- add / edit

function ItemModal({ item, onClose, onSaved }: { item: InventoryItemRow | null; onClose: () => void; onSaved: (msg: string) => void }) {
  const { tenant } = useTenantSession();
  const caps = inventoryCapabilities();
  const [form, setForm] = useState({
    name: item?.name ?? "",
    category: item?.category ?? ("textbooks" as InventoryCategory),
    tracking: item?.tracking ?? ("stock" as InventoryItemRow["tracking"]),
    quantity: String(item?.quantity ?? 1),
    asset_tag: item?.asset_tag ?? "",
    condition: item?.condition ?? ("new" as ItemCondition),
    location: item?.location ?? "",
    purchased_on: item?.purchased_on ?? "",
    unit_cost: costInputFromCents(item?.unit_cost_cents ?? null),
    notes: item?.notes ?? "",
    unit: item?.unit ?? "",
    consumable: item?.consumable ?? false,
    reorder_level: item?.reorder_level != null ? String(item.reorder_level) : "",
  });
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => setForm((f) => ({ ...f, [k]: v }));

  const qty = Number(form.quantity);
  // The price is kept as whole cents (a bigint column on Supabase, a safe integer on the API), read from the text without floating-point sums.
  const costParsed = parseCostInput(form.unit_cost);
  const costBad = !costParsed.ok;
  const notesBad = form.notes.trim().length > INVENTORY_NOTES_MAX;
  // On the API an edit cannot change the count or the tracking type (only a delivery, use or stock-take moves a count): both are shown as they are.
  const countFixed = !!item && onApi();
  // A new stock line may start empty where deliveries exist to fill it; an edit that can change the count still never goes below 0.
  const minNewQty = caps.editItem || caps.stockMovements ? 0 : 1;
  const qtyBad = form.tracking === "stock" && !countFixed && (!Number.isInteger(qty) || qty < minNewQty);
  const reorder = form.reorder_level.trim() === "" ? null : Number(form.reorder_level);
  const reorderBad = reorder != null && (!Number.isInteger(reorder) || reorder < 0);
  const unitBad = form.unit.trim().length > 20;
  // a consumable already on the register moves only with deliveries, use and stock-takes
  const countLocked = (!!item && item.consumable && form.consumable) || countFixed;
  const minQty = Math.max(item?.out ?? 0, minNewQty);

  async function save() {
    if (!form.name.trim() || qtyBad || costBad || notesBad || reorderBad || unitBad) return;
    if (form.tracking === "stock" && !countFixed && qty < minQty) {
      setError(`${minQty} copies are out with people, so the school owns at least ${minQty}.`);
      return;
    }
    setSaving(true);
    setError(null);
    const input: InventoryItemInput = {
      name: form.name.trim(),
      category: form.category,
      tracking: form.tracking,
      quantity: form.tracking === "asset" ? 1 : qty,
      asset_tag: form.asset_tag.trim() || null,
      condition: form.condition,
      location: form.location.trim() || null,
      purchased_on: form.purchased_on || null,
      unit_cost_cents: costParsed.ok ? costParsed.cents : null,
      notes: form.notes.trim() || null,
      unit: form.tracking === "stock" ? form.unit.trim() || null : null,
      consumable: form.tracking === "stock" && form.consumable,
      reorder_level: form.tracking === "stock" ? reorder : null,
    };
    try {
      await saveInventoryItem(tenant.id, input, item?.id);
      onSaved(item ? `${input.name} saved.` : `${input.name} added to the register.`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save that.");
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Inventory"
      title={item ? `Edit ${item.name}` : "Add an item"}
      blurb="One thing with its own tag (a projector, a microscope), or a stock of identical copies (a class set of textbooks, hockey sticks)."
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="accent" onClick={() => void save()} disabled={saving || !form.name.trim() || qtyBad || costBad || notesBad || reorderBad || unitBad}>
            {saving ? "Saving…" : item ? "Save" : "Add item"}
          </Button>
        </>
      }
    >
      <div className="grid gap-3.5">
        <TextField id="inv-name" label="Name" placeholder="e.g. KLB Biology Form 2" value={form.name} onChange={(e) => set("name", e.target.value)} />
        <div className="grid gap-3.5 sm:grid-cols-2">
          <SelectField id="inv-category" label="Category" value={form.category} onChange={(e) => set("category", e.target.value as InventoryCategory)} options={CATEGORY_OPTIONS} />
          <SelectField
            id="inv-tracking" label="Tracked as" value={form.tracking}
            // an asset with copies out can't become stock and back mid-loan; keep it simple. On the API it is fixed when the item is added.
            disabled={!!item?.out || countFixed}
            hint={countFixed ? "Fixed when the item is added." : undefined}
            onChange={(e) => set("tracking", e.target.value as InventoryItemRow["tracking"])}
            options={[{ value: "stock", label: "Stock (many identical copies)" }, { value: "asset", label: "One item with its own tag" }]}
          />
        </div>
        <div className="grid gap-3.5 sm:grid-cols-2">
          {form.tracking === "stock" ? (
            <TextField id="inv-qty" label={form.consumable ? `In stock${form.unit.trim() ? ` (${form.unit.trim()})` : ""}` : "Copies owned"} type="number" min={minQty}
              value={form.quantity} onChange={(e) => set("quantity", e.target.value)} disabled={countLocked}
              error={qtyBad ? "A whole number, 0 or more." : undefined}
              hint={countFixed ? "Changes with Stock-take and Receive: open the item from the register." : countLocked ? "Changes with deliveries, use and stock-takes (open the item)." : minQty ? `${minQty} out with people now.` : form.consumable && !item ? "Opening stock." : undefined} />
          ) : (
            <TextField id="inv-tag" label="Asset tag or serial" mono placeholder="e.g. PRJ-007" value={form.asset_tag} onChange={(e) => set("asset_tag", e.target.value)} />
          )}
          <SelectField id="inv-condition" label="Condition" value={form.condition} onChange={(e) => set("condition", e.target.value as ItemCondition)} options={CONDITION_OPTIONS} />
        </div>
        {form.tracking === "stock" && caps.stockMovements && (
          <>
            <label className="flex items-start gap-2 text-[13px]">
              <input type="checkbox" className="mt-0.5" checked={form.consumable} onChange={(e) => set("consumable", e.target.checked)} />
              <span>Used up, not handed out and returned<span className="block text-[12px] text-ink-faint">Kitchen food, chalk, printer paper. Record deliveries and daily use instead of issuing.</span></span>
            </label>
            <div className="grid gap-3.5 sm:grid-cols-2">
              <div>
                <TextField id="inv-unit" label="Counted in (optional)" placeholder="e.g. kg, litres, bags" list="inv-units" maxLength={20}
                  value={form.unit} onChange={(e) => set("unit", e.target.value)} error={unitBad ? "At most 20 characters." : undefined} />
                <datalist id="inv-units">{UNIT_SUGGESTIONS.map((u) => <option key={u} value={u} />)}</datalist>
              </div>
              <TextField id="inv-reorder" label="Reorder at (optional)" type="number" min={0} step={1} value={form.reorder_level}
                onChange={(e) => set("reorder_level", e.target.value)} error={reorderBad ? "A whole number, 0 or more." : undefined}
                hint="Shown as Low at or below this." />
            </div>
          </>
        )}
        {form.tracking === "stock" && (
          <TextField id="inv-tag-stock" label="Tag or code (optional)" mono placeholder="e.g. BIO-F2" value={form.asset_tag} onChange={(e) => set("asset_tag", e.target.value)} />
        )}
        <div className="grid gap-3.5 sm:grid-cols-2">
          <TextField id="inv-location" label="Kept in (optional)" placeholder="e.g. Library store" value={form.location} onChange={(e) => set("location", e.target.value)} />
          {caps.itemCostAndNotes && (
            <TextField id="inv-purchased" label="Bought on (optional)" type="date" value={form.purchased_on} onChange={(e) => set("purchased_on", e.target.value)} />
          )}
        </div>
        {caps.itemCostAndNotes && (
          <>
            <TextField id="inv-cost" label={form.tracking === "stock" ? `Cost per ${form.consumable ? form.unit.trim() || "unit" : "copy"} (optional)` : "Cost (optional)"} type="number" min={0} step="0.01"
              value={form.unit_cost} onChange={(e) => set("unit_cost", e.target.value)}
              hint={`In ${countryProfile(tenant.country).currencySymbol}, like 150 or 149.50.`}
              error={costParsed.ok ? undefined : costParsed.message} />
            <TextArea id="inv-notes" label="Notes (optional)" value={form.notes} onChange={(e) => set("notes", e.target.value)}
              error={notesBad ? `At most ${INVENTORY_NOTES_MAX.toLocaleString("en-KE")} characters.` : undefined} />
          </>
        )}
        {error && <p role="alert" className="text-[12.5px] text-warn-ink">{error}</p>}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- issue

type HolderKind = "learner" | "staff" | "class";

function IssueModal({ item, onClose, onIssued }: {
  item: InventoryItemRow; onClose: () => void; onIssued: (msg: string) => void;
}) {
  const { tenant } = useTenantSession();
  const caps = inventoryCapabilities();
  // who something can go to: read when Issue opens, not with the register
  const { data: people } = useQuery(invKey(tenant.id, "people"), () => fetchInventoryPeople(tenant.id), { staleTime: 5 * 60_000 });
  const [kind, setKind] = useState<HolderKind>("learner");
  const [search, setSearch] = useState("");
  const [holderId, setHolderId] = useState("");
  const [classId, setClassId] = useState("");
  const [quantity, setQuantity] = useState("1");
  // textbooks come back at the end of the year; everything else is the office's call
  const [dueOn, setDueOn] = useState(item.category === "textbooks" ? endOfSchoolYear() : "");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const s = search.trim().toLowerCase();
  const options = useMemo(() => {
    if (!people) return [];
    const list = kind === "learner"
      ? people.learners.map((l) => ({ id: l.id, label: `${l.full_name} · ADM ${l.admission_no}`, hay: `${l.full_name} ${l.admission_no}` }))
      : people.staff.map((p) => ({ id: p.id, label: `${p.full_name}${p.staff_title ? ` · ${p.staff_title}` : ""}`, hay: `${p.full_name} ${p.staff_title ?? ""}` }));
    return list.filter((o) => !s || o.hay.toLowerCase().includes(s)).slice(0, 200);
  }, [people, kind, s]);

  const qty = item.tracking === "asset" ? 1 : Number(quantity);
  const qtyBad = !Number.isInteger(qty) || qty < 1 || qty > item.available;
  const chosen = kind === "class" ? !!classId : !!holderId;

  async function issue() {
    if (!chosen || (kind !== "class" && qtyBad)) return;
    setSaving(true);
    setError(null);
    try {
      if (kind === "class") {
        const n = await issueInventoryToClass(item.id, classId, dueOn || null);
        const cls = people?.classes.find((c) => c.id === classId)?.name ?? "the class";
        onIssued(n === 0 ? `Everyone in ${cls} already has ${item.name}.` : `${item.name} issued to ${n} learner${n === 1 ? "" : "s"} in ${cls}.`);
      } else {
        await issueInventoryItem({
          tenantId: tenant.id, itemId: item.id, quantity: qty, dueOn: dueOn || null, note,
          holder: kind === "learner" ? { kind: "learner", studentId: holderId } : { kind: "staff", profileId: holderId },
        });
        const who = options.find((o) => o.id === holderId)?.label.split(" · ")[0] ?? "them";
        onIssued(`${item.name}${qty > 1 ? ` × ${qty}` : ""} issued to ${who}.`);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not issue that.");
      setSaving(false);
    }
  }

  const kinds: { key: HolderKind; label: string }[] = [
    { key: "learner", label: "A learner" },
    { key: "staff", label: "Staff" },
    ...(item.tracking === "stock" ? [{ key: "class" as const, label: "A whole class" }] : []),
  ];

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow={item.tracking === "stock" ? `${item.available} of ${item.quantity} on the shelf` : item.asset_tag ?? "Inventory"}
      title={`Issue ${item.name}`}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="accent" onClick={() => void issue()} disabled={saving || !chosen || (kind !== "class" && qtyBad)}>
            {saving ? "Issuing…" : "Issue"}
          </Button>
        </>
      }
    >
      <div className="grid gap-3.5">
        <div role="group" aria-label="Issue to" className="flex w-fit rounded-md border border-[#D3DAD5] bg-white p-0.5">
          {kinds.map((k) => (
            <button key={k.key} type="button" aria-pressed={kind === k.key} className="rounded px-3 py-1.5 text-small"
              onClick={() => { setKind(k.key); setHolderId(""); setSearch(""); }}
              style={kind === k.key ? { background: "#17402A", color: "#fff", fontWeight: 600 } : {}}>
              {k.label}
            </button>
          ))}
        </div>

        {kind === "class" ? (
          <SelectField id="issue-class" label="Class" value={classId} onChange={(e) => setClassId(e.target.value)}
            hint="One copy to every learner in the class who doesn't already have one. If there aren't enough copies, nobody is issued one."
            options={[{ value: "", label: people ? "Choose a class" : "Loading…" }, ...(people?.classes ?? []).map((c) => ({ value: c.id, label: c.name }))]} />
        ) : (
          <>
            <TextField id="issue-search" label={kind === "learner" ? "Find the learner" : "Find the staff member"}
              placeholder={kind === "learner" ? "Name or admission number" : "Name or title"}
              value={search} onChange={(e) => setSearch(e.target.value)} />
            <SelectField id="issue-holder" label={kind === "learner" ? "Learner" : "Staff member"} value={holderId} onChange={(e) => setHolderId(e.target.value)}
              options={[{ value: "", label: !people ? "Loading…" : options.length ? `Choose (${options.length}${options.length === 200 ? "+" : ""} match${options.length === 1 ? "" : "es"})` : "No one matches" },
                ...options.map((o) => ({ value: o.id, label: o.label }))]} />
            {item.tracking === "stock" && (
              <TextField id="issue-qty" label="Copies" type="number" min={1} max={item.available} value={quantity} onChange={(e) => setQuantity(e.target.value)}
                error={qtyBad ? `Between 1 and ${item.available}.` : undefined} />
            )}
          </>
        )}

        <div className="flex flex-wrap items-end gap-2">
          <div className="min-w-[200px] flex-1">
            <TextField id="issue-due" label="Due back (optional)" type="date" value={dueOn} onChange={(e) => setDueOn(e.target.value)} />
          </div>
          <Button onClick={() => setDueOn(endOfSchoolYear())}>End of year</Button>
          {dueOn && <Button onClick={() => setDueOn("")}>No date</Button>}
        </div>
        {kind !== "class" && caps.issueNote && <TextField id="issue-note" label="Note (optional)" placeholder="e.g. Cover torn on arrival" maxLength={onApi() ? INVENTORY_ISSUE_NOTE_MAX : undefined} value={note} onChange={(e) => setNote(e.target.value)} />}
        {error && <p role="alert" className="text-[12.5px] text-warn-ink">{error}</p>}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- return

function ReturnModal({ issue, onClose, onDone }: { issue: InventoryIssueRow; onClose: () => void; onDone: (msg: string) => void }) {
  const { tenant } = useTenantSession();
  const canCharge = useCanChargeToFees(tenant.id);
  const [outcome, setOutcome] = useState<Exclude<IssueStatus, "out">>("returned");
  const [condition, setCondition] = useState<ItemCondition>(issue.condition_out ?? "good");
  const [note, setNote] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    setSaving(true);
    setError(null);
    try {
      // added to whatever was noted when it went out, not instead of it
      const fullNote = note.trim() && issue.note ? `${issue.note} · ${note.trim()}` : note;
      await closeInventoryIssue(issue.id, outcome, outcome === "lost" ? null : condition, fullNote);
      // Never charged automatically: the office can do it from History if the family is to pay.
      const chargeHint = canCharge && issue.holderKind === "learner" && outcome !== "returned" ? " To charge the family, use Charge to fees under History." : "";
      onDone((outcome === "lost"
        ? `${issue.itemName} marked lost by ${issue.holderName}.`
        : `${issue.itemName} returned by ${issue.holderName}.`) + chargeHint);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save that.");
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow={`Issued ${issuedOn(issue.issued_at)}${issue.condition_out ? ` · ${ITEM_CONDITION_LABEL[issue.condition_out].toLowerCase()} when issued` : ""}`}
      title={`${issue.itemName}${issue.quantity > 1 ? ` × ${issue.quantity}` : ""} from ${issue.holderName}`}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant={outcome === "lost" ? "danger" : "accent"} onClick={() => void save()} disabled={saving}>
            {saving ? "Saving…" : outcome === "lost" ? "Mark lost" : "Record return"}
          </Button>
        </>
      }
    >
      <div className="grid gap-3.5">
        <SelectField id="return-outcome" label="What happened" value={outcome} onChange={(e) => setOutcome(e.target.value as typeof outcome)}
          hint={outcome === "lost" ? (issue.quantity > 1 ? `${issue.quantity} copies come off the stock count.` : "The item is written off the register.") : undefined}
          options={[
            { value: "returned", label: "Returned" },
            { value: "damaged", label: "Returned damaged" },
            { value: "lost", label: "Lost / not returned" },
          ]} />
        {outcome !== "lost" && (
          <SelectField id="return-condition" label="Condition on return" value={condition} onChange={(e) => setCondition(e.target.value as ItemCondition)} options={CONDITION_OPTIONS} />
        )}
        <TextField id="return-note" label="Note (optional)" placeholder={outcome === "lost" ? "e.g. Family to replace it" : "e.g. Spine broken"} value={note} onChange={(e) => setNote(e.target.value)} />
        {error && <p role="alert" className="text-[12.5px] text-warn-ink">{error}</p>}
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- charge to fees

/**
 * Charges the learner's family for a lost or damaged item, on this term's
 * invoice. Starts from the item's cost (suggestedCharge) but the office
 * decides: change the amount, the wording, or close without charging. A
 * standing charge can be cancelled here too, with a reason.
 */
function ChargeModal({ issue, existing, country, onClose, onDone }: {
  issue: InventoryIssueRow; existing: FeeCharge | null; country: string;
  onClose: () => void; onDone: (msg: string) => void;
}) {
  const { tenant } = useTenantSession();
  const itemQ = useQuery(invKey(tenant.id, "item", issue.item_id), () => fetchInventoryItem(issue.item_id));
  if (itemQ.loading) return <Modal open onClose={onClose} eyebrow="Fees" title={`Charge ${issue.holderName} for ${issue.itemName}`}><TableSkeleton rows={2} /></Modal>;
  return <ChargeForm issue={issue} unitCostCents={itemQ.data?.unit_cost_cents ?? null} existing={existing} country={country} onClose={onClose} onDone={onDone} />;
}

function ChargeForm({ issue, unitCostCents, existing, country, onClose, onDone }: {
  issue: InventoryIssueRow; unitCostCents: number | null; existing: FeeCharge | null; country: string;
  onClose: () => void; onDone: (msg: string) => void;
}) {
  const suggested = suggestedCharge({ status: issue.status, quantity: issue.quantity, itemName: issue.itemName, unitCostCents });
  const [amount, setAmount] = useState(suggested.amountCents == null ? "" : String(Math.round(suggested.amountCents / 100)));
  const [reason, setReason] = useState(suggested.reason);
  const [voidReason, setVoidReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function run(fn: () => Promise<string>) {
    setSaving(true);
    setError(null);
    try {
      onDone(await fn());
    } catch (err) {
      setError(err instanceof Error ? err.message : "Could not save that.");
      setSaving(false);
    }
  }

  const charge = () => run(async () => {
    const whole = Number(amount);
    if (!Number.isFinite(whole) || whole <= 0 || !Number.isInteger(whole)) throw new Error("Enter the amount to charge, in whole shillings.");
    if (!reason.trim()) throw new Error("Say what the charge is for.");
    await chargeLearner({ studentId: issue.student_id!, amountCents: whole * 100, reason, issueId: issue.id });
    return `${formatMoney(whole * 100, country)} added to ${issue.holderName}'s fees.`;
  });

  const cancel = () => run(async () => {
    if (!voidReason.trim()) throw new Error("Say why the charge is being cancelled.");
    await voidFeeCharge(existing!.id, voidReason, existing!.invoiceId);
    return `Charge cancelled. ${issue.holderName}'s balance is ${formatMoney(existing!.amountCents, country)} lower.`;
  });

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow={`${issue.status === "lost" ? "Lost" : "Returned damaged"}${issue.closed_at ? ` ${issuedOn(issue.closed_at)}` : ""}`}
      title={existing ? `Charged to ${issue.holderName}` : `Charge ${issue.holderName} for ${issue.itemName}`}
      actions={
        <>
          <Button onClick={onClose}>{existing ? "Close" : "Don't charge"}</Button>
          {existing
            ? <Button variant="danger" onClick={() => void cancel()} disabled={saving}>{saving ? "Cancelling…" : "Cancel the charge"}</Button>
            : <Button variant="accent" onClick={() => void charge()} disabled={saving}>{saving ? "Charging…" : "Add to fees"}</Button>}
        </>
      }
    >
      {existing ? (
        <div className="grid gap-3.5">
          <p className="text-[13px]">
            <span className="font-medium">{existing.reason}</span>: {formatMoney(existing.amountCents, country)}, added {formatShortDate(existing.createdAt.slice(0, 10))}.
            It's on this term's invoice and in the family's balance.
          </p>
          <TextField id="charge-void-reason" label="Reason for cancelling" placeholder="e.g. The book was found" value={voidReason} onChange={(e) => setVoidReason(e.target.value)} />
          {error && <p role="alert" className="text-[12.5px] text-warn-ink">{error}</p>}
        </div>
      ) : (
        <div className="grid gap-3.5">
          <TextField id="charge-amount" label="Amount" type="number" min={1} step={1} value={amount} onChange={(e) => setAmount(e.target.value)}
            hint={unitCostCents == null
              ? "The register has no cost for this item. Enter what the family should pay."
              : `The register's cost is ${formatMoney(unitCostCents, country)}${issue.quantity > 1 ? ` a copy, ${issue.quantity} copies` : ""}. Change it if the family should pay less, for damage or wear.`} />
          <TextField id="charge-reason" label="On the fee statement as" maxLength={200} value={reason} onChange={(e) => setReason(e.target.value)} />
          <p className="text-[12px] text-ink-faint">Added to this term's invoice. The family sees it on their Fees screen and it's in the balance they pay, by M-Pesa or otherwise.</p>
          {error && <p role="alert" className="text-[12.5px] text-warn-ink">{error}</p>}
        </div>
      )}
    </Modal>
  );
}

// ---------------------------------------------------------------- item history

/** An item and its history, read when it is opened (from the register, the stock pages or a shared ?item= link). */
function ItemHistoryModal({ itemId, fallback, reloadKey, country, onMove, onClose, onIssue, onReturn, onRetire }: {
  itemId: string;
  /** The row the register already has, shown while the item is read. */
  fallback: InventoryItemRow | null;
  reloadKey: number;
  country: string;
  onMove: (item: InventoryItemRow, action: MoveAction) => void;
  onClose: () => void;
  onIssue: (item: InventoryItemRow) => void;
  onReturn: (r: InventoryIssueRow) => void;
  onRetire: (item: InventoryItemRow, retired: boolean) => Promise<void>;
}) {
  const { tenant } = useTenantSession();
  const itemQ = useQuery(invKey(tenant.id, "item", itemId), () => fetchInventoryItem(itemId));
  const issuesQ = useQuery(invKey(tenant.id, "item-issues", itemId), () => fetchItemIssues(itemId).then((r) => sortIssues(r)));
  const item = itemQ.data ?? fallback;
  if (!item) {
    return (
      <Modal open onClose={onClose} eyebrow="Inventory" title={itemQ.error ? "Could not open that item" : "Loading…"} width={760}>
        {itemQ.error ? <p className="text-[12.5px] text-warn-ink">{itemQ.error.message}</p> : <TableSkeleton rows={4} />}
      </Modal>
    );
  }
  return (
    <ItemHistoryBody item={item} issues={issuesQ.data} issuesLoading={issuesQ.loading} reloadKey={reloadKey} country={country}
      onMove={(a) => onMove(item, a)} onClose={onClose} onIssue={() => onIssue(item)} onReturn={onReturn} onRetire={(r) => onRetire(item, r)} />
  );
}

function ItemHistoryBody({ item, issues: loadedIssues, issuesLoading, reloadKey, country, onMove, onClose, onIssue, onReturn, onRetire }: {
  item: InventoryItemRow;
  issues: InventoryIssueRow[] | null;
  issuesLoading: boolean;
  reloadKey: number;
  country: string;
  /** Receive, Use or Stock-take on a stock line. */
  onMove: (action: MoveAction) => void;
  onClose: () => void;
  onIssue: () => void;
  onReturn: (r: InventoryIssueRow) => void;
  onRetire: (retired: boolean) => Promise<void>;
}) {
  const caps = inventoryCapabilities();
  const [busy, setBusy] = useState(false);
  const issues = loadedIssues ?? [];
  const facts = [
    INVENTORY_CATEGORY_LABEL[item.category],
    item.tracking === "stock" ? (item.consumable ? `${formatQty(item.quantity, item.unit)} in stock` : `${item.available} of ${item.quantity} on the shelf`) : item.out ? "Out" : "In store",
    item.reorder_level != null ? `Reorder at ${formatQty(item.reorder_level, item.unit)}` : null,
    ITEM_CONDITION_LABEL[item.condition],
    item.location,
    item.purchased_on ? `Bought ${formatShortDate(item.purchased_on)} ${item.purchased_on.slice(0, 4)}` : null,
    // the register list shows a written-off item struck through; where it leaves it out the window is the only place that says so
    item.retired_at && onApi() ? `Written off ${formatShortDate(item.retired_at.slice(0, 10))} ${item.retired_at.slice(0, 4)}` : null,
  ].filter(Boolean).join(" · ");

  return (
    <Modal
      open
      onClose={onClose}
      width={760}
      eyebrow={item.asset_tag ?? "Inventory"}
      title={item.name}
      blurb={facts}
      footNote={item.notes ?? undefined}
      actions={
        <>
          {(!item.retired_at || caps.unretireItem) && (
            <Button variant={item.retired_at ? "secondary" : "danger"} disabled={busy || (!item.retired_at && item.out > 0)}
              title={!item.retired_at && item.out > 0 ? "Get back what's out before writing it off" : undefined}
              onClick={async () => { setBusy(true); await onRetire(!item.retired_at); setBusy(false); }}>
              {item.retired_at ? "Put back on the register" : "Write off"}
            </Button>
          )}
          {caps.stockMovements && item.tracking === "stock" && !item.retired_at && (
            <>
              <Button onClick={() => onMove("adjusted")}>Stock-take</Button>
              <Button onClick={() => onMove("received")}>Receive</Button>
            </>
          )}
          {item.consumable
            ? <Button variant="accent" disabled={!!item.retired_at || item.quantity === 0} onClick={() => onMove("used")}>Use</Button>
            : <Button variant="accent" disabled={!!item.retired_at || item.available === 0} onClick={onIssue}>Issue</Button>}
        </>
      }
    >
      <div className="grid gap-4">
        {caps.stockMovements && item.tracking === "stock" && (
          <section className="grid gap-2">
            <h3 className="text-[12.5px] font-semibold uppercase tracking-wide text-ink-muted">Deliveries, use and stock-takes</h3>
            <MovementList itemId={item.id} unit={item.unit} reloadKey={reloadKey} country={country} />
          </section>
        )}
        {(!item.consumable || issues.length > 0) && (
          <section className="grid gap-2">
            {item.tracking === "stock" && <h3 className="text-[12.5px] font-semibold uppercase tracking-wide text-ink-muted">Issued to people</h3>}
            {issuesLoading ? <TableSkeleton rows={4} /> : <IssueTable
              rows={issues}
              onReturn={onReturn}
              compact
              empty={{ title: "Never issued", body: "Every hand-out and return of this item will be listed here." }}
            />}
          </section>
        )}
      </div>
    </Modal>
  );
}
