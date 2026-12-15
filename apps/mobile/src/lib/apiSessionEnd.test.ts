import AsyncStorage from "@react-native-async-storage/async-storage";
import { ApiError } from "@figbloom/shared";
import { clearSessionEnded, buildApiAuthHandlers, forgetSavedSessions, noteSessionEnded, sessionEndedReason, subscribeSessionEnded } from "./apiSessionEnd";
import { phoneSessionStore } from "./signInHold";
import { answerStepUp, currentStepUp, registerStepUpHost } from "./stepUp";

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
  it("has onSignedOut, onReauthRequired and onMfaRequired", () => {
    expect(Object.keys(buildApiAuthHandlers())).toEqual(["onSignedOut", "onReauthRequired", "onMfaRequired"]);
  });

  it("hands a reauth_required or mfa_required refusal to the step-up host and answers with what the person did", async () => {
    const off = registerStepUpHost();
    const handlers = buildApiAuthHandlers();
    const reauth = handlers.onReauthRequired?.();
    expect(currentStepUp()).toBe("reauth");
    answerStepUp(true);
    await expect(reauth).resolves.toBe(true);

    const mfa = handlers.onMfaRequired?.(new ApiError({ status: 403, code: "mfa_required", message: "challenge" }));
    expect(currentStepUp()).toBe("mfa");
    answerStepUp(false);
    await expect(mfa).resolves.toBe(false);
    off();
  });

  it("answers false without asking while a sign-in is in progress (its screens run their own sheets), and when no host is mounted", async () => {
    const off = registerStepUpHost();
    phoneSessionStore().hold();
    await expect(buildApiAuthHandlers().onReauthRequired?.()).resolves.toBe(false);
    await expect(buildApiAuthHandlers().onMfaRequired?.(new ApiError({ status: 403, code: "mfa_required", message: "challenge" }))).resolves.toBe(false);
    expect(currentStepUp()).toBeNull();
    phoneSessionStore().discard();
    off();
    await expect(buildApiAuthHandlers().onReauthRequired?.()).resolves.toBe(false);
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
