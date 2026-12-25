import { useMemo, useRef, useState, type FormEvent } from "react";
import {
  MONEY_ENTRIES_PER_PAGE, MONEY_ENTRY_LIMITS, apiCancelExpense, apiCancelOtherIncome, apiExpensesPage, apiListExpenseCategories, apiOtherIncomePage,
  apiRecordExpense, apiRecordOtherIncome, apiUpdateExpense, apiUpdateOtherIncome, cancelReasonProblem, formatMoney, newIdempotencyKey, today as schoolToday, userMessage,
  type ApiEntryMethod, type ApiExpenseCategory, type ExpenseFilter, type ExpenseInput, type MoneyEntriesPage, type OtherIncomeInput,
} from "@figbloom/shared";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { promptDialog } from "../../components/ui/Confirm";
import { DataTable, type Column } from "../../components/ui/DataTable";
import { SelectField, TextArea, TextField } from "../../components/ui/Field";
import { Modal } from "../../components/ui/Modal";
import { SectionError } from "../../components/ui/SectionError";
import { SettledField } from "../../components/ui/SettledField";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { StatCard } from "../../components/ui/StatCard";
import { useToast } from "../../components/ui/Toast";
import { invalidate, useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import {
  METHODS, NO_FILTERS, PERIODS, WORDS, amountLabel, apiFilterOf, cancelQuestion, cancelledNote, categoryChoices, categoryFilterChoices, categoryHint, datesProblem,
  emptyEntryForm, entryChange, entryOfExpense, entryOfIncome, entryWords, expensesKey, formForNext, formFromEntry, historyLines, isFiltered, isInFilter, methodName, pageWords,
  periodRange, readBack, readEntryForm, recordedMessage, referenceLabel, totalSub,
  type EntryContent, type EntryForm, type EntryFormErrors, type EntryKind, type ListFilters, type MoneyEntry, type Period,
} from "./ExpensesView";
import { formatReportDate } from "./financeReportText";

// ---------------------------------------------------------------- the two lists and their calls

const expenseInput = (c: Partial<EntryContent>): Partial<ExpenseInput> => ({
  spentOn: c.day, categoryId: c.categoryId ?? undefined, amountCents: c.amountCents, payee: c.party, method: c.method, reference: c.reference, note: c.note,
});
const incomeInput = (c: Partial<EntryContent>): Partial<OtherIncomeInput> => ({
  receivedOn: c.day, amountCents: c.amountCents, source: c.party, method: c.method, reference: c.reference, note: c.note,
});

interface EntryCalls {
  page: (filter: ExpenseFilter, cursor: string | null, tenantId: string) => Promise<MoneyEntriesPage<MoneyEntry>>;
  record: (content: EntryContent, idempotencyKey: string, tenantId: string) => Promise<MoneyEntry>;
  correct: (id: string, change: Partial<EntryContent>, tenantId: string) => Promise<MoneyEntry>;
  cancel: (id: string, reason: string, tenantId: string) => Promise<MoneyEntry>;
}

/** Expenses and other income are two lists on the API with the same rules; this is the only place the screen tells them apart. */
const CALLS: Readonly<Record<EntryKind, EntryCalls>> = {
  spending: {
    page: async (filter, cursor, tenantId) => {
      const p = await apiExpensesPage(filter, { cursor }, tenantId);
      return { ...p, entries: p.entries.map(entryOfExpense) };
    },
    record: async (content, idempotencyKey, tenantId) => entryOfExpense(await apiRecordExpense(expenseInput(content) as ExpenseInput, { idempotencyKey }, tenantId)),
    correct: async (id, change, tenantId) => entryOfExpense(await apiUpdateExpense(id, expenseInput(change), tenantId)),
    cancel: async (id, reason, tenantId) => entryOfExpense(await apiCancelExpense(id, reason, tenantId)),
  },
  income: {
    page: async (filter, cursor, tenantId) => {
      const p = await apiOtherIncomePage(filter, { cursor }, tenantId);
      return { ...p, entries: p.entries.map(entryOfIncome) };
    },
    record: async (content, idempotencyKey, tenantId) => entryOfIncome(await apiRecordOtherIncome(incomeInput(content) as OtherIncomeInput, { idempotencyKey }, tenantId)),
    correct: async (id, change, tenantId) => entryOfIncome(await apiUpdateOtherIncome(id, incomeInput(change), tenantId)),
    cancel: async (id, reason, tenantId) => entryOfIncome(await apiCancelOtherIncome(id, reason, tenantId)),
  },
};

// ---------------------------------------------------------------- the list

/**
 * One of the page's two lists: the filters (kept in the address by the page), the total of everything they match, and the entries a page at a
 * time, newest day first. A row opens the entry, to correct it or cancel it. A cancelled entry stays in the list, struck through with its reason, and
 * is in no total.
 */
export function EntriesPanel({ kind, filters, onFilters, recording, onRecord, onRecordingDone }: {
  kind: EntryKind;
  filters: ListFilters;
  onFilters: (next: ListFilters) => void;
  /** The form for a new entry is open (its button is in the page's header). */
  recording: boolean;
  onRecord: () => void;
  onRecordingDone: () => void;
}) {
  const toast = useToast();
  const { tenant } = useTenantSession();
  const words = WORDS[kind];
  const money = (cents: number) => formatMoney(cents, tenant.country);
  const today = schoolToday(tenant.timezone);
  const problem = datesProblem(filters);
  const range = periodRange(filters, today);
  const filter = useMemo(() => apiFilterOf(kind, filters, today), [kind, filters, today]);
  const filterKey = JSON.stringify(filter);

  // The cursors of the pages opened after the first. Another filter is another list: it starts at its first page, also when it is one shown before.
  const [trail, setTrail] = useState<{ of: string; cursors: string[] }>({ of: filterKey, cursors: [] });
  if (trail.of !== filterKey) setTrail({ of: filterKey, cursors: [] });
  const cursors = trail.of === filterKey ? trail.cursors : [];
  const cursor = cursors[cursors.length - 1] ?? null;
  const listQ = useQuery(problem ? null : expensesKey(tenant.id, kind, filterKey, cursor ?? ""), () => CALLS[kind].page(filter, cursor, tenant.id), { staleTime: 0 });
  const categoriesQ = useQuery(kind === "spending" ? expensesKey(tenant.id, "categories") : null, () => apiListExpenseCategories({}, tenant.id), { staleTime: 60_000 });
  const [opened, setOpened] = useState<MoneyEntry | null>(null);

  const list = listQ.data;
  const filtered = isFiltered(kind, filters);
  const change = (patch: Partial<ListFilters>) => onFilters({ ...filters, ...patch });
  const refresh = () => invalidate(expensesKey(tenant.id, ""));
  const total = list ? list.totals.count + list.totals.voided_count : 0;
  const cancelled = list ? cancelledNote(kind, list.totals) : null;

  return (
    <div className="grid grid-cols-[minmax(0,1fr)] gap-4">
      <p className="max-w-[760px] text-[13px] leading-relaxed text-ink-muted">{words.about}</p>

      <EntryFilters kind={kind} filters={filters} categories={categoriesQ.data ?? []} onChange={change} onClear={filtered ? () => onFilters({ ...NO_FILTERS, hideCancelled: filters.hideCancelled }) : undefined} />
      {problem && <p role="alert" className="text-[12.5px] text-warn-ink">{problem}</p>}

      {listQ.error && <SectionError boxed what={`load the ${words.many}`} error={new Error(userMessage(listQ.error))} onRetry={listQ.retry} />}
      {!listQ.error && listQ.loading && <TableSkeleton rows={8} />}

      {!listQ.error && list && (
        <>
          <div className="flex flex-wrap items-end justify-between gap-x-6 gap-y-2">
            <div className="min-w-[220px]">
              <StatCard label={words.totalLabel} value={money(list.totals.amount_minor)} sub={totalSub(kind, list.totals, range)} />
            </div>
            {(cancelled || filters.hideCancelled) && (
              <div className="text-[12.5px] text-ink-muted">
                {cancelled && <p>{cancelled}</p>}
                <label className="mt-1 flex items-center gap-2">
                  <input type="checkbox" checked={filters.hideCancelled} onChange={(e) => change({ hideCancelled: e.target.checked })} style={{ accentColor: "#17402A" }} />
                  Hide cancelled {words.many}
                </label>
              </div>
            )}
          </div>

          <DataTable
            columns={columnsOf(kind, money)}
            rows={list.entries}
            rowKey={(e) => e.id}
            onRowClick={setOpened}
            minWidth={kind === "spending" ? "940px" : "800px"}
            pageSize={0}
            empty={
              cursors.length > 0 ? { title: "Nothing more to show", body: "Go back to the previous page." }
              : filtered ? { title: `No ${words.one} matches`, body: "Change the dates or the other filters.", action: <Button onClick={() => onFilters(NO_FILTERS)}>Clear filters</Button> }
              : { ...words.nothingYet, action: <Button variant="accent" onClick={onRecord}>{words.record}</Button> }
            }
          />

          {(cursors.length > 0 || list.nextCursor !== null) && (
            <nav aria-label={`Pages of ${words.many}`} className="flex flex-wrap items-center justify-between gap-3">
              <span className="text-[12px] text-ink-faint" aria-live="polite">{pageWords(cursors.length * MONEY_ENTRIES_PER_PAGE, list.entries.length, total)}</span>
              <span className="flex gap-2">
                <Button disabled={cursors.length === 0} onClick={() => setTrail({ of: filterKey, cursors: cursors.slice(0, -1) })}>Previous</Button>
                <Button disabled={list.nextCursor === null} onClick={() => setTrail({ of: filterKey, cursors: [...cursors, list.nextCursor!] })}>Next</Button>
              </span>
            </nav>
          )}
        </>
      )}

      {(recording || opened) && (
        <EntryWindow
          key={opened?.id ?? "new"}
          kind={kind}
          entry={opened}
          tenantId={tenant.id}
          country={tenant.country}
          timeZone={tenant.timezone}
          today={today}
          categories={categoriesQ.data}
          categoriesError={categoriesQ.error}
          onRetryCategories={categoriesQ.retry}
          onClose={() => { setOpened(null); onRecordingDone(); }}
          onChanged={(message) => { refresh(); toast(message); }}
          onRecorded={(e) => {
            const message = recordedMessage(kind, e, isInFilter(e, filter), money);
            setTrail({ of: filterKey, cursors: [] }); // newest day first: a new entry is looked for at the top
            refresh();
            toast(message);
            return message;
          }}
        />
      )}
    </div>
  );
}

const DIM = "text-ink-faint line-through";

function columnsOf(kind: EntryKind, money: (cents: number) => string): Column<MoneyEntry>[] {
  const words = WORDS[kind];
  return [
    { key: "day", header: "Date", width: "0.8fr", render: (e) => <span className={`whitespace-nowrap text-[13px] ${e.cancelledAt ? DIM : ""}`}>{formatReportDate(e.day)}</span> },
    {
      key: "party", header: words.partyHeader, width: "2fr", render: (e) => (
        <div className="min-w-0 break-words">
          <div className={`text-body font-medium ${e.cancelledAt ? DIM : ""}`}>{e.party}</div>
          {/* on a phone the table scrolls sideways: the figure and what it was for are read here without scrolling */}
          <div className={`mt-0.5 text-[12px] sm:hidden ${e.cancelledAt ? DIM : "text-ink-muted"}`}>{money(e.amountCents)}{e.categoryName ? ` · ${e.categoryName}` : ""}</div>
          {e.note && <div className="mt-0.5 text-[12px] leading-snug text-ink-muted">{e.note}</div>}
          {e.cancelledAt && <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[12px] text-ink-muted"><Badge>Cancelled</Badge>{e.cancelReason}</div>}
        </div>
      ),
    },
    ...(kind === "spending" ? [{ key: "category", header: "Category", width: "1.2fr", render: (e: MoneyEntry) => <span className={`text-[13px] ${e.cancelledAt ? DIM : ""}`}>{e.categoryName}</span> }] : []),
    {
      key: "method", header: "Method", width: "1.1fr", render: (e) => (
        <div className="min-w-0">
          <div className={`text-[13px] ${e.cancelledAt ? DIM : ""}`}>{methodName(e.method)}</div>
          {e.reference && <div className="mt-0.5 break-words font-mono text-[11px] text-ink-faint">{e.reference}</div>}
        </div>
      ),
    },
    {
      key: "by", header: "Recorded by", width: "1.1fr", render: (e) => (
        <div className="min-w-0">
          <div className="truncate text-[13px]">{e.recordedBy ?? "—"}</div>
          {e.correctedAt && <div className="mt-0.5 truncate text-[11.5px] text-ink-faint">corrected{e.correctedBy && e.correctedBy !== e.recordedBy ? ` by ${e.correctedBy}` : ""}</div>}
        </div>
      ),
    },
    { key: "amount", header: "Amount", align: "right", width: "1fr", render: (e) => <span className={`whitespace-nowrap font-mono text-[12.5px] ${e.cancelledAt ? DIM : ""}`}>{money(e.amountCents)}</span> },
    // a row opens the entry: the mark says there is something behind it, as on the School reports page
    { key: "open", header: "", width: "14px", align: "right", render: () => <span aria-hidden className="text-ink-faint">›</span> },
  ];
}

// ---------------------------------------------------------------- the filters

function EntryFilters({ kind, filters, categories, onChange, onClear }: {
  kind: EntryKind;
  filters: ListFilters;
  categories: readonly ApiExpenseCategory[];
  onChange: (patch: Partial<ListFilters>) => void;
  /** Absent while nothing is filtered. */
  onClear?: () => void;
}) {
  const words = WORDS[kind];
  return (
    <div role="group" aria-label="Filters" className="grid grid-cols-2 items-end gap-3 sm:flex sm:flex-wrap">
      <div className="min-w-0 sm:w-[160px]">
        <SelectField id="entries-period" label="Dates" value={filters.period} options={[...PERIODS]} onChange={(e) => onChange({ period: e.target.value as Period, from: "", to: "" })} />
      </div>
      {filters.period === "dates" && (
        <>
          <div className="min-w-0 sm:w-[160px]"><SettledField id="entries-from" type="date" label="From" value={filters.from} onSettled={(from) => onChange({ from })} /></div>
          <div className="min-w-0 sm:w-[160px]"><SettledField id="entries-to" type="date" label="To" value={filters.to} onSettled={(to) => onChange({ to })} /></div>
        </>
      )}
      {kind === "spending" && (
        <div className="min-w-0 sm:w-[220px]">
          <SelectField id="entries-category" label="Category" value={filters.categoryId} options={categoryFilterChoices(categories)} onChange={(e) => onChange({ categoryId: e.target.value })} />
        </div>
      )}
      <div className="min-w-0 sm:w-[160px]">
        <SelectField
          id="entries-method"
          label={words.methodLabel}
          value={filters.method}
          options={[{ value: "", label: "Any way" }, ...METHODS.map((m) => ({ value: m.value, label: m.label }))]}
          onChange={(e) => onChange({ method: e.target.value as ApiEntryMethod | "" })}
        />
      </div>
      <div className="min-w-0 sm:w-[230px]">
        <SettledField
          id="entries-search"
          type="search"
          label="Search"
          placeholder={words.searchHint}
          maxLength={MONEY_ENTRY_LIMITS.search}
          value={filters.search}
          onSettled={(search) => onChange({ search })}
        />
      </div>
      {onClear && <Button className="justify-self-start sm:mb-1" onClick={onClear}>Clear filters</Button>}
    </div>
  );
}

// ---------------------------------------------------------------- one entry

/**
 * The window of one entry: the form to record a new one, or to correct one, with its history under it and the way to cancel it. A cancelled entry
 * is final, so its window only shows it. What is checked here is what the API checks as well; its refusal is shown in the window.
 */
export function EntryWindow({ kind, entry, tenantId, country, timeZone, today, categories, categoriesError, onRetryCategories, onClose, onChanged, onRecorded }: {
  kind: EntryKind;
  /** The entry opened; null records a new one. */
  entry: MoneyEntry | null;
  tenantId: string;
  country: string;
  timeZone?: string;
  /** The school's day today, YYYY-MM-DD. */
  today: string;
  /** The expense categories, null while they load. Not used by other income. */
  categories: readonly ApiExpenseCategory[] | null;
  categoriesError?: Error | null;
  onRetryCategories?: () => void;
  onClose: () => void;
  /** An entry was corrected or cancelled: the list reads again, and this is said. */
  onChanged: (message: string) => void;
  /** A new entry is in: the list reads again, and answers what it said (whether its filters show the entry is the list's to know). */
  onRecorded: (entry: MoneyEntry) => string;
}) {
  const words = WORDS[kind];
  const money = (cents: number) => formatMoney(cents, country);
  const [form, setForm] = useState<EntryForm>(() => (entry ? formFromEntry(entry) : emptyEntryForm(today)));
  const [errors, setErrors] = useState<EntryFormErrors>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<"save" | "cancel" | null>(null);
  // set at once, before the next render, so a second click on the same frame cannot send a second request
  const sending = useRef(false);
  // One key until the API says the entry is in. If the answer to a first try was lost, trying again gives the same entry instead of a second one,
  // and trying again with something changed is refused with the words to look for it in the list.
  const key = useRef(newIdempotencyKey());
  const change = (patch: Partial<EntryForm>) => { setForm((f) => ({ ...f, ...patch })); setNotice(null); };

  async function save(another: boolean) {
    if (sending.current) return;
    const read = readEntryForm(kind, form, today);
    setErrors(read.ok ? {} : read.errors);
    setFailure(null);
    setNotice(null);
    if (!read.ok) return;
    const changes = entry ? entryChange(entry, read.content) : null;
    if (entry && changes === null) { onClose(); return; }
    sending.current = true;
    setBusy("save");
    try {
      if (entry) {
        const after = await CALLS[kind].correct(entry.id, changes!, tenantId);
        onChanged(`${entryWords(kind, after, money)} saved.`);
        onClose();
        return;
      }
      const made = await CALLS[kind].record(read.content, key.current, tenantId);
      key.current = newIdempotencyKey();
      const said = onRecorded(made);
      if (!another) { onClose(); return; }
      setForm(formForNext(form));
      setNotice(said);
      document.getElementById("entry-amount")?.focus();
    } catch (err) {
      setFailure(userMessage(err));
    } finally {
      sending.current = false;
      setBusy(null);
    }
  }

  async function cancelEntry() {
    if (!entry || sending.current) return;
    setFailure(null);
    const reason = await promptDialog(cancelQuestion(kind, entry, money));
    if (reason === null) return;
    const bad = cancelReasonProblem(reason);
    if (bad) { setFailure(bad); return; }
    sending.current = true;
    setBusy("cancel");
    try {
      await CALLS[kind].cancel(entry.id, reason, tenantId);
      onChanged(`${entryWords(kind, entry, money)} cancelled.`);
      onClose();
    } catch (err) {
      setFailure(userMessage(err));
    } finally {
      sending.current = false;
      setBusy(null);
    }
  }

  if (entry?.cancelledAt) return <CancelledEntryWindow kind={kind} entry={entry} money={money} timeZone={timeZone} onClose={onClose} />;

  const chosen = categories?.find((c) => c.id === form.categoryId);
  const choices = categoryChoices(categories ?? [], entry?.categoryId ?? null);
  const noCategories = categories !== null && choices.length === 0;

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Expenses"
      title={entry ? entryWords(kind, entry, money) : words.record}
      blurb={entry ? "Correct what is wrong and save it. Everyone with access to this page sees who corrected it." : undefined}
      width={620}
      actions={
        <>
          {entry && <Button onClick={() => void cancelEntry()} disabled={busy !== null}>{busy === "cancel" ? "Cancelling…" : words.cancel}</Button>}
          <Button onClick={onClose}>Close</Button>
          {!entry && <Button onClick={() => void save(true)} disabled={busy !== null}>Record and add another</Button>}
          <Button type="submit" form="entry-form" variant="accent" disabled={busy !== null}>{busy === "save" ? "Saving…" : entry ? "Save changes" : words.record}</Button>
        </>
      }
    >
      <form id="entry-form" noValidate onSubmit={(e: FormEvent) => { e.preventDefault(); void save(false); }} className="grid grid-cols-[minmax(0,1fr)] gap-3.5">
        {failure && <p role="alert" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] text-warn-ink">{failure}</p>}
        {notice && <p role="status" className="rounded-lg border border-line bg-sunken px-3 py-2.5 text-[12.5px]">{notice} Now the next one.</p>}
        {kind === "spending" && categoriesError && <SectionError boxed what="load the categories" error={new Error(userMessage(categoriesError))} onRetry={onRetryCategories ?? (() => {})} />}
        <div className="grid gap-3.5 sm:grid-cols-2">
          <TextField id="entry-day" type="date" label={words.dayLabel} value={form.day} min={MONEY_ENTRY_LIMITS.firstDay} max={today} error={errors.day} onChange={(e) => change({ day: e.target.value })} />
          {kind === "spending" && (
            <SelectField
              id="entry-category"
              label="Category"
              value={form.categoryId}
              disabled={categories === null}
              error={errors.categoryId}
              hint={noCategories ? "No category is in use. Add or restore one on the Categories tab." : categoryHint(chosen?.name) ?? undefined}
              options={[{ value: "", label: categories === null ? "Loading…" : "Choose…" }, ...choices]}
              onChange={(e) => change({ categoryId: e.target.value })}
            />
          )}
          <TextField id="entry-amount" label={amountLabel(country)} inputMode="decimal" mono placeholder="e.g. 1,250" value={form.amount} hint={readBack(form.amount, country)} error={errors.amount} onChange={(e) => change({ amount: e.target.value })} />
          <div className={kind === "income" ? "sm:col-span-2" : ""}>
            <TextField id="entry-party" label={words.partyLabel} hint={words.partyHint} maxLength={MONEY_ENTRY_LIMITS.party} value={form.party} error={errors.party} onChange={(e) => change({ party: e.target.value })} />
          </div>
          <SelectField
            id="entry-method"
            label={words.methodLabel}
            value={form.method}
            error={errors.method}
            options={[{ value: "", label: "Choose…" }, ...METHODS.map((m) => ({ value: m.value, label: m.label }))]}
            onChange={(e) => change({ method: e.target.value as ApiEntryMethod | "" })}
          />
          <TextField
            id="entry-reference"
            label={referenceLabel(form.method)}
            hint="Optional."
            mono
            maxLength={MONEY_ENTRY_LIMITS.reference}
            value={form.reference}
            error={errors.reference}
            onChange={(e) => change({ reference: e.target.value })}
          />
        </div>
        <TextArea id="entry-note" label="Note" hint="Optional: what it was for." maxLength={MONEY_ENTRY_LIMITS.note} value={form.note} error={errors.note} onChange={(e) => change({ note: e.target.value })} />
        {entry && <History entry={entry} timeZone={timeZone} />}
      </form>
    </Modal>
  );
}

function History({ entry, timeZone }: { entry: MoneyEntry; timeZone?: string }) {
  return (
    <ul className="grid gap-0.5 border-t border-line-soft pt-3 text-[12px] text-ink-muted" aria-label="Who did what">
      {historyLines(entry, timeZone).map((line) => <li key={line}>{line}</li>)}
    </ul>
  );
}

/** A cancelled entry: what it said, why it was cancelled, and who did what. It can no longer be changed. */
function CancelledEntryWindow({ kind, entry, money, timeZone, onClose }: { kind: EntryKind; entry: MoneyEntry; money: (cents: number) => string; timeZone?: string; onClose: () => void }) {
  const words = WORDS[kind];
  const facts: [string, string | null][] = [
    [words.dayLabel, formatReportDate(entry.day)],
    ["Category", entry.categoryName],
    ["Amount", money(entry.amountCents)],
    [words.partyLabel, entry.party],
    [words.methodLabel, methodName(entry.method)],
    [referenceLabel(entry.method), entry.reference],
    ["Note", entry.note],
    ["Why it was cancelled", entry.cancelReason],
  ];
  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Expenses · cancelled"
      title={entryWords(kind, entry, money)}
      blurb="This was cancelled. It is in no total and can no longer be changed."
      width={560}
      actions={<Button onClick={onClose}>Close</Button>}
    >
      <dl className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
        {facts.filter((f): f is [string, string] => f[1] !== null).map(([label, value]) => (
          <div key={label} className={label === "Note" || label === "Why it was cancelled" ? "sm:col-span-2" : ""}>
            <dt className="text-[12px] font-semibold text-ink-muted">{label}</dt>
            <dd className="mt-0.5 whitespace-pre-line break-words text-[13.5px]">{value}</dd>
          </div>
        ))}
      </dl>
      <div className="mt-4"><History entry={entry} timeZone={timeZone} /></div>
    </Modal>
  );
}
