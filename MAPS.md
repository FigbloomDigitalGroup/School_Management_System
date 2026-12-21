# Fleet Maps — How It's Implemented

This covers the school bus feature: the live map for drivers, parents, teachers and admins, the bus updates families get as a bus moves, and the GPS tracking behind both.

## TL;DR

- **Web** (`apps/web`) has one shared live map, `LiveRouteMap` (`components/fleet/`). The driver, parent, teacher and admin screens, and the trip replay, all draw on it. Provider: **Google Maps**, via `@vis.gl/react-google-maps`.
- **Mobile** (`apps/mobile`, the parent's Bus tab, FIG-874) has a leaner map: bus + numbered stops + the road the buses drive (taken from a trip that has already run the route; a straight line through the stops until one has), and the bus glides between the live positions it reports. It opens full screen, where it can show satellite photos and live traffic, the web map's two choices. No Directions call from the phone. Provider: **`react-native-maps`** (Apple Maps on iOS, Google Maps SDK on Android). No Leaflet or Mapbox anywhere.
- **Bus updates** ("on its way, arriving ~7:42", "1 km away", "at your stop", "running ~8 min late") are worked out server-side by the `bus-tick` edge function after each location ping, stored in `bus_updates`, shown live in the app, and pushed to guardians' phones.
- One shared data layer (`packages/shared/src/fleet.ts`) feeds web and mobile. Postgres/Supabase for storage, realtime and server-side alerting.

## Web map components

**`components/fleet/LiveRouteMap.tsx`** is the Uber-style map everyone shares.
- Routes are drawn along real roads through their numbered stops. Only discrete stops are stored, so the road path comes from the Maps JavaScript API's `routes` library, `Route.computeRoutes` (the **Routes API**; `lib/roadRoutes.ts`). It replaced the old `DirectionsService`, which Google marks Legacy and no longer lets a new Google Cloud project enable. It is fetched **once per route per browser** and cached, in memory and in `localStorage` (key `fb-route:<routeId>:<stop coordinates>`), so it re-fetches only if the stops change, not on every ping. Routes with more than 27 stops are drawn as straight lines between stops (the Routes API allows 25 stops between the two ends). When Google refuses (the Routes API is not enabled on the project or the key, or billing is off) the route is drawn as straight lines and nothing throws.
- Buses glide between position pings. A bus counts as **live** if it pinged within the last 2 minutes (`isLive`, `LIVE_WITHIN_MS`).
- `children` is a slot for each role's own bottom sheet (`MapSheet`). `selfPos` puts a point of interest on top of a bus marker: a driver's own GPS fix, and the scrubber position in a trip replay.
- `Eta` gives the drive time between two points: the Routes API when the map is loaded (asked at most once a minute, or sooner if the bus has moved 300 m or the destination changed, so a bus pinging every 10 s doesn't cost a call per ping), a rough estimate otherwise.
- The map remembers the Map / Satellite and Traffic choices (`localStorage` key `fb-map-view`). What is saved is a `MapLook`, read back by `parseMapLook` (`packages/shared/src/mapLook.ts`), which the phone's map uses too.
- With no `VITE_GOOGLE_MAPS_API_KEY` the map area shows a "not configured" notice and ETAs fall back to estimates; nothing throws.
- Helpers it exports: `useLiveBuses(tenantId, initial)` merges the initial fetch with realtime position updates; `useNow`, `busPosition`, `fmtAgo`, `fmtEta`, `ROUTE_COLORS`.

**`components/fleet/FleetLiveMap.tsx`**: every bus in the school on one map; pick a bus in the sheet or on the map to colour its route and see who is driving and where it's heading. Used by the admin Fleet page and the teacher Buses page.

**Who uses what**
- `screens/admin/Fleet.tsx`, `screens/teacher/Buses.tsx`: `FleetLiveMap`.
- `screens/parent/Bus.tsx`: `LiveRouteMap` with the family's rides at a fixed height, and under it (via the `below` prop, so `<Eta>` still works) a card per child with their status, today's bus updates and the driver. Nothing covers the map.
- `screens/driver/Trip.tsx`: `LiveRouteMap` with the driver's own fix (`selfPos`).
- `components/TripReplayMap.tsx`: replays a trip's recorded path on the same `LiveRouteMap`. Opened from a trip row in `screens/admin/TripHistory.tsx`.

**`components/fleet/BusUpdates.tsx`**: `UpdateFeed` / `useTodaysBusUpdates` for the parent's feed, and `BusUpdatesListener`, mounted once in `ParentShell`, which pops a toast for every new update on whatever page the parent is on, and a system notification when the tab is in the background (if they've allowed it).

## Mobile map

**`apps/mobile/src/components/BusMap.tsx`** (FIG-874)
- Renders `<MapView>` → `<Marker>` (bus, numbered stops as plain View children) → `<Polyline>`: the road path when it has one (the `path` prop), otherwise straight through the stops in travel order.
- Used by `screens/parent/Bus.tsx`'s `RideCard`, one map per child's ride. The same screen shows today's bus updates (`listBusUpdates` / `subscribeBusUpdates`); push for them arrives from `bus-tick` whether or not the app is open.
- The bus is `components/BusIcon.tsx`: a yellow school bus (side on, nose right) on a white disc, drawn with `react-native-svg` as the marker's child. The yellow and the outline are fixed, so it reads the same on the light and dark maps; the ring round the disc is the route's colour (`tint`). The marker has `zIndex={10}` so a bus waiting at a stop sits over that stop's number rather than under it.
- No student-facing Bus screen exists yet, only parents get live tracking.
- `initialRegion` is computed once on mount from the first fix and never recentred: the camera is the viewer's to pan after that.
- The driver's screen (`screens/driver/Trip.tsx` → `TripMap`) draws the same map with `follow` on, and streams location. The office's Buses screen (`screens/admin/Buses.tsx`) draws it for whichever bus is opened.

**Full screen, satellite and traffic.** Every `BusMap` card has a button in its corner that opens the same map over the whole screen (a `Modal` with a second `MapView`; the phone's back button closes it). The full-screen map has the web map's two controls, in the same words: Map / Satellite (`mapType="hybrid"`, so the photos keep their road and place names) and Traffic (`showsTraffic`, Google's live traffic). Both are plain props of `react-native-maps` drawn by the Maps SDK the app already has: no new key, permission or dependency. The choice is held once for every map on the phone and kept in AsyncStorage (`apps/mobile/src/lib/mapLook.ts`, key `figbloom.mapLook.v1`), so the cards show it too, a parent's two cards change together, and it is still there on the next launch. It is a setting of the phone, like light or dark, so signing out leaves it. The dark map style only applies to the road map; satellite photos look the same in light and dark. `mapPadding` keeps Google's compass and logo, and what the map centres on, clear of the controls. Each map keeps its own camera, and on the driver's screen each follows the bus on its own.

**Live movement.** `Bus.tsx` subscribes to `subscribeVehiclePositions` (the same stream the teacher screen and the web map use), so the bus moves as each ping lands. A 30-second refresh stays as the safety net for a dropped connection, and a 15-second clock keeps "Updated 2 min ago" honest between pings. `BusMap` draws the bus marker once, at the first fix, and never changes its `coordinate` prop; every later position slides there natively with `animateMarkerToCoordinate`, over about as long as the bus took to report again (0.4 to 5 seconds). Changing the prop instead would re-place the marker with a jump.

**The road line** (`apps/mobile/src/lib/useRouteTrace.ts`, `packages/shared/src/routeTrace.ts`). A route is stored as stops only, and a phone has no key it may safely use to ask Google for a path (see the keys table below). It doesn't need one: the path a bus has already driven *is* the road. `fetchRouteTrace` takes the newest finished trip on the route whose pings cover it, simplifies them (Douglas-Peucker, 12 m) and the map draws that. A trip counts only if it starts and ends at the route's two end stops (either way round), has at least 8 pings, never goes more than 1.5 km between two pings (a signal dropout would draw a straight line across the gap), and passes within 500 m of every stop; a bus's phone reports at least every 10 s, so an ordinary trip clears this easily. Families may read the pings of trips on their own child's route (`trips_read_family`, `vehicle_locations_read_family`), and drivers their own vehicle's, so no new table, function or key is needed. The phone keeps the path in memory and in AsyncStorage (`figbloom.routeTrace.v1.<routeId>`), shows it at once, re-checks it after a day, and drops a saved path whose ends no longer match the stops (the school moved one). A route that no finished trip has covered yet, or whose trips are always ended early, is drawn as the straight line through its stops until one is. If we ever want a planned road before any bus has run it, the place for that is a server-side Routes API call cached in the database (the `GOOGLE_MAPS_SERVER_KEY` path `bus-tick` already uses), not a key in the app.

## Config: three separate keys

| Key | Where it lives | Used for | Restrict it to |
|---|---|---|---|
| `VITE_GOOGLE_MAPS_API_KEY` | `.env` / the web host's env (public: it ships in the web bundle) | Maps JavaScript API + the Routes API on web (road routes and drive times), plus Places (New) and Geocoding for the place search and "Find on map" when placing a learner's home | HTTP referrers (our domains), Maps JavaScript API, Routes API, Places API (New) and Geocoding only |
| `GOOGLE_MAPS_SERVER_KEY` | Supabase edge-function secret: `supabase secrets set GOOGLE_MAPS_SERVER_KEY=...` | `bus-tick`'s Routes API calls | The Routes API only |
| `MAPS_API_KEY` | `apps/mobile/android/local.properties` (gitignored) and the `MAPS_API_KEY` GitHub secret | Maps SDK for Android in the parent app | The app's package name + signing SHA-1s |

**Do not reuse one key for all three.** A browser key can't carry a referrer restriction and also serve the server, and anything in the web bundle is public, so an unrestricted browser key can be copied and billed against by anyone. **As of 2026-10-23 the web key in use is still unrestricted (it answers Directions web-service calls with no referrer and with a made-up one); splitting and restricting the keys, then rotating the old one, is FIG-706.** `GOOGLE_MAPS_SERVER_KEY` isn't set on the local stack, so `bus-tick` falls back to distance-based estimates marked "about".

Both web features are optional: without the browser key the map shows a notice, without the server key times are estimated.

**Mobile Android** needs its own key: the Maps SDK for Android doesn't accept a browser-restricted JS key. Enable "Maps SDK for Android", issue an Android-app-restricted key, and add it to `apps/mobile/android/local.properties` (gitignored, the same file Android Studio writes `sdk.dir` to) as:
```
MAPS_API_KEY=your-android-key
```
`android/app/build.gradle` reads it into a manifest placeholder consumed by `AndroidManifest.xml`'s `com.google.android.geo.API_KEY` meta-data, mirroring the `key.properties`/release-signing pattern in the same file. A missing key doesn't fail the build; the map just renders without tiles. The release workflow (`.github/workflows/mobile-release-build.yml`) writes it from the `MAPS_API_KEY` GitHub secret for the parent app and **fails the build if the secret is missing**. If the key is restricted to the app, add the package name (`com.figbloom.schools`) and the SHA-1 of every key that signs a build: the debug keystore for development, the upload key for CI builds, and Play App Signing's key for builds installed from Google Play.

**Mobile iOS** needs no key: `react-native-maps` defaults to Apple Maps there.

`bus-tick`'s push uses a separate secret, `FCM_SERVICE_ACCOUNT_JSON_B64`; without it updates still reach the in-app feed.

**Learner homes, place search and "Find on map"** (`components/learners/HomePinPicker.tsx`): the home pin is placed by searching for a place, clicking the map or dragging the pin. Clicking and dragging need nothing beyond the Maps JavaScript API. The search box above the map suggests places as you type (Places Autocomplete), and "Find on map" tries the landmark and address as a place text search, then the `Geocoder` on the full address, then the address alone. These need the **Places API (New)** and the **Geocoding API** enabled in the Google Cloud project and added to the browser key's API restrictions. Until they are, the search says "isn't switched on for this school's map key" and clicking the map still works.

## Planning routes from homes

- `students.home_lat/home_lng/home_landmark/home_address` hold where a learner lives (`20261025020000_bus_riders_and_homes.sql`, `20261025050000_learner_address_health.sql`). Admins set them from People (Add a learner, Manage learner > Home and bus); guardians from the parent Home page, through `set_child_home()`. A CSV import can bring the address as text (or `home_lat`/`home_lng`); rows without a pin are flagged "No map pin".
- `packages/shared/src/routePlanning.ts` (pure, tested): `suggestRouteForHome` joins the nearest existing stop within 400 m, otherwise adds a stop to the route where it adds the least distance (cheapest insertion, never before stop 1, the school end). `rebuildStopsFromHomes` clusters a route's riders' homes within 300 m into stops, orders them from stop 1 by nearest neighbour plus 2-opt, and reuses existing stops within 150 m so their riders and names carry over. Distances are straight-line; the office always sees a preview.
- Writes go through two RPCs: `assign_learner_bus()` (student_transport, plus a new stop slotted in at a position) and `save_route_stops()`, which updates stops in place by id. The old save deleted and re-inserted every stop, which set every child's `stop_id` to null; `replaceRouteStops()` now calls `save_route_stops()`.
- Admin Fleet > a route: its riders, and "Rebuild stops from riders' homes" with a preview before saving.

## Data flow

**Schema**
- `supabase/migrations/20260903000003_fleet.sql`: `vehicles` (cached "where is it now": `last_lat`, `last_lng`, `last_ping_at`, `speed_limit_kmh`), `routes` / `route_stops` (an ordered list of stop coordinates; no polyline is stored), `vehicle_assignments` (driver ↔ vehicle ↔ route), `trips` (one per drive: `direction`, `status`), `vehicle_locations` (full ping history), `student_transport` (links a student to a route/stop; RLS means a parent only ever reads their own child's data).
- `supabase/migrations/20261007020000_bus_updates.sql`: `bus_updates`, one row per (trip, stop, milestone) with kinds `trip_started`, `distance`, `arrived`, `delay`. Siblings at one stop share a row (`student_ids`), and a unique `dedupe_key` means a milestone is announced once per trip however many ticks race to it. Nothing but the service role writes; families read it, live via Realtime.

**Writing a ping**: `pingLocation()` in `packages/shared/src/fleet.ts`:
1. Inserts a row into `vehicle_locations` (history).
2. Updates `vehicles.last_lat/last_lng/last_ping_at` (cheap "now" read).
3. Fires the `bus-tick` edge function for the trip, fire-and-forget: a missed tick only delays an update to the next ping, never the ping itself.

The web driver screen calls this from `navigator.geolocation.watchPosition`, throttled to one write per 10 s, with an offline write queue (`packages/shared/src/queue.ts`) that drains on reconnect. The mobile driver flow (`apps/mobile/src/screens/driver/locationTask.ts`) collects ticks the same way via an Android foreground service, but check that file directly for its Supabase call site: it wasn't verified to reuse the exact same shared function.

**`bus-tick`** (`supabase/functions/bus-tick`): works out where the bus is against every stop on its route that has riders, records any new milestone in `bus_updates`, and pushes it to those riders' guardians (FCM). Arrival times come from Google's **Routes API** (`computeRouteMatrix`, traffic-aware), one matrix call for all of a trip's stops, asked at most every 2 minutes per trip or sooner when an update is about to go out with a stale time. Without `GOOGLE_MAPS_SERVER_KEY`, or if Google fails, times are estimated from distance at 22 km/h and marked "about".

**Reading / rendering**
- `listBusesOnRoutes(tenantId)` → `BusOnRoute` (vehicle + route + stops + driver + trip direction), for the admin and teacher fleet views; `myChildBus(studentId)` does the same for one child. `activeDirections()` gives each active trip's direction so `stopsInTravelOrder` numbers the stops the right way round (to school / from school).
- `subscribeVehiclePositions(tenantId, onUpdate)`: Supabase Realtime on `UPDATE` events for the `vehicles` table, filtered by tenant. Deliberately **not** subscribed on `vehicle_locations`: that table is high-volume, so only the "current position" row is realtime-published.
- `listBusUpdates(studentIds, since)` and `subscribeBusUpdates(tenantId, onInsert)` feed the in-app update feed.
- `fetchTripPath(tripId)` pulls ordered `vehicle_locations` history for `TripReplayMap`.

**Server-side alerting** (`supabase/migrations/20260903000007_fleet_alerts.sql`): a Postgres trigger fires on every `vehicle_locations` insert and flags:
- Speeding (`speed_kmh > vehicles.speed_limit_kmh`, default 80).
- Off-route (haversine distance to the nearest `route_stops` row > 1500 m; an approximation, since only discrete stops are stored, not a full path).
- It de-dupes repeat alerts of the same kind within a 5-minute window.

This logic lives entirely in SQL: the map UI only displays alerts and lets admins acknowledge the ones the trigger already raised.

## Gotchas / things to know before touching this

- `react-native-maps` (needs play-services-location 21.3.0) and `react-native-geolocation-service` (defaults to 18.0.0) share one copy of Google's location library at runtime, the newer one. The driver's GPS library must be compiled against the same version, which `playServicesLocationVersion` in `apps/mobile/android/build.gradle` does. Without it the first location request crashes the app with `IncompatibleClassChangeError: Found interface ...FusedLocationProviderClient, but class was expected`.
- No background tracking beyond the foreground: web only tracks while the driver's tab is open; mobile uses an Android foreground service (required by Android for background location), not a paid background-tracking SDK.
- **A phone map that is plain beige with only the Google logo, no tiles, no route, no markers, is a Maps API key rejection, not a code bug.** `adb logcat | grep "Google Maps Android API"` prints `Authorization failure` and, under it, the exact `<SHA-1>;<package>` pair Google refused. Add that pair to the Android key's restrictions (Google Cloud > Credentials), and check "Maps SDK for Android" is enabled. Every signing key needs its own entry: the debug keystore for a dev build, the upload key for a CI build, Play App Signing's key for a store install. Seen on 2026-11-07 on the emulator: the map had drawn fine from a cached authorisation until the app's data was cleared, then stayed blank with the debug SHA-1 refused. The driver screen and the parent screen failed identically, so the screen is not the place to look.
- Don't switch off marker redrawing on `BusMap`'s markers (`tracksViewChanges={false}`, on a timer) to save work while the bus glides: on Android it froze half-drawn bitmaps, and the stop numbers, the bus icon and the white ring all vanished. The markers redraw on each render as before; that cost has not been measured on a mid-range phone.
- `BusMap` gives the native map its map type and its padding only once the map has said it is ready (`onMapReady`), and until then leaves it what it was made with. react-native-maps 1.26 applies a map type to Google's map only after that has loaded, so one sent earlier is dropped. Seen on the emulator: a saved Satellite choice is read from storage a moment after the first card was made, and without the guard that card stayed on the plain map. Padding sent to a view that has a size while Google's map is still loading reaches code that expects the loaded map (`MapView.applyBaseMapPadding`). Traffic (`showsTraffic`) is kept by the native map until it is ready, so it is passed straight through.
- **Changing the phone's display size while a map is on screen crashed the app on the emulator**, on the unchanged code as well as with the full-screen map. The Activity is recreated (`density` and `fontScale` are not in `configChanges` in `AndroidManifest.xml`), and react-native-maps 1.26 throws a `NullPointerException` from `MapView.onDetachedFromWindow` → `onSaveInstanceState`, inside Google's own map code (Play services 24.23.35 on that emulator). A font-size change recreates the Activity the same way, but was not tried with a map on screen. Not tried on a physical phone, so how often a person meets it is unknown. Not fixed.
- Routes are discrete stop points, not polylines. The admin stop editor (`Fleet.tsx` → `StopsEditor`) replaces the whole stop list on save (delete-all-then-insert) rather than diffing. Changing a stop changes the cache key, so the road path is fetched again.
- RLS, not the map component, enforces that a parent only sees their own child's bus.
- Ambient `google.maps.*` types come from `@vis.gl/react-google-maps`'s `<APIProvider>`/`useMapsLibrary`. If you hit type errors, check whether `@types/google.maps` needs adding.

## Key files

| Path | What |
|---|---|
| `apps/web/src/components/fleet/LiveRouteMap.tsx` | The shared live map: road paths, gliding buses, ETA, sheet slot |
| `apps/web/src/components/fleet/FleetLiveMap.tsx` | Every bus in the school on one map (admin, teacher) |
| `apps/web/src/components/fleet/BusUpdates.tsx` | Bus-update feed and the parent's pop-up listener |
| `apps/web/src/components/TripReplayMap.tsx` | Historical trip replay, on `LiveRouteMap` |
| `apps/web/src/screens/admin/Fleet.tsx` | Admin fleet view |
| `apps/web/src/screens/admin/TripHistory.tsx` | Trip history list → replay modal |
| `apps/web/src/screens/teacher/Buses.tsx` | Teacher's view of the school's buses |
| `apps/web/src/screens/parent/Bus.tsx` | Parent "where's my child's bus" view |
| `apps/web/src/screens/driver/Trip.tsx` | Web driver GPS reporting, with the map |
| `apps/mobile/src/screens/driver/locationTask.ts` | Mobile background GPS collection |
| `apps/mobile/src/components/BusMap.tsx` | Mobile's live map (bus gliding between pings, stops, road line), as a card and full screen with satellite and traffic |
| `apps/mobile/src/lib/mapLook.ts` | The phone's Map / Satellite and Traffic choice: one store for every map, remembered |
| `packages/shared/src/mapLook.ts` | What a saved map look is and how it is read back (web and phone) |
| `apps/mobile/src/lib/useRouteTrace.ts` | The road path for a route on the phone: cached, re-checked daily |
| `packages/shared/src/routeTrace.ts` | Picks and simplifies a finished trip as a route's road path (pure, tested) |
| `apps/mobile/src/screens/parent/Bus.tsx` | Parent "where's my child's bus" view (mobile) |
| `packages/shared/src/fleet.ts` | All fleet queries/mutations (ping, list, subscribe, updates, alerts) |
| `packages/shared/src/queue.ts` + `apps/web/src/lib/queue.ts` | Offline write queue for GPS pings |
| `supabase/functions/bus-tick/` | Bus updates: milestones, Routes API ETAs, push |
| `supabase/migrations/20260903000003_fleet.sql` | Core fleet schema + RLS |
| `supabase/migrations/20260903000006_fleet_realtime.sql` | Realtime publication scoping |
| `supabase/migrations/20260903000007_fleet_alerts.sql` | Speeding/off-route alert trigger |
| `supabase/migrations/20261007020000_bus_updates.sql` | `bus_updates` for family updates |
| `.env.example` | `VITE_GOOGLE_MAPS_API_KEY` docs |
