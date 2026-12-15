import { afterEach, describe, expect, it } from "vitest";
import { ApiError, configureErrorReporting, type ErrorReport } from "@figbloom/shared";
import { installBrowserErrorHandlers } from "./errorReporting";

type Listener = (event: unknown) => void;

function fakeWindow() {
  const listeners = new Map<string, Listener>();
  return {
    target: { addEventListener: (type: string, l: Listener) => void listeners.set(type, l) } as unknown as Pick<Window, "addEventListener">,
    fire: (type: string, event: unknown) => listeners.get(type)?.(event),
    types: () => [...listeners.keys()].sort(),
  };
}

function turnOn() {
  const sent: ErrorReport[] = [];
  configureErrorReporting({ dsn: "https://key@collector.example/1", app: "web", transport: (r) => void sent.push(r), getRoute: () => "/s/kijani-ridge/admin/fees?tab=x" });
  return sent;
}

afterEach(() => configureErrorReporting({ app: "web" }));

describe("installBrowserErrorHandlers", () => {
  it("listens for window errors and unhandled promise rejections, and nothing else", () => {
    const w = fakeWindow();
    installBrowserErrorHandlers(w.target);
    expect(w.types()).toEqual(["error", "unhandledrejection"]);
  });

  it("reports a window error with its source and the scrubbed route", () => {
    const sent = turnOn();
    const w = fakeWindow();
    installBrowserErrorHandlers(w.target);
    w.fire("error", { error: new TypeError("x is not a function"), message: "x is not a function", filename: "https://schoolmanagement.figbloom.org/assets/a.js" });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ source: "window", name: "TypeError", route: "/s/:school/admin/fees" });
  });

  it("reports an unhandled rejection, with the API request id", () => {
    const sent = turnOn();
    const w = fakeWindow();
    installBrowserErrorHandlers(w.target);
    w.fire("unhandledrejection", { reason: new ApiError({ status: 500, code: "internal_error", message: "boom for Jane", requestId: "req_abcdefgh" }) });
    expect(sent[0]).toMatchObject({ source: "promise", apiCode: "internal_error", requestId: "req_abcdefgh", message: "internal_error (HTTP 500)" });
  });

  it("ignores browser-extension errors, ResizeObserver noise and hidden cross-origin errors", () => {
    const sent = turnOn();
    const w = fakeWindow();
    installBrowserErrorHandlers(w.target);
    w.fire("error", { error: new Error("from an extension"), filename: "chrome-extension://abc/content.js" });
    w.fire("error", { message: "ResizeObserver loop completed with undelivered notifications.", filename: "" });
    w.fire("error", { message: "Script error.", filename: "" });
    expect(sent).toHaveLength(0);
  });

  it("falls back to the message when the event carries no error object", () => {
    const sent = turnOn();
    const w = fakeWindow();
    installBrowserErrorHandlers(w.target);
    w.fire("error", { message: "Uncaught SyntaxError for jane@example.com", filename: "https://schoolmanagement.figbloom.org/assets/a.js" });
    expect(sent[0]).toMatchObject({ name: "NonError", message: "Uncaught SyntaxError for <email>" });
  });
});
