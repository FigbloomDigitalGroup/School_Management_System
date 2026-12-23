import type { FeesCollection, OverpaidRow, PayableInvoice, PaymentMethodValue, RawInvoiceRow, RawProofRow } from "../adminFees";
import { rejectionReason, shapeFeesCollection } from "../adminFees";
import type { BillTermResult, NewFeeItem } from "../feeStructure";
import type { BillableStudent } from "../fees";
import { yearGroupsOf, type YearGroup } from "../levels";
import type { ClassLevel, FeeItem, InvoiceStatus, Term } from "../types";
import { apiClient } from "./client";
import { isApiError } from "./errors";
import { API_PAGE_LIMIT, listAllPages } from "./paging";
import type { components } from "./schema";
import type { PaymentReceipt } from "./smsApi";
import { classGroupFromApi, currentAcademicYear, listAcademicTerms, listAcademicYears, termFromApi } from "./setupApi";

/**
 * The office side of fees on apps/api (FIG-1891): the API side of adminFees.ts and feeStructure.ts.
 *
 * Handled here rather than in the screens:
 *  - Money is in `*_minor` (cents); mapped to `*_cents` for the screens.
 *  - Fee items are archived via POST .../archive rather than hard-deleted. Their `level` is the API's `education_level`: null on a fee that
 *    names no level (every fee made before migration 187), which then reaches every class at its year number.
 *  - Billing runs are computed server-side by POST /finance/billing-runs with `{ term_id, due_on }`; the modal's client-side
 *    preview still uses active learners + memberships + classes + existing invoices.
 *  - Invoices and proofs are joined client-side with learners, class memberships, and classes (all read with graceful 403
 *    fallbacks so a bursar holding only the Fees area still sees invoices and proofs even without People/Academics read).
 *  - Proof files on the API are metadata-only (no object storage yet), so `file_path` is null and `feesCapabilities().proofFiles`
 *    is false.
 */

type ApiFeeItem = components["schemas"]["FinanceFeeItem"];
type ApiInvoice = components["schemas"]["FinanceInvoice"];
type ApiProof = components["schemas"]["FinanceProof"];
type ApiLearner = components["schemas"]["Learner"];
type ApiMembership = components["schemas"]["ClassMembership"];
type ApiClass = components["schemas"]["SchoolClass"];

function tenantIdOrThrow(tenantId?: string): string {
  const id = tenantId ?? apiClient().activeTenant();
  if (!id) throw new Error("No active school selected.");
  return id;
}

export function feeItemFromApi(f: ApiFeeItem): FeeItem {
  return {
    id: f.id,
    tenant_id: f.tenantId,
    term_id: f.term_id,
    name: f.name,
    amount_cents: f.amount_minor,
    applies_to: f.applies_to,
    form_level: f.form_level,
    // the level of the year group a fee names (migration 187); null on a fee made before that or made without one: every class at that year number
    level: f.education_level ?? null,
    // the learner a custom fee targets (migration 206); null for non-learner fees
    learner_id: f.learner_id ?? null,
  };
}

// ---------------------------------------------------------------- optional directory/academics lookups (graceful on 403)

export async function listLearnersOrEmpty(tenantId: string): Promise<ApiLearner[]> {
  try {
    return await listAllPages(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/learners", {
        path: { tenantId },
        query: { active: true, limit: API_PAGE_LIMIT, cursor },
        tenantId,
      });
      return { items: r.learners, page: r.page };
    });
  } catch (err) {
    if (isApiError(err) && err.code === "forbidden") return [];
    throw err;
  }
}

export async function listClassesOrEmpty(tenantId: string): Promise<ApiClass[]> {
  try {
    const year = await currentAcademicYear(tenantId);
    return await listAllPages(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/classes", {
        path: { tenantId },
        query: { academicYearId: year?.id, active: true, limit: API_PAGE_LIMIT, cursor },
        tenantId,
      });
      return { items: r.classes, page: r.page };
    });
  } catch (err) {
    if (isApiError(err) && err.code === "forbidden") return [];
    throw err;
  }
}

export async function listMembershipsOrEmpty(tenantId: string): Promise<ApiMembership[]> {
  try {
    return await listAllPages(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/class-memberships", {
        path: { tenantId },
        query: { active: true, limit: API_PAGE_LIMIT, cursor },
        tenantId,
      });
      return { items: r.memberships, page: r.page };
    });
  } catch (err) {
    if (isApiError(err) && err.code === "forbidden") return [];
    throw err;
  }
}

export async function listInvoicesForTerm(tenantId: string, termId: string): Promise<ApiInvoice[]> {
  const all = await listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/finance/invoices", {
      path: { tenantId },
      query: { termId, limit: API_PAGE_LIMIT, cursor },
      tenantId,
    });
    return { items: r.invoices, page: r.page };
  });
  return all.filter((i) => i.status !== "voided");
}

async function listPendingProofs(tenantId: string): Promise<ApiProof[]> {
  return listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/finance/proofs", {
      path: { tenantId },
      query: { status: "pending", limit: API_PAGE_LIMIT, cursor },
      tenantId,
    });
    return { items: r.proofs, page: r.page };
  });
}

function learnerLookups(
  tenantId: string,
  learners: ApiLearner[],
  memberships: ApiMembership[],
  classes: ApiClass[],
): {
  learnerById: Map<string, ApiLearner>;
  classByLearner: Map<string, { name: string; form_level: number; level: ClassLevel }>;
} {
  const classById = new Map(classes.map((c) => [c.id, classGroupFromApi(c, tenantId)]));
  const classByLearner = new Map<string, { name: string; form_level: number; level: ClassLevel }>();
  for (const m of memberships) {
    const cls = classById.get(m.class_id);
    if (cls) classByLearner.set(m.learner_id, { name: cls.name, form_level: cls.form_level, level: cls.level });
  }
  return { learnerById: new Map(learners.map((l) => [l.id, l])), classByLearner };
}

// ---------------------------------------------------------------- current term & year groups

export async function apiFetchTenantCurrentTerm(tenantId: string): Promise<Term | null> {
  const [years, terms] = await Promise.all([listAcademicYears(tenantId), listAcademicTerms(tenantId)]);
  const current = terms.find((t) => t.is_current);
  if (!current) return null;
  const yearById = new Map(years.map((y) => [y.id, y]));
  return termFromApi(current, yearById.get(current.academic_year_id), tenantId);
}

export async function apiFetchSchoolYearGroups(tenantId: string): Promise<YearGroup[]> {
  const classes = await listClassesOrEmpty(tenantId);
  return yearGroupsOf(classes.map((c) => classGroupFromApi(c, tenantId)));
}

// ---------------------------------------------------------------- fee items CRUD

export async function apiFetchTermFeeItems(termId: string, tenantId?: string): Promise<FeeItem[]> {
  const tid = tenantIdOrThrow(tenantId);
  const rows = await listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/finance/fee-items", {
      path: { tenantId: tid },
      query: { termId, active: true, limit: API_PAGE_LIMIT, cursor },
      tenantId: tid,
    });
    return { items: r.fee_items, page: r.page };
  });
  return rows.map(feeItemFromApi).sort((a, b) => a.name.localeCompare(b.name));
}

export async function apiCreateFeeItem(input: NewFeeItem): Promise<void> {
  const forYear = input.appliesTo === "form_level" ? input.yearGroup ?? null : null;
  await apiClient().post("/v1/tenants/{tenantId}/finance/fee-items", {
    path: { tenantId: input.tenantId },
    body: {
      term_id: input.termId,
      name: input.name,
      amount_minor: input.amountCents,
      applies_to: input.appliesTo,
      form_level: forYear?.year ?? null,
    },
    tenantId: input.tenantId,
  });
}

export async function apiUpdateFeeItem(id: string, change: { name: string; amountCents: number }, tenantId?: string): Promise<void> {
  const tid = tenantIdOrThrow(tenantId);
  await apiClient().patch("/v1/tenants/{tenantId}/finance/fee-items/{feeItemId}", {
    path: { tenantId: tid, feeItemId: id },
    body: { name: change.name, amount_minor: change.amountCents },
    tenantId: tid,
  });
}

export async function apiDeleteFeeItem(id: string, tenantId?: string): Promise<void> {
  const tid = tenantIdOrThrow(tenantId);
  await apiClient().post("/v1/tenants/{tenantId}/finance/fee-items/{feeItemId}/archive", {
    path: { tenantId: tid, feeItemId: id },
    tenantId: tid,
  });
}

// ---------------------------------------------------------------- billing runs

export async function apiFetchBillingInputs(tenantId: string, termId: string): Promise<{ students: BillableStudent[]; invoiced: Set<string> }> {
  const [learners, memberships, classes, invoices] = await Promise.all([
    listLearnersOrEmpty(tenantId),
    listMembershipsOrEmpty(tenantId),
    listClassesOrEmpty(tenantId),
    listInvoicesForTerm(tenantId, termId),
  ]);
  const { classByLearner } = learnerLookups(tenantId, learners, memberships, classes);
  return {
    students: learners.map((l) => {
      const cls = classByLearner.get(l.id);
      return { id: l.id, boarding: l.boarding, formLevel: cls?.form_level ?? null, classLevel: cls?.level ?? null };
    }),
    invoiced: new Set(invoices.map((i) => i.learner_id)),
  };
}

/**
 * A billing run writes every invoice of a term in one request, so it gets far longer than the client's 30 s default (it took 47 s
 * for 1,200 learners before the API batched its writes; about 2.5 s after). The load balancer's idle timeout (120 s) is the ceiling.
 * It is sent once: the client does not retry a timeout, and a second run is harmless anyway (a learner already billed for the term
 * is skipped, so a run that did finish costs nothing to repeat).
 */
export const BILL_TERM_TIMEOUT_MS = 120_000;

export async function apiBillTerm(input: { termId: string; dueOn: string }, tenantId?: string): Promise<BillTermResult> {
  const tid = tenantIdOrThrow(tenantId);
  const res = await apiClient().post("/v1/tenants/{tenantId}/finance/billing-runs", {
    path: { tenantId: tid },
    body: { term_id: input.termId, due_on: input.dueOn },
    tenantId: tid,
    timeoutMs: BILL_TERM_TIMEOUT_MS,
  });
  forgetTermData();
  return {
    created: res.billing_run.created,
    totalCents: res.billing_run.total_minor,
    alreadyBilled: res.billing_run.already_billed,
  };
}

// ---------------------------------------------------------------- one read of a term's invoices, shared by the Fees page's parts

interface TermData {
  apiInvoices: ApiInvoice[];
  learnerById: Map<string, ApiLearner>;
  classByLearner: Map<string, { name: string; form_level: number; level: ClassLevel }>;
}

// The Fees page asks for the figures, the largest balances, the extras and each page of the list one after another, and they all
// read the same invoices, learners and classes. One read serves them for a few seconds; a write below forgets it, so the next read
// shows what was just done.
const TERM_DATA_TTL_MS = 10_000;
let termData: { key: string; at: number; data: Promise<TermData> } | null = null;

export function forgetTermData(): void {
  termData = null;
}

function loadTermData(tenantId: string, termId: string): Promise<TermData> {
  const key = `${tenantId}:${termId}`;
  if (termData && termData.key === key && Date.now() - termData.at < TERM_DATA_TTL_MS) return termData.data;
  const data = (async (): Promise<TermData> => {
    const [apiInvoices, learners, memberships, classes] = await Promise.all([
      listInvoicesForTerm(tenantId, termId),
      listLearnersOrEmpty(tenantId),
      listMembershipsOrEmpty(tenantId),
      listClassesOrEmpty(tenantId),
    ]);
    return { apiInvoices, ...learnerLookups(tenantId, learners, memberships, classes) };
  })();
  termData = { key, at: Date.now(), data };
  data.catch(() => {
    if (termData?.data === data) termData = null;
  });
  return data;
}

/** One invoice of the term with its learner and class: what the Fees page's figures, largest balances and paged list read. */
export interface TermInvoiceRow {
  id: string;
  learnerId: string;
  studentName: string;
  admissionNo: string | null;
  cls: string;
  total: number;
  charges: number;
  paid: number;
  dueOn: string | null;
  status: InvoiceStatus;
}

export async function apiTermInvoiceRows(tenantId: string, termId: string): Promise<TermInvoiceRow[]> {
  const { apiInvoices, learnerById, classByLearner } = await loadTermData(tenantId, termId);
  return apiInvoices.map((i) => {
    const learner = learnerById.get(i.learner_id);
    return {
      id: i.id,
      learnerId: i.learner_id,
      studentName: learner?.full_name ?? "Unknown learner",
      admissionNo: learner?.admission_no ?? null,
      cls: classByLearner.get(i.learner_id)?.name ?? "—",
      total: i.total_minor,
      charges: i.charges_minor,
      paid: i.paid_minor,
      dueOn: i.due_on,
      // listInvoicesForTerm leaves out voided invoices, so this is one of the four the screens know
      status: i.status as InvoiceStatus,
    };
  });
}

/** What the Fees page reads besides the invoices: proofs to review, overpayments and the payee numbers (the API has no payee numbers: null). */
export async function apiFetchFeesExtras(tenantId: string, termId: string | null): Promise<Pick<FeesCollection, "overpaid" | "pendingProofs" | "school">> {
  const current = termId ? await apiFetchTenantCurrentTerm(tenantId) : null;
  const c = await apiFetchFeesCollection(tenantId, current && current.id === termId ? current : null);
  return { overpaid: c.overpaid, pendingProofs: c.pendingProofs, school: c.school };
}

// ---------------------------------------------------------------- collection overview, payments & proofs

export async function apiFetchFeesCollection(tenantId: string, term?: Term | null): Promise<FeesCollection> {
  const current = term === undefined ? await apiFetchTenantCurrentTerm(tenantId) : term;
  const termId = current?.id ?? null;

  if (!termId) {
    return {
      term: null,
      invoices: [],
      outstanding: [],
      overpaid: [],
      pendingProofs: [],
      school: { paybill: null, till: null },
    };
  }

  const [loaded, apiProofs] = await Promise.all([loadTermData(tenantId, termId), listPendingProofs(tenantId)]);
  const { apiInvoices, learnerById, classByLearner } = loaded;
  const studentInfo = (learnerId: string) => {
    const l = learnerById.get(learnerId);
    const cls = classByLearner.get(learnerId);
    return l ? { full_name: l.full_name, classes: cls ? { name: cls.name } : null } : null;
  };

  const invoices: RawInvoiceRow[] = apiInvoices.map((i) => ({
    id: i.id,
    total_cents: i.total_minor,
    charges_cents: i.charges_minor,
    paid_cents: i.paid_minor,
    students: studentInfo(i.learner_id),
  }));

  const invoiceById = new Map(apiInvoices.map((i) => [i.id, i]));
  const proofs: RawProofRow[] = apiProofs
    .filter((p) => invoiceById.has(p.invoice_id))
    .sort((a, b) => a.created_at.localeCompare(b.created_at))
    .map((p) => {
      const inv = invoiceById.get(p.invoice_id)!;
      return {
        id: p.id,
        file_path: null,
        file_name: p.file?.file_name ?? null,
        note: p.note,
        uploaded_at: p.created_at,
        sms_text: p.sms_text,
        txn_source: p.txn_source,
        txn_code: p.txn_code,
        txn_amount_cents: p.txn_amount_minor,
        txn_at: p.txn_at,
        txn_payee: p.txn_payee,
        txn_payee_number: p.txn_payee_number,
        txn_account: p.txn_account,
        fee_invoices: {
          id: inv.id,
          total_cents: inv.total_minor,
          paid_cents: inv.paid_minor,
          students: studentInfo(inv.learner_id),
        },
      };
    });

  const overpaid: OverpaidRow[] = apiInvoices
    .filter((i) => i.overpaid_minor > 0 || i.unapplied_minor > 0)
    .map((i) => ({
      id: i.id,
      total_cents: i.total_minor,
      paid_cents: i.paid_minor + i.unapplied_minor,
      overpaid_cents: i.overpaid_minor + i.unapplied_minor,
      students: studentInfo(i.learner_id),
      terms: current ? { name: current.name } : null,
    }))
    .sort((a, b) => b.overpaid_cents - a.overpaid_cents);

  return {
    term: current,
    ...shapeFeesCollection({ invoices, proofs, overpaid }),
    school: { paybill: null, till: null },
  };
}

export async function apiSearchPayableInvoices(termId: string, q: string, tenantId?: string): Promise<PayableInvoice[]> {
  const tid = tenantIdOrThrow(tenantId);
  const needle = q.trim().toLowerCase();
  if (!needle) return [];

  const [invoices, learners, memberships, classes] = await Promise.all([
    listInvoicesForTerm(tid, termId),
    listLearnersOrEmpty(tid),
    listMembershipsOrEmpty(tid),
    listClassesOrEmpty(tid),
  ]);
  const { learnerById, classByLearner } = learnerLookups(tid, learners, memberships, classes);

  const out: PayableInvoice[] = [];
  for (const inv of invoices) {
    if (inv.balance_minor <= 0) continue;
    const l = learnerById.get(inv.learner_id);
    if (!l) continue;
    if (!l.full_name.toLowerCase().includes(needle) && !l.admission_no.toLowerCase().includes(needle)) continue;
    const cls = classByLearner.get(inv.learner_id);
    out.push({
      id: inv.id,
      studentName: `${l.full_name} · ${l.admission_no}`,
      cls: cls?.name ?? "—",
      balanceCents: inv.balance_minor,
    });
    if (out.length >= 8) break;
  }
  return out;
}

/** Records the payment; answers what the parents were told (null when the server sends no receipt, as for a replayed request). */
export async function apiRecordPayment(
  input: { invoiceId: string; cents: number; method: PaymentMethodValue; reference: string; proofId?: string | null },
  tenantId?: string,
): Promise<PaymentReceipt | null> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await apiClient().post("/v1/tenants/{tenantId}/finance/payments", {
    path: { tenantId: tid },
    body: {
      invoice_id: input.invoiceId,
      amount_minor: input.cents,
      method: input.method,
      reference: input.reference.trim() || null,
      proof_id: input.proofId ?? null,
    },
    tenantId: tid,
  });
  forgetTermData();
  return r.receipt ?? null;
}

export async function apiRejectPaymentProof(input: { proofId: string; reason: string }, tenantId?: string): Promise<void> {
  const reason = rejectionReason(input.reason);
  if (!reason) throw new Error("Say why, in a few words: the family will read it.");
  const tid = tenantIdOrThrow(tenantId);
  await apiClient().post("/v1/tenants/{tenantId}/finance/proofs/{proofId}/reject", {
    path: { tenantId: tid, proofId: input.proofId },
    body: { reason },
    tenantId: tid,
  });
  forgetTermData();
}

// ---------------------------------------------------------------- fee structure: categories, fees, choices, preview, report
//
// The structured fee sheet (docs/handoffs/FEE-STRUCTURE-DESIGN.md): a school's own headings ("categories"), fees across terms (a fee has an
// amount per term), optional fees a learner opts in to ("choices"), the billing preview and the billed-per-fee report. Inputs take camelCase
// and cents like the fee-item functions above; answers are the API's own shapes (snake_case, `amount_minor`), because the Fee structure
// screen shows the sheet as the API describes it. A permission refusal is thrown as the client's ApiError, as everywhere else.

export type ApiFeeCategory = components["schemas"]["FinanceFeeCategory"];
export type ApiFee = components["schemas"]["FinanceFee"];
export type ApiFeeChoice = components["schemas"]["FinanceFeeChoice"];
export type ApiFeeChoicesChange = components["schemas"]["FinanceFeeChoicesChange"];
export type ApiBillingPreview = components["schemas"]["FinanceBillingPreview"];
export type ApiMissedFeesPreview = components["schemas"]["FinanceMissedFeesPreview"];
export type ApiMissedFeesRun = components["schemas"]["FinanceMissedFeesRun"];
export type ApiFeeStructureReport = components["schemas"]["FinanceFeeStructureReport"];

export type FeeFrequencyValue = ApiFee["frequency"];
export type FeeAudienceValue = ApiFee["applies_to"];
/** Where a fee's amount comes from: `fixed` (the amounts on the fee), `transport` (the rider's stop's fare band) or `activity` (the member's activity price). */
export type FeeSourceValue = ApiFee["source"];
/** What a transport fee's band price covers: one `term` or one `month`. */
export type FeeUnitPeriodValue = ApiFee["unit_period"];
/**
 * The kinds of fee a request may name: whatever the API's create request accepts (read from its schema, so it grows with the API).
 * Chosen at creation; a fee's source never changes, so an update may only repeat the fee's own.
 */
export type NewFeeSourceValue = NonNullable<components["schemas"]["FinanceCreateFeeRequest"]["source"]>;

export async function apiListFeeCategories(tenantId?: string): Promise<ApiFeeCategory[]> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await apiClient().get("/v1/tenants/{tenantId}/finance/fee-categories", { path: { tenantId: tid }, tenantId: tid });
  return r.fee_categories;
}

export async function apiCreateFeeCategory(input: { name: string; sortOrder?: number }, tenantId?: string): Promise<ApiFeeCategory> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await apiClient().post("/v1/tenants/{tenantId}/finance/fee-categories", {
    path: { tenantId: tid },
    body: { name: input.name.trim(), ...(input.sortOrder === undefined ? {} : { sort_order: input.sortOrder }) },
    tenantId: tid,
  });
  return r.fee_category;
}

export async function apiUpdateFeeCategory(
  id: string,
  change: { name?: string; sortOrder?: number; active?: boolean },
  tenantId?: string,
): Promise<ApiFeeCategory> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await apiClient().patch("/v1/tenants/{tenantId}/finance/fee-categories/{categoryId}", {
    path: { tenantId: tid, categoryId: id },
    body: {
      ...(change.name === undefined ? {} : { name: change.name.trim() }),
      ...(change.sortOrder === undefined ? {} : { sort_order: change.sortOrder }),
      ...(change.active === undefined ? {} : { active: change.active }),
    },
    tenantId: tid,
  });
  return r.fee_category;
}

/** The school's fees with their amount per term of one academic year (active fees only, unless `active` says otherwise: false = archived only). */
export async function apiListFees(academicYearId: string, tenantId?: string, active: boolean = true): Promise<ApiFee[]> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await apiClient().get("/v1/tenants/{tenantId}/finance/fees", {
    path: { tenantId: tid },
    query: { academic_year_id: academicYearId, active },
    tenantId: tid,
  });
  return r.fees;
}

export interface NewStructuredFee {
  name: string;
  categoryId?: string | null;
  /** `term`: billed every term it has an amount for. `year`: billed once a year, in the first term the learner is billed. `one_off`: billed once ever per learner. Default `term`. */
  frequency?: FeeFrequencyValue;
  /** Charged once, to learners ticked as new admissions. */
  newLearnersOnly?: boolean;
  /** Billed only to learners who chose it (see apiAddFeeChoices). */
  optional?: boolean;
  appliesTo: FeeAudienceValue;
  /** Required with `appliesTo: "form_level"`; the year group number, 1 to 12. */
  formLevel?: number | null;
  /**
   * With `formLevel`: the level of the year group, so the fee reaches that level's classes at that year and no other ("Grade 1 only"). Left
   * out or null: every class at that year number, whatever its level. A change of `formLevel` that sends no level clears it.
   */
  educationLevel?: ClassLevel | null;
  /** Required with `appliesTo: "learner"`: the learner this custom fee is billed to (migration 206). */
  learnerId?: string | null;
  /**
   * `fixed` (the default): the amounts below. `transport`: billed to every learner who rides, at the price of their stop's fare band for their
   * trip type (transportPricesApi.ts); its amounts are 0. `activity`: billed to the members of the activities linked to the fee (see
   * activitiesApi), at the activity's own price or else this fee's amount. Only a `fixed` fee can be `optional`; the source cannot be changed afterwards.
   */
  source?: NewFeeSourceValue;
  /** Transport fees only: what the band's price covers, a `term` (the default) or a `month`. */
  unitPeriod?: FeeUnitPeriodValue;
  /** Transport fees only: how many of those a bill covers, 1 to 12 (3 months: three times the band price). */
  unitCount?: number;
  /** One entry per term the fee is billed in. */
  amounts: ReadonlyArray<{ termId: string; amountCents: number }>;
}

function feeIdentityBody(input: Partial<Omit<NewStructuredFee, "amounts">>) {
  return {
    ...(input.name === undefined ? {} : { name: input.name.trim() }),
    ...(input.categoryId === undefined ? {} : { category_id: input.categoryId }),
    ...(input.frequency === undefined ? {} : { frequency: input.frequency }),
    ...(input.newLearnersOnly === undefined ? {} : { new_learners_only: input.newLearnersOnly }),
    ...(input.optional === undefined ? {} : { optional: input.optional }),
    ...(input.appliesTo === undefined ? {} : { applies_to: input.appliesTo }),
    ...(input.formLevel === undefined ? {} : { form_level: input.formLevel }),
    ...(input.educationLevel === undefined ? {} : { education_level: input.educationLevel }),
    ...(input.learnerId === undefined ? {} : { learner_id: input.learnerId }),
    ...(input.unitPeriod === undefined ? {} : { unit_period: input.unitPeriod }),
    ...(input.unitCount === undefined ? {} : { unit_count: input.unitCount }),
    ...(input.source === undefined ? {} : { source: input.source }),
  };
}

export async function apiCreateFee(input: NewStructuredFee, tenantId?: string): Promise<ApiFee> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await apiClient().post("/v1/tenants/{tenantId}/finance/fees", {
    path: { tenantId: tid },
    body: {
      ...feeIdentityBody(input),
      name: input.name.trim(),
      applies_to: input.appliesTo,
      amounts: input.amounts.map((a) => ({ term_id: a.termId, amount_minor: a.amountCents })),
    },
    tenantId: tid,
  });
  return r.fee;
}

/**
 * Changes a fee: any of its fields, and its amounts. An `amounts` entry sets a term's amount; `amountCents: null` archives that term's
 * amount (the fee is no longer billed in that term). A change to name, audience or heading applies to every term's amount of the fee.
 */
export async function apiUpdateFee(
  id: string,
  change: Partial<Omit<NewStructuredFee, "amounts">> & { amounts?: ReadonlyArray<{ termId: string; amountCents: number | null }> },
  tenantId?: string,
): Promise<ApiFee> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await apiClient().patch("/v1/tenants/{tenantId}/finance/fees/{feeId}", {
    path: { tenantId: tid, feeId: id },
    body: {
      ...feeIdentityBody(change),
      ...(change.amounts === undefined ? {} : { amounts: change.amounts.map((a) => ({ term_id: a.termId, amount_minor: a.amountCents })) }),
    },
    tenantId: tid,
  });
  return r.fee;
}

/** Archives a fee and every amount of it: it is no longer billed. Invoices already written are not touched. */
export async function apiArchiveFee(id: string, tenantId?: string): Promise<ApiFee> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await apiClient().post("/v1/tenants/{tenantId}/finance/fees/{feeId}/archive", { path: { tenantId: tid, feeId: id }, tenantId: tid });
  return r.fee;
}

/** The learners who chose an optional fee (every page). */
export async function apiListFeeChoices(feeId: string, tenantId?: string): Promise<ApiFeeChoice[]> {
  const tid = tenantIdOrThrow(tenantId);
  return listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/finance/fees/{feeId}/choices", {
      path: { tenantId: tid, feeId },
      query: { limit: API_PAGE_LIMIT, cursor },
      tenantId: tid,
    });
    return { items: r.choices, page: r.page };
  });
}

/** The API takes at most this many learner ids (adding and removing together) in one call; the functions below send as many calls as it takes. */
export const FEE_CHOICES_PER_CALL = 500;

async function changeFeeChoices(feeId: string, which: "add" | "remove", learnerIds: readonly string[], tenantId?: string): Promise<ApiFeeChoicesChange | null> {
  const tid = tenantIdOrThrow(tenantId);
  const ids = [...new Set(learnerIds)];
  let total: ApiFeeChoicesChange | null = null;
  for (let from = 0; from < ids.length; from += FEE_CHOICES_PER_CALL) {
    const r = await apiClient().put("/v1/tenants/{tenantId}/finance/fees/{feeId}/choices", {
      path: { tenantId: tid, feeId },
      body: { [which]: ids.slice(from, from + FEE_CHOICES_PER_CALL) },
      tenantId: tid,
    });
    const part = r.fee_choices;
    total = total ? { ...part, added: total.added + part.added, removed: total.removed + part.removed } : part;
  }
  return total;
}

/** Ticks learners for an optional fee. Gives what changed (null for an empty list: nothing is sent). */
export function apiAddFeeChoices(feeId: string, learnerIds: readonly string[], tenantId?: string): Promise<ApiFeeChoicesChange | null> {
  return changeFeeChoices(feeId, "add", learnerIds, tenantId);
}

/** Un-ticks learners for an optional fee. Gives what changed (null for an empty list: nothing is sent). */
export function apiRemoveFeeChoices(feeId: string, learnerIds: readonly string[], tenantId?: string): Promise<ApiFeeChoicesChange | null> {
  return changeFeeChoices(feeId, "remove", learnerIds, tenantId);
}

/** What billing the term would do now, from the server's own planner: the invoices, totals per heading and per fee, new comers charged. Writes nothing. */
export async function apiFetchBillingPreview(termId: string, tenantId?: string): Promise<ApiBillingPreview> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await apiClient().get("/v1/tenants/{tenantId}/finance/terms/{termId}/billing-preview", { path: { tenantId: tid, termId }, tenantId: tid });
  return r.billing_preview;
}

/**
 * "Add missed fees" (migration 195): what the term's invoices are missing, from the server's own planner (the billing rules, for the learners
 * billing skips because they already have the term's invoice). `feeIds` limits it to those fees; left out, every fee that is missing
 * somewhere is listed. Writes nothing.
 */
export async function apiFetchMissedFeesPreview(termId: string, feeIds?: readonly string[], tenantId?: string): Promise<ApiMissedFeesPreview> {
  const tid = tenantIdOrThrow(tenantId);
  const ids = feeIds ? [...new Set(feeIds)] : [];
  const r = await apiClient().get("/v1/tenants/{tenantId}/finance/terms/{termId}/missed-fees-preview", {
    path: { tenantId: tid, termId },
    ...(ids.length > 0 ? { query: { fee_ids: ids.join(",") } } : {}),
    tenantId: tid,
  });
  return r.missed_fees_preview;
}

/**
 * Adds the missing lines of the chosen fees to the term's invoices (the server decides them again; no amount is sent). As long as a billing
 * run may take, and as safe to repeat: a second run finds the lines there and adds nothing.
 */
export async function apiAddMissedFees(input: { termId: string; feeIds: readonly string[] }, tenantId?: string): Promise<ApiMissedFeesRun> {
  const tid = tenantIdOrThrow(tenantId);
  const feeIds = [...new Set(input.feeIds)];
  if (feeIds.length === 0) throw new Error("Choose at least one fee to add.");
  const r = await apiClient().post("/v1/tenants/{tenantId}/finance/missed-fees-runs", {
    path: { tenantId: tid },
    body: { term_id: input.termId, fee_ids: feeIds },
    tenantId: tid,
    timeoutMs: BILL_TERM_TIMEOUT_MS,
  });
  forgetTermData();
  return r.missed_fees_run;
}

/**
 * What a term BILLED, per heading and per fee (learners and total). It is billed, not paid: a payment settles an invoice, not a line,
 * so there is no paid figure per heading or fee. A term nobody has been billed for answers zeros and empty lists.
 */
export async function apiFetchFeeStructureReport(termId: string, tenantId?: string): Promise<ApiFeeStructureReport> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await apiClient().get("/v1/tenants/{tenantId}/finance/reports/fee-structure", { path: { tenantId: tid }, query: { term_id: termId }, tenantId: tid });
  return r.fee_structure_report;
}
