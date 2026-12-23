import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend, resetBackend } from "../backend";
import { BASE, createFakeApi, type FakeApi, type FakeCall, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { ApiError } from "./errors";
import { apiPlatformSms, apiSetSchoolSmsLimit, apiSmsMessagesPage, apiSmsStatus, type SmsMessage } from "./smsApi";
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
  segments: 1, status: "sent", error_code: null, created_at: "2026-12-23T08:00:00.000Z", sent_at: "2026-12-23T08:00:02.000Z", ...o,
});

describe("the school's text status", () => {
  it("asks in the school's path and header, with no body, and returns the status as the API gave it", async () => {
    const status = { configured: true, monthly_limit: 1000, used_this_month: 412, remaining: 588 };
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
    const school = (id: string, name: string, used: number) => ({ school_id: id, name, monthly_limit: 1000, used_this_month: used });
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
