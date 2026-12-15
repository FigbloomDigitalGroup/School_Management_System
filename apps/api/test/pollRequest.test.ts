import type { FastifyRequest } from "fastify";
import { describe, expect, it } from "vitest";
import { isPollRequest } from "../src/http/middleware/authContext.js";

function req(method: string, headers: Record<string, string | undefined> = {}): FastifyRequest {
  return { method, headers } as unknown as FastifyRequest;
}

describe("isPollRequest (X-Figbloom-Poll)", () => {
  it("accepts X-Figbloom-Poll: 1 on GET and HEAD only", () => {
    expect(isPollRequest(req("GET", { "x-figbloom-poll": "1" }))).toBe(true);
    expect(isPollRequest(req("get", { "x-figbloom-poll": " 1 " }))).toBe(true);
    expect(isPollRequest(req("HEAD", { "x-figbloom-poll": "1" }))).toBe(true);
  });

  it("ignores non-1 values and missing headers", () => {
    expect(isPollRequest(req("GET", {}))).toBe(false);
    expect(isPollRequest(req("GET", { "x-figbloom-poll": "0" }))).toBe(false);
    expect(isPollRequest(req("GET", { "x-figbloom-poll": "true" }))).toBe(false);
  });

  it("ignores the header on write methods", () => {
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
      expect(isPollRequest(req(method, { "x-figbloom-poll": "1" }))).toBe(false);
    }
  });
});
