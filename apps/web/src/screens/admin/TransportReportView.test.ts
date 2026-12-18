import { describe, expect, it } from "vitest";
import type { ApiTransportReport } from "@figbloom/shared";
import { NO_BAND, NO_LONGER_RIDING, reportSummary, reportView, tripText, unpricedHeading } from "./TransportReportView";

const inv = (paid = 0, part_paid = 0, unpaid = 0, overdue = 0) => ({ paid, part_paid, unpaid, overdue });
const report = (over: Partial<ApiTransportReport> = {}): ApiTransportReport => ({
  term_id: "t1", academic_year_id: "y1",
  totals: { riders: 6, billed_learners: 4, billed_minor: 2200000, invoices: inv(1, 1, 1, 1) },
  by_route_band: [
    { route_id: "r1", route_name: "Route A", band_id: "b1", band_name: "Zone A", riders: 3, billed_learners: 3, billed_minor: 1500000, invoices: inv(1, 1, 1, 0) },
    { route_id: "r1", route_name: "Route A", band_id: null, band_name: null, riders: 2, billed_learners: 0, billed_minor: 0, invoices: inv() },
    { route_id: null, route_name: null, band_id: null, band_name: null, riders: 0, billed_learners: 1, billed_minor: 700000, invoices: inv(0, 0, 0, 1) },
  ],
  by_route: [], by_band: [],
  unpriced_count: 2,
  unpriced_riders: [
    {
      learner_id: "l1", admission_no: "A-101", full_name: "Amina Otieno", route_id: "r1", route_name: "Route A", stop_id: null, stop_name: null, band_id: null, band_name: null,
      trip: "two_way", code: "transport_rider_no_stop", message: 'Riders on route "Route A" have no stop, so their transport cannot be priced',
    },
    {
      learner_id: "l2", admission_no: "A-102", full_name: "Brian Kamau", route_id: "r1", route_name: "Route A", stop_id: "s1", stop_name: "Kilimani", band_id: null, band_name: null,
      trip: "one_way", code: "transport_stop_no_band", message: 'Stop "Kilimani" on route "Route A" has no fare band',
    },
  ],
  ...over,
});

describe("the transport report", () => {
  it("labels every route and band row, in the server's order, with the invoice counts of the learners billed", () => {
    const view = reportView(report());
    expect(view.rows.map((r) => [r.route, r.band, r.riders, r.billedLearners, r.billedMinor, r.paid, r.partPaid, r.unpaid, r.overdue])).toEqual([
      ["Route A", "Zone A", 3, 3, 1500000, 1, 1, 1, 0],
      ["Route A", NO_BAND, 2, 0, 0, 0, 0, 0, 0],
      [NO_LONGER_RIDING, "—", 0, 1, 700000, 0, 0, 0, 1],
    ]);
    expect(view.totals).toEqual({ riders: 6, billedLearners: 4, billedMinor: 2200000, paid: 1, partPaid: 1, unpaid: 1, overdue: 1 });
    expect(view.anyBilled).toBe(true);
    expect(view.empty).toBe(false);
  });

  it("names the riders with no price: who, where, and the server's reason", () => {
    const view = reportView(report());
    expect(view.unpriced.map((u) => [u.name, u.admissionNo, u.route, u.stop, u.band, u.trip, u.code])).toEqual([
      ["Amina Otieno", "A-101", "Route A", "No stop", NO_BAND, "Two way", "transport_rider_no_stop"],
      ["Brian Kamau", "A-102", "Route A", "Kilimani", NO_BAND, "One way", "transport_stop_no_band"],
    ]);
    expect(view.unpriced[1]!.why).toBe('Stop "Kilimani" on route "Route A" has no fare band');
  });

  it("says how many cannot be priced and that billing is refused, and that the list is cut when it is", () => {
    const view = reportView(report());
    expect(unpricedHeading(view)).toBe("2 riders cannot be priced, so billing a term is refused until these are fixed.");
    const cut = reportView(report({ unpriced_count: 900 }));
    expect(cut.unpricedTruncated).toBe(true);
    expect(unpricedHeading(cut)).toBe("900 riders cannot be priced, so billing a term is refused until these are fixed. The first 2 are listed.");
    expect(unpricedHeading(reportView(report({ unpriced_count: 1, unpriced_riders: [report().unpriced_riders[0]!] })))).toBe("1 rider cannot be priced, so billing a term is refused until this is fixed.");
    expect(unpricedHeading(reportView(report({ unpriced_count: 0, unpriced_riders: [] })))).toBeNull();
  });

  it("words the summary for riders and for billed learners", () => {
    expect(reportSummary(reportView(report()), "Term 1")).toBe("6 learners ride. 4 learners billed for transport for Term 1.");
    const none = reportView(report({ totals: { riders: 1, billed_learners: 0, billed_minor: 0, invoices: inv() } }));
    expect(reportSummary(none, "Term 1")).toBe("1 learner rides. Nobody has been billed for transport for Term 1 yet.");
  });

  it("is empty when nobody rides and nothing was billed", () => {
    const view = reportView(report({ totals: { riders: 0, billed_learners: 0, billed_minor: 0, invoices: inv() }, by_route_band: [], unpriced_count: 0, unpriced_riders: [] }));
    expect(view.empty).toBe(true);
    expect(reportSummary(view, "Term 1")).toBe("Nobody rides a school bus yet, and nobody has been billed for transport.");
  });

  it("says the trip in words", () => {
    expect(tripText("one_way")).toBe("One way");
    expect(tripText("two_way")).toBe("Two way");
  });
});
