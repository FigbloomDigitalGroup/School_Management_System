import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend, resetBackend } from "../backend";
import { voidFeeCharge } from "../feeCharges";
import { BASE, createFakeApi, type FakeApi, type FakeReply, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import {
  apiAddInvoiceCharge, apiChangeInvoiceLineAmount, apiChangeInvoiceTotal, apiFetchInvoiceDetail, apiInvoiceRights, apiSetInvoiceDueDate, apiVoidInvoice, invoiceReasonProblem,
  isCalendarDay,
} from "./invoiceActionsApi";
import { forgetPermissionCodes } from "./sessionApi";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const TERM = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const L1 = "10000001-1111-4111-8111-111111111111";
const INV = "20000001-1111-4111-8111-111111111111";
const CH = "90000001-1111-4111-8111-111111111111";
const LN = "30000001-1111-4111-8111-111111111111";

const page = () => ({ limit: 200, next_cursor: null });
const refused = (code: string, status: number, message = "no") => ({ status, body: { error: { code, message } } });
const invoice = (o: Record<string, unknown> = {}) => ({
  id: INV, tenantId: T, learner_id: L1, term_id: TERM, currency: "KES", due_on: "2026-09-15",
  lines_minor: 2_500_000, charges_minor: 0, adjustments_minor: 0, total_minor: 2_500_000, paid_minor: 0,
  balance_minor: 2_500_000, overpaid_minor: 0, unapplied_minor: 0, status: "unpaid", billing_run_id: null,
  created_at: "2026-09-01T08:00:00Z", voided_at: null, void_reason: null, ...o,
});
const permissions = (items: string[]): FakeReply => ({
  body: { role: "school_admin", tenantId: T, mayAdminister: true, isOrgAdminForTenant: false, isSuperAdmin: false, delegatedPermissions: [], actingVia: "membership", items, page: page() },
});

let api: FakeApi;
const P = `/v1/tenants/${T}/finance/invoices/${INV}`;

function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  forgetPermissionCodes();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: "u1" }));
  setApiActiveTenant(T);
  return api;
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetApiClient();
  resetBackend();
});

describe("apiInvoiceRights", () => {
  it("lets the due date change on the Fees write permission and everything else on the administer permission", async () => {
    boot({ ["GET /v1/rbac/permissions"]: permissions(["resource.finance.read", "resource.finance.write"]) });
    expect(await apiInvoiceRights(T)).toEqual({ changeDueDate: true, administer: false });

    boot({ ["GET /v1/rbac/permissions"]: permissions(["resource.finance.read", "resource.finance.administer"]) });
    expect(await apiInvoiceRights(T)).toEqual({ changeDueDate: false, administer: true });

    boot({ ["GET /v1/rbac/permissions"]: permissions(["resource.finance.read", "resource.finance.write", "resource.finance.administer"]) });
    expect(await apiInvoiceRights(T)).toEqual({ changeDueDate: true, administer: true });

    boot({ ["GET /v1/rbac/permissions"]: permissions(["resource.finance.read"]) });
    expect(await apiInvoiceRights(T)).toEqual({ changeDueDate: false, administer: false });
  });

  it("gives no rights to a person the API refuses the permission list, and passes any other failure on", async () => {
    boot({ ["GET /v1/rbac/permissions"]: refused("forbidden", 403) });
    expect(await apiInvoiceRights(T)).toEqual({ changeDueDate: false, administer: false });

    boot({ ["GET /v1/rbac/permissions"]: refused("internal_error", 500, "boom") });
    await expect(apiInvoiceRights(T)).rejects.toThrow();
  });
});

describe("apiFetchInvoiceDetail", () => {
  it("reads the invoice with its lines, charges and adjustments", async () => {
    const detail = { invoice: invoice(), lines: [], charges: [], adjustments: [] };
    boot({ [`GET ${P}`]: { body: detail } });
    expect(await apiFetchInvoiceDetail(T, INV)).toEqual(detail);
  });
});

describe("isCalendarDay and invoiceReasonProblem", () => {
  it("accepts a real day written YYYY-MM-DD and nothing else", () => {
    expect(isCalendarDay("2026-09-15")).toBe(true);
    expect(isCalendarDay("2028-02-29")).toBe(true);
    expect(isCalendarDay("2026-02-29")).toBe(false);
    expect(isCalendarDay("2026-13-01")).toBe(false);
    expect(isCalendarDay("15/09/2026")).toBe(false);
    expect(isCalendarDay("")).toBe(false);
  });

  it("wants a reason of 3 to 300 characters once trimmed", () => {
    expect(invoiceReasonProblem("  ok ", "the total is being changed")).toContain("at least 3");
    expect(invoiceReasonProblem("x".repeat(301), "the total is being changed")).toContain("at most 300");
    expect(invoiceReasonProblem("  Bursary  ", "the total is being changed")).toBeNull();
  });
});

describe("apiSetInvoiceDueDate", () => {
  const route = `PUT ${P}/due-date`;

  it("sends the new day and gives the invoice back", async () => {
    boot({ [route]: { body: { invoice: invoice({ due_on: "2026-10-01" }) } } });
    const out = await apiSetInvoiceDueDate(T, INV, "2026-10-01");
    expect(out.due_on).toBe("2026-10-01");
    expect(api.callsTo(route)[0]?.body).toEqual({ due_on: "2026-10-01" });
  });

  it("refuses something that is not a day before asking the API", async () => {
    boot({ [route]: { body: { invoice: invoice() } } });
    await expect(apiSetInvoiceDueDate(T, INV, "")).rejects.toThrow("Choose the date");
    await expect(apiSetInvoiceDueDate(T, INV, "2026-02-30")).rejects.toThrow("Choose the date");
    expect(api.calls).toHaveLength(0);
  });

  it("says in words when the invoice is voided or the person may not change it", async () => {
    boot({ [route]: refused("conflict", 409, "A voided invoice cannot change") });
    await expect(apiSetInvoiceDueDate(T, INV, "2026-10-01")).rejects.toThrow("has been voided");

    boot({ [route]: refused("forbidden", 403, "Missing permission") });
    await expect(apiSetInvoiceDueDate(T, INV, "2026-10-01")).rejects.toThrow("don't have permission");

    boot({ [route]: refused("not_found", 404, "Invoice not found") });
    await expect(apiSetInvoiceDueDate(T, INV, "2026-10-01")).rejects.toThrow("could not be found");
  });
});

describe("apiAddInvoiceCharge", () => {
  const route = `POST ${P}/charges`;

  it("sends the amount and the reason, never a hand-out, with the idempotency key it was given", async () => {
    boot({ [route]: { body: { invoice: invoice({ charges_minor: 50_000, total_minor: 2_550_000 }) } } });
    const out = await apiAddInvoiceCharge(T, INV, { amountCents: 50_000, reason: "  School trip  ", idempotencyKey: "key-12345678" });
    expect(out.total_minor).toBe(2_550_000);
    const call = api.callsTo(route)[0]!;
    expect(call.body).toEqual({ amount_minor: 50_000, reason: "School trip" });
    expect(call.headers["idempotency-key"]).toBe("key-12345678");
  });

  it("makes a key when none is given", async () => {
    boot({ [route]: { body: { invoice: invoice() } } });
    await apiAddInvoiceCharge(T, INV, { amountCents: 100, reason: "Diary" });
    expect(api.callsTo(route)[0]?.headers["idempotency-key"]).toMatch(/^[A-Za-z0-9._:-]{8,128}$/);
  });

  it("refuses an amount that is not whole shillings, or no reason, before asking the API", async () => {
    boot({ [route]: { body: { invoice: invoice() } } });
    await expect(apiAddInvoiceCharge(T, INV, { amountCents: 0, reason: "Trip" })).rejects.toThrow("whole shillings");
    await expect(apiAddInvoiceCharge(T, INV, { amountCents: -100, reason: "Trip" })).rejects.toThrow("whole shillings");
    await expect(apiAddInvoiceCharge(T, INV, { amountCents: 150, reason: "Trip" })).rejects.toThrow("whole shillings");
    await expect(apiAddInvoiceCharge(T, INV, { amountCents: 100, reason: "   " })).rejects.toThrow("what the charge is for");
    await expect(apiAddInvoiceCharge(T, INV, { amountCents: 100, reason: "x".repeat(201) })).rejects.toThrow("at most 200");
    expect(api.calls).toHaveLength(0);
  });

  it("says in words why the API refused: not the current term, voided, not allowed", async () => {
    boot({ [route]: refused("conflict", 409, "Charges are added to the learner's current-term invoice only") });
    await expect(apiAddInvoiceCharge(T, INV, { amountCents: 100, reason: "Trip" })).rejects.toThrow("current term's invoice");

    boot({ [route]: refused("conflict", 409, "A voided invoice cannot change") });
    await expect(apiAddInvoiceCharge(T, INV, { amountCents: 100, reason: "Trip" })).rejects.toThrow("has been voided");

    boot({ [route]: refused("forbidden", 403, "Missing permission") });
    await expect(apiAddInvoiceCharge(T, INV, { amountCents: 100, reason: "Trip" })).rejects.toThrow("don't have permission");

    boot({ [route]: refused("idempotency_key_reused", 422, "x") });
    await expect(apiAddInvoiceCharge(T, INV, { amountCents: 100, reason: "Trip" })).rejects.toThrow("start again");
  });
});

describe("voidFeeCharge with an idempotency key", () => {
  const route = `POST ${P}/charges/${CH}/void`;

  it("sends the key when one is given, and none otherwise", async () => {
    boot({ [route]: { body: { invoice: invoice() } } });
    await voidFeeCharge(CH, "Charged twice", INV, "cancel-key-123");
    expect(api.callsTo(route)[0]?.headers["idempotency-key"]).toBe("cancel-key-123");
    await voidFeeCharge(CH, "Charged twice", INV);
    expect(api.callsTo(route)[1]?.headers["idempotency-key"]).toBeUndefined();
    expect(api.callsTo(route)[1]?.body).toEqual({ reason: "Charged twice" });
  });
});

describe("apiChangeInvoiceTotal", () => {
  const route = `POST ${P}/adjustments`;

  it("sends the total that was seen, the new total and the reason, with the key", async () => {
    boot({ [route]: { body: { invoice: invoice({ total_minor: 2_000_000 }) } } });
    const out = await apiChangeInvoiceTotal(T, INV, { expectedTotalCents: 2_500_000, newTotalCents: 2_000_000, reason: " Bursary granted ", idempotencyKey: "adjust-key-1" });
    expect(out.total_minor).toBe(2_000_000);
    const call = api.callsTo(route)[0]!;
    expect(call.body).toEqual({ expected_total_minor: 2_500_000, new_total_minor: 2_000_000, reason: "Bursary granted" });
    expect(call.headers["idempotency-key"]).toBe("adjust-key-1");
  });

  it("refuses a new total that is not whole shillings, or a short reason, before asking the API", async () => {
    boot({ [route]: { body: { invoice: invoice() } } });
    await expect(apiChangeInvoiceTotal(T, INV, { expectedTotalCents: 2_500_000, newTotalCents: 2_000_050, reason: "Bursary" })).rejects.toThrow("whole shillings");
    await expect(apiChangeInvoiceTotal(T, INV, { expectedTotalCents: 2_500_000, newTotalCents: -100, reason: "Bursary" })).rejects.toThrow("whole shillings");
    await expect(apiChangeInvoiceTotal(T, INV, { expectedTotalCents: 2_500_000, newTotalCents: 2_000_000, reason: "ab" })).rejects.toThrow("at least 3");
    expect(api.calls).toHaveLength(0);
  });

  it("allows a total of nothing (a full waiver)", async () => {
    boot({ [route]: { body: { invoice: invoice({ total_minor: 0 }) } } });
    await apiChangeInvoiceTotal(T, INV, { expectedTotalCents: 2_500_000, newTotalCents: 0, reason: "Full bursary" });
    expect((api.callsTo(route)[0]?.body as { new_total_minor: number }).new_total_minor).toBe(0);
  });

  it("says in words when the total changed meanwhile, or the new total is too low or the same", async () => {
    const input = { expectedTotalCents: 2_500_000, newTotalCents: 2_000_000, reason: "Bursary" };
    boot({ [route]: refused("conflict", 409, "The invoice total changed meanwhile") });
    await expect(apiChangeInvoiceTotal(T, INV, input)).rejects.toThrow("total changed while this window was open");

    boot({ [route]: refused("validation_error", 400, "The new total cannot be less than what is already paid") });
    await expect(apiChangeInvoiceTotal(T, INV, input)).rejects.toThrow("less than what the family has already paid");

    boot({ [route]: refused("validation_error", 400, "The new total cannot be less than the live charges") });
    await expect(apiChangeInvoiceTotal(T, INV, input)).rejects.toThrow("Cancel a charge first");

    boot({ [route]: refused("validation_error", 400, "The new total is the same as the current total") });
    await expect(apiChangeInvoiceTotal(T, INV, input)).rejects.toThrow("total already");
  });
});

describe("apiChangeInvoiceLineAmount", () => {
  const route = `POST ${P}/lines/${LN}/amount`;

  it("sends the amount that was seen and the new amount, no reason, with the key", async () => {
    boot({ [route]: { body: { invoice: invoice({ lines_minor: 2_300_000, total_minor: 2_300_000 }) } } });
    const out = await apiChangeInvoiceLineAmount(T, INV, LN, { expectedAmountCents: 2_500_000, newAmountCents: 2_300_000, idempotencyKey: "line-key-1" });
    expect(out.total_minor).toBe(2_300_000);
    const call = api.callsTo(route)[0]!;
    expect(call.body).toEqual({ expected_amount_minor: 2_500_000, amount_minor: 2_300_000 });
    expect(call.headers["idempotency-key"]).toBe("line-key-1");
  });

  it("makes a key when none is given", async () => {
    boot({ [route]: { body: { invoice: invoice() } } });
    await apiChangeInvoiceLineAmount(T, INV, LN, { expectedAmountCents: 2_500_000, newAmountCents: 2_600_000 });
    expect(api.callsTo(route)[0]!.headers["idempotency-key"]).toBeTruthy();
  });

  it("refuses an amount that is not whole shillings above 0, or the same amount, before asking the API", async () => {
    boot({ [route]: { body: { invoice: invoice() } } });
    for (const newAmountCents of [2_300_050, 0, -100, 1.5, 100_000_000_100]) {
      await expect(apiChangeInvoiceLineAmount(T, INV, LN, { expectedAmountCents: 2_500_000, newAmountCents })).rejects.toThrow("whole shillings, above 0");
    }
    await expect(apiChangeInvoiceLineAmount(T, INV, LN, { expectedAmountCents: 2_500_000, newAmountCents: 2_500_000 })).rejects.toThrow("amount already");
    expect(api.calls).toHaveLength(0);
  });

  it("says in words why the API refused", async () => {
    const input = { expectedAmountCents: 2_500_000, newAmountCents: 2_000_000 };
    const said = async (code: string, status: number, message: string, words: string) => {
      boot({ [route]: refused(code, status, message) });
      await expect(apiChangeInvoiceLineAmount(T, INV, LN, input)).rejects.toThrow(words);
    };
    await said("conflict", 409, "The fee's amount changed meanwhile", "Someone changed this fee's amount");
    await said("conflict", 409, "This fee was taken off the invoice, so its amount cannot change", "taken off the invoice");
    await said("conflict", 409, "A voided invoice cannot change", "has been voided");
    await said("validation_error", 400, "The new amount would leave the invoice below what is already paid", "less than what the family has already paid");
    await said("validation_error", 400, "The new amount would leave the invoice below the live charges", "less than the charges on it");
    await said("validation_error", 400, "The new amount would leave the invoice below what is paid or charged", "less than what is paid or charged");
    await said("validation_error", 400, "The new amount is the same as the current amount", "amount already");
    await said("forbidden", 403, "no", "don't have permission");
  });
});

describe("apiVoidInvoice", () => {
  const route = `POST ${P}/void`;

  it("voids with the reason trimmed and a key", async () => {
    boot({ [route]: { body: { invoice: invoice({ status: "voided", voided_at: "2026-09-02T08:00:00Z", void_reason: "Billed twice" }) } } });
    const out = await apiVoidInvoice(T, INV, { reason: "  Billed twice ", idempotencyKey: "void-key-123" });
    expect(out.status).toBe("voided");
    const call = api.callsTo(route)[0]!;
    expect(call.body).toEqual({ reason: "Billed twice" });
    expect(call.headers["idempotency-key"]).toBe("void-key-123");
  });

  it("refuses a short or long reason before asking the API", async () => {
    boot({ [route]: { body: { invoice: invoice() } } });
    await expect(apiVoidInvoice(T, INV, { reason: "no" })).rejects.toThrow("at least 3");
    await expect(apiVoidInvoice(T, INV, { reason: "x".repeat(301) })).rejects.toThrow("at most 300");
    expect(api.calls).toHaveLength(0);
  });

  it("says in words when the invoice has a payment, a charge or a proof, or was already voided", async () => {
    boot({ [route]: refused("conflict", 409, "An invoice with payments, live charges or payment proofs cannot be voided") });
    await expect(apiVoidInvoice(T, INV, { reason: "Billed twice" })).rejects.toThrow("payment, a charge on it or a payment proof");

    boot({ [route]: refused("conflict", 409, "This invoice is already voided") });
    await expect(apiVoidInvoice(T, INV, { reason: "Billed twice" })).rejects.toThrow("already voided");
  });
});
