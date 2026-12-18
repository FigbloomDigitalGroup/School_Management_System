import { describe, expect, it } from "vitest";
import type { ApiFareBand, ApiTransportStop } from "@figbloom/shared";
import {
  assignmentMessage, assignmentPlan, bandChange, bandOptionLabel, bandPickerOptions, bandToSend, checkBandName, emptyBandForm, formFromBand, groupStops, newBandInput, priceLine, sortBands,
  stopEntries, stopsWithoutBand, toggleGroup, transportProblemHint,
} from "./TransportPricesView";

const money = (cents: number) => `KES ${(cents / 100).toLocaleString("en-US")}`;
const band = (over: Partial<ApiFareBand> = {}): ApiFareBand => ({
  id: "b-a", name: "Zone A", areas: "Westlands, Parklands", two_way_minor: 500000, one_way_minor: 300000, active: true, stop_count: 0,
  created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", ...over,
});
const stop = (id: string, sequence: number, fare_band_id: string | null, name = `Stop ${id}`): ApiTransportStop => ({
  id, tenant_id: "t", route_id: "r", name, sequence, lat: null, lng: null, fare_band_id,
});

describe("the fare band form", () => {
  it("starts empty, and reads a band back into whole shillings", () => {
    expect(emptyBandForm()).toEqual({ name: "", areas: "", twoWay: "", oneWay: "" });
    expect(formFromBand(band())).toEqual({ name: "Zone A", areas: "Westlands, Parklands", twoWay: "5000", oneWay: "3000" });
    expect(formFromBand(band({ one_way_minor: null })).oneWay).toBe("");
  });

  it("becomes the API's input in cents; a blank one-way price and blank areas are left out", () => {
    expect(newBandInput({ name: "  Zone B ", areas: "", twoWay: "6,500", oneWay: "" }, [])).toEqual({ ok: true, input: { name: "Zone B", twoWayCents: 650000 } });
    expect(newBandInput({ name: "Zone B", areas: " Kilimani ", twoWay: "6500", oneWay: "4000" }, [])).toEqual({
      ok: true, input: { name: "Zone B", areas: "Kilimani", twoWayCents: 650000, oneWayCents: 400000 },
    });
  });

  it("says what is wrong, each in its own place, with no cents and no zero price", () => {
    expect(newBandInput({ name: "", areas: "", twoWay: "", oneWay: "" }, [])).toEqual({
      ok: false, errors: { name: "Give the fare band a name, for example Zone A.", twoWay: "Enter the price in whole shillings." },
    });
    expect(newBandInput({ name: "Z", areas: "", twoWay: "500.50", oneWay: "0" }, [])).toEqual({
      ok: false, errors: { twoWay: "Enter whole shillings: cents can't be paid or recorded.", oneWay: "The price must be more than 0." },
    });
    expect(newBandInput({ name: "Z", areas: "", twoWay: "2000000000", oneWay: "" }, [])).toEqual({ ok: false, errors: { twoWay: "That price is too large." } });
    expect(newBandInput({ name: "Z", areas: "x".repeat(1001), twoWay: "10", oneWay: "" }, [])).toMatchObject({ ok: false, errors: { areas: "Keep the areas to 1000 characters." } });
  });

  it("refuses a name another band already has, ignoring case, but not the band's own name", () => {
    const others = [{ id: "b-a", name: "Zone A" }, { id: "b-b", name: "Zone B" }];
    expect(checkBandName("zone b", others)).toEqual({ ok: false, message: "There is already a fare band with that name." });
    expect(checkBandName(" Zone A ", others, "b-a")).toEqual({ ok: true, name: "Zone A" });
    expect(checkBandName("x".repeat(81), [])).toMatchObject({ ok: false });
  });

  it("sends only what changed, and null to remove the one-way price", () => {
    const original = band();
    expect(bandChange(original, formFromBand(original), [original])).toEqual({ ok: true, change: null });
    expect(bandChange(original, { ...formFromBand(original), twoWay: "5,500" }, [original])).toEqual({ ok: true, change: { twoWayCents: 550000 } });
    expect(bandChange(original, { ...formFromBand(original), oneWay: "" }, [original])).toEqual({ ok: true, change: { oneWayCents: null } });
    expect(bandChange(original, { ...formFromBand(original), name: " Zone Z ", areas: "Karen" }, [original])).toEqual({ ok: true, change: { name: "Zone Z", areas: "Karen" } });
    const noOneWay = band({ one_way_minor: null });
    expect(bandChange(noOneWay, { ...formFromBand(noOneWay), oneWay: "3000" }, [noOneWay])).toEqual({ ok: true, change: { oneWayCents: 300000 } });
  });
});

describe("how a band is shown", () => {
  it("puts both prices in the line, or says there is no one-way price", () => {
    expect(priceLine(band(), money)).toBe("Two way KES 5,000 · One way KES 3,000");
    expect(priceLine(band({ one_way_minor: null }), money)).toBe("Two way KES 5,000 · no one-way price");
    expect(bandOptionLabel(band({ active: false }), money)).toBe("Zone A (switched off): Two way KES 5,000 · One way KES 3,000");
  });

  it("lists switched-on bands first, cheapest first", () => {
    const list = [band({ id: "c", name: "C", two_way_minor: 900000 }), band({ id: "x", name: "Old", two_way_minor: 100000, active: false }), band({ id: "b", name: "B", two_way_minor: 400000 })];
    expect(sortBands(list).map((b) => b.id)).toEqual(["b", "c", "x"]);
  });
});

describe("stops grouped by band", () => {
  const routes = [{ id: "r2", name: "Route B" }, { id: "r1", name: "Route A" }];
  const stops = new Map<string, ApiTransportStop[]>([
    ["r1", [stop("s2", 2, "b-a"), stop("s1", 1, null), stop("s3", 3, "b-off")]],
    ["r2", [stop("s4", 1, "b-a"), stop("s5", 2, "b-gone")]],
  ]);
  const bands = [band({ id: "b-a" }), band({ id: "b-off", name: "Zone Old", active: false, two_way_minor: 300000 })];

  it("lists every stop by route name and stop order", () => {
    expect(stopEntries(routes, stops).map((e) => `${e.routeName}:${e.stopId}`)).toEqual(["Route A:s1", "Route A:s2", "Route A:s3", "Route B:s4", "Route B:s5"]);
  });

  it("puts the stops with no band on top, then each band, and keeps a stop in an unknown band visible", () => {
    const entries = stopEntries(routes, stops);
    const groups = groupStops(entries, bands);
    expect(groups.map((g) => [g.kind, g.title, g.stops.map((s) => s.stopId)])).toEqual([
      ["none", "No band yet", ["s1"]],
      ["band", "Zone A", ["s2", "s4"]],
      ["off", "Zone Old", ["s3"]],
      ["unknown", "A band not in the list", ["s5"]],
    ]);
    expect(stopsWithoutBand(entries)).toBe(1);
  });

  it("has no top group when every stop has a band", () => {
    const only = stopEntries([{ id: "r1", name: "Route A" }], new Map([["r1", [stop("s1", 1, "b-a")]]]));
    expect(groupStops(only, bands).map((g) => g.kind)).toEqual(["band"]);
  });
});

describe("a bulk assignment", () => {
  const entries = stopEntries(
    [{ id: "r1", name: "Route A" }, { id: "r2", name: "Route B" }],
    new Map([["r1", [stop("s1", 1, null), stop("s2", 2, "b-a")]], ["r2", [stop("s3", 1, null)]]]),
  );

  it("sends the selected stops per route, leaving out those already in the band", () => {
    const plan = assignmentPlan(entries, new Set(entries.map((e) => e.key)), "b-a");
    expect(plan).toEqual([
      { routeId: "r1", routeName: "Route A", changes: [{ stopId: "s1", bandId: "b-a" }] },
      { routeId: "r2", routeName: "Route B", changes: [{ stopId: "s3", bandId: "b-a" }] },
    ]);
    expect(assignmentPlan(entries, new Set(), "b-a")).toEqual([]);
  });

  it("takes stops out of their band with null", () => {
    expect(assignmentPlan(entries, new Set([entries[1]!.key]), null)).toEqual([{ routeId: "r1", routeName: "Route A", changes: [{ stopId: "s2", bandId: null }] }]);
  });

  it("selects and clears a whole group", () => {
    const group = { stops: entries.slice(0, 2) };
    const on = toggleGroup(new Set(["other"]), group, true);
    expect([...on].sort()).toEqual([entries[0]!.key, entries[1]!.key, "other"].sort());
    expect([...toggleGroup(on, group, false)]).toEqual(["other"]);
  });

  it("says what was saved and names a route that failed with the server's reason", () => {
    expect(assignmentMessage([{ routeName: "Route A", count: 2, error: null }, { routeName: "Route B", count: 1, error: null }], "Zone A"))
      .toEqual({ tone: "ok", text: "3 stops put in Zone A." });
    expect(assignmentMessage([{ routeName: "Route A", count: 1, error: null }], null)).toEqual({ tone: "ok", text: "1 stop taken out of their band." });
    expect(assignmentMessage([{ routeName: "Route A", count: 2, error: null }, { routeName: "Route B", count: 1, error: "The fare band is switched off." }], "Zone A"))
      .toEqual({ tone: "error", text: "2 stops put in Zone A. Not saved: Route B: The fare band is switched off." });
    expect(assignmentMessage([{ routeName: "Route B", count: 1, error: "A stop is not on this route." }], "Zone A"))
      .toEqual({ tone: "error", text: "Not saved: Route B: A stop is not on this route." });
    expect(assignmentMessage([], "Zone A")).toEqual({ tone: "ok", text: "Nothing to change: the stops are already there." });
  });
});

describe("the next step for a rider who cannot be priced", () => {
  it("has one for each of the server's transport codes, and none for any other", () => {
    for (const code of ["transport_rider_no_stop", "transport_stop_no_band", "transport_band_inactive", "transport_no_one_way_price"]) {
      expect(transportProblemHint(code)).toEqual(expect.stringContaining("."));
    }
    expect(transportProblemHint("something_else")).toBeNull();
  });
});

describe("a band on one stop in the Fleet editor", () => {
  const bands = [band({ id: "b-a" }), band({ id: "b-b", name: "Zone B", two_way_minor: 800000, one_way_minor: null }), band({ id: "b-off", name: "Zone Old", active: false })];

  it("offers no band, then each switched-on band with its prices, cheapest first", () => {
    expect(bandPickerOptions(bands, "", money)).toEqual([
      { value: "", label: "No band (riders here cannot be billed transport)" },
      { value: "b-a", label: "Zone A: Two way KES 5,000 · One way KES 3,000" },
      { value: "b-b", label: "Zone B: Two way KES 8,000 · no one-way price" },
    ]);
  });

  it("keeps the stop's own band in the list when it has been switched off, marked", () => {
    expect(bandPickerOptions(bands, "b-off", money).map((o) => o.label)).toContain("Zone Old (switched off): Two way KES 5,000 · One way KES 3,000");
  });

  it("sends a band only when the person changed it: left out keeps it, null clears it", () => {
    expect(bandToSend({ band: "b-a", was: "b-a" })).toBeUndefined();
    expect(bandToSend({ band: "", was: "" })).toBeUndefined();
    expect(bandToSend({ band: "b-b", was: "b-a" })).toBe("b-b");
    expect(bandToSend({ band: "b-b", was: "" })).toBe("b-b");
    expect(bandToSend({ band: "", was: "b-a" })).toBeNull();
  });
});
