import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend, resetBackend } from "../backend";
import { BASE, createFakeApi, type FakeApi, type FakeCall, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { ApiError } from "./errors";
import {
  apiDisconnectSchoolSmsConnection, apiPlatformSms, apiPlatformSmsConnection, apiSetSchoolSmsConnection, apiSetSchoolSmsLimit, apiSmsMessagesPage, apiSmsStatus,
  apiTestSchoolSmsConnection, type PlatformSmsConnection, type PlatformSmsSchool, type SmsMessage, type SmsStatus,
} from "./smsApi";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const U = "55555555-5555-4555-8555-555555555555";
const S1 = "66666666-6666-4666-8666-666666666666";
const S2 = "77777777-7777-4777-8777-777777777777";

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
  resetBackend();
});

const message = (o: Partial<SmsMessage> = {}): SmsMessage => ({
  id: "88888888-8888-4888-8888-888888888888", purpose: "announcement", source_id: null, guardian_id: null, phone_masked: "07******123", body: "Hello",
  segments: 1, status: "sent", error_code: null, account: "figbloom", provider: "celcom", created_at: "2026-12-23T08:00:00.000Z", sent_at: "2026-12-23T08:00:02.000Z", ...o,
});
const figbloomStatus: SmsStatus = { configured: true, monthly_limit: 1000, used_this_month: 412, remaining: 588, account: "figbloom", provider: "celcom", sender_id: null, limit_applies: true };

describe("the school's text status", () => {
  it("asks in the school's path and header, with no body, and returns the status as the API gave it", async () => {
    const status = figbloomStatus;
    boot({ [`GET /v1/tenants/${T}/sms`]: { body: status } });
    expect(await apiSmsStatus(T)).toEqual(status);
    expect(api.calls).toHaveLength(1);
    expect(api.calls[0]!.headers["x-tenant-id"]).toBe(T);
    expect(api.calls[0]!.headers.authorization).toBe("Bearer tok");
    expect(api.calls[0]!.body).toBeUndefined();
  });

  it("throws the server's refusal, and makes no request when signed out", async () => {
    boot({ [`GET /v1/tenants/${T}/sms`]: { status: 403, body: { error: { code: "forbidden", message: "Not allowed." } } } });
    const err = await apiSmsStatus(T).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(403);

    boot({ [`GET /v1/tenants/${T}/sms`]: { body: {} } }, false);
    await expect(apiSmsStatus(T)).rejects.toMatchObject({ status: 401 });
    expect(api.calls).toHaveLength(0);
  });
});

describe("the school's text log", () => {
  const PATH = `/v1/tenants/${T}/sms/messages`;

  it("asks for the newest page with the purpose filter and cursor only when given, and returns the cursor for the next page", async () => {
    boot({ [`GET ${PATH}`]: { body: { messages: [message()], page: { limit: 200, next_cursor: "c2" } } } });
    const first = await apiSmsMessagesPage(T);
    expect(first.messages).toEqual([message()]);
    expect(first.nextCursor).toBe("c2");
    const q1 = api.calls[0]!.query;
    expect(q1.get("limit")).toBe("200");
    expect(q1.has("purpose")).toBe(false);
    expect(q1.has("cursor")).toBe(false);

    await apiSmsMessagesPage(T, { purpose: "invoice", cursor: "c2", limit: 50 });
    const q2 = api.calls[1]!.query;
    expect(q2.get("purpose")).toBe("invoice");
    expect(q2.get("cursor")).toBe("c2");
    expect(q2.get("limit")).toBe("50");
    expect(api.calls[1]!.headers["x-tenant-id"]).toBe(T);
  });

  it("says there is no next page when the API gives no cursor", async () => {
    boot({ [`GET ${PATH}`]: { body: { messages: [], page: { limit: 200, next_cursor: null } } } });
    expect(await apiSmsMessagesPage(T)).toEqual({ messages: [], nextCursor: null });
  });
});

describe("the platform's text overview", () => {
  it("follows the cursor to every school, and takes the balance from the first page", async () => {
    const school = (id: string, name: string, used: number): PlatformSmsSchool => ({ school_id: id, name, monthly_limit: 1000, used_this_month: used, own_account: null });
    boot({
      "GET /v1/platform/sms": (call: FakeCall) =>
        call.query.get("cursor") === "c2"
          ? { body: { configured: true, balance: null, schools: [school(S2, "Beta School", 5)], page: { limit: 200, next_cursor: null } } }
          : { body: { configured: true, balance: 1234.5, schools: [school(S1, "Alpha School", 412)], page: { limit: 200, next_cursor: "c2" } } },
    });
    const r = await apiPlatformSms();
    expect(r.configured).toBe(true);
    expect(r.balance).toBe(1234.5);
    expect(r.schools.map((s) => s.name)).toEqual(["Alpha School", "Beta School"]);
    expect(api.calls).toHaveLength(2);
    // an identity call: no school header
    expect(api.calls[0]!.headers["x-tenant-id"]).toBeUndefined();
    expect(api.calls[1]!.query.get("cursor")).toBe("c2");
  });

  it("says SMS is off and the balance is unknown when the API does", async () => {
    boot({ "GET /v1/platform/sms": { body: { configured: false, balance: null, schools: [], page: { limit: 200, next_cursor: null } } } });
    expect(await apiPlatformSms()).toEqual({ configured: false, balance: null, schools: [] });
  });
});

describe("setting a school's monthly limit", () => {
  it("sends the number in the body, names the school only in the address, and maps the answer", async () => {
    boot({ [`PUT /v1/platform/schools/${S1}/sms-limit`]: { body: { changed: true, monthly_limit: 2500 } } });
    expect(await apiSetSchoolSmsLimit(S1, 2500)).toEqual({ changed: true, monthlyLimit: 2500 });
    expect(api.calls[0]!.body).toEqual({ monthly_limit: 2500 });
    expect(api.calls[0]!.headers["x-tenant-id"]).toBeUndefined();
  });

  it("sends 0 as 0 (the school cannot send), not as a missing number", async () => {
    boot({ [`PUT /v1/platform/schools/${S1}/sms-limit`]: { body: { changed: true, monthly_limit: 0 } } });
    expect(await apiSetSchoolSmsLimit(S1, 0)).toEqual({ changed: true, monthlyLimit: 0 });
    expect(api.calls[0]!.body).toEqual({ monthly_limit: 0 });
  });

  it("throws the server's refusal", async () => {
    boot({ [`PUT /v1/platform/schools/${S1}/sms-limit`]: { status: 403, body: { error: { code: "forbidden", message: "Platform billing access needed." } } } });
    await expect(apiSetSchoolSmsLimit(S1, 10)).rejects.toMatchObject({ status: 403, message: "Platform billing access needed." });
  });
});

describe("the school's status on its own SMS account", () => {
  it("returns the new fields as the API gave them", async () => {
    const own: SmsStatus = { configured: true, monthly_limit: 1000, used_this_month: 37, remaining: 10_000_000, account: "school", provider: "onfon", sender_id: "KIJANI", limit_applies: false };
    boot({ [`GET /v1/tenants/${T}/sms`]: { body: own } });
    expect(await apiSmsStatus(T)).toEqual(own);
    boot({ [`GET ${`/v1/tenants/${T}/sms/messages`}`]: { body: { messages: [message({ account: "school", provider: "onfon" })], page: { limit: 200, next_cursor: null } } } });
    expect((await apiSmsMessagesPage(T)).messages[0]).toMatchObject({ account: "school", provider: "onfon" });
  });
});

describe("a school's own SMS account (platform)", () => {
  const PATH = `/v1/platform/schools/${S1}/sms-connection`;
  const KEY = "sk_live_THE-SECRET-KEY-123";
  const connection = (o: Partial<PlatformSmsConnection> = {}): PlatformSmsConnection => ({
    provider: "onfon", sender_id: "KIJANI", verified: false, verified_at: null, last_test_outcome: null, last_tested_at: null, updated_at: "2026-12-23T09:00:00.000Z", ...o,
  });
  const input = { provider: "onfon" as const, senderId: "KIJANI", apiKey: KEY, accountId: "4455" };

  it("reads whether this server can keep keys and the school's account, with no school header", async () => {
    boot({ [`GET ${PATH}`]: { body: { available: true, connection: connection() } } });
    expect(await apiPlatformSmsConnection(S1)).toEqual({ available: true, connection: connection() });
    expect(api.calls[0]!.body).toBeUndefined();
    expect(api.calls[0]!.headers["x-tenant-id"]).toBeUndefined();
  });

  it("saves with PUT: the four values in the API's field names, the school only in the address, and returns the saved (untested) account", async () => {
    boot({ [`PUT ${PATH}`]: { body: { available: true, connection: connection() } } });
    expect(await apiSetSchoolSmsConnection(S1, input)).toEqual(connection());
    expect(api.calls[0]!.method).toBe("PUT");
    expect(api.calls[0]!.path).toBe(PATH);
    expect(api.calls[0]!.body).toEqual({ provider: "onfon", sender_id: "KIJANI", api_key: KEY, account_id: "4455" });
    expect(api.calls[0]!.headers["x-tenant-id"]).toBeUndefined();
    expect(api.calls[0]!.url).not.toContain(KEY);
  });

  it("tests with POST and no body, and returns what the provider said", async () => {
    const answer = { outcome: "ok", balance: 1234.5, recorded: true, connection: connection({ verified: true, last_test_outcome: "ok" }) };
    boot({ [`POST ${PATH}/test`]: { body: answer } });
    expect(await apiTestSchoolSmsConnection(S1)).toEqual(answer);
    expect(api.calls[0]!.method).toBe("POST");
    expect(api.calls[0]!.body).toBeUndefined();
    expect(api.calls[0]!.headers["x-tenant-id"]).toBeUndefined();
  });

  it("passes on a refused test with no balance, and a test that was not recorded", async () => {
    boot({ [`POST ${PATH}/test`]: { body: { outcome: "rejected", balance: null, recorded: false, connection: null } } });
    expect(await apiTestSchoolSmsConnection(S1)).toEqual({ outcome: "rejected", balance: null, recorded: false, connection: null });
  });

  it("disconnects with DELETE and returns whether there was an account", async () => {
    boot({ [`DELETE ${PATH}`]: { body: { disconnected: true } } });
    expect(await apiDisconnectSchoolSmsConnection(S1)).toEqual({ disconnected: true });
    expect(api.calls[0]!.method).toBe("DELETE");
    expect(api.calls[0]!.path).toBe(PATH);
    expect(api.calls[0]!.body).toBeUndefined();
    boot({ [`DELETE ${PATH}`]: { body: { disconnected: false } } });
    expect(await apiDisconnectSchoolSmsConnection(S1)).toEqual({ disconnected: false });
  });

  it("throws the server's refusals: 503 (keys cannot be kept), 404 and 409, as ApiErrors", async () => {
    boot({ [`PUT ${PATH}`]: { status: 503, body: { error: { code: "service_unavailable", message: "SMS keys cannot be stored on this server." } } } });
    await expect(apiSetSchoolSmsConnection(S1, input)).rejects.toMatchObject({ status: 503 });
    boot({ [`PUT ${PATH}`]: { status: 404, body: { error: { code: "not_found", message: "No such school." } } } });
    await expect(apiSetSchoolSmsConnection(S1, input)).rejects.toMatchObject({ status: 404, message: "No such school." });
    boot({ [`POST ${PATH}/test`]: { status: 409, body: { error: { code: "conflict", message: "Save the keys again." } } } });
    await expect(apiTestSchoolSmsConnection(S1)).rejects.toMatchObject({ status: 409, message: "Save the keys again." });
    boot({ [`DELETE ${PATH}`]: { status: 403, body: { error: { code: "forbidden", message: "Platform billing access needed." } } } });
    await expect(apiDisconnectSchoolSmsConnection(S1)).rejects.toMatchObject({ status: 403 });
  });

  it("never lets the key into a thrown error's message, whatever went wrong", async () => {
    const failures = [
      { status: 400, body: { error: { code: "validation_error", message: "That does not look right." } } },
      { status: 403, body: { error: { code: "forbidden", message: "Platform billing access needed." } } },
      { status: 500, body: { error: { code: "internal_error", message: "Something went wrong." } } },
      { status: 503, body: { error: { code: "service_unavailable", message: "Cannot store keys." } } },
      { networkError: true },
    ];
    for (const failure of failures) {
      boot({ [`PUT ${PATH}`]: failure });
      const err = await apiSetSchoolSmsConnection(S1, input).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(JSON.stringify({ message: (err as ApiError).message, details: (err as ApiError).details })).not.toContain(KEY);
      expect((err as ApiError).message).not.toContain(KEY);
      expect(String(err)).not.toContain(KEY);
      expect(String(err)).not.toContain("4455");
    }
  });

  it("makes no request when signed out", async () => {
    boot({ [`PUT ${PATH}`]: { body: {} } }, false);
    await expect(apiSetSchoolSmsConnection(S1, input)).rejects.toMatchObject({ status: 401 });
    expect(api.calls).toHaveLength(0);
  });
});
