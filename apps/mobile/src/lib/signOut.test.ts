import { Alert } from "react-native";
import AsyncStorage from "@react-native-async-storage/async-storage";
import * as shared from "@figbloom/shared";
import { forgetPushToken } from "../pushNotifications";
import { queue } from "../storage";
import { phoneTokenStore } from "./keychainTokenStore";
import { forgetCachedData, signOutOfThisPhone } from "./signOut";

// FIG-1489: signing out left the phone's notification token on the person's account, and their cached data and
// unsent writes on the phone.

jest.mock("../pushNotifications", () => ({ forgetPushToken: jest.fn() }));
jest.mock("react-native-keychain", () => ({
  ACCESSIBLE: { AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY: "AccessibleAfterFirstUnlockThisDeviceOnly" },
  setGenericPassword: jest.fn(async () => ({ service: "s", storage: "fake" })),
  getGenericPassword: jest.fn(),
  resetGenericPassword: jest.fn(async () => true),
}));
jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  signOutThisDevice: jest.fn(),
}));

const forgetToken = forgetPushToken as unknown as jest.Mock;
// The shared client's "sign out on this device" call (packages/shared).
const endLogin = shared.signOutThisDevice as unknown as jest.Mock;

/** What the phone's keychain holds for a signed-in person; the sign-out removes it. */
const SESSION = { token: "api-token", expiresAt: "2999-01-01T00:00:00Z", userId: "ann" };
const storeLogin = async () => {
  phoneTokenStore().set(SESSION);
  await phoneTokenStore().flush();
};

/** What happened, in order, across the phone's token, the login and the phone's storage. */
let log: string[];

/** Everything stored except the write queue, which keeps its key (holding an empty list) and is checked through its own methods. */
async function storedKeys() {
  return [...(await AsyncStorage.getAllKeys())].filter((key) => key !== "figbloom.queue.v1").sort();
}

beforeEach(async () => {
  await AsyncStorage.clear();
  log = [];
  shared.initBackend({ kind: "api", apiUrl: "https://api.example.test" });
  shared.resetApiClient();
  shared.setApiTokenStore(phoneTokenStore());
  await storeLogin();
  forgetToken.mockReset().mockImplementation(async () => { log.push("token removed"); });
  endLogin.mockReset().mockImplementation(async () => { log.push("login ended"); phoneTokenStore().clear(); return { error: null }; });
  queue.setUser("ann");
});
afterEach(() => {
  jest.restoreAllMocks();
  shared.resetBackend();
  shared.resetApiClient();
});

/** Answers the "Not sent yet" question by pressing its button: 0 is "Stay signed in", 1 is "Sign out and lose them". */
const pressButton = (index: number) =>
  jest.spyOn(Alert, "alert").mockImplementation((_title, _message, buttons) => { buttons?.[index]?.onPress?.(); });

/** The cached copies a signed-in family and learner leave behind, plus what must survive. */
async function seedPhone() {
  await AsyncStorage.multiSet([
    ["figbloom.parentData.v1.ann", "{\"children\":[\"Faith\",\"Samuel\"]}"],
    ["figbloom.parentData.v1.ben", "{}"],
    ["figbloom.studentData.v1.cy", "{}"],
    ["figbloom.session.v1.ann", "{\"role\":\"parent\"}"], // who the phone last opened as (FIG-1487)
    ["figbloom.themePref.v1", "dark"],
    ["figbloom.fingerprintUnlock.v1.ann", "on"],
    ["figbloom.routeTrace.v1.route-1", "[]"],
  ]);
}
const SURVIVORS = ["figbloom.fingerprintUnlock.v1.ann", "figbloom.routeTrace.v1.route-1", "figbloom.themePref.v1"];

describe("forgetCachedData", () => {
  it("deletes every parent and learner copy on the phone, whoever's, and nothing else", async () => {
    await seedPhone();
    await forgetCachedData();
    expect(await storedKeys()).toEqual(SURVIVORS);
  });
  it("is fine with nothing stored", async () => {
    await expect(forgetCachedData()).resolves.toBeUndefined();
  });
});

describe("signOutOfThisPhone", () => {
  it("removes the phone's token while the login still works, ends the login, and deletes the cached data", async () => {
    await seedPhone();
    const asked = jest.spyOn(Alert, "alert");
    await signOutOfThisPhone();
    expect(log).toEqual(["token removed", "login ended"]);
    // On this device only (scope "local") is the shared function's own business: session.test.ts in packages/shared pins it.
    expect(endLogin).toHaveBeenCalledWith();
    expect(await storedKeys()).toEqual(SURVIVORS);
    expect(asked).not.toHaveBeenCalled();
  });

  it("still signs out, and still deletes the data, when the token cannot be removed (no signal)", async () => {
    await seedPhone();
    forgetToken.mockRejectedValue(new Error("Network request failed"));
    await signOutOfThisPhone();
    expect(endLogin).toHaveBeenCalledTimes(1);
    expect(await storedKeys()).toEqual(SURVIVORS);
  });

  it("signs out when no login can be read, and still deletes the cached data", async () => {
    await seedPhone();
    phoneTokenStore().clear();
    await signOutOfThisPhone();
    expect(forgetToken).not.toHaveBeenCalled();
    expect(endLogin).toHaveBeenCalledTimes(1);
    expect(await storedKeys()).toEqual(SURVIVORS);
  });

  describe("with writes that could not be sent", () => {
    async function queueTwoForAnnAndOneForBen() {
      // No signal: the queue cannot send, so what was held stays unsent.
      jest.spyOn(queue, "flush").mockResolvedValue(undefined as never);
      const hold = (table: string) => queue.enqueueApi(table, { op: table, params: { tenantId: "t1" } });
      await hold("attendance");
      await hold("marks");
      queue.setUser("ben");
      await hold("announcements");
      queue.setUser("ann");
    }
    it("asks first, in plain words, and changes nothing while the person stays signed in", async () => {
      await seedPhone();
      await queueTwoForAnnAndOneForBen();
      const asked = pressButton(0);

      await signOutOfThisPhone();

      expect(asked).toHaveBeenCalledTimes(1);
      expect(asked.mock.calls[0]![0]).toBe("Not sent yet");
      expect(String(asked.mock.calls[0]![1])).toMatch(/2 items saved on this phone have not reached the school yet/);
      expect(forgetToken).not.toHaveBeenCalled();
      expect(endLogin).not.toHaveBeenCalled();
      expect(await storedKeys()).toContain("figbloom.parentData.v1.ann");
      expect(await queue.unsentFor("ann")).toHaveLength(2);
    });

    it("treats closing the question as staying signed in", async () => {
      await queueTwoForAnnAndOneForBen();
      jest.spyOn(Alert, "alert").mockImplementation((_t, _m, _b, options) => { options?.onDismiss?.(); });
      await signOutOfThisPhone();
      expect(endLogin).not.toHaveBeenCalled();
    });

    it("signs out and deletes this person's writes, and only theirs, when they choose to lose them", async () => {
      await seedPhone();
      await queueTwoForAnnAndOneForBen();
      pressButton(1);

      await signOutOfThisPhone();

      expect(log).toEqual(["token removed", "login ended"]);
      expect(await storedKeys()).toEqual(SURVIVORS);
      expect(await queue.unsentFor("ann")).toEqual([]);
      expect((await queue.unsentFor("ben")).map((w) => w.table)).toEqual(["announcements"]);
    });
  });
});
