import { act, renderHook } from "@testing-library/react-native";
import * as shared from "@figbloom/shared";
import { useMpesaPrompt } from "./useMpesaPrompt";

jest.mock("@figbloom/shared", () => ({
  ...jest.requireActual("@figbloom/shared"),
  fetchMpesaPromptAvailable: jest.fn(),
}));

const askMock = shared.fetchMpesaPromptAvailable as unknown as jest.Mock;

function onApi() {
  shared.initBackend({ kind: "api", apiUrl: "https://api.test" });
}

beforeEach(() => {
  askMock.mockReset();
  shared.initBackend({ kind: "supabase" });
});
afterEach(() => shared.initBackend({ kind: "supabase" }));

/** Lets a resolved promise land in the hook's state. */
const settle = () => act(async () => { await Promise.resolve(); });

describe("useMpesaPrompt (the Pay with M-Pesa button's rule)", () => {
  it("on Supabase the capability is the whole answer, right on the first render, and nothing is asked", async () => {
    const { result } = renderHook(() => useMpesaPrompt("t1", true));
    expect(result.current).toEqual({ offered: true, known: true });
    await settle();
    expect(askMock).not.toHaveBeenCalled();
    expect(renderHook(() => useMpesaPrompt("t1", false)).result.current).toEqual({ offered: false, known: true });
  });

  it("on the API it shows How to pay until the school's own answer is in, then follows it (yes)", async () => {
    onApi();
    askMock.mockResolvedValue(true);
    const { result } = renderHook(() => useMpesaPrompt("t1", true));
    expect(result.current).toEqual({ offered: false, known: false });
    await settle();
    expect(result.current).toEqual({ offered: true, known: true });
    expect(askMock).toHaveBeenCalledWith("t1", true);
    expect(askMock).toHaveBeenCalledTimes(1);
  });

  it("on the API a school that has not connected stays on How to pay, and that is a settled answer", async () => {
    onApi();
    askMock.mockResolvedValue(false);
    const { result } = renderHook(() => useMpesaPrompt("t1", true));
    await settle();
    expect(result.current).toEqual({ offered: false, known: true });
  });

  it("a failed read is not offered (nobody is invited to pay by a prompt that may not work), and is settled", async () => {
    onApi();
    askMock.mockRejectedValue(new Error("offline"));
    const { result } = renderHook(() => useMpesaPrompt("t1", true));
    await settle();
    expect(result.current).toEqual({ offered: false, known: true });
  });

  it("a backend that offers no prompts at all is never asked and never turned on", async () => {
    onApi();
    askMock.mockResolvedValue(true);
    const { result } = renderHook(() => useMpesaPrompt("t1", false));
    await settle();
    expect(result.current).toEqual({ offered: false, known: true });
    expect(askMock).not.toHaveBeenCalled();
  });

  it("one school's answer never decides another's button: a new school starts again from How to pay", async () => {
    onApi();
    askMock.mockImplementation(async (tenantId: string) => tenantId === "t1");
    const { result, rerender } = renderHook((p: { id: string }) => useMpesaPrompt(p.id, true), { initialProps: { id: "t1" } });
    await settle();
    expect(result.current).toEqual({ offered: true, known: true });
    rerender({ id: "t2" });
    expect(result.current).toEqual({ offered: false, known: false }); // t1's yes is not t2's
    await settle();
    expect(result.current).toEqual({ offered: false, known: true });
    expect(askMock).toHaveBeenCalledWith("t2", true);
  });

  it("an answer that arrives after the screen has gone is ignored", async () => {
    onApi();
    let answer: (v: boolean) => void = () => {};
    askMock.mockReturnValue(new Promise<boolean>((resolve) => { answer = resolve; }));
    const { unmount } = renderHook(() => useMpesaPrompt("t1", true));
    unmount();
    await act(async () => { answer(true); await Promise.resolve(); });
    expect(askMock).toHaveBeenCalledTimes(1); // and nothing threw
  });
});
