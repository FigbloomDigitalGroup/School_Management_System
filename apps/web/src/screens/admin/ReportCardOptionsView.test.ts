import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { defaultReportCardOptions, type ReportCardOptions } from "@figbloom/shared";
import { ReportCardOptionsView } from "./ReportCardOptionsView";

const html = (p: Partial<Parameters<typeof ReportCardOptionsView>[0]> = {}) =>
  renderToStaticMarkup(createElement(ReportCardOptionsView, {
    options: defaultReportCardOptions("kcse"), onChange: () => {}, scheme: "kcse", showActivities: false, attendanceAllowed: true, feesAllowed: true, ...p,
  }));
/** The checkbox <input> written just before a label's words. */
const tagBefore = (markup: string, label: string) => new RegExp(`<input[^>]*type="checkbox"[^>]*>(?=${label})`).exec(markup)![0];
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

describe("the report card options on the API build", () => {
  it("offers position, attendance, fees and the next-term date, and no clubs and achievements (the API refuses show_activities)", () => {
    const out = text(html());
    for (const label of ["Position in class", "Attendance", "Fee balance", "Next term begins (optional)"]) expect(out).toContain(label);
    expect(out).not.toContain("Clubs and achievements");
    expect(html()).not.toContain("showActivities");
  });

  it("offers clubs and achievements where the build supports them (Supabase)", () => {
    expect(text(html({ showActivities: true }))).toContain("Clubs and achievements");
  });

  it("shows each box as ticked or not from the options, and the date", () => {
    const options: ReportCardOptions = { ...defaultReportCardOptions("kcse"), showPosition: false, showAttendance: true, showFees: true, nextTermBegins: "2026-05-04" };
    const out = html({ options });
    expect(tagBefore(out, "Position in class")).not.toContain('checked=""');
    expect(tagBefore(out, "Attendance")).toContain('checked=""');
    expect(tagBefore(out, "Fee balance")).toContain('checked=""');
    expect(out).toContain('value="2026-05-04"');
    expect(out).toContain('type="date"');
  });

  it("switches off and explains an option the caller may not read, even when the options say it is on", () => {
    const out = html({ options: { ...defaultReportCardOptions("kcse"), showAttendance: true, showFees: true }, attendanceAllowed: false, feesAllowed: false });
    for (const label of ["Attendance", "Fee balance"]) {
      expect(tagBefore(out, label)).toContain('disabled=""');
      expect(tagBefore(out, label)).not.toContain('checked=""');
    }
    expect(text(out)).toContain("Needs Attendance access, which your account does not have.");
    expect(text(out)).toContain("Needs Finance access, which your account does not have.");
    expect(out).toContain('aria-describedby="rc-opt-showAttendance-why"');
    expect(out).toContain('id="rc-opt-showAttendance-why"');
  });

  it("does not explain anything when everything is allowed", () => {
    expect(text(html())).not.toContain("which your account does not have");
  });

  it("warns that CBC cards usually leave position out only when it is on for a CBC class", () => {
    const on = { ...defaultReportCardOptions("cbc"), showPosition: true };
    expect(text(html({ scheme: "cbc", options: on }))).toContain("CBC report cards usually leave out position.");
    expect(text(html({ scheme: "cbc", options: defaultReportCardOptions("cbc") }))).not.toContain("CBC report cards usually");
    expect(text(html({ scheme: "kcse" }))).not.toContain("CBC report cards usually");
  });
});
