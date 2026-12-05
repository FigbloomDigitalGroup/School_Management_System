import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PROMOTION_GRADUATE, type ClassGroup, type PromotionTargetYear } from "@figbloom/shared";
import { PROMOTE_BLURB_API, PromoteClassView, type PromoteViewRow } from "./PromoteClassView";

const cls = (id: string, name: string, form_level: number, stream: string | null): ClassGroup => ({
  id, tenant_id: "t", name, level: "secondary", form_level, pathway: null, stream, class_teacher_id: null, room: null,
});
const source = cls("src", "Form 2 East", 2, "East");
const years: PromotionTargetYear[] = [
  { id: "y27", label: "2027", starts_on: "2027-01-01", classes: [cls("f3e", "Form 3 East", 3, "East"), cls("f3w", "Form 3 West", 3, "West")] },
  { id: "y28", label: "2028", starts_on: "2028-01-01", classes: [cls("f4e", "Form 4 East", 4, "East")] },
];
const rows = (...targets: string[]): PromoteViewRow[] => targets.map((target, i) => ({ id: `l${i}`, full_name: `Learner ${i}`, admission_no: `10${i}`, target }));

const html = (p: { years?: PromotionTargetYear[]; rows?: PromoteViewRow[] } = {}) =>
  renderToStaticMarkup(createElement(PromoteClassView, { sourceClass: source, years, rows: rows("f3e"), onTarget: () => {}, onReset: () => {}, ...p }));
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");

describe("the Promote window body on the API build", () => {
  it("offers Stay, the classes of each later year grouped by year, Graduating and Leaving, and no Repeat row", () => {
    const out = html();
    expect(out).toContain("Stay in Form 2 East (not moved)");
    expect(out).toContain('<optgroup label="2027">');
    expect(out).toContain('<optgroup label="2028">');
    expect(out.indexOf('label="2027"')).toBeLessThan(out.indexOf('label="2028"'));
    for (const name of ["Form 3 East", "Form 3 West", "Form 4 East"]) expect(out).toContain(`>${name}</option>`);
    expect(out).toContain("Graduating — completed Form 2 East");
    expect(out).toContain("Leaving — withdrawn from school");
    expect(out).not.toMatch(/Repeat —/);
    // The class being promoted is never a target of a move: its own id is only the "Stay" row.
    expect(out.match(/value="src"/g)).toHaveLength(1);
  });

  it("says in one line what a learner who repeats should do, and shows no exam-mean control", () => {
    const out = text(html());
    expect(out).toContain("A learner who repeats the year goes to a class of the next year at the same level, or stays here, not moved.");
    expect(out).not.toMatch(/exam mean/i);
    expect(out).not.toContain("Pass mark");
  });

  it("counts who moves up, who stays and who leaves the roll", () => {
    const out = text(html({ rows: rows("f3e", "f3e", "src", PROMOTION_GRADUATE, "WITHDRAWN") }));
    expect(out).toContain("2 moving up");
    expect(out).toContain("1 staying");
    expect(out).toContain("2 leaving the roll");
  });

  it("selects each learner's own choice", () => {
    const out = html({ rows: rows("f3w") });
    expect(out).toMatch(/<option value="f3w" selected="">Form 3 West<\/option>/);
  });

  it("points to the Classes page when no class of a later year exists, and still offers Stay and the leaving rows", () => {
    const out = text(html({ years: [], rows: rows("src") }));
    expect(out).toContain("There are no classes in a later academic year yet");
    // It names the button that exists (Classes page, "Set up next year"), not a Classes page job that cannot make a later year's class.
    expect(out).toContain("Press Set up next year on the Classes page to make next year's classes first.");
    expect(out).not.toContain("Create next year's classes");
    expect(out).toContain("Stay in Form 2 East (not moved)");
    expect(out).toContain("Leaving — withdrawn from school");
    expect(text(html())).not.toContain("There are no classes in a later academic year");
  });

  it("warns, in words, when more than 500 learners are chosen", () => {
    const many = Array.from({ length: 501 }, (_, i) => ({ id: `l${i}`, full_name: `L ${i}`, admission_no: String(i), target: "f3e" }));
    const out = text(html({ rows: many }));
    expect(out).toContain("501 learners are chosen, and at most 500 can be promoted at a time. Leave some at Stay");
    expect(text(html({ rows: many.slice(0, 500) }))).not.toContain("at most 500 can be promoted");
  });
});

describe("the words under the title on the API build", () => {
  it("says plainly that moved learners go to a later year, that nobody is sent a notice, and that the current year is changed separately", () => {
    expect(PROMOTE_BLURB_API).toContain("Learners you move are placed in a class of a later academic year. Nobody is sent a notice from here. The current academic year is changed separately.");
    expect(PROMOTE_BLURB_API).not.toMatch(/notice home|sends a notice/i);
  });

  it("keeps each learner's select inside its row when a class has a long name (it can shrink, and is capped at over half the row)", () => {
    const longName = "ZZ Form 3 Crowd with a deliberately very long class name";
    const out = renderToStaticMarkup(createElement(PromoteClassView, {
      sourceClass: { ...source, name: longName }, years, rows: rows("src"), onTarget: () => {}, onReset: () => {},
    }));
    const select = /<select[^>]*>/.exec(out)?.[0] ?? "";
    expect(out).toContain(`Stay in ${longName} (not moved)`);
    expect(select).toMatch(/class="[^"]*min-w-0/);
    expect(select).toMatch(/class="[^"]*max-w-\[55%\]/);
    // The one column of the list may shrink below its widest row (the same trap as the dialog's own, FIG-1471), or the select is pushed past the window.
    expect(out).toMatch(/<ul class="[^"]*grid-cols-\[minmax\(0,1fr\)\]/);
    expect(out).toMatch(/<div class="grid grid-cols-\[minmax\(0,1fr\)\]/);
  });
});
