import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PROMOTION_GRADUATE, PROMOTION_OFFICE_ONLY, PROMOTION_REPEAT_UNAVAILABLE, PROMOTION_TRUNCATED, PROMOTION_WITHDRAWN, planPromotion, type ClassGroup, type PromotionTargetYear } from "@figbloom/shared";
import { PROMOTE_BLURB_API, PromoteClassView, type PromoteViewRow } from "./PromoteClassView";

const cls = (id: string, name: string, form_level: number, stream: string | null): ClassGroup => ({
  id, tenant_id: "t", name, level: "secondary", form_level, pathway: null, stream, class_teacher_id: null, room: null,
});
const source = cls("src", "Form 2 East", 2, "East");
const years: PromotionTargetYear[] = [
  { id: "y27", label: "2027", starts_on: "2027-01-01", classes: [cls("f3e", "Form 3 East", 3, "East"), cls("f3w", "Form 3 West", 3, "West")] },
  { id: "y28", label: "2028", starts_on: "2028-01-01", classes: [cls("f4e", "Form 4 East", 4, "East")] },
];
// Next year also has a class of the SAME year-group as the source (Form 2), as it does after "Set up next year" has been run for the class below.
const yearsWithSameYearGroup: PromotionTargetYear[] = [
  { id: "y27", label: "2027", starts_on: "2027-01-01", classes: [cls("f2w", "Form 2 West", 2, "West"), cls("f2e", "Form 2 East", 2, "East"), cls("f3e", "Form 3 East", 3, "East")] },
];
const rows = (...targets: string[]): PromoteViewRow[] => targets.map((target, i) => ({ id: `l${i}`, full_name: `Learner ${i}`, admission_no: `10${i}`, target }));

const html = (p: { years?: PromotionTargetYear[]; rows?: PromoteViewRow[]; mayTakeOffRoll?: boolean; truncated?: boolean } = {}) =>
  renderToStaticMarkup(createElement(PromoteClassView, { sourceClass: source, years, rows: rows("f3e"), mayTakeOffRoll: true, truncated: false, onTarget: () => {}, onReset: () => {}, ...p }));
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");

describe("the Promote window body on the API build", () => {
  it("offers Stay, a Repeat choice, the classes of each later year grouped by year, Graduating and Leaving, in that order", () => {
    const out = html();
    expect(out).toContain("Stay in Form 2 East (not moved)");
    expect(out).toContain('<optgroup label="2027">');
    expect(out).toContain('<optgroup label="2028">');
    expect(out.indexOf('label="2027"')).toBeLessThan(out.indexOf('label="2028"'));
    for (const name of ["Form 3 East", "Form 3 West", "Form 4 East"]) expect(out).toContain(`>${name}</option>`);
    expect(out).toContain("Graduating — completed Form 2 East");
    expect(out).toContain("Leaving — withdrawn from school");
    expect(out).toContain("Repeat — same year-group next year");
    const order = ["Stay in Form 2 East (not moved)", "Repeat — same year-group next year", '<optgroup label="2027">', "Graduating — completed", "Leaving — withdrawn"].map((t) => out.indexOf(t));
    expect(order.every((i) => i >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    // The class being promoted is never a target of a move: its own id is only the "Stay" row.
    expect(out.match(/value="src"/g)).toHaveLength(1);
  });

  it("explains Repeat in one line, never says repeaters are not supported, and shows no exam-mean control", () => {
    const out = text(html({ years: yearsWithSameYearGroup }));
    expect(out).toContain("Repeat puts a learner in Form 2 East (2027), the same year-group again.");
    expect(out).not.toContain("A learner who repeats the year goes to a class of the next year at the same level, or stays here, not moved.");
    expect(out).not.toMatch(/not supported|cannot repeat|no "?repeat/i);
    expect(out).not.toMatch(/exam mean/i);
    expect(out).not.toContain("Pass mark");
  });

  describe("Repeat", () => {
    const repeatOption = (markup: string) => /<option value="[^"]*"[^>]*>Repeat — same year-group next year[^<]*<\/option>/.exec(markup)?.[0] ?? "";

    it("is a choice of next year's class of the same year-group and stream, with the class and year in its words", () => {
      const out = html({ years: yearsWithSameYearGroup, rows: rows("src") });
      expect(repeatOption(out)).toBe('<option value="f2e">Repeat — same year-group next year (Form 2 East, 2027)</option>');
      expect(repeatOption(out)).not.toContain("disabled");
    });

    it("is selected when the row holds that class, exactly as picking the class by hand holds it", () => {
      const out = html({ years: yearsWithSameYearGroup, rows: rows("f2e") });
      // The Repeat option comes first among the options with that value, and is the one marked selected.
      expect(out).toMatch(/<option value="f2e" selected="">Repeat — same year-group next year \(Form 2 East, 2027\)<\/option>/);
      // Another choice leaves it unselected.
      expect(repeatOption(html({ years: yearsWithSameYearGroup, rows: rows("f3e") }))).not.toContain("selected");
      expect(repeatOption(html({ years: yearsWithSameYearGroup, rows: rows("src") }))).not.toContain("selected");
    });

    it("is the same value as the class in the list, so the plan is the same whichever is picked", () => {
      const out = html({ years: yearsWithSameYearGroup, rows: rows("f2e") });
      expect(out.match(/<option value="f2e"[^>]*>/g)).toHaveLength(2); // the Repeat option and the class in the 2027 group
      expect(planPromotion("src", rows("f2e")).moves).toEqual([{ to_class_id: "f2e", learner_ids: ["l0"] }]);
    });

    it("is disabled, with its reason in one line, when next year has no class of this year-group (and never offers Form 3 instead)", () => {
      const out = html({ rows: rows("f3e") }); // the default fixture: next year has Form 3 and Form 4 only
      const option = repeatOption(out);
      expect(option).toContain("disabled");
      expect(option).toContain('value="REPEAT_UNAVAILABLE"');
      expect(option).toContain(`title="${PROMOTION_REPEAT_UNAVAILABLE}"`);
      expect(text(out)).toContain("Repeat is not available: Next year has no class for this year-group yet. Set up next year first.");
      // A disabled Repeat is never the row's value, and the class list is unchanged.
      expect(option).not.toContain("selected");
      expect(out).toMatch(/<option value="f3e" selected="">Form 3 East<\/option>/);
    });

    it("is disabled when there is no later year at all, and still offers the leaving choices", () => {
      const out = html({ years: [], rows: rows("src") });
      expect(repeatOption(out)).toContain("disabled");
      expect(text(out)).toContain("Repeat is not available: Next year has no class for this year-group yet. Set up next year first.");
      expect(text(out)).toContain("Graduating — completed Form 2 East");
    });

    it("is offered at the top of the school too, beside Graduating", () => {
      const top = cls("f4", "Form 4 East", 4, "East");
      const out = renderToStaticMarkup(createElement(PromoteClassView, {
        sourceClass: top, years: [{ id: "y27", label: "2027", starts_on: "2027-01-01", classes: [cls("f4-27", "Form 4 East", 4, "East")] }],
        rows: rows(PROMOTION_GRADUATE), mayTakeOffRoll: true, truncated: false, onTarget: () => {}, onReset: () => {},
      }));
      expect(repeatOption(out)).toBe('<option value="f4-27">Repeat — same year-group next year (Form 4 East, 2027)</option>');
      expect(out).toMatch(new RegExp(`<option value="${PROMOTION_GRADUATE}" selected=""`));
    });
  });

  it("counts who moves up, who stays and who leaves the roll, as it always did while nobody graduates", () => {
    const out = text(html({ rows: rows("f3e", "f3e", "src", PROMOTION_WITHDRAWN, PROMOTION_WITHDRAWN) }));
    expect(out).toContain("2 moving up");
    expect(out).toContain("1 staying");
    expect(out).toContain("2 leaving the roll");
    expect(out).not.toContain("graduating");
  });

  it("counts graduating and leaving apart once someone graduates", () => {
    const out = text(html({ rows: rows("f3e", "src", PROMOTION_GRADUATE, PROMOTION_GRADUATE, PROMOTION_WITHDRAWN) }));
    expect(out).toContain("1 moving up");
    expect(out).toContain("1 staying");
    expect(out).toContain("2 graduating");
    expect(out).toContain("1 leaving the school");
    expect(out).not.toContain("leaving the roll");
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
  it("says plainly that moved learners go to a later year, who is told in the app, who is not, and that the current year is changed separately", () => {
    expect(PROMOTE_BLURB_API).toContain("Learners you move are placed in a class of a later academic year. Families are told in the app: each guardian and the learner's own login gets a notice.");
    expect(PROMOTE_BLURB_API).toContain("A learner moved into a class of the same year-group (a repeat) is announced as repeating.");
    expect(PROMOTE_BLURB_API).toContain("A learner left at Stay is not named, and is not told anything. The current academic year is changed separately.");
  });

  it("no longer says that nobody is sent a notice (the call sends them now)", () => {
    expect(PROMOTE_BLURB_API).not.toMatch(/nobody is sent a notice|no notice/i);
  });

  it("shows the notice lines in the window itself, under the title (the Modal renders the blurb), and does not say that repeaters are unsupported", () => {
    expect(PROMOTE_BLURB_API).toMatch(/announced as repeating/);
    expect(PROMOTE_BLURB_API).not.toMatch(/not supported|cannot repeat/i);
  });

  it("keeps each learner's select inside its row when a class has a long name (it can shrink, and is capped at over half the row)", () => {
    const longName = "ZZ Form 3 Crowd with a deliberately very long class name";
    const out = renderToStaticMarkup(createElement(PromoteClassView, {
      sourceClass: { ...source, name: longName }, years, rows: rows("src"), mayTakeOffRoll: true, truncated: false, onTarget: () => {}, onReset: () => {},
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

describe("the Promote window body for someone who may move learners but not take them off the roll (a class teacher)", () => {
  const noRoll = (p: Parameters<typeof html>[0] = {}) => html({ mayTakeOffRoll: false, ...p });

  it("offers Stay, Repeat and the classes of the later years, and neither Graduating nor Leaving", () => {
    const out = noRoll();
    expect(out).toContain("Stay in Form 2 East (not moved)");
    expect(out).toContain("Repeat — same year-group next year");
    expect(out).toContain('<optgroup label="2027">');
    expect(out).not.toContain("Graduating —");
    expect(out).not.toContain("Leaving — withdrawn");
    expect(out).not.toContain("<option value=\"GRADUATE\"");
    expect(out).not.toContain(`value="${PROMOTION_GRADUATE}"`);
    expect(out).not.toContain(`value="${PROMOTION_WITHDRAWN}"`);
  });

  it("says in plain words that the school office graduates and removes learners, and only to them", () => {
    expect(text(noRoll())).toContain(PROMOTION_OFFICE_ONLY);
    expect(PROMOTION_OFFICE_ONLY).toBe("Graduating and leaving are done by the school office.");
    expect(text(html())).not.toContain(PROMOTION_OFFICE_ONLY);
  });

  it("does not offer the leaving choices in the no-later-year note either", () => {
    const out = text(noRoll({ years: [], rows: rows("src") }));
    expect(out).toContain("Press Set up next year on the Classes page");
    expect(out).not.toContain("You can still take learners off the roll");
    expect(text(html({ years: [], rows: rows("src") }))).toContain("You can still take learners off the roll");
  });

  it("counts a row that somehow holds Graduating as staying, never as graduating", () => {
    const out = text(noRoll({ rows: rows(PROMOTION_GRADUATE, PROMOTION_WITHDRAWN, "f3e") }));
    expect(out).toContain("1 moving up");
    expect(out).toContain("2 staying");
    expect(out).toContain("0 leaving the roll");
  });
});

describe("the Promote window body when the roster read was cut short", () => {
  it("says so plainly and shows no learner, no choice and no way to change anything", () => {
    const out = html({ truncated: true, rows: rows("f3e", "f3e") });
    expect(text(out)).toContain(PROMOTION_TRUNCATED);
    expect(text(out)).toMatch(/over 500/);
    expect(out).not.toContain("<select");
    expect(out).not.toContain("Learner 0");
    expect(out).not.toContain("Reset to suggested");
  });

  it("is the usual window when the read was not cut short", () => {
    expect(html({ truncated: false })).toContain("<select");
  });
});

describe("what the API window reads", () => {
  const source = readFileSync(new URL("./PromoteClassOnApi.tsx", import.meta.url), "utf8");

  it("builds the class from the ONE roster read, and uses none of the lists it used to read", () => {
    expect(source).toContain("apiFetchPromotionRosterRead");
    for (const old of ["apiFetchPromotionTargets", "apiFetchPromotionRoster(", "fetchPromotionRoster", "listClasses", "listAcademicYears"]) {
      expect(source, old).not.toContain(old);
    }
  });

  it("asks whether the person may take learners off the roll, and plans with the answer", () => {
    expect(source).toContain("apiMayTakeLearnersOffRoll");
    expect(source).toMatch(/planPromotion\(cls\.id, rows \?\? \[\], \{ mayTakeOffRoll \}\)/);
    expect(source).toMatch(/defaultPromotionTarget\(roster\.sourceClass, roster\.years, mayOffRoll\)/);
  });

  it("always asks the API to tell the families: the call's input comes from promotionCallInput, the key's signature covers it, and the confirm and the toast speak of it", () => {
    expect(source).toContain("const input = promotionCallInput(plan);");
    expect(source).toContain("promotionSignature(input)");
    expect(source).toContain("apiPromoteClass(tenantId, cls.id, input, sent.current.key)");
    expect(source).toContain("describePromotionConfirm(plan, { notifyFamilies: true })");
    expect(source).toContain("toast(describePromotionDone(done))");
    // No opt-out: nothing in the window turns the notices off.
    expect(source).not.toMatch(/notifyFamilies:\s*false|setNotify|notify\w*Checkbox/);
  });

  it("offers no Apply button for a read that was cut short", () => {
    expect(source).toMatch(/\{!truncated && \(\s*<Button variant="accent"/);
    expect(source).toContain("promotionMayApply({ truncated, named })");
  });
});
