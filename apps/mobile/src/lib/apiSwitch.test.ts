import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Keychain from "react-native-keychain";
import type { StoredSession } from "@figbloom/shared";
import { clearSessionEnded, sessionEndedReason } from "./apiSessionEnd";
import { API_SWITCH_MARKER, clearLegacySupabaseLogin, prepareApiSession } from "./apiSwitch";
import { KEYCHAIN_SERVICE, createKeychainTokenStore } from "./keychainTokenStore";

// FIG-1907: the first launch of an API build removes the Supabase-era login, once, and never the API session in the keychain.

jest.mock("react-native-keychain", () => ({
  ACCESSIBLE: { AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: "AccessibleAfterFirstUnlockThisDeviceOnly" },
  setGenericPassword: jest.fn(),
  getGenericPassword: jest.fn(),
  resetGenericPassword: jest.fn(),
}));

const setPassword = Keychain.setGenericPassword as unknown as jest.Mock;
const getPassword = Keychain.getGenericPassword as unknown as jest.Mock;
const resetPassword = Keychain.resetGenericPassword as unknown as jest.Mock;

const NOW = Date.parse("2026-12-05T10:00:00Z");
const API_SESSION: StoredSession = { token: "api-token", expiresAt: "2026-12-05T18:00:00Z", userId: "api-user" };

/** What the login library and the app keep in AsyncStorage on a phone that ran the Supabase build. */
const LEGACY = {
  "sb-abcdefgh-auth-token": JSON.stringify({ access_token: "a.b.c", user: { id: "ann" } }),
  "sb-abcdefgh-auth-token-code-verifier": "verifier",
  "figbloom.session.v1.ann": JSON.stringify({ role: "parent" }),
  "figbloom.session.v1.ben": JSON.stringify({ role: "student" }),
};
/** What must stay: other settings, cached figures, the write queue. */
const OTHERS = {
  "figbloom.themePref.v1": "dark",
  "figbloom.parentData.v1.ann": "{}",
  "figbloom.queue.v1": "[]",
  "figbloom.fingerprintUnlock.v1.ann": "on",
};

let kept: string | null;
const newStore = () => createKeychainTokenStore({ now: () => NOW });

beforeEach(async () => {
  await AsyncStorage.clear();
  kept = null;
  setPassword.mockReset().mockImplementation(async (_u: string, password: string) => { kept = password; return { service: KEYCHAIN_SERVICE, storage: "fake" }; });
  getPassword.mockReset().mockImplementation(async () => (kept === null ? false : { username: "session", password: kept, service: KEYCHAIN_SERVICE, storage: "fake" }));
  resetPassword.mockReset().mockImplementation(async () => { kept = null; return true; });
  clearSessionEnded();
});
afterEach(() => jest.restoreAllMocks());

const seed = (items: Record<string, string>) => AsyncStorage.multiSet(Object.entries(items));
const keysNow = async () => [...(await AsyncStorage.getAllKeys())].sort();

describe("clearLegacySupabaseLogin", () => {
  it("removes the old login keys and saved identities, leaves everything else, and sets the marker", async () => {
    await seed({ ...LEGACY, ...OTHERS });
    expect(await clearLegacySupabaseLogin()).toBe(true);
    expect(await keysNow()).toEqual([...Object.keys(OTHERS), API_SWITCH_MARKER].sort());
  });

  it("does nothing the second time, even if the old keys are back (the marker says it was done)", async () => {
    await seed(OTHERS);
    await clearLegacySupabaseLogin();
    await seed(LEGACY);
    expect(await clearLegacySupabaseLogin()).toBe(false);
    expect(await keysNow()).toEqual([...Object.keys(LEGACY), ...Object.keys(OTHERS), API_SWITCH_MARKER].sort());
  });

  it("sets the marker on a phone with no old login (a fresh install), and removes nothing", async () => {
    await seed(OTHERS);
    expect(await clearLegacySupabaseLogin()).toBe(false);
    expect(await AsyncStorage.getItem(API_SWITCH_MARKER)).not.toBeNull();
    expect(await keysNow()).toEqual([...Object.keys(OTHERS), API_SWITCH_MARKER].sort());
  });

  it("never touches the keychain", async () => {
    await seed(LEGACY);
    await clearLegacySupabaseLogin();
    expect(getPassword).not.toHaveBeenCalled();
    expect(setPassword).not.toHaveBeenCalled();
    expect(resetPassword).not.toHaveBeenCalled();
  });

  it("does not throw, and leaves the marker unset so the next launch tries again, when the keys cannot be listed", async () => {
    await seed(LEGACY);
    jest.spyOn(AsyncStorage, "getAllKeys").mockRejectedValueOnce(new Error("storage unavailable"));
    await expect(clearLegacySupabaseLogin()).resolves.toBe(false);
    expect(await AsyncStorage.getItem(API_SWITCH_MARKER)).toBeNull();
    expect(await clearLegacySupabaseLogin()).toBe(true);
    expect(await keysNow()).toEqual([API_SWITCH_MARKER]);
  });

  it("does not throw, and leaves the marker unset, when the removal fails", async () => {
    await seed(LEGACY);
    jest.spyOn(AsyncStorage, "multiRemove").mockRejectedValueOnce(new Error("disk full"));
    await expect(clearLegacySupabaseLogin()).resolves.toBe(false);
    expect(await AsyncStorage.getItem(API_SWITCH_MARKER)).toBeNull();
  });

  it("does not throw when the marker cannot be written", async () => {
    await seed(LEGACY);
    jest.spyOn(AsyncStorage, "setItem").mockRejectedValueOnce(new Error("disk full"));
    await expect(clearLegacySupabaseLogin()).resolves.toBe(false);
  });
});

describe("prepareApiSession", () => {
  it("reads the keychain session into memory and clears the old login, leaving the API session alone", async () => {
    kept = JSON.stringify(API_SESSION);
    await seed({ ...LEGACY, ...OTHERS });
    const store = newStore();
    await prepareApiSession(store);
    expect(store.get()).toEqual(API_SESSION);
    expect(kept).toBe(JSON.stringify(API_SESSION));
    expect(resetPassword).not.toHaveBeenCalled();
    expect(await keysNow()).toEqual([...Object.keys(OTHERS), API_SWITCH_MARKER].sort());
    expect(sessionEndedReason()).toBeNull();
  });

  it("does not finish until the keychain has been read", async () => {
    let release!: (v: unknown) => void;
    getPassword.mockImplementation(() => new Promise((r) => { release = r; }));
    const store = newStore();
    let done = false;
    void prepareApiSession(store).then(() => { done = true; });
    await new Promise<void>((r) => { setTimeout(() => r(), 20); });
    expect(done).toBe(false);
    expect(store.get()).toBeNull();
    release({ username: "session", password: JSON.stringify(API_SESSION), service: KEYCHAIN_SERVICE, storage: "fake" });
    await prepareApiSession(store);
    expect(done).toBe(true);
    expect(store.get()).toEqual(API_SESSION);
  });

  it("gives every caller the same promise and reads once", async () => {
    const store = newStore();
    const first = prepareApiSession(store);
    expect(prepareApiSession(store)).toBe(first);
    await first;
    expect(getPassword).toHaveBeenCalledTimes(1);
  });

  it("still opens the app when the keychain cannot be read and the old login cannot be cleared", async () => {
    getPassword.mockRejectedValue(new Error("keystore unavailable"));
    jest.spyOn(AsyncStorage, "getItem").mockRejectedValue(new Error("storage unavailable"));
    const store = newStore();
    await expect(prepareApiSession(store)).resolves.toBeUndefined();
    expect(store.get()).toBeNull();
  });

  it("reports a session that ran out while the app was closed, so sign-in can say so", async () => {
    kept = JSON.stringify({ ...API_SESSION, expiresAt: "2026-12-05T07:00:00Z" });
    const store = newStore();
    await prepareApiSession(store);
    expect(store.get()).toBeNull();
    expect(sessionEndedReason()).toBe("expired");
  });

  it("says nothing about a phone that was signed out on purpose (nothing in the keychain)", async () => {
    await prepareApiSession(newStore());
    expect(sessionEndedReason()).toBeNull();
  });
});
