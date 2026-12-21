import { act, renderHook } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { useChatUnread } from "./chatUnread";
import { installPhonePollEnvironment, PHONE_POLL_MS, type AppStateLike } from "./pollEnv";

jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  fetchChatUnreadCount: jest.fn(),
  subscribeChatMessages: jest.fn(),
}));

const countMock = shared.fetchChatUnreadCount as unknown as jest.Mock;
const subscribeMock = shared.subscribeChatMessages as unknown as jest.Mock;

type State = AppStateLike["currentState"];
function fakeAppState() {
  const listeners = new Set<(s: State) => void>();
  const app = {
    currentState: "active" as State,
    addEventListener: (_t: "change", l: (s: State) => void) => { listeners.add(l); return { remove: () => { listeners.delete(l); } }; },
  };
  return { app: app as AppStateLike, listeners: () => listeners.size, go(next: State) { app.currentState = next; for (const l of [...listeners]) l(next); } };
}

const SECOND = 1000;

beforeEach(() => {
  jest.useFakeTimers();
  countMock.mockReset();
  subscribeMock.mockReset();
  countMock.mockResolvedValue(3);
});
afterEach(() => {
  jest.useRealTimers();
  shared.setDefaultPollEnvironment(null);
});

describe("useChatUnread", () => {
  it("rechecks on the badge interval, and stops the recheck and the live subscription on unmount", async () => {
    const stop = jest.fn();
    subscribeMock.mockReturnValue(stop);
    const { result, unmount } = renderHook(() => useChatUnread("t1"));
    await act(async () => { await jest.advanceTimersByTimeAsync(0); });
    expect(result.current).toBe(3);
    expect(countMock).toHaveBeenCalledTimes(1);
    await act(async () => { await jest.advanceTimersByTimeAsync(PHONE_POLL_MS.badge); });
    expect(countMock).toHaveBeenCalledTimes(2);

    unmount();
    expect(stop).toHaveBeenCalledTimes(1);
    await act(async () => { await jest.advanceTimersByTimeAsync(10 * 60 * SECOND); });
    expect(countMock).toHaveBeenCalledTimes(2);
  });

  it("asks nothing while the app is in the background and once when it is back (the phone's poll environment)", async () => {
    const s = fakeAppState();
    installPhonePollEnvironment(s.app);
    subscribeMock.mockReturnValue(jest.fn());
    const { unmount } = renderHook(() => useChatUnread("t1"));
    await act(async () => { await jest.advanceTimersByTimeAsync(0); });
    expect(countMock).toHaveBeenCalledTimes(1);

    s.go("background");
    await act(async () => { await jest.advanceTimersByTimeAsync(10 * 60 * SECOND); });
    expect(countMock).toHaveBeenCalledTimes(1);

    s.go("active");
    await act(async () => { await jest.advanceTimersByTimeAsync(0); });
    expect(countMock).toHaveBeenCalledTimes(2);

    unmount();
    expect(s.listeners()).toBe(0);
  });

  it("does not subscribe or ask without a school", async () => {
    renderHook(() => useChatUnread(null));
    await act(async () => { await jest.advanceTimersByTimeAsync(60 * SECOND); });
    expect(countMock).not.toHaveBeenCalled();
    expect(subscribeMock).not.toHaveBeenCalled();
  });
});
