import type { ApiFareBand, ApiTransportStop, RiderTrip } from "@figbloom/shared";

/**
 * The logic of the route riders list on the API build (RouteRiderTrips.tsx), free of React so it can be tested on its own: the riders as the
 * API answers them (`GET .../riders-detail`, whose rows are not typed in the schema), the choices of a rider's stop and trip, and the plain
 * facts that stop a rider being billed transport. The server prices every rider and refuses a bill it cannot price; the facts here are only
 * shown beside a rider so the office can fix them early, and the Transport report lists the riders the server could not price.
 */

export interface RiderRow {
  learnerId: string;
  name: string;
  admissionNo: string;
  stopId: string | null;
  trip: RiderTrip;
}

export const TRIP_OPTIONS: { value: RiderTrip; label: string }[] = [
  { value: "two_way", label: "Two way" },
  { value: "one_way", label: "One way" },
];

const text = (v: unknown): string | null => (typeof v === "string" && v !== "" ? v : null);

/** The riders of a route by name. A row with no learner id is dropped; a trip that is not "one_way" is read as two way, the API's default. */
export function ridersFromDetail(raw: ReadonlyArray<Record<string, unknown>>): RiderRow[] {
  return raw
    .flatMap((r): RiderRow[] => {
      const learnerId = text(r.learner_id);
      if (learnerId === null) return [];
      return [{ learnerId, name: text(r.full_name) ?? "Learner", admissionNo: text(r.admission_no) ?? "", stopId: text(r.stop_id), trip: r.trip === "one_way" ? "one_way" : "two_way" }];
    })
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.learnerId.localeCompare(b.learnerId));
}

/** A rider's stop picker: no stop, then each stop in order with the band it is in (the band is unknown, not "none", when the bands could not be read). */
export function stopChoices(stops: readonly ApiTransportStop[], bands: readonly Pick<ApiFareBand, "id" | "name">[] | null): { value: string; label: string }[] {
  const bandName = (s: ApiTransportStop) => {
    if (s.fare_band_id === null) return "no band";
    return bands?.find((b) => b.id === s.fare_band_id)?.name ?? "a fare band";
  };
  return [
    { value: "", label: "No stop" },
    ...[...stops].sort((a, b) => a.sequence - b.sequence).map((s) => ({ value: s.id, label: `${s.sequence}. ${s.name} · ${bandName(s)}` })),
  ];
}

/**
 * Why this rider cannot be billed transport, in the facts the lists show (no stop, a stop with no band, a band that is switched off, a band
 * with no one-way price for a one-way rider), or null. The band facts need the bands, which only people with the Fees right can read.
 */
export function riderWarning(
  row: Pick<RiderRow, "stopId" | "trip">,
  stops: readonly ApiTransportStop[],
  bands: readonly Pick<ApiFareBand, "id" | "active" | "one_way_minor">[] | null,
): string | null {
  if (row.stopId === null) return "No stop: cannot be billed transport.";
  const stop = stops.find((s) => s.id === row.stopId);
  if (!stop) return null;
  if (stop.fare_band_id === null) return "This stop has no fare band: cannot be billed transport.";
  const band = bands?.find((b) => b.id === stop.fare_band_id);
  if (!band) return null;
  if (!band.active) return "This stop's fare band is switched off: cannot be billed transport.";
  if (row.trip === "one_way" && band.one_way_minor === null) return "This stop's fare band has no one-way price: a one-way rider cannot be billed.";
  return null;
}

/** What to send when a rider's stop or trip is changed: the API's assignment call names both, so the one not changed travels as it is. */
export function riderChange(row: Pick<RiderRow, "learnerId" | "stopId" | "trip">, change: { stopId?: string | null; trip?: RiderTrip }): { learnerId: string; stopId: string | null; trip: RiderTrip } {
  return { learnerId: row.learnerId, stopId: change.stopId === undefined ? row.stopId : change.stopId, trip: change.trip ?? row.trip };
}
