import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PlatformSmsOwnAccountSummary } from "@figbloom/shared";
import { SmsAccountDialogView, type SmsAccountDialogState, type SmsAccountDialogViewProps } from "./SmsAccountDialogView";

const own = (o: Partial<PlatformSmsOwnAccountSummary> = {}): PlatformSmsOwnAccountSummary =>
  ({ provider: "onfon", sender_id: "KIJANI", verified: false, last_test_outcome: null, used_this_month: 0, ...o });

const state = (o: Partial<SmsAccountDialogState> = {}): SmsAccountDialogState => ({
  schoolId: "66666666-6666-4666-8666-666666666666", schoolName: "Kijani Ridge", monthlyLimit: 1000, current: null, available: true, choice: "figbloom",
  senderId: "", apiKey: "", accountId: "", problems: {}, error: null, step: "form", confirmDisconnect: false, busy: null, test: null, ...o,
});

const noop = () => {};
/** The markup with the apostrophes readable. */
const html = (s: SmsAccountDialogState, p: Partial<SmsAccountDialogViewProps> = {}) =>
  renderToStaticMarkup(createElement(SmsAccountDialogView, {
    state: s, onChoice: noop, onField: noop, onSave: noop, onTest: noop, onAskDisconnect: noop, onCancelDisconnect: noop, onDisconnect: noop, onClose: noop, ...p,
  })).replaceAll("&#x27;", "'");

const buttons = (markup: string) => [...markup.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);
const buttonTag = (markup: string, label: string) => new RegExp(`<button[^>]*>${label}</button>`).exec(markup)?.[0] ?? "";
// (the button's class names contain "disabled:", so the attribute is looked for with its own spacing)
const isDisabled = (tag: string) => /\sdisabled(=""|\s|>)/.test(tag);
/** The radio box of one choice. */
const radio = (markup: string, value: string) => new RegExp(`<input[^>]*value="${value}"[^>]*>`).exec(markup)?.[0] ?? "";

describe("choosing the account", () => {
  it("offers Figbloom's account, an own Celcom account and an own Onfon account, with the school named in the title", () => {
    const out = html(state());
    expect(out).toContain('role="dialog"');
    expect(out).toContain("SMS account · Kijani Ridge");
    expect(out.match(/type="radio"/g)).toHaveLength(3);
    expect(out).toContain("Figbloom's account");
    expect(out).toContain("The school's own Celcom account");
    expect(out).toContain("The school's own Onfon account");
    expect(radio(out, "figbloom")).toContain('checked=""');
    expect(radio(out, "onfon")).not.toContain("checked");
  });

  it("for a school already on Figbloom's account: says so with its limit, shows no key fields and has nothing to save", () => {
    const out = html(state());
    expect(out).toContain("already sends through Figbloom's account, under its monthly limit of 1,000");
    expect(out).not.toContain('id="sms-account-key"');
    expect(out).not.toContain("<input type=\"password\"");
    expect(isDisabled(buttonTag(out, "Save"))).toBe(true);
    expect(buttons(out)).not.toContain("Use Figbloom's account");
  });

  it("marks the chosen account", () => {
    expect(radio(html(state({ choice: "onfon" })), "onfon")).toContain('checked=""');
    expect(radio(html(state({ choice: "celcom" })), "celcom")).toContain('checked=""');
    expect(radio(html(state({ choice: "celcom" })), "onfon")).not.toContain("checked");
  });
});

describe("the own-account form", () => {
  it("asks for a sender name, an API key and a Client ID for Onfon", () => {
    const out = html(state({ choice: "onfon" }));
    expect(out).toContain('id="sms-account-sender"');
    expect(out).toContain("Sender name");
    expect(out).toContain('maxLength="11"');
    expect(out).toContain('id="sms-account-key"');
    expect(out).toContain("API key");
    expect(out).toContain('id="sms-account-id"');
    expect(out).toContain(">Client ID<");
    expect(out).not.toContain("Partner ID");
    expect(out).toContain("The school pays Onfon directly");
    expect(isDisabled(buttonTag(out, "Save"))).toBe(false);
  });

  it("asks for a Partner ID for Celcom", () => {
    const out = html(state({ choice: "celcom" }));
    expect(out).toContain(">Partner ID<");
    expect(out).not.toContain("Client ID");
    expect(out).toContain("The school pays Celcom directly");
  });

  it("has the key as a password box that is never autofilled, and never prefilled", () => {
    const out = html(state({ choice: "onfon", current: own(), senderId: "KIJANI" }));
    const key = /<input[^>]*id="sms-account-key"[^>]*>/.exec(out)?.[0] ?? "";
    expect(key).toContain('type="password"');
    expect(key).toContain('autoComplete="off"');
    expect(key).toContain('value=""');
    const id = /<input[^>]*id="sms-account-id"[^>]*>/.exec(out)?.[0] ?? "";
    expect(id).toContain('value=""');
    expect(id).toContain('autoComplete="off"');
    // the sender name is not a secret, and may be shown
    expect(out).toMatch(/<input[^>]*id="sms-account-sender"[^>]*value="KIJANI"/);
    expect(out).toContain("It is never shown again");
  });

  it("says the school's texts are not billed, the limit does not apply, and nothing is sent until a test passes", () => {
    const out = html(state({ choice: "onfon" }));
    expect(out).toContain("Figbloom does not bill these texts");
    expect(out).toContain("monthly limit does not apply");
    expect(out).toContain("Until a test passes, none of the school's texts are sent");
  });

  it("tells staff to enter the keys again to change anything only when an own account already exists", () => {
    expect(html(state({ choice: "onfon" }))).not.toContain("Enter the keys again to change anything.");
    expect(html(state({ choice: "onfon", current: own() }))).toContain("Enter the keys again to change anything.");
  });

  it("shows what is wrong under each field", () => {
    const out = html(state({ choice: "onfon", problems: { senderId: "Enter the sender name.", apiKey: "That API key is too short.", accountId: "Enter the Client ID." } }));
    expect(out).toContain("Enter the sender name.");
    expect(out).toContain("That API key is too short.");
    expect(out).toContain("Enter the Client ID.");
    expect(out.match(/aria-invalid="true"/g)).toHaveLength(3);
  });

  it("disables everything while saving, and says so on the button", () => {
    const out = html(state({ choice: "onfon", busy: "saving", senderId: "KIJANI" }));
    expect(buttons(out)).toContain("Saving…");
    expect(out).toMatch(/<button[^>]*disabled[^>]*>Cancel/);
    expect(out).toMatch(/<input[^>]*id="sms-account-key"[^>]*disabled/);
    expect(out).toMatch(/<fieldset[^>]*disabled/);
  });

  it("says why a save failed", () => {
    const out = html(state({ choice: "onfon", error: "This server can't keep schools' SMS keys yet." }));
    expect(out).toContain('role="alert"');
    expect(out).toContain("This server can't keep schools' SMS keys yet.");
  });

  it("says up front when this server cannot keep keys, and does not let an own account be saved", () => {
    const out = html(state({ choice: "onfon", available: false }));
    expect(out).toContain("This server can't keep schools' SMS keys yet");
    expect(isDisabled(buttonTag(out, "Save"))).toBe(true);
    // Figbloom's account is still a choice, and a school already on it has nothing to disconnect
    expect(html(state({ available: false }))).not.toContain("can't keep schools' SMS keys");
  });
});

describe("a school that already has an own account", () => {
  it("shows the account with its badge, and offers to test the saved keys", () => {
    const out = html(state({ choice: "onfon", current: own({ verified: true, last_test_outcome: "ok" }) }));
    expect(out).toContain("Now: <span");
    expect(out).toContain("Own Onfon account · KIJANI");
    expect(out).toContain(">Working<");
    expect(buttons(out)).toContain("Test saved keys");
  });

  it("shows each state's badge", () => {
    expect(html(state({ choice: "onfon", current: own() }))).toContain(">Not tested<");
    expect(html(state({ choice: "onfon", current: own({ last_test_outcome: "rejected" }) }))).toContain(">Keys refused<");
    expect(html(state({ choice: "onfon", current: own({ last_test_outcome: "unreachable" }) }))).toContain("Couldn't reach provider");
  });

  it("offers to go back to Figbloom's account when that is chosen, and nothing to save", () => {
    const out = html(state({ choice: "figbloom", current: own() }));
    expect(buttons(out)).toContain("Use Figbloom's account");
    expect(buttons(out)).not.toContain("Save");
    expect(out).not.toContain('id="sms-account-key"');
    expect(buttons(out)).not.toContain("Test saved keys");
  });

  it("shows a test result in the form", () => {
    const out = html(state({ choice: "onfon", current: own(), test: { tone: "warn", text: "Onfon refused these keys. Check them and save again." } }));
    expect(out).toContain('data-testid="sms-test-result"');
    expect(out).toContain("Onfon refused these keys. Check them and save again.");
    expect(buttons(html(state({ choice: "onfon", current: own(), busy: "testing" })))).toContain("Testing…");
  });
});

describe("going back to Figbloom's account", () => {
  it("confirms first, with the school's monthly limit, and says the keys are erased", () => {
    const out = html(state({ choice: "figbloom", current: own(), confirmDisconnect: true, monthlyLimit: 2500 }));
    expect(out).toContain('data-testid="sms-disconnect-confirm"');
    expect(out).toContain("The school's texts will go through Figbloom's account again, under its monthly limit of 2,500.");
    expect(out).toContain("keys are erased");
    expect(buttons(out)).toEqual(expect.arrayContaining(["Go back", "Use Figbloom's account"]));
    // nothing else to fill in
    expect(out).not.toContain('id="sms-account-key"');
  });

  it("is disabled while it changes, and says why it failed", () => {
    const busy = html(state({ current: own(), confirmDisconnect: true, busy: "disconnecting" }));
    expect(buttons(busy)).toContain("Changing…");
    expect(busy).toMatch(/<button[^>]*disabled[^>]*>Go back/);
    expect(html(state({ current: own(), confirmDisconnect: true, error: "Confirm your password to continue." }))).toContain("Confirm your password to continue.");
  });
});

describe("after the keys are saved", () => {
  const saved = (o: Partial<SmsAccountDialogState> = {}) => state({ choice: "onfon", step: "saved", current: own(), ...o });

  it("says it is saved but not tested, that no texts are sent until a test passes, and offers Test connection", () => {
    const out = html(saved());
    expect(out).toContain('data-testid="sms-saved-note"');
    expect(out).toContain("Saved. Not tested yet: the school's texts are not being sent until a test passes.");
    expect(out).toContain(">Not tested<");
    expect(buttons(out)).toEqual(expect.arrayContaining(["Close", "Test connection"]));
  });

  it("holds no key field any more: the keys were cleared when they were saved", () => {
    const out = html(saved({ apiKey: "", accountId: "" }));
    expect(out).not.toContain("<input");
    expect(out).not.toContain("sms-account-key");
  });

  it("says Working with the credit after a test that passed", () => {
    const out = html(saved({ current: own({ verified: true, last_test_outcome: "ok" }), test: { tone: "ok", text: "Working. Credit: 1,234.5" } }));
    expect(out).toContain("Working. Credit: 1,234.5");
    expect(out).toContain(">Working<");
    expect(out).not.toContain("Not tested yet");
    expect(buttons(out)).toContain("Test again");
  });

  it("says the keys were refused, the provider could not be reached, or the account changed while testing", () => {
    expect(html(saved({ test: { tone: "warn", text: "Onfon refused these keys. Check them and save again." } }))).toContain("Onfon refused these keys. Check them and save again.");
    expect(html(saved({ test: { tone: "warn", text: "Couldn't reach Onfon. Try again." } }))).toContain("Couldn't reach Onfon. Try again.");
    const changed = html(saved({ test: { tone: "warn", text: "The account changed while testing. Test again." } }));
    expect(changed).toContain("The account changed while testing. Test again.");
    expect(changed).toContain('role="alert"');
    // a good result is a status, not an alert
    expect(html(saved({ test: { tone: "ok", text: "Working." } }))).not.toContain('role="alert"');
  });

  it("disables the buttons while testing, and says why a test failed", () => {
    const out = html(saved({ busy: "testing", error: "This school has no own SMS account, or its saved keys can no longer be read. Enter the keys again and save." }));
    expect(buttons(out)).toContain("Testing…");
    expect(out).toMatch(/<button[^>]*disabled[^>]*>Close/);
    expect(out).toContain("Enter the keys again and save.");
  });
});
