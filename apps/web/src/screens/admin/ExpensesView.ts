import {
  MONEY_ENTRY_LIMITS, PAYMENT_METHOD_SHORT, countryProfile, formatMoney,
  type ApiEntryMethod, type ApiEntryTotals, type ApiExpense, type ApiExpenseCategory, type ApiExpenseReceipt, type ApiOtherIncome, type ExpenseFilter,
} from "@figbloom/shared";
import { countOf, formatReportDate, readDay } from "./financeReportText";

/**
 * The logic of the Expenses page (Expenses.tsx), free of React so it can be tested on its own: its tabs, what the filters ask the API for, the
 * form of an expense and of an other-income entry with what it sends, and the words. The rules are the API's (apps/api/docs/EXPENSES.md); nothing
 * is decided here that the server does not check again. Amounts are minor units (cents) throughout.
 */

/** The query cache key of everything on this page for one school: [school]:expenses:[parts] (a write drops them all by the prefix). */
export const expensesKey = (tenantId: string, ...parts: string[]): string => [tenantId, "expenses", ...parts].join(":");

// ---------------------------------------------------------------- the tabs and their words

export type ExpensesTab = "spending" | "income" | "budget" | "categories";
/** The two lists of entries: what was paid out, and what came in besides fees. */
export type EntryKind = "spending" | "income";

export const EXPENSES_TABS: readonly { key: ExpensesTab; label: string }[] = [
  { key: "spending", label: "Spending" },
  { key: "income", label: "Other income" },
  { key: "budget", label: "Budget" },
  { key: "categories", label: "Categories" },
];

/** The tab an address names (`?tab=income`); anything else is Spending. */
export function tabFrom(params: URLSearchParams): ExpensesTab {
  const tab = params.get("tab");
  return EXPENSES_TABS.some((t) => t.key === tab) ? (tab as ExpensesTab) : "spending";
}

/** The two kinds of entry in the page's own words, so one list and one form serve both. */
export interface KindWords {
  one: string;
  many: string;
  /** Said over the list: what belongs in it, and what does not. */
  about: string;
  record: string;
  cancel: string;
  dayLabel: string;
  partyLabel: string;
  partyHint: string;
  methodLabel: string;
  totalLabel: string;
  /** The column of who was paid, or where the money came from. */
  partyHeader: string;
  /** Between the amount and the party in a sentence: "KSh 500 to Kimathi Stores", "KSh 500 from Kimathi Stores". */
  joins: "to" | "from";
  searchHint: string;
  nothingYet: { title: string; body: string };
}

export const WORDS: Readonly<Record<EntryKind, KindWords>> = {
  spending: {
    one: "expense",
    many: "expenses",
    about: "Record what the school paid, on the day it was paid. A bill that is still to be paid is not recorded yet, and stock received in Inventory is not added here by itself.",
    record: "Record expense",
    cancel: "Cancel this expense",
    dayLabel: "Date paid",
    partyLabel: "Who was paid",
    partyHint: "The shop, company or person the money went to.",
    methodLabel: "How it was paid",
    totalLabel: "Total spent",
    partyHeader: "Paid to",
    joins: "to",
    searchHint: "Paid to, reference or note",
    nothingYet: { title: "No expenses recorded yet", body: "Record what the school pays, one entry for each payment, to see where the money goes." },
  },
  income: {
    one: "entry",
    many: "entries",
    about: "Record money the school received that is not fees: a grant, a donation, hall hire. Fee payments are recorded on the Fees page and never here, or they would be counted twice.",
    record: "Record other income",
    cancel: "Cancel this entry",
    dayLabel: "Date received",
    partyLabel: "Where it came from",
    partyHint: "The person or organisation the money came from, and what for: \"Rotary Club, library grant\".",
    methodLabel: "How it was received",
    totalLabel: "Total received",
    partyHeader: "From",
    joins: "from",
    searchHint: "From, reference or note",
    nothingYet: { title: "No other income recorded yet", body: "Record grants, donations, hall hire and other money that is not fees as it comes in." },
  },
};

// ---------------------------------------------------------------- one entry, of either kind

export interface MoneyEntry {
  id: string;
  /** The day the money moved, YYYY-MM-DD. */
  day: string;
  /** Who was paid, or where the money came from. */
  party: string;
  /** Null on other income, which has no category. */
  categoryId: string | null;
  categoryName: string | null;
  amountCents: number;
  method: ApiEntryMethod;
  reference: string | null;
  note: string | null;
  recordedAt: string;
  recordedBy: string | null;
  correctedAt: string | null;
  correctedBy: string | null;
  cancelledAt: string | null;
  cancelledBy: string | null;
  cancelReason: string | null;
  /** The photos and PDFs kept with an expense. Other income has none. */
  receipts: readonly ApiExpenseReceipt[];
}

const common = (e: ApiExpense | ApiOtherIncome) => ({
  id: e.id,
  amountCents: e.amount_minor,
  method: e.method,
  reference: e.reference,
  note: e.note,
  recordedAt: e.created_at,
  recordedBy: e.recorded_by_name,
  correctedAt: e.edited_at,
  correctedBy: e.edited_by_name,
  cancelledAt: e.voided_at,
  cancelledBy: e.voided_by_name,
  cancelReason: e.void_reason,
});

export const entryOfExpense = (e: ApiExpense): MoneyEntry => ({ ...common(e), day: e.spent_on, party: e.payee, categoryId: e.category_id, categoryName: e.category_name, receipts: e.receipts });
export const entryOfIncome = (e: ApiOtherIncome): MoneyEntry => ({ ...common(e), day: e.received_on, party: e.source, categoryId: null, categoryName: null, receipts: [] });

/** What an entry says: what the form reads and what a correction compares. */
export interface EntryContent {
  day: string;
  /** Null on other income. */
  categoryId: string | null;
  amountCents: number;
  party: string;
  method: ApiEntryMethod;
  reference: string | null;
  note: string | null;
}

// ---------------------------------------------------------------- how it was paid

export const METHODS: readonly { value: ApiEntryMethod; label: string; reference: string }[] = [
  { value: "cash", label: PAYMENT_METHOD_SHORT.cash, reference: "Receipt number" },
  { value: "mpesa", label: PAYMENT_METHOD_SHORT.mpesa, reference: "M-Pesa code" },
  { value: "bank", label: PAYMENT_METHOD_SHORT.bank, reference: "Slip or transaction number" },
  { value: "cheque", label: PAYMENT_METHOD_SHORT.cheque, reference: "Cheque number" },
];

export const methodName = (method: ApiEntryMethod): string => PAYMENT_METHOD_SHORT[method] ?? method;

/** What the reference of a payment is called for the method picked. */
export const referenceLabel = (method: ApiEntryMethod | ""): string => METHODS.find((m) => m.value === method)?.reference ?? "Reference";

// ---------------------------------------------------------------- the filters

export type Period = "all" | "this-month" | "last-month" | "this-year" | "dates";

export const PERIODS: readonly { value: Period; label: string }[] = [
  { value: "all", label: "All dates" },
  { value: "this-month", label: "This month" },
  { value: "last-month", label: "Last month" },
  { value: "this-year", label: "This year" },
  { value: "dates", label: "Choose dates" },
];

export interface ListFilters {
  period: Period;
  /** Used when the period is "dates": YYYY-MM-DD, or blank for an open end. */
  from: string;
  to: string;
  /** Blank: every category. Other income has none. */
  categoryId: string;
  /** Blank: every method. */
  method: ApiEntryMethod | "";
  search: string;
  hideCancelled: boolean;
}

export const NO_FILTERS: ListFilters = { period: "all", from: "", to: "", categoryId: "", method: "", search: "", hideCancelled: false };

/**
 * The filters an address names. They are kept in the address so that a reload or the way back shows the same list, and so that another page can
 * open the entries behind a figure (`?tab=spending&from=2026-09-01&to=2026-12-04&category=...`). Two days are enough to mean "these dates".
 */
export function filtersFrom(params: URLSearchParams): ListFilters {
  const from = params.get("from") ?? "";
  const to = params.get("to") ?? "";
  const named = params.get("period");
  const period: Period = from !== "" || to !== "" ? "dates" : PERIODS.some((p) => p.value === named) ? (named as Period) : "all";
  const method = params.get("method");
  return {
    period,
    from: period === "dates" ? from : "",
    to: period === "dates" ? to : "",
    categoryId: params.get("category") ?? "",
    method: METHODS.some((m) => m.value === method) ? (method as ApiEntryMethod) : "",
    search: params.get("q") ?? "",
    hideCancelled: params.get("cancelled") === "hide",
  };
}

/** The address of a tab with these filters: only what is set is written, so an unfiltered Spending tab has a bare address. */
export function paramsOf(tab: ExpensesTab, filters: ListFilters = NO_FILTERS): URLSearchParams {
  const p = new URLSearchParams();
  if (tab !== "spending") p.set("tab", tab);
  if (filters.period === "dates") {
    // "Choose dates" with no day picked yet is still "dates": the two date boxes are on show
    if (filters.from === "" && filters.to === "") p.set("period", "dates");
    if (filters.from !== "") p.set("from", filters.from);
    if (filters.to !== "") p.set("to", filters.to);
  } else if (filters.period !== "all") p.set("period", filters.period);
  if (tab === "spending" && filters.categoryId !== "") p.set("category", filters.categoryId);
  if (filters.method !== "") p.set("method", filters.method);
  if (filters.search.trim() !== "") p.set("q", filters.search.trim());
  if (filters.hideCancelled) p.set("cancelled", "hide");
  return p;
}

/** What stays when another tab is opened: the dates. A category, a method or a search is about the list it was picked on. */
export const datesOnly = (f: ListFilters): ListFilters => ({ ...NO_FILTERS, period: f.period, from: f.from, to: f.to });

/** What the page shows, as its address says it. */
export interface ShownExpenses {
  tab: ExpensesTab;
  filters: ListFilters;
  /** The academic year of the Budget tab; blank for the school's current one. */
  year: string;
}

export function shownFrom(params: URLSearchParams): ShownExpenses {
  const tab = tabFrom(params);
  return { tab, filters: filtersFrom(params), year: tab === "budget" ? params.get("year") ?? "" : "" };
}

export function shownParams({ tab, filters, year }: ShownExpenses): URLSearchParams {
  const p = paramsOf(tab, filters);
  if (tab === "budget" && year !== "") p.set("year", year);
  return p;
}

/** This page, under /s/<slug>/, showing exactly the entries that make a figure: these days, this category, without the cancelled ones. */
export function entriesPath(kind: EntryKind, days: { from: string; to: string }, categoryId = ""): string {
  return `admin/expenses?${paramsOf(kind, { ...NO_FILTERS, period: "dates", from: days.from, to: days.to, categoryId, hideCancelled: true })}`;
}

/** Whether a filter leaves entries out (cancelled ones hidden do not count: they are in no total either way). */
export function isFiltered(kind: EntryKind, f: ListFilters): boolean {
  return (f.period !== "all" && !(f.period === "dates" && f.from === "" && f.to === "")) || (kind === "spending" && f.categoryId !== "") || f.method !== "" || f.search.trim() !== "";
}

const pad = (n: number) => String(n).padStart(2, "0");
const lastDayOf = (year: number, month: number) => new Date(Date.UTC(year, month, 0)).getUTCDate();

/** The first and last day of a period, both included, by the school's own day today. An open end is left out. */
export function periodRange(f: Pick<ListFilters, "period" | "from" | "to">, today: string): { from?: string; to?: string } {
  const [year, month] = [Number(today.slice(0, 4)), Number(today.slice(5, 7))];
  const wholeMonth = (y: number, m: number) => ({ from: `${y}-${pad(m)}-01`, to: `${y}-${pad(m)}-${pad(lastDayOf(y, m))}` });
  switch (f.period) {
    case "this-month": return wholeMonth(year, month);
    case "last-month": return month === 1 ? wholeMonth(year - 1, 12) : wholeMonth(year, month - 1);
    case "this-year": return { from: `${year}-01-01`, to: `${year}-12-31` };
    case "dates": return { ...(f.from === "" ? {} : { from: f.from }), ...(f.to === "" ? {} : { to: f.to }) };
    case "all": return {};
  }
}

/** What is wrong with the days picked, or null. The list is not asked for while something is. */
export function datesProblem(f: Pick<ListFilters, "period" | "from" | "to">): string | null {
  if (f.period !== "dates") return null;
  if (f.from !== "" && readDay(f.from) === null) return "Pick the first day from the calendar.";
  if (f.to !== "" && readDay(f.to) === null) return "Pick the last day from the calendar.";
  if (f.from !== "" && f.to !== "" && f.from > f.to) return "The first day is after the last day. Swap them.";
  return null;
}

/** What to ask the API for. */
export function apiFilterOf(kind: EntryKind, f: ListFilters, today: string): ExpenseFilter {
  const search = f.search.trim();
  return {
    ...periodRange(f, today),
    ...(kind === "spending" && f.categoryId !== "" ? { categoryId: f.categoryId } : {}),
    ...(f.method === "" ? {} : { method: f.method }),
    ...(search === "" ? {} : { search }),
    ...(f.hideCancelled ? { cancelled: false } : {}),
  };
}

/** The dates of a filter in words: "1 Dec 2026 to 31 Dec 2026", "from 1 Dec 2026", "up to 31 Dec 2026"; null for every date. */
export function datesWords(range: { from?: string; to?: string }): string | null {
  if (range.from && range.to) return range.from === range.to ? formatReportDate(range.from) : `${formatReportDate(range.from)} to ${formatReportDate(range.to)}`;
  if (range.from) return `from ${formatReportDate(range.from)}`;
  if (range.to) return `up to ${formatReportDate(range.to)}`;
  return null;
}

/** Whether an entry just recorded shows in the list as it is filtered: the office is told when it does not, or it might record it again. */
export function isInFilter(entry: MoneyEntry, filter: ExpenseFilter): boolean {
  if (filter.from && entry.day < filter.from) return false;
  if (filter.to && entry.day > filter.to) return false;
  if (filter.categoryId && entry.categoryId !== filter.categoryId) return false;
  if (filter.method && entry.method !== filter.method) return false;
  const q = filter.search?.trim().toLowerCase();
  return !q || [entry.party, entry.reference, entry.note].some((t) => (t ?? "").toLowerCase().includes(q));
}

// ---------------------------------------------------------------- the list's figures

type Money = (cents: number) => string;

/** "14 expenses", "1 entry". */
export const countWords = (kind: EntryKind, n: number): string => countOf(n, WORDS[kind].one, WORDS[kind].many);

/** Under the total: how many entries it is made of and for which days. */
export function totalSub(kind: EntryKind, totals: Pick<ApiEntryTotals, "count">, range: { from?: string; to?: string }): string {
  const dates = datesWords(range);
  return dates ? `${countWords(kind, totals.count)} · ${dates}` : countWords(kind, totals.count);
}

/** About the cancelled entries on show; null when there is none. */
export function cancelledNote(kind: EntryKind, totals: Pick<ApiEntryTotals, "voided_count">): string | null {
  const n = totals.voided_count;
  if (n === 0) return null;
  return `${n.toLocaleString("en-US")} cancelled ${n === 1 ? `${WORDS[kind].one} is` : `${WORDS[kind].many} are`} listed and not counted.`;
}

/** "51 to 100 of 134", for a page that starts after `before` entries. */
export function pageWords(before: number, shown: number, total: number): string {
  if (shown === 0) return "";
  return `${(before + 1).toLocaleString("en-US")} to ${(before + shown).toLocaleString("en-US")} of ${total.toLocaleString("en-US")}`;
}

/** The moment something was done, as the school reads it: "12 Dec 2026, 14:05". */
export function momentWords(iso: string, timeZone?: string): string {
  const at = new Date(iso);
  if (Number.isNaN(at.getTime())) return "";
  const parts = new Intl.DateTimeFormat("en-GB", { timeZone: timeZone || "Africa/Nairobi", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(at);
  const part = (type: string) => parts.find((p) => p.type === type)?.value ?? "";
  return `${formatReportDate(`${part("year")}-${part("month")}-${part("day")}`)}, ${part("hour")}:${part("minute")}`;
}

/** "Recorded by Grace Wanjiku on 12 Dec 2026, 14:05"; null when it never was. */
export const whoDidIt = (what: string, by: string | null, at: string | null, timeZone?: string): string | null =>
  at === null ? null : `${what}${by ? ` by ${by}` : ""} on ${momentWords(at, timeZone)}`;

/** Who recorded an entry, who corrected it last and who cancelled it, one line each, oldest first. */
export function historyLines(e: MoneyEntry, timeZone?: string): string[] {
  return [
    whoDidIt("Recorded", e.recordedBy, e.recordedAt, timeZone),
    whoDidIt("Corrected", e.correctedBy, e.correctedAt, timeZone),
    whoDidIt("Cancelled", e.cancelledBy, e.cancelledAt, timeZone),
  ].filter((l): l is string => l !== null);
}

// ---------------------------------------------------------------- the form

export interface EntryForm {
  day: string;
  categoryId: string;
  /** As typed. */
  amount: string;
  party: string;
  method: ApiEntryMethod | "";
  reference: string;
  note: string;
}

export type EntryFormErrors = Partial<Record<keyof EntryForm, string>>;

/** A new entry starts today; how it was paid is asked for, never assumed. */
export const emptyEntryForm = (today: string): EntryForm => ({ day: today, categoryId: "", amount: "", party: "", method: "", reference: "", note: "" });

/** For the next entry of a pile of receipts: the day, the category and the method stay, what is different on every receipt is cleared. */
export const formForNext = (form: EntryForm): EntryForm => ({ ...form, amount: "", party: "", reference: "", note: "" });

/** Cents as someone would type them: "1250", "1250.50". */
export const amountText = (cents: number): string => (cents % 100 === 0 ? String(cents / 100) : (cents / 100).toFixed(2));

export function formFromEntry(e: MoneyEntry): EntryForm {
  return { day: e.day, categoryId: e.categoryId ?? "", amount: amountText(e.amountCents), party: e.party, method: e.method, reference: e.reference ?? "", note: e.note ?? "" };
}

export const contentOfEntry = (e: MoneyEntry): EntryContent => ({
  day: e.day, categoryId: e.categoryId, amountCents: e.amountCents, party: e.party, method: e.method, reference: e.reference, note: e.note,
});

/** "Amount (KSh)". */
export const amountLabel = (country: string): string => `Amount (${countryProfile(country).currencySymbol})`;

type ReadFigures = { ok: true; cents: number } | { ok: false; message: string };

/**
 * Money as typed, in cents. Cents may be typed ("1250.50") and thousands may be set apart with commas or spaces, but only where thousands go:
 * "12,50" is asked about, never read as 1,250.
 */
export function readFigures(text: string): ReadFigures {
  const t = text.trim();
  const digitsOnly = /^\d+(\.\d+)?$/.test(t);
  const grouped = /^\d{1,3}([, ]\d{3})+(\.\d+)?$/.test(t);
  if (!digitsOnly && !grouped) return { ok: false, message: "Enter the amount in figures, like 1250, 1,250 or 1250.50." };
  const [whole, cents = ""] = t.replace(/[, ]/g, "").split(".") as [string, string?];
  if (cents.length > 2) return { ok: false, message: "Enter cents with at most two figures, like 1250.50." };
  const value = Number(whole) * 100 + Number(cents.padEnd(2, "0"));
  return value > MONEY_ENTRY_LIMITS.amountMinor ? { ok: false, message: "That amount is too large." } : { ok: true, cents: value };
}

/** What a box is read as, with its thousands set apart: "KSh 1,250,000". Nobody should have to count noughts; below 1,000 there are none to count. */
export function readBack(text: string, country: string): string | undefined {
  const read = readFigures(text);
  return read.ok && read.cents >= 100_000 ? formatMoney(read.cents, country) : undefined;
}

/** The amount of an entry: it must be there, and be more than 0. */
export function readAmount(text: string): ReadFigures {
  if (text.trim() === "") return { ok: false, message: "Enter the amount." };
  const read = readFigures(text);
  return read.ok && read.cents === 0 ? { ok: false, message: "The amount must be more than 0." } : read;
}

/** Reads the form: what to send, or what is wrong beside each field. */
export function readEntryForm(kind: EntryKind, form: EntryForm, today: string): { ok: true; content: EntryContent } | { ok: false; errors: EntryFormErrors } {
  const errors: EntryFormErrors = {};
  const day = readDay(form.day);
  if (day === null) errors.day = `Pick the ${kind === "spending" ? "day the money was paid" : "day the money was received"}.`;
  else if (day > today) errors.day = "The date cannot be in the future.";
  else if (day < MONEY_ENTRY_LIMITS.firstDay) errors.day = "Check the year of the date.";
  if (kind === "spending" && form.categoryId === "") errors.categoryId = "Choose a category.";
  const amount = readAmount(form.amount);
  if (!amount.ok) errors.amount = amount.message;
  const party = form.party.trim();
  if (party === "") errors.party = kind === "spending" ? "Say who was paid." : "Say where the money came from.";
  else if (party.length > MONEY_ENTRY_LIMITS.party) errors.party = `Keep it to ${MONEY_ENTRY_LIMITS.party} characters.`;
  if (form.method === "") errors.method = kind === "spending" ? "Choose how it was paid." : "Choose how it was received.";
  const reference = form.reference.trim();
  if (reference.length > MONEY_ENTRY_LIMITS.reference) errors.reference = `Keep it to ${MONEY_ENTRY_LIMITS.reference} characters.`;
  const note = form.note.trim();
  if (note.length > MONEY_ENTRY_LIMITS.note) errors.note = `Keep the note to ${MONEY_ENTRY_LIMITS.note} characters.`;
  if (day === null || !amount.ok || form.method === "" || Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    content: { day, categoryId: kind === "spending" ? form.categoryId : null, amountCents: amount.cents, party, method: form.method, reference: reference || null, note: note || null },
  };
}

/** What a correction sends: only what differs from the entry as it is, or null when nothing does (no call is made then). */
export function entryChange(entry: MoneyEntry, content: EntryContent): Partial<EntryContent> | null {
  const before = contentOfEntry(entry);
  const changed = (Object.keys(content) as (keyof EntryContent)[]).filter((k) => content[k] !== before[k]);
  return changed.length === 0 ? null : (Object.fromEntries(changed.map((k) => [k, content[k]])) as Partial<EntryContent>);
}

/** Under the category of a salaries expense: the owner's rule is one total for the month with nobody's name in it. */
export function categoryHint(categoryName: string | null | undefined): string | null {
  return /salar|wage|payroll/i.test(categoryName ?? "") ? "One total for the month, with no staff names." : null;
}

// ---------------------------------------------------------------- what is said afterwards

/** "KSh 1,250 to Kimathi Stores". */
export const entryWords = (kind: EntryKind, e: Pick<MoneyEntry, "amountCents" | "party">, money: Money): string => `${money(e.amountCents)} ${WORDS[kind].joins} ${e.party}`;

/** After recording: what went in, and that the filters hide it when they do. */
export function recordedMessage(kind: EntryKind, e: MoneyEntry, shown: boolean, money: Money): string {
  return `${entryWords(kind, e, money)} recorded.${shown ? "" : " The filters above the list leave it out."}`;
}

export const cancelQuestion = (kind: EntryKind, e: MoneyEntry, money: Money) => ({
  title: `${WORDS[kind].cancel}?`,
  body: `${entryWords(kind, e, money)}, ${formatReportDate(e.day)}. It leaves every total and stays in the list with your reason. This cannot be undone.`,
  label: "Why is it being cancelled?",
  placeholder: "e.g. Recorded twice",
  confirmLabel: WORDS[kind].cancel,
  cancelLabel: "Keep it",
  required: true,
});

// ---------------------------------------------------------------- categories

export const isInUse = (c: Pick<ApiExpenseCategory, "archived_at">): boolean => c.archived_at === null;

interface Choice { value: string; label: string }

/** The categories a new expense can have; an expense already under an archived one keeps it as a choice of its own. */
export function categoryChoices(categories: readonly ApiExpenseCategory[], current: string | null = null): Choice[] {
  return categories
    .filter((c) => isInUse(c) || c.id === current)
    .map((c) => ({ value: c.id, label: isInUse(c) ? c.name : `${c.name} (archived)` }));
}

/** The category filter over the list: every category that can have expenses, the archived ones last and said to be archived. */
export function categoryFilterChoices(categories: readonly ApiExpenseCategory[]): Choice[] {
  return [
    { value: "", label: "All categories" },
    ...categories.filter(isInUse).map((c) => ({ value: c.id, label: c.name })),
    ...categories.filter((c) => !isInUse(c)).map((c) => ({ value: c.id, label: `${c.name} (archived)` })),
  ];
}

/** What is wrong with a category's name, or null. */
export function categoryNameProblem(name: string): string | null {
  const text = name.trim();
  if (text === "") return "Give the category a name.";
  return text.length > MONEY_ENTRY_LIMITS.categoryName ? `Keep the name to ${MONEY_ENTRY_LIMITS.categoryName} characters.` : null;
}

export const archiveQuestion = (name: string) => ({
  title: `Archive "${name}"?`,
  body: "It can no longer be chosen for a new expense. The expenses already under it keep it, and you can restore it later.",
  confirmLabel: "Archive",
});
