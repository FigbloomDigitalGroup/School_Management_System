import AsyncStorage from "@react-native-async-storage/async-storage";
import { apiClient, createMemoryTokenStore, initBackend, resetApiClient, setApiTokenStore, type StoredSession } from "@figbloom/shared";
import { storedLoginKeys, storedUserId } from "./storedLogin";

// FIG-1487 on the API: with no signal the app opens from who the phone saved. The Supabase build reads the login library's key;
// the API build reads the keychain session's own user id.

afterEach(async () => {
  initBackend({ kind: "supabase" });
  resetApiClient();
  await AsyncStorage.clear();
});

const onApiWith = (session: StoredSession | null) => {
  initBackend({ kind: "api", apiUrl: "https://api.example.test" });
  setApiTokenStore(createMemoryTokenStore(session));
};

describe("on a Supabase build", () => {
  beforeEach(() => AsyncStorage.clear());

  it("reads who is signed in from the login library's stored key", async () => {
    await AsyncStorage.setItem("sb-127-auth-token", JSON.stringify({ access_token: "a.b.c", user: { id: "ann" } }));
    expect(await storedUserId()).toBe("ann");
    expect(await storedLoginKeys()).toEqual(["sb-127-auth-token"]);
  });

  it("is null with no login stored", async () => {
    expect(await storedUserId()).toBeNull();
  });
});

describe("on an API build", () => {
  it("answers with the keychain session's user id, with no network", async () => {
    onApiWith({ token: "t", expiresAt: "2999-01-01T00:00:00Z", userId: "api-ann" });
    const fetchSpy = jest.spyOn(globalThis, "fetch");
    expect(await storedUserId()).toBe("api-ann");
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("does not read the Supabase login key", async () => {
    await AsyncStorage.setItem("sb-127-auth-token", JSON.stringify({ access_token: "a.b.c", user: { id: "supabase-ann" } }));
    onApiWith(null);
    expect(await storedUserId()).toBeNull();
  });

  it("is null when nobody is signed in", async () => {
    onApiWith(null);
    expect(await storedUserId()).toBeNull();
  });

  it("is null for a session stored without a user id (nothing to ask the server with no signal)", async () => {
    onApiWith({ token: "t", expiresAt: "2999-01-01T00:00:00Z" });
    expect(await storedUserId()).toBeNull();
  });

  it("still names the person for a session past its expiry, and does not clear it (it is only a question about who it was)", async () => {
    onApiWith({ token: "t", expiresAt: "2000-01-01T00:00:00Z", userId: "api-ann" });
    expect(await storedUserId()).toBe("api-ann");
    expect(apiClient().store.get()?.token).toBe("t");
  });
});
