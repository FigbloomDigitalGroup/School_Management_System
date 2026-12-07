import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { LinkField, ModeSwitch, ScheduleFields, colsProps, linkHint, linkOptions, modeLockNote } from "./PaperFields";

const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const noop = () => {};
const EXAMS = [{ id: "a1", name: "Mid-term", outOf: 100 }, { id: "a2", name: "End of term", outOf: 60 }];

describe("the switch between sat online and read only", () => {
  const html = (p: Partial<Parameters<typeof ModeSwitch>[0]> = {}) => renderToStaticMarkup(createElement(ModeSwitch, { mode: "online", onChange: noop, locked: false, api: true, ...p }));

  it("offers both ways, says which is chosen, and is a labelled group", () => {
    const out = html({ mode: "read" });
    expect(out).toContain('role="group"');
    expect(out).toContain('aria-labelledby="ep-mode-label"');
    expect(text(out)).toContain("Sit it online");
    expect(text(out)).toContain("Read only");
    expect(out).toMatch(/aria-pressed="false"[^>]*>(?:(?!<button).)*Sit it online/s);
    expect(out).toMatch(/aria-pressed="true"[^>]*>(?:(?!<button).)*Read only/s);
  });

  it("disables both buttons and explains the lock in words once a learner has started the paper", () => {
    const note = modeLockNote({ saved: true, published: true, locked: true });
    const out = html({ locked: true, note });
    expect(out.match(/disabled=""/g)).toHaveLength(2);
    expect(out).toContain('aria-describedby="ep-mode-note"');
    expect(text(out)).toContain("A learner has already started this paper, so it can't be switched between sat online and read only.");
  });

  it("says before the lock that the switch holds until a learner starts, and warns on a published paper that one may have", () => {
    expect(modeLockNote({ saved: false, published: false, locked: false })).toBe("You can switch this later, until a learner starts the paper. After that it is fixed.");
    expect(modeLockNote({ saved: true, published: false, locked: false })).toBe("You can switch this until a learner starts the paper. After that it is fixed.");
    expect(modeLockNote({ saved: true, published: true, locked: false })).toContain("This paper is published, so a learner may already have started it. If one has, the switch will be refused when you save.");
  });

  it("keeps the Supabase wording and has no note there", () => {
    const out = html({ api: false });
    expect(text(out)).toContain("Timed questions in the app. Multiple choice is marked for you.");
    expect(text(out)).toContain("Learners open the paper and answer on paper, in class or at home.");
    expect(out).not.toContain("ep-mode-note");
  });

  it("says on the API build that a read-only paper is read on screen", () => {
    expect(text(html())).toContain("Learners read the paper you type in on screen and answer on paper, in class or at home.");
  });
});

describe("the opening, closing and time-allowed fields", () => {
  const html = (p: Partial<Parameters<typeof ScheduleFields>[0]> = {}) =>
    renderToStaticMarkup(createElement(ScheduleFields, { mode: "online", opensAt: "", closesAt: "", duration: "60", onOpens: noop, onCloses: noop, onDuration: noop, api: true, ...p }));

  it("makes Opens optional on the API build and says what empty means", () => {
    const out = html();
    expect(text(out)).toContain("Opens (optional)");
    expect(text(out)).toContain("Leave empty to open as soon as you publish.");
    expect(text(out)).toContain("Closes (optional)");
    expect(text(out)).toContain("Leave empty to keep it open.");
  });

  it("limits the time allowed to whole minutes from 1 to 600 and says the clock stops at the closing time", () => {
    const out = html();
    expect(out).toMatch(/id="ep-duration"[^>]*type="number"[^>]*min="1"[^>]*max="600"[^>]*step="1"/);
    expect(text(out)).toContain("1 to 600. Empty for no limit. The clock starts when the learner does, and stops at the closing time.");
  });

  it("has no time allowed for a read-only paper", () => {
    const out = html({ mode: "read" });
    expect(out).not.toContain("ep-duration");
    expect(out).toContain('id="ep-opens"');
  });

  it("keeps the Supabase labels, with a required Opens and no extra hint", () => {
    const out = html({ api: false, opensAt: "2026-11-25T08:00" });
    expect(text(out)).toContain("Opens Closes (optional)");
    expect(text(out)).not.toContain("as soon as you publish");
    expect(text(out)).toContain("Empty for no limit.");
  });

  it("stacks on a phone-sized screen on the API build only", () => {
    expect(colsProps("1fr 1fr 0.7fr", true).className).toContain("grid-cols-1");
    expect(colsProps("1fr 1fr 0.7fr", true).className).toContain("sm:[grid-template-columns:var(--ep-cols)]");
    expect(colsProps("1fr 1fr 0.7fr", false)).toEqual({ className: "grid gap-3.5", style: { gridTemplateColumns: "1fr 1fr 0.7fr" } });
  });
});

describe("Counts towards", () => {
  it("lists the exams on offer with what each is out of, after Nothing", () => {
    expect(linkOptions(EXAMS, "", true)).toEqual([
      { value: "", label: "Nothing: practice only" },
      { value: "a1", label: "Mid-term (out of 100)" },
      { value: "a2", label: "End of term (out of 60)" },
    ]);
  });

  it("keeps the exam a paper is already linked to even when it is no longer on offer, and says so", () => {
    const opts = linkOptions(EXAMS, "gone", true);
    expect(opts[1]).toEqual({ value: "gone", label: "The exam it counts towards now (no longer open for new links)" });
    expect(opts).toHaveLength(4);
    expect(linkOptions(undefined, "gone", true)[1]!.value).toBe("gone");
  });

  it("keeps the Supabase labels untouched", () => {
    expect(linkOptions(EXAMS, "gone", false)).toEqual([
      { value: "", label: "Nothing: practice only" },
      { value: "a1", label: "Mid-term (this term)" },
      { value: "a2", label: "End of term (this term)" },
    ]);
  });

  it("is honest on the API build that sending scores to the Gradebook is not there yet, and says why the list is empty", () => {
    expect(linkHint({ api: true, mode: "online", offered: 2 })).toBe("A draft exam of this class and subject from the current term. Sending a paper's scores to the Gradebook isn't on the new system yet; the link is only recorded.");
    expect(linkHint({ api: true, mode: "read", offered: 0 })).toMatch(/^No exam of this class and subject is open for new marks this term, or your login can't see them\. Add one under Grades first\./);
    expect(linkHint({ api: false, mode: "online", offered: 0 })).toBe("Pick a term exam to send the marked scores into the Gradebook from Scripts.");
    expect(linkHint({ api: false, mode: "read", offered: 0 })).toBe("Read-only papers are marked by hand: type the marks into the Gradebook as usual.");
  });

  it("renders a labelled select with the chosen exam selected", () => {
    const out = renderToStaticMarkup(createElement(LinkField, { examId: "a2", onChange: noop, exams: EXAMS, mode: "online", api: true }));
    expect(out).toContain('for="ep-exam"');
    expect(out).toMatch(/<option value="a2" selected="">End of term \(out of 60\)<\/option>/);
    expect(out).not.toContain("disabled");
    expect(renderToStaticMarkup(createElement(LinkField, { examId: "", onChange: noop, exams: undefined, mode: "online", api: true, loading: true }))).toContain("disabled");
  });
});
