// FIG-1907: the build chooses the backend. Nothing set is Supabase, set up exactly as before; BACKEND=api starts the API's
// client with the keychain token store and does not start Supabase, the files service or the functions service.

const supabaseClient = { name: "the supabase client" };

/** Loads src/lib/client.ts fresh, with the build settings given and every shared call that has an effect replaced by a spy. */
function loadClient(settings: { BACKEND?: string; API_URL?: string }) {
  const shared = {
    ...jest.requireActual<typeof import("@figbloom/shared")>("@figbloom/shared"),
    initSupabase: jest.fn(() => supabaseClient),
    loadFilesService: jest.fn(() => Promise.resolve()),
    loadFunctionsService: jest.fn(() => Promise.resolve()),
    initBackend: jest.fn(),
    setApiTokenStore: jest.fn(),
    setApiAuthHandlers: jest.fn(),
  };
  let loaded!: typeof import("./client");
  let store!: typeof import("./keychainTokenStore");
  let hold!: typeof import("./signInHold");
  jest.isolateModules(() => {
    jest.doMock("@figbloom/shared", () => shared);
    jest.doMock("../env", () => ({ SUPABASE_URL: "https://x.supabase.co", SUPABASE_ANON_KEY: "anon-key", ...settings }));
    loaded = jest.requireActual("./client");
    store = jest.requireActual("./keychainTokenStore");
    hold = jest.requireActual("./signInHold");
  });
  return { shared, loaded, store, hold };
}

describe("with no BACKEND set (every build today)", () => {
  it.each([
    ["nothing", undefined],
    ["an empty value", ""],
    ["supabase", "supabase"],
    ["something it does not know", "firebase"],
  ])("is Supabase for %s: the same calls, in the same order, and none for the API", (_name, backend) => {
    const { shared, loaded } = loadClient({ BACKEND: backend, API_URL: "https://api.example.test" });
    expect(shared.initSupabase).toHaveBeenCalledTimes(1);
    expect(shared.initSupabase).toHaveBeenCalledWith({
      url: "https://x.supabase.co",
      anonKey: "anon-key",
      storage: expect.anything(),
      detectSessionInUrl: false,
    });
    expect(shared.loadFilesService).toHaveBeenCalledTimes(1);
    expect(shared.loadFunctionsService).toHaveBeenCalledTimes(1);
    expect(loaded.client).toBe(supabaseClient);
    expect(shared.initBackend).not.toHaveBeenCalled();
    expect(shared.setApiTokenStore).not.toHaveBeenCalled();
    expect(shared.setApiAuthHandlers).not.toHaveBeenCalled();
    const order = [shared.initSupabase, shared.loadFilesService, shared.loadFunctionsService].map((f) => f.mock.invocationCallOrder[0]!);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });
});

describe("with BACKEND=api", () => {
  it("starts the API at API_URL with the keychain token store (behind the sign-in hold) and the phone's handlers", () => {
    const { shared, loaded, hold } = loadClient({ BACKEND: "api", API_URL: "https://api.example.test" });
    expect(shared.initBackend).toHaveBeenCalledWith({ kind: "api", apiUrl: "https://api.example.test" });
    expect(shared.setApiTokenStore).toHaveBeenCalledTimes(1);
    expect(shared.setApiTokenStore).toHaveBeenCalledWith(hold.phoneSessionStore());
    expect(shared.setApiAuthHandlers).toHaveBeenCalledTimes(1);
    expect(Object.keys(shared.setApiAuthHandlers.mock.calls[0]![0])).toEqual(["onSignedOut", "onReauthRequired", "onMfaRequired"]);
    expect(loaded.client).toBeNull();
    // The backend is chosen before the store and the handlers are registered.
    expect(shared.initBackend.mock.invocationCallOrder[0]).toBeLessThan(shared.setApiTokenStore.mock.invocationCallOrder[0]!);
  });

  it("does not start Supabase, the files service or the functions service", () => {
    const { shared } = loadClient({ BACKEND: "api", API_URL: "https://api.example.test" });
    expect(shared.initSupabase).not.toHaveBeenCalled();
    expect(shared.loadFilesService).not.toHaveBeenCalled();
    expect(shared.loadFunctionsService).not.toHaveBeenCalled();
  });

  it("reads the setting without regard to case or spaces, as the shared package does", () => {
    const { shared } = loadClient({ BACKEND: " API ", API_URL: "https://api.example.test" });
    expect(shared.initBackend).toHaveBeenCalledTimes(1);
    expect(shared.initSupabase).not.toHaveBeenCalled();
  });

  it("is the same token store the sign-out and the app's start-up use: outside a sign-in hold it IS the keychain store", () => {
    const { shared, store } = loadClient({ BACKEND: "api", API_URL: "https://api.example.test" });
    const given = shared.setApiTokenStore.mock.calls[0]![0] as import("@figbloom/shared").TokenStore;
    given.set({ token: "t", expiresAt: "2999-01-01T00:00:00.000Z", userId: "u" });
    expect(store.phoneTokenStore().get()).toEqual({ token: "t", expiresAt: "2999-01-01T00:00:00.000Z", userId: "u" });
    given.clear();
    expect(store.phoneTokenStore().get()).toBeNull();
  });
});
