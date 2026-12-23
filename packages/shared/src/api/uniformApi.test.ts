import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend, resetBackend } from "../backend";
import { BASE, createFakeApi, type FakeApi, type FakeReply, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { isApiError } from "./errors";
import { createMemoryTokenStore } from "./tokenStore";
import {
  apiBillUniformOrders, apiCancelUniformOrder, apiCreateUniformItem, apiFetchInvoiceForSale, apiFetchUniformReport, apiListUniformItems, apiListUniformOrders, apiListUniformSales,
  apiPutUniformOrders, apiSellUniform, apiUpdateUniformItem, apiVoidUniformSale,
  uniformOrderProblem, uniformRefusalText, uniformSaleProblem,
} from "./uniformApi";

const T = "11111111-1111-4111-8111-111111111111";
const L1 = "10000001-1111-4111-8111-111111111111";
const INV1 = "20000001-1111-4111-8111-111111111111";
const TERM = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const IT1 = "70000001-1111-4111-8111-111111111111";
const IT2 = "70000002-1111-4111-8111-111111111111";
const SALE1 = "80000001-1111-4111-8111-111111111111";
const BATCH = "90000001-1111-4111-8111-111111111111";

const stamp = { created_at: "2026-05-01T08:00:00Z", updated_at: "2026-05-01T08:00:00Z" };
const page = (next: string | null = null) => ({ limit: 200, next_cursor: next });
const refused = (code: string, status: number, message = "no"): FakeReply => ({ status, body: { error: { code, message } } });

const item = (o: Record<string, unknown> = {}) => ({
  id: IT1, name: "Track suit", size_label: "32-34", price_minor: 280_000, applies_to: "all", form_level: null, active: true, ...stamp, ...o,
});
const sale = (o: Record<string, unknown> = {}) => ({
  id: SALE1, batch_id: BATCH, learner_id: L1, admission_no: "ADM-101", learner_name: "Amina Otieno", invoice_id: INV1, term_id: TERM,
  uniform_item_id: IT1, item_name: "Track suit", size_label: "32-34", quantity: 1, unit_minor: 280_000, total_minor: 280_000, charge_id: "c1",
  sold_by: "u1", created_at: "2026-05-02T08:00:00Z", voided_at: null, void_reason: null, ...o,
});
const invoice = (o: Record<string, unknown> = {}) => ({
  id: INV1, tenantId: T, learner_id: L1, term_id: TERM, currency: "KES", due_on: "2026-05-15", lines_minor: 1_650_000, charges_minor: 280_000,
  adjustments_minor: 0, total_minor: 1_930_000, paid_minor: 0, balance_minor: 1_930_000, overpaid_minor: 0, unapplied_minor: 0, status: "unpaid",
  billing_run_id: null, created_at: "2026-05-01T08:00:00Z", voided_at: null, void_reason: null, ...o,
});

let api: FakeApi;
const F = `/v1/tenants/${T}/finance`;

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

describe("the uniform price list on the API", () => {
  it("lists the items, all of them or only the active or the deactivated ones", async () => {
    boot({ [`GET ${F}/uniform/items`]: { body: { uniform_items: [item(), item({ id: IT2, name: "Fleece jacket", size_label: null, price_minor: 200_000 })] } } });
    expect((await apiListUniformItems()).map((i) => i.name)).toEqual(["Track suit", "Fleece jacket"]);
    await apiListUniformItems({ active: true });
    await apiListUniformItems({ active: false });
    expect(api.callsTo(`GET ${F}/uniform/items`).map((c) => c.query.get("active"))).toEqual([null, "true", "false"]);
  });

  it("asks for only what one learner may be sold when a learner is named (the Sell uniform window)", async () => {
    boot({ [`GET ${F}/uniform/items`]: { body: { uniform_items: [item()] } } });
    await apiListUniformItems({ active: true, learnerId: L1 });
    await apiListUniformItems({ learnerId: L1 });
    expect(api.callsTo(`GET ${F}/uniform/items`).map((c) => [c.query.get("active"), c.query.get("learner_id")])).toEqual([["true", L1], [null, L1]]);
  });

  it("creates an item with the name and size trimmed, a blank size as none, and the price in cents", async () => {
    boot({ [`POST ${F}/uniform/items`]: { status: 201, body: { uniform_item: item() } } });
    expect((await apiCreateUniformItem({ name: "  Track suit ", sizeLabel: " 32-34 ", priceCents: 280_000, appliesTo: "all" })).price_minor).toBe(280_000);
    await apiCreateUniformItem({ name: "Fleece jacket", sizeLabel: "  ", priceCents: 200_000, appliesTo: "form_level", formLevel: 4 });
    await apiCreateUniformItem({ name: "Uniform", priceCents: 280_000, appliesTo: "all" });
    expect(api.callsTo(`POST ${F}/uniform/items`).map((c) => c.body)).toEqual([
      { name: "Track suit", size_label: "32-34", price_minor: 280_000, applies_to: "all" },
      { name: "Fleece jacket", size_label: null, price_minor: 200_000, applies_to: "form_level", form_level: 4 },
      { name: "Uniform", price_minor: 280_000, applies_to: "all" },
    ]);
  });

  it("refuses a missing name or a price that is not whole shillings before asking the API anything", async () => {
    boot({ [`POST ${F}/uniform/items`]: { status: 201, body: { uniform_item: item() } }, [`PATCH ${F}/uniform/items/${IT1}`]: { body: { uniform_item: item() } } });
    await expect(apiCreateUniformItem({ name: "  ", priceCents: 280_000, appliesTo: "all" })).rejects.toThrow("name");
    await expect(apiCreateUniformItem({ name: "Tie", priceCents: 0, appliesTo: "all" })).rejects.toThrow("more than 0");
    await expect(apiCreateUniformItem({ name: "Tie", priceCents: 28_050, appliesTo: "all" })).rejects.toThrow("whole shillings");
    await expect(apiCreateUniformItem({ name: "Tie", priceCents: 100_000_000_100, appliesTo: "all" })).rejects.toThrow("too large");
    await expect(apiUpdateUniformItem(IT1, { priceCents: 150 })).rejects.toThrow("whole shillings");
    await expect(apiUpdateUniformItem(IT1, { name: " " })).rejects.toThrow("name");
    expect(api.calls).toHaveLength(0);
  });

  it("changes an item and takes it off the list, sending only what changed", async () => {
    boot({ [`PATCH ${F}/uniform/items/${IT1}`]: { body: { uniform_item: item({ active: false }) } } });
    expect((await apiUpdateUniformItem(IT1, { active: false })).active).toBe(false);
    await apiUpdateUniformItem(IT1, { name: " Track suit ", sizeLabel: null, priceCents: 300_000, appliesTo: "form_level", formLevel: 5 });
    expect(api.callsTo(`PATCH ${F}/uniform/items/${IT1}`).map((c) => c.body)).toEqual([
      { active: false },
      { name: "Track suit", size_label: null, price_minor: 300_000, applies_to: "form_level", form_level: 5 },
    ]);
  });

  it("sends the level of the year group beside the year number, only when there is one (a null is sent as it is, to take a level off)", async () => {
    boot({
      [`POST ${F}/uniform/items`]: { status: 201, body: { uniform_item: item({ applies_to: "form_level", form_level: 1, education_level: "primary" }) } },
      [`PATCH ${F}/uniform/items/${IT1}`]: { body: { uniform_item: item() } },
    });
    expect((await apiCreateUniformItem({ name: "Jersey", priceCents: 90_000, appliesTo: "form_level", formLevel: 1, educationLevel: "primary" })).education_level).toBe("primary");
    await apiCreateUniformItem({ name: "Jersey", priceCents: 90_000, appliesTo: "form_level", formLevel: 1 }); // no level: every class at that year number
    await apiUpdateUniformItem(IT1, { appliesTo: "form_level", formLevel: 2, educationLevel: "pre_primary" });
    await apiUpdateUniformItem(IT1, { educationLevel: null });
    await apiUpdateUniformItem(IT1, { priceCents: 100_000 });
    expect(api.callsTo(`POST ${F}/uniform/items`).map((c) => c.body)).toEqual([
      { name: "Jersey", price_minor: 90_000, applies_to: "form_level", form_level: 1, education_level: "primary" },
      { name: "Jersey", price_minor: 90_000, applies_to: "form_level", form_level: 1 },
    ]);
    expect(api.callsTo(`PATCH ${F}/uniform/items/${IT1}`).map((c) => c.body)).toEqual([
      { applies_to: "form_level", form_level: 2, education_level: "pre_primary" },
      { education_level: null },
      { price_minor: 100_000 },
    ]);
  });

  it("says in words when the item is a duplicate, and when the person may not change prices", async () => {
    boot({
      [`POST ${F}/uniform/items`]: refused("conflict", 409, "This item and size is already on the price list for this audience"),
      [`PATCH ${F}/uniform/items/${IT1}`]: refused("forbidden", 403),
    });
    await expect(apiCreateUniformItem({ name: "Track suit", sizeLabel: "32-34", priceCents: 280_000, appliesTo: "all" })).rejects.toThrow("already on the price list");
    await expect(apiUpdateUniformItem(IT1, { active: false })).rejects.toThrow("can't sell uniform or change the uniform prices");
  });
});

describe("selling uniform on the API", () => {
  const sold = { uniform_sales: [sale(), sale({ id: "80000002-1111-4111-8111-111111111111", uniform_item_id: IT2, item_name: "Fleece jacket", size_label: null, quantity: 2, unit_minor: 200_000, total_minor: 400_000 })], invoice: invoice() };

  it("sends the learner and the lines (item and quantity, never an amount) with an Idempotency-Key", async () => {
    boot({ [`POST ${F}/uniform/sales`]: { status: 201, body: sold } });
    const out = await apiSellUniform({ learnerId: L1, lines: [{ uniformItemId: IT1, quantity: 1 }, { uniformItemId: IT2, quantity: 2 }] });
    expect(out.uniform_sales).toHaveLength(2);
    expect(out.invoice.id).toBe(INV1);
    const call = api.callsTo(`POST ${F}/uniform/sales`)[0]!;
    expect(call.body).toEqual({ learner_id: L1, lines: [{ uniform_item_id: IT1, quantity: 1 }, { uniform_item_id: IT2, quantity: 2 }] });
    expect(call.headers["idempotency-key"]).toBeTruthy();
  });

  it("sends the key it was given, so a retry of the same sale is the same request", async () => {
    boot({ [`POST ${F}/uniform/sales`]: { status: 201, body: sold } });
    await apiSellUniform({ learnerId: L1, lines: [{ uniformItemId: IT1, quantity: 1 }], idempotencyKey: "key-1" });
    await apiSellUniform({ learnerId: L1, lines: [{ uniformItemId: IT1, quantity: 1 }], idempotencyKey: "key-1" });
    expect(api.callsTo(`POST ${F}/uniform/sales`).map((c) => c.headers["idempotency-key"])).toEqual(["key-1", "key-1"]);
  });

  it("refuses an empty sale, a repeated item or a quantity outside 1 to 20 before asking the API", async () => {
    boot({ [`POST ${F}/uniform/sales`]: { status: 201, body: sold } });
    await expect(apiSellUniform({ learnerId: L1, lines: [] })).rejects.toThrow("at least one item");
    await expect(apiSellUniform({ learnerId: L1, lines: [{ uniformItemId: IT1, quantity: 1 }, { uniformItemId: IT1, quantity: 2 }] })).rejects.toThrow("once");
    await expect(apiSellUniform({ learnerId: L1, lines: [{ uniformItemId: IT1, quantity: 0 }] })).rejects.toThrow("1 to 20");
    await expect(apiSellUniform({ learnerId: L1, lines: [{ uniformItemId: IT1, quantity: 21 }] })).rejects.toThrow("1 to 20");
    await expect(apiSellUniform({ learnerId: L1, lines: [{ uniformItemId: IT1, quantity: 1.5 }] })).rejects.toThrow("1 to 20");
    expect(api.calls).toHaveLength(0);
    expect(uniformSaleProblem({ lines: [{ uniformItemId: IT1, quantity: 3 }] })).toBeNull();
    const many = Array.from({ length: 31 }, (_, i) => ({ uniformItemId: `${i}`, quantity: 1 }));
    expect(uniformSaleProblem({ lines: many })).toContain("at most 30");
  });

  it("says in words that the term has to be billed first, whatever else the API adds to its message", async () => {
    boot({ [`POST ${F}/uniform/sales`]: refused("validation_error", 422, "Bill the term for this learner first (the learner has no live invoice for the current term)") });
    await expect(apiSellUniform({ learnerId: L1, lines: [{ uniformItemId: IT1, quantity: 1 }] })).rejects.toThrow(/^Bill the term for this learner first\. Uniform is added to the learner's invoice/);
  });

  it("passes the API's own words on for an item taken off the list or aimed at another year group", async () => {
    boot({ [`POST ${F}/uniform/sales`]: refused("validation_error", 422, "Track suit (32-34) is only sold to form level 5, and Amina Otieno is in form level 4") });
    await expect(apiSellUniform({ learnerId: L1, lines: [{ uniformItemId: IT1, quantity: 1 }] })).rejects.toThrow("only sold to form level 5");

    boot({ [`POST ${F}/uniform/sales`]: refused("validation_error", 422, "Track suit (32-34) is no longer on the price list") });
    await expect(apiSellUniform({ learnerId: L1, lines: [{ uniformItemId: IT1, quantity: 1 }] })).rejects.toThrow("no longer on the price list. Refresh the price list");
  });

  it("says when the learner or the item is not found, the key was reused, or the person may not sell", async () => {
    const lines = [{ uniformItemId: IT1, quantity: 1 }];
    boot({ [`POST ${F}/uniform/sales`]: refused("not_found", 404, "Learner not found") });
    await expect(apiSellUniform({ learnerId: L1, lines })).rejects.toThrow("learner could not be found");
    boot({ [`POST ${F}/uniform/sales`]: refused("not_found", 404, "Uniform item not found") });
    await expect(apiSellUniform({ learnerId: L1, lines })).rejects.toThrow("item could not be found");
    boot({ [`POST ${F}/uniform/sales`]: refused("idempotency_key_reused", 422, "reused") });
    await expect(apiSellUniform({ learnerId: L1, lines })).rejects.toThrow("different contents");
    boot({ [`POST ${F}/uniform/sales`]: refused("forbidden", 403) });
    await expect(apiSellUniform({ learnerId: L1, lines })).rejects.toThrow("can't sell uniform");
    // anything else is passed on as it came
    boot({ [`POST ${F}/uniform/sales`]: refused("internal_error", 500, "boom") });
    await expect(apiSellUniform({ learnerId: L1, lines })).rejects.toSatisfy((e) => isApiError(e) && e.code === "internal_error");
  });
});

describe("the invoice a sale goes onto", () => {
  it("reads the invoice by its id, to find its learner and what it stands at", async () => {
    boot({ [`GET ${F}/invoices/${INV1}`]: { body: { invoice: invoice(), lines: [], charges: [], adjustments: [] } } });
    const inv = await apiFetchInvoiceForSale(INV1);
    expect([inv.id, inv.learner_id, inv.balance_minor]).toEqual([INV1, L1, 1_930_000]);
  });

  it("throws the API's refusal as it is", async () => {
    boot({ [`GET ${F}/invoices/${INV1}`]: refused("not_found", 404, "Invoice not found") });
    await expect(apiFetchInvoiceForSale(INV1)).rejects.toSatisfy((e) => isApiError(e) && e.code === "not_found");
  });
});

describe("a learner's uniform sales on the API", () => {
  it("lists every page, filtered by learner and by whether they were cancelled", async () => {
    boot({
      [`GET ${F}/uniform/sales`]: (call) => (call.query.get("cursor")
        ? { body: { uniform_sales: [sale({ id: "s3" })], page: page() } }
        : { body: { uniform_sales: [sale(), sale({ id: "s2" })], page: page("next-page") } }),
    });
    expect((await apiListUniformSales({ learnerId: L1, voided: false })).map((s) => s.id)).toEqual([SALE1, "s2", "s3"]);
    const calls = api.callsTo(`GET ${F}/uniform/sales`);
    expect(calls.map((c) => c.query.get("cursor"))).toEqual([null, "next-page"]);
    expect(calls[0]!.query.get("learner_id")).toBe(L1);
    expect(calls[0]!.query.get("voided")).toBe("false");
    expect(calls[0]!.query.get("limit")).toBe("200");
    expect(calls[0]!.query.get("term_id")).toBeNull();
  });
});

describe("cancelling a uniform sale on the API", () => {
  const route = `POST ${F}/uniform/sales/${SALE1}/void`;

  it("cancels the sale with the reason trimmed and gives the sale and the invoice back", async () => {
    boot({ [route]: { body: { uniform_sale: sale({ voided_at: "2026-05-03T08:00:00Z", void_reason: "Wrong size" }), invoice: invoice({ charges_minor: 0, total_minor: 1_650_000 }) } } });
    const out = await apiVoidUniformSale(SALE1, "  Wrong size ");
    expect(out.uniform_sale.voided_at).toBe("2026-05-03T08:00:00Z");
    expect(out.invoice.total_minor).toBe(1_650_000);
    expect(api.callsTo(route)[0]?.body).toEqual({ reason: "Wrong size" });
  });

  it("refuses a reason that is too short or too long before asking the API", async () => {
    boot({ [route]: { body: {} } });
    await expect(apiVoidUniformSale(SALE1, "ok")).rejects.toThrow("at least 3 characters");
    await expect(apiVoidUniformSale(SALE1, "x".repeat(301))).rejects.toThrow("at most 300");
    expect(api.calls).toHaveLength(0);
  });

  it("says when the family has paid past what would remain, or the sale was already cancelled", async () => {
    boot({ [route]: refused("conflict", 409, "This uniform sale is already paid for (the invoice has been paid past what would remain without it), so it cannot be voided") });
    await expect(apiVoidUniformSale(SALE1, "Wrong size")).rejects.toThrow("already paid past what would remain");

    boot({ [route]: refused("conflict", 409, "This uniform sale is already voided") });
    await expect(apiVoidUniformSale(SALE1, "Wrong size")).rejects.toThrow("already cancelled");

    boot({ [route]: refused("not_found", 404, "Uniform sale not found") });
    await expect(apiVoidUniformSale(SALE1, "Wrong size")).rejects.toThrow("sale could not be found");
  });
});

describe("uniform orders on the API (chosen before billing)", () => {
  const ORDER1 = "a0000001-1111-4111-8111-111111111111";
  const order = (o: Record<string, unknown> = {}) => ({
    id: ORDER1, learner_id: L1, admission_no: "ADM-101", learner_name: "Amina Otieno", class_name: "Grade 4", uniform_item_id: IT1, item_name: "Track suit", size_label: "32-34",
    quantity: 1, unit_minor: 280_000, total_minor: 280_000, item_active: true, status: "waiting", created_at: "2026-05-02T08:00:00Z", billed_at: null, sale_id: null,
    cancelled_at: null, invoiced_this_term: false, ...o,
  });

  it("lists orders, narrowed by learner and status, and follows the pages", async () => {
    boot({
      [`GET ${F}/uniform/orders`]: (call) =>
        call.query.get("cursor") ? { body: { uniform_orders: [order({ id: "a0000002-1111-4111-8111-111111111111" })], page: page() } } : { body: { uniform_orders: [order()], page: page("next") } },
    });
    const all = await apiListUniformOrders({ learnerId: L1, status: "waiting" });
    expect(all).toHaveLength(2);
    const calls = api.callsTo(`GET ${F}/uniform/orders`);
    expect(calls.map((c) => [c.query.get("learner_id"), c.query.get("status")])).toEqual([[L1, "waiting"], [L1, "waiting"]]);
    await apiListUniformOrders();
    expect(api.callsTo(`GET ${F}/uniform/orders`).at(-1)!.query.get("status")).toBeNull();
  });

  it("sends the whole set of lines for a learner (item and quantity, never an amount), and an empty set to clear it", async () => {
    boot({ [`PUT ${F}/uniform/orders/learners/${L1}`]: { body: { uniform_orders: [order()] } } });
    const out = await apiPutUniformOrders({ learnerId: L1, lines: [{ uniformItemId: IT1, quantity: 2 }, { uniformItemId: IT2, quantity: 1 }] });
    expect(out).toHaveLength(1);
    expect(api.callsTo(`PUT ${F}/uniform/orders/learners/${L1}`)[0]!.body).toEqual({ lines: [{ uniform_item_id: IT1, quantity: 2 }, { uniform_item_id: IT2, quantity: 1 }] });
    await apiPutUniformOrders({ learnerId: L1, lines: [] });
    expect(api.callsTo(`PUT ${F}/uniform/orders/learners/${L1}`)[1]!.body).toEqual({ lines: [] });
  });

  it("refuses a repeated item or a quantity outside 1 to 20 before asking the API, but not an empty set", async () => {
    boot({ [`PUT ${F}/uniform/orders/learners/${L1}`]: { body: { uniform_orders: [] } } });
    await expect(apiPutUniformOrders({ learnerId: L1, lines: [{ uniformItemId: IT1, quantity: 1 }, { uniformItemId: IT1, quantity: 2 }] })).rejects.toThrow("once");
    await expect(apiPutUniformOrders({ learnerId: L1, lines: [{ uniformItemId: IT1, quantity: 0 }] })).rejects.toThrow("1 to 20");
    await expect(apiPutUniformOrders({ learnerId: L1, lines: [{ uniformItemId: IT1, quantity: 21 }] })).rejects.toThrow("1 to 20");
    expect(api.calls).toHaveLength(0);
    expect(uniformOrderProblem({ lines: [] })).toBeNull();
    expect(uniformOrderProblem({ lines: Array.from({ length: 31 }, (_, i) => ({ uniformItemId: `${i}`, quantity: 1 })) })).toContain("at most 30");
  });

  it("bills a learner's waiting orders now with an Idempotency-Key, and keeps the key it was given", async () => {
    const sold = { uniform_sales: [sale()], invoice: invoice() };
    boot({ [`POST ${F}/uniform/orders/learners/${L1}/bill`]: { status: 201, body: sold } });
    const out = await apiBillUniformOrders(L1);
    expect(out.invoice.id).toBe(INV1);
    await apiBillUniformOrders(L1, { idempotencyKey: "key-9" });
    await apiBillUniformOrders(L1, { idempotencyKey: "key-9" });
    const keys = api.callsTo(`POST ${F}/uniform/orders/learners/${L1}/bill`).map((c) => c.headers["idempotency-key"]);
    expect(keys[0]).toBeTruthy();
    expect(keys.slice(1)).toEqual(["key-9", "key-9"]);
  });

  it("cancels one waiting order", async () => {
    boot({ [`POST ${F}/uniform/orders/${ORDER1}/cancel`]: { body: { uniform_order: order({ status: "cancelled", cancelled_at: "2026-05-03T08:00:00Z" }) } } });
    expect((await apiCancelUniformOrder(ORDER1)).status).toBe("cancelled");
  });

  it("says in words why a request was refused", async () => {
    boot({
      [`POST ${F}/uniform/orders/learners/${L1}/bill`]: refused("validation_error", 422, "This learner has no uniform waiting to be billed"),
      [`POST ${F}/uniform/orders/${ORDER1}/cancel`]: refused("conflict", 409, "This uniform order is already billed; void its sale instead"),
      [`PUT ${F}/uniform/orders/learners/${L1}`]: refused("forbidden", 403),
    });
    await expect(apiBillUniformOrders(L1)).rejects.toThrow("no uniform waiting to be billed");
    await expect(apiCancelUniformOrder(ORDER1)).rejects.toThrow("already billed to the family");
    await expect(apiPutUniformOrders({ learnerId: L1, lines: [{ uniformItemId: IT1, quantity: 1 }] })).rejects.toThrow("can't sell uniform");
    expect(uniformRefusalText(Object.assign(new Error("x"), {}))).toBeNull();
  });
});

describe("the uniform report on the API", () => {
  const report = {
    from: "2026-05-01", to: "2026-05-31", total_quantity: 3, total_revenue_minor: 680_000, voided_sales: 1, voided_minor: 280_000,
    by_item: [{ uniform_item_id: IT1, item_name: "Track suit", size_label: "32-34", quantity: 1, revenue_minor: 280_000 }],
    by_learner: [{ learner_id: L1, admission_no: "ADM-101", full_name: "Amina Otieno", quantity: 3, revenue_minor: 680_000 }],
  };

  it("sends the dates it was given and nothing for a blank one", async () => {
    boot({ [`GET ${F}/reports/uniform`]: { body: { uniform_report: report } } });
    expect(await apiFetchUniformReport({ from: "2026-05-01", to: "2026-05-31" })).toEqual(report);
    await apiFetchUniformReport({ from: "2026-05-01", to: "" });
    await apiFetchUniformReport();
    const calls = api.callsTo(`GET ${F}/reports/uniform`);
    expect(calls.map((c) => [c.query.get("from"), c.query.get("to")])).toEqual([["2026-05-01", "2026-05-31"], ["2026-05-01", null], [null, null]]);
  });

  it("throws the API's refusal as it is, and needs a school", async () => {
    boot({ [`GET ${F}/reports/uniform`]: refused("forbidden", 403, "You need the Fees area") });
    await expect(apiFetchUniformReport()).rejects.toSatisfy((e) => isApiError(e) && e.code === "forbidden" && e.status === 403);
    setApiActiveTenant(null);
    await expect(apiFetchUniformReport()).rejects.toThrow("No active school selected.");
  });
});

describe("uniformRefusalText", () => {
  it("is null for anything that is not an API refusal it explains", () => {
    expect(uniformRefusalText(new Error("x"))).toBeNull();
    expect(uniformRefusalText(undefined)).toBeNull();
  });
});
