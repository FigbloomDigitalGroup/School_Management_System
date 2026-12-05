import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { planNextYear, type ClassGroup, type NextYearTarget } from "@figbloom/shared";
import { NEXT_YEAR_BLURB, NEXT_YEAR_NEXT_STEPS, ROLL_FORWARD_NOTE_API, SetUpNextYearDone, SetUpNextYearView, plainDate, type NextYearViewRow } from "./SetUpNextYearView";

const cls = (id: string, name: string, level: ClassGroup["level"], form_level: number, stream: string | null): ClassGroup => ({
  id, tenant_id: "t", name, level, form_level, pathway: null, stream, class_teacher_id: null, room: null,
});
const willBeMade: NextYearTarget = { number: 2027, label: "2027", startsOn: "2027-01-01", endsOn: "2027-12-31", yearId: null };
const thereAlready: NextYearTarget = { ...willBeMade, yearId: "y27" };
const asRows = (plan: ReturnType<typeof planNextYear>, o: Record<string, Partial<NextYearViewRow>> = {}): NextYearViewRow[] =>
  plan.map((row) => ({ row, name: row.kind === "new" ? row.name : "", checked: true, problem: null, ...o[row.sourceId] }));

const sources = [cls("f1e", "Form 1 East", "secondary", 1, "East"), cls("f1w", "Form 1 West", "secondary", 1, "West"), cls("f4", "Form 4", "secondary", 4, null)];

const html = (p: Partial<Parameters<typeof SetUpNextYearView>[0]> = {}) => renderToStaticMarkup(createElement(SetUpNextYearView, {
  currentLabel: "2026", target: willBeMade, madeCount: 0, rows: asRows(planNextYear(sources, [])), onName: () => {}, onTick: () => {}, ...p,
}));
const text = (markup: string) => markup.replace(/<\/?(strong|span)[^>]*>/g, "").replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");

describe("the Set up next year window body", () => {
  it("shows a row for each class: ticked by default, with an editable name, the year-group and the stream", () => {
    const out = html();
    expect(out.match(/<tr data-kind="new"/g)).toHaveLength(2);
    expect(out).toContain('aria-label="Make next year&#x27;s class for Form 1 East"');
    expect(out.match(/<input type="checkbox"[^>]*checked=""/g)).toHaveLength(2);
    expect(out).toContain('value="Form 2 East"');
    expect(out).toContain('value="Form 2 West"');
    expect(out).toContain('aria-label="Name of next year&#x27;s class for Form 1 West"');
    expect(out).toContain('maxLength="64"');
    expect(text(out)).toContain("Form 2 East");
    expect(text(out)).toContain("East");
    expect(text(out)).toContain("2 to make");
  });

  it("says the target year will be made, with its dates, and that it does not become the current year", () => {
    const out = text(html());
    expect(out).toContain("Next year is 2027. It will be made now, from 1 January 2027 to 31 December 2027.");
    expect(out).toContain("It does not become the current year: 2026 stays current.");
  });

  it("says when the target year is already there, and how many classes it has", () => {
    const out = text(html({ target: thereAlready, madeCount: 4 }));
    expect(out).toContain("Next year is 2027, which this school already has (4 classes in it).");
    expect(out).toContain("It is not made the current year: 2026 stays current.");
    expect(text(html({ target: thereAlready, madeCount: 1 }))).toContain("(1 class in it)");
    expect(out).not.toContain("It will be made now");
  });

  it("disables a class that is already made, shows its name and the words Already made, and leaves it out of the count to make", () => {
    const plan = planNextYear(sources, [{ name: "Form 2 East", level: "secondary", form_level: 2, pathway: null, stream: "East" }]);
    const out = html({ rows: asRows(plan), target: thereAlready, madeCount: 1 });
    expect(out).toMatch(/<tr data-kind="already"[^>]*>.*?<input type="checkbox" disabled=""[^>]*aria-label="Form 1 East: already made"/);
    expect(text(out)).toContain("Form 2 East Already made");
    // Only West is left to make.
    expect(out.match(/<tr data-kind="new"/g)).toHaveLength(1);
    expect(text(out)).toContain("1 to make");
    expect(text(out)).toContain("1 already made");
    expect(out).not.toContain('value="Form 2 East"');
  });

  it("lists the top of the school greyed, as graduating with no class above, with no name to edit", () => {
    const out = html();
    expect(out).toMatch(/<tr data-kind="graduating" class="[^"]*text-ink-faint[^"]*">/);
    expect(text(out)).toContain("Form 4 Graduating, no class above");
    expect(out).toContain('aria-label="Form 4: no class above"');
    expect(out.match(/<input [^>]*maxLength="64"/g)).toHaveLength(2);
    expect(text(out)).toContain("1 with no class above");
  });

  it("says why a class has no class above when the year above is not one the school teaches", () => {
    const plan = planNextYear([cls("g9", "Grade 9 A", "junior_secondary", 9, "A")], [], ["pre_primary", "primary", "junior_secondary"]);
    const out = text(html({ rows: asRows(plan) }));
    expect(out).toContain("No class above here: Grade 10 is not taught at this school");
    expect(out).toContain("Nothing is left to make for 2027");
  });

  it("unticks a class: its name box is disabled and the count drops; a problem is shown under the name", () => {
    const out = html({ rows: asRows(planNextYear(sources, []), { f1e: { checked: false }, f1w: { problem: "2027 already has a class called Form 2 West." } }) });
    expect(out.match(/<input type="checkbox"[^>]*checked=""/g)).toHaveLength(1);
    expect(out).toMatch(/<input disabled="" maxLength="64" aria-label="Name of next year&#x27;s class for Form 1 East"/);
    expect(out).toContain('aria-invalid="true"');
    expect(out).toContain('role="alert"');
    expect(text(out)).toContain("2027 already has a class called Form 2 West.");
    expect(text(out)).toContain("1 to make");
  });

  it("disables every control while the classes are being made", () => {
    const out = html({ disabled: true });
    // Both ticks and both names are locked, and so is the disabled tick of the graduating row (3 checkboxes, 2 names).
    expect(out.match(/<input type="checkbox" disabled=""/g)).toHaveLength(3);
    expect(out.match(/<input disabled="" maxLength="64"/g)).toHaveLength(2);
  });

  it("says there is nothing to carry forward when this year has no classes", () => {
    const out = text(html({ rows: [] }));
    expect(out).toContain("2026 has no classes yet, so there is nothing to carry forward.");
    expect(out).not.toContain("<table");
  });

  it("says nothing is left to make when every class that can have one already does", () => {
    const plan = planNextYear([cls("f1e", "Form 1 East", "secondary", 1, "East")], [{ name: "Form 2 East", level: "secondary", form_level: 2, pathway: null, stream: "East" }]);
    expect(text(html({ rows: asRows(plan), target: thereAlready, madeCount: 1 }))).toContain("Nothing is left to make for 2027");
    expect(text(html())).not.toContain("Nothing is left to make");
  });

  it("says to start a term first while no academic year is current", () => {
    const out = text(html({ currentLabel: null, target: null, rows: [] }));
    expect(out).toContain("This school has no current academic year yet, so there is no next year to set up. Start a term under School settings first.");
    expect(out).not.toContain("<table");
  });
});

describe("the words of the window", () => {
  it("explains in one line what it does and what it does not copy", () => {
    expect(NEXT_YEAR_BLURB).toBe("Makes next year's classes now so you can move learners into them. Nothing changes for this year. Teachers, subjects and timetables are not copied.");
  });

  it("says what to do next once the classes are made, and that nothing else changed", () => {
    const out = text(renderToStaticMarkup(createElement(SetUpNextYearDone, { label: "2027", made: 6, yearMade: true })));
    expect(out).toContain("2027: 6 classes made, and the year 2027 was made.");
    expect(out).toContain("2027 is not the current year, and no learner, teacher or timetable was changed.");
    expect(out).toContain(NEXT_YEAR_NEXT_STEPS);
    expect(NEXT_YEAR_NEXT_STEPS).toBe("Next: open each class and press Promote. Start next year's term when everyone has moved.");
    expect(text(renderToStaticMarkup(createElement(SetUpNextYearDone, { label: "2027", made: 1, yearMade: false })))).toContain("2027: 1 class made.");
  });

  it("writes a date without a time zone moving it", () => {
    expect(plainDate("2027-01-01")).toBe("1 January 2027");
    expect(plainDate("2027-12-31")).toBe("31 December 2027");
  });

  it("names the real steps on the setup checklist's roll-forward panel, not who repeats", () => {
    expect(ROLL_FORWARD_NOTE_API).toContain("press Set up next year");
    expect(ROLL_FORWARD_NOTE_API).toContain("press Promote");
    expect(ROLL_FORWARD_NOTE_API).not.toMatch(/repeat/i);
    expect(ROLL_FORWARD_NOTE_API).not.toMatch(/class teacher reviews/i);
  });
});
