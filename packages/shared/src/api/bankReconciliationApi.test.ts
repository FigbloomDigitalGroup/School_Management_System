import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "../backend";
import { BASE, createFakeApi, type FakeApi, type FakeRoute } from "../testing/fakeApi";
import {
  apiGetBankStatement, apiIgnoreBankLine, apiImportBankStatement, apiListBankStatements, apiMatchBankLine,
} from "./bankReconciliationApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { ApiError } from "./errors";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const U = "55555555-5555-4555-8555-555555555555";
const S1 = "22222222-2222-4222-8222-222222222222";
const L1 = "33333333-3333-4333-8333-333333333333";
const BR = `/v1/tenants/${T}/finance/bank-reconciliation`;
const refused = (status: number, code: string, message: string) => ({ status, body: { error: { code, message } } });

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

const statement = { id: S1, bank_name: "KCB", account_number: "1102345678", row_count: 4, matched_count: 3, unmatched_count: 1, status: "open" };

describe("bank reconciliation on the API", () => {
  it("sends the signed-in session's token and school with every read (the screen used to send none, so every read was a 401)", async () => {
    boot({ [`GET ${BR}/statements`]: { body: { statements: [statement], page: {} } } });
    const list = await apiListBankStatements(T);
    expect(list).toHaveLength(1);
    expect(list[0]!.bank_name).toBe("KCB");
    const call = api.callsTo(`GET ${BR}/statements`)[0]!;
    expect(call.headers.authorization).toBe("Bearer tok");
    expect(call.headers["x-tenant-id"]).toBe(T);
  });

  it("makes no request at all when nobody is signed in, and says so", async () => {
    boot({ [`GET ${BR}/statements`]: { body: { statements: [] } } }, false);
    await expect(apiListBankStatements(T)).rejects.toMatchObject({ status: 401 });
    expect(api.calls).toHaveLength(0);
  });

  it("returns an empty list when the server sends no statements key", async () => {
    boot({ [`GET ${BR}/statements`]: { body: {} } });
    expect(await apiListBankStatements(T)).toEqual([]);
  });

  it("throws the server's refusal, with its message, instead of an empty list", async () => {
    boot({ [`GET ${BR}/statements`]: refused(403, "forbidden", "You need the Fees area to see bank statements.") });
    const err = await apiListBankStatements(T).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(403);
    expect((err as ApiError).message).toBe("You need the Fees area to see bank statements.");
  });

  it("reads one statement with its lines", async () => {
    boot({ [`GET ${BR}/statements/${S1}`]: { body: { statement, summary: { total_credits_minor: 1 }, lines: [] } } });
    const detail = await apiGetBankStatement(T, S1);
    expect(detail.statement.id).toBe(S1);
    expect(api.callsTo(`GET ${BR}/statements/${S1}`)[0]!.headers.authorization).toBe("Bearer tok");
  });

  it("imports a statement with the names trimmed and returns what the server made", async () => {
    boot({ [`POST ${BR}/statements`]: { status: 201, body: { statement } } });
    const made = await apiImportBankStatement(T, { bankName: "  KCB ", accountNumber: " 1102345678 ", csvText: "Date,Ref\n2026-12-01,X" });
    expect(made.id).toBe(S1);
    const call = api.callsTo(`POST ${BR}/statements`)[0]!;
    expect(call.body).toEqual({ bank_name: "KCB", account_number: "1102345678", csv_text: "Date,Ref\n2026-12-01,X" });
    expect(call.headers.authorization).toBe("Bearer tok");
  });

  it("does not claim an import worked when the answer holds no statement", async () => {
    boot({ [`POST ${BR}/statements`]: { status: 201, body: {} } });
    await expect(apiImportBankStatement(T, { bankName: "KCB", accountNumber: "1", csvText: "x" })).rejects.toThrow("did not return");
  });

  it("matches a line, sending only the fields that were filled in", async () => {
    boot({ [`POST ${BR}/lines/${L1}/match`]: { body: {} } });
    await apiMatchBankLine(T, L1, { paymentId: "  ", invoiceId: " inv-1 ", note: "" });
    expect(api.callsTo(`POST ${BR}/lines/${L1}/match`)[0]!.body).toEqual({ invoice_id: "inv-1" });
  });

  it("refuses a match that names neither a payment nor an invoice, before any request", async () => {
    boot({});
    await expect(apiMatchBankLine(T, L1, { paymentId: " ", invoiceId: "" })).rejects.toThrow("payment or an invoice");
    expect(api.calls).toHaveLength(0);
  });

  it("ignores a line with the reason, and refuses a reason that is too short before any request", async () => {
    boot({ [`POST ${BR}/lines/${L1}/ignore`]: { body: {} } });
    await expect(apiIgnoreBankLine(T, L1, " ab ")).rejects.toThrow("at least 3");
    expect(api.calls).toHaveLength(0);
    await apiIgnoreBankLine(T, L1, "  Monthly ledger fee ");
    expect(api.callsTo(`POST ${BR}/lines/${L1}/ignore`)[0]!.body).toEqual({ note: "Monthly ledger fee" });
  });
});
