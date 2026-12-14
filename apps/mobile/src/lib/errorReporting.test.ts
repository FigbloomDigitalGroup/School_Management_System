import { configureErrorReporting, type ErrorReport } from "@figbloom/shared";
import { installPhoneErrorHandler, startPhoneErrorReporting } from "./errorReporting";

type Handler = (error: unknown, isFatal?: boolean) => void;

function fakeErrorUtils(initial: Handler) {
  let handler = initial;
  return { getGlobalHandler: () => handler, setGlobalHandler: (h: Handler) => { handler = h; }, current: () => handler };
}

afterEach(() => configureErrorReporting({ app: "phone" }));

describe("installPhoneErrorHandler", () => {
  it("reports the error, then calls the handler that was there, with the same arguments", () => {
    const sent: ErrorReport[] = [];
    configureErrorReporting({ dsn: "https://key@collector.example/1", app: "phone", transport: (r) => void sent.push(r) });
    const previous = jest.fn();
    const utils = fakeErrorUtils(previous);
    expect(installPhoneErrorHandler(utils)).toBe(true);

    const err = new TypeError("undefined is not a function");
    utils.current()(err, true);

    expect(previous).toHaveBeenCalledWith(err, true);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ app: "phone", source: "native", name: "TypeError" });
  });

  it("still calls the previous handler when reporting is off", () => {
    const previous = jest.fn();
    const utils = fakeErrorUtils(previous);
    installPhoneErrorHandler(utils);
    utils.current()(new Error("x"), false);
    expect(previous).toHaveBeenCalledTimes(1);
  });

  it("still calls the previous handler when the transport throws", () => {
    configureErrorReporting({ dsn: "https://key@collector.example/1", app: "phone", transport: () => { throw new Error("collector down"); } });
    const previous = jest.fn();
    const utils = fakeErrorUtils(previous);
    installPhoneErrorHandler(utils);
    expect(() => utils.current()(new Error("x"), true)).not.toThrow();
    expect(previous).toHaveBeenCalledTimes(1);
  });

  it("does nothing, and says so, when there is no ErrorUtils", () => {
    expect(installPhoneErrorHandler(null)).toBe(false);
  });
});

describe("startPhoneErrorReporting", () => {
  it("is off in a build with no ERROR_REPORTING_DSN, whatever transport is passed", () => {
    expect(startPhoneErrorReporting(() => undefined)).toBe(false);
  });
});
