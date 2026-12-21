/**
 * Road routes for the live bus map, from Google's Routes library (`Route.computeRoutes`).
 *
 * This replaced the Maps JavaScript API's DirectionsService, which Google marks Legacy and no longer lets a new
 * Google Cloud project enable (the call answers REQUEST_DENIED there). It needs the **Routes API** enabled on the
 * project and on the browser key; see MAPS.md.
 *
 * Both functions take the loaded library, so a test can hand in a fake, and let a refusal from Google reject:
 * the caller (LiveRouteMap) catches it and falls back to straight lines and a rough ETA.
 */

export type RoadPoint = { lat: number; lng: number };

/** The part of `google.maps.RoutesLibrary` used here, so a test does not need Google's script. */
export type RoutesLibrary = {
  Route: {
    computeRoutes(request: {
      origin: RoadPoint;
      destination: RoadPoint;
      intermediates?: { location: RoadPoint }[];
      travelMode: "DRIVING";
      polylineQuality?: "OVERVIEW";
      fields: string[];
    }): Promise<{ routes?: { path?: RoadPoint[]; durationMillis?: number | null; distanceMeters?: number }[] }>;
  };
};

/** The most stops a route can have and still be drawn along roads: the two ends and 25 stops between them (Routes API limit). */
export const MAX_ROAD_ROUTE_STOPS = 27;

/**
 * The road path through `stops` in order, or null when there is nothing to draw: fewer than two stops, more than
 * `MAX_ROAD_ROUTE_STOPS` (Google would refuse, so it is not asked), or no route found.
 */
export async function roadPath(lib: RoutesLibrary, stops: RoadPoint[]): Promise<RoadPoint[] | null> {
  if (stops.length < 2 || stops.length > MAX_ROAD_ROUTE_STOPS) return null;
  const { routes } = await lib.Route.computeRoutes({
    origin: stops[0]!,
    destination: stops[stops.length - 1]!,
    intermediates: stops.slice(1, -1).map((location) => ({ location })),
    travelMode: "DRIVING",
    polylineQuality: "OVERVIEW",
    fields: ["path"],
  });
  // `lat` and `lng` are plain numbers on the new route path (the old DirectionsService returned LatLng objects with lat() and lng()).
  const path = routes?.[0]?.path?.map((p) => ({ lat: p.lat, lng: p.lng }));
  return path?.length ? path : null;
}

/** Drive time and distance from one point to another by road, or null when Google found no route or gave no time. */
export async function driveTime(lib: RoutesLibrary, from: RoadPoint, to: RoadPoint): Promise<{ minutes: number; km: number } | null> {
  const { routes } = await lib.Route.computeRoutes({
    origin: from,
    destination: to,
    travelMode: "DRIVING",
    fields: ["durationMillis", "distanceMeters"],
  });
  const r = routes?.[0];
  if (!r || r.durationMillis == null || r.distanceMeters == null) return null;
  return { minutes: Math.max(1, Math.round(r.durationMillis / 60_000)), km: r.distanceMeters / 1000 };
}
