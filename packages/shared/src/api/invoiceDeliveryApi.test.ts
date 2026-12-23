import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend, resetBackend } from "../backend";
import { BASE, createFakeApi, type FakeApi, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { ApiError } from "./errors";
import { TERM_SEND_TIMEOUT_MS, apiDownloadInvoicePdf, apiMaySendInvoices, apiSendInvoice, apiSendTermInvoices, invoiceResultFrom, termResultFrom } from "./invoiceDeliveryApi";
import { forgetPermissionCodes } from "./sessionApi";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const U = "55555555-5555-4555-8555-555555555555";
const INV = "22222222-2222-4222-8222-222222222222";
const TERM = "33333333-3333-4333-8333-333333333333";
const F = `/v1/tenants/${T}/finance`;

let api: FakeApi;

function boot(routes: Record<string, FakeRoute>, signedIn = true) {
  api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  forgetPermissionCodes();
  setApiTokenStore(createMemoryTokenStore(signedIn ? { token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: U } : undefined));
  setApiActiveTenant(T);
  return api;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetApiClient();
  resetBackend();
});

describe("sending invoices and downloading a PDF on the API", () => {
  it("downloads the PDF as a file, signed in as the session", async () => {
    boot({ [`GET ${F}/invoices/${INV}/pdf`]: { headers: { "content-type": "application/pdf" }, body: "PDF-BYTES" } });
    const blob = await apiDownloadInvoicePdf(T, INV);
    expect(blob.size).toBeGreaterThan(0);
    expect(blob.type).toContain("application/pdf");
    const call = api.callsTo(`GET ${F}/invoices/${INV}/pdf`)[0]!;
    expect(call.headers.authorization).toBe("Bearer tok");
    expect(call.headers["x-tenant-id"]).toBe(T);
  });

  it("throws the server's refusal for a PDF it will not give, and makes no request when signed out", async () => {
    boot({ [`GET ${F}/invoices/${INV}/pdf`]: { status: 404, body: { error: { code: "not_found", message: "No such invoice." } } } });
    const err = await apiDownloadInvoicePdf(T, INV).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).message).toBe("No such invoice.");

    boot({ [`GET ${F}/invoices/${INV}/pdf`]: { body: "x" } }, false);
    await expect(apiDownloadInvoicePdf(T, INV)).rejects.toMatchObject({ status: 401 });
    expect(api.calls).toHaveLength(0);
  });

  const outcome = (channel: "email" | "sms" | "whatsapp", status: "sent" | "failed" | "not_configured" | "refused_limit" | "invalid_number", n = 0) => ({
    channel, guardianId: `99999999-9999-4999-8999-99999999999${n}`, target: channel === "email" ? "a@b.test" : "0712000000", status, provider: "test",
  });
  const delivery = (o: Record<string, unknown> = {}) => ({
    delivery: { invoice_id: INV, reference: "INV-1", filename: "invoice-1.pdf", recipients_count: 3, in_app_queued: 3, outbox_id: null, external_outcomes: [], ...o },
  });

  it("sends one invoice on the chosen channels, with the note trimmed and left out when empty", async () => {
    boot({ [`POST ${F}/invoices/${INV}/send`]: { body: delivery() } });
    await apiSendInvoice(T, INV, { channels: ["email", "in_app"], customMessage: "  Please pay by Friday. " });
    await apiSendInvoice(T, INV, { channels: ["sms"], customMessage: "   " });
    const calls = api.callsTo(`POST ${F}/invoices/${INV}/send`);
    expect(calls[0]!.body).toEqual({ channels: ["email", "in_app"], custom_message: "Please pay by Friday." });
    expect(calls[1]!.body).toEqual({ channels: ["sms"] });
    expect(calls[0]!.headers.authorization).toBe("Bearer tok");
  });

  it("says what happened to one invoice on each channel, counting every outcome", async () => {
    boot({
      [`POST ${F}/invoices/${INV}/send`]: {
        body: delivery({
          external_outcomes: [
            outcome("email", "sent", 1), outcome("email", "sent", 2), outcome("email", "failed", 3),
            outcome("sms", "sent", 1), outcome("sms", "refused_limit", 2), outcome("sms", "invalid_number", 3), outcome("sms", "not_configured", 4),
          ],
        }),
      },
    });
    const r = await apiSendInvoice(T, INV, { channels: ["email", "sms", "in_app"] });
    expect(r).toEqual({
      scope: "invoice", invoices: 1, recipients: 3, inAppQueued: 3,
      byChannel: {
        email: { sent: 2, failed: 1, notConfigured: 0, refusedLimit: 0, invalidNumber: 0 },
        sms: { sent: 1, failed: 0, notConfigured: 1, refusedLimit: 1, invalidNumber: 1 },
      },
      total: { sent: 3, failed: 1, notConfigured: 1, refusedLimit: 1, invalidNumber: 1 },
    });
  });

  it("has no channel entries for an invoice that went by no outside channel", () => {
    const r = invoiceResultFrom(delivery().delivery as Parameters<typeof invoiceResultFrom>[0]);
    expect(r.byChannel).toEqual({});
    expect(r.total).toEqual({ sent: 0, failed: 0, notConfigured: 0, refusedLimit: 0, invalidNumber: 0 });
  });

  it("sends a whole term's invoices, and returns the totals the API gives (no split by channel)", async () => {
    boot({
      [`POST ${F}/terms/${TERM}/invoices/send`]: {
        body: {
          bulk_delivery: {
            term_id: TERM, invoices_processed: 40, in_app_queued: 80, external_sent: 70, external_failed: 2, external_not_configured: 1,
            external_refused_limit: 5, external_invalid_number: 3,
          },
        },
      },
    });
    const r = await apiSendTermInvoices(T, TERM, { channels: ["push"] });
    expect(api.callsTo(`POST ${F}/terms/${TERM}/invoices/send`)[0]!.body).toEqual({ channels: ["push"] });
    expect(r).toEqual({
      scope: "term", invoices: 40, recipients: null, inAppQueued: 80, byChannel: null,
      total: { sent: 70, failed: 2, notConfigured: 1, refusedLimit: 5, invalidNumber: 3 },
    });
    expect(termResultFrom({ term_id: TERM, invoices_processed: 0, in_app_queued: 0, external_sent: 0, external_failed: 0, external_not_configured: 0, external_refused_limit: 0, external_invalid_number: 0 }).total.sent).toBe(0);
  });

  it("refuses to send with no channel, before any request", async () => {
    boot({});
    await expect(apiSendInvoice(T, INV, { channels: [] })).rejects.toThrow("at least one delivery channel");
    await expect(apiSendTermInvoices(T, TERM, { channels: [] })).rejects.toThrow("at least one delivery channel");
    expect(api.calls).toHaveLength(0);
  });

  it("throws the server's refusal when a send is refused", async () => {
    boot({ [`POST ${F}/invoices/${INV}/send`]: { status: 403, body: { error: { code: "forbidden", message: "Fees area needed." } } } });
    await expect(apiSendInvoice(T, INV, { channels: ["email"] })).rejects.toMatchObject({ status: 403, message: "Fees area needed." });
  });
});

describe("who may send invoices to parents", () => {
  const permissions = (items: string[]) => ({
    body: { role: "school_admin", tenantId: T, mayAdminister: true, isOrgAdminForTenant: false, isSuperAdmin: false, delegatedPermissions: [], actingVia: "membership", items, page: { limit: 200, next_cursor: null } },
  });

  it("is the Fees write permission, the one both send endpoints need", async () => {
    boot({ "GET /v1/rbac/permissions": permissions(["resource.finance.read", "resource.finance.write"]) });
    expect(await apiMaySendInvoices(T)).toBe(true);

    boot({ "GET /v1/rbac/permissions": permissions(["resource.finance.read", "resource.finance.administer"]) });
    expect(await apiMaySendInvoices(T)).toBe(false);

    boot({ "GET /v1/rbac/permissions": permissions([]) });
    expect(await apiMaySendInvoices(T)).toBe(false);
  });

  it("is false for a person the API refuses the permission list, and passes any other failure on", async () => {
    boot({ "GET /v1/rbac/permissions": { status: 403, body: { error: { code: "forbidden", message: "no" } } } });
    expect(await apiMaySendInvoices(T)).toBe(false);

    boot({ "GET /v1/rbac/permissions": { status: 500, body: { error: { code: "internal_error", message: "boom" } } } });
    await expect(apiMaySendInvoices(T)).rejects.toThrow();
  });

  it("waits longer than the usual 30 s for a term's send, but less than the load balancer's 120 s", () => {
    expect(TERM_SEND_TIMEOUT_MS).toBeGreaterThan(30_000);
    expect(TERM_SEND_TIMEOUT_MS).toBeLessThan(120_000);
  });
});
