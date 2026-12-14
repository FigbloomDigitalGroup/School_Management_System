import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "../backend";
import { BASE, createFakeApi, type FakeApi, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { ApiError } from "./errors";
import { apiDownloadInvoicePdf, apiSendInvoice, apiSendTermInvoices } from "./invoiceDeliveryApi";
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
  setApiTokenStore(createMemoryTokenStore(signedIn ? { token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: U } : undefined));
  setApiActiveTenant(T);
  return api;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetApiClient();
  initBackend({ kind: "supabase" });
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

  it("sends one invoice on the chosen channels, with the note trimmed and left out when empty", async () => {
    boot({ [`POST ${F}/invoices/${INV}/send`]: { body: {} } });
    await apiSendInvoice(T, INV, { channels: ["email", "in_app"], customMessage: "  Please pay by Friday. " });
    await apiSendInvoice(T, INV, { channels: ["sms"], customMessage: "   " });
    const calls = api.callsTo(`POST ${F}/invoices/${INV}/send`);
    expect(calls[0]!.body).toEqual({ channels: ["email", "in_app"], custom_message: "Please pay by Friday." });
    expect(calls[1]!.body).toEqual({ channels: ["sms"] });
    expect(calls[0]!.headers.authorization).toBe("Bearer tok");
  });

  it("sends a whole term's invoices", async () => {
    boot({ [`POST ${F}/terms/${TERM}/invoices/send`]: { body: {} } });
    await apiSendTermInvoices(T, TERM, { channels: ["push"] });
    expect(api.callsTo(`POST ${F}/terms/${TERM}/invoices/send`)[0]!.body).toEqual({ channels: ["push"] });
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
