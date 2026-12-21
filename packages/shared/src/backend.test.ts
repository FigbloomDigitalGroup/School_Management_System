import { afterEach, describe, expect, it } from "vitest";
import { apiBaseUrl, initBackend, normaliseApiUrl, resetBackend } from "./backend";

afterEach(() => resetBackend());

describe("normaliseApiUrl", () => {
  it("trims and drops trailing slashes", () => {
    expect(normaliseApiUrl(" https://api.example.com/// ")).toBe("https://api.example.com");
    expect(normaliseApiUrl("http://localhost:4199")).toBe("http://localhost:4199");
  });
  it("keeps a path prefix", () => {
    expect(normaliseApiUrl("https://example.com/api/")).toBe("https://example.com/api");
  });
  it("refuses nothing, junk, other schemes, and a query or fragment", () => {
    expect(() => normaliseApiUrl("")).toThrow(/not set/);
    expect(() => normaliseApiUrl(undefined)).toThrow(/not set/);
    expect(() => normaliseApiUrl("not a url")).toThrow(/valid URL/);
    expect(() => normaliseApiUrl("ftp://x.test")).toThrow(/http or https/);
    expect(() => normaliseApiUrl("https://x.test?a=1")).toThrow(/query/);
    expect(() => normaliseApiUrl("https://x.test#f")).toThrow(/query/);
  });
});

describe("initBackend", () => {
  it("has no API address until it runs", () => {
    expect(() => apiBaseUrl()).toThrow(/initBackend/);
  });
  it("sets the API's address, normalised", () => {
    initBackend({ kind: "api", apiUrl: "https://api.example.com/" });
    expect(apiBaseUrl()).toBe("https://api.example.com");
  });
  it("refuses an address that is missing, and keeps the one it had", () => {
    initBackend({ kind: "api", apiUrl: "https://api.example.com" });
    expect(() => initBackend({ kind: "api" })).toThrow(/not set/);
    expect(apiBaseUrl()).toBe("https://api.example.com");
  });
  it("forgets the address on reset", () => {
    initBackend({ kind: "api", apiUrl: "https://api.example.com" });
    resetBackend();
    expect(() => apiBaseUrl()).toThrow(/initBackend/);
  });
});
