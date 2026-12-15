import { AppState, type AppStateStatus } from "react-native";
import { renderHook } from "@testing-library/react-native";
import { initBackend, setDefaultPollEnvironment } from "@figbloom/shared";
import { useQueueSync } from "./useQueueSync";
import { createPhonePollEnvironment } from "./pollEnv";
import { queue } from "../storage";

jest.mock("../storage", () => ({ queue: { setUser: jest.fn(), flush: jest.fn() } }));
const fake = queue as unknown as { setUser: jest.Mock; flush: jest.Mock };

let appStateChanged: (state: string) => void = () => {};
const removeListener = jest.fn();

beforeEach(() => {
  jest.useFakeTimers();
  fake.setUser.mockReset();
  fake.flush.mockReset().mockResolvedValue({ sent: 0, remaining: 0 });
  removeListener.mockReset();
  jest.spyOn(AppState, "addEventListener").mockImplementation(((_type: string, listener: (state: string) => void) => {
    appStateChanged = listener;
    return { remove: removeListener };
  }) as never);
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe("useQueueSync", () => {
  it("ties the queue to the signed-in teacher and sends what is waiting as soon as the app opens", () => {
    renderHook(() => useQueueSync("teacher-1"));
    expect(fake.setUser).toHaveBeenCalledWith("teacher-1");
    expect(fake.flush).toHaveBeenCalledTimes(1);
  });

  it("tries again when the app comes back to the foreground, and not when it goes to the background", () => {
    renderHook(() => useQueueSync("teacher-1"));
    fake.flush.mockClear();
    appStateChanged("background");
    appStateChanged("inactive");
    expect(fake.flush).not.toHaveBeenCalled();
    appStateChanged("active");
    expect(fake.flush).toHaveBeenCalledTimes(1);
  });

  it("keeps trying every minute for the case where there is signal but the server does not answer", () => {
    renderHook(() => useQueueSync("teacher-1"));
    fake.flush.mockClear();
    jest.advanceTimersByTime(59_000);
    expect(fake.flush).not.toHaveBeenCalled();
    jest.advanceTimersByTime(1_000);
    expect(fake.flush).toHaveBeenCalledTimes(1);
    jest.advanceTimersByTime(120_000);
    expect(fake.flush).toHaveBeenCalledTimes(3);
  });

  it("stops listening and stops the timer when the screen goes away", () => {
    const { unmount } = renderHook(() => useQueueSync("teacher-1"));
    unmount();
    expect(removeListener).toHaveBeenCalledTimes(1);
    fake.flush.mockClear();
    jest.advanceTimersByTime(300_000);
    expect(fake.flush).not.toHaveBeenCalled();
  });

  it("follows a different teacher who signs in on the same phone", () => {
    const { rerender } = renderHook(({ id }: { id: string }) => useQueueSync(id), { initialProps: { id: "teacher-1" } });
    rerender({ id: "teacher-2" });
    expect(fake.setUser).toHaveBeenLastCalledWith("teacher-2");
    expect(fake.flush).toHaveBeenCalledTimes(2);
  });

  it("does not crash when the server refuses or the network is down", async () => {
    fake.flush.mockRejectedValue(new Error("network down"));
    expect(() => renderHook(() => useQueueSync("teacher-1"))).not.toThrow();
    await Promise.resolve();
  });
});

// FIG-1907: on an API build the minute is the shared poll: one drain at a time, and none while the app is in the background.
describe("useQueueSync on an API build", () => {
  /** The app's AppState as the poll sees it, which a test moves between in front and background. */
  function appStateStub() {
    let listener: (state: AppStateStatus) => void = () => {};
    const stub = {
      currentState: "active" as AppStateStatus,
      addEventListener: (_type: "change", cb: (state: AppStateStatus) => void) => { listener = cb; return { remove: jest.fn() }; },
      move(state: AppStateStatus) { stub.currentState = state; listener(state); },
    };
    return stub;
  }
  let app: ReturnType<typeof appStateStub>;

  beforeEach(() => {
    app = appStateStub();
    setDefaultPollEnvironment(createPhonePollEnvironment(app));
    initBackend({ kind: "api", apiUrl: "https://api.test" });
  });
  afterEach(() => {
    setDefaultPollEnvironment(null);
    initBackend({ kind: "supabase" });
  });

  it("drains once as the app opens and then every minute", async () => {
    renderHook(() => useQueueSync("driver-1"));
    expect(fake.flush).toHaveBeenCalledTimes(1);
    fake.flush.mockClear();
    await jest.advanceTimersByTimeAsync(59_000);
    expect(fake.flush).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1_000);
    expect(fake.flush).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(120_000);
    expect(fake.flush).toHaveBeenCalledTimes(3);
  });

  it("does not drain in the background, and catches up once when the app is in front again", async () => {
    renderHook(() => useQueueSync("driver-1"));
    await jest.advanceTimersByTimeAsync(60_000);
    fake.flush.mockClear();
    app.move("background");
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    expect(fake.flush).not.toHaveBeenCalled();
    app.move("active");
    await jest.advanceTimersByTimeAsync(0);
    expect(fake.flush).toHaveBeenCalled();
    const afterCatchUp = fake.flush.mock.calls.length;
    await jest.advanceTimersByTimeAsync(59_000);
    expect(fake.flush).toHaveBeenCalledTimes(afterCatchUp);
  });

  it("does not start another drain while one is still running (a slow server)", async () => {
    renderHook(() => useQueueSync("driver-1"));
    fake.flush.mockReset().mockImplementation(() => new Promise(() => {}));
    await jest.advanceTimersByTimeAsync(5 * 60_000);
    // the first minute's drain is the only one: it never answers, so the poll waits for it instead of piling more on
    expect(fake.flush).toHaveBeenCalledTimes(1);
  });

  it("stops the poll when the screen goes away", async () => {
    const { unmount } = renderHook(() => useQueueSync("driver-1"));
    unmount();
    fake.flush.mockClear();
    await jest.advanceTimersByTimeAsync(10 * 60_000);
    expect(fake.flush).not.toHaveBeenCalled();
  });

  it("keeps going after a drain that failed", async () => {
    renderHook(() => useQueueSync("driver-1"));
    fake.flush.mockReset().mockRejectedValue(new Error("network down"));
    await jest.advanceTimersByTimeAsync(60_000);
    expect(fake.flush).toHaveBeenCalledTimes(1);
    await jest.advanceTimersByTimeAsync(120_000);
    expect(fake.flush.mock.calls.length).toBeGreaterThan(1);
  });
});

describe("useQueueSync on a Supabase build", () => {
  it("keeps its plain minute timer: the old numbers, whatever the shared poll does", () => {
    initBackend({ kind: "supabase" });
    renderHook(() => useQueueSync("teacher-1"));
    fake.flush.mockReset().mockImplementation(() => new Promise(() => {}));
    jest.advanceTimersByTime(5 * 60_000);
    expect(fake.flush).toHaveBeenCalledTimes(5);
  });
});
