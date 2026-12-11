import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "../backend";
import { BASE, createFakeApi, type FakeApi, type FakeRoute } from "../testing/fakeApi";
import { apiDeleteOwnAccount } from "./authApi";
import { resetApiClient, setApiAuthHandlers, setApiTokenStore } from "./client";
import { createMemoryTokenStore, type TokenStore } from "./tokenStore";

const U = "33333333-3333-4333-8333-333333333333";

let api: FakeApi;
let store: TokenStore;

function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi(routes);
  store = createMemoryTokenStore({ token: "tok-del", expiresAt: "2099-01-01T00:00:00Z", userId: U });
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(store);
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetApiClient();
  initBackend({ kind: "supabase" });
});

describe("apiDeleteOwnAccount", () => {
  it("sends confirmation and trimmed reason without x-tenant-id, and clears the token store on success", async () => {
    boot({ "POST /v1/auth/me/delete": { body: { deleted: true } } });
    const res = await apiDeleteOwnAccount("  Leaving school  ");
    expect(res).toEqual({ deleted: true });
    const call = api.callsTo("POST /v1/auth/me/delete")[0]!;
    expect(call.body).toEqual({ confirmation: "DELETE", reason: "Leaving school" });
    expect(call.headers["x-tenant-id"]).toBeUndefined();
    expect(store.get()).toBeNull();
  });

  it("omits reason when blank", async () => {
    boot({ "POST /v1/auth/me/delete": { body: { deleted: true } } });
    await apiDeleteOwnAccount("   ");
    expect(api.callsTo("POST /v1/auth/me/delete")[0]!.body).toEqual({ confirmation: "DELETE" });
  });

  it("triggers reauth step-up and retries once, while preserving session on 409 conflict", async () => {
    let calls = 0;
    boot({
      "POST /v1/auth/me/delete": () => {
        calls += 1;
        return calls === 1
          ? { status: 403, body: { error: { code: "reauth_required", message: "Confirm password" } } }
          : { status: 409, body: { error: { code: "conflict", message: "Sole admin" } } };
      },
    });
    const onReauthRequired = vi.fn(async () => true);
    setApiAuthHandlers({ onReauthRequired });

    await expect(apiDeleteOwnAccount()).rejects.toMatchObject({ code: "conflict", status: 409 });
    expect(onReauthRequired).toHaveBeenCalledTimes(1);
    expect(store.get()).not.toBeNull();
  });
});
