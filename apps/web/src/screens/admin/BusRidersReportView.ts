import type { ReportColumn, ReportGroup, ReportSpec } from "../../lib/reportOutput";
import { TRIP_OPTIONS, type RiderRow } from "../../components/fleet/RiderTripsView";

/**
 * Bus riders: who rides each route and where they get on, one route to a printed page. It is the roster a driver or a transport officer works
 * from, so it lists the learners on each route in stop order (the route's own order: stop 1 is the school end) with the facts that identify
 * them (admission number, name, class) and how they travel (both ways or one way). It says nothing about money (the Transport report is the
 * billing one) and nothing about where a learner lives: only the stop. Pure, so it is tested without a browser (BusRidersReportView.test.ts); the
 * page (BusRidersReport.tsx) loads each route's riders and stops and hands them here.
 */

export interface BusReportRoute { id: string; name: string }
export interface BusReportStop { id: string; name: string; sequence: number }

/** One route with its stops (any order) and the learners on it now. */
export interface BusRouteRiders {
  route: BusReportRoute;
  stops: readonly BusReportStop[];
  riders: readonly Pick<RiderRow, "learnerId" | "name" | "admissionNo" | "stopId" | "trip">[];
}

export interface BusRiderRow {
  /** "2. Kahawa", or NO_STOP. */
  stop: string;
  admissionNo: string;
  name: string;
  /** The learner's class, "No class" when they have none, "" when classes could not be read. */
  className: string;
  /** "Two way" or "One way". */
  trip: string;
}

/** The route picker's choice besides a route: every route, one to a page. */
export const ALL_ROUTES = "all";
/** What a rider with no stop yet shows in the Stop column. */
export const NO_STOP = "No stop yet";
/** A rider whose stop is not one of the route's stops (the stop was removed after they were put on it). */
export const UNKNOWN_STOP = "Stop not on this route";
export const NO_CLASS = "No class";

const tripLabel = (trip: BusRouteRiders["riders"][number]["trip"]): string => TRIP_OPTIONS.find((o) => o.value === trip)?.label ?? "Two way";

/** "12 riders" / "1 rider". */
export const ridersText = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "rider" : "riders"}`;

/** "10 two way · 2 one way" (a kind with no riders is left out). */
export function tripCountText(rows: readonly Pick<BusRiderRow, "trip">[]): string {
  const two = rows.filter((r) => r.trip === "Two way").length;
  const one = rows.length - two;
  return [two > 0 ? `${two} two way` : "", one > 0 ? `${one} one way` : ""].filter((t) => t !== "").join(" · ");
}

/** Route names in reading order, numbers as numbers ("Route 2" before "Route 10"). */
export const compareRoutes = (a: BusReportRoute, b: BusReportRoute): number =>
  a.name.trim().toLowerCase().localeCompare(b.name.trim().toLowerCase(), undefined, { numeric: true }) || a.id.localeCompare(b.id);

/** Each learner's class by id, for the Class column: "No class" for a learner with none. Null when the classes could not be read (no column then). */
export function classNameMap(
  classes: readonly { id: string; name: string }[] | null,
  learners: readonly { id: string; class_id: string | null }[] | null,
): ReadonlyMap<string, string> | null {
  if (classes === null || learners === null) return null;
  const nameOf = new Map(classes.map((c) => [c.id, c.name]));
  return new Map(learners.map((l) => [l.id, (l.class_id !== null ? nameOf.get(l.class_id) : undefined) ?? NO_CLASS]));
}

function stopLabel(stopId: string | null, stopById: ReadonlyMap<string, BusReportStop>): string {
  if (stopId === null) return NO_STOP;
  const s = stopById.get(stopId);
  return s ? `${s.sequence}. ${s.name}` : UNKNOWN_STOP;
}

/** The riders of one route: by stop in route order (no stop, then a removed stop, last), then by name, then admission number as a number. */
export function ridersInStopOrder(item: BusRouteRiders, classOf: ReadonlyMap<string, string> | null): BusRiderRow[] {
  const stopById = new Map(item.stops.map((s) => [s.id, s]));
  const rank = (stopId: string | null): number => (stopId === null ? Number.MAX_SAFE_INTEGER - 1 : (stopById.get(stopId)?.sequence ?? Number.MAX_SAFE_INTEGER));
  return [...item.riders]
    .sort(
      (a, b) =>
        rank(a.stopId) - rank(b.stopId) ||
        a.name.trim().toLowerCase().localeCompare(b.name.trim().toLowerCase()) ||
        a.admissionNo.localeCompare(b.admissionNo, undefined, { numeric: true }) ||
        a.learnerId.localeCompare(b.learnerId),
    )
    .map((r) => ({
      stop: stopLabel(r.stopId, stopById),
      admissionNo: r.admissionNo,
      name: r.name.trim(),
      className: classOf ? (classOf.get(r.learnerId) ?? "") : "",
      trip: tripLabel(r.trip),
    }));
}

function columnsFor(withClass: boolean): ReportColumn<BusRiderRow>[] {
  return [
    { key: "stop", header: "Stop", text: (r) => r.stop },
    { key: "adm", header: "Admission no", text: (r) => r.admissionNo },
    { key: "name", header: "Learner", text: (r) => r.name },
    ...(withClass ? [{ key: "class", header: "Class", text: (r: BusRiderRow) => r.className }] : []),
    { key: "trip", header: "Trip", text: (r) => r.trip },
  ];
}

function group(item: BusRouteRiders, classOf: ReadonlyMap<string, string> | null, columns: ReportColumn<BusRiderRow>[]): ReportGroup<BusRiderRow> {
  const rows = ridersInStopOrder(item, classOf);
  const totalOf = (key: string): string => (key === "name" ? ridersText(rows.length) : key === "trip" ? tripCountText(rows) : "");
  return { heading: item.route.name, rows, totals: rows.length === 0 ? undefined : columns.map((c) => totalOf(c.key)) };
}

/** The routes that have at least one rider, in reading order, and those with none. */
export function splitRoutes(routes: readonly BusRouteRiders[]): { withRiders: BusRouteRiders[]; withoutRiders: BusRouteRiders[] } {
  const sorted = [...routes].sort((a, b) => compareRoutes(a.route, b.route));
  return { withRiders: sorted.filter((r) => r.riders.length > 0), withoutRiders: sorted.filter((r) => r.riders.length === 0) };
}

/** How many riders (of the route picked, or of every route) have no stop yet: they cannot be told where to board, or billed transport. */
export function ridersWithoutStop(routes: readonly BusRouteRiders[], pick: string = ALL_ROUTES): number {
  return routes
    .filter((r) => pick === ALL_ROUTES || r.route.id === pick)
    .reduce((n, r) => n + r.riders.filter((x) => x.stopId === null).length, 0);
}

export interface BusRidersInput {
  routes: readonly BusRouteRiders[];
  /** Class by learner id (classNameMap), or null to leave the Class column out. */
  classOf: ReadonlyMap<string, string> | null;
  /** ALL_ROUTES or a route id. */
  pick: string;
}

const NOTE = "The learners on each route now, by stop in the route's order; a learner with no stop yet is listed last. Learners who do not take the bus are not listed.";

/**
 * The report for the pick: one route (one with no riders gives an empty list, which the page words) or every route that has riders, one group each
 * (the printed sheet starts each on a new page).
 */
export function busRidersSpec({ routes, classOf, pick }: BusRidersInput): ReportSpec<BusRiderRow> {
  const columns = columnsFor(classOf !== null);
  const base = { title: "Bus riders", columns, note: NOTE, rowNoun: ["rider", "riders"] as const };
  if (pick !== ALL_ROUTES) {
    const item = routes.find((r) => r.route.id === pick);
    if (!item) return { ...base, groups: [] };
    const g = group(item, classOf, columns);
    return { ...base, subtitle: `${item.route.name} · ${ridersText(g.rows.length)}`, groups: [g] };
  }
  const groups = splitRoutes(routes).withRiders.map((r) => group(r, classOf, columns));
  const total = groups.reduce((n, g) => n + g.rows.length, 0);
  return { ...base, subtitle: `All routes · ${ridersText(total)}`, groups };
}
