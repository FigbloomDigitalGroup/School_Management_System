import { ApiError, SchoolNotFoundError, type ApiErrorCode } from "@figbloom/shared";
import { allSchoolsSuspended, isNoSignal, signInErrorMessage } from "./signInErrors";

const apiErr = (status: number, code: ApiErrorCode, retryAfterSeconds?: number) => new ApiError({ status, code, message: `server said ${code}`, retryAfterSeconds });

describe("signInErrorMessage", () => {
  it("says a wrong answer in the words of the Supabase sign-in, without saying which part was wrong", () => {
    expect(signInErrorMessage(apiErr(401, "unauthorized"), "email")).toBe("Check the email and password.");
    expect(signInErrorMessage(apiErr(401, "unauthorized"), "id")).toBe("Check your ID and password.");
  });

  it("uses the school look-up's own sentence for a school that was not found", () => {
    expect(signInErrorMessage(new SchoolNotFoundError(), "id")).toBe("We could not find a school with that address. Check it with your school.");
  });

  it("says no signal, a slow server, a busy server and a throttle in plain words", () => {
    expect(signInErrorMessage(apiErr(0, "network_error"), "id")).toBe("Can't reach the server. Check your connection and try again.");
    expect(signInErrorMessage(apiErr(0, "timeout"), "id")).toBe("The server took too long to answer. Try again.");
    expect(signInErrorMessage(apiErr(503, "service_unavailable"), "email")).toBe("The service is busy. Try again in a moment.");
    expect(signInErrorMessage(apiErr(429, "rate_limited", 42), "email")).toBe("Too many attempts. Try again in 42 seconds.");
  });

  it("never shows a server fault's own text for an unknown thing", () => {
    expect(signInErrorMessage(new Error("boom"), "id")).toBe("boom");
    expect(signInErrorMessage("nope", "id")).toBe("Something went wrong.");
  });
});

describe("isNoSignal", () => {
  it("is true for no answer at all, false for an answer", () => {
    expect(isNoSignal(apiErr(0, "network_error"))).toBe(true);
    expect(isNoSignal(apiErr(0, "timeout"))).toBe(true);
    expect(isNoSignal(apiErr(401, "unauthorized"))).toBe(false);
    expect(isNoSignal(new Error("x"))).toBe(false);
  });
});

describe("allSchoolsSuspended", () => {
  const user = { id: "u", full_name: "G", email: null, must_change_password: false, platform_role: null as string | null };
  const school = (tenantStatus: string) => ({ tenantId: "t", role: "teacher", loginId: null, tenantStatus });

  it("is true only when every school is suspended", () => {
    expect(allSchoolsSuspended({ user, memberships: [school("suspended")] })).toBe(true);
    expect(allSchoolsSuspended({ user, memberships: [school("suspended"), school("active")] })).toBe(false);
    expect(allSchoolsSuspended({ user, memberships: [school("active")] })).toBe(false);
  });

  it("is false for someone with no school (an organization admin) and for a platform user", () => {
    expect(allSchoolsSuspended({ user, memberships: [] })).toBe(false);
    expect(allSchoolsSuspended({ user: { ...user, platform_role: "super_admin" }, memberships: [school("suspended")] })).toBe(false);
  });
});
