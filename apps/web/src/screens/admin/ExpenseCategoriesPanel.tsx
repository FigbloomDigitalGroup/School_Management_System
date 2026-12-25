import { useState, type FormEvent } from "react";
import {
  MONEY_ENTRY_LIMITS, apiCreateExpenseCategory, apiListExpenseCategories, apiUpdateExpenseCategory, userMessage,
  type ApiExpenseCategory,
} from "@figbloom/shared";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { confirmDialog } from "../../components/ui/Confirm";
import { DataTable } from "../../components/ui/DataTable";
import { TextField } from "../../components/ui/Field";
import { Modal } from "../../components/ui/Modal";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useToast } from "../../components/ui/Toast";
import { invalidate, useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { archiveQuestion, categoryNameProblem, expensesKey, isInUse } from "./ExpensesView";

/**
 * The Categories tab: what expenses are filed under. Every school starts with the same ready-made list and makes it its own: a category is
 * added, renamed (the expenses already under it show the new name) or archived (it takes no new expense, and can be restored). None is deleted,
 * since the expenses under it would lose it.
 */
export function ExpenseCategoriesPanel({ adding, onAddingDone }: {
  /** The form for a new category is open (its button is in the page's header). */
  adding: boolean;
  onAddingDone: () => void;
}) {
  const toast = useToast();
  const { tenant } = useTenantSession();
  const listQ = useQuery(expensesKey(tenant.id, "categories"), () => apiListExpenseCategories({}, tenant.id), { staleTime: 0 });
  const [showArchived, setShowArchived] = useState(false);
  const [renaming, setRenaming] = useState<ApiExpenseCategory | null>(null);
  const [changing, setChanging] = useState<string | null>(null);

  const all = listQ.data ?? [];
  const archived = all.filter((c) => !isInUse(c));
  const rows = showArchived ? [...all.filter(isInUse), ...archived] : all.filter(isInUse);

  async function setArchived(c: ApiExpenseCategory, archive: boolean) {
    if (archive && !(await confirmDialog(archiveQuestion(c.name)))) return;
    setChanging(c.id);
    try {
      await apiUpdateExpenseCategory(c.id, { archived: archive }, tenant.id);
      toast(archive ? `${c.name} archived.` : `${c.name} is in use again.`);
    } catch (err) {
      toast(`Could not ${archive ? "archive" : "restore"} ${c.name}: ${userMessage(err)}`, "error");
    } finally {
      setChanging(null);
      invalidate(expensesKey(tenant.id, ""));
    }
  }

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <p className="max-w-[760px] text-[13px] leading-relaxed text-ink-muted">
        Every expense is filed under one of these, and the school's income and expenditure is read by them. Rename them, add your own, or archive the ones the school does not use.
      </p>
      {listQ.error && <SectionError boxed what="load the categories" error={new Error(userMessage(listQ.error))} onRetry={listQ.retry} />}
      {!listQ.error && listQ.loading && <TableSkeleton rows={8} />}
      {!listQ.error && listQ.data && (
        <DataTable
          title="Expense categories"
          filters={archived.length > 0 ? (
            <label className="flex items-center gap-2 text-[12.5px]">
              <input type="checkbox" checked={showArchived} onChange={(e) => setShowArchived(e.target.checked)} style={{ accentColor: "#17402A" }} />
              Show {archived.length} archived
            </label>
          ) : undefined}
          columns={[
            {
              key: "name", header: "Category", width: "2fr", render: (c: ApiExpenseCategory) => (
                <span className="flex min-w-0 flex-wrap items-center gap-2">
                  <span className={`min-w-0 break-words text-body font-medium ${isInUse(c) ? "" : "text-ink-muted"}`}>{c.name}</span>
                  {!isInUse(c) && <Badge>Archived</Badge>}
                </span>
              ),
            },
            {
              key: "act", header: "", align: "right", width: "1.2fr", render: (c: ApiExpenseCategory) => (
                <span className="flex justify-end gap-2">
                  {isInUse(c) && <Button onClick={() => setRenaming(c)} aria-label={`Rename ${c.name}`}>Rename</Button>}
                  <Button onClick={() => void setArchived(c, isInUse(c))} disabled={changing === c.id} aria-label={`${isInUse(c) ? "Archive" : "Restore"} ${c.name}`}>{isInUse(c) ? "Archive" : "Restore"}</Button>
                </span>
              ),
            },
          ]}
          rows={rows}
          rowKey={(c) => c.id}
          minWidth="320px"
          pageSize={0}
          empty={{ title: "No category is in use", body: "Add one, or restore one from the archive, so that expenses can be recorded." }}
        />
      )}
      {(adding || renaming) && (
        <CategoryWindow
          key={renaming?.id ?? "new"}
          category={renaming}
          tenantId={tenant.id}
          onClose={() => { setRenaming(null); onAddingDone(); }}
          onSaved={(message) => { invalidate(expensesKey(tenant.id, "")); toast(message); }}
        />
      )}
    </div>
  );
}

/** Add a category, or give one another name. The API refuses a name the school already has, whatever its capitals, and says so here. */
export function CategoryWindow({ category, tenantId, onClose, onSaved }: {
  /** The category being renamed; null adds a new one. */
  category: ApiExpenseCategory | null;
  tenantId: string;
  onClose: () => void;
  onSaved: (message: string) => void;
}) {
  const [name, setName] = useState(category?.name ?? "");
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);

  async function save(e: FormEvent) {
    e.preventDefault();
    if (saving) return;
    const bad = categoryNameProblem(name);
    setError(bad);
    if (bad) return;
    if (category && name.trim() === category.name) { onClose(); return; }
    setSaving(true);
    try {
      const saved = category ? await apiUpdateExpenseCategory(category.id, { name }, tenantId) : await apiCreateExpenseCategory(name, tenantId);
      onSaved(category ? `${category.name} is now ${saved.name}.` : `${saved.name} added.`);
      onClose();
    } catch (err) {
      setError(userMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Expenses"
      title={category ? `Rename ${category.name}` : "Add a category"}
      blurb={category ? "The expenses already under it show the new name too." : undefined}
      width={460}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button type="submit" form="category-form" variant="accent" disabled={saving}>{saving ? "Saving…" : category ? "Save name" : "Add category"}</Button>
        </>
      }
    >
      <form id="category-form" noValidate onSubmit={(e) => void save(e)}>
        <TextField id="category-name" label="Name" value={name} maxLength={MONEY_ENTRY_LIMITS.categoryName} placeholder="e.g. Furniture" error={error ?? undefined} onChange={(e) => { setName(e.target.value); setError(null); }} />
      </form>
    </Modal>
  );
}
