import { describe, expect, it } from "vitest";
import type { ApiFareBand, ApiTransportStop } from "@figbloom/shared";
import { TRIP_OPTIONS, riderChange, riderWarning, ridersFromDetail, stopChoices } from "./RiderTripsView";

const stop = (id: string, sequence: number, fare_band_id: string | null, name = `Stop ${id}`): ApiTransportStop => ({
  id, tenant_id: "t", route_id: "r", name, sequence, lat: null, lng: null, fare_band_id,
});
const band = (over: Partial<ApiFareBand> = {}): ApiFareBand => ({
  id: "b1", name: "Zone A", areas: "", two_way_minor: 500000, one_way_minor: 300000, active: true, stop_count: 1, term_prices: [], created_at: "2026-01-01T00:00:00Z", updated_at: "2026-01-01T00:00:00Z", ...over,
});

describe("the riders of a route", () => {
  it("reads the API's rows by name, with the trip, defaulting to two way", () => {
    const riders = ridersFromDetail([
      { learner_id: "l2", full_name: "Brian Kamau", admission_no: "A-2", stop_id: "s1", trip: "one_way", home_lat: 1 },
      { learner_id: "l1", full_name: "amina Otieno", admission_no: "A-1", stop_id: null, trip: "two_way" },
      { learner_id: "l3", full_name: "Cheri", stop_id: "s2" },
      { full_name: "No id" },
    ]);
    expect(riders).toEqual([
      { learnerId: "l1", name: "amina Otieno", admissionNo: "A-1", stopId: null, trip: "two_way" },
      { learnerId: "l2", name: "Brian Kamau", admissionNo: "A-2", stopId: "s1", trip: "one_way" },
      { learnerId: "l3", name: "Cheri", admissionNo: "", stopId: "s2", trip: "two_way" },
    ]);
  });

  it("offers two way and one way", () => {
    expect(TRIP_OPTIONS.map((o) => o.label)).toEqual(["Two way", "One way"]);
  });
});

describe("a rider's stop picker", () => {
  const stops = [stop("s2", 2, null, "Kilimani"), stop("s1", 1, "b1", "School gate")];
  it("lists the stops in order with their band, and says when a stop has none", () => {
    expect(stopChoices(stops, [band()])).toEqual([
      { value: "", label: "No stop" },
      { value: "s1", label: "1. School gate · Zone A" },
      { value: "s2", label: "2. Kilimani · no band" },
    ]);
  });

  it("does not claim a stop has no band when the bands could not be read", () => {
    expect(stopChoices(stops, null)[1]!.label).toBe("1. School gate · a fare band");
  });
});

describe("why a rider cannot be billed", () => {
  const stops = [stop("s1", 1, "b1"), stop("s2", 2, null), stop("s3", 3, "b-off"), stop("s4", 4, "b-none")];
  const bands = [band(), band({ id: "b-off", active: false }), band({ id: "b-none", one_way_minor: null })];

  it("names a rider with no stop, a stop with no band, a switched-off band and a band with no one-way price", () => {
    expect(riderWarning({ stopId: null, trip: "two_way" }, stops, bands)).toMatch(/^No stop/);
    expect(riderWarning({ stopId: "s2", trip: "two_way" }, stops, bands)).toMatch(/no fare band/);
    expect(riderWarning({ stopId: "s3", trip: "two_way" }, stops, bands)).toMatch(/switched off/);
    expect(riderWarning({ stopId: "s4", trip: "one_way" }, stops, bands)).toMatch(/no one-way price/);
  });

  it("says nothing for a rider who can be priced, and a two-way rider is fine on a band with no one-way price", () => {
    expect(riderWarning({ stopId: "s1", trip: "one_way" }, stops, bands)).toBeNull();
    expect(riderWarning({ stopId: "s4", trip: "two_way" }, stops, bands)).toBeNull();
  });

  it("only states what it can see when the bands could not be read", () => {
    expect(riderWarning({ stopId: "s4", trip: "one_way" }, stops, null)).toBeNull();
    expect(riderWarning({ stopId: "s2", trip: "two_way" }, stops, null)).toMatch(/no fare band/);
  });
});

describe("changing a rider", () => {
  const row = { learnerId: "l1", stopId: "s1", trip: "two_way" as const };
  it("sends the stop and the trip together, the one not changed as it is", () => {
    expect(riderChange(row, { trip: "one_way" })).toEqual({ learnerId: "l1", stopId: "s1", trip: "one_way" });
    expect(riderChange(row, { stopId: "s2" })).toEqual({ learnerId: "l1", stopId: "s2", trip: "two_way" });
    expect(riderChange(row, { stopId: null })).toEqual({ learnerId: "l1", stopId: null, trip: "two_way" });
  });
});
