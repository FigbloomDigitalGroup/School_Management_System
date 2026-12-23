import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { PlatformSmsSchool } from "@figbloom/shared";
import { PlatformSmsView, type PlatformSmsViewProps } from "./PlatformSmsView";

const school = (o: Partial<PlatformSmsSchool> = {}): PlatformSmsSchool => ({ school_id: "66666666-6666-4666-8666-666666666666", name: "Alpha Academy", monthly_limit: 1000, used_this_month: 412, ...o });

const html = (p: Partial<PlatformSmsViewProps> = {}) =>
  renderToStaticMarkup(createElement(PlatformSmsView, {
    configured: true, balance: 1234.5, schools: [school()], total: 1, filter: "", edit: null,
    onFilter: () => {}, onEdit: () => {}, onEditText: () => {}, onSave: () => {}, onCancel: () => {}, ...p,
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
