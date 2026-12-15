import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "../backend";
import { BASE, createFakeApi, type FakeApi, type FakeRoute } from "../testing/fakeApi";
import { apiListMySessions, apiLoginWithEmail, apiLoginWithLoginId, apiRevokeMySession } from "./authApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const U = "33333333-3333-4333-8333-333333333333";
const S1 = "44444444-4444-4444-8444-444444444444";
const S2 = "55555555-5555-4555-8555-555555555555";

const USER = {
  id: U,
  full_name: "Mary Wanjiku",
  email: "mary@example.com",
  phone: null,
  second_phone: null,
  avatar_object_id: null,
  must_change_password: false,
  platform_role: null,
};

let api: FakeApi;

function boot(routes: Record<string, FakeRoute>, withToken = true) {
  api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(
    createMemoryTokenStore(
      withToken ? { token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: U } : null,
    ),
  );
  setApiActiveTenant(T);
  return api;
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetApiClient();
  initBackend({ kind: "supabase" });
});

describe("authApi device sessions", () => {
  it("sends optional client descriptor on email and login-id logins without a tenant header", async () => {
    boot(
      {
        "POST /v1/auth/login/email": {
          body: { token: "t1", expiresAt: "2099-01-01T00:00:00Z", user: USER, activeTenantId: T, sessionKind: "device" },
        },
        "POST /v1/auth/login/login-id": {
          body: { token: "t2", expiresAt: "2099-01-01T00:00:00Z", user: USER, activeTenantId: T, sessionKind: "device" },
        },
      },
      false,
    );

    await apiLoginWithEmail("mary@example.com", "pw", { kind: "device", label: "Android phone" });
    await apiLoginWithLoginId(T, "PT-0001", "pw", { kind: "device", label: "Android phone" });

    const emailCall = api.callsTo("POST /v1/auth/login/email")[0]!;
    expect(emailCall.body).toEqual({
      email: "mary@example.com",
      password: "pw",
      client: { kind: "device", label: "Android phone" },
    });
    expect(emailCall.headers["x-tenant-id"]).toBeUndefined();

    const idCall = api.callsTo("POST /v1/auth/login/login-id")[0]!;
    expect(idCall.body).toEqual({
      tenantId: T,
      loginId: "PT-0001",
      password: "pw",
      client: { kind: "device", label: "Android phone" },
    });
    expect(idCall.headers["x-tenant-id"]).toBeUndefined();
  });

  it("lists and revokes caller sessions through /v1/me/sessions", async () => {
    boot({
      "GET /v1/me/sessions": {
        body: {
          sessions: [
            {
              id: S1,
              kind: "device",
              deviceLabel: "Android phone",
              createdAt: "2026-12-14T08:00:00.000Z",
              lastSeenAt: "2026-12-14T10:00:00.000Z",
              expiresAt: "2027-01-13T08:00:00.000Z",
              current: true,
            },
            {
              id: S2,
              kind: "web",
              deviceLabel: null,
              createdAt: "2026-12-14T07:00:00.000Z",
              lastSeenAt: "2026-12-14T07:30:00.000Z",
              expiresAt: "2026-12-14T15:00:00.000Z",
              current: false,
            },
          ],
        },
      },
      [`DELETE /v1/me/sessions/${S2}`]: { body: { ok: true } },
    });

    const sessions = await apiListMySessions();
    expect(sessions).toHaveLength(2);
    expect(sessions[0]!.current).toBe(true);
    expect(api.callsTo("GET /v1/me/sessions")[0]!.headers["x-tenant-id"]).toBeUndefined();

    await apiRevokeMySession(S2);
    expect(api.callsTo(`DELETE /v1/me/sessions/${S2}`)).toHaveLength(1);
    expect(api.callsTo(`DELETE /v1/me/sessions/${S2}`)[0]!.headers["x-tenant-id"]).toBeUndefined();
  });
});
