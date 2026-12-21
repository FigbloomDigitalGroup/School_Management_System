// FIG-1907: the phone always starts the API's client at API_URL, with the keychain token store and the phone's auth handlers.

/** Loads src/lib/client.ts fresh, with the build settings given and every shared call that has an effect replaced by a spy. */
function loadClient(settings: { API_URL?: string }) {
  const shared = {
    ...jest.requireActual<typeof import("@figbloom/shared")>("@figbloom/shared"),
    initBackend: jest.fn(),
    setApiTokenStore: jest.fn(),
    setApiAuthHandlers: jest.fn(),
  };
  let store!: typeof import("./keychainTokenStore");
  let hold!: typeof import("./signInHold");
  jest.isolateModules(() => {
    jest.doMock("@figbloom/shared", () => shared);
    jest.doMock("../env", () => ({ ...settings }));
    jest.requireActual("./client");
    store = jest.requireActual("./keychainTokenStore");
    hold = jest.requireActual("./signInHold");
  });
  return { shared, store, hold };
}

describe("starting the API client", () => {
  it("starts the API at API_URL with the keychain token store (behind the sign-in hold) and the phone's handlers", () => {
    const { shared, hold } = loadClient({ API_URL: "https://api.example.test" });
    expect(shared.initBackend).toHaveBeenCalledWith({ kind: "api", apiUrl: "https://api.example.test" });
    expect(shared.setApiTokenStore).toHaveBeenCalledTimes(1);
    expect(shared.setApiTokenStore).toHaveBeenCalledWith(hold.phoneSessionStore());
    expect(shared.setApiAuthHandlers).toHaveBeenCalledTimes(1);
    expect(Object.keys(shared.setApiAuthHandlers.mock.calls[0]![0])).toEqual(["onSignedOut", "onReauthRequired", "onMfaRequired"]);
    // The backend is chosen before the store and the handlers are registered.
    expect(shared.initBackend.mock.invocationCallOrder[0]).toBeLessThan(shared.setApiTokenStore.mock.invocationCallOrder[0]!);
  });

  it("is the same token store the sign-out and the app's start-up use: outside a sign-in hold it IS the keychain store", () => {
    const { shared, store } = loadClient({ API_URL: "https://api.example.test" });
    const given = shared.setApiTokenStore.mock.calls[0]![0] as import("@figbloom/shared").TokenStore;
    given.set({ token: "t", expiresAt: "2999-01-01T00:00:00.000Z", userId: "u" });
    expect(store.phoneTokenStore().get()).toEqual({ token: "t", expiresAt: "2999-01-01T00:00:00.000Z", userId: "u" });
    given.clear();
    expect(store.phoneTokenStore().get()).toBeNull();
  });
});
