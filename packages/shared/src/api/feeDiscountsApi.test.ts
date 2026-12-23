import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend, resetBackend } from "../backend";
import { BASE, createFakeApi, type FakeApi, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { apiDiscountReport, apiGiveInvoiceDiscount } from "./feeDiscountsApi";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const TERM = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const L1 = "10000001-1111-4111-8111-111111111111";
const INV = "20000001-1111-4111-8111-111111111111";

const refused = (code: string, status: number, message = "no") => ({ status, body: { error: { code, message } } });
const invoice = (o: Record<string, unknown> = {}) => ({
  id: INV, tenantId: T, learner_id: L1, term_id: TERM, currency: "KES", due_on: "2026-09-15",
  lines_minor: 1_650_000, charges_minor: 0, adjustments_minor: -165_000, total_minor: 1_485_000, paid_minor: 0,
  balance_minor: 1_485_000, overpaid_minor: 0, unapplied_minor: 0, status: "unpaid", billing_run_id: null,
  created_at: "2026-09-01T08:00:00Z", voided_at: null, void_reason: null, ...o,
});

let api: FakeApi;
const ROUTE = `POST /v1/tenants/${T}/finance/invoices/${INV}/discounts`;

function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: "u1" }));
  setApiActiveTenant(T);
  return api;
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetApiClient();
  resetBackend();
});

describe("apiGiveInvoiceDiscount", () => {
  it("sends the total that was seen, the percentage or the amount, and the reason, with the key", async () => {
    boot({ [ROUTE]: { body: { invoice: invoice() } } });
    expect((await apiGiveInvoiceDiscount(T, INV, { expectedTotalCents: 1_650_000, given: { percent: 10 }, reason: " Sibling discount ", idempotencyKey: "disc-1" })).total_minor).toBe(1_485_000);
    await apiGiveInvoiceDiscount(T, INV, { expectedTotalCents: 1_650_000, given: { amountCents: 100_000 }, reason: "Staff child" });
    const calls = api.callsTo(ROUTE);
    expect(calls.map((c) => c.body)).toEqual([
      { expected_total_minor: 1_650_000, percent: 10, reason: "Sibling discount" },
      { expected_total_minor: 1_650_000, amount_minor: 100_000, reason: "Staff child" },
    ]);
    expect(calls[0]!.headers["idempotency-key"]).toBe("disc-1");
    expect(calls[1]!.headers["idempotency-key"]).toBeTruthy();
  });

  it("refuses an amount that is not whole shillings, a percentage out of range, or a short reason, before asking the API", async () => {
    boot({ [ROUTE]: { body: { invoice: invoice() } } });
    await expect(apiGiveInvoiceDiscount(T, INV, { expectedTotalCents: 1_650_000, given: { amountCents: 100_050 }, reason: "Sibling" })).rejects.toThrow("whole shillings");
    await expect(apiGiveInvoiceDiscount(T, INV, { expectedTotalCents: 1_650_000, given: { amountCents: 0 }, reason: "Sibling" })).rejects.toThrow("whole shillings");
    await expect(apiGiveInvoiceDiscount(T, INV, { expectedTotalCents: 1_650_000, given: { percent: 0 }, reason: "Sibling" })).rejects.toThrow("above 0");
    await expect(apiGiveInvoiceDiscount(T, INV, { expectedTotalCents: 1_650_000, given: { percent: 101 }, reason: "Sibling" })).rejects.toThrow("at most 100");
    await expect(apiGiveInvoiceDiscount(T, INV, { expectedTotalCents: 1_650_000, given: { percent: 10 }, reason: "ab" })).rejects.toThrow("at least 3");
    expect(api.calls).toHaveLength(0);
  });

  it("says in words why the API refused", async () => {
    const input = { expectedTotalCents: 1_650_000, given: { percent: 10 }, reason: "Sibling discount" };
    const cases: Array<[ReturnType<typeof refused>, string]> = [
      [refused("validation_error", 400, "The discounts on this invoice would come to more than its fees"), "more than its fees"],
      [refused("validation_error", 400, "After the discount the total would be less than what is already paid"), "already paid"],
      [refused("validation_error", 400, "This invoice has no fees to discount"), "no fees on it"],
      [refused("conflict", 409, "The invoice total changed meanwhile"), "total changed while this window was open"],
      [refused("conflict", 409, "A voided invoice cannot change"), "has been voided"],
      [refused("forbidden", 403, "Forbidden"), "don't have permission"],
    ];
    for (const [reply, said] of cases) {
      boot({ [ROUTE]: reply });
      await expect(apiGiveInvoiceDiscount(T, INV, input)).rejects.toThrow(said);
    }
  });
});

describe("apiDiscountReport", () => {
  it("asks for the term's discounts and gives the report back", async () => {
    const report = { term_id: TERM, academic_year_id: "y", discounts: [], totals: { discounts: 0, learners: 0, discount_minor: 0 }, voided_left_out: 0 };
    boot({ [`GET /v1/tenants/${T}/finance/reports/discounts`]: { body: { discount_report: report } } });
    expect(await apiDiscountReport(T, TERM)).toEqual(report);
    expect(api.callsTo(`GET /v1/tenants/${T}/finance/reports/discounts`)[0]!.query.get("term_id")).toBe(TERM);
  });
});
