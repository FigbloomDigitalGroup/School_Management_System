import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { SchoolLearningArea } from "@figbloom/shared";
import { MAKE_AREA_FROM_SUBJECT, SubjectLearningAreaView, canMakeAreaFromSubject } from "./SubjectLearningAreaView";

const AREA_MATH: SchoolLearningArea = { id: "a1", code: "MATH", name: "Mathematics", level: "primary" };
const AREA_ENG: SchoolLearningArea = { id: "a2", code: "ENG", name: "English", level: null };
const subject = (o: Partial<{ name: string; code: string; learning_area_id: string | null }> = {}) => ({ name: "Kiswahili", code: "KIS", learning_area_id: null, ...o });

const html = (p: Partial<Parameters<typeof SubjectLearningAreaView>[0]> = {}) =>
  renderToStaticMarkup(createElement(SubjectLearningAreaView, { subject: subject(), areas: [AREA_MATH, AREA_ENG], busy: false, onChoose: () => {}, ...p }));
const options = (markup: string) => [...markup.matchAll(/<option value="([^"]*)"[^>]*>([^<]*)<\/option>/g)].map((m) => [m[1], m[2]]);

describe("the Learning area choice on a subject", () => {
  it("offers Not linked, each of the school's areas by name and code, and making one from the subject", () => {
    expect(options(html())).toEqual([
      ["", "Not linked"],
      ["a1", "Mathematics (MATH)"],
      ["a2", "English (ENG)"],
      [MAKE_AREA_FROM_SUBJECT, "+ Make Kiswahili a learning area"],
    ]);
  });

  it("selects the area the subject is linked to, and names the subject for a screen reader", () => {
    const out = html({ subject: subject({ name: "Mathematics", code: "MAT", learning_area_id: "a1" }) });
    expect(out).toMatch(/<option value="a1" selected="">Mathematics \(MATH\)<\/option>/);
    expect(out).toContain('aria-label="Learning area of Mathematics"');
  });

  it("still shows a link to an area the list does not hold, instead of showing the subject as unlinked", () => {
    const out = html({ subject: subject({ learning_area_id: "gone" }) });
    expect(out).toMatch(/<option value="gone" selected="">Linked \(not in this list\)<\/option>/);
  });

  it("does not offer to make an area when one already has the subject's code (the API would refuse it)", () => {
    const out = html({ subject: subject({ name: "Mathematics (old)", code: "math" }) });
    expect(out).not.toContain(MAKE_AREA_FROM_SUBJECT);
    expect(canMakeAreaFromSubject(subject({ code: " eng " }), [AREA_ENG])).toBe(false);
    expect(canMakeAreaFromSubject(subject({ code: "KIS" }), [AREA_ENG])).toBe(true);
    expect(canMakeAreaFromSubject(subject(), [])).toBe(true);
  });

  it("is disabled while a change is being saved", () => {
    expect(html({ busy: true })).toMatch(/<select[^>]*disabled=""/);
    expect(html({ busy: false })).not.toMatch(/<select[^>]*disabled=""/);
  });

  it("marks a subject that is not linked yet", () => {
    expect(html()).toContain("border-warn-ink/40");
    expect(html({ subject: subject({ learning_area_id: "a1" }) })).not.toContain("border-warn-ink/40");
  });
});
