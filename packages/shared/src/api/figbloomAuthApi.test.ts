import { describe, expect, it } from "vitest";
import {
  figbloomStartUrl,
  shouldAttemptFigbloomAutoSignIn,
  shouldHandleAccountMismatch,
  type StorageLike,
} from "./figbloomAuthApi";

function memoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => {
      map.set(k, v);
    },
  };
}

describe("figbloomAuthApi helpers", () => {
  it("detects ERP portal launch parameters only", () => {
    expect(shouldAttemptFigbloomAutoSignIn("?figbloom_company=comp_123")).toBe(true);
    expect(shouldAttemptFigbloomAutoSignIn("?figbloom=1")).toBe(true);
    expect(shouldAttemptFigbloomAutoSignIn("?figbloom=0")).toBe(false);
    expect(shouldAttemptFigbloomAutoSignIn("?next=/s/alliance")).toBe(false);
    expect(shouldAttemptFigbloomAutoSignIn("")).toBe(false);
  });

  it("builds start URLs cleanly with optional auto=1 and next", () => {
    expect(figbloomStartUrl("https://sms-api.figbloom.org/v1/auth/figbloom/start", { auto: true, next: "/s/alliance" })).toBe(
      "https://sms-api.figbloom.org/v1/auth/figbloom/start?auto=1&next=%2Fs%2Falliance",
    );
    expect(figbloomStartUrl("/v1/auth/figbloom/start", { next: "/platform" })).toBe(
      "/v1/auth/figbloom/start?next=%2Fplatform",
    );
  });

  it("enforces 10-minute sessionStorage dedupe and password-session guard for account mismatch", () => {
    const storage = memoryStorage();
    const base = {
      portalSub: "sub-a",
      productSub: "sub-b",
      currentSub: "sub-b",
      cognitoSignIn: true,
      autoSignIn: true,
      storage,
      nowMs: 1_800_000_000_000,
    };

    // First attempt is handled.
    expect(shouldHandleAccountMismatch(base)).toBe(true);
    // Same pair within 10 minutes is ignored to avoid reload loops.
    expect(shouldHandleAccountMismatch({ ...base, nowMs: base.nowMs + 5 * 60_000 })).toBe(false);
    // After 10 minutes it is allowed again.
    expect(shouldHandleAccountMismatch({ ...base, nowMs: base.nowMs + 10 * 60_000 + 1 })).toBe(true);

    // Password-only session (no currentSub) or mismatched productSub never acts.
    expect(shouldHandleAccountMismatch({ ...base, currentSub: null, storage: memoryStorage() })).toBe(false);
    expect(shouldHandleAccountMismatch({ ...base, productSub: "other", storage: memoryStorage() })).toBe(false);
    expect(shouldHandleAccountMismatch({ ...base, cognitoSignIn: false, storage: memoryStorage() })).toBe(false);
  });
});
