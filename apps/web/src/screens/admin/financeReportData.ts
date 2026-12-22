import { API_PAGE_LIMIT, apiClient, isApiError, listAcademicTerms, listAcademicYears, listAllPages } from "@figbloom/shared";
import { pageIsBeforeRange, type Payer, type ReceivedPayment } from "./CollectionsReportView";
import type { StatementInvoice, StatementLearner, StatementPayment } from "./FeeStatementReportView";
import { schoolDateOf } from "./financeReportText";

/**
 * The reads behind the finance reports that the Fees page does not already make: one learner's invoices and payments across terms (the learner
 * fee statement) and the payments received between two days (collections). Every list is read to its last page (listAllPages), never the first 200. The reports' own logic is in their *View.ts files; this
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
