import { initBackend, POLL_MS, setDefaultPollEnvironment, startPolling } from "@figbloom/shared";
import { createPhonePollEnvironment, installPhonePollEnvironment, PHONE_POLL_MS, recheckMs, type AppStateLike } from "./pollEnv";

type State = AppStateLike["currentState"];

/** AppState as a test turns it by hand, counting the listeners left on it. */
function fakeAppState(start: State = "active") {
  const listeners = new Set<(s: State) => void>();
  const app = {
    currentState: start,
    addEventListener: (_type: "change", listener: (s: State) => void) => {
      listeners.add(listener);
      return { remove: () => { listeners.delete(listener); } };
    },
  };
  return {
    app: app as AppStateLike,
    listeners: () => listeners.size,
    go(next: State) { app.currentState = next; for (const l of [...listeners]) l(next); },
  };
}

const SECOND = 1000;

beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  jest.useRealTimers();
  setDefaultPollEnvironment(null);
  initBackend({ kind: "supabase" });
});

describe("the phone's polling waits (Linear FIG-1907: buses 10 s, an open chat 5 s, lists 30-60 s)", () => {
  it("are the shared ones and sit inside the note", () => {
    expect(PHONE_POLL_MS.bus).toBe(10 * SECOND);
    expect(PHONE_POLL_MS.chat).toBeLessThanOrEqual(5 * SECOND);
    expect(PHONE_POLL_MS.chat).toBeGreaterThanOrEqual(4 * SECOND);
    expect(PHONE_POLL_MS.list).toBeGreaterThanOrEqual(30 * SECOND);
    expect(PHONE_POLL_MS.list).toBeLessThanOrEqual(60 * SECOND);
    expect(PHONE_POLL_MS.badge).toBeGreaterThanOrEqual(30 * SECOND);
    expect(PHONE_POLL_MS.badge).toBeLessThanOrEqual(60 * SECOND);
    expect(PHONE_POLL_MS).toEqual({ bus: POLL_MS.live, chat: POLL_MS.thread, list: POLL_MS.list, badge: POLL_MS.badge });
  });

  it("recheckMs keeps the old wait on Supabase and takes the API's on the API build", () => {
    expect(recheckMs(20_000, 60_000)).toBe(20_000);
    initBackend({ kind: "api", apiUrl: "https://api.test" });
    expect(recheckMs(20_000, 60_000)).toBe(60_000);
  });
});

describe("the phone's poll environment", () => {
  it("says the app is in front only when it is active (or has not said yet)", () => {
    const s = fakeAppState("active");
    const env = createPhonePollEnvironment(s.app);
    expect(env.visible()).toBe(true);
    s.app.currentState = "background";
    expect(env.visible()).toBe(false);
    s.app.currentState = "inactive";
    expect(env.visible()).toBe(false);
    s.app.currentState = "unknown";
    expect(env.visible()).toBe(true);
    expect(env.onInput).toBeUndefined();
  });

  it("asks at its interval in front, asks nothing in the background however long, and asks once when it is back", async () => {
    const s = fakeAppState();
    const tick = jest.fn();
    const stop = startPolling(tick, { intervalMs: 10 * SECOND, env: createPhonePollEnvironment(s.app) });
    await jest.advanceTimersByTimeAsync(10 * SECOND);
    expect(tick).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(10 * SECOND);
    expect(tick).toHaveBeenCalledTimes(2);

    s.go("background");
    await jest.advanceTimersByTimeAsync(30 * 60 * SECOND);
    expect(tick).toHaveBeenCalledTimes(2);

    s.go("active");
    await jest.advanceTimersByTimeAsync(0);
    expect(tick).toHaveBeenCalledTimes(3);
    await jest.advanceTimersByTimeAsync(10 * SECOND);
    expect(tick).toHaveBeenCalledTimes(4);
    stop();
  });

  it("treats the iOS inactive state like the background", async () => {
    const s = fakeAppState();
    const tick = jest.fn();
    const stop = startPolling(tick, { intervalMs: 10 * SECOND, env: createPhonePollEnvironment(s.app) });
    s.go("inactive");
    await jest.advanceTimersByTimeAsync(5 * 60 * SECOND);
    expect(tick).not.toHaveBeenCalled();
    s.go("active");
    await jest.advanceTimersByTimeAsync(0);
    expect(tick).toHaveBeenCalledTimes(1);
    stop();
  });

  it("does not ask twice for a quick background-and-back, and does not ask while an answer is still awaited", async () => {
    const s = fakeAppState();
    let release: () => void = () => {};
    const tick = jest.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    const stop = startPolling(tick, { intervalMs: 10 * SECOND, immediate: true, env: createPhonePollEnvironment(s.app) });
    await jest.advanceTimersByTimeAsync(0);
    expect(tick).toHaveBeenCalledTimes(1);
    s.go("background");
    s.go("active");
    await jest.advanceTimersByTimeAsync(0);
    expect(tick).toHaveBeenCalledTimes(1);
    release();
    await jest.advanceTimersByTimeAsync(10 * SECOND);
    expect(tick).toHaveBeenCalledTimes(2);
    stop();
  });

  it("lets an ask that was in the air when the app went to the background finish, and schedules nothing after it", async () => {
    const s = fakeAppState();
    let release: () => void = () => {};
    const tick = jest.fn(() => new Promise<void>((resolve) => { release = resolve; }));
    const stop = startPolling(tick, { intervalMs: 10 * SECOND, immediate: true, env: createPhonePollEnvironment(s.app) });
    await jest.advanceTimersByTimeAsync(0);
    s.go("background");
    release();
    await jest.advanceTimersByTimeAsync(10 * 60 * SECOND);
    expect(tick).toHaveBeenCalledTimes(1);
    stop();
  });

  it("keeps one AppState listener for any number of polls and removes it with the last one", () => {
    const s = fakeAppState();
    const env = createPhonePollEnvironment(s.app);
    const a = startPolling(jest.fn(), { intervalMs: 10 * SECOND, env });
    const b = startPolling(jest.fn(), { intervalMs: 30 * SECOND, env });
    expect(s.listeners()).toBe(1);
    a();
    expect(s.listeners()).toBe(1);
    b();
    expect(s.listeners()).toBe(0);
    const c = startPolling(jest.fn(), { intervalMs: 10 * SECOND, env });
    expect(s.listeners()).toBe(1);
    c();
    expect(s.listeners()).toBe(0);
  });

  it("is what every poll uses once installed, with no env passed", async () => {
    const s = fakeAppState();
    installPhonePollEnvironment(s.app);
    const tick = jest.fn();
    const stop = startPolling(tick, { intervalMs: 10 * SECOND });
    s.go("background");
    await jest.advanceTimersByTimeAsync(60 * SECOND);
    expect(tick).not.toHaveBeenCalled();
    s.go("active");
    await jest.advanceTimersByTimeAsync(0);
    expect(tick).toHaveBeenCalledTimes(1);
    stop();
    expect(s.listeners()).toBe(0);
  });
});
