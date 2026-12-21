import { API_PAGE_LIMIT, apiClient, isApiError, listAcademicTerms, listAcademicYears, listAllPages } from "@figbloom/shared";
import type { StatementInvoice, StatementLearner, StatementPayment } from "./FeeStatementReportView";

/**
 * The reads behind the finance reports that the Fees page does not already make: one learner's invoices and payments across terms (the learner
 * fee statement). Every list is read to its last page (listAllPages), never the first 200. The reports' own logic is in their *View.ts files; this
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
