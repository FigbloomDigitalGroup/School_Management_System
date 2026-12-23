import { describe, expect, it } from "vitest";
import type { PlatformSmsOwnAccountSummary } from "@figbloom/shared";
import { afterKeysSaved, openSmsAccountDialog, withChoice, withField, withServerState } from "./smsAccountDialogState";

const own = (o: Partial<PlatformSmsOwnAccountSummary> = {}): PlatformSmsOwnAccountSummary =>
  ({ provider: "onfon", sender_id: "KIJANI", verified: false, last_test_outcome: null, used_this_month: 0, ...o });
const school = (o: { own_account?: PlatformSmsOwnAccountSummary | null } = {}) =>
  ({ school_id: "66666666-6666-4666-8666-666666666666", name: "Kijani Ridge", monthly_limit: 1000, own_account: null, ...o });

describe("opening the dialog", () => {
  it("starts on Figbloom's account for a school that has no own account, with every field empty", () => {
    expect(openSmsAccountDialog(school())).toMatchObject({
      schoolId: "66666666-6666-4666-8666-666666666666", schoolName: "Kijani Ridge", monthlyLimit: 1000, current: null, choice: "figbloom",
      senderId: "", apiKey: "", accountId: "", step: "form", confirmDisconnect: false, busy: null, test: null, error: null, available: null,
    });
  });

  it("starts on the school's own provider, with the sender name (not a secret) but never a key", () => {
    const d = openSmsAccountDialog(school({ own_account: own({ provider: "celcom", sender_id: "ALPHA" }) }));
    expect(d.choice).toBe("celcom");
    expect(d.senderId).toBe("ALPHA");
    expect(d.apiKey).toBe("");
    expect(d.accountId).toBe("");
    expect(d.current).toEqual(own({ provider: "celcom", sender_id: "ALPHA" }));
  });
});

describe("the keys in the dialog's state", () => {
  const typed = () => withField(withField(withField(withChoice(openSmsAccountDialog(school()), "onfon"), "senderId", "KIJANI"), "apiKey", "THE-SECRET-KEY"), "accountId", "4455");

  it("are kept while typing", () => {
    expect(typed()).toMatchObject({ senderId: "KIJANI", apiKey: "THE-SECRET-KEY", accountId: "4455" });
  });

  it("are cleared the moment they are saved, and the dialog moves on to the test", () => {
    const after = afterKeysSaved(typed(), own());
    expect(after.apiKey).toBe("");
    expect(after.accountId).toBe("");
    expect(after.step).toBe("saved");
    expect(after.current).toEqual(own());
    expect(after.test).toBeNull();
    expect(JSON.stringify(after)).not.toContain("THE-SECRET-KEY");
    expect(JSON.stringify(after)).not.toContain("4455");
  });

  it("are cleared when a different account is chosen, even Figbloom's", () => {
    for (const choice of ["figbloom", "celcom", "onfon"] as const) {
      const after = withChoice(typed(), choice);
      expect(after.apiKey).toBe("");
      expect(after.accountId).toBe("");
      expect(after.choice).toBe(choice);
    }
  });

  it("a field's complaint and the last error go away when it is typed into again", () => {
    const d = { ...typed(), problems: { apiKey: "That API key is too short.", senderId: "Enter the sender name." }, error: "This server can't keep schools' SMS keys yet." };
    const after = withField(d, "apiKey", "longer-key-1234");
    expect(after.problems).toEqual({ senderId: "Enter the sender name." });
    expect(after.error).toBeNull();
  });
});

describe("what the server says when the dialog opens", () => {
  it("says whether keys can be kept, and takes the account as the server has it now (even none)", () => {
    const d = openSmsAccountDialog(school({ own_account: own() }));
    expect(withServerState(d, false, null)).toMatchObject({ available: false, current: null });
    expect(withServerState(d, true, own({ verified: true, last_test_outcome: "ok" })).current).toEqual(own({ verified: true, last_test_outcome: "ok" }));
  });

  it("does not overwrite what a save or a test already showed, if the answer comes late", () => {
    const saved = afterKeysSaved(openSmsAccountDialog(school()), own());
    expect(withServerState(saved, true, null)).toMatchObject({ available: true, current: own(), step: "saved" });
    const saving = { ...openSmsAccountDialog(school()), busy: "saving" as const };
    expect(withServerState(saving, true, own()).current).toBeNull();
  });
});
