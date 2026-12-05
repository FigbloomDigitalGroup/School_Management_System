import { describe, expect, it } from "vitest";
import { formatCountdown, LOCKOUT_FALLBACK_SECONDS, LOCKOUT_MAX_SECONDS, lockoutSecondsFrom, secondsUntil, spokenCountdown } from "./lockout";

describe("lockoutSecondsFrom", () => {
  it("is the Retry-After the server sent, for a throttle", () => {
    expect(lockoutSecondsFrom({ code: "rate_limited", retryAfterSeconds: 42 })).toBe(42);
  });

  it("rounds a fraction up, never down", () => {
    expect(lockoutSecondsFrom({ code: "rate_limited", retryAfterSeconds: 0.2 })).toBe(1);
  });

  it("uses the fallback wait when the throttle came without a time", () => {
    expect(lockoutSecondsFrom({ code: "rate_limited", retryAfterSeconds: null })).toBe(LOCKOUT_FALLBACK_SECONDS);
    expect(lockoutSecondsFrom({ code: "rate_limited", retryAfterSeconds: 0 })).toBe(LOCKOUT_FALLBACK_SECONDS);
    expect(lockoutSecondsFrom({ code: "rate_limited" })).toBe(LOCKOUT_FALLBACK_SECONDS);
    expect(lockoutSecondsFrom({ code: "rate_limited", retryAfterSeconds: Number.NaN })).toBe(LOCKOUT_FALLBACK_SECONDS);
  });

  it("does not trust a wait longer than the server's own window", () => {
    expect(lockoutSecondsFrom({ code: "rate_limited", retryAfterSeconds: 86_400 })).toBe(LOCKOUT_MAX_SECONDS);
  });

  it("is null for every other error and for things that are not errors", () => {
    expect(lockoutSecondsFrom({ code: "unauthorized", retryAfterSeconds: 10 })).toBeNull();
    expect(lockoutSecondsFrom({ code: "service_unavailable", retryAfterSeconds: 1 })).toBeNull();
    expect(lockoutSecondsFrom(new Error("boom"))).toBeNull();
    expect(lockoutSecondsFrom(null)).toBeNull();
    expect(lockoutSecondsFrom("rate_limited")).toBeNull();
  });
});

describe("secondsUntil", () => {
  it("rounds up, so the last moment reads 1 and 0 means it is over", () => {
    expect(secondsUntil(10_000, 0)).toBe(10);
    expect(secondsUntil(10_000, 9_001)).toBe(1);
    expect(secondsUntil(10_000, 10_000)).toBe(0);
    expect(secondsUntil(10_000, 12_000)).toBe(0);
  });
});

describe("formatCountdown", () => {
  it("writes minutes and two-digit seconds", () => {
    expect(formatCountdown(0)).toBe("0:00");
    expect(formatCountdown(5)).toBe("0:05");
    expect(formatCountdown(42)).toBe("0:42");
    expect(formatCountdown(65)).toBe("1:05");
    expect(formatCountdown(900)).toBe("15:00");
  });

  it("never goes below zero", () => {
    expect(formatCountdown(-3)).toBe("0:00");
  });
});

describe("spokenCountdown", () => {
  it("says it in words, singular where it is one", () => {
    expect(spokenCountdown(1)).toBe("1 second");
    expect(spokenCountdown(42)).toBe("42 seconds");
    expect(spokenCountdown(60)).toBe("1 minute");
    expect(spokenCountdown(65)).toBe("1 minute 5 seconds");
    expect(spokenCountdown(121)).toBe("2 minutes 1 second");
    expect(spokenCountdown(120)).toBe("2 minutes");
  });
});
