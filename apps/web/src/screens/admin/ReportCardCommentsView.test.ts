import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { CommentTexts } from "@figbloom/shared";
import { CHANGED_SINCE_SENT, LOCKED_AFTER_PUBLISH, ReportCardCommentsView, type CommentLearner } from "./ReportCardCommentsView";

const learners: CommentLearner[] = [
  { id: "l1", name: "Amani Otieno", admissionNo: "1001", onPublishedCard: null },
  { id: "l2", name: "Baraka Kamau", admissionNo: "1002", onPublishedCard: false },
  { id: "l3", name: "Chebet Ruto", admissionNo: "", onPublishedCard: true },
];
const values = new Map<string, CommentTexts>([
  ["l1", { teacher: "Works hard.", principal: "Well done." }],
  ["l2", { teacher: "", principal: "Aim higher." }],
]);
const html = (p: Partial<Parameters<typeof ReportCardCommentsView>[0]> = {}) =>
  renderToStaticMarkup(createElement(ReportCardCommentsView, { learners, values, onChange: () => {}, canWritePrincipal: true, locked: false, ...p }));
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/\s+/g, " ");

describe("the report card comments of a class on the API build", () => {
  it("gives the office both boxes for each learner, in a fieldset named after the learner", () => {
    const out = html();
    expect(out.match(/<fieldset/g)).toHaveLength(3);
    expect(out.match(/<legend/g)).toHaveLength(3);
    expect(text(out)).toContain("Amani Otieno ADM 1001");
    expect(out.match(/Class teacher&#x27;s comment/g)).toHaveLength(3);
    expect(out.match(/Principal&#x27;s comment/g)).toHaveLength(3);
    expect(out).toContain('id="rc-teacher-l1"');
    expect(out).toContain('id="rc-principal-l1"');
    // Each label points at its box and says whose it is, for a screen reader.
    expect(out).toContain('for="rc-teacher-l1"');
    expect(text(out)).toContain("for Amani Otieno");
  });

  it("shows what is stored, limits a box to 600 characters and counts them", () => {
    const out = html();
    expect(out).toMatch(/<textarea[^>]*id="rc-teacher-l1"[^>]*maxLength="600"[^>]*>Works hard\.<\/textarea>/);
    expect(out).toMatch(/<textarea[^>]*id="rc-principal-l2"[^>]*>Aim higher\.<\/textarea>/);
    expect(text(out)).toContain("11 of 600");
    expect(text(out)).toContain("0 of 600");
  });

  it("gives a class teacher the class teacher's box only: no principal's box is rendered", () => {
    const out = html({ canWritePrincipal: false });
    expect(out.match(/Class teacher&#x27;s comment/g)).toHaveLength(3);
    expect(out).not.toContain("Principal");
    expect(out).not.toContain("rc-principal-");
    expect(out).not.toContain("Well done.");
  });

  it("says a comment changed since the card was sent only for the learner it is true of", () => {
    const out = html();
    expect(out.match(new RegExp(CHANGED_SINCE_SENT.replace(/[.]/g, "\\."), "g"))).toHaveLength(1);
    const baraka = out.slice(out.indexOf("Baraka Kamau"), out.indexOf("Chebet Ruto"));
    expect(text(baraka)).toContain("Changed since the last card was sent. It reaches families with the next publication.");
    const amani = out.slice(out.indexOf("Amani Otieno"), out.indexOf("Baraka Kamau"));
    expect(text(amani)).not.toContain("Changed since");
  });

  it("makes the boxes read only and says why for a class teacher after a publication", () => {
    const out = html({ canWritePrincipal: false, locked: true });
    expect(out.match(/readonly=""/g)).toHaveLength(3);
    expect(text(out)).toContain(LOCKED_AFTER_PUBLISH);
    expect(text(LOCKED_AFTER_PUBLISH)).toContain("only the school office can change a comment now");
    expect(html()).not.toContain("readonly");
  });

  it("says so when the class has no learners", () => {
    expect(text(html({ learners: [] }))).toContain("No learners are in this class yet.");
  });
});
