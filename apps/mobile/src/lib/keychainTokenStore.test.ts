import * as Keychain from "react-native-keychain";
import type { StoredSession } from "@figbloom/shared";
import { KEYCHAIN_SERVICE, createKeychainTokenStore } from "./keychainTokenStore";

// The API session's token lives in memory and is written through to the keychain (FIG-1907). Here the keychain is a small fake
// the test controls: what it holds, what it fails on, and when each call finishes.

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
const GOOD: StoredSession = { token: "tok-1", expiresAt: "2026-12-05T18:00:00Z", userId: "user-1" };
const OTHER: StoredSession = { token: "tok-2", expiresAt: "2026-12-05T19:00:00Z", userId: "user-2" };

/** What the fake keychain holds for our service: the raw string, or null. */
let kept: string | null;

const newStore = () => createKeychainTokenStore({ now: () => NOW });

beforeEach(() => {
  kept = null;
  setPassword.mockReset().mockImplementation(async (_user: string, password: string) => { kept = password; return { service: KEYCHAIN_SERVICE, storage: "fake" }; });
  getPassword.mockReset().mockImplementation(async () => (kept === null ? false : { username: "session", password: kept, service: KEYCHAIN_SERVICE, storage: "fake" }));
  resetPassword.mockReset().mockImplementation(async () => { kept = null; return true; });
});

/** A call that finishes only when the test says so. */
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => { resolve = r; });
  return { promise, resolve };
}

describe("load", () => {
  it("is empty when the keychain holds nothing", async () => {
    const store = newStore();
    expect(await store.load()).toBe("none");
    expect(store.get()).toBeNull();
    expect(getPassword).toHaveBeenCalledWith({ service: KEYCHAIN_SERVICE });
  });

  it("puts a kept session in memory and tells subscribers", async () => {
    kept = JSON.stringify(GOOD);
    const store = newStore();
    const heard = jest.fn();
    store.subscribe(heard);
    expect(await store.load()).toBe("loaded");
    expect(store.get()).toEqual(GOOD);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("reads the keychain once, however many times it is asked", async () => {
    kept = JSON.stringify(GOOD);
    const store = newStore();
    const [a, b] = await Promise.all([store.load(), store.load()]);
    await store.load();
    expect([a, b]).toEqual(["loaded", "loaded"]);
    expect(getPassword).toHaveBeenCalledTimes(1);
  });

  it("counts text that is not JSON as no session, and removes it", async () => {
    kept = "not json {{";
    const store = newStore();
    expect(await store.load()).toBe("none");
    await store.flush();
    expect(store.get()).toBeNull();
    expect(resetPassword).toHaveBeenCalledWith({ service: KEYCHAIN_SERVICE });
    expect(kept).toBeNull();
  });

  it.each([
    ["an empty token", { token: "", expiresAt: "2026-12-05T18:00:00Z" }],
    ["no token", { expiresAt: "2026-12-05T18:00:00Z" }],
    ["an expiry that is not a date", { token: "t", expiresAt: "soon" }],
    ["a user id that is not text", { token: "t", expiresAt: "2026-12-05T18:00:00Z", userId: 7 }],
    ["JSON that is not an object", "just a string"],
  ])("counts %s as no session, and removes it", async (_name, body) => {
    kept = JSON.stringify(body);
    const store = newStore();
    expect(await store.load()).toBe("none");
    await store.flush();
    expect(store.get()).toBeNull();
    expect(kept).toBeNull();
  });

  it("counts a session whose own expiry has passed as none, says so, and removes it", async () => {
    kept = JSON.stringify({ ...GOOD, expiresAt: "2026-12-05T09:59:59Z" });
    const store = newStore();
    const heard = jest.fn();
    store.subscribe(heard);
    expect(await store.load()).toBe("expired");
    await store.flush();
    expect(store.get()).toBeNull();
    expect(heard).not.toHaveBeenCalled();
    expect(kept).toBeNull();
  });

  it("counts a session that expires this very moment as expired", async () => {
    kept = JSON.stringify({ ...GOOD, expiresAt: new Date(NOW).toISOString() });
    expect(await newStore().load()).toBe("expired");
  });

  it("keeps a session that has no user id", async () => {
    kept = JSON.stringify({ token: "t", expiresAt: "2026-12-05T18:00:00Z" });
    const store = newStore();
    expect(await store.load()).toBe("loaded");
    expect(store.get()).toEqual({ token: "t", expiresAt: "2026-12-05T18:00:00Z" });
  });

  it("is empty for this launch when the keychain cannot be read, and removes nothing", async () => {
    getPassword.mockRejectedValue(new Error("keystore unavailable"));
    const store = newStore();
    await expect(store.load()).resolves.toBe("none");
    await store.flush();
    expect(store.get()).toBeNull();
    expect(resetPassword).not.toHaveBeenCalled();
  });

  it("does not let a slow read overwrite a session set while it was waiting", async () => {
    kept = JSON.stringify(GOOD);
    const slow = deferred<unknown>();
    getPassword.mockImplementation(() => slow.promise);
    const store = newStore();
    const loading = store.load();
    store.set(OTHER);
    slow.resolve({ username: "session", password: JSON.stringify(GOOD), service: KEYCHAIN_SERVICE, storage: "fake" });
    expect(await loading).toBe("none");
    expect(store.get()).toEqual(OTHER);
    await store.flush();
    expect(kept).toBe(JSON.stringify(OTHER));
  });
});

describe("set", () => {
  it("answers from memory at once and writes the session to the keychain, readable with the screen locked", async () => {
    const store = newStore();
    const heard = jest.fn();
    store.subscribe(heard);
    store.set(GOOD);
    expect(store.get()).toEqual(GOOD);
    expect(heard).toHaveBeenCalledTimes(1);
    await store.flush();
    expect(setPassword).toHaveBeenCalledWith("session", JSON.stringify(GOOD), {
      service: KEYCHAIN_SERVICE,
      accessible: "AccessibleAfterFirstUnlockThisDeviceOnly",
    });
    expect(kept).toBe(JSON.stringify(GOOD));
  });

  it("writes only the token, its expiry and the user id", async () => {
    const store = newStore();
    store.set({ ...GOOD, password: "hunter2" } as StoredSession);
    await store.flush();
    // Anything else on the object (here a password that does not belong there) never reaches the keychain.
    expect(JSON.parse(kept ?? "{}")).toEqual({ token: "tok-1", expiresAt: GOOD.expiresAt, userId: "user-1" });
  });

  it("keeps the person signed in for this run when the keychain refuses the write, without throwing", async () => {
    setPassword.mockRejectedValue(new Error("keystore locked"));
    const store = newStore();
    store.set(GOOD);
    await expect(store.flush()).resolves.toBeUndefined();
    expect(store.get()).toEqual(GOOD);
    expect(setPassword).toHaveBeenCalledTimes(2); // one retry, then it gives up quietly
  });

  it("treats an answer of false as a failed write and tries again", async () => {
    setPassword.mockResolvedValueOnce(false);
    const store = newStore();
    store.set(GOOD);
    await store.flush();
    expect(setPassword).toHaveBeenCalledTimes(2);
    expect(kept).toBe(JSON.stringify(GOOD));
  });

  it("recovers on the next change after a write was given up on", async () => {
    setPassword.mockRejectedValueOnce(new Error("locked")).mockRejectedValueOnce(new Error("locked"));
    const store = newStore();
    store.set(GOOD);
    await store.flush();
    expect(kept).toBeNull();
    store.set(OTHER);
    await store.flush();
    expect(kept).toBe(JSON.stringify(OTHER));
  });

  it("ends with the second session in the keychain after two quick sets, however the writes finish", async () => {
    const first = deferred<unknown>();
    setPassword.mockImplementationOnce(async (_u: string, password: string) => { await first.promise; kept = password; return { service: KEYCHAIN_SERVICE, storage: "fake" }; });
    const store = newStore();
    store.set(GOOD);
    store.set(OTHER);
    expect(store.get()).toEqual(OTHER);
    first.resolve(undefined);
    await store.flush();
    expect(kept).toBe(JSON.stringify(OTHER));
  });
});

describe("clear", () => {
  it("forgets the session at once and removes the keychain entry", async () => {
    const store = newStore();
    store.set(GOOD);
    await store.flush();
    const heard = jest.fn();
    store.subscribe(heard);
    store.clear();
    expect(store.get()).toBeNull();
    expect(heard).toHaveBeenCalledTimes(1);
    await store.flush();
    expect(resetPassword).toHaveBeenCalledWith({ service: KEYCHAIN_SERVICE });
    expect(kept).toBeNull();
  });

  it("ends with nothing kept when it comes while a set is still being written", async () => {
    const pending = deferred<unknown>();
    setPassword.mockImplementationOnce(async (_u: string, password: string) => { await pending.promise; kept = password; return { service: KEYCHAIN_SERVICE, storage: "fake" }; });
    const store = newStore();
    store.set(GOOD);
    store.clear();
    expect(store.get()).toBeNull();
    pending.resolve(undefined);
    await store.flush();
    expect(kept).toBeNull();
    // The reset ran after the write finished, never before it.
    expect(resetPassword.mock.invocationCallOrder[0]).toBeGreaterThan(setPassword.mock.invocationCallOrder[0]!);
  });

  it("does not tell subscribers when there was nothing to forget, but still removes a stale keychain entry", async () => {
    kept = JSON.stringify(GOOD);
    getPassword.mockRejectedValue(new Error("unreadable"));
    const store = newStore();
    await store.load();
    const heard = jest.fn();
    store.subscribe(heard);
    store.clear();
    await store.flush();
    expect(heard).not.toHaveBeenCalled();
    expect(kept).toBeNull();
  });

  it("still forgets the session in memory when the keychain refuses to remove the entry", async () => {
    resetPassword.mockRejectedValue(new Error("keystore locked"));
    const store = newStore();
    store.set(GOOD);
    await store.flush();
    store.clear();
    await expect(store.flush()).resolves.toBeUndefined();
    expect(store.get()).toBeNull();
    expect(resetPassword).toHaveBeenCalledTimes(2);
  });

  it("can be followed by a new sign-in, which is what ends up kept", async () => {
    const store = newStore();
    store.set(GOOD);
    store.clear();
    store.set(OTHER);
    await store.flush();
    expect(kept).toBe(JSON.stringify(OTHER));
  });
});

describe("subscribe and flush", () => {
  it("stops telling a listener once it has unsubscribed", () => {
    const store = newStore();
    const heard = jest.fn();
    const stop = store.subscribe(heard);
    store.set(GOOD);
    stop();
    store.set(OTHER);
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("resolves at once when nothing was written", async () => {
    await expect(newStore().flush()).resolves.toBeUndefined();
    expect(setPassword).not.toHaveBeenCalled();
    expect(resetPassword).not.toHaveBeenCalled();
  });
});
