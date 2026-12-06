import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { resetApiClient, setApiTokenStore } from "./api/client";
import { createMemoryTokenStore } from "./api/tokenStore";
import { initBackend } from "./backend";
import { deleteDeviceToken, initDeviceTokenStore, registerDeviceToken, resetDeviceTokenStore } from "./pushTokens";
import * as client from "./supabase";
import { BASE, createFakeApi, type FakeApi, type FakeReply, type FakeRoute } from "./testing/fakeApi";

/**
 * The phone's notification token on the signed-in person's account (FIG-1904, milestone M2: it used to be two Supabase
 * calls inside the phone app). On Supabase these do what those calls did; on the API (M3) they register with
 * POST /v1/me/device-tokens, keep the id the API answers, and revoke by that id.
 */

interface Calls { table?: string; upsert?: { row: unknown; options: unknown }; deleteEq?: [string, unknown] }

function fakeSupabase(options: { user?: { id: string } | null; deleteError?: { message: string } | null } = {}) {
  const calls: Calls = {};
  const auth = { getUser: vi.fn(async () => ({ data: { user: options.user === undefined ? { id: "u1" } : options.user }, error: null })) };
  const from = (table: string) => {
    calls.table = table;
    return {
      upsert: vi.fn(async (row: unknown, opts: unknown) => { calls.upsert = { row, options: opts }; return { error: null }; }),
      delete: () => ({ eq: async (column: string, value: unknown) => { calls.deleteEq = [column, value]; return { error: options.deleteError ?? null }; } }),
    };
  };
  vi.spyOn(client, "supabase").mockReturnValue({ auth, from } as unknown as ReturnType<typeof client.supabase>);
  return calls;
}

beforeEach(() => { initBackend({ kind: "supabase" }); resetDeviceTokenStore(); });
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetApiClient();
  resetDeviceTokenStore();
  initBackend({ kind: "supabase" });
});

describe("registerDeviceToken", () => {
  it("puts the token on the signed-in person's account, moving it if another account held it", async () => {
    const calls = fakeSupabase({ user: { id: "u1" } });
    await registerDeviceToken("fcm-token", "android");
    expect(calls.table).toBe("device_tokens");
    expect(calls.upsert).toEqual({ row: { profile_id: "u1", token: "fcm-token", platform: "android" }, options: { onConflict: "token" } });
  });

  it("does nothing when nobody is signed in", async () => {
    const calls = fakeSupabase({ user: null });
    await registerDeviceToken("fcm-token", "android");
    expect(calls.upsert).toBeUndefined();
  });

});

describe("deleteDeviceToken", () => {
  it("deletes the row holding that token", async () => {
    const calls = fakeSupabase();
    await deleteDeviceToken("fcm-token");
    expect(calls.table).toBe("device_tokens");
    expect(calls.deleteEq).toEqual(["token", "fcm-token"]);
  });

  it("throws the database's message when it cannot (no signal): the phone signs out anyway", async () => {
    fakeSupabase({ deleteError: { message: "Network request failed" } });
    await expect(deleteDeviceToken("fcm-token")).rejects.toThrow("Network request failed");
  });

});

// ---------------------------------------------------------------- on the API

const U = "33333333-3333-4333-8333-333333333333";
const ID1 = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const ID2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const TOKEN_A = "fcm-token-aaaaaaaaaaaaaaaa";
const TOKEN_B = "fcm-token-bbbbbbbbbbbbbbbb";

/** A storage that outlives "the app": two calls of initDeviceTokenStore with the same object are two runs on one phone. */
function diskStore() {
  const data = new Map<string, string>();
  return { data, getItem: async (k: string) => data.get(k) ?? null, setItem: async (k: string, v: string) => { data.set(k, v); } };
}

function bootApi(routes: Record<string, FakeRoute>, signedIn = true): FakeApi {
  const api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(createMemoryTokenStore(signedIn ? { token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: U } : null));
  return api;
}

const registered = (id: string): FakeReply => ({ status: 201, body: { device_token: { id, platform: "android" } } });
const REVOKE = (id: string) => `POST /v1/me/device-tokens/${id}/revoke`;

describe("registerDeviceToken on the API", () => {
  it("posts the token and platform, with no school, and asks Supabase nothing", async () => {
    const spy = vi.spyOn(client, "supabase");
    const api = bootApi({ "POST /v1/me/device-tokens": registered(ID1) });
    await registerDeviceToken(TOKEN_A, "android");
    expect(api.callsTo("POST /v1/me/device-tokens")).toHaveLength(1);
    const call = api.callsTo("POST /v1/me/device-tokens")[0]!;
    expect(call.body).toEqual({ token: TOKEN_A, platform: "android" });
    expect(call.headers["x-tenant-id"]).toBeUndefined();
    expect(call.headers.authorization).toBe("Bearer tok");
    expect(spy).not.toHaveBeenCalled();
  });

  it("sends platform ios as ios", async () => {
    const api = bootApi({ "POST /v1/me/device-tokens": registered(ID1) });
    await registerDeviceToken(TOKEN_A, "ios");
    expect(api.callsTo("POST /v1/me/device-tokens")[0]!.body).toEqual({ token: TOKEN_A, platform: "ios" });
  });

  it("does nothing when nobody is signed in", async () => {
    const api = bootApi({ "POST /v1/me/device-tokens": registered(ID1) }, false);
    await registerDeviceToken(TOKEN_A, "android");
    expect(api.calls).toHaveLength(0);
  });

  it("keeps the id on disk, so a revoke after the app was restarted still finds it", async () => {
    const disk = diskStore();
    initDeviceTokenStore(disk);
    bootApi({ "POST /v1/me/device-tokens": registered(ID1) });
    await registerDeviceToken(TOKEN_A, "android");
    expect(JSON.parse(disk.data.get("figbloom.deviceTokenIds")!)).toEqual({ [TOKEN_A]: ID1 });

    // The app is closed and opened again: nothing in memory, the same storage.
    resetDeviceTokenStore();
    initDeviceTokenStore(disk);
    const api = bootApi({ [REVOKE(ID1)]: { status: 204 } });
    await deleteDeviceToken(TOKEN_A);
    expect(api.callsTo(REVOKE(ID1))).toHaveLength(1);
    expect(JSON.parse(disk.data.get("figbloom.deviceTokenIds")!)).toEqual({});
  });

  it("registering the same token twice keeps one id, the newest (the API replaces the row and answers a new id)", async () => {
    const disk = diskStore();
    initDeviceTokenStore(disk);
    let n = 0;
    const api = bootApi({ "POST /v1/me/device-tokens": () => registered(n++ === 0 ? ID1 : ID2) });
    await registerDeviceToken(TOKEN_A, "android");
    await registerDeviceToken(TOKEN_A, "android");
    expect(JSON.parse(disk.data.get("figbloom.deviceTokenIds")!)).toEqual({ [TOKEN_A]: ID2 });
    // The first id's row no longer exists on the server, so no revoke is sent for it.
    expect(api.calls.filter((c) => c.url.endsWith("/revoke"))).toHaveLength(0);
  });

  it("the same token asked twice at once is one call", async () => {
    const api = bootApi({ "POST /v1/me/device-tokens": registered(ID1) });
    await Promise.all([registerDeviceToken(TOKEN_A, "android"), registerDeviceToken(TOKEN_A, "android")]);
    expect(api.callsTo("POST /v1/me/device-tokens")).toHaveLength(1);
  });

  it("when Firebase hands out a new token, registers it and revokes the row of the old one", async () => {
    const disk = diskStore();
    initDeviceTokenStore(disk);
    const api = bootApi({
      "POST /v1/me/device-tokens": (call) => registered((call.body as { token: string }).token === TOKEN_A ? ID1 : ID2),
      [REVOKE(ID1)]: { status: 204 },
    });
    await registerDeviceToken(TOKEN_A, "android");
    await registerDeviceToken(TOKEN_B, "android");
    expect(api.callsTo(REVOKE(ID1))).toHaveLength(1);
    expect(JSON.parse(disk.data.get("figbloom.deviceTokenIds")!)).toEqual({ [TOKEN_B]: ID2 });
  });

  it("an old row that cannot be revoked now (no signal) is tried again at the next register, and the new token is kept", async () => {
    const disk = diskStore();
    initDeviceTokenStore(disk);
    const api = bootApi({
      "POST /v1/me/device-tokens": (call) => registered((call.body as { token: string }).token === TOKEN_A ? ID1 : ID2),
      [REVOKE(ID1)]: { networkError: true },
    });
    await registerDeviceToken(TOKEN_A, "android");
    await registerDeviceToken(TOKEN_B, "android");
    expect(JSON.parse(disk.data.get("figbloom.deviceTokenIds")!)).toEqual({ [TOKEN_B]: ID2, [TOKEN_A]: ID1 });
    api.on(REVOKE(ID1), { status: 404, body: { error: { code: "not_found", message: "gone" } } });
    await registerDeviceToken(TOKEN_B, "android");
    expect(api.callsTo(REVOKE(ID1))).toHaveLength(2);
    expect(JSON.parse(disk.data.get("figbloom.deviceTokenIds")!)).toEqual({ [TOKEN_B]: ID2 });
  });

  it("throws when the API cannot be reached, and keeps what it had", async () => {
    const disk = diskStore();
    disk.data.set("figbloom.deviceTokenIds", JSON.stringify({ [TOKEN_A]: ID1 }));
    initDeviceTokenStore(disk);
    bootApi({ "POST /v1/me/device-tokens": { networkError: true } });
    await expect(registerDeviceToken(TOKEN_A, "android")).rejects.toMatchObject({ code: "network_error" });
    expect(JSON.parse(disk.data.get("figbloom.deviceTokenIds")!)).toEqual({ [TOKEN_A]: ID1 });
  });

  it("works with no storage given (ids kept for this run only)", async () => {
    bootApi({ "POST /v1/me/device-tokens": registered(ID1), [REVOKE(ID1)]: { status: 204 } });
    await registerDeviceToken(TOKEN_A, "android");
    await expect(deleteDeviceToken(TOKEN_A)).resolves.toBeUndefined();
  });

  it("an unreadable stored list counts as empty", async () => {
    initDeviceTokenStore({ getItem: async () => "{not json", setItem: async () => {} });
    const api = bootApi({ "POST /v1/me/device-tokens": registered(ID1) });
    await expect(registerDeviceToken(TOKEN_A, "android")).resolves.toBeUndefined();
    expect(api.callsTo("POST /v1/me/device-tokens")).toHaveLength(1);
  });
});

describe("deleteDeviceToken on the API", () => {
  it("revokes by the id kept for that token (revoke, not delete: the API keeps who held it and when it was taken off)", async () => {
    const disk = diskStore();
    disk.data.set("figbloom.deviceTokenIds", JSON.stringify({ [TOKEN_A]: ID1 }));
    initDeviceTokenStore(disk);
    const spy = vi.spyOn(client, "supabase");
    const api = bootApi({ [REVOKE(ID1)]: { status: 204 } });
    await deleteDeviceToken(TOKEN_A);
    expect(api.calls.map((c) => `${c.method} ${c.path}`)).toEqual([`POST /v1/me/device-tokens/${ID1}/revoke`]);
    expect(JSON.parse(disk.data.get("figbloom.deviceTokenIds")!)).toEqual({});
    expect(spy).not.toHaveBeenCalled();
  });

  it("is a harmless nothing for a token this phone never registered: no call, no error", async () => {
    const api = bootApi({});
    await expect(deleteDeviceToken(TOKEN_A)).resolves.toBeUndefined();
    expect(api.calls).toHaveLength(0);
  });

  it("is done, not an error, when the API no longer knows the id (404: already revoked or held by someone else)", async () => {
    const disk = diskStore();
    disk.data.set("figbloom.deviceTokenIds", JSON.stringify({ [TOKEN_A]: ID1 }));
    initDeviceTokenStore(disk);
    bootApi({ [REVOKE(ID1)]: { status: 404, body: { error: { code: "not_found", message: "Device token not found" } } } });
    await expect(deleteDeviceToken(TOKEN_A)).resolves.toBeUndefined();
    expect(JSON.parse(disk.data.get("figbloom.deviceTokenIds")!)).toEqual({});
  });

  it("throws when it cannot (no signal), and keeps the id: the phone signs out anyway", async () => {
    const disk = diskStore();
    disk.data.set("figbloom.deviceTokenIds", JSON.stringify({ [TOKEN_A]: ID1 }));
    initDeviceTokenStore(disk);
    bootApi({ [REVOKE(ID1)]: { networkError: true } });
    await expect(deleteDeviceToken(TOKEN_A)).rejects.toMatchObject({ code: "network_error" });
    expect(JSON.parse(disk.data.get("figbloom.deviceTokenIds")!)).toEqual({ [TOKEN_A]: ID1 });
  });

  it("throws on a server error too", async () => {
    const disk = diskStore();
    disk.data.set("figbloom.deviceTokenIds", JSON.stringify({ [TOKEN_A]: ID1 }));
    initDeviceTokenStore(disk);
    bootApi({ [REVOKE(ID1)]: { status: 500, body: { error: { code: "internal_error", message: "boom" } } } });
    await expect(deleteDeviceToken(TOKEN_A)).rejects.toMatchObject({ status: 500 });
  });

  it("waits for a register still on its way, then revokes the id it got", async () => {
    const disk = diskStore();
    initDeviceTokenStore(disk);
    const api = bootApi({ "POST /v1/me/device-tokens": registered(ID1), [REVOKE(ID1)]: { status: 204 } });
    const reg = registerDeviceToken(TOKEN_A, "android");
    await deleteDeviceToken(TOKEN_A);
    await reg;
    expect(api.callsTo(REVOKE(ID1))).toHaveLength(1);
    expect(JSON.parse(disk.data.get("figbloom.deviceTokenIds")!)).toEqual({});
  });
});
