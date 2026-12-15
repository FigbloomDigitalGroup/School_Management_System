import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "./api/errors";
import {
  MAX_MESSAGE,
  MAX_STACK,
  buildReport,
  configureErrorReporting,
  isErrorReportingOn,
  isExpectedNoise,
  reportError,
  scrubRoute,
  scrubStack,
  scrubText,
  type ErrorReport,
} from "./errorReporting";

const BASE = { app: "web" as const };

afterEach(() => {
  configureErrorReporting({ app: "web" }); // off again
});

function turnOn(extra: Partial<Parameters<typeof configureErrorReporting>[0]> = {}) {
  const sent: ErrorReport[] = [];
  const on = configureErrorReporting({ dsn: "https://key@collector.example/1", app: "web", transport: (r) => void sent.push(r), ...extra });
  return { sent, on };
}

describe("off by default", () => {
  it("does nothing when never configured", () => {
    expect(isErrorReportingOn()).toBe(false);
    expect(reportError(new Error("x"))).toBe(false);
  });

  it("stays off without a DSN, even with a transport", () => {
    const transport = vi.fn();
    expect(configureErrorReporting({ app: "web", transport })).toBe(false);
    expect(configureErrorReporting({ dsn: "   ", app: "web", transport })).toBe(false);
    expect(reportError(new Error("x"))).toBe(false);
    expect(transport).not.toHaveBeenCalled();
  });

  it("stays off with a DSN but no transport (no vendor chosen yet)", () => {
    expect(configureErrorReporting({ dsn: "https://key@collector.example/1", app: "web" })).toBe(false);
    expect(reportError(new Error("x"))).toBe(false);
  });

  it("turns on with a DSN and a transport, and off again when reconfigured without them", () => {
    const { sent, on } = turnOn();
    expect(on).toBe(true);
    expect(reportError(new Error("boom"))).toBe(true);
    expect(sent).toHaveLength(1);
    configureErrorReporting({ app: "web" });
    expect(reportError(new Error("again"))).toBe(false);
    expect(sent).toHaveLength(1);
  });
});

describe("scrubText", () => {
  it("removes e-mail addresses, ids, person numbers and phone numbers", () => {
    const out = scrubText("Could not load jane.mwangi@example.com 3f2a9c1e-0b7d-4c1a-9e55-1a2b3c4d5e6f ST-0042 +254712345678 or 0712 345 678");
    expect(out).toBe("Could not load <email> <id> <id> <num> or <num>");
  });

  it("drops query strings and fragments from URLs", () => {
    expect(scrubText("GET https://api.example/v1/x?token=abc&q=Jane#frag failed")).toBe("GET https://api.example/v1/x failed");
  });

  it("leaves ordinary words and short numbers alone", () => {
    expect(scrubText("Cannot read properties of undefined (reading 'map') at row 12")).toBe("Cannot read properties of undefined (reading 'map') at row 12");
  });
});

describe("scrubStack", () => {
  it("keeps line and column numbers in frames, scrubs the message line and any ids", () => {
    const stack = [
      "TypeError: no learner jane@example.com 0712345678",
      "    at render (https://schoolmanagement.figbloom.org/assets/index-abc.js?v=1:1:123456)",
      "    at go (https://schoolmanagement.figbloom.org/assets/x.js:20:5)",
    ].join("\n");
    const out = scrubStack(stack);
    expect(out).toContain("TypeError: no learner <email> <num>");
    expect(out).toContain("index-abc.js:1:123456");
    expect(out).not.toContain("?v=1");
    expect(out).toContain("x.js:20:5");
  });

  it("handles Safari-style frames", () => {
    const out = scrubStack("boom\nrender@https://h.example/a.js?x=1:10:20\ngo@https://h.example/a.js:11:2");
    expect(out).toContain("render@https://h.example/a.js:10:20");
  });
});

describe("scrubRoute", () => {
  it("replaces school and organisation slugs and anything that is not a plain screen word", () => {
    expect(scrubRoute("/s/kijani-ridge/admin/learners/3f2a9c1e-0b7d-4c1a-9e55-1a2b3c4d5e6f?tab=fees")).toBe("/s/:school/admin/learners/:x");
    expect(scrubRoute("/org/acme-group/schools")).toBe("/org/:org/schools");
    expect(scrubRoute("/s/x/teacher/gradebook#top")).toBe("/s/:school/teacher/gradebook");
    expect(scrubRoute("/s/x/admin/classes/grade-7-blue")).toBe("/s/:school/admin/classes/:x");
  });

  it("returns nothing for an empty path", () => {
    expect(scrubRoute("")).toBeUndefined();
    expect(scrubRoute(undefined)).toBeUndefined();
  });
});

describe("buildReport", () => {
  it("reduces an API error to code, status and request id: the server's message can carry names", () => {
    const err = new ApiError({ status: 404, code: "not_found", message: "Learner Jane Wanjiru (ST-0042) not found", requestId: "req_1234567890" });
    const r = buildReport(err, { source: "manual" }, BASE);
    expect(r).toMatchObject({ name: "ApiError", message: "not_found (HTTP 404)", apiStatus: 404, apiCode: "not_found", requestId: "req_1234567890" });
    expect(JSON.stringify(r)).not.toMatch(/Jane|Wanjiru|ST-0042/);
    expect(r.stack).toBeUndefined();
  });

  it("never stringifies a thrown object", () => {
    const r = buildReport({ learner: "Jane Wanjiru", phone: "0712345678" }, {}, BASE);
    expect(r).toMatchObject({ name: "NonError", message: "a object value was thrown" });
    expect(JSON.stringify(r)).not.toMatch(/Jane|0712/);
    expect(buildReport(null, {}, BASE).message).toBe("a null value was thrown");
  });

  it("scrubs a thrown string and an Error message, and caps their length", () => {
    expect(buildReport("failed for jane@example.com", {}, BASE).message).toBe("failed for <email>");
    const long = buildReport(new Error("x".repeat(MAX_MESSAGE * 3)), {}, BASE);
    expect(long.message).toHaveLength(MAX_MESSAGE);
    const stacky = new Error("s");
    stacky.stack = "Error: s\n" + "    at f (a.js:1:1)\n".repeat(1000);
    expect(buildReport(stacky, {}, BASE).stack!.length).toBeLessThanOrEqual(MAX_STACK);
  });

  it("takes only a plain identifier as the error name", () => {
    const e = new Error("m");
    e.name = "Jane Wanjiru";
    expect(buildReport(e, {}, BASE).name).toBe("Error");
    e.name = "TypeError";
    expect(buildReport(e, {}, BASE).name).toBe("TypeError");
  });

  it("accepts a request id only if it looks like one, from the error or the context", () => {
    const e = Object.assign(new Error("m"), { requestId: "3f2a9c1e-0b7d-4c1a-9e55-1a2b3c4d5e6f" });
    expect(buildReport(e, {}, BASE).requestId).toBe("3f2a9c1e-0b7d-4c1a-9e55-1a2b3c4d5e6f");
    expect(buildReport(new Error("m"), { requestId: "Jane Wanjiru" }, BASE).requestId).toBeUndefined();
    expect(buildReport(Object.assign(new Error("m"), { requestId: "jane@example.com" }), {}, BASE).requestId).toBeUndefined();
  });

  it("takes only a role kind, never a name or an id", () => {
    expect(buildReport(new Error("m"), {}, { ...BASE, role: "teacher" }).role).toBe("teacher");
    expect(buildReport(new Error("m"), {}, { ...BASE, role: "Jane Wanjiru" }).role).toBeUndefined();
    expect(buildReport(new Error("m"), {}, { ...BASE, role: "3f2a9c1e-0b7d-4c1a-9e55-1a2b3c4d5e6f" }).role).toBeUndefined();
  });

  it("has no field outside the documented payload", () => {
    const e = Object.assign(new Error("m"), { learner: "Jane", token: "secret", response: { body: "x" } });
    const r = buildReport(e, { source: "react", componentStack: "\n    at Foo (a.js:1:1)" }, { ...BASE, release: "abc123", route: "/s/k/admin", role: "head" });
    const allowed = ["app", "source", "name", "message", "stack", "componentStack", "release", "route", "requestId", "role", "apiStatus", "apiCode"];
    expect(Object.keys(r).filter((k) => !allowed.includes(k))).toEqual([]);
    expect(JSON.stringify(r)).not.toMatch(/Jane|secret/);
  });
});

describe("reportError", () => {
  it("uses the route and role readers at the time of the error, and survives a reader that throws", () => {
    const { sent } = turnOn({ getRoute: () => "/s/kijani-ridge/teacher/attendance", getRole: () => "teacher", release: " v1 " });
    reportError(new Error("one"));
    expect(sent[0]).toMatchObject({ app: "web", source: "manual", route: "/s/:school/teacher/attendance", role: "teacher", release: "v1" });
    const second = turnOn({ getRoute: () => { throw new Error("no window"); } });
    expect(reportError(new Error("two"))).toBe(true);
    expect(second.sent[0]!.route).toBeUndefined();
  });

  it("drops the same error repeated within a minute, then lets it through again", () => {
    let t = 1_000_000;
    const { sent } = turnOn({ now: () => t });
    const err = new Error("same");
    expect(reportError(err)).toBe(true);
    expect(reportError(err)).toBe(false);
    t += 59_000;
    expect(reportError(err)).toBe(false);
    t += 2_000;
    expect(reportError(err)).toBe(true);
    expect(sent).toHaveLength(2);
  });

  it("caps the reports in a minute", () => {
    let t = 5_000_000;
    const { sent } = turnOn({ now: () => t, maxPerMinute: 3 });
    for (let i = 0; i < 10; i++) reportError(new Error(`different ${i}`));
    expect(sent).toHaveLength(3);
    t += 61_000;
    expect(reportError(new Error("later"))).toBe(true);
  });

  it("never throws, whether the transport throws or returns a rejected promise", async () => {
    turnOn({ transport: () => { throw new Error("collector down"); } });
    expect(() => reportError(new Error("a"))).not.toThrow();
    turnOn({ transport: () => Promise.reject(new Error("offline")) });
    expect(() => reportError(new Error("b"))).not.toThrow();
    await new Promise((r) => setTimeout(r, 0)); // an unhandled rejection would fail the run here
  });

  it("does not report requests that got no answer, but does report an unhandled 403 or 500", () => {
    const { sent } = turnOn();
    for (const code of ["network_error", "timeout", "aborted"] as const) {
      expect(reportError(new ApiError({ status: 0, code, message: "no answer" }))).toBe(false);
    }
    expect(isExpectedNoise(new Error("network_error"))).toBe(false);
    expect(reportError(new ApiError({ status: 403, code: "forbidden", message: "no" }))).toBe(true);
    expect(reportError(new ApiError({ status: 500, code: "internal_error", message: "no", requestId: "req_abcdefgh" }))).toBe(true);
    expect(sent.map((r) => r.apiCode)).toEqual(["forbidden", "internal_error"]);
  });

  it("passes the source and the component stack on", () => {
    const { sent } = turnOn();
    reportError(new Error("render"), { source: "react", componentStack: "\n    at Broken (https://h.example/a.js?x=1:3:4)" });
    expect(sent[0]).toMatchObject({ source: "react" });
    expect(sent[0]!.componentStack).toContain("at Broken (https://h.example/a.js:3:4)");
  });
});
