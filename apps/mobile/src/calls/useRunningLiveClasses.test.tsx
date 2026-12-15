import { renderHook, waitFor } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { useRunningLiveClasses } from "./useRunningLiveClasses";

jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  fetchRunningLiveClasses: jest.fn(),
  subscribeLiveClasses: jest.fn(),
}));

const fetchMock = shared.fetchRunningLiveClasses as unknown as jest.Mock;
const subscribeMock = shared.subscribeLiveClasses as unknown as jest.Mock;

beforeEach(() => {
  fetchMock.mockReset();
  subscribeMock.mockReset();
});

describe("useRunningLiveClasses", () => {
  it("stops its subscription when the screen goes away, and stops the old one when the school changes", async () => {
    const stops = [jest.fn(), jest.fn()];
    subscribeMock.mockImplementationOnce(() => stops[0]).mockImplementationOnce(() => stops[1]);
    fetchMock.mockResolvedValue([]);
    const { rerender, unmount } = renderHook(({ tenant }: { tenant: string }) => useRunningLiveClasses(tenant), { initialProps: { tenant: "t1" } });
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(stops[0]).not.toHaveBeenCalled();
    rerender({ tenant: "t2" });
    expect(stops[0]).toHaveBeenCalledTimes(1);
    expect(subscribeMock).toHaveBeenCalledTimes(2);
    unmount();
    expect(stops[1]).toHaveBeenCalledTimes(1);
  });

  it("re-reads when the subscription says a class started or ended, and ignores an answer that comes after unmount", async () => {
    let notify: () => void = () => {};
    subscribeMock.mockImplementation((_tenant: string, onChange: () => void) => { notify = onChange; return jest.fn(); });
    fetchMock.mockResolvedValueOnce([]).mockResolvedValueOnce([{ id: "lc1" }]);
    const { result, unmount } = renderHook(() => useRunningLiveClasses("t1"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    notify();
    await waitFor(() => expect(result.current).toEqual([{ id: "lc1" }]));
    let late: (v: unknown[]) => void = () => {};
    fetchMock.mockReturnValueOnce(new Promise((resolve) => { late = resolve; }));
    notify();
    unmount();
    late([{ id: "lc2" }]);
    expect(result.current).toEqual([{ id: "lc1" }]);
  });

  it("does not take the screen down on the API build, where live classes are not there: nothing running, no throw", async () => {
    subscribeMock.mockImplementation(() => { throw new shared.NotOnApiError("Live classes"); });
    fetchMock.mockRejectedValue(new shared.NotOnApiError("Live classes"));
    const { result, unmount } = renderHook(() => useRunningLiveClasses("t1"));
    await waitFor(() => expect(fetchMock).toHaveBeenCalled());
    expect(result.current).toEqual([]);
    expect(() => unmount()).not.toThrow();
  });
});
