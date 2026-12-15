import { apiClient, apiLoginWithEmail, createMemoryTokenStore, initBackend, resetApiClient, setApiTokenStore, type StoredSession } from "@figbloom/shared";
import { createHoldingTokenStore } from "./signInHold";

// FIG-1907: a sign-in with steps left is kept in memory only. Nothing reaches the keychain store, and nobody (the app) is told,
// until the server says it is complete.

const SESSION: StoredSession = { token: "tok-1", expiresAt: "2999-01-01T00:00:00.000Z", userId: "user-1" };

function setup() {
  const inner = createMemoryTokenStore();
  const store = createHoldingTokenStore(inner);
  const heard = jest.fn();
  store.subscribe(heard);
  return { inner, store, heard };
}

describe("outside a hold", () => {
  it("is the underlying store: a set is kept and announced at once, a clear removes it", () => {
    const { inner, store, heard } = setup();
    store.set(SESSION);
    expect(inner.get()).toEqual(SESSION);
    expect(store.get()).toEqual(SESSION);
    expect(heard).toHaveBeenCalledTimes(1);
    store.clear();
    expect(inner.get()).toBeNull();
    expect(store.get()).toBeNull();
    expect(heard).toHaveBeenCalledTimes(2);
  });
});

describe("during a hold", () => {
  it("keeps a stored session in memory for the client to read, and writes and announces nothing", () => {
    const { inner, store, heard } = setup();
    store.hold();
    store.set(SESSION);
    expect(store.get()).toEqual(SESSION);
    expect(store.holding()).toBe(true);
    expect(inner.get()).toBeNull();
    expect(heard).not.toHaveBeenCalled();
  });

  it("commit writes it through and announces it, once, and stops holding", () => {
    const { inner, store, heard } = setup();
    store.hold();
    store.set(SESSION);
    expect(store.commit()).toBe(true);
    expect(inner.get()).toEqual(SESSION);
    expect(heard).toHaveBeenCalledTimes(1);
    expect(store.holding()).toBe(false);
    // Later changes go straight through again.
    store.clear();
    expect(inner.get()).toBeNull();
    expect(heard).toHaveBeenCalledTimes(2);
  });

  it("commit with nothing held says so and writes nothing", () => {
    const { inner, store, heard } = setup();
    store.hold();
    expect(store.commit()).toBe(false);
    expect(inner.get()).toBeNull();
    expect(heard).not.toHaveBeenCalled();
    expect(store.holding()).toBe(false);
  });

  it("discard forgets what was held and leaves the underlying store as it was", () => {
    const { inner, store, heard } = setup();
    store.hold();
    store.set(SESSION);
    store.discard();
    expect(store.get()).toBeNull();
    expect(inner.get()).toBeNull();
    expect(heard).not.toHaveBeenCalled();
    expect(store.commit()).toBe(false);
  });

  it("a clear (the server ended the session, or the expiry passed) ends the held one too", () => {
    const { store } = setup();
    store.hold();
    store.set(SESSION);
    store.clear();
    expect(store.get()).toBeNull();
    expect(store.commit()).toBe(false);
  });

  it("a second hold starts clean", () => {
    const { store } = setup();
    store.hold();
    store.set(SESSION);
    store.hold();
    expect(store.get()).toBeNull();
  });
});

describe("with the shared API client (the real sign-in call)", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
    resetApiClient();
    initBackend({ kind: "supabase" });
  });

  it("a login made during a hold sends the token on the next call, but only commit opens the app", async () => {
    const inner = createMemoryTokenStore();
    const store = createHoldingTokenStore(inner);
    const heard = jest.fn();
    store.subscribe(heard);
    const seen: Array<{ url: string; auth: string | null }> = [];
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
      const headers = (init?.headers ?? {}) as Record<string, string>;
      seen.push({ url, auth: headers.Authorization ?? null });
      const body = url.endsWith("/v1/auth/login/email")
        ? { token: "tok-1", expiresAt: "2999-01-01T00:00:00.000Z", user: { id: "user-1", full_name: "Grace", email: "g@k.ke", must_change_password: false, platform_role: null } }
        : { user: { id: "user-1" } };
      return { ok: true, status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body) };
    }) as unknown as typeof fetch;
    initBackend({ kind: "api", apiUrl: "https://api.example.test" });
    resetApiClient();
    setApiTokenStore(store);

    store.hold();
    await apiLoginWithEmail("g@k.ke", "pw");
    await apiClient().get("/v1/auth/me", { tenantId: null });

    expect(seen[1]).toEqual({ url: "https://api.example.test/v1/auth/me", auth: "Bearer tok-1" });
    expect(inner.get()).toBeNull();
    expect(heard).not.toHaveBeenCalled();

    store.commit();
    expect(inner.get()?.token).toBe("tok-1");
    expect(heard).toHaveBeenCalledTimes(1);
  });
});
