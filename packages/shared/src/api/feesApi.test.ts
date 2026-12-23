import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchFeesCollection, fetchTenantCurrentTerm, recordPayment, rejectPaymentProof, searchPayableInvoices } from "../adminFees";
import { initBackend, resetBackend } from "../backend";
import { feesCapabilities } from "../capabilities";
import { billTerm, createFeeItem, deleteFeeItem, fetchBillingInputs, fetchSchoolYearGroups, fetchTermFeeItems, updateFeeItem } from "../feeStructure";
import { BASE, createFakeApi, type FakeApi, type FakeReply, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { isApiError } from "./errors";
import {
  BILL_TERM_TIMEOUT_MS, FEE_CHOICES_PER_CALL, apiAddFeeChoices, apiAddMissedFees, apiArchiveFee, apiCreateFee, apiCreateFeeCategory, apiFetchBillingPreview, apiFetchFeeStructureReport, apiFetchMissedFeesPreview,
  apiListFeeCategories, apiListFeeChoices, apiListFees, apiRemoveFeeChoices, apiUpdateFee, apiUpdateFeeCategory, feeItemFromApi, forgetTermData,
  type FeeSourceValue, type NewFeeSourceValue,
} from "./feesApi";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const YEAR = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TERM = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const C1 = "c1c1c1c1-c1c1-4c1c-8c1c-c1c1c1c1c1c1";
const L1 = "10000001-1111-4111-8111-111111111111";
const L2 = "10000002-1111-4111-8111-111111111111";
const INV1 = "20000001-1111-4111-8111-111111111111";
const INV2 = "20000002-1111-4111-8111-111111111111";
const FI1 = "30000001-1111-4111-8111-111111111111";
const PROOF1 = "40000001-1111-4111-8111-111111111111";

const stamp = { created_at: "2026-05-01T08:00:00Z", updated_at: "2026-05-01T08:00:00Z" };
const year = (o: Record<string, unknown> = {}) => ({ id: YEAR, tenantId: T, label: "2026", starts_on: "2026-01-01", ends_on: "2026-12-31", is_current: true, ...stamp, ...o });
const term = (o: Record<string, unknown> = {}) => ({ id: TERM, tenantId: T, academic_year_id: YEAR, index: 2, label: "Term 2, 2026", starts_on: "2026-05-01", ends_on: "2026-08-01", is_current: true, ...stamp, ...o });
const klass = (o: Record<string, unknown> = {}) => ({ id: C1, tenantId: T, academic_year_id: YEAR, name: "Form 2 East", form_level: 2, education_level: "secondary", pathway: null, stream: "East", class_teacher_staff_id: null, active: true, archived_at: null, ...stamp, ...o });
const learner = (o: Record<string, unknown> = {}) => ({ id: L1, tenantId: T, admission_no: "ADM-101", full_name: "Amina Otieno", gender: "female", boarding: true, date_of_birth: null, active: true, archived_at: null, ...stamp, ...o });
const membership = (learnerId: string, classId: string) => ({ id: `m-${learnerId}`, tenantId: T, learner_id: learnerId, class_id: classId, academic_year_id: YEAR, active: true, archived_at: null, ...stamp });
const feeItem = (o: Record<string, unknown> = {}) => ({ id: FI1, tenantId: T, term_id: TERM, name: "Tuition", amount_minor: 2_500_000, currency: "KES", applies_to: "all", form_level: null, active: true, archived_at: null, ...stamp, ...o });
const invoice = (o: Record<string, unknown> = {}) => ({
  id: INV1, tenantId: T, learner_id: L1, term_id: TERM, currency: "KES", due_on: "2026-05-15",
  lines_minor: 2_500_000, charges_minor: 50_000, adjustments_minor: 0, total_minor: 2_550_000, paid_minor: 1_000_000,
  balance_minor: 1_550_000, overpaid_minor: 0, unapplied_minor: 0, status: "part_paid", billing_run_id: null,
  created_at: "2026-05-01T08:00:00Z", voided_at: null, void_reason: null, ...o,
});
const proof = (o: Record<string, unknown> = {}) => ({
  id: PROOF1, tenantId: T, invoice_id: INV1, submitted_by: "u2", submitted_via: "guardian", note: "Paid via paybill",
  file: { file_name: "slip.pdf", content_type: "application/pdf", byte_size: 1024, storage_status: "metadata_only", object_available: false },
  sms_text: "SFC1234ABC Confirmed. Ksh10,000.00", txn_source: "mpesa", txn_code: "SFC1234ABC", txn_amount_minor: 1_000_000,
  currency: "KES", txn_at: "2026-05-02T09:00:00Z", txn_payee: "School", txn_payee_number: "123456", txn_account: "ADM-101",
  status: "pending", payment_id: null, reviewed_by: null, reviewed_at: null, rejection_reason: null, created_at: "2026-05-02T09:05:00Z", ...o,
});
const page = (next: string | null = null) => ({ limit: 200, next_cursor: next });
const list = (key: string, items: unknown[], next: string | null = null): FakeReply => ({ body: { [key]: items, page: page(next) } });
const refused = (code: string, status: number, message = "no") => ({ status, body: { error: { code, message } } });

let api: FakeApi;
const P = `/v1/tenants/${T}`;

function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: "u1" }));
  setApiActiveTenant(T);
  // The term's invoices are read once and kept for a few seconds (feesApi.ts): a test must not see the previous test's.
  forgetTermData();
  return api;
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetApiClient();
  resetBackend();
});

describe("feesCapabilities & mapping", () => {
  it("disables invoiceSignatures, offers proofFiles and the M-Pesa connection", () => {
    initBackend({ kind: "api", apiUrl: BASE });
    expect(feesCapabilities()).toEqual({ invoiceSignatures: false, proofFiles: true, mpesaConnection: true });
  });

  it("maps FinanceFeeItem to FeeItem", () => {
    expect(feeItemFromApi(feeItem() as never)).toEqual({
      id: FI1, tenant_id: T, term_id: TERM, name: "Tuition", amount_cents: 2_500_000, applies_to: "all", form_level: null, level: null, learner_id: null,
    });
  });

  it("keeps the learner of a fee for one learner, and none from an older API that sends no learner", () => {
    expect(feeItemFromApi(feeItem({ applies_to: "learner", learner_id: L1 }) as never)).toMatchObject({ applies_to: "learner", learner_id: L1 });
    expect(feeItemFromApi(feeItem() as never).learner_id).toBeNull();
  });

  it("reads the level a fee names as the item's level, and none as every class at that year number", () => {
    expect(feeItemFromApi(feeItem({ applies_to: "form_level", form_level: 1, education_level: "primary" }) as never)).toMatchObject({ form_level: 1, level: "primary" });
    expect(feeItemFromApi(feeItem({ applies_to: "form_level", form_level: 1, education_level: null }) as never).level).toBeNull();
    expect(feeItemFromApi(feeItem({ applies_to: "form_level", form_level: 1 }) as never).level).toBeNull(); // an older API that sends no level
  });
});

describe("fee items, year groups & billing", () => {
  it("fetches current term, school year groups, and active fee items sorted by name", async () => {
    boot({
      [`GET ${P}/academic-years`]: list("academic_years", [year()]),
      [`GET ${P}/academic-terms`]: list("terms", [term()]),
      [`GET ${P}/classes`]: list("classes", [klass()]),
      [`GET ${P}/finance/fee-items`]: list("fee_items", [feeItem({ id: "f2", name: "Uniform" }), feeItem({ id: FI1, name: "Boarding" })]),
    });

    const cur = await fetchTenantCurrentTerm(T);
    expect(cur?.name).toBe("Term 2, 2026");
    const groups = await fetchSchoolYearGroups(T);
    expect(groups.map((g) => g.key)).toEqual(["secondary:2"]);
    const items = await fetchTermFeeItems(TERM);
    expect(items.map((i) => i.name)).toEqual(["Boarding", "Uniform"]);
  });

  it("creates, updates, and archives fee items via finance endpoints", async () => {
    boot({
      [`POST ${P}/finance/fee-items`]: { status: 201, body: { fee_item: feeItem() } },
      [`PATCH ${P}/finance/fee-items/${FI1}`]: { status: 200, body: { fee_item: feeItem({ name: "Tuition 2" }) } },
      [`POST ${P}/finance/fee-items/${FI1}/archive`]: { status: 200, body: { fee_item: feeItem({ active: false }) } },
    });

    await createFeeItem({ tenantId: T, termId: TERM, name: "Tuition", amountCents: 2_500_000, appliesTo: "form_level", yearGroup: { level: "secondary", year: 2 } });
    await updateFeeItem(FI1, { name: "Tuition 2", amountCents: 2_600_000 });
    await deleteFeeItem(FI1);

    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([
      `POST ${P}/finance/fee-items`,
      `PATCH ${P}/finance/fee-items/${FI1}`,
      `POST ${P}/finance/fee-items/${FI1}/archive`,
    ]);
    expect(api.calls[0]?.body).toEqual({ term_id: TERM, name: "Tuition", amount_minor: 2_500_000, applies_to: "form_level", form_level: 2 });
    expect(api.calls[1]?.body).toEqual({ name: "Tuition 2", amount_minor: 2_600_000 });
  });

  it("fetches billing inputs and runs a billing run on the API", async () => {
    boot({
      [`GET ${P}/academic-years`]: list("academic_years", [year()]),
      [`GET ${P}/learners`]: list("learners", [learner({ id: L1 }), learner({ id: L2, boarding: false })]),
      [`GET ${P}/class-memberships`]: list("memberships", [membership(L1, C1), membership(L2, C1)]),
      [`GET ${P}/classes`]: list("classes", [klass()]),
      [`GET ${P}/finance/invoices`]: list("invoices", [invoice({ learner_id: L1 })]),
      [`POST ${P}/finance/billing-runs`]: { status: 201, body: { billing_run: { billing_run_id: "br1", created: 1, already_billed: 1, nothing_to_bill: 0, total_minor: 2_500_000 } } },
    });

    const inputs = await fetchBillingInputs(T, TERM);
    expect(inputs.students).toHaveLength(2);
    expect(inputs.invoiced.has(L1)).toBe(true);
    expect(inputs.invoiced.has(L2)).toBe(false);

    const res = await billTerm({ termId: TERM, dueOn: "2026-05-15", invoices: [] });
    expect(res).toEqual({ created: 1, totalCents: 2_500_000, alreadyBilled: 1 });
  });

  it("gives a billing run 120 s instead of the client's 30 s, and sends it once", async () => {
    boot({ [`POST ${P}/finance/billing-runs`]: { hang: true } });
    vi.useFakeTimers();
    try {
      let outcome: unknown = "pending";
      void billTerm({ termId: TERM, dueOn: "2026-05-15", invoices: [] }).then((r) => { outcome = r; }, (e) => { outcome = e; });
      await vi.advanceTimersByTimeAsync(31_000);
      expect(outcome).toBe("pending"); // the default limit has passed and the call is still waiting
      await vi.advanceTimersByTimeAsync(BILL_TERM_TIMEOUT_MS - 31_000 - 1);
      expect(outcome).toBe("pending");
      await vi.advanceTimersByTimeAsync(2);
      expect(outcome).toMatchObject({ code: "timeout" });
      expect(api.callsTo(`POST ${P}/finance/billing-runs`)).toHaveLength(1); // not retried
    } finally {
      vi.useRealTimers();
    }
    expect(BILL_TERM_TIMEOUT_MS).toBe(120_000);
  });
});

describe("collection, search, payments & proofs", () => {
  it("loads term collection with joined learner/class names, pending proofs, and overpaid invoices", async () => {
    boot({
      [`GET ${P}/academic-years`]: list("academic_years", [year()]),
      [`GET ${P}/academic-terms`]: list("terms", [term()]),
      [`GET ${P}/finance/invoices`]: list("invoices", [
        invoice(),
        invoice({ id: INV2, learner_id: L2, total_minor: 1_000_000, paid_minor: 1_000_000, balance_minor: 0, overpaid_minor: 0, unapplied_minor: 200_000, status: "paid" }),
        invoice({ id: "voided-1", learner_id: L2, status: "voided" }),
      ]),
      [`GET ${P}/finance/proofs`]: list("proofs", [proof()]),
      [`GET ${P}/learners`]: list("learners", [learner({ id: L1 }), learner({ id: L2, full_name: "Brian Kamau", admission_no: "ADM-102" })]),
      [`GET ${P}/class-memberships`]: list("memberships", [membership(L1, C1)]),
      [`GET ${P}/classes`]: list("classes", [klass()]),
    });

    const col = await fetchFeesCollection(T);
    expect(col.invoices).toHaveLength(2);
    expect(col.outstanding).toEqual([
      { id: INV1, name: "Amina Otieno", cls: "Form 2 East", billed: 2_550_000, charges: 50_000, paid: 1_000_000 },
    ]);
    expect(col.overpaid).toHaveLength(1);
    expect(col.overpaid[0]?.overpaid_cents).toBe(200_000);
    expect(col.pendingProofs).toHaveLength(1);
    expect(col.pendingProofs[0]?.studentName).toBe("Amina Otieno");
    expect(col.pendingProofs[0]?.file_path).toBeNull();
    expect(col.pendingProofs[0]?.file_name).toBe("slip.pdf");
  });

  it("degrades gracefully when a fees-only bursar gets 403 on learners/classes", async () => {
    boot({
      [`GET ${P}/academic-years`]: list("academic_years", [year()]),
      [`GET ${P}/academic-terms`]: list("terms", [term()]),
      [`GET ${P}/finance/invoices`]: list("invoices", [invoice()]),
      [`GET ${P}/finance/proofs`]: list("proofs", []),
      [`GET ${P}/learners`]: refused("forbidden", 403),
      [`GET ${P}/class-memberships`]: refused("forbidden", 403),
      [`GET ${P}/classes`]: refused("forbidden", 403),
    });

    const col = await fetchFeesCollection(T);
    expect(col.invoices).toHaveLength(1);
    expect(col.outstanding[0]?.name).toBe("Unknown learner");
  });

  it("searches payable invoices by learner name or admission number, records a payment, and rejects a proof", async () => {
    boot({
      [`GET ${P}/academic-years`]: list("academic_years", [year()]),
      [`GET ${P}/finance/invoices`]: list("invoices", [invoice()]),
      [`GET ${P}/learners`]: list("learners", [learner()]),
      [`GET ${P}/class-memberships`]: list("memberships", [membership(L1, C1)]),
      [`GET ${P}/classes`]: list("classes", [klass()]),
      [`POST ${P}/finance/payments`]: { status: 201, body: { payment: { id: "p1" }, invoice: invoice() } },
      [`POST ${P}/finance/proofs/${PROOF1}/reject`]: { status: 200, body: { proof: proof({ status: "rejected" }) } },
    });

    const matches = await searchPayableInvoices(TERM, "amina");
    expect(matches).toEqual([{ id: INV1, studentName: "Amina Otieno · ADM-101", cls: "Form 2 East", balanceCents: 1_550_000 }]);

    await recordPayment({ invoiceId: INV1, cents: 500_000, method: "mpesa", reference: "SFC1234ABC", proofId: PROOF1 });
    await rejectPaymentProof({ proofId: PROOF1, reviewerId: "u1", reason: "Code not found on statement" });

    expect(api.calls.find((c) => c.path === `${P}/finance/payments`)?.body).toEqual({
      invoice_id: INV1, amount_minor: 500_000, method: "mpesa", reference: "SFC1234ABC", proof_id: PROOF1,
    });
    expect(api.calls.find((c) => c.path === `${P}/finance/proofs/${PROOF1}/reject`)?.body).toEqual({
      reason: "Code not found on statement",
    });
  });
});

// ---------------------------------------------------------------- fee structure: categories, fees, choices, preview, report

describe("fee structure on the API", () => {
  const CAT = "50000001-1111-4111-8111-111111111111";
  const FEE = "60000001-1111-4111-8111-111111111111";
  const F = `${P}/finance`;
  const category = (o: Record<string, unknown> = {}) => ({ id: CAT, name: "Compulsory", sort_order: 10, active: true, fee_count: 2, ...stamp, ...o });
  const fee = (o: Record<string, unknown> = {}) => ({
    id: FEE, name: "School fees", category_id: CAT, category_name: "Compulsory", category_order: 10, frequency: "term", new_learners_only: false, optional: false, source: "fixed",
    applies_to: "all", form_level: null, active: true, archived_at: null, choices_count: 0, items: [{ id: FI1, term_id: TERM, amount_minor: 1_250_000 }], ...stamp, ...o,
  });
  const ids = (n: number, from = 0) => Array.from({ length: n }, (_, i) => `1${String(from + i).padStart(7, "0")}-1111-4111-8111-111111111111`);

  it("lists, creates and updates the school's categories", async () => {
    boot({
      [`GET ${F}/fee-categories`]: { body: { fee_categories: [category()] } },
      [`POST ${F}/fee-categories`]: { status: 201, body: { fee_category: category({ name: "Optional", sort_order: 20 }) } },
      [`PATCH ${F}/fee-categories/${CAT}`]: { body: { fee_category: category({ active: false }) } },
    });
    expect((await apiListFeeCategories()).map((c) => c.name)).toEqual(["Compulsory"]);
    expect((await apiCreateFeeCategory({ name: "  Optional ", sortOrder: 20 })).sort_order).toBe(20);
    await apiCreateFeeCategory({ name: "Uniform" });
    expect((await apiUpdateFeeCategory(CAT, { active: false })).active).toBe(false);
    await apiUpdateFeeCategory(CAT, { name: " Required ", sortOrder: 5 });
    expect(api.callsTo(`POST ${F}/fee-categories`).map((c) => c.body)).toEqual([{ name: "Optional", sort_order: 20 }, { name: "Uniform" }]);
    expect(api.callsTo(`PATCH ${F}/fee-categories/${CAT}`).map((c) => c.body)).toEqual([{ active: false }, { name: "Required", sort_order: 5 }]);
  });

  it("lists the fees of an academic year (active ones by default), creates one with an amount per term, changes it and archives it", async () => {
    boot({
      [`GET ${F}/fees`]: { body: { fees: [fee()] } },
      [`POST ${F}/fees`]: { status: 201, body: { fee: fee() } },
      [`PATCH ${F}/fees/${FEE}`]: { body: { fee: fee({ name: "Tuition" }) } },
      [`POST ${F}/fees/${FEE}/archive`]: { body: { fee: fee({ active: false, archived_at: "2026-06-01T00:00:00Z" }) } },
    });
    expect((await apiListFees(YEAR))[0]?.items).toEqual([{ id: FI1, term_id: TERM, amount_minor: 1_250_000 }]);
    await apiListFees(YEAR, T, false);
    expect(api.callsTo(`GET ${F}/fees`).map((c) => [c.query.get("academic_year_id"), c.query.get("active")])).toEqual([[YEAR, "true"], [YEAR, "false"]]);

    await apiCreateFee({ name: " School fees ", categoryId: CAT, frequency: "year", newLearnersOnly: false, optional: true, appliesTo: "form_level", formLevel: 4, amounts: [{ termId: TERM, amountCents: 1_250_000 }] });
    await apiCreateFee({ name: "Diary", appliesTo: "all", amounts: [] });
    await apiCreateFee({ name: "Grade 1 levy", appliesTo: "form_level", formLevel: 1, educationLevel: "primary", amounts: [{ termId: TERM, amountCents: 100_000 }] });
    await apiCreateFee({ name: "Remedial maths", frequency: "one_off", appliesTo: "learner", learnerId: L1, amounts: [{ termId: TERM, amountCents: 300_000 }] });
    expect(api.callsTo(`POST ${F}/fees`).map((c) => c.body)).toEqual([
      { name: "School fees", category_id: CAT, frequency: "year", new_learners_only: false, optional: true, applies_to: "form_level", form_level: 4, amounts: [{ term_id: TERM, amount_minor: 1_250_000 }] },
      { name: "Diary", applies_to: "all", amounts: [] },
      { name: "Grade 1 levy", applies_to: "form_level", form_level: 1, education_level: "primary", amounts: [{ term_id: TERM, amount_minor: 100_000 }] },
      { name: "Remedial maths", frequency: "one_off", applies_to: "learner", learner_id: L1, amounts: [{ term_id: TERM, amount_minor: 300_000 }] },
    ]);

    expect((await apiUpdateFee(FEE, { name: "Tuition" })).name).toBe("Tuition");
    await apiUpdateFee(FEE, { categoryId: null, amounts: [{ termId: TERM, amountCents: 1_300_000 }, { termId: "t2", amountCents: null }] });
    await apiUpdateFee(FEE, { appliesTo: "form_level", formLevel: 2, educationLevel: "pre_primary" });
    await apiUpdateFee(FEE, { educationLevel: null });
    await apiUpdateFee(FEE, { appliesTo: "learner", learnerId: L2 });
    await apiUpdateFee(FEE, { appliesTo: "all", learnerId: null });
    expect(api.callsTo(`PATCH ${F}/fees/${FEE}`).map((c) => c.body)).toEqual([
      { name: "Tuition" },
      { category_id: null, amounts: [{ term_id: TERM, amount_minor: 1_300_000 }, { term_id: "t2", amount_minor: null }] },
      { applies_to: "form_level", form_level: 2, education_level: "pre_primary" },
      { education_level: null },
      { applies_to: "learner", learner_id: L2 },
      { applies_to: "all", learner_id: null },
    ]);
    expect((await apiArchiveFee(FEE)).active).toBe(false);
  });

  it("reads every page of the learners who chose a fee", async () => {
    const choice = (n: number) => ({ learner_id: `l${n}`, admission_no: `${n}`, full_name: `Learner ${n}`, created_at: "2026-05-01T00:00:00Z" });
    boot({
      [`GET ${F}/fees/${FEE}/choices`]: (call) => (call.query.get("cursor") ? list("choices", [choice(3)]) : list("choices", [choice(1), choice(2)], "next-page")),
    });
    expect((await apiListFeeChoices(FEE)).map((c) => c.admission_no)).toEqual(["1", "2", "3"]);
    expect(api.callsTo(`GET ${F}/fees/${FEE}/choices`).map((c) => c.query.get("cursor"))).toEqual([null, "next-page"]);
  });

  it("adds and removes choices in calls of at most 500 learners, without repeats, and sends nothing for nobody", async () => {
    boot({
      [`PUT ${F}/fees/${FEE}/choices`]: (call) => {
        const b = call.body as { add?: string[]; remove?: string[] };
        return { body: { fee_choices: { fee_id: FEE, added: b.add?.length ?? 0, removed: b.remove?.length ?? 0, choices_count: 9 } } };
      },
    });
    const many = ids(1_201);
    const out = await apiAddFeeChoices(FEE, [...many, many[0]!]);
    expect(out).toEqual({ fee_id: FEE, added: 1_201, removed: 0, choices_count: 9 });
    const sent = api.callsTo(`PUT ${F}/fees/${FEE}/choices`).map((c) => (c.body as { add: string[] }).add.length);
    expect(sent).toEqual([FEE_CHOICES_PER_CALL, FEE_CHOICES_PER_CALL, 201]);

    const calls = api.callsTo(`PUT ${F}/fees/${FEE}/choices`).length;
    expect(await apiRemoveFeeChoices(FEE, ids(2))).toEqual({ fee_id: FEE, added: 0, removed: 2, choices_count: 9 });
    expect(api.callsTo(`PUT ${F}/fees/${FEE}/choices`)[calls]!.body).toEqual({ remove: ids(2) });
    expect(await apiAddFeeChoices(FEE, [])).toBeNull();
    expect(api.callsTo(`PUT ${F}/fees/${FEE}/choices`)).toHaveLength(calls + 1);
  });

  it("reads the billing preview of a term and the billed-per-fee report, and returns the inner objects", async () => {
    const preview = { term_id: TERM, academic_year_id: YEAR, would_create: 2, already_billed: 0, nothing_to_bill: 0, total_minor: 3_300_000, new_comers_charged: 1, by_category: [], by_fee: [], problems: [] };
    const report = { term_id: TERM, academic_year_id: YEAR, learners_billed: 2, total_minor: 3_300_000, by_category: [{ category_name: null, category_order: 0, learners: 2, total_minor: 3_300_000 }], by_fee: [] };
    boot({
      [`GET ${F}/terms/${TERM}/billing-preview`]: { body: { billing_preview: preview } },
      [`GET ${F}/reports/fee-structure`]: { body: { fee_structure_report: report } },
    });
    expect(await apiFetchBillingPreview(TERM)).toEqual(preview);
    expect(await apiFetchFeeStructureReport(TERM)).toEqual(report);
    expect(api.callsTo(`GET ${F}/reports/fee-structure`)[0]!.query.get("term_id")).toBe(TERM);
  });

  it("reads the missed-fees preview (every fee, or only the chosen ones) and sends the run with the fee ids only", async () => {
    const FEE2 = "50000002-1111-4111-8111-111111111111";
    const preview = {
      term_id: TERM, academic_year_id: YEAR, invoices: 1, lines: 1, total_minor: 150_000, paid_invoices: 1, new_comers_charged: 0, not_billed: 0,
      by_fee: [], learners: [], learners_cut: false, same_name: [], same_name_count: 0, problems: [],
    };
    const run = { missed_fees_run_id: "60000001-1111-4111-8111-111111111111", invoices_changed: 1, lines_added: 1, total_minor: 150_000, paid_invoices_changed: 1, same_name_skipped: 0 };
    boot({
      [`GET ${F}/terms/${TERM}/missed-fees-preview`]: { body: { missed_fees_preview: preview } },
      [`POST ${F}/missed-fees-runs`]: { status: 201, body: { missed_fees_run: run } },
    });
    expect(await apiFetchMissedFeesPreview(TERM)).toEqual(preview);
    expect(api.callsTo(`GET ${F}/terms/${TERM}/missed-fees-preview`)[0]!.query.has("fee_ids")).toBe(false);
    await apiFetchMissedFeesPreview(TERM, [FEE, FEE2, FEE]);
    expect(api.callsTo(`GET ${F}/terms/${TERM}/missed-fees-preview`)[1]!.query.get("fee_ids")).toBe(`${FEE},${FEE2}`);
    expect(await apiAddMissedFees({ termId: TERM, feeIds: [FEE, FEE] })).toEqual(run);
    expect(api.callsTo(`POST ${F}/missed-fees-runs`)[0]!.body).toEqual({ term_id: TERM, fee_ids: [FEE] });
    await expect(apiAddMissedFees({ termId: TERM, feeIds: [] })).rejects.toThrow(/at least one fee/);
    expect(api.callsTo(`POST ${F}/missed-fees-runs`)).toHaveLength(1);
  });

  it("throws the API's refusal as it is, and needs a school", async () => {
    boot({
      [`GET ${F}/fee-categories`]: refused("forbidden", 403, "You need the Fees area"),
      [`POST ${F}/fees`]: refused("validation_error", 400, "name, applies_to and amounts are required"),
    });
    await expect(apiListFeeCategories()).rejects.toSatisfy((e) => isApiError(e) && e.code === "forbidden" && e.status === 403);
    await expect(apiCreateFee({ name: "x", appliesTo: "all", amounts: [] })).rejects.toMatchObject({ code: "validation_error" });
    setApiActiveTenant(null);
    await expect(apiListFees(YEAR)).rejects.toThrow("No active school selected.");
  });
});

describe("fee source: activity fees on the API (migration 185)", () => {
  const FEE = "60000001-1111-4111-8111-111111111111";
  const F = `${P}/finance`;
  const fee = (o: Record<string, unknown> = {}) => ({
    id: FEE, name: "Activity fee", category_id: null, category_name: null, category_order: null, frequency: "term", new_learners_only: false, optional: false, source: "activity",
    applies_to: "all", form_level: null, active: true, archived_at: null, choices_count: 0, items: [{ id: FI1, term_id: TERM, amount_minor: 150_000 }], ...stamp, ...o,
  });

  it("sends the source only when it is named, on create and on update, and reads it back", async () => {
    boot({
      [`POST ${F}/fees`]: { status: 201, body: { fee: fee() } },
      [`PATCH ${F}/fees/${FEE}`]: { body: { fee: fee({ name: "Clubs" }) } },
    });
    const created = await apiCreateFee({ name: " Activity fee ", appliesTo: "all", source: "activity", amounts: [{ termId: TERM, amountCents: 150_000 }] });
    expect(created.source).toBe("activity");
    await apiCreateFee({ name: "Diary", appliesTo: "all", amounts: [] });
    await apiUpdateFee(FEE, { name: "Clubs", source: "activity" });
    await apiUpdateFee(FEE, { name: "Clubs" });
    expect(api.callsTo(`POST ${F}/fees`).map((c) => c.body)).toEqual([
      { name: "Activity fee", applies_to: "all", source: "activity", amounts: [{ term_id: TERM, amount_minor: 150_000 }] },
      { name: "Diary", applies_to: "all", amounts: [] },
    ]);
    expect(api.callsTo(`PATCH ${F}/fees/${FEE}`).map((c) => c.body)).toEqual([{ name: "Clubs", source: "activity" }, { name: "Clubs" }]);
  });

  it("passes the API's refusal of a changed source, or an optional activity fee, as it is", async () => {
    boot({
      [`PATCH ${F}/fees/${FEE}`]: { status: 400, body: { error: { code: "validation_error", message: "A fee's source cannot be changed" } } },
      [`POST ${F}/fees`]: { status: 400, body: { error: { code: "validation_error", message: "Only a fixed fee can be optional" } } },
    });
    await expect(apiUpdateFee(FEE, { source: "fixed" })).rejects.toMatchObject({ code: "validation_error", message: "A fee's source cannot be changed" });
    await expect(apiCreateFee({ name: "x", appliesTo: "all", optional: true, source: "activity", amounts: [] })).rejects.toMatchObject({ message: "Only a fixed fee can be optional" });
  });

  it("the source types are the API's own: a request may name what the create request accepts, a read may be any kind", () => {
    const requestable: NewFeeSourceValue[] = ["fixed", "activity"];
    const readable: FeeSourceValue[] = ["fixed", "transport", "activity"];
    expect(requestable.every((s) => readable.includes(s))).toBe(true);
  });
});
