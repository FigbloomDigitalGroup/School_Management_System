import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { NAV, weekFromFamilyTimetable, type ChildTimetableView } from "@figbloom/shared";
import { ChildTimetableBody } from "../../components/ChildTimetable";

// A Wednesday morning, local time: 09:30 is inside the second period below.
const WED_0930 = new Date(2026, 11, 2, 9, 30);

const slot = (day: number, start: string, name: string, room: string | null, teacher: string | null) => ({
  day_of_week: day, starts_at: start, ends_at: "10:00", room, subject: { id: "s-" + name, name }, teacher_name: teacher,
});
const published = (slots: ReturnType<typeof slot>[]): ChildTimetableView => {
  const week = weekFromFamilyTimetable({
    publication_id: "p", version: 1, published_at: "2026-11-20T08:00:00Z", term_id: null, class: { id: "c", name: "Form 1 East" }, slots,
  });
  return { week, className: "Form 1 East", publishedAt: "2026-11-20T08:00:00Z", periods: Object.values(week).reduce((n, rows) => n + rows.length, 0) };
};
const view = published([
  slot(1, "08:00", "Mathematics", "R1", "Mr Kamau"),
  slot(3, "08:00", "English", "R2", "Ms Wanjiku"),
  slot(3, "09:00", "Biology", "Lab", "Mr Otieno"),
  slot(5, "08:00", "Kiswahili", null, null),
]);

const html = (p: { view?: ChildTimetableView | null; loading?: boolean; error?: Error | null }) =>
  renderToStaticMarkup(createElement(ChildTimetableBody, { first: "Amina", view: null, loading: false, error: null, now: WED_0930, ...p }));
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");

describe("a parent's Timetable page body", () => {
  it("draws the published week: the days, the subjects, the room and teacher, and when it was published", () => {
    const out = text(html({ view }));
    for (const day of ["Monday", "Tuesday", "Wednesday", "Thursday", "Friday"]) // The table draws its headings in capitals.
    expect(out).toContain(day.toUpperCase());
    for (const subject of ["Mathematics", "English", "Biology", "Kiswahili"]) expect(out).toContain(subject);
    expect(out).toContain("R1 · Mr Kamau");
    expect(out).toContain("Lab · Mr Otieno");
    expect(out).toContain("Published by the school on 20 Nov");
    expect(out).not.toContain("No timetable");
  });

  it("marks the period that is on now, once, on today's column", () => {
    const out = html({ view });
    expect(out.match(/NOW/g)).toHaveLength(1);
    expect(out).toMatch(/bg-orange-soft[^>]*>.*?Biology.*?NOW/s);
  });

  it("says plainly that nothing is published when the school has published nothing", () => {
    const out = text(html({ view: null }));
    expect(out).toContain("No timetable published yet");
    expect(out).toContain("The school has not published a timetable for Amina's class yet");
    expect(out).not.toContain("MONDAY");
  });

  it("says so when a published timetable has no periods from Monday to Friday", () => {
    const out = text(html({ view: published([slot(7, "09:00", "Sunday", null, null)]) }));
    expect(out).toContain("The timetable has no periods");
    expect(out).toContain("The school published a timetable for Form 1 East on 20 Nov, but it has no periods from Monday to Friday");
  });

  it("shows the server's own words when the read is refused or fails", () => {
    const out = html({ error: new Error("Learner not found.") });
    expect(out).toContain('role="alert"');
    expect(text(out)).toContain("Could not load the timetable: Learner not found.");
    expect(out).not.toContain("No timetable");
  });

  it("shows a skeleton while loading, even if the other child's week is still held", () => {
    const out = html({ loading: true, view });
    expect(out).toContain("animate-pulse");
    expect(text(out)).not.toMatch(/Mathematics|No timetable/);
  });
});

describe("the Timetable page in the parent's menu", () => {
  // The route itself is registered in api/pages/parent.pages.tsx, which this Node-only test cannot import (it pulls in every parent screen).
  it("is in the parent's menu under Learning", () => {
    expect(NAV.parent.find((i) => i.to === "parent/timetable")).toMatchObject({ label: "Timetable", group: "Learning" });
  });
});
