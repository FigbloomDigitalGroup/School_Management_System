import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { formatMoney, type ApiBillingPreview } from "@figbloom/shared";
import { BillingPreviewPanel } from "./BillingPreviewPanel";
import { previewView } from "./BillingPreviewView";

const shillings = (n: number) => n * 100;
const money = (s: number) => formatMoney(shillings(s), "KE");
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");

const base: ApiBillingPreview = {
  term_id: "t1", academic_year_id: "y1", would_create: 3, already_billed: 4, nothing_to_bill: 2, total_minor: shillings(57_000), new_comers_charged: 1,
  by_category: [
    { category_id: "c1", category_name: "Compulsory", category_order: 10, learners: 3, total_minor: shillings(49_500) },
    { category_id: "c2", category_name: "Optional", category_order: 20, learners: 1, total_minor: shillings(2_500) },
  ],
  by_fee: [
    { fee_id: "f1", name: "School fees", category_id: "c1", category_name: "Compulsory", category_order: 10, learners: 3, total_minor: shillings(37_500) },
    { fee_id: "f2", name: "Karate", category_id: "c2", category_name: "Optional", category_order: 20, learners: 1, total_minor: shillings(1_500) },
  ],
  problems: [],
  uniform: { learners: 0, orders: 0, total_minor: 0 },
};

const render = (preview: ApiBillingPreview) => text(renderToStaticMarkup(createElement(BillingPreviewPanel, { view: previewView(preview), country: "KE" })));

describe("BillingPreviewPanel", () => {
  it("shows the invoices that would be created and their total, the new comers, who is already billed and who has nothing to bill", () => {
    const out = render(base);
    expect(out).toContain(`3 learners will be billed , ${money(57_000)} in total.`);
    expect(out).toContain("1 new comer will be charged one-off fees");
    expect(out).toContain("4 already have an invoice for this term and are left as they are.");
    expect(out).toContain("2 have no fee that applies to them, so get no invoice.");
  });

  it("shows totals per heading and per fee", () => {
    const out = render(base);
    expect(out).toContain(`Compulsory 3 ${money(49_500)}`);
    expect(out).toContain(`School fees 3 ${money(37_500)}`);
    expect(out).toContain(`Optional 1 ${money(2_500)}`);
    expect(out).toContain(`Karate 1 ${money(1_500)}`);
    expect(out.indexOf("Compulsory")).toBeLessThan(out.indexOf("Optional"));
  });

  it("lists every problem and says why billing is off", () => {
    const out = render({ ...base, problems: [{ code: "transport_no_stop", message: "3 riders have no stop", count: 3 }, { code: "band_no_price", message: "Band Zone 2 has no one-way price", count: 1 }] });
    expect(out).toContain("2 problems have to be fixed first");
    expect(out).toContain("3 riders have no stop");
    expect(out).toContain("Band Zone 2 has no one-way price");
    expect(renderToStaticMarkup(createElement(BillingPreviewPanel, { view: previewView({ ...base, problems: [{ code: "x", message: "X", count: 1 }] }), country: "KE" }))).toContain('role="alert"');
  });

  it("names the riders and stops the server could not price and says what to do next, without repeating the count", () => {
    const out = render({
      ...base,
      problems: [
        { code: "transport_stop_no_band", message: 'Stop "Kilimani" on route "Route A" has no fare band (3 learners: Amina Otieno, Brian Kamau, Cheri Wanjiru)', count: 3 },
        { code: "transport_rider_no_stop", message: 'Riders on route "Route B" have no stop, so their transport cannot be priced (1 learner: Dan Mwangi)', count: 1 },
        { code: "transport_no_one_way_price", message: 'Fare band "Zone B" has no one-way price but one-way riders are in it (2 learners: Eve, Fay)', count: 2 },
        { code: "transport_band_inactive", message: 'Fare band "Old" is switched off but stops (such as "Karen") still use it (2 learners: Gil, Hana)', count: 2 },
      ],
    });
    expect(out).toContain("4 problems have to be fixed first");
    // the markup writes a quote as &quot;
    expect(out.replace(/&quot;/g, '"')).toContain('Stop "Kilimani" on route "Route A" has no fare band (3 learners: Amina Otieno, Brian Kamau, Cheri Wanjiru)');
    expect(out).toContain("Put the stop in a fare band");
    expect(out).toContain("Put these riders on a stop");
    expect(out).toContain("Give the band a one-way price");
    expect(out).toContain("Switch the band back on");
    expect(out).not.toMatch(/\(3\)/);
    // a problem the screen does not know keeps the count badge and gets no hint
    expect(render({ ...base, problems: [{ code: "other", message: "Something else", count: 3 }] })).toContain("(3)");
  });

  it("says there is nothing to bill, with no table, when no invoice would be created", () => {
    const out = render({ ...base, would_create: 0, total_minor: 0, new_comers_charged: 0, already_billed: 9, nothing_to_bill: 0, by_category: [], by_fee: [] });
    expect(out).toContain("Everyone already has an invoice for this term, so there is nothing to bill.");
    expect(out).not.toContain("Heading and fee");
    expect(out).not.toContain("will be billed");
  });

  it("shows no new comers line when none are charged", () => {
    expect(render({ ...base, new_comers_charged: 0 })).not.toContain("new comer");
  });

  it("says how much uniform on order is inside the total, and says nothing when none is waiting", () => {
    expect(render(base)).not.toContain("uniform");
    const out = render({ ...base, uniform: { learners: 2, orders: 3, total_minor: shillings(4_800) } });
    expect(out).toContain(`2 learners have uniform on order (3 item lines, ${money(4_800)}). It is added to their invoice and is inside the total above.`);
  });

  it("gives the next step for a uniform order that stops the run, in place of the count", () => {
    const out = render({ ...base, problems: [{ code: "uniform_item_inactive", message: "3 uniform orders name an item that is switched off", count: 3 }] });
    expect(out).toContain("3 uniform orders name an item that is switched off");
    expect(out).toContain("Cancel or change the order under Uniform orders on the Fees page");
    expect(out).not.toContain("(3)");
  });
});
