import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { ExamPaperRow, StudentPaper } from "@figbloom/shared";
import { PaperDetailView, minutesIfStartedNow, paperIsOpen } from "./PaperDetailView";

const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const at = (iso: string) => Date.parse(iso);
const noop = () => {};

const paper = (o: Partial<ExamPaperRow> = {}): ExamPaperRow => ({
  id: "p1", kind: "exam", title: "Algebra quiz", instructions: "", classId: "c", className: "Form 1 East", subjectId: "s", subjectName: "Mathematics",
  examId: null, examName: null, mode: "online", filePath: null, fileName: null, opensAt: "2026-11-25T08:00:00Z", closesAt: "2026-11-25T10:00:00Z",
  durationMinutes: 30, publishedAt: "2026-11-20T08:00:00Z", resultsReleasedAt: null, questionCount: 2, attemptCount: 0, ...o,
});
const stateOf = (p: ExamPaperRow, o: Record<string, unknown> = {}) => ({
  paperId: p.id, terms: { opensAt: p.opensAt, closesAt: p.closesAt, extraMinutes: 0, attemptsAllowed: 1, counting: "latest" as const },
  attemptsUsed: 0, startedAt: null, submittedAt: null, deadline: null, status: "not_started" as const, ...o,
});
const view = (o: Partial<ExamPaperRow> = {}, state: Record<string, unknown> | null = {}, api = true): StudentPaper => {
  const p = paper(o);
  return {
    paper: p, state: state === null ? undefined : stateOf(p, state), result: undefined, total: undefined,
    apiRules: api ? { skewMs: 0, graceMs: 120_000 } : undefined,
  } as StudentPaper;
};
const html = (v: StudentPaper, now: string, extra: Record<string, unknown> = {}) =>
  renderToStaticMarkup(createElement(PaperDetailView, { view: v, now: at(now), text: null, onOpenFile: noop, onSit: noop, onReview: noop, ...extra }));

describe("an online paper that is open", () => {
  it("shows the instructions before the Start button, and the time allowed", () => {
    const out = html(view({ instructions: "Answer all questions.\nNo calculators." }), "2026-11-25T08:30:00Z");
    expect(text(out)).toContain("INSTRUCTIONS Answer all questions. No calculators.");
    expect(out.indexOf("Answer all questions.")).toBeLessThan(out.indexOf(">Start<"));
    expect(text(out)).toContain("TIME ALLOWED 30 minutes");
    expect(text(out)).toContain("Once you start, you have 30 minutes and the clock keeps running even if you leave.");
    expect(out).toContain(">Start<");
  });

  it("tells the truth when the paper closes before the time allowed would run out", () => {
    const v = view({ durationMinutes: 60 });
    expect(minutesIfStartedNow(v, 60, at("2026-11-25T09:50:00Z"))).toBe(10);
    expect(minutesIfStartedNow(v, 60, at("2026-11-25T08:00:00Z"))).toBe(60);
    expect(minutesIfStartedNow(v, 60, at("2026-11-25T09:59:59Z"))).toBe(1);
    expect(minutesIfStartedNow(v, null, at("2026-11-25T09:00:00Z"))).toBeNull();
    expect(text(html(v, "2026-11-25T09:50:00Z"))).toContain("you have 10 minutes, because the paper closes then,");
    // Supabase keeps saying the plain time allowed.
    expect(minutesIfStartedNow(view({ durationMinutes: 60 }, {}, false), 60, at("2026-11-25T09:50:00Z"))).toBe(60);
  });

  it("says when a paper with no time allowed closes", () => {
    const out = text(html(view({ durationMinutes: null }), "2026-11-25T08:30:00Z"));
    expect(out).toContain("Your answers save as you go. Hand in when you're done. The paper closes");
  });
});

describe("the other states of an online paper", () => {
  it("before it opens: no Start, and when it opens", () => {
    const out = html(view(), "2026-11-25T07:00:00Z");
    expect(text(out)).toContain("You can start at the time above.");
    expect(out).not.toContain(">Start<");
    expect(paperIsOpen(view(), at("2026-11-25T07:00:00Z"))).toBe(false);
    expect(paperIsOpen(view(), at("2026-11-25T08:00:00Z"))).toBe(true);
  });

  it("after it closes, never started: closed, not 'missed', on the API build; the Supabase words are unchanged", () => {
    const api = text(html(view(), "2026-11-25T11:00:00Z"));
    expect(api).toContain("This paper has closed, and you didn't start it, so it can't be started now. If you were away for a reason, tell your teacher.");
    expect(api).not.toContain("missed");
    const supabase = text(html(view({}, {}, false), "2026-11-25T11:00:00Z"));
    expect(supabase).toContain("You missed this paper. It's recorded as missed, not as a 0.");
  });

  it("under way: Carry on, and when to hand in by", () => {
    const out = html(view({}, { status: "in_progress", attemptsUsed: 1, startedAt: "2026-11-25T09:00:00Z", deadline: "2026-11-25T09:30:00Z" }), "2026-11-25T09:10:00Z");
    expect(out).toContain(">Carry on<");
    expect(text(out)).toContain("Hand it in by");
  });

  it("past its deadline and the grace: time ran out, the saved answers are kept, and there is no Carry on", () => {
    const out = html(view({}, { status: "in_progress", attemptsUsed: 1, startedAt: "2026-11-25T09:00:00Z", deadline: "2026-11-25T09:30:00Z" }), "2026-11-25T09:33:00Z");
    expect(out).not.toContain(">Carry on<");
    expect(out).not.toContain(">Start<");
    expect(text(out)).toContain("Time ran out on this paper. The answers you saved before the time ran out are kept, but nothing more can be saved.");
  });

  it("handed in: says so", () => {
    const out = html(view({}, { status: "submitted", attemptsUsed: 1, startedAt: "2026-11-25T09:00:00Z", submittedAt: "2026-11-25T09:20:00Z" }), "2026-11-25T09:40:00Z");
    expect(text(out)).toContain("Handed in.");
    expect(out).not.toContain(">Start<");
  });
});

describe("a read-only paper", () => {
  const read = (o: Partial<ExamPaperRow> = {}) => view({ mode: "read", durationMinutes: null, questionCount: 0, ...o }, null);

  it("shows its text once it is open, with no Start, and says to answer on paper", () => {
    const out = html(read(), "2026-11-25T09:00:00Z", { text: "Read chapter 3.\nThen answer in your book." });
    expect(out).toContain('role="region"');
    expect(out).toContain('aria-label="The paper"');
    expect(text(out)).toContain("Read chapter 3. Then answer in your book.");
    expect(text(out)).toContain("HOW Read it, answer on paper");
    expect(text(out)).toContain("Answer on paper. There is nothing to hand in here.");
    expect(out).not.toContain(">Start<");
    expect(out).not.toContain(">Carry on<");
  });

  it("keeps the text back, and says when it opens, before it opens", () => {
    const out = html(read(), "2026-11-25T07:00:00Z", { text: "Secret" });
    expect(text(out)).toContain("The paper opens here at the time above.");
    expect(text(out)).not.toContain("Secret");
  });

  it("still shows it after it closes", () => {
    expect(text(html(read(), "2026-11-25T11:00:00Z", { text: "Read chapter 3." }))).toContain("Read chapter 3.");
  });

  it("says when the text is loading, and when it could not be opened", () => {
    expect(text(html(read(), "2026-11-25T09:00:00Z", { textLoading: true }))).toContain("Opening the paper…");
    expect(text(html(read(), "2026-11-25T09:00:00Z", { textError: "Network down" }))).toContain("Could not open the paper: Network down");
  });
});
