import { describe, expect, it } from "vitest";
import { sessionEventOf } from "./session";

describe("sessionEventOf", () => {
  it("names the login library's events in this module's words", () => {
    expect(sessionEventOf("INITIAL_SESSION")).toBe("initial");
    expect(sessionEventOf("SIGNED_IN")).toBe("signed-in");
    expect(sessionEventOf("SIGNED_OUT")).toBe("signed-out");
    expect(sessionEventOf("TOKEN_REFRESHED")).toBe("refreshed");
    expect(sessionEventOf("USER_UPDATED")).toBe("updated");
    expect(sessionEventOf("PASSWORD_RECOVERY")).toBe("password-recovery");
  });
  it("calls anything else other", () => {
    expect(sessionEventOf("MFA_CHALLENGE_VERIFIED")).toBe("other");
    expect(sessionEventOf("")).toBe("other");
  });
});
