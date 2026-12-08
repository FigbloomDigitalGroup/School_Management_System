import { answerStepUp, currentStepUp, refuseAll, registerStepUpHost, requestStepUp, subscribeStepUp } from "./stepUp";

// The hand-over between the shared client's re-auth / two-step handlers and the sheet that asks the person.

const flush = () => new Promise<void>((resolve) => { setTimeout(() => resolve(), 0); });

afterEach(() => {
  // Leave nothing behind for the next test: no waiting prompt (the host registered by a test is released by that test).
  refuseAll();
});

describe("requestStepUp", () => {
  it("is refused at once when no host is mounted, so a call never waits for a sheet that cannot open", async () => {
    await expect(requestStepUp("reauth")).resolves.toBe(false);
    expect(currentStepUp()).toBeNull();
  });

  it("waits for the host's answer: true when confirmed, false when cancelled", async () => {
    const off = registerStepUpHost();
    const confirmed = requestStepUp("reauth");
    expect(currentStepUp()).toBe("reauth");
    answerStepUp(true);
    await expect(confirmed).resolves.toBe(true);
    expect(currentStepUp()).toBeNull();

    const cancelled = requestStepUp("mfa");
    expect(currentStepUp()).toBe("mfa");
    answerStepUp(false);
    await expect(cancelled).resolves.toBe(false);
    off();
  });

  it("shows one prompt at a time: a second waits its turn, in the order asked", async () => {
    const off = registerStepUpHost();
    const first = requestStepUp("reauth");
    const second = requestStepUp("mfa");
    expect(currentStepUp()).toBe("reauth");
    answerStepUp(true);
    await expect(first).resolves.toBe(true);
    expect(currentStepUp()).toBe("mfa");
    answerStepUp(false);
    await expect(second).resolves.toBe(false);
    off();
  });

  it("refuses everything waiting when the last host goes away (the person signed out, or the app locked)", async () => {
    const off = registerStepUpHost();
    const waiting = requestStepUp("reauth");
    const alsoWaiting = requestStepUp("mfa");
    off();
    await expect(waiting).resolves.toBe(false);
    await expect(alsoWaiting).resolves.toBe(false);
    expect(currentStepUp()).toBeNull();
    // and nothing can be asked now
    await expect(requestStepUp("reauth")).resolves.toBe(false);
  });

  it("keeps asking while another host is still mounted, and tolerates a host being released twice", async () => {
    const offA = registerStepUpHost();
    const offB = registerStepUpHost();
    offA();
    offA(); // a second release of the same host must not count as the other one leaving
    const waiting = requestStepUp("reauth");
    expect(currentStepUp()).toBe("reauth");
    answerStepUp(true);
    await expect(waiting).resolves.toBe(true);
    offB();
    await expect(requestStepUp("reauth")).resolves.toBe(false);
  });
});

describe("answerStepUp and subscribeStepUp", () => {
  it("ignores an answer when nothing is waiting", () => {
    expect(() => answerStepUp(true)).not.toThrow();
  });

  it("tells a listener when a prompt comes up and when it is answered, and stops after unsubscribing", async () => {
    const off = registerStepUpHost();
    const heard = jest.fn();
    const stop = subscribeStepUp(heard);
    const asked = requestStepUp("reauth");
    expect(heard).toHaveBeenCalledTimes(1);
    answerStepUp(true);
    await asked;
    expect(heard).toHaveBeenCalledTimes(2);
    stop();
    const again = requestStepUp("reauth");
    answerStepUp(false);
    await again;
    expect(heard).toHaveBeenCalledTimes(2);
    off();
    await flush();
  });
});
