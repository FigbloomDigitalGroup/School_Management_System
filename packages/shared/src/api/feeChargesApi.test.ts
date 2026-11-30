import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "../backend";
import { canChargeToFees, chargeLearner, fetchIssueCharges, voidFeeCharge } from "../feeCharges";
import { BASE, createFakeApi, type FakeApi, type FakeReply, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { feeChargeFromApi } from "./feeChargesApi";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const YEAR = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const TERM = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const L1 = "10000001-1111-4111-8111-111111111111";
const L2 = "10000002-1111-4111-8111-111111111111";
const INV1 = "20000001-1111-4111-8111-111111111111";
const INV2 = "20000002-1111-4111-8111-111111111111";
const ISS1 = "71111111-1111-4111-8111-111111111111";
const ISS2 = "72222222-2222-4222-8222-222222222222";
const ISS3 = "73333333-3333-4333-8333-333333333333";
const ISS4 = "74444444-4444-4444-8444-444444444444";
const CH1 = "90000001-1111-4111-8111-111111111111";
const CH2 = "90000002-1111-4111-8111-111111111111";
const CH3 = "90000003-1111-4111-8111-111111111111";

const stamp = { created_at: "2026-05-01T08:00:00Z", updated_at: "2026-05-01T08:00:00Z" };
const page = (next: string | null = null) => ({ limit: 200, next_cursor: next });
const list = (key: string, items: unknown[], next: string | null = null): FakeReply => ({ body: { [key]: items, page: page(next) } });
const refused = (code: string, status: number, message = "no") => ({ status, body: { error: { code, message } } });

const year = () => ({ id: YEAR, tenantId: T, label: "2026", starts_on: "2026-01-01", ends_on: "2026-12-31", is_current: true, ...stamp });
const term = (o: Record<string, unknown> = {}) => ({ id: TERM, tenantId: T, academic_year_id: YEAR, index: 3, label: "Term 3, 2026", starts_on: "2026-09-01", ends_on: "2026-12-01", is_current: true, ...stamp, ...o });
const invoice = (o: Record<string, unknown> = {}) => ({
  id: INV1, tenantId: T, learner_id: L1, term_id: TERM, currency: "KES", due_on: "2026-09-15",
  lines_minor: 2_500_000, charges_minor: 0, adjustments_minor: 0, total_minor: 2_500_000, paid_minor: 0,
  balance_minor: 2_500_000, overpaid_minor: 0, unapplied_minor: 0, status: "unpaid", billing_run_id: null,
  created_at: "2026-09-01T08:00:00Z", voided_at: null, void_reason: null, ...o,
});
const charge = (o: Record<string, unknown> = {}) => ({
  id: CH1, inventory_issue_id: ISS1, amount_minor: 50_000, reason: "Lost: Biology Book", created_by: "u1",
  created_at: "2026-11-25T10:00:00Z", voided_at: null, void_reason: null, ...o,
});
const issue = (id: string, learnerId: string | null, status: string) => ({
  id, tenant_id: T, item_id: "i1", learner_id: learnerId, holder_user_id: learnerId ? null : "u9", quantity: 1, status,
  issued_at: "2026-11-01T09:00:00Z", due_on: null, closed_at: "2026-11-20T09:00:00Z", note: null,
});
const permissions = (items: string[]): FakeReply => ({
  body: { role: "school_admin", tenantId: T, mayAdminister: true, isOrgAdminForTenant: false, isSuperAdmin: false, delegatedPermissions: [], actingVia: "membership", items, page: page() },
});

let api: FakeApi;
const P = `/v1/tenants/${T}`;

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
  initBackend({ kind: "supabase" });
});

describe("who may charge families (canChargeToFees)", () => {
  it("is always true on Supabase, and asks nothing", async () => {
    initBackend({ kind: "supabase" });
    expect(await canChargeToFees(T)).toBe(true);
  });

  it("on the API needs both the Fees read and administer permissions", async () => {
    boot({ ["GET /v1/rbac/permissions"]: permissions(["resource.finance.read", "resource.finance.administer", "resource.inventory.read"]) });
    expect(await canChargeToFees(T)).toBe(true);

    boot({ ["GET /v1/rbac/permissions"]: permissions(["resource.finance.read", "resource.inventory.read"]) });
    expect(await canChargeToFees(T)).toBe(false);

    boot({ ["GET /v1/rbac/permissions"]: permissions(["resource.finance.administer"]) });
    expect(await canChargeToFees(T)).toBe(false);

    boot({ ["GET /v1/rbac/permissions"]: refused("forbidden", 403) });
    expect(await canChargeToFees(T)).toBe(false);
  });
});

describe("fetchIssueCharges on the API", () => {
  const routes = (o: Record<string, FakeRoute> = {}): Record<string, FakeRoute> => ({
    [`GET ${P}/inventory/issues`]: (call) => {
      const status = call.query.get("status");
      if (status === "lost") return list("issues", [issue(ISS1, L1, "lost"), issue(ISS3, null, "lost")]);
      if (status === "damaged") return list("issues", [issue(ISS2, L2, "damaged"), issue(ISS4, L1, "damaged")]);
      return refused("validation_error", 400, "unexpected status");
    },
    [`GET ${P}/finance/invoices`]: (call) => {
      const learner = call.query.get("learnerId");
      if (learner === L1) return list("invoices", [invoice({ id: INV1, learner_id: L1, charges_minor: 70_000, total_minor: 2_570_000 })]);
      if (learner === L2) return list("invoices", [invoice({ id: INV2, learner_id: L2, charges_minor: 0 })]);
      return list("invoices", []);
    },
    [`GET ${P}/finance/invoices/${INV1}`]: {
      body: {
        invoice: invoice({ id: INV1, learner_id: L1, charges_minor: 70_000 }),
        lines: [],
        charges: [
          charge({ id: CH1, inventory_issue_id: ISS1, amount_minor: 50_000 }),
          // cancelled: not standing, so no mark
          charge({ id: CH2, inventory_issue_id: ISS4, amount_minor: 20_000, voided_at: "2026-11-26T08:00:00Z", void_reason: "Found" }),
          // a charge that is not for a hand-out
          charge({ id: CH3, inventory_issue_id: null, amount_minor: 10_000, reason: "Trip" }),
        ],
        adjustments: [],
      },
    },
    ...o,
  });

  it("finds the standing charge of each lost or damaged hand-out through the learners' invoices", async () => {
    boot(routes());
    const map = await fetchIssueCharges(T);
    expect([...map.keys()]).toEqual([ISS1]);
    expect(map.get(ISS1)).toEqual({
      id: CH1, invoiceId: INV1, studentId: L1, amountCents: 50_000, reason: "Lost: Biology Book", issueId: ISS1,
      createdAt: "2026-11-25T10:00:00Z", voidedAt: null, voidReason: null,
    });
    // one invoice list per learner who has a lost or damaged item (not the staff one), and only the invoice that has charges is read in full
    expect(api.callsTo(`GET ${P}/finance/invoices`).map((c) => c.query.get("learnerId")).sort()).toEqual([L1, L2].sort());
    expect(api.callsTo(`GET ${P}/finance/invoices/${INV1}`)).toHaveLength(1);
    expect(api.callsTo(`GET ${P}/finance/invoices/${INV2}`)).toHaveLength(0);
  });

  it("reads no invoice when nothing is lost or damaged", async () => {
    boot(routes({ [`GET ${P}/inventory/issues`]: list("issues", []) }));
    expect((await fetchIssueCharges(T)).size).toBe(0);
    expect(api.callsTo(`GET ${P}/finance/invoices`)).toHaveLength(0);
  });

  it("gives no marks, rather than an error, to a person the Fees area refuses", async () => {
    boot(routes({ [`GET ${P}/finance/invoices`]: refused("forbidden", 403) }));
    expect((await fetchIssueCharges(T)).size).toBe(0);
  });

  it("passes any other failure on", async () => {
    boot(routes({ [`GET ${P}/finance/invoices`]: refused("internal_error", 500, "boom") }));
    await expect(fetchIssueCharges(T)).rejects.toThrow();
  });

  it("maps a charge with the invoice it is on, and reads an API that sends no link as none", () => {
    const { inventory_issue_id: _drop, ...old } = charge();
    expect(feeChargeFromApi(old as never, { id: INV1, learner_id: L1 })).toMatchObject({ issueId: null, invoiceId: INV1, studentId: L1 });
  });
});

describe("chargeLearner on the API", () => {
  const routes = (o: Record<string, FakeRoute> = {}): Record<string, FakeRoute> => ({
    [`GET ${P}/academic-years`]: list("academic_years", [year()]),
    [`GET ${P}/academic-terms`]: list("terms", [term()]),
    [`GET ${P}/finance/invoices`]: list("invoices", [invoice({ id: INV1, learner_id: L1 })]),
    [`POST ${P}/finance/invoices/${INV1}/charges`]: { body: { invoice: invoice({ id: INV1, charges_minor: 50_000 }) } },
    ...o,
  });
  const input = { studentId: L1, amountCents: 50_000, reason: "  Lost: Biology Book  ", issueId: ISS1 };

  it("charges the learner's invoice for the current term and links the hand-out", async () => {
    boot(routes());
    expect(await chargeLearner(input)).toBe(INV1);
    const read = api.callsTo(`GET ${P}/finance/invoices`)[0]!;
    expect([read.query.get("learnerId"), read.query.get("termId")]).toEqual([L1, TERM]);
    expect(api.callsTo(`POST ${P}/finance/invoices/${INV1}/charges`)[0]?.body).toEqual({ amount_minor: 50_000, reason: "Lost: Biology Book", inventory_issue_id: ISS1 });
  });

  it("sends no link for a charge that is not for a hand-out", async () => {
    boot(routes());
    await chargeLearner({ studentId: L1, amountCents: 10_000, reason: "Trip" });
    expect(api.callsTo(`POST ${P}/finance/invoices/${INV1}/charges`)[0]?.body).toEqual({ amount_minor: 10_000, reason: "Trip" });
  });

  it("refuses a bad amount or wording before asking the API anything", async () => {
    boot(routes());
    await expect(chargeLearner({ ...input, amountCents: 0 })).rejects.toThrow("whole shillings");
    await expect(chargeLearner({ ...input, amountCents: 50_050 })).rejects.toThrow("whole shillings");
    await expect(chargeLearner({ ...input, reason: "   " })).rejects.toThrow("what the charge is for");
    await expect(chargeLearner({ ...input, reason: "x".repeat(201) })).rejects.toThrow("at most 200");
    expect(api.calls).toHaveLength(0);
  });

  it("says so when there is no current term, or the learner has no invoice for it (or only a voided one)", async () => {
    boot(routes({ [`GET ${P}/academic-terms`]: list("terms", [term({ is_current: false })]) }));
    await expect(chargeLearner(input)).rejects.toThrow("No term is marked as the current one");

    boot(routes({ [`GET ${P}/finance/invoices`]: list("invoices", []) }));
    await expect(chargeLearner(input)).rejects.toThrow("no invoice for the current term");

    boot(routes({ [`GET ${P}/finance/invoices`]: list("invoices", [invoice({ status: "voided" })]) }));
    await expect(chargeLearner(input)).rejects.toThrow("no invoice for the current term");
    expect(api.callsTo(`POST ${P}/finance/invoices/${INV1}/charges`)).toHaveLength(0);
  });

  it("says in words why the API refused: already charged, not lost or damaged, not found, another learner's, not allowed", async () => {
    const post = `POST ${P}/finance/invoices/${INV1}/charges`;
    boot(routes({ [post]: refused("conflict", 409, "This inventory issue already has an active charge") }));
    await expect(chargeLearner(input)).rejects.toThrow("already been charged");

    boot(routes({ [post]: refused("conflict", 409, "Only lost or damaged inventory issues can be charged") }));
    await expect(chargeLearner(input)).rejects.toThrow("lost, or returned damaged");

    boot(routes({ [post]: refused("conflict", 409, "Charges are added to the learner's current-term invoice only") }));
    await expect(chargeLearner(input)).rejects.toThrow("not for the current term");

    boot(routes({ [post]: refused("not_found", 404, "Inventory issue not found") }));
    await expect(chargeLearner(input)).rejects.toThrow("could not be found");

    boot(routes({ [post]: refused("validation_error", 400, "The inventory issue learner must match the invoice learner") }));
    await expect(chargeLearner(input)).rejects.toThrow("Only a learner's lost or damaged item");

    boot(routes({ [post]: refused("forbidden", 403) }));
    await expect(chargeLearner(input)).rejects.toThrow("can't add or cancel fee charges");

    // anything else is passed on as it came
    boot(routes({ [post]: refused("internal_error", 500, "boom") }));
    await expect(chargeLearner(input)).rejects.toMatchObject({ code: "internal_error" });
  });
});

describe("voidFeeCharge on the API", () => {
  const route = `POST ${P}/finance/invoices/${INV1}/charges/${CH1}/void`;

  it("cancels the charge through its invoice, with the reason trimmed", async () => {
    boot({ [route]: { body: { invoice: invoice({ id: INV1 }) } } });
    await voidFeeCharge(CH1, "  The book was found  ", INV1);
    expect(api.callsTo(route)[0]?.body).toEqual({ reason: "The book was found" });
  });

  it("refuses a reason that is too short or too long, and a charge whose invoice is not known, before asking the API", async () => {
    boot({ [route]: { body: { invoice: invoice() } } });
    await expect(voidFeeCharge(CH1, "ok", INV1)).rejects.toThrow("at least 3 characters");
    await expect(voidFeeCharge(CH1, "x".repeat(301), INV1)).rejects.toThrow("at most 300");
    await expect(voidFeeCharge(CH1, "The book was found")).rejects.toThrow("Which invoice");
    expect(api.calls).toHaveLength(0);
  });

  it("says when the family has already paid the charge, or it was already cancelled", async () => {
    boot({ [route]: refused("conflict", 409, "This charge is already paid for and cannot be voided") });
    await expect(voidFeeCharge(CH1, "Found it", INV1)).rejects.toThrow("already paid this charge");

    boot({ [route]: refused("conflict", 409, "This charge is already voided") });
    await expect(voidFeeCharge(CH1, "Found it", INV1)).rejects.toThrow("already cancelled");
  });
});
