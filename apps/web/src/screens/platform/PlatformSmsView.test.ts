import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PlatformSmsOwnAccountSummary, PlatformSmsSchool } from "@figbloom/shared";
import { PlatformSmsView, type PlatformSmsViewProps } from "./PlatformSmsView";

const school = (o: Partial<PlatformSmsSchool> = {}): PlatformSmsSchool => ({ school_id: "66666666-6666-4666-8666-666666666666", name: "Alpha Academy", monthly_limit: 1000, used_this_month: 412, own_account: null, ...o });
const own = (o: Partial<PlatformSmsOwnAccountSummary> = {}): PlatformSmsOwnAccountSummary =>
  ({ provider: "onfon", sender_id: "KIJANI", verified: true, last_test_outcome: "ok", used_this_month: 0, ...o });

const html = (p: Partial<PlatformSmsViewProps> = {}) =>
  renderToStaticMarkup(createElement(PlatformSmsView, {
    configured: true, balance: 1234.5, schools: [school()], total: 1, filter: "", edit: null,
    onFilter: () => {}, onEdit: () => {}, onAccount: () => {}, onEditText: () => {}, onSave: () => {}, onCancel: () => {}, ...p,
  }));

const buttonLabels = (markup: string) => [...markup.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);

describe("the top of the page", () => {
  it("says SMS is on and shows the Celcom balance", () => {
    const out = html();
    expect(out).toContain("Celcom Africa is set up");
    expect(out).toContain(">On<");
    expect(out).toContain("1,234.5");
  });

  it("says SMS is off, and the balance is not available", () => {
    const out = html({ configured: false, balance: null });
    expect(out).toContain(">Off<");
    expect(out).toContain("no school can send until it is");
    expect(out).toContain("Not available");
  });
});

describe("the schools table", () => {
  it("shows each school's use and monthly limit, with a way to change the limit", () => {
    const out = html({ schools: [school(), school({ school_id: "b", name: "Beta School", used_this_month: 7, monthly_limit: 500 })], total: 2 });
    expect(out).toContain("Alpha Academy");
    expect(out).toContain("Beta School");
    expect(out).toContain(">412<");
    expect(out).toContain(">500<");
    expect(out.match(/>Change</g)).toHaveLength(2);
  });

  it("marks a school at its limit and a school that cannot send", () => {
    const out = html({ schools: [school({ used_this_month: 1000 }), school({ school_id: "b", name: "Beta", monthly_limit: 0, used_this_month: 0 })], total: 2 });
    expect(out).toContain("At limit");
    expect(out).toContain("Cannot send");
    // a school with a limit of 0 is not "at its limit"
    expect(out.match(/At limit/g)).toHaveLength(1);
  });

  it("has a name filter, and says no school matches when the filter finds none", () => {
    const out = html({ schools: [], total: 3, filter: "zzz" });
    expect(out).toContain('id="sms-school-filter"');
    expect(out).toContain("No school matches");
    expect(html({ schools: [], total: 0 })).toContain("No schools yet");
  });
});

describe("changing a limit in place", () => {
  const id = "66666666-6666-4666-8666-666666666666";

  it("shows a number box with the current limit, Save and Cancel for that school only", () => {
    const out = html({
      schools: [school(), school({ school_id: "b", name: "Beta School" })], total: 2,
      edit: { schoolId: id, text: "1000", error: null, saving: false },
    });
    expect(out).toContain(`id="sms-limit-${id}"`);
    expect(out).toContain('value="1000"');
    expect(out).toContain('inputMode="numeric"');
    expect(buttonLabels(out)).toEqual(expect.arrayContaining(["Save", "Cancel"]));
    // the other school still offers Change; the one being edited does not
    expect(out.match(/>Change</g)).toHaveLength(1);
    expect(out).not.toContain('id="sms-limit-b"');
  });

  it("shows what is wrong under the box", () => {
    const out = html({ edit: { schoolId: id, text: "-3", error: "Use a whole number, 0 or more, with no letters or decimals.", saving: false } });
    expect(out).toContain("Use a whole number, 0 or more");
    expect(out).toContain('aria-invalid="true"');
  });

  it("disables everything while it saves, and says so on the button", () => {
    const out = html({ edit: { schoolId: id, text: "2000", error: null, saving: true } });
    expect(buttonLabels(out)).toContain("Saving…");
    expect(out).toMatch(/<input[^>]*disabled/);
    expect(out).toMatch(/<button[^>]*disabled[^>]*>Cancel/);
  });
});
describe("each school's SMS account", () => {
  it("says Figbloom's account for a school on it, with an SMS account action", () => {
    const out = html();
    expect(out).toContain("SMS account");
    expect(out).toContain("Figbloom&#x27;s account");
    expect(out).toContain('aria-label="Change the SMS account for Alpha Academy"');
    expect(buttonLabels(out)).toContain("SMS account");
    expect(out).not.toMatch(/Working|Not tested|Keys refused/);
    expect(out).not.toContain("not applied");
  });

  it("names a school's own account with its provider and sender name, and a badge for each state", () => {
    const states: Array<[Partial<PlatformSmsOwnAccountSummary>, string]> = [
      [{ verified: true, last_test_outcome: "ok" }, "Working"],
      [{ verified: false, last_test_outcome: null }, "Not tested"],
      [{ verified: false, last_test_outcome: "rejected" }, "Keys refused"],
      [{ verified: false, last_test_outcome: "unreachable" }, "Couldn&#x27;t reach provider"],
    ];
    for (const [o, label] of states) {
      const out = html({ schools: [school({ own_account: own(o) })] });
      expect(out).toContain("Own Onfon account · KIJANI");
      expect(out).toContain(`>${label}<`);
      // exactly one badge of the four
      expect(out.match(/>(Working|Not tested|Keys refused|Couldn&#x27;t reach provider)</g)).toHaveLength(1);
    }
    const celcom = html({ schools: [school({ own_account: own({ provider: "celcom", sender_id: "ALPHA" }) })] });
    expect(celcom).toContain("Own Celcom account · ALPHA");
  });

  it("shows Figbloom's account use as before, plus the texts on the own account 'not billed' when there are some", () => {
    const out = html({ schools: [school({ used_this_month: 12, own_account: own({ used_this_month: 1234 }) })] });
    expect(out).toContain(">12<");
    expect(out).toContain("1,234 on own account (not billed)");
    expect(html({ schools: [school({ own_account: own({ used_this_month: 0 }) })] })).not.toContain("on own account");
    expect(html()).not.toContain("on own account");
  });

  it("says the limit is not applied on an own account, keeps it editable, and never shows 'At limit' for it", () => {
    const out = html({ schools: [school({ monthly_limit: 100, used_this_month: 100, own_account: own() })] });
    expect(out).toContain(">100<");
    expect(out).toContain("not applied");
    expect(out).not.toContain("At limit");
    expect(out).toContain(">Change<");
    // the same numbers on Figbloom's account are at the limit
    expect(html({ schools: [school({ monthly_limit: 100, used_this_month: 100 })] })).toContain("At limit");
    // a stored limit of 0 is not "Cannot send" for a school that sends on its own account
    const zero = html({ schools: [school({ monthly_limit: 0, used_this_month: 0, own_account: own() })] });
    expect(zero).not.toContain("Cannot send");
    expect(zero).toContain("not applied");
  });

  it("disables the SMS account action while a limit is being saved", () => {
    const out = html({ edit: { schoolId: "66666666-6666-4666-8666-666666666666", text: "2000", error: null, saving: true } });
    expect(out).toMatch(/<button[^>]*disabled[^>]*>SMS account/);
  });

  it("explains the own account at the foot of the page", () => {
    const out = html();
    expect(out).toContain("not billed by Figbloom");
    expect(out).toContain("not sent at all");
  });
});
