import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "../backend";
import { isConnectionForbidden } from "../mpesaConnection";
import { BASE, createFakeApi, type FakeApi, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { apiDisconnectMpesaConnection, apiGetMpesaConnection, apiSaveMpesaConnection, apiTestMpesaConnection, type MpesaConnection } from "./mpesaConnectionApi";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const U = "22222222-2222-4222-8222-222222222222";
const PATH = `/v1/tenants/${T}/finance/mpesa/connection`;

const connection = (o: Partial<MpesaConnection> = {}): MpesaConnection => ({
  available: true, connected: false, shortcode_kind: null, shortcode: null, environment: null, verified: false, verified_at: null,
  last_test_outcome: null, last_tested_at: null, updated_at: null, ...o,
});
const connected = (o: Partial<MpesaConnection> = {}) =>
  connection({ connected: true, shortcode_kind: "paybill", shortcode: "522533", environment: "production", updated_at: "2026-12-14T08:00:00.000Z", ...o });

let api: FakeApi;
function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: U }));
  setApiActiveTenant(T);
  return api;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetApiClient();
  initBackend({ kind: "supabase" });
});

const failure = <A,>(run: () => Promise<A>) => run().then(() => null, (e: unknown) => e);

describe("reading the school's M-Pesa connection", () => {
  it("asks in the school's path and header, with no body, and returns the connection as the API gave it", async () => {
    boot({ [`GET ${PATH}`]: { body: { connection: connected({ verified: true }) } } });
    expect(await apiGetMpesaConnection(T)).toEqual(connected({ verified: true }));
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]!.headers["x-tenant-id"]).toBe(T);
    expect(api.calls[0]!.body).toBeUndefined();
  });

  it("a person who is not the finance administrator gets a refusal the screen can recognise", async () => {
    boot({ [`GET ${PATH}`]: { status: 403, body: { error: { code: "forbidden", message: "Access denied" } } } });
    const err = await failure(() => apiGetMpesaConnection(T));
    expect(isConnectionForbidden(err)).toBe(true);
  });
});

describe("saving the connection", () => {
  const INPUT = { shortcode: "522533", environment: "production", consumer_key: "aliceConsumerKey123", consumer_secret: "aliceConsumerSecret456", passkey: "alicePasskey789abcdef0123456789" } as const;

  it("sends the five fields in the body and nothing in the address, and returns the connection (which holds no secret)", async () => {
    boot({ [`PUT ${PATH}`]: { body: { connection: connected() } } });
    const got = await apiSaveMpesaConnection(T, INPUT);
    expect(got).toEqual(connected());
    const call = api.callsTo(`PUT ${PATH}`)[0]!;
    expect(call.body).toEqual(INPUT);
    expect(call.url).toBe(PATH); // the secrets are never in the address
    expect(JSON.stringify(got)).not.toMatch(/aliceConsumer|alicePasskey/);
  });

  it("passes the API's explanation of a refusal through unchanged", async () => {
    boot({ [`PUT ${PATH}`]: { status: 409, body: { error: { code: "conflict", message: "A payment prompt is still in progress. Try again in a few minutes." } } } });
    const err = await failure(() => apiSaveMpesaConnection(T, INPUT));
    expect(err).toMatchObject({ status: 409, code: "conflict", message: "A payment prompt is still in progress. Try again in a few minutes." });
  });
});

describe("testing the connection", () => {
  it("posts with no body and returns what Safaricom said with the connection as it now stands", async () => {
    boot({ [`POST ${PATH}/test`]: { body: { outcome: "ok", connection: connected({ verified: true, last_test_outcome: "ok" }) } } });
    expect(await apiTestMpesaConnection(T)).toEqual({ outcome: "ok", connection: connected({ verified: true, last_test_outcome: "ok" }) });
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]!.body).toBeUndefined();
  });

  it("reads a refused key as an answer and not as an error", async () => {
    boot({ [`POST ${PATH}/test`]: { body: { outcome: "auth_failed", connection: connected({ last_test_outcome: "auth_failed" }) } } });
    expect((await apiTestMpesaConnection(T)).outcome).toBe("auth_failed");
  });

  it("a school that has not connected yet is a conflict the screen can show", async () => {
    boot({ [`POST ${PATH}/test`]: { status: 409, body: { error: { code: "conflict", message: "This school has not connected M-Pesa yet" } } } });
    expect(await failure(() => apiTestMpesaConnection(T))).toMatchObject({ code: "conflict" });
  });
});

describe("disconnecting", () => {
  it("deletes in the school's path and returns the connection as it now stands", async () => {
    boot({ [`DELETE ${PATH}`]: { body: { connection: connection() } } });
    expect(await apiDisconnectMpesaConnection(T)).toEqual(connection());
    expect(api.calls[0]!.method).toBe("DELETE");
    expect(api.calls[0]!.headers["x-tenant-id"]).toBe(T);
  });
});
