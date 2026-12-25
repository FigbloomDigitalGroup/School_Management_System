import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import {
  MONEY_ENTRIES_PER_PAGE, MONEY_ENTRY_LIMITS, apiAddExpenseReceipt, apiCancelExpense, apiCancelOtherIncome, apiExpensesPage, apiListExpenseCategories, apiOtherIncomePage,
  apiRecordExpense, apiRecordOtherIncome, apiRemoveExpenseReceipt, apiUpdateExpense, apiUpdateOtherIncome, cancelReasonProblem, formatMoney, newIdempotencyKey, today as schoolToday,
  userMessage, type ApiEntryMethod, type ApiExpenseCategory, type ApiExpenseReceipt, type ExpenseFilter, type ExpenseInput, type MoneyEntriesPage, type OtherIncomeInput,
} from "@figbloom/shared";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { confirmDialog, promptDialog } from "../../components/ui/Confirm";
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
import { ExpenseReceipts } from "./ExpenseReceipts";
import { notSentWords, receiptCount, receiptType, removeQuestion, sendReceipts } from "./ExpenseReceiptsView";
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
          {e.receipts.length > 0 && <div className="mt-0.5 text-[12px] text-ink-faint">{receiptCount(e.receipts.length)}</div>}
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

/** The boxes of the form by the field they fill, in the order they are read. */
const BOX: Readonly<Record<keyof EntryForm, string>> = {
  day: "entry-day", categoryId: "entry-category", amount: "entry-amount", party: "entry-party", method: "entry-method", reference: "entry-reference", note: "entry-note",
};
const goTo = (field: keyof EntryForm | undefined) => { if (field) document.getElementById(BOX[field])?.focus(); };

/**
 * The window of one entry: the form to record a new one, or to correct one, with its history under it and the way to cancel it. A cancelled entry
 * is final, so its window only shows it. What is checked here is what the API checks as well; its refusal is shown in the window.
 *
 * An expense also takes photos and PDFs of its receipt. A file chosen waits with the form and goes up once the expense is saved, so an expense never
 * depends on its receipts: when one does not go up the expense is in all the same, and the window stays open as that expense's window to send it again.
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
  // The expense as this window saved it, while it stays open for a receipt that did not go up. Saving again then corrects that expense: it is never
  // recorded a second time.
  const [saved, setSaved] = useState<MoneyEntry | null>(null);
  const current = saved ?? entry;
  const [form, setForm] = useState<EntryForm>(() => (entry ? formFromEntry(entry) : emptyEntryForm(today)));
  const [errors, setErrors] = useState<EntryFormErrors>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState<"save" | "cancel" | "receipt" | null>(null);
  // the receipts the expense has, the files that wait to be sent, and which one is on its way
  const [kept, setKept] = useState<readonly ApiExpenseReceipt[]>(entry?.receipts ?? []);
  const [waiting, setWaiting] = useState<readonly File[]>([]);
  const [going, setGoing] = useState<{ nth: number; of: number } | null>(null);
  const stopper = useRef<AbortController | null>(null);
  const failureLine = useRef<HTMLParagraphElement>(null);
  // set at once, before the next render, so a second click on the same frame cannot send a second request
  const sending = useRef(false);
  // One key until the API says the entry is in. If the answer to a first try was lost, trying again gives the same entry instead of a second one,
  // and trying again with something changed is refused with the words to look for it in the list.
  const key = useRef(newIdempotencyKey());
  const change = (patch: Partial<EntryForm>) => { setForm((f) => ({ ...f, ...patch })); setNotice(null); };

  // what went wrong is said at the top of the window, which may be out of sight from the receipts at its end
  useEffect(() => { if (failure) failureLine.current?.scrollIntoView({ block: "nearest" }); }, [failure]);
  // the next of a pile starts at its amount
  useEffect(() => { if (notice) goTo("amount"); }, [notice]);

  /** Runs one request of this window, one at a time, and says in it what went wrong. */
  async function run(what: "save" | "cancel" | "receipt", action: () => Promise<void>) {
    sending.current = true;
    setBusy(what);
    try {
      await action();
    } catch (err) {
      setFailure(userMessage(err));
    } finally {
      sending.current = false;
      setBusy(null);
    }
  }

  /** Sends the waiting files to the expense one after the other, and answers which did not go. What went up is not sent again. */
  async function sendWaiting(expenseId: string) {
    const stop = new AbortController();
    stopper.current = stop;
    const left = await sendReceipts(waiting, async (file, nth) => {
      setGoing({ nth, of: waiting.length });
      const receipt = await apiAddExpenseReceipt(expenseId, { name: file.name, type: receiptType(file), blob: file }, { signal: stop.signal }, tenantId);
      setKept((receipts) => [...receipts, receipt]);
      setWaiting((files) => files.filter((f) => f !== file));
    }, () => stop.signal.aborted);
    setGoing(null);
    return left;
  }

  async function save(another: boolean) {
    if (sending.current) return;
    const read = readEntryForm(kind, form, today);
    setErrors(read.ok ? {} : read.errors);
    setFailure(null);
    setNotice(null);
    if (!read.ok) { goTo((Object.keys(BOX) as (keyof EntryForm)[]).find((field) => read.errors[field])); return; }
    const changes = current ? entryChange(current, read.content) : null;
    if (current && changes === null && waiting.length === 0) { onClose(); return; }
    await run("save", async () => {
      let now = current;
      if (now === null) {
        now = await CALLS[kind].record(read.content, key.current, tenantId);
        key.current = newIdempotencyKey();
      } else if (changes !== null) {
        now = await CALLS[kind].correct(now.id, changes, tenantId);
      }
      const left = await sendWaiting(now.id);
      // what went in shows in the list, also when a receipt did not
      let said = "";
      if (current === null) said = onRecorded(now);
      else if (changes !== null || left.length < waiting.length) onChanged(`${entryWords(kind, now, money)} saved.`);
      if (left.length > 0) {
        setSaved(now);
        setFailure(notSentWords(left));
        return;
      }
      if (!another) { onClose(); return; }
      setForm(formForNext(form));
      setKept([]);
      setNotice(said);
    });
  }

  async function cancelEntry() {
    if (!current || sending.current) return;
    setFailure(null);
    const reason = await promptDialog(cancelQuestion(kind, current, money));
    if (reason === null) return;
    const bad = cancelReasonProblem(reason);
    if (bad) { setFailure(bad); return; }
    await run("cancel", async () => {
      await CALLS[kind].cancel(current.id, reason, tenantId);
      onChanged(`${entryWords(kind, current, money)} cancelled.`);
      onClose();
    });
  }

  async function removeReceipt(receipt: ApiExpenseReceipt) {
    if (sending.current) return;
    setFailure(null);
    if (!(await confirmDialog(removeQuestion(receipt.file_name)))) return;
    await run("receipt", async () => {
      await apiRemoveExpenseReceipt(receipt.id, tenantId);
      setKept((receipts) => receipts.filter((r) => r.id !== receipt.id));
      onChanged(`${receipt.file_name} removed.`);
    });
  }

  if (entry?.cancelledAt) return <CancelledEntryWindow kind={kind} entry={entry} money={money} tenantId={tenantId} timeZone={timeZone} onClose={onClose} />;

  const chosen = categories?.find((c) => c.id === form.categoryId);
  const choices = categoryChoices(categories ?? [], current?.categoryId ?? null);
  const noCategories = categories !== null && choices.length === 0;
  // while receipts go up the window stays: they can be stopped, and what did not go is then still here
  const close = () => { if (going === null) onClose(); };

  return (
    <Modal
      open
      onClose={close}
      eyebrow="Expenses"
      title={current ? entryWords(kind, current, money) : words.record}
      blurb={current ? "Correct what is wrong and save it. Everyone with access to this page sees who corrected it." : undefined}
      width={620}
      actions={
        <>
          {current && <Button onClick={() => void cancelEntry()} disabled={busy !== null}>{busy === "cancel" ? "Cancelling…" : words.cancel}</Button>}
          <Button onClick={close} disabled={going !== null}>Close</Button>
          {!current && <Button onClick={() => void save(true)} disabled={busy !== null}>Record and add another</Button>}
          <Button type="submit" form="entry-form" variant="accent" disabled={busy !== null}>{busy === "save" ? "Saving…" : current ? "Save changes" : words.record}</Button>
        </>
      }
    >
      <form id="entry-form" noValidate onSubmit={(e: FormEvent) => { e.preventDefault(); void save(false); }} className="grid grid-cols-[minmax(0,1fr)] gap-3.5">
        {failure && <p ref={failureLine} role="alert" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] text-warn-ink">{failure}</p>}
        {notice && <p role="status" className="rounded-lg border border-line bg-sunken px-3 py-2.5 text-[12.5px]">{notice} Now the next one.</p>}
        {kind === "spending" && categoriesError && <SectionError boxed what="load the categories" error={new Error(userMessage(categoriesError))} onRetry={onRetryCategories ?? (() => {})} />}
        {/* while the receipts go up the expense is already in: something typed now would not be */}
        <fieldset disabled={going !== null} className="grid min-w-0 grid-cols-[minmax(0,1fr)] gap-3.5 sm:grid-cols-2">
          <TextField id={BOX.day} type="date" label={words.dayLabel} value={form.day} min={MONEY_ENTRY_LIMITS.firstDay} max={today} error={errors.day} onChange={(e) => change({ day: e.target.value })} />
          {kind === "spending" && (
            <SelectField
              id={BOX.categoryId}
              label="Category"
              value={form.categoryId}
              disabled={categories === null}
              error={errors.categoryId}
              hint={noCategories ? "No category is in use. Add or restore one on the Categories tab." : categoryHint(chosen?.name) ?? undefined}
              options={[{ value: "", label: categories === null ? "Loading…" : "Choose…" }, ...choices]}
              onChange={(e) => change({ categoryId: e.target.value })}
            />
          )}
          <TextField id={BOX.amount} label={amountLabel(country)} inputMode="decimal" mono placeholder="e.g. 1,250" value={form.amount} hint={readBack(form.amount, country)} error={errors.amount} onChange={(e) => change({ amount: e.target.value })} />
          <div className={kind === "income" ? "sm:col-span-2" : ""}>
            <TextField id={BOX.party} label={words.partyLabel} hint={words.partyHint} maxLength={MONEY_ENTRY_LIMITS.party} value={form.party} error={errors.party} onChange={(e) => change({ party: e.target.value })} />
          </div>
          <SelectField
            id={BOX.method}
            label={words.methodLabel}
            value={form.method}
            error={errors.method}
            options={[{ value: "", label: "Choose…" }, ...METHODS.map((m) => ({ value: m.value, label: m.label }))]}
            onChange={(e) => change({ method: e.target.value as ApiEntryMethod | "" })}
          />
          <TextField
            id={BOX.reference}
            label={referenceLabel(form.method)}
            hint="Optional."
            mono
            maxLength={MONEY_ENTRY_LIMITS.reference}
            value={form.reference}
            error={errors.reference}
            onChange={(e) => change({ reference: e.target.value })}
          />
          <div className="sm:col-span-2">
            <TextArea id={BOX.note} label="Note" hint="Optional: what it was for." maxLength={MONEY_ENTRY_LIMITS.note} value={form.note} error={errors.note} onChange={(e) => change({ note: e.target.value })} />
          </div>
        </fieldset>
        {kind === "spending" && (
          <ExpenseReceipts
            kept={kept}
            onRemove={(r) => void removeReceipt(r)}
            waiting={waiting}
            onWaiting={(files) => { setWaiting(files); setNotice(null); }}
            sending={going}
            onStop={() => stopper.current?.abort()}
            disabled={busy !== null}
            tenantId={tenantId}
            timeZone={timeZone}
          />
        )}
        {current && <History entry={current} timeZone={timeZone} />}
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

/** A cancelled entry: what it said, its receipts, why it was cancelled, and who did what. It can no longer be changed. */
function CancelledEntryWindow({ kind, entry, money, tenantId, timeZone, onClose }: {
  kind: EntryKind;
  entry: MoneyEntry;
  money: (cents: number) => string;
  tenantId: string;
  timeZone?: string;
  onClose: () => void;
}) {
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
      <div className="mt-4 grid grid-cols-[minmax(0,1fr)] gap-4">
        <ExpenseReceipts kept={entry.receipts} tenantId={tenantId} timeZone={timeZone} />
        <History entry={entry} timeZone={timeZone} />
      </div>
    </Modal>
  );
}
