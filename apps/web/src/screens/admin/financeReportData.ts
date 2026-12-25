import { API_PAGE_LIMIT, apiClient, fetchCollectionPage, isApiError, listAcademicTerms, listAcademicYears, listAllPages } from "@figbloom/shared";
import { pageIsBeforeRange, type Payer, type ReceivedPayment } from "./CollectionsReportView";
import { breakdownInvoiceOf, type BreakdownInvoice } from "./FeeBreakdownReportView";
import type { StatementInvoice, StatementLearner, StatementPayment } from "./FeeStatementReportView";
import { schoolDateOf } from "./financeReportText";

/**
 * The reads behind the finance reports that the Fees page does not already make: one learner's invoices and payments across terms (the learner
 * fee statement), the payments received between two days (collections) and every invoice of a term with its lines (fee breakdown). Every list is read to its last page (listAllPages), never the first 200. The reports' own logic is in their *View.ts files; this
 * file only asks the API and hands over plain rows.
 */

export interface FoundLearnerForStatement {
  id: string;
  name: string;
  admissionNo: string;
}

export interface LearnerStatementData {
  learner: StatementLearner;
  invoices: StatementInvoice[];
  payments: StatementPayment[];
  /** Cancelled invoices, which the statement leaves out. */
  voidedInvoices: number;
}

const forbidden = (err: unknown) => isApiError(err) && err.code === "forbidden";

/** The school's current term, or null when it has none or this account may not read the academic calendar (someone with the Fees area only). */
export async function fetchCurrentTerm(tenantId: string) {
  try {
    return (await listAcademicTerms(tenantId)).find((t) => t.is_current) ?? null;
  } catch (err) {
    if (forbidden(err)) return null;
    throw err;
  }
}

/** A few reads at a time, not all at once: a learner who has been at the school for years has dozens of invoices. */
async function inGroups<T, R>(items: readonly T[], size: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = [];
  for (let i = 0; i < items.length; i += size) out.push(...(await Promise.all(items.slice(i, i + size).map(fn))));
  return out;
}

/** The learner's class now (their active class membership), or null when they have none or this account may not read classes. */
async function currentClassName(tenantId: string, learnerId: string): Promise<string | null> {
  try {
    const m = await apiClient().get("/v1/tenants/{tenantId}/class-memberships", {
      path: { tenantId },
      query: { learnerId, active: true, limit: 50 },
      tenantId,
    });
    const first = m.memberships[0];
    if (!first) return null;
    const c = await apiClient().get("/v1/tenants/{tenantId}/classes/{classId}", { path: { tenantId, classId: first.class_id }, tenantId });
    return c.school_class.name;
  } catch (err) {
    if (forbidden(err)) return null;
    throw err;
  }
}

/** Every invoice and every successful payment of one learner, across all terms. */
export async function fetchLearnerStatement(tenantId: string, learner: FoundLearnerForStatement): Promise<LearnerStatementData> {
  const [allInvoices, years, terms, className] = await Promise.all([
    listAllPages(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/finance/invoices", {
        path: { tenantId },
        query: { learnerId: learner.id, limit: API_PAGE_LIMIT, cursor },
        tenantId,
      });
      return { items: r.invoices, page: r.page };
    }),
    listAcademicYears(tenantId),
    listAcademicTerms(tenantId),
    currentClassName(tenantId, learner.id),
  ]);
  const yearLabel = new Map(years.map((y) => [y.id, y.label]));
  const termLabel = new Map(terms.map((t) => [t.id, [yearLabel.get(t.academic_year_id), t.label].filter(Boolean).join(" ")]));

  const live = allInvoices.filter((i) => i.status !== "voided");
  const perInvoice = await inGroups(live, 6, (inv) =>
    listAllPages(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/finance/payments", {
        path: { tenantId },
        query: { invoiceId: inv.id, status: "success", limit: API_PAGE_LIMIT, cursor },
        tenantId,
      });
      return { items: r.payments, page: r.page };
    }),
  );

  return {
    learner: { name: learner.name, admissionNo: learner.admissionNo, className },
    invoices: live.map((i) => ({
      id: i.id,
      termLabel: termLabel.get(i.term_id) ?? "an earlier term",
      createdAt: i.created_at,
      dueOn: i.due_on,
      totalMinor: i.total_minor,
      balanceMinor: i.balance_minor,
    })),
    payments: perInvoice.flat().map((p) => ({
      id: p.id,
      invoiceId: p.invoice_id,
      at: p.completed_at ?? p.created_at,
      method: p.method,
      reference: p.reference,
      mpesaReceipt: p.mpesa_receipt,
      amountMinor: p.amount_minor,
      appliedMinor: p.applied_minor,
      unappliedMinor: p.unapplied_minor,
    })),
    voidedInvoices: allInvoices.length - live.length,
  };
}

/** One of a learner's live invoices for a term, as their fees window lists it. */
export interface LearnerTermInvoice {
  id: string;
  total: number;
  paid: number;
  createdAt: string;
}

/** A learner's live (not voided) invoices for one term, the newest first: a learner normally has one a term. */
export async function fetchLearnerTermInvoices(tenantId: string, learnerId: string, termId: string): Promise<LearnerTermInvoice[]> {
  const invoices = await listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/finance/invoices", {
      path: { tenantId },
      query: { learnerId, termId, limit: API_PAGE_LIMIT, cursor },
      tenantId,
    });
    return { items: r.invoices, page: r.page };
  });
  return invoices
    .filter((i) => i.status !== "voided" && !i.voided_at)
    .map((i) => ({ id: i.id, total: i.total_minor, paid: i.paid_minor, createdAt: i.created_at }))
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export interface PaymentsReceivedData {
  payments: ReceivedPayment[];
  /** Who each of those payments' invoices is for. */
  payerByInvoice: Map<string, Payer>;
  /** False when this account may not read learners: the payments are real, the names are not available. */
  namesAvailable: boolean;
}

/** A runaway guard, as in listAllPages: 200 a page, so this is 200 000 payments. */
const MAX_PAYMENT_PAGES = 1000;

/**
 * The successful payments completed on the school days `from` to `to` (YYYY-MM-DD, both included). The API lists payments newest first and cannot filter
 * by date, so this reads from the newest page back until a page is entirely older than `from` (pageIsBeforeRange), then keeps the ones in range and
 * names their learners from the invoices they were paid against.
 */
export async function fetchPaymentsReceived(tenantId: string, from: string, to: string): Promise<PaymentsReceivedData> {
  const inRange: ReceivedPayment[] = [];
  let cursor: string | undefined;
  const seen = new Set<string>();
  for (let i = 0; i < MAX_PAYMENT_PAGES; i++) {
    const r = await apiClient().get("/v1/tenants/{tenantId}/finance/payments", {
      path: { tenantId },
      query: { status: "success", limit: API_PAGE_LIMIT, cursor },
      tenantId,
    });
    for (const p of r.payments) {
      const at = p.completed_at ?? p.created_at;
      const day = schoolDateOf(at);
      if (day === "" || day < from || day > to) continue;
      inRange.push({
        id: p.id, invoiceId: p.invoice_id, at, method: p.method, reference: p.reference, mpesaReceipt: p.mpesa_receipt,
        amountMinor: p.amount_minor, unappliedMinor: p.unapplied_minor,
      });
    }
    const next = r.page.next_cursor;
    if (!next || pageIsBeforeRange(r.payments.map((p) => p.created_at), from)) break;
    if (seen.has(next)) throw new Error("The server's page cursor did not advance.");
    seen.add(next);
    cursor = next;
    if (i === MAX_PAYMENT_PAGES - 1) throw new Error(`The payments list ran past ${MAX_PAYMENT_PAGES} pages.`);
  }
  if (inRange.length === 0) return { payments: [], payerByInvoice: new Map(), namesAvailable: true };

  const invoices = await listAllPages(async (c) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/finance/invoices", { path: { tenantId }, query: { limit: API_PAGE_LIMIT, cursor: c }, tenantId });
    return { items: r.invoices, page: r.page };
  });
  const learnerOfInvoice = new Map(invoices.map((i) => [i.id, i.learner_id]));

  // learners on the roll and those who have left: a payment from last term is still money received
  const names = new Map<string, Payer>();
  let namesAvailable = true;
  try {
    for (const active of [true, false]) {
      const learners = await listAllPages(async (c) => {
        const r = await apiClient().get("/v1/tenants/{tenantId}/learners", { path: { tenantId }, query: { active, limit: API_PAGE_LIMIT, cursor: c }, tenantId });
        return { items: r.learners, page: r.page };
      });
      for (const l of learners) names.set(l.id, { name: l.full_name, admissionNo: l.admission_no });
    }
  } catch (err) {
    if (!forbidden(err)) throw err;
    namesAvailable = false;
  }
  const payerByInvoice = new Map<string, Payer>();
  for (const [invoiceId, learnerId] of learnerOfInvoice) {
    const payer = names.get(learnerId);
    if (payer) payerByInvoice.set(invoiceId, payer);
  }
  return { payments: inRange, payerByInvoice, namesAvailable };
}

export interface TermFeeBreakdownData {
  invoices: BreakdownInvoice[];
  /** The term's fee items (archived ones too: a line keeps the item it was billed from), by id: the fee each line belongs to. */
  feeNameOf: Map<string, string>;
}

/** How many invoices are read at once for the fee breakdown: the API lists a term's invoices without their lines, so each is read on its own. */
const INVOICE_READS_AT_ONCE = 8;

/** `fn` over every item, `size` at a time, telling `onProgress` after each one. The first failure stops the reads not yet started and is thrown. */
async function poolWithProgress<T, R>(items: readonly T[], size: number, fn: (item: T) => Promise<R>, onProgress?: (done: number, of: number) => void): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  let done = 0;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const i = next++;
      try {
        out[i] = await fn(items[i]!);
      } catch (err) {
        failed = true;
        throw err;
      }
      done += 1;
      onProgress?.(done, items.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(size, items.length) }, worker));
  return out;
}

/**
 * Every live invoice of the term with its lines, charges and adjustments, and the term's fee items. The invoices, learners and classes are the
 * Fees page's own read (fetchCollectionPage, so the totals are the fee balances report's), then each invoice is read for its lines.
 */
export async function fetchTermFeeBreakdown(tenantId: string, termId: string, onProgress?: (done: number, of: number) => void): Promise<TermFeeBreakdownData> {
  const [collection, feeItems] = await Promise.all([
    fetchCollectionPage(tenantId, termId, { filter: "all", offset: 0, limit: Number.MAX_SAFE_INTEGER }),
    listAllPages(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/finance/fee-items", { path: { tenantId }, query: { termId, limit: API_PAGE_LIMIT, cursor }, tenantId });
      return { items: r.fee_items, page: r.page };
    }),
  ]);
  onProgress?.(0, collection.rows.length);
  const invoices = await poolWithProgress(collection.rows, INVOICE_READS_AT_ONCE, async (row): Promise<BreakdownInvoice> => {
    const d = await apiClient().get("/v1/tenants/{tenantId}/finance/invoices/{invoiceId}", { path: { tenantId, invoiceId: row.id }, tenantId });
    // a fee taken off the invoice (migration 205) is left out of the fee columns by breakdownInvoiceOf
    return breakdownInvoiceOf({ id: row.id, admissionNo: row.admissionNo ?? "", name: row.studentName, cls: row.cls }, d);
  }, onProgress);
  return { invoices, feeNameOf: new Map(feeItems.map((i) => [i.id, i.name])) };
}
