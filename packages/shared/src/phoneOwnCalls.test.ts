import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "./backend";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./api/client";
import { setApiActiveRole } from "./api/ownLearner";
import { forgetApiSchools } from "./api/sessionApi";
import { createMemoryTokenStore, type TokenStore } from "./api/tokenStore";
import { BASE, createFakeApi, type FakeRoute } from "./testing/fakeApi";
import { fetchLearnerHome } from "./learners";
import { fetchMyAccountSummary } from "./profile";
import { requireMyUserId, signOutThisDevice } from "./session";

/**
 * The phone app used to call the old backend itself for these (FIG-1904, milestone M2). They are shared functions now, so the
 * phone can move to the API in one place later. Where the API has nothing that answers the same, it says so (NotOnApiError)
 * instead of doing nothing.
 */

const USER = "99999999-9999-4999-8999-999999999999";
const SCHOOL = "11111111-1111-4111-8111-111111111111";
const SESSION = { token: "tok-1", expiresAt: "2099-01-01T00:00:00.000Z", userId: USER };
let store: TokenStore;

function bootApi(routes: Record<string, FakeRoute>, session: typeof SESSION | null = SESSION) {
  const api = createFakeApi(routes);
  store = createMemoryTokenStore(session ?? undefined);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  forgetApiSchools();
  setApiTokenStore(store);
  return api;
}

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); resetApiClient(); });

// ---------------------------------------------------------------- who is signed in

describe("requireMyUserId", () => {
  it("on the API answers from who the server says is signed in, and throws when no login is kept", async () => {
    const user = { id: USER, full_name: "Wanjiru", email: "w@school.test", must_change_password: false, platform_role: null };
    bootApi({ "GET /v1/auth/me": { body: { user, session: {}, memberships: [], membershipsComplete: true, authz: null } } });
    expect(await requireMyUserId()).toBe(USER);

    bootApi({}, null);
    await expect(requireMyUserId()).rejects.toThrow("You are not signed in.");
  });
});

describe("signOutThisDevice", () => {
  it("on the API tells the server, forgets the login here and answers no error", async () => {
    const api = bootApi({ "POST /v1/auth/logout": { body: { ok: true } } });
    expect(await signOutThisDevice()).toEqual({ error: null });
    expect(api.callsTo("POST /v1/auth/logout")).toHaveLength(1);
    expect(store.get()).toBeNull();
  });

  it("on the API forgets the login even when the server cannot be reached", async () => {
    bootApi({ "POST /v1/auth/logout": { networkError: true } });
    expect(await signOutThisDevice()).toEqual({ error: null });
    expect(store.get()).toBeNull();
  });
});

// ---------------------------------------------------------------- the Account screens

describe("fetchMyAccountSummary", () => {
  it("on the API reads the person from GET /auth/me and the school's name from the school being used", async () => {
    const api = bootApi({
      "GET /v1/auth/me": { body: { user: { id: USER, full_name: "Rose Atieno", phone: "0712345678", email: "rose@school.test" }, memberships: [], authz: null } },
      [`GET /v1/tenants/${SCHOOL}`]: { body: { id: SCHOOL, name: "Alliance Girls" } },
    });
    setApiActiveTenant(SCHOOL);
    expect(await fetchMyAccountSummary("u1")).toEqual({ fullName: "Rose Atieno", phone: "0712345678", tenantName: "Alliance Girls" });
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual(["GET /v1/auth/me", `GET /v1/tenants/${SCHOOL}`]);
  });

  it("on the API asks no school when none is open, answers no phone for a person with none, and leaves the name null when the school cannot be read", async () => {
    const api = bootApi({ "GET /v1/auth/me": { body: { user: { id: USER, full_name: "Rose Atieno", phone: null }, memberships: [], authz: null } } });
    expect(await fetchMyAccountSummary("u1")).toEqual({ fullName: "Rose Atieno", phone: null, tenantName: null });
    expect(api.calls.map((c) => c.path)).toEqual(["/v1/auth/me"]);
    setApiActiveTenant(SCHOOL);
    api.on(`GET /v1/tenants/${SCHOOL}`, { status: 403, body: { error: { code: "forbidden", message: "no" } } });
    expect((await fetchMyAccountSummary("u1")).tenantName).toBeNull();
  });
});

// ---------------------------------------------------------------- the parent's health card and the teacher's live class

describe("fetchLearnerHome", () => {
  const HOME = { home_address: "Plot 4", home_landmark: "Blue gate", home_lat: -1.29, home_lng: 36.82 };

  it("on the API reads the child's home fields from GET /me/children (and returns null when missing or student)", async () => {
    const api = bootApi({
      [`GET /v1/tenants/${SCHOOL}/me/children`]: {
        body: {
          children: [{
            learner_id: "s1", full_name: "Amina", admission_no: "A1", boarding: false,
            relationship: "mother", is_primary_payer: true, class: null,
            ...HOME,
          }],
        },
      },
    });
    setApiActiveTenant(SCHOOL);
    setApiActiveRole("parent");
    expect(await fetchLearnerHome("s1")).toEqual(HOME);
    expect(await fetchLearnerHome("missing")).toBeNull();
    setApiActiveRole("student");
    expect(await fetchLearnerHome("s1")).toBeNull();
    setApiActiveRole(null);
    expect(api.callsTo(`GET /v1/tenants/${SCHOOL}/me/children`)).toHaveLength(2);
  });
});
