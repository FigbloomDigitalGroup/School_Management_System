import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { GuardianInvitationPreview } from "@figbloom/shared";
import { guardianInviteWords, PhoneAccountDone } from "./GuardianInviteViews";

const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const preview = (over: Partial<GuardianInvitationPreview>): GuardianInvitationPreview => ({
  schoolName: "Gate Test Academy", relationship: "Mother", contactMethod: "email", existingAccount: false, ...over,
});

describe("the accept page words for each kind of guardian invitation", () => {
  it("a texted phone invitation makes a new account: password, the number it was texted to, and a login ID at the end", () => {
    const w = guardianInviteWords(preview({ contactMethod: "sms", existingAccount: false }), false);
    expect(w.makesPhoneAccount).toBe(true);
    expect(w.signInNote).toBeNull();
    expect(w.contactLabel).toBe("Your phone number");
    expect(w.contactHint).toContain("texted to");
    expect(w.intro).toContain("Gate Test Academy has invited you");
    expect(w.intro).toContain("as their mother");
    expect(w.intro).toContain("choose a password");
    expect(w.intro).toContain("login ID");
  });

  it("a phone code handed over by hand still needs an account to sign in to, and says what to ask the office", () => {
    const w = guardianInviteWords(preview({ contactMethod: "sms", existingAccount: true }), false);
    expect(w.makesPhoneAccount).toBe(false);
    expect(w.signInNote).toContain("joins an account you already have");
    expect(w.signInNote).toContain("text you a new invitation");
    expect(guardianInviteWords(preview({ contactMethod: "sms", existingAccount: true }), true).signInNote).toBeNull();
    expect(guardianInviteWords(preview({ contactMethod: "sms", existingAccount: true }), null).signInNote).toBeNull();
  });

  it("an e-mail invitation is as before", () => {
    const w = guardianInviteWords(preview({ contactMethod: "email", existingAccount: false }), false);
    expect(w.makesPhoneAccount).toBe(false);
    expect(w.contactLabel).toBe("Your e-mail address");
    expect(w.contactHint).toContain("what you will sign in with");
    const existing = guardianInviteWords(preview({ contactMethod: "email", existingAccount: true }), false);
    expect(existing.signInNote).toContain("already has an account");
    expect(existing.signInNote).not.toContain("text you");
  });
});

describe("the end of a phone-only sign-up", () => {
  const done = (over: Record<string, unknown> = {}) =>
    renderToStaticMarkup(createElement(PhoneAccountDone, { schoolName: "Gate Test Academy", loginId: "PT-0042", schoolCode: "gate-test", texted: true, onSignIn: () => {}, ...over }));

  it("shows the login ID and the school code, says the password is the one just chosen, and offers Sign in", () => {
    const out = text(done());
    expect(out).toContain("Your login ID: PT-0042 · School code: gate-test");
    expect(out).toContain("password you just chose");
    expect(out).toContain("texted the login ID to your phone");
    expect(out).toContain("Sign in");
    expect(done()).toContain("<button");
  });

  it("tells the person to write the login ID down when it could not be texted", () => {
    const out = text(done({ texted: false }));
    expect(out).toContain("could not text the login ID");
    expect(out).toContain("write it down");
  });

  it("a driver invited by text: no school name is known, so the heading says only that they are in (migration 204)", () => {
    const out = text(done({ schoolName: undefined, loginId: "DR-0007" }));
    expect(out).toContain("You are in");
    expect(out).not.toContain("You are in at");
    expect(out).toContain("Your login ID: DR-0007 · School code: gate-test");
  });
});
