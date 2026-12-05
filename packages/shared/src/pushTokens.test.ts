import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "./backend";
import { NotOnApiError } from "./capabilities";
import { deleteDeviceToken, registerDeviceToken } from "./pushTokens";
import * as client from "./supabase";

/**
 * The phone's notification token on the signed-in person's account (FIG-1904, milestone M2: it used to be two Supabase
 * calls inside the phone app). On Supabase these do what those calls did; on the API they say so instead of doing nothing.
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

beforeEach(() => initBackend({ kind: "supabase" }));
afterEach(() => { vi.restoreAllMocks(); initBackend({ kind: "supabase" }); });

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

  it("on the API says it is not there yet, and asks nothing", async () => {
    const spy = vi.spyOn(client, "supabase");
    initBackend({ kind: "api", apiUrl: "https://api.test" });
    await expect(registerDeviceToken("fcm-token", "android")).rejects.toBeInstanceOf(NotOnApiError);
    expect(spy).not.toHaveBeenCalled();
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

  it("on the API says it is not there yet, and asks nothing", async () => {
    const spy = vi.spyOn(client, "supabase");
    initBackend({ kind: "api", apiUrl: "https://api.test" });
    await expect(deleteDeviceToken("fcm-token")).rejects.toBeInstanceOf(NotOnApiError);
    expect(spy).not.toHaveBeenCalled();
  });
});
