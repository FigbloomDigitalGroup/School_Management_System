import { describe, expect, it } from "vitest";
import type { ApiBillingPreview } from "@figbloom/shared";
import {
  alreadyBilledLine, billButtonLabel, newComersLine, nothingMessage, nothingToBillLine, previewView, problemsReason, uniformLine, uniformProblemHint, willBillLine,
} from "./BillingPreviewView";

const C_COMP = "cat-compulsory", C_OPT = "cat-optional", C_NEW = "cat-new";
const shillings = (n: number) => n * 100;

/** The Lite View acceptance example, Term 1: 2 continuing learners (16,500) and 1 new comer with Karate and Remedial (24,000). */
function preview(over: Partial<ApiBillingPreview> = {}): ApiBillingPreview {
  return {
    term_id: "t1", academic_year_id: "y1", would_create: 3, already_billed: 0, nothing_to_bill: 0, total_minor: shillings(16_500 * 2 + 24_000), new_comers_charged: 1,
    by_category: [
      { category_id: C_OPT, category_name: "Optional", category_order: 20, learners: 1, total_minor: shillings(2_500) },
      { category_id: C_COMP, category_name: "Compulsory", category_order: 10, learners: 3, total_minor: shillings(49_500) },
      { category_id: null, category_name: null, category_order: 0, learners: 3, total_minor: shillings(1_500) },
      { category_id: C_NEW, category_name: "New comers", category_order: 5, learners: 1, total_minor: shillings(1_500) },
    ],
    by_fee: [
      { fee_id: "f-karate", name: "Karate", category_id: C_OPT, category_name: "Optional", category_order: 20, learners: 1, total_minor: shillings(1_500) },
      { fee_id: "f-school", name: "School fees", category_id: C_COMP, category_name: "Compulsory", category_order: 10, learners: 3, total_minor: shillings(37_500) },
      { fee_id: "f-exam", name: "Exam", category_id: C_COMP, category_name: "Compulsory", category_order: 10, learners: 3, total_minor: shillings(1_500) },
      { fee_id: "f-remedial", name: "Remedial", category_id: C_OPT, category_name: "Optional", category_order: 20, learners: 1, total_minor: shillings(1_000) },
      { fee_id: "f-admission", name: "Admission", category_id: C_NEW, category_name: "New comers", category_order: 5, learners: 1, total_minor: shillings(1_000) },
      { fee_id: "f-diary", name: "Diary", category_id: null, category_name: null, category_order: 0, learners: 3, total_minor: shillings(1_500) },
    ],
    problems: [],
    uniform: { learners: 0, orders: 0, total_minor: 0 },
    ...over,
  };
}

describe("previewView", () => {
  it("orders the headings as the school does, Other last, and each heading's fees by name", () => {
    const v = previewView(preview());
    expect(v.sections.map((s) => s.title)).toEqual(["New comers", "Compulsory", "Optional", "Other"]);
    expect(v.sections.map((s) => s.fees.map((f) => f.name))).toEqual([["Admission"], ["Exam", "School fees"], ["Karate", "Remedial"], ["Diary"]]);
  });

  it("passes the server's figures through untouched: nothing is added up or worked out here", () => {
    const p = preview();
    const v = previewView(p);
    expect(v.totalMinor).toBe(p.total_minor);
    expect(v.wouldCreate).toBe(3);
    expect(v.newComers).toBe(1);
    const compulsory = v.sections.find((s) => s.title === "Compulsory")!;
    expect(compulsory.totalMinor).toBe(shillings(49_500));
    expect(compulsory.learners).toBe(3);
    expect(compulsory.fees.find((f) => f.name === "School fees")).toEqual({ feeId: "f-school", name: "School fees", learners: 3, totalMinor: shillings(37_500) });
  });

  it("is ready to bill when invoices would be created and nothing is wrong", () => {
    const v = previewView(preview());
    expect(v).toMatchObject({ state: "ready", canBill: true, blockedReason: null });
  });

  it("blocks billing, and says why, when the server lists a problem, even though invoices would be created", () => {
    const v = previewView(preview({ problems: [{ code: "transport_no_stop", message: "3 riders have no stop", count: 3 }] }));
    expect(v.state).toBe("problems");
    expect(v.canBill).toBe(false);
    expect(v.blockedReason).toMatch(/1 problem has to be fixed first/);
    expect(v.problems).toEqual([{ code: "transport_no_stop", message: "3 riders have no stop", count: 3 }]);
  });

  it("carries the uniform on order from the server, in cents, and leaves it inside the total", () => {
    const v = previewView(preview({ uniform: { learners: 2, orders: 3, total_minor: shillings(4_800) } }));
    expect(v.uniform).toEqual({ learners: 2, orders: 3, totalMinor: shillings(4_800) });
    expect(v.totalMinor).toBe(shillings(16_500 * 2 + 24_000));
    expect(previewView(preview()).uniform).toEqual({ learners: 0, orders: 0, totalMinor: 0 });
  });

  it("blocks billing on any one problem among several", () => {
    const v = previewView(preview({ problems: [{ code: "a", message: "A", count: 1 }, { code: "b", message: "B", count: 4 }] }));
    expect(v.canBill).toBe(false);
    expect(v.blockedReason).toMatch(/^2 problems have to be fixed first/);
  });

  it("says there is nothing to bill, and does not allow it, when no invoice would be created", () => {
    const v = previewView(preview({ would_create: 0, total_minor: 0, new_comers_charged: 0, by_category: [], by_fee: [], already_billed: 12, nothing_to_bill: 0 }));
    expect(v).toMatchObject({ state: "nothing", canBill: false, blockedReason: null, sections: [] });
    expect(nothingMessage(v)).toBe("Everyone already has an invoice for this term, so there is nothing to bill.");
  });

  it("puts problems before nothing-to-bill: a term that cannot be priced is blocked, not 'empty'", () => {
    const v = previewView(preview({ would_create: 0, problems: [{ code: "x", message: "X", count: 1 }] }));
    expect(v.state).toBe("problems");
  });

  it("keeps a fee whose heading the by-heading list lacks, under its own heading", () => {
    const p = preview();
    p.by_category = p.by_category.filter((c) => c.category_id !== C_OPT);
    const v = previewView(p);
    const optional = v.sections.find((s) => s.title === "Optional")!;
    expect(optional.fees.map((f) => f.name)).toEqual(["Karate", "Remedial"]);
    // no figure is made up for the heading the server did not total
    expect(optional).toMatchObject({ learners: null, totalMinor: null });
    expect(v.sections.map((s) => s.title)).toEqual(["New comers", "Compulsory", "Optional", "Other"]);
  });
});

describe("the words", () => {
  it("counts learners in the singular and the plural", () => {
    expect(willBillLine(1)).toBe("1 learner will be billed");
    expect(willBillLine(1234)).toBe(`${(1234).toLocaleString()} learners will be billed`);
  });

  it("says how many new comers are charged one-off fees, and nothing when none are", () => {
    expect(newComersLine(0)).toBeNull();
    expect(newComersLine(1)).toMatch(/^1 new comer will be charged one-off fees/);
    expect(newComersLine(3)).toMatch(/^3 new comers will be charged one-off fees/);
  });

  it("says who is already billed and who has nothing to bill, only when there are any", () => {
    expect(alreadyBilledLine(0)).toBeNull();
    expect(alreadyBilledLine(1)).toBe("1 already has an invoice for this term and is left as it is.");
    expect(alreadyBilledLine(5)).toBe("5 already have an invoice for this term and are left as they are.");
    expect(nothingToBillLine(0)).toBeNull();
    expect(nothingToBillLine(1)).toBe("1 has no fee that applies to them, so gets no invoice.");
    expect(nothingToBillLine(7)).toBe("7 have no fee that applies to them, so get no invoice.");
  });

  it("explains an empty run differently when learners have no applicable fee", () => {
    expect(nothingMessage({ alreadyBilled: 0, nothingToBill: 9 })).toMatch(/no fee applies/);
    expect(nothingMessage({ alreadyBilled: 4, nothingToBill: 2 })).toMatch(/no fee applies/);
  });

  it("says how much uniform on order is billed with the run, only when some is waiting", () => {
    const money = (cents: number) => `KSh ${cents / 100}`;
    expect(uniformLine({ learners: 0, orders: 0, totalMinor: 0 }, money)).toBeNull();
    expect(uniformLine({ learners: 1, orders: 1, totalMinor: shillings(2_800) }, money))
      .toBe("1 learner has uniform on order (1 item line, KSh 2800). It is added to their invoice and is inside the total above.");
    expect(uniformLine({ learners: 4, orders: 6, totalMinor: shillings(9_100) }, money))
      .toBe("4 learners have uniform on order (6 item lines, KSh 9100). It is added to their invoice and is inside the total above.");
  });

  it("gives a next step for each uniform order problem, and none for any other problem", () => {
    for (const code of ["uniform_item_inactive", "uniform_item_not_for_learner", "uniform_order_too_large"]) {
      expect(uniformProblemHint(code), code).toMatch(/Uniform orders on the Fees page/);
    }
    expect(uniformProblemHint("transport_no_stop")).toBeNull();
    expect(uniformProblemHint("")).toBeNull();
  });

  it("words the blocked reason by the number of problems, and the button by the number of invoices", () => {
    expect(problemsReason([{ code: "a", message: "A", count: 1 }])).toMatch(/^1 problem has/);
    expect(billButtonLabel(1, false)).toBe("Create 1 invoice");
    expect(billButtonLabel(3, false)).toBe("Create 3 invoices");
    expect(billButtonLabel(3, true)).toBe("Creating…");
  });
});
