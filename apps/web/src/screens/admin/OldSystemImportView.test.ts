import { describe, expect, it } from "vitest";
import type { ApiFareBand, OldImportStop, OldImportTerm } from "@figbloom/shared";
import { stageKey, type OldFile } from "../../lib/oldSystem/oldSystemFiles";
import type { StageSummary } from "../../lib/oldSystem/oldSystemPlan";
import {
  balancesReady, bandForStage, bandPrice, defaultTerm, fileLine, rowNotes, sourceOf, stageStopNames, stopLabel, stopWarnings, suggestedStop, termLabel,
} from "./OldSystemImportView";

const money = (c: number) => `KSh ${(c / 100).toLocaleString("en-GB")}`;
const band = (id: string, o: Partial<ApiFareBand> = {}): ApiFareBand => ({
  id, name: `Band ${id}`, areas: "", two_way_minor: 400000, one_way_minor: 250000, active: true, stop_count: 1, term_prices: [],
  created_at: "2026-12-01T00:00:00Z", updated_at: "2026-12-01T00:00:00Z", ...o,
});
const stop = (stopId: string, fareBandId: string | null, routeName = "Route 1"): OldImportStop => ({ routeId: "r", routeName, stopId, stopName: `Stop ${stopId}`, sequence: 1, fareBandId });
const stage = (stageText: string, o: Partial<StageSummary> = {}): StageSummary => ({ stage: stageText, key: stageKey(stageText), riders: 2, twoWay: 1, oneWay: 1, oldPriceCents: { two_way: 400000, one_way: 250000 }, ...o });

describe("fileLine / rowNotes", () => {
  it("says how many learners are current and how many are skipped; riders and stages; ledger learners and items", () => {
    const students: OldFile = {
      kind: "students",
      problems: [{ line: 9, message: "No admission number: the row is left out." }],
      students: [
        { line: 2, admissionNo: "A", fullName: "A", gender: "male", className: "PP1", boarding: false, dateOfBirth: null, religion: null, status: "current", statusAsWritten: "1", balanceCents: 0, guardians: [], notes: ['Date of birth "x" is not a date: left blank.'] },
        { line: 3, admissionNo: "B", fullName: "B", gender: "male", className: "PP1", boarding: false, dateOfBirth: null, religion: null, status: "left", statusAsWritten: "0", balanceCents: 0, guardians: [], notes: ["skipped learner note"] },
      ],
    };
    expect(fileLine(students)).toBe("2 learners: 1 current, 1 who left or are alumni (skipped).");
    expect(rowNotes(students)).toEqual({ lines: [{ line: 2, message: 'Date of birth "x" is not a date: left blank.' }, { line: 9, message: "No admission number: the row is left out." }], more: 0 });
    expect(rowNotes(students, 1).more).toBe(1);
    expect(fileLine({ kind: "transport", problems: [], riders: [{ line: 2, admissionNo: "A", name: "A", stage: "X,Y", trip: "two_way", priceCents: null }, { line: 3, admissionNo: "B", name: "B", stage: "y,x", trip: "one_way", priceCents: null }] })).toBe("2 riders on 1 stage.");
    expect(fileLine({ kind: "ledger", problems: [], ledger: { items: ["Tuition"], rows: [] } })).toBe("0 learners, 1 item billed.");
  });
});

describe("matching a stage to a band and a stop", () => {
  const bands = [band("a", { areas: "KAG, Medina, Karagita" }), band("b", { name: "Chokaa,Njiru" }), band("c", { areas: "Dup" }), band("d", { areas: "dup" })];

  it("finds the band whose areas (or name) hold the same places, and only when one band does", () => {
    expect(bandForStage(stage("KARAGITA,MEDINA,KAG"), bands)?.id).toBe("a");
    expect(bandForStage(stage("NJIRU,CHOKAA"), bands)?.id).toBe("b");
    expect(bandForStage(stage("DUP"), bands)).toBeNull();
    expect(bandForStage(stage("ELSEWHERE"), bands)).toBeNull();
  });

  it("suggests the band's stop only when it has exactly one", () => {
    expect(suggestedStop(stage("KARAGITA,MEDINA,KAG"), bands, [stop("1", "a"), stop("2", "b")])?.stopId).toBe("1");
    expect(suggestedStop(stage("KARAGITA,MEDINA,KAG"), bands, [stop("1", "a"), stop("2", "a")])).toBeNull();
    expect(suggestedStop(stage("NJIRU,CHOKAA"), bands, [stop("1", "a")])).toBeNull();
  });

  it("stopLabel names the route, the stop and its band", () => {
    const byId = new Map(bands.map((b) => [b.id, b]));
    expect(stopLabel(stop("1", "a"), byId)).toBe("Route 1 · Stop 1 (Band a)");
    expect(stopLabel(stop("1", null), byId)).toBe("Route 1 · Stop 1 (no fare band)");
  });

  it("stageStopNames gives the route and stop names of the chosen stops, leaving out a stop that is gone", () => {
    expect([...stageStopNames(new Map([["K1", "1"], ["K2", "gone"]]), [stop("1", "a", "Route 9")])]).toEqual([["K1", { route: "Route 9", stop: "Stop 1" }]]);
  });
});

describe("bandPrice / stopWarnings", () => {
  const b = band("a", { two_way_minor: 450000, one_way_minor: null, term_prices: [{ term_id: "t1", term_label: "Term 1", academic_year_id: "y", academic_year_label: "2027", two_way_minor: 500000, one_way_minor: null }] });
  const byId = new Map([[b.id, b]]);

  it("a term's own price comes first, else the usual one; no one-way price is null", () => {
    expect(bandPrice(b, "two_way", "t1")).toBe(500000);
    expect(bandPrice(b, "two_way", "t2")).toBe(450000);
    expect(bandPrice(b, "two_way", null)).toBe(450000);
    expect(bandPrice(b, "one_way", "t1")).toBeNull();
  });

  it("says when a price differs from the old one and when one-way riders cannot be billed", () => {
    expect(stopWarnings(stage("S"), stop("1", "a"), byId, null, money)).toEqual([
      "Two way: the old system charged KSh 4,000, Band a charges KSh 4,500.",
      "Band a has no one way price, so 1 one way rider here cannot be billed.",
    ]);
    expect(stopWarnings(stage("S", { oneWay: 0, oldPriceCents: { two_way: 450000 } }), stop("1", "a"), byId, null, money)).toEqual([]);
  });

  it("a stop with no band, a switched-off band, or prices that cannot be read", () => {
    expect(stopWarnings(stage("S"), stop("1", null), byId, null, money)[0]).toMatch(/no fare band/);
    expect(stopWarnings(stage("S"), stop("1", "off"), byId, null, money)[0]).toMatch(/switched off/);
    expect(stopWarnings(stage("S"), stop("1", "a"), byId, null, money, false)[0]).toMatch(/needs the Fees area/);
  });
});

describe("sourceOf", () => {
  it("points a problem in the made file at the line and learner of the person's own file", () => {
    const rows = [{ line: 40, admissionNo: "A" }, { line: 41, admissionNo: "B" }];
    expect(sourceOf(3, rows)).toBe("Line 41 (B)");
    expect(sourceOf(9, rows)).toBe("Row 8");
  });
});

describe("balancesReady", () => {
  const items = [
    { line: 2, admissionNo: "A", name: "A", cents: 100 },
    { line: 3, admissionNo: "b", name: "B", cents: 200 },
    { line: 4, admissionNo: "C", name: "C", cents: 300 },
    { line: 5, admissionNo: "GONE", name: "Gone", cents: 400 },
  ];
  const ids = new Map([["a", "id-a"], ["b", "id-b"], ["c", "id-c"]]);
  const check = { invoiced: new Set(["id-a", "id-b"]), alreadyBroughtIn: new Set(["id-b"]) };

  it("in a term not over: charged before is left out, no invoice waits for the bill, the rest is sent", () => {
    const r = balancesReady({ items }, check, ids, { endsOn: "2027-04-02", isCurrent: false }, "2027-01-10");
    expect(r.send.map((i) => i.admissionNo)).toEqual(["A"]);
    expect(r.already.map((i) => i.admissionNo)).toEqual(["b"]);
    expect(r.waitForBill.map((i) => i.admissionNo)).toEqual(["C", "GONE"]);
    expect(r.totalCents).toBe(100);
  });

  it("in a term that has ended, a learner with no invoice is sent (the charge makes one)", () => {
    const r = balancesReady({ items }, check, ids, { endsOn: "2026-11-27", isCurrent: false }, "2027-01-10");
    expect(r.send.map((i) => i.admissionNo)).toEqual(["A", "C", "GONE"]);
    expect(r.waitForBill).toEqual([]);
  });

  it("the school's current term is open whatever its dates say: no invoice still waits for the bill", () => {
    const r = balancesReady({ items }, check, ids, { endsOn: "2026-11-27", isCurrent: true }, "2027-01-10");
    expect(r.send.map((i) => i.admissionNo)).toEqual(["A"]);
    expect(r.waitForBill.map((i) => i.admissionNo)).toEqual(["C", "GONE"]);
  });
});

describe("terms", () => {
  const t = (id: string, o: Partial<OldImportTerm> = {}): OldImportTerm => ({ id, label: `Term ${id}`, yearLabel: "2027", startsOn: "2027-01-05", endsOn: "2027-04-02", isCurrent: false, ...o });

  it("termLabel: the year once, and whether it is the current term", () => {
    expect(termLabel(t("1", { isCurrent: true }))).toBe("Term 1, 2027 (current)");
    expect(termLabel(t("1", { label: "Term 1, 2027" }))).toBe("Term 1, 2027");
  });

  it("defaultTerm: the current term, else the latest started, else the first", () => {
    expect(defaultTerm([t("2", { startsOn: "2027-05-01" }), t("1", { isCurrent: true })], "2027-01-10")?.id).toBe("1");
    expect(defaultTerm([t("2", { startsOn: "2027-05-01" }), t("1")], "2027-01-10")?.id).toBe("1");
    expect(defaultTerm([t("2", { startsOn: "2027-05-01" })], "2027-01-10")?.id).toBe("2");
    expect(defaultTerm([], "2027-01-10")).toBeNull();
  });
});
