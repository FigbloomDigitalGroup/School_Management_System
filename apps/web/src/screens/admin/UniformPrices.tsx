import { useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import {
  apiCreateUniformItem, apiListUniformItems, apiUpdateUniformItem, fetchSchoolYearGroups, formatMoney, userMessage,
  type ApiUniformItem, type YearGroup,
} from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { confirmDialog } from "../../components/ui/Confirm";
import { Cell, DataTable, Mono } from "../../components/ui/DataTable";
import { SelectField, TextField } from "../../components/ui/Field";
import { Modal } from "../../components/ui/Modal";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useToast } from "../../components/ui/Toast";
import { invalidate, useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { yearOptions } from "./FeeStructureView";
import {
  AUDIENCE_CHOICES, PRICE_LIST_NOTE, UNIFORM_INVOICE_NOTE, emptyItemForm, filterItems, formFromItem, itemAudience, itemChange, itemLabel, listSummary,
  newItemInput, splitByActive, uniformKey, type ItemForm, type ItemFormErrors,
} from "./UniformPricesView";

/**
 * Uniform prices (admin/uniform-prices, API build; opened from Fees): the school's uniform price list, by item and size, with the price in
 * whole shillings and who it is for (every learner, or one year group). An item is added, changed, or taken off the list (never deleted: past
 * sales keep their own copy of the name, size and price). Every uniform amount comes from this list; nobody types one when selling. Reading
 * needs the Finance read right and changing needs the write right; the API decides, and its refusal is shown as it is said.
 */
export function UniformPrices() {
  const toast = useToast();
  const navigate = useNavigate();
  const { tenant } = useTenantSession();

  const itemsQ = useQuery(uniformKey(tenant.id, "items"), () => apiListUniformItems({}, tenant.id), { staleTime: 0 });
  const groupsQ = useQuery(uniformKey(tenant.id, "year-groups"), () => fetchSchoolYearGroups(tenant.id), { staleTime: 10 * 60_000 });

  const [search, setSearch] = useState("");
  const [showOff, setShowOff] = useState(false);
  const [editing, setEditing] = useState<{ item: ApiUniformItem | null } | null>(null);

  const groups: YearGroup[] = useMemo(() => groupsQ.data ?? [], [groupsQ.data]);
  const split = useMemo(() => splitByActive(itemsQ.data ?? []), [itemsQ.data]);
  const rows = useMemo(() => filterItems(showOff ? [...split.onSale, ...split.offList] : split.onSale, search), [split, showOff, search]);
  const money = (cents: number) => formatMoney(cents, tenant.country);

  /** After a change: this screen, the Sell uniform window and the report read again. */
  function refresh() {
    invalidate(uniformKey(tenant.id, ""));
  }

  async function setActive(item: ApiUniformItem, active: boolean) {
    if (!active) {
      const ok = await confirmDialog({
        title: `Take ${itemLabel(item)} off the list?`,
        body: "It can no longer be sold. Sales already made are not touched, and you can put it back on the list later.",
        confirmLabel: "Take off the list",
        danger: true,
      });
      if (!ok) return;
    }
    try {
      await apiUpdateUniformItem(item.id, { active }, tenant.id);
      refresh();
      toast(active ? `${itemLabel(item)} is back on the list.` : `${itemLabel(item)} is off the list.`);
    } catch (err) {
      toast(`Could not change ${itemLabel(item)}: ${userMessage(err)}`, "error");
    }
  }

  const error = itemsQ.error;
  const loading = itemsQ.loading;

  return (
    <>
      <PageHead
        eyebrow="Fees"
        title="Uniform prices"
        blurb="What the school sells, by item and size, and the price of each."
        actions={
          <>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/fees`)}>Back to Fees</Button>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/uniform-report`)}>Uniform report</Button>
            <Button variant="accent" onClick={() => setEditing({ item: null })} disabled={!!error || loading}>Add item</Button>
          </>
        }
      />

      <div className="grid gap-4 px-7 py-6">
        <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">
          {PRICE_LIST_NOTE} {UNIFORM_INVOICE_NOTE}
        </p>

        {error && <SectionError boxed what="load the uniform prices" error={error} onRetry={itemsQ.retry} />}
        {!error && loading && <TableSkeleton rows={6} />}

        {!error && !loading && itemsQ.data && (
          <>
            <p className="text-[13px]">{listSummary(itemsQ.data)}</p>
            <DataTable
              title="Price list"
              filters={
                <div className="flex flex-wrap items-center gap-x-4 gap-y-2">
                  {split.offList.length > 0 && (
                    <label className="flex items-center gap-2 text-[12.5px]">
                      <input type="checkbox" checked={showOff} onChange={(e) => setShowOff(e.target.checked)} style={{ accentColor: "#17402A" }} />
                      Show {split.offList.length.toLocaleString()} taken off the list
                    </label>
                  )}
                  <input
                    value={search}
                    onChange={(e) => setSearch(e.target.value)}
                    placeholder="Search items"
                    aria-label="Search items"
                    className="w-48 rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-small outline-none"
                  />
                </div>
              }
              columns={[
                { key: "item", header: "Item", width: "1.6fr", render: (r: ApiUniformItem) => <Cell>{r.name}</Cell> },
                { key: "size", header: "Size", width: "0.8fr", render: (r: ApiUniformItem) => (r.size_label ? <span className="text-[13px]">{r.size_label}</span> : <span className="text-ink-faint">One size</span>) },
                { key: "price", header: "Price", align: "right", render: (r: ApiUniformItem) => <Mono>{money(r.price_minor)}</Mono> },
                { key: "for", header: "Who it is for", width: "1.1fr", render: (r: ApiUniformItem) => <span className="text-[13px]">{itemAudience(r, groups)}</span> },
                { key: "st", header: "Status", render: (r: ApiUniformItem) => (r.active ? <Badge tone="ok">On sale</Badge> : <Badge>Off the list</Badge>) },
                {
                  key: "act", header: "", align: "right", width: "1.5fr", render: (r: ApiUniformItem) => (
                    <span className="flex justify-end gap-2">
                      <Button onClick={() => setEditing({ item: r })}>Edit</Button>
                      <Button onClick={() => void setActive(r, !r.active)}>{r.active ? "Take off list" : "Put back"}</Button>
                    </span>
                  ),
                },
              ]}
              rows={rows}
              rowKey={(r) => r.id}
              minWidth="820px"
              pageSize={25}
              rowsLabel="items"
              empty={
                search.trim()
                  ? { title: "No item matches", body: "Try the name or the size." }
                  : { title: "Nothing on the price list", body: "Add the uniform items the school sells, one row per size, to start selling uniform." }
              }
            />
          </>
        )}
      </div>

      {editing && (
        <UniformItemModal
          tenantId={tenant.id}
          item={editing.item}
          groups={groups}
          onClose={() => setEditing(null)}
          onSaved={(message) => { setEditing(null); refresh(); toast(message); }}
        />
      )}
    </>
  );
}

/**
 * Add an item to the price list, or change one: its name, size, price and who it is for. What is checked here is what the API checks as well;
 * its answer (a duplicate, a refusal) is shown in the form when it still refuses.
 */
function UniformItemModal({ tenantId, item, groups, onClose, onSaved }: {
  tenantId: string;
  /** The item being changed; null adds a new one. */
  item: ApiUniformItem | null;
  groups: YearGroup[];
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [form, setForm] = useState<ItemForm>(() => (item ? formFromItem(item) : emptyItemForm()));
  const [errors, setErrors] = useState<ItemFormErrors>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const change = (patch: Partial<ItemForm>) => setForm((f) => ({ ...f, ...patch }));
  const years = yearOptions(groups);

  async function save() {
    setFailure(null);
    setSaving(true);
    try {
      if (item === null) {
        const made = newItemInput(form);
        if (!made.ok) { setErrors(made.errors); return; }
        setErrors({});
        await apiCreateUniformItem(made.input, tenantId);
        onSaved(`${itemLabel({ name: made.input.name, size_label: made.input.sizeLabel ?? null })} added to the price list.`);
        return;
      }
      const changed = itemChange(item, form);
      if (!changed.ok) { setErrors(changed.errors); return; }
      setErrors({});
      if (changed.change === null) { onSaved("Nothing was changed."); return; }
      await apiUpdateUniformItem(item.id, changed.change, tenantId);
      onSaved(`${itemLabel({ name: form.name.trim(), size_label: form.size.trim() || null })} saved.`);
    } catch (err) {
      setFailure(userMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Uniform prices"
      title={item ? `Edit ${itemLabel(item)}` : "Add an item"}
      blurb="One row per size. A new price applies to later sales only: sales already made keep the price they were sold at."
      width={560}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="accent" onClick={() => void save()} disabled={saving}>{saving ? "Saving…" : item ? "Save item" : "Add item"}</Button>
        </>
      }
    >
      <div className="grid gap-3.5">
        {failure && <p role="alert" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] text-warn-ink">{failure}</p>}
        <TextField id="uniform-name" label="Item" value={form.name} maxLength={80} placeholder="e.g. Track suit" error={errors.name} onChange={(e) => change({ name: e.target.value })} />
        <div className="grid gap-3 sm:grid-cols-2">
          <TextField
            id="uniform-size"
            label="Size"
            value={form.size}
            maxLength={20}
            placeholder="e.g. 32-34"
            hint="Leave blank when the item has one size."
            error={errors.size}
            onChange={(e) => change({ size: e.target.value })}
          />
          <TextField
            id="uniform-price"
            label="Price (whole shillings)"
            value={form.price}
            inputMode="numeric"
            placeholder="e.g. 2,800"
            error={errors.price}
            onChange={(e) => change({ price: e.target.value })}
          />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <SelectField id="uniform-audience" label="Who it is for" value={form.appliesTo} options={AUDIENCE_CHOICES} onChange={(e) => change({ appliesTo: e.target.value as ItemForm["appliesTo"] })} />
          {form.appliesTo === "form_level" && (
            <SelectField
              id="uniform-year"
              label="Year group"
              value={form.year}
              error={errors.year}
              options={[{ value: "", label: years.length === 0 ? "No classes yet" : "Choose…" }, ...years.map((y) => ({ value: y.value, label: y.label }))]}
              onChange={(e) => change({ year: e.target.value })}
            />
          )}
        </div>
      </div>
    </Modal>
  );
}
