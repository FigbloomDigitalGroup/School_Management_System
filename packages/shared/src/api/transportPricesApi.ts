import { apiClient } from "./client";
import { API_PAGE_LIMIT, listAllPages } from "./paging";
import type { components } from "./schema";

/**
 * Transport prices on apps/api (docs/handoffs/FEE-STRUCTURE-DESIGN.md, slice 2): the school's fare bands (the price list), a stop's band, a
 * rider's trip (two way or one way) and the transport report. A transport FEE itself is made with `apiCreateFee({ source: "transport" })`
 * in feesApi.ts. Like the fee-structure functions there, money is in cents (`*Cents` in, the API's `*_minor` out) and answers are the API's
 * own shapes, because the Transport prices screen shows them as the API describes them. A permission refusal is thrown as the client's
 * ApiError, as everywhere else. Fare bands are money: reading or changing them needs the Fees area, not just the transport permission.
 */

export type ApiFareBand = components["schemas"]["FinanceFareBand"];
/** What one term charges instead of the band's usual price; a price that is `null` is the usual price for that way of travelling. */
export type ApiBandTermPrice = ApiFareBand["term_prices"][number];
export type ApiTransportReport = components["schemas"]["FinanceTransportReport"];
/** A route's stop as the API answers it, with the fare band it is in (`null` until one is chosen). */
export type ApiTransportStop = components["schemas"]["RouteStop"];
export type ApiRiderAssignment = components["schemas"]["LearnerTransport"];
export type RiderTrip = ApiRiderAssignment["trip"];

function tenantIdOrThrow(tenantId?: string): string {
  const id = tenantId ?? apiClient().activeTenant();
  if (!id) throw new Error("No active school selected.");
  return id;
}

// ---------------------------------------------------------------- fare bands (finance)

/** The school's fare bands, cheapest first, with how many active stops are in each (the active ones, unless `active` says otherwise: false = switched off only). */
export async function apiListFareBands(tenantId?: string, active: boolean = true): Promise<ApiFareBand[]> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await apiClient().get("/v1/tenants/{tenantId}/finance/transport/fare-bands", { path: { tenantId: tid }, query: { active }, tenantId: tid });
  return r.fare_bands;
}

/** One term's prices on a band, in cents: the WHOLE state of that term (a price left out or `null` is the usual price; both empty goes back to the usual prices). */
export interface BandTermPrice {
  termId: string;
  twoWayCents?: number | null;
  oneWayCents?: number | null;
}

export interface NewFareBand {
  name: string;
  /** The areas the band covers, as the fee sheet lists them (reference only). */
  areas?: string;
  /** The usual price of one unit (a term, or a month for a per-month fee) for a rider who takes the bus both ways. Whole shillings, in cents. */
  twoWayCents: number;
  /** The usual price of one unit for a one-way rider; left out, the band has no one-way price and a one-way rider on it cannot be billed. */
  oneWayCents?: number | null;
  /** The terms that charge a different price than the usual one; the usual price applies to every term not named here (and, on a change, a term not named is left as it is). */
  termPrices?: BandTermPrice[];
}

const termPricesBody = (termPrices: BandTermPrice[]) => ({
  term_prices: termPrices.map((p) => ({
    term_id: p.termId,
    ...(p.twoWayCents === undefined ? {} : { two_way_minor: p.twoWayCents }),
    ...(p.oneWayCents === undefined ? {} : { one_way_minor: p.oneWayCents }),
  })),
});

export async function apiCreateFareBand(input: NewFareBand, tenantId?: string): Promise<ApiFareBand> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await apiClient().post("/v1/tenants/{tenantId}/finance/transport/fare-bands", {
    path: { tenantId: tid },
    body: {
      name: input.name.trim(),
      two_way_minor: input.twoWayCents,
      ...(input.areas === undefined ? {} : { areas: input.areas }),
      ...(input.oneWayCents === undefined ? {} : { one_way_minor: input.oneWayCents }),
      ...(input.termPrices === undefined || input.termPrices.length === 0 ? {} : termPricesBody(input.termPrices)),
    },
    tenantId: tid,
  });
  return r.fare_band;
}

/**
 * Changes a band: any of its fields. `oneWayCents: null` removes the one-way price; `active: false` switches the band off (a band that stops
 * use is never removed). `termPrices` sets or clears the price of single terms: each entry is the whole state of that term, both prices empty
 * goes back to the usual prices, and a term not named is left as it is. A new price applies to the next billing run; invoices already written
 * are not touched.
 */
export async function apiUpdateFareBand(id: string, change: Partial<NewFareBand> & { active?: boolean }, tenantId?: string): Promise<ApiFareBand> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await apiClient().patch("/v1/tenants/{tenantId}/finance/transport/fare-bands/{bandId}", {
    path: { tenantId: tid, bandId: id },
    body: {
      ...(change.name === undefined ? {} : { name: change.name.trim() }),
      ...(change.areas === undefined ? {} : { areas: change.areas }),
      ...(change.twoWayCents === undefined ? {} : { two_way_minor: change.twoWayCents }),
      ...(change.oneWayCents === undefined ? {} : { one_way_minor: change.oneWayCents }),
      ...(change.active === undefined ? {} : { active: change.active }),
      ...(change.termPrices === undefined || change.termPrices.length === 0 ? {} : termPricesBody(change.termPrices)),
    },
    tenantId: tid,
  });
  return r.fare_band;
}

// ---------------------------------------------------------------- a stop's band and a rider's trip (transport)

/** Every active stop of a route in order, with its band, including stops with no position (fleetApi's `apiListRouteStops` leaves those out: it draws maps). */
export async function apiListStopsWithBands(routeId: string, tenantId?: string): Promise<ApiTransportStop[]> {
  const tid = tenantIdOrThrow(tenantId);
  const all = await listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/transport-routes/{routeId}/stops", {
      path: { tenantId: tid, routeId },
      query: { limit: API_PAGE_LIMIT, cursor },
      tenantId: tid,
    });
    return { items: r.stops, page: r.page };
  });
  return all.sort((a, b) => a.sequence - b.sequence);
}

/**
 * Puts stops of one route in a fare band (`bandId: null` takes a stop out of its band), in one call. The API's stop editor replaces a route's
 * whole list, so this reads every stop first and sends them all back unchanged (order, names, positions), with the band changed on the ones
 * named and left out on the rest, which the API reads as "keeps its band". A stop that is not on the route is refused before anything is
 * sent. Needs the transport permission to write; the band must be a switched-on band of the school. Gives the route's stops as they are now.
 */
export async function apiAssignStopsToBand(
  routeId: string,
  changes: ReadonlyArray<{ stopId: string; bandId: string | null }>,
  tenantId?: string,
): Promise<ApiTransportStop[]> {
  const tid = tenantIdOrThrow(tenantId);
  const stops = await apiListStopsWithBands(routeId, tid);
  const bandOf = new Map(changes.map((c) => [c.stopId, c.bandId]));
  const known = new Set(stops.map((s) => s.id));
  const missing = changes.filter((c) => !known.has(c.stopId));
  if (missing.length > 0) throw new Error(`${missing.length === 1 ? "A stop is" : `${missing.length} stops are`} not on this route.`);
  if (changes.length === 0) return stops;
  const r = await apiClient().put("/v1/tenants/{tenantId}/transport-routes/{routeId}/stops", {
    path: { tenantId: tid, routeId },
    body: {
      stops: stops.map((s) => ({
        id: s.id,
        name: s.name,
        lat: s.lat,
        lng: s.lng,
        ...(bandOf.has(s.id) ? { fare_band_id: bandOf.get(s.id) ?? null } : {}),
      })),
    },
    tenantId: tid,
  });
  return r.stops as unknown as ApiTransportStop[];
}

/**
 * Sets how a rider takes the bus: both ways or one way. The API's assignment call names the route and stop too, so give the rider's current
 * ones (`stopId: null` for a rider with no stop); a one-way rider is billed the band's one-way price, or not billed at all (the run refuses and
 * names them) when the band has none. Needs the transport permission to write.
 */
export async function apiSetRiderTrip(input: { learnerId: string; routeId: string; stopId: string | null; trip: RiderTrip }, tenantId?: string): Promise<ApiRiderAssignment> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await apiClient().put("/v1/tenants/{tenantId}/learner-transport", {
    path: { tenantId: tid },
    body: { learner_id: input.learnerId, route_id: input.routeId, stop_id: input.stopId, trip: input.trip },
    tenantId: tid,
  });
  return r.assignment;
}

/**
 * The bus one learner rides now (route, stop and trip, by id), or `null` when they do not ride. A learner of another school is "not found"
 * (an ApiError, never `null`). Needs the transport permission to read: a caller without it gets the client's 403 ApiError, which is not "no bus".
 */
export async function apiFetchLearnerTransport(learnerId: string, tenantId?: string): Promise<ApiRiderAssignment | null> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await apiClient().get("/v1/tenants/{tenantId}/learner-transport/{learnerId}", { path: { tenantId: tid, learnerId }, tenantId: tid });
  return r.assignment;
}

/**
 * Takes a learner off the bus: their route, stop and trip are removed (an invoice already written is not touched). Safe to repeat: a learner who
 * is not on a bus is answered like one who was. Put them back with `apiSetRiderTrip` or `assignStudentToRoute`; the trip then starts at two way.
 * Needs the transport permission to write.
 */
export async function apiUnassignLearnerTransport(learnerId: string, tenantId?: string): Promise<void> {
  const tid = tenantIdOrThrow(tenantId);
  await apiClient().delete("/v1/tenants/{tenantId}/learner-transport/{learnerId}", { path: { tenantId: tid, learnerId }, tenantId: tid });
}

// ---------------------------------------------------------------- the report

/**
 * What a term BILLED for transport, per route and fare band, and the riders with no price. It is billed, not paid: a payment settles an
 * invoice, not a line, so the only paid information is the status of the whole invoice of each learner billed for transport (paid, part paid,
 * unpaid, overdue). A billed learner is placed under the route and band they are in now; a learner billed who no longer rides is under a null
 * route. `unpriced_riders` holds at most the first 500 (`unpriced_count` is how many there are).
 */
export async function apiFetchTransportReport(termId: string, tenantId?: string): Promise<ApiTransportReport> {
  const tid = tenantIdOrThrow(tenantId);
  const r = await apiClient().get("/v1/tenants/{tenantId}/finance/reports/transport", { path: { tenantId: tid }, query: { term_id: termId }, tenantId: tid });
  return r.transport_report;
}
