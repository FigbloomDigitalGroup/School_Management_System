import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend, resetBackend } from "../backend";
import { BASE, createFakeApi, type FakeApi, type FakeReply, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { isApiError } from "./errors";
import { apiCreateFee, apiUpdateFee } from "./feesApi";
import {
  apiAssignStopsToBand, apiCreateFareBand, apiFetchTransportReport, apiListFareBands, apiListStopsWithBands, apiSetRiderTrip, apiUpdateFareBand,
} from "./transportPricesApi";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const TERM = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const BAND = "70000001-1111-4111-8111-111111111111";
const BAND2 = "70000002-1111-4111-8111-111111111111";
const R1 = "a1111111-1111-4111-8111-111111111111";
const S1 = "b1111111-1111-4111-8111-111111111111";
const S2 = "b2222222-2222-4222-8222-222222222222";
const S3 = "b3333333-3333-4333-8333-333333333333";
const L1 = "51111111-1111-4111-8111-111111111111";

const P = `/v1/tenants/${T}`;
const F = `${P}/finance`;
const stamp = { created_at: "2026-12-01T08:00:00Z", updated_at: "2026-12-01T08:00:00Z" };
const page = (next: string | null = null) => ({ limit: 200, next_cursor: next });
const list = (key: string, items: unknown[], next: string | null = null): FakeReply => ({ body: { [key]: items, page: page(next) } });
const refused = (code: string, status: number, message = "no") => ({ status, body: { error: { code, message } } });
const bandRow = (o: Record<string, unknown> = {}) => ({
  id: BAND, name: "Zone A", areas: "Kasarani, Roysambu", two_way_minor: 350_000, one_way_minor: 200_000, active: true, stop_count: 2, ...stamp, ...o,
});
const stopRow = (o: Record<string, unknown> = {}) => ({ id: S1, tenant_id: T, route_id: R1, name: "Kahawa", sequence: 1, lat: -1.18, lng: 36.93, fare_band_id: null, ...o });

let api: FakeApi;

function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: "u1" }));
  setApiActiveTenant(T);
  return api;
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetApiClient();
  resetBackend();
});

describe("fare bands on the API", () => {
  it("lists the active bands by default (or the switched-off ones), and returns the inner list", async () => {
    boot({ [`GET ${F}/transport/fare-bands`]: { body: { fare_bands: [bandRow()] } } });
    expect((await apiListFareBands()).map((b) => [b.name, b.two_way_minor, b.one_way_minor, b.stop_count])).toEqual([["Zone A", 350_000, 200_000, 2]]);
    await apiListFareBands(T, false);
    expect(api.callsTo(`GET ${F}/transport/fare-bands`).map((c) => c.query.get("active"))).toEqual(["true", "false"]);
  });

  it("creates a band in cents, trimming the name and sending only what was given", async () => {
    boot({ [`POST ${F}/transport/fare-bands`]: { status: 201, body: { fare_band: bandRow() } } });
    expect((await apiCreateFareBand({ name: " Zone A ", areas: "Kasarani", twoWayCents: 350_000, oneWayCents: 200_000 })).id).toBe(BAND);
    await apiCreateFareBand({ name: "Zone B", twoWayCents: 500_000 });
    await apiCreateFareBand({ name: "Zone C", twoWayCents: 600_000, oneWayCents: null });
    expect(api.callsTo(`POST ${F}/transport/fare-bands`).map((c) => c.body)).toEqual([
      { name: "Zone A", two_way_minor: 350_000, areas: "Kasarani", one_way_minor: 200_000 },
      { name: "Zone B", two_way_minor: 500_000 },
      { name: "Zone C", two_way_minor: 600_000, one_way_minor: null },
    ]);
  });

  it("sends the price a term charges in cents, as the whole state of that term, on create and on change", async () => {
    boot({
      [`POST ${F}/transport/fare-bands`]: { status: 201, body: { fare_band: bandRow() } },
      [`PATCH ${F}/transport/fare-bands/${BAND}`]: { body: { fare_band: bandRow() } },
    });
    await apiCreateFareBand({ name: "Zone A", twoWayCents: 350_000, termPrices: [{ termId: TERM, twoWayCents: 380_000 }] });
    await apiCreateFareBand({ name: "Zone B", twoWayCents: 350_000, termPrices: [] }); // nothing to send: left out
    await apiUpdateFareBand(BAND, { termPrices: [{ termId: TERM, twoWayCents: 380_000, oneWayCents: null }, { termId: BAND2, twoWayCents: null, oneWayCents: null }, { termId: R1 }] });
    await apiUpdateFareBand(BAND, { termPrices: [] });
    expect(api.callsTo(`POST ${F}/transport/fare-bands`).map((c) => c.body)).toEqual([
      { name: "Zone A", two_way_minor: 350_000, term_prices: [{ term_id: TERM, two_way_minor: 380_000 }] },
      { name: "Zone B", two_way_minor: 350_000 },
    ]);
    expect(api.callsTo(`PATCH ${F}/transport/fare-bands/${BAND}`).map((c) => c.body)).toEqual([
      { term_prices: [{ term_id: TERM, two_way_minor: 380_000, one_way_minor: null }, { term_id: BAND2, two_way_minor: null, one_way_minor: null }, { term_id: R1 }] },
      {},
    ]);
  });

  it("changes a band: any field, a null one-way price removes it, and a switch-off is an update", async () => {
    boot({ [`PATCH ${F}/transport/fare-bands/${BAND}`]: { body: { fare_band: bandRow({ active: false }) } } });
    expect((await apiUpdateFareBand(BAND, { active: false })).active).toBe(false);
    await apiUpdateFareBand(BAND, { name: " Zone A1 ", areas: "", twoWayCents: 360_000, oneWayCents: null });
    expect(api.callsTo(`PATCH ${F}/transport/fare-bands/${BAND}`).map((c) => c.body)).toEqual([
      { active: false },
      { name: "Zone A1", areas: "", two_way_minor: 360_000, one_way_minor: null },
    ]);
  });

  it("throws the API's refusal as it is: bands are money, so the Fees area is needed", async () => {
    boot({
      [`GET ${F}/transport/fare-bands`]: refused("forbidden", 403, "You need the Fees area"),
      [`POST ${F}/transport/fare-bands`]: refused("conflict", 409, "A fare band with that name already exists"),
    });
    await expect(apiListFareBands()).rejects.toSatisfy((e) => isApiError(e) && e.code === "forbidden" && e.status === 403);
    await expect(apiCreateFareBand({ name: "Zone A", twoWayCents: 100 })).rejects.toMatchObject({ code: "conflict" });
    setApiActiveTenant(null);
    await expect(apiListFareBands()).rejects.toThrow("No active school selected.");
  });
});

describe("a stop's band and a rider's trip", () => {
  it("lists every stop of a route in order, including one with no position", async () => {
    boot({
      [`GET ${P}/transport-routes/${R1}/stops`]: list("stops", [
        stopRow({ id: S2, name: "Roysambu", sequence: 2, fare_band_id: BAND }),
        stopRow({ id: S3, name: "Stage", sequence: 3, lat: null, lng: null }),
        stopRow(),
      ]),
    });
    expect((await apiListStopsWithBands(R1)).map((s) => [s.name, s.sequence, s.fare_band_id, s.lat])).toEqual([
      ["Kahawa", 1, null, -1.18],
      ["Roysambu", 2, BAND, -1.18],
      ["Stage", 3, null, null],
    ]);
    expect(api.callsTo(`GET ${P}/transport-routes/${R1}/stops`)[0]!.query.get("limit")).toBe("200");
  });

  it("puts stops in a band with one PUT of the whole list, changing only the named ones, and takes a stop out of its band with null", async () => {
    boot({
      [`GET ${P}/transport-routes/${R1}/stops`]: list("stops", [
        stopRow(),
        stopRow({ id: S2, name: "Roysambu", sequence: 2, fare_band_id: BAND }),
        stopRow({ id: S3, name: "Stage", sequence: 3, lat: null, lng: null }),
      ]),
      [`PUT ${P}/transport-routes/${R1}/stops`]: { body: { stops: [stopRow({ fare_band_id: BAND2 })] } },
    });
    const done = await apiAssignStopsToBand(R1, [{ stopId: S1, bandId: BAND2 }, { stopId: S2, bandId: null }]);
    expect(done[0]!.fare_band_id).toBe(BAND2);
    expect(api.callsTo(`PUT ${P}/transport-routes/${R1}/stops`)[0]!.body).toEqual({
      stops: [
        { id: S1, name: "Kahawa", lat: -1.18, lng: 36.93, fare_band_id: BAND2 },
        { id: S2, name: "Roysambu", lat: -1.18, lng: 36.93, fare_band_id: null },
        { id: S3, name: "Stage", lat: null, lng: null }, // not named: no fare_band_id, which the API reads as "keeps its band"
      ],
    });
  });

  it("refuses a stop that is not on the route before sending anything, and sends nothing for no change", async () => {
    boot({
      [`GET ${P}/transport-routes/${R1}/stops`]: list("stops", [stopRow()]),
      [`PUT ${P}/transport-routes/${R1}/stops`]: { body: { stops: [] } },
    });
    await expect(apiAssignStopsToBand(R1, [{ stopId: S3, bandId: BAND }])).rejects.toThrow("A stop is not on this route.");
    await expect(apiAssignStopsToBand(R1, [{ stopId: S3, bandId: BAND }, { stopId: S2, bandId: BAND }])).rejects.toThrow("2 stops are not on this route.");
    expect((await apiAssignStopsToBand(R1, [])).map((s) => s.id)).toEqual([S1]);
    expect(api.callsTo(`PUT ${P}/transport-routes/${R1}/stops`)).toHaveLength(0);
  });

  it("sets a rider's trip with the rider's route and stop, and passes a stop of null as it is", async () => {
    const assignment = { id: "c1", tenant_id: T, learner_id: L1, route_id: R1, stop_id: S1, trip: "one_way" };
    boot({ [`PUT ${P}/learner-transport`]: { body: { assignment } } });
    expect(await apiSetRiderTrip({ learnerId: L1, routeId: R1, stopId: S1, trip: "one_way" })).toEqual(assignment);
    await apiSetRiderTrip({ learnerId: L1, routeId: R1, stopId: null, trip: "two_way" });
    expect(api.callsTo(`PUT ${P}/learner-transport`).map((c) => c.body)).toEqual([
      { learner_id: L1, route_id: R1, stop_id: S1, trip: "one_way" },
      { learner_id: L1, route_id: R1, stop_id: null, trip: "two_way" },
    ]);
  });

  it("is refused for someone without the transport permission, as the API's own error", async () => {
    boot({ [`PUT ${P}/transport-routes/${R1}/stops`]: refused("forbidden", 403), [`GET ${P}/transport-routes/${R1}/stops`]: list("stops", [stopRow()]) });
    await expect(apiAssignStopsToBand(R1, [{ stopId: S1, bandId: BAND }])).rejects.toMatchObject({ code: "forbidden", status: 403 });
  });
});

describe("the transport report", () => {
  it("reads the term's report for the active school and returns the inner object", async () => {
    const figures = { riders: 3, billed_learners: 2, billed_minor: 550_000, invoices: { paid: 1, part_paid: 1, unpaid: 0, overdue: 0 } };
    const report = {
      term_id: TERM,
      academic_year_id: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
      totals: figures,
      by_route_band: [{ route_id: R1, route_name: "Route A", band_id: BAND, band_name: "Zone A", ...figures }],
      by_route: [{ route_id: R1, route_name: "Route A", ...figures }],
      by_band: [{ band_id: BAND, band_name: "Zone A", ...figures }],
      unpriced_count: 0,
      unpriced_riders: [],
    };
    boot({ [`GET ${F}/reports/transport`]: { body: { transport_report: report } } });
    expect(await apiFetchTransportReport(TERM)).toEqual(report);
    expect(api.callsTo(`GET ${F}/reports/transport`)[0]!.query.get("term_id")).toBe(TERM);
  });

  it("throws the API's refusal as it is", async () => {
    boot({ [`GET ${F}/reports/transport`]: refused("forbidden", 403, "You need the Fees area") });
    await expect(apiFetchTransportReport(TERM)).rejects.toSatisfy((e) => isApiError(e) && e.code === "forbidden");
  });
});

describe("a transport fee through the fee client", () => {
  const FEE = "60000001-1111-4111-8111-111111111111";
  const TERM2 = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbb2";
  const fee = (o: Record<string, unknown> = {}) => ({
    id: FEE, name: "Bus", category_id: null, category_name: null, category_order: 0, frequency: "term", new_learners_only: false, optional: false, source: "transport",
    unit_period: "month", unit_count: 3, applies_to: "all", form_level: null, active: true, archived_at: null, choices_count: 0, items: [], ...stamp, ...o,
  });

  it("creates a transport fee billed per month with its unit count, reads the source and unit back, and cannot change the source", async () => {
    boot({
      [`POST ${F}/fees`]: { status: 201, body: { fee: fee() } },
      [`PATCH ${F}/fees/${FEE}`]: { body: { fee: fee({ unit_count: 4 }) } },
    });
    const made = await apiCreateFee({
      name: " Bus ", source: "transport", unitPeriod: "month", unitCount: 3, appliesTo: "all", amounts: [{ termId: TERM, amountCents: 0 }, { termId: TERM2, amountCents: 0 }],
    });
    expect([made.source, made.unit_period, made.unit_count]).toEqual(["transport", "month", 3]);
    await apiCreateFee({ name: "Diary", appliesTo: "all", amounts: [] });
    expect(api.callsTo(`POST ${F}/fees`).map((c) => c.body)).toEqual([
      { name: "Bus", source: "transport", unit_period: "month", unit_count: 3, applies_to: "all", amounts: [{ term_id: TERM, amount_minor: 0 }, { term_id: TERM2, amount_minor: 0 }] },
      { name: "Diary", applies_to: "all", amounts: [] },
    ]);
    expect((await apiUpdateFee(FEE, { unitCount: 4 })).unit_count).toBe(4);
    await apiUpdateFee(FEE, { unitPeriod: "term", unitCount: 1, name: "Bus fee" });
    expect(api.callsTo(`PATCH ${F}/fees/${FEE}`).map((c) => c.body)).toEqual([{ unit_count: 4 }, { name: "Bus fee", unit_period: "term", unit_count: 1 }]);
  });
});
