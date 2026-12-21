import { describe, expect, it } from "vitest";

import { emailOutcomeLine, passwordResetRequestedMessage, recoveryLinkProblem, roleFromLoginId } from "./passwordReset";

describe("emailOutcomeLine", () => {
  it("says where it went, or why not", () => {
    expect(emailOutcomeLine({ status: "sent", to: "o@x.com" })).toBe("Also emailed to o@x.com.");
    expect(emailOutcomeLine({ status: "failed", to: "o@x.com", reason: "Resend answered 500" })).toBe("Not emailed: Resend answered 500.");
    expect(emailOutcomeLine({ status: "not_configured" })).toBe("Not emailed: email isn't set up yet.");
    expect(emailOutcomeLine(undefined)).toBe("Not emailed.");
  });
});

describe("passwordResetRequestedMessage", () => {
  it("never claims the ID exists", () => {
    for (const role of ["student", "parent", "teacher", "driver", null] as const) {
      expect(passwordResetRequestedMessage(role)).toMatch(/^If that ID is right/);
    }
  });

  it("points a learner at their parent too", () => {
    expect(passwordResetRequestedMessage("student")).toMatch(/parent/);
    expect(passwordResetRequestedMessage("teacher")).not.toMatch(/parent/);
  });
});

describe("recoveryLinkProblem", () => {
  it("is null for a normal recovery link", () => {
    expect(recoveryLinkProblem("#access_token=x&type=recovery", "")).toBeNull();
    expect(recoveryLinkProblem("", "")).toBeNull();
  });

  it("explains an expired or used link from the hash", () => {
    expect(recoveryLinkProblem("#error=access_denied&error_code=otp_expired&error_description=Email+link+is+invalid", "")).toMatch(/expired/);
  });

  it("reads the error from the query too", () => {
    expect(recoveryLinkProblem("", "?error=server_error&error_code=unexpected")).toMatch(/didn't work/);
  });
});

describe("roleFromLoginId", () => {
  it("reads the role from the prefix, whatever the case", () => {
    expect(roleFromLoginId("st-0001")).toBe("student");
    expect(roleFromLoginId(" PT-0029 ")).toBe("parent");
    expect(roleFromLoginId("TC-0001")).toBe("teacher");
  });

  it("is null for anything else", () => {
    expect(roleFromLoginId("XX-0001")).toBeNull();
    expect(roleFromLoginId("")).toBeNull();
  });
});
