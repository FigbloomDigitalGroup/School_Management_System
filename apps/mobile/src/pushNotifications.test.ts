import AsyncStorage from "@react-native-async-storage/async-storage";
import { PermissionsAndroid, Platform } from "react-native";
import { getToken, onTokenRefresh } from "@react-native-firebase/messaging";
import * as shared from "@figbloom/shared";
import { forgetPushToken, registerPushToken } from "./pushNotifications";

// FIG-1907 (phone M3): on the API build the phone's token is registered through the API and revoked by the id it answers.
// The shared package does that (and has its own tests); this file is the phone's part: it gives the shared code the phone's
// storage, and a new token from Firebase must never become an unhandled rejection.

jest.mock("@react-native-firebase/messaging", () => ({
  AuthorizationStatus: { AUTHORIZED: 1, PROVISIONAL: 2 },
  getMessaging: jest.fn(() => ({})),
  getToken: jest.fn(),
  onTokenRefresh: jest.fn(),
  requestPermission: jest.fn(async () => 1),
}));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  registerDeviceToken: jest.fn(),
  deleteDeviceToken: jest.fn(),
}));

const register = shared.registerDeviceToken as unknown as jest.Mock;
const remove = shared.deleteDeviceToken as unknown as jest.Mock;
const fcmToken = getToken as unknown as jest.Mock;
const listen = onTokenRefresh as unknown as jest.Mock;
// Node's process object (the phone's tsconfig has no Node types): where an unhandled rejection is reported.
const nodeProcess = (globalThis as unknown as { process: { on(e: string, f: () => void): void; off(e: string, f: () => void): void } }).process;

beforeEach(() => {
  jest.replaceProperty(Platform, "OS", "android");
  jest.spyOn(Platform, "Version", "get").mockReturnValue(34);
  jest.spyOn(PermissionsAndroid, "request").mockResolvedValue("granted");
  register.mockReset().mockResolvedValue(undefined);
  remove.mockReset().mockResolvedValue(undefined);
  fcmToken.mockReset().mockResolvedValue("fcm-token-one-0000000");
  listen.mockReset().mockReturnValue(jest.fn());
});
afterEach(() => jest.restoreAllMocks());

/** The function the phone handed to Firebase to call when the token changes. */
const refreshHandler = () => listen.mock.calls[listen.mock.calls.length - 1][1] as (token: string) => void;

describe("registerPushToken", () => {
  it("registers this phone's token as android", async () => {
    await registerPushToken();
    expect(register).toHaveBeenCalledWith("fcm-token-one-0000000", "android");
  });

  it("does nothing off Android (iOS has no push credentials yet)", async () => {
    jest.replaceProperty(Platform, "OS", "ios");
    await registerPushToken();
    expect(register).not.toHaveBeenCalled();
    expect(listen).not.toHaveBeenCalled();
  });

  it("swallows a failed register (no signal, the API refusing): push is never a gate", async () => {
    register.mockRejectedValue(new Error("Can't reach the server."));
    await expect(registerPushToken()).resolves.toBeUndefined();
  });

  it("a failed first register does not stop the phone from hearing about a new token", async () => {
    register.mockRejectedValueOnce(new Error("Can't reach the server."));
    await registerPushToken();
    expect(listen).toHaveBeenCalledTimes(1);
    refreshHandler()("fcm-token-two-0000000");
    await Promise.resolve();
    expect(register).toHaveBeenLastCalledWith("fcm-token-two-0000000", "android");
  });

  it("registers the new token when Firebase hands one out", async () => {
    await registerPushToken();
    refreshHandler()("fcm-token-two-0000000");
    await Promise.resolve();
    expect(register).toHaveBeenLastCalledWith("fcm-token-two-0000000", "android");
  });

  it("a new token that cannot be saved is not an unhandled rejection", async () => {
    const unhandled = jest.fn();
    nodeProcess.on("unhandledRejection", unhandled);
    try {
      await registerPushToken();
      register.mockRejectedValue(new Error("Can't reach the server."));
      refreshHandler()("fcm-token-two-0000000");
      // A turn of the event loop is where Node reports an unhandled rejection.
      await new Promise<void>((resolve) => setTimeout(() => resolve(), 10));
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      nodeProcess.off("unhandledRejection", unhandled);
    }
  });

  it("listens once, not once per sign-in: the earlier listener is switched off first", async () => {
    const stopFirst = jest.fn();
    listen.mockReturnValueOnce(stopFirst);
    await registerPushToken();
    expect(stopFirst).not.toHaveBeenCalled();
    await registerPushToken();
    expect(stopFirst).toHaveBeenCalledTimes(1);
  });

  it("does not register when the person declines the notification permission", async () => {
    (PermissionsAndroid.request as jest.Mock).mockResolvedValue("denied");
    await registerPushToken();
    expect(register).not.toHaveBeenCalled();
  });
});

describe("forgetPushToken", () => {
  it("takes this phone's current token off the account", async () => {
    await forgetPushToken();
    expect(remove).toHaveBeenCalledWith("fcm-token-one-0000000");
  });

  it("throws when it cannot (the sign-out path swallows it and signs out anyway)", async () => {
    remove.mockRejectedValue(new Error("Can't reach the server."));
    await expect(forgetPushToken()).rejects.toThrow("Can't reach the server.");
  });

  it("does nothing off Android", async () => {
    jest.replaceProperty(Platform, "OS", "ios");
    await forgetPushToken();
    expect(remove).not.toHaveBeenCalled();
  });
});

describe("the phone's storage", () => {
  it("is the one the shared code keeps its ids in (AsyncStorage), so a sign-out after a restart finds them", async () => {
    // The module gave AsyncStorage to the shared package when it loaded. Prove it with the real shared register on a fake API.
    const actual = jest.requireActual("@figbloom/shared") as typeof shared;
    const id = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
    const calls: string[] = [];
    const fetchMock = jest.fn(async (url: string, init?: { method?: string }) => {
      calls.push(`${init?.method} ${new URL(url).pathname}`);
      return new Response(JSON.stringify({ device_token: { id, platform: "android" } }), { status: 201, headers: { "content-type": "application/json" } });
    });
    jest.spyOn(globalThis, "fetch").mockImplementation(fetchMock as unknown as typeof fetch);
    actual.initBackend({ kind: "api", apiUrl: "https://api.test" });
    actual.resetApiClient();
    actual.setApiTokenStore(actual.createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: "u" }));
    try {
      await AsyncStorage.clear();
      await actual.registerDeviceToken("fcm-token-one-0000000", "android");
      expect(calls).toEqual(["POST /v1/me/device-tokens"]);
      expect(JSON.parse((await AsyncStorage.getItem("figbloom.deviceTokenIds")) ?? "{}")).toEqual({ "fcm-token-one-0000000": id });
    } finally {
      actual.resetApiClient();
      actual.initBackend({ kind: "supabase" });
    }
  });
});
