import AsyncStorage from "@react-native-async-storage/async-storage";
import { clearSessionEnded, buildApiAuthHandlers, forgetSavedSessions, noteSessionEnded, sessionEndedReason, subscribeSessionEnded } from "./apiSessionEnd";

// FIG-1907: what the phone does when the server (or the token's own expiry) ends the session.

beforeEach(async () => {
  await AsyncStorage.clear();
  clearSessionEnded();
});
afterEach(() => jest.restoreAllMocks());

const flushPromises = () => new Promise<void>((r) => { setTimeout(() => r(), 0); });

describe("forgetSavedSessions", () => {
  it("removes every saved identity and nothing else", async () => {
    await AsyncStorage.multiSet([
      ["figbloom.session.v1.ann", "{}"],
      ["figbloom.session.v1.ben", "{}"],
      ["figbloom.parentData.v1.ann", "{}"],
      ["figbloom.queue.v1", "[]"],
      ["figbloom.lastLogin.v1", "{}"],
    ]);
    await forgetSavedSessions();
    expect([...(await AsyncStorage.getAllKeys())].sort()).toEqual(["figbloom.lastLogin.v1", "figbloom.parentData.v1.ann", "figbloom.queue.v1"]);
  });

  it("is fine with nothing saved, and when run twice", async () => {
    await expect(forgetSavedSessions()).resolves.toBeUndefined();
    await expect(forgetSavedSessions()).resolves.toBeUndefined();
  });
});

describe("the reason a session ended", () => {
  it("is null until one ends, and tells a listener when it changes", () => {
    const heard = jest.fn();
    subscribeSessionEnded(heard);
    expect(sessionEndedReason()).toBeNull();
    noteSessionEnded("unauthorized");
    expect(sessionEndedReason()).toBe("unauthorized");
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("says nothing the second time the same reason arrives", () => {
    const heard = jest.fn();
    subscribeSessionEnded(heard);
    noteSessionEnded("expired");
    noteSessionEnded("expired");
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("goes back to null when cleared, and tells listeners once", () => {
    noteSessionEnded("idle");
    const heard = jest.fn();
    subscribeSessionEnded(heard);
    clearSessionEnded();
    clearSessionEnded();
    expect(sessionEndedReason()).toBeNull();
    expect(heard).toHaveBeenCalledTimes(1);
  });

  it("stops telling a listener that unsubscribed", () => {
    const heard = jest.fn();
    const stop = subscribeSessionEnded(heard);
    stop();
    noteSessionEnded("unauthorized");
    expect(heard).not.toHaveBeenCalled();
  });
});

describe("the handlers registered with the shared client", () => {
  it("has onSignedOut, and (until the next slice) only that", () => {
    expect(Object.keys(buildApiAuthHandlers())).toEqual(["onSignedOut"]);
  });

  it("onSignedOut notes why and forgets the saved identities, leaving cached figures and the queue", async () => {
    await AsyncStorage.multiSet([["figbloom.session.v1.ann", "{}"], ["figbloom.parentData.v1.ann", "{}"], ["figbloom.queue.v1", "[]"]]);
    buildApiAuthHandlers().onSignedOut?.("unauthorized");
    await flushPromises();
    expect(sessionEndedReason()).toBe("unauthorized");
    expect([...(await AsyncStorage.getAllKeys())].sort()).toEqual(["figbloom.parentData.v1.ann", "figbloom.queue.v1"]);
  });

  it("onSignedOut can fire twice (many calls refused at once, or a refusal and the expiry) without harm", async () => {
    const heard = jest.fn();
    subscribeSessionEnded(heard);
    const { onSignedOut } = buildApiAuthHandlers();
    onSignedOut?.("unauthorized");
    onSignedOut?.("unauthorized");
    await flushPromises();
    expect(heard).toHaveBeenCalledTimes(1);
    expect(sessionEndedReason()).toBe("unauthorized");
  });

  it("onSignedOut does not throw when the saved identities cannot be removed", async () => {
    jest.spyOn(AsyncStorage, "getAllKeys").mockRejectedValue(new Error("storage unavailable"));
    expect(() => buildApiAuthHandlers().onSignedOut?.("expired")).not.toThrow();
    await flushPromises();
    expect(sessionEndedReason()).toBe("expired");
  });
});
