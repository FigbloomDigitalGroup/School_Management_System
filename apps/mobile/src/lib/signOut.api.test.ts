import { Alert } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as Keychain from "react-native-keychain";
import * as shared from "@figbloom/shared";
import { forgetPushToken } from "../pushNotifications";
import { queue } from "../storage";
import { clearSessionEnded, noteSessionEnded, sessionEndedReason } from "./apiSessionEnd";
import { API_SWITCH_MARKER } from "./apiSwitch";
import { phoneTokenStore } from "./keychainTokenStore";
import { LAST_LOGIN_KEY } from "./lastLogin";
import { signOutOfThisPhone } from "./signOut";

// FIG-1907: signing out on an API build. The notification token comes off the account first (it needs the login), then the server
// is told and the shared client forgets, then the keychain entry goes (and is waited for), then the saved identities. The
// Supabase build's order is pinned by signOut.test.ts, which this slice leaves as it was.

jest.mock("../pushNotifications", () => ({ forgetPushToken: jest.fn() }));
jest.mock("react-native-keychain", () => ({
  ACCESSIBLE: { AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: "AccessibleAfterFirstUnlockThisDeviceOnly" },
  setGenericPassword: jest.fn(),
  getGenericPassword: jest.fn(),
  resetGenericPassword: jest.fn(),
}));
jest.mock("@figbloom/shared", () => ({ ...jest.requireActual("@figbloom/shared"), signOutThisDevice: jest.fn() }));

const forgetToken = forgetPushToken as unknown as jest.Mock;
const endLogin = shared.signOutThisDevice as unknown as jest.Mock;
const setPassword = Keychain.setGenericPassword as unknown as jest.Mock;
const resetPassword = Keychain.resetGenericPassword as unknown as jest.Mock;

const SESSION = { token: "api-token", expiresAt: "2999-01-01T00:00:00Z", userId: "api-ann" };
const SURVIVORS = ["figbloom.fingerprintUnlock.v1.api-ann", "figbloom.themePref.v1", API_SWITCH_MARKER].sort();

let log: string[];
let kept: string | null;

async function storedKeys() {
  return [...(await AsyncStorage.getAllKeys())].filter((key) => key !== "figbloom.queue.v1").sort();
}

beforeEach(async () => {
  await AsyncStorage.clear();
  log = [];
  shared.initBackend({ kind: "api", apiUrl: "https://api.example.test" });
  shared.resetApiClient();
  shared.setApiTokenStore(phoneTokenStore());

  kept = JSON.stringify(SESSION);
  setPassword.mockReset().mockImplementation(async (_u: string, password: string) => { kept = password; return { service: "s", storage: "fake" }; });
  resetPassword.mockReset().mockImplementation(async () => { log.push("keychain cleared"); kept = null; return true; });
  phoneTokenStore().set(SESSION);
  await phoneTokenStore().flush();
  resetPassword.mockClear();
  log = [];

  forgetToken.mockReset().mockImplementation(async () => { log.push("device token removed"); });
  // What the shared client's apiLogout does: tell the server (best effort), then forget the token here.
  endLogin.mockReset().mockImplementation(async () => { log.push("server logout"); phoneTokenStore().clear(); return { error: null }; });
  queue.setUser("api-ann");
  clearSessionEnded();

  await AsyncStorage.multiSet([
    ["figbloom.session.v1.api-ann", "{\"role\":\"parent\"}"],
    [LAST_LOGIN_KEY, "{\"kind\":\"email\",\"email\":\"grace@kijani.sc.ke\"}"],
    ["figbloom.parentData.v1.api-ann", "{}"],
    ["figbloom.themePref.v1", "dark"],
    ["figbloom.fingerprintUnlock.v1.api-ann", "on"],
    [API_SWITCH_MARKER, "2026-12-05T00:00:00Z"],
  ]);
});
afterEach(() => {
  jest.restoreAllMocks();
  shared.initBackend({ kind: "supabase" });
  shared.resetApiClient();
});

const pressButton = (index: number) =>
  jest.spyOn(Alert, "alert").mockImplementation((_title, _message, buttons) => { buttons?.[index]?.onPress?.(); });

describe("signing out on an API build", () => {
  it("removes the device token first, then ends the login, then the keychain entry, and forgets who the phone opened as", async () => {
    await signOutOfThisPhone();
    expect(log[0]).toBe("device token removed");
    expect(log[1]).toBe("server logout");
    expect(log.slice(2).every((step) => step === "keychain cleared")).toBe(true);
    expect(log).toContain("keychain cleared");
    expect(phoneTokenStore().get()).toBeNull();
    expect(kept).toBeNull();
    // Saved identity, sign-in prefill and cached figures go; the marker, and settings that are not the login's, stay.
    expect(await storedKeys()).toEqual(SURVIVORS);
  });

  it("leaves a Supabase-era login key alone (clearing those is the first launch's job, once)", async () => {
    await AsyncStorage.setItem("sb-127-auth-token", JSON.stringify({ user: { id: "old" } }));
    await signOutOfThisPhone();
    expect(endLogin).toHaveBeenCalledTimes(1);
    expect(await AsyncStorage.getItem("sb-127-auth-token")).not.toBeNull();
  });

  it("still signs out when the device token cannot be removed (no signal)", async () => {
    forgetToken.mockRejectedValue(new Error("Network request failed"));
    await signOutOfThisPhone();
    expect(endLogin).toHaveBeenCalledTimes(1);
    expect(phoneTokenStore().get()).toBeNull();
    expect(kept).toBeNull();
    expect(await storedKeys()).toEqual(SURVIVORS);
  });

  it("still clears everything here when the server cannot be told", async () => {
    // apiLogout swallows this itself; this is the case where something beyond it throws, and the person must not stay trapped.
    endLogin.mockRejectedValue(new Error("forgetting the schools failed"));
    await expect(signOutOfThisPhone()).resolves.toBeUndefined();
    expect(phoneTokenStore().get()).toBeNull();
    expect(kept).toBeNull();
    expect(await storedKeys()).toEqual(SURVIVORS);
  });

  it("signs out here when the keychain refuses to remove the entry (the token is gone from memory)", async () => {
    resetPassword.mockReset().mockRejectedValue(new Error("keystore locked"));
    await expect(signOutOfThisPhone()).resolves.toBeUndefined();
    expect(phoneTokenStore().get()).toBeNull();
    expect(await storedKeys()).toEqual(SURVIVORS);
  });

  it("waits for the keychain write that was still in flight, so the old token cannot be written back after the sign-out", async () => {
    let finishWrite!: () => void;
    setPassword.mockReset().mockImplementation(async (_u: string, password: string) => {
      await new Promise<void>((r) => { finishWrite = r; });
      log.push("late write finished");
      kept = password;
      return { service: "s", storage: "fake" };
    });
    phoneTokenStore().set({ ...SESSION, token: "newer-token" });
    const out = signOutOfThisPhone();
    await new Promise<void>((r) => { setTimeout(() => r(), 20); });
    finishWrite();
    await out;
    expect(log.indexOf("late write finished")).toBeLessThan(log.lastIndexOf("keychain cleared"));
    expect(kept).toBeNull();
  });

  it("forgets that the session had ended, so the next sign-in screen carries no notice", async () => {
    noteSessionEnded("unauthorized");
    await signOutOfThisPhone();
    expect(sessionEndedReason()).toBeNull();
  });

  // The queue's own sending on an API build is another slice's: here it simply cannot send, and one write is waiting.
  const oneUnsentWrite = () => {
    jest.spyOn(queue, "flush").mockResolvedValue(undefined as never);
    jest.spyOn(queue, "unsentFor").mockResolvedValue([{ id: "w1" } as never]);
    return jest.spyOn(queue, "forgetUser").mockResolvedValue(undefined as never);
  };

  it("asks first when writes are unsent, and changes nothing (the token stays in the keychain) while the person stays signed in", async () => {
    const forgetUser = oneUnsentWrite();
    const asked = pressButton(0);
    await signOutOfThisPhone();
    expect(asked).toHaveBeenCalledTimes(1);
    expect(forgetToken).not.toHaveBeenCalled();
    expect(endLogin).not.toHaveBeenCalled();
    expect(forgetUser).not.toHaveBeenCalled();
    expect(phoneTokenStore().get()).toEqual(SESSION);
    expect(kept).toBe(JSON.stringify(SESSION));
  });

  it("signs out and deletes this person's unsent writes (found by the keychain session's user id) when they choose to lose them", async () => {
    const forgetUser = oneUnsentWrite();
    pressButton(1);
    await signOutOfThisPhone();
    expect(log[0]).toBe("device token removed");
    expect(phoneTokenStore().get()).toBeNull();
    expect(forgetUser).toHaveBeenCalledWith("api-ann");
  });
});
