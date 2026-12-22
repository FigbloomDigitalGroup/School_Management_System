# Buses: a route's stops and riders, who drives which vehicle, and taking a child's mark back (W2.5, API half)

Covers the capability flags `Fleet.routeStops`, `Fleet.routeRiders`, `Fleet.assignments` and `Fleet.undoRiderMark`
(`docs/handoffs/HIDDEN-CONTROLS-ROADMAP.md`, slice W2.5) and the findings `fleet-2`, `fleet-3` and `fleet-6` of
`docs/web-on-api/buses-fleet-driver.md`. A port of the live Supabase behaviour where there is one (`route_stops`, `student_transport`,
`vehicle_assignments`, `trip_riders` and the driver's "Undo" in `supabase/migrations/20261025020000_bus_riders_and_homes.sql`). API only;
the web half is a separate PR. It extends the transport module of migrations `057` and `086`; it does not create a second fleet feature.
Migration `139_fleet_reads_and_undo.sql` (forward-only); nothing existing is removed or renamed, every addition to a response is a new
field, and the three reads need no database change at all.

## What changed

| Change | Route | Gate |
| --- | --- | --- |
| A route's stops, by sequence | `GET /v1/tenants/{tenantId}/transport-routes/{routeId}/stops` (new) | `resource.transport.read`, **or** `resource.transport.drive` for the driver's own route (below) |
| A route's riders (ids only) | `GET .../transport-routes/{routeId}/riders` (new) | `resource.transport.read` |
| Who drives which vehicle | `GET .../vehicle-assignments` (new) | `resource.transport.read` |
| Take a child's mark back | `POST .../trips/{tripId}/events/{eventId}/undo` (new) | `resource.transport.write` (the office) **or** `resource.transport.drive` (the trip's own driver) |
| `corrections` on the trip detail; `events` leave out a mark taken back | `GET .../trips/{tripId}` (existing, additive) | as before |

No new permission code. The three reads use the transport read permission the vehicle and route lists already use; the undo uses the
pair the other trip writes use (`POST .../events`, `.../cancel`, `.../finish`: write for the office, drive for the driver). The Transport
area, school administrators, an organisation administrator with `area.transport` delegated and a super administrator hold read and write;
a teacher, a parent, a student, an organisation administrator without the delegation and another school's administrator hold neither.
Every route checks its permission **before** it reads the path ids, the query or the body, so a refused caller always learns `403` and
never a `400` that shows how the request is read. Anonymous is `401`.

## 1. A route's stops (`fleet-2`, part one)

`GET .../transport-routes/{routeId}/stops` answers `{ stops, page }`, each stop the record `POST .../stops` already answers (`id`,
`tenant_id`, `route_id`, `name`, `sequence`, `lat`, `lng`), in order of `sequence` (1 is the school end of the route, as the manifest
and `stopsInTravelOrder` already treat it), keyset-paged (`limit` 1 to 200, default 50; the cursor is bound to the route). A stop has no
planned time: the table has none, so neither has the read. `lat` and `lng` are both set or both `null` (the table says so), so a map has
to skip a stop with no position.

**Who reads which route.** The office reads any route of its school. A **driver** reads only the route of their own active vehicle
assignment (the vehicle must be active) or of their own active trip on the road, so the driver's "Next stop" works without the driver
being given the fleet. Any other route, a route of another school and a route that does not exist are the **same `404`**, with the same
message (no oracle for which routes exist). A driver loses the route when the assignment is moved and the trip is over.

## 2. A route's riders (`fleet-2`, part two)

`GET .../transport-routes/{routeId}/riders` answers `{ riders, page }`, each rider the record `PUT /learner-transport` answers (`id`,
`tenant_id`, `learner_id`, `route_id`, `stop_id`): **ids only**, no name (a name needs the People area, as on the sick bay). Ordered by the
stop's sequence (a learner with no stop last), then by id; keyset-paged like the stops. A learner who has left the school (archived) is
not a rider. `learner_transport` holds one row per learner, so a rider has no direction or leg to report. The office only: a driver
already has the learners of their own trip, with names, in the trip's manifest. A route of another school is `404`.

**One learner's bus, and taking a learner off it (migration 193).** `GET .../learner-transport/{learnerId}` answers
`{ assignment }`: the record `PUT /learner-transport` answers (with `trip`), or `null` for a learner who does not ride. Manage learner
needs it to show the bus a learner really has (it used to show "Doesn't take the bus" for everybody). A learner who has left the school
(archived) is still answered, so the office can see and clear what they were left on. A learner who is not of this school is `404`.
`DELETE .../learner-transport/{learnerId}` takes the learner off the bus: `204`, and `204` again for a learner who was not on one (so a
retry is safe; nothing is audited the second time). One audit event, `transport.learner.unassigned` (route, stop and trip they were on).
Both need `resource.transport.read` / `resource.transport.write` (school admin and the Transport area), and the permission is checked
before the id is, as on the other transport calls. Taking a learner off frees the seat on the vehicle and the learner is no longer a
rider in the lists above; an invoice already written is **not** reversed, the next term simply does not bill the bus. `DELETE` is a new
grant on `learner_transport` (`057` gave it, `060` took it away): see the CHANGELOG entry.

## 3. Who drives which vehicle (`fleet-3`)

`GET .../vehicle-assignments` answers `{ assignments, page }`, one row per **active vehicle that has an active assignment**: `id`,
`vehicle_id`, `plate_number`, `driver_user_id`, `driver_name`, `route_id`, `route_name` (both `null` for a driver with no route),
`since` (when the assignment was made). Sorted by plate. A vehicle with nobody on it is not listed (the vehicle list has it), and neither
is one that is off the road. Giving a vehicle to another driver replaces its assignment, so a vehicle is listed once, with the current
driver. The old assignment stays in the table as history. The office only: a driver still reads **only their own** at
`GET /driver/assignments`, and gets `403` here. `driver_name` is the one name in these reads: a driver is staff of the school, the
read is the office's, and without it a person with only the Transport area (who cannot read the staff list) would see an id.

## 4. Taking a child's mark back (`fleet-6`, the first half)

On the live app the driver's list offers **Undo** on exactly two marks: "Dropped off" (the child is on the bus again) and "Not here" (the
child is waiting again). A mark made by mistake could never be fixed on the API: the trip events are an append-only ledger, a child has
one boarding, one drop-off and one no-show per trip, and a trigger refuses a boarding after a no-show.

`POST .../trips/{tripId}/events/{eventId}/undo` (no body; `{}` is accepted) takes the mark `eventId` back:

- **Who.** The office (`resource.transport.write`) on any trip, or the trip's own driver. Another driver's trip is `404` for a driver,
  as for every other driver write.
- **Which marks.** A child's `learner_alighted` ("got off") or `learner_not_boarded` ("not here"). Anything else, including a child
  marked on the bus (`learner_boarded`), a trip start, a stop arrival, a delay or an incident, is `409` (`"Only a child's drop-off or
  not-here mark can be taken back"`). Supabase offers no undo of "on the bus" either.
- **While the trip is in progress.** A trip that is completed or cancelled is `409 "The trip is not active"`, for the driver and the
  office alike.
- **Where.** The event must be on that trip, in that school. An event of another trip, of another school, and one that does not exist are
  the same `404`.
- **What it does.** It writes one row to the new append-only `trip_event_corrections` (the event, the child, the kind, who, in which role
  (`driver` or `office`), when). **The original event is never updated or deleted**; it stays in `trip_events` for the school's records.
  From then on that mark is not "in force": it is not the child's state in the manifest, not in the trip detail's `events`, not in the
  family's own view (`GET /me/transport`) and not counted by the afternoon trip's "children still marked on the bus" check. The child can
  be marked again: the same mark made again is a **new** event (`201`).
- **Twice.** Taking back a mark that was already taken back answers the first correction with `200` and `replayed: true`: one row, one
  audit event. The next mark made is a new event, and that can be taken back again, as many times as it takes.
- **Answer.** `201 { correction: { id, trip_id, event_id, learner_id, event_type, corrected_by, corrected_by_mode, created_at },
  replayed: false }`.

### What it does to the families (the notices already sent)

- **Taking a mark back sends nothing and retracts nothing.** The "dropped off" or "not on the bus" notice the family already has stays,
  as on Supabase.
- **A mark made again after a take-back tells nobody a second time.** A family hears each kind of mark once per child per trip: the
  fan-out runs only for a mark's first turn (`mark_round` 0). So a child marked "got off", taken back and marked again does not produce a
  second "dropped off" notice. A *different* kind is still news: a child marked "not here", taken back and then marked "on the bus" is
  told "picked up".
- This is the live app's rule (its `trip_rider_announce` dedupes on the kind and the child). It has one consequence the owner should
  know: a family told "dropped off" by mistake is not told it was a mistake, and is **not told again at the real drop-off**. Telling them
  would need a new correction notice with words the owner chooses; it is not built (see "Not built").

### How the ledger stays append-only and the child can be marked again (migration 139)

- `trip_event_corrections` (forced row security, tenant and owner policies, `SELECT, INSERT` only: no `UPDATE`, not even a column grant,
  no `DELETE`). `UNIQUE (event_id)`: one correction per event, ever. Composite keys to the trip, the event and the learner keep a row in
  one school.
- `trip_events.mark_round` (`integer`, default 0): which turn of the same mark this is for the child on this trip. **The database sets it**
  (the guard counts the corrections of that kind for that child on that trip), so no caller can choose it. The unique index
  `trip_events_learner_once` is replaced (same name) by one on `(trip_id, learner_id, event_type, mark_round)`: a duplicate tap in the same
  turn is still refused by the index and still answered by the API as a replay (`200`), while a mark after a take-back is turn 1, then 2.
  The grants on `trip_events` are unchanged (`SELECT, INSERT`).
- `trip_events_guard()` is replaced (`CREATE OR REPLACE`, same signature, an invoker with a fixed `search_path`). Every check it made is
  kept; two things change: a no-show that was taken back no longer blocks a boarding, and it sets `mark_round`.
- `trip_event_corrections_guard()` (a new invoker trigger, not a definer) refuses a correction of a boarding or of any non-mark event, of
  an event of another trip or child or kind, and on a trip that is not active: the rules above are in the database as well as in the
  application.
- `transport_fanout_notifications` (a definer) is **not** changed: it reads boardings only (for "the bus arrived at school"), and a
  boarding is never taken back.

### The trip detail

`GET .../trips/{tripId}` (existing; untyped in the OpenAPI file as before) keeps `trip`, `manifest` and `events` and adds
`corrections`: `[{ id, trip_id, event_id, learner_id, event_type, corrected_by, corrected_by_mode, created_at, original_occurred_at }]`,
oldest first. `events` are the events **in force**: a mark taken back is not in it (so the first "got off" of a child that a client reads
is never a mark that was taken back) and the manifest does not count it. The mark taken back is in `corrections` with the time it was
first recorded, so the history is complete.

### Audit

`transport.trip.event_corrected` (class `transport`, visible to the school): the trip, the event, its kind, the learner, the correction
and the role (`driver` or `office`), all ids, and the actor is the user. **No name.** Written once per correction; a replay writes none.

### Differences from the live app

| Live (Supabase) | API |
| --- | --- |
| The driver can undo while the trip runs **and for two hours after it ends** (the offline queue); the office any time | **Only while the trip is in progress**, for the driver and the office (the lead's rule). A mark held offline and sent after the trip ended is refused on the API already (fleet-6) |
| Undo is an upsert of the child's status (`alighted` to `boarded`, `absent` to `expected`): the row is overwritten and the earlier mark is gone | Undo is a correction beside the event: nothing is overwritten, the history is kept and can be read |
| The mark's time is the tap's time sent by the phone (`marked_at`) | Still the server's time: **fleet-6's second half (`occurred_at` from the client) is not fixed** |
| A direct upsert could set any status to any other | Only the two marks above can be taken back |
| Undo and the new mark are two writes of one row | A take-back and a new mark are two requests (the web asks for the first, then the second) |

## Database objects

- Table `trip_event_corrections` (new, 139): `id`, `tenant_id`, `trip_id`, `event_id` (unique), `learner_id`, `event_type`
  (`learner_alighted` or `learner_not_boarded`), `corrected_by` (`ON DELETE SET NULL`), `corrected_by_mode` (`driver` or `office`),
  `created_at`. Indexes `(tenant_id, trip_id, created_at, id)`, `(trip_id, learner_id, event_type)`, `(learner_id, tenant_id)` and a
  partial one on `corrected_by`.
- Column `trip_events.mark_round`; index `trip_events_learner_once` replaced; functions `trip_events_guard()` (replaced) and
  `trip_event_corrections_guard()` (new). No `SECURITY DEFINER`, no policy that calls `has_perm`, no grant widened.

## Decisions and defaults

1. **The stop editor stays off** (the lead asked for a decision). The editor of the live app saves a route's whole ordered list: rename,
   move a pin, remove, reorder, add. On the API a stop can be added (`POST .../stops`, with a sequence) and now read, and nothing more:
   there is no change and no delete, `DELETE` is revoked on `route_stops`, and a stop riders point at must never be hard-deleted. An
   honest editor needs at least *change a stop* (a `PATCH` of `name`, `lat`, `lng`: the column grant exists, no migration) and *remove a
   stop* (an archive: a new `archived_at` column, `route_stops_route_sequence` made partial so its sequence is free again, the readers
   skipping it, and a rule for the riders and the trips that point at it) and *reorder* (sequence swaps under a unique index). That is a
   slice of its own and, without the third, still not the editor the screen draws, so it is **not** built here. What the read does
   allow is an append-only editor ("Add stop", with the sequence after the last one read) and a read-only list.
2. **A driver reads the stops of their own route** (assignment or trip), through the same route as the office, so the driver's "Next
   stop" needs no second route. Anything else is `404`, never `403` (no oracle).
3. **Riders are ids only**; `driver_name` is the one name (above). The riders read is the office's; a driver has the manifest.
4. **Only the two marks the live screen offers can be taken back**, and only while the trip is in progress.
5. **No notice on a take-back, none on a mark made again** (above). The owner's call if families should be told a mark was a mistake.
6. **No `Idempotency-Key`** on the undo. Like the other trip writes it does not read the header (`fleet-1`); the undo is idempotent by
   itself (a second take-back of the same event is `200` with the first correction), which is the one retry that matters.
7. **`events` in the trip detail are the events in force**, with the marks taken back in a new `corrections` array, rather than every
   event with a flag. A client written before this slice reads the first "got off" of a child; with every event listed it would read a
   mark that was taken back.
8. **The reads write no audit event.** Like `GET /vehicles` and `GET /transport-routes` they list operational records, and the riders
   read carries ids only. (The sick bay lists audit because they carry health data.)
9. **The three reads are strict about their query**: only `limit` and `cursor`; any other parameter, a bad or repeated `limit`, a `sort`
   and a bad cursor are `400`, checked after the permission.
10. **`mark_round` is set by the database**, not sent by the application, so the replay rule and the notice rule cannot be bypassed by a
    request.

## Not built

- The stop editor (decision 1): change, remove and reorder a stop. The web keeps `replaceRouteStops` off.
- "Rebuild stops from riders' homes": needs a learner's home pin (W2.7) and a stop save.
- Undoing "on the bus"; undoing anything after the trip ends; a correction notice to the family.
- `occurred_at` from the client for a mark (fleet-6, second half) and `Idempotency-Key` on the transport POSTs (fleet-1).
- A read of a learner's own stop outside a route (the rider record carries it), a rider's name, a rider count per stop.
- Teacher read access to the buses (fleet-5), speed alerts (W2.6), learner home pins (W2.7), vehicle edit and delete (B11).

## What the web half can and cannot do

| Flag | Can the API support it? | What the web must still handle |
| --- | --- | --- |
| `Fleet.routeStops` | **The read, yes.** The stops under the maps and on trip history, the driver's "Next stop" (the driver reads their own route), the stop names and order in the office's live list. | **Split the flag**: it also guards the stop editor, which the API cannot do (decision 1). The read is `GET .../stops` (use `listAllPages`); keep `listRouteStops` off `NotOnApiError`, keep `replaceRouteStops` and `saveRebuiltStops` throwing it, and show the route's stops read-only in the route card with an "Add stop" that appends (`sequence` = last + 1). A stop can have `lat` and `lng` `null`: skip it on a map. A stop has no planned time. |
| `Fleet.routeRiders` | **The read, yes** (ids and stop ids). | Names come from the People area (`GET /learners/{id}` or the learners list: one read each, as on the sick bay), so a person without it sees ids or "Name not shown". The panel's **home pins and "Rebuild stops from riders' homes" stay off** (no home pin, W2.7; no stop save). Split the flag the same way. |
| `Fleet.assignments` | **Yes, for the office.** The Driver & route column, the Assigned count, "Currently ..." in Assign a driver, and a bus with no trip showing its driver and route on the map ("No route assigned" instead of "Not on a trip"). `driver_name` is in the row, so the staff list is not needed. | A **driver cannot read it** (`403`): the driver's own screen keeps using `GET /driver/assignments`. `listAssignments` returns `AssignmentRow` (`vehicle`, `driver`, `route`): build it from `plate_number`, `driver_user_id`/`driver_name` and `route_id`/`route_name`; `route_id` and `route_name` are `null` for a vehicle with no route. |
| `Fleet.undoRiderMark` | **Yes, for two marks.** "Undo" on "Dropped off" and on "Not here". | Call `POST .../trips/{tripId}/events/{eventId}/undo` with the id of the child's **event in force** (`events` of `GET /trips/{id}`, which now leaves out marks that were taken back), not a new event: the web's `riderMarkEventBody` today throws `NotOnApiError` for a "boarded" after "alighted" and for "expected" after "absent"; those two become the undo of the `learner_alighted` and of the `learner_not_boarded` event. **Online only** (do not queue it: the id of a mark held offline is not known, and a held undo could land on a later mark). Reload the manifest after it. Show the `409` ("The trip is not active") in words. There is **no undo of "On the bus"** (as on Supabase). The family is told nothing, and a mark made again tells nothing more (decision 5); the mark's time is still the server's. |

A client that shows a trip must tolerate `corrections` being absent on an older API (treat it as empty).

## Findings (not fixed here)

- **fleet-6 second half stays**: the time of a mark is the server's, so a mark held offline is stamped late. The undo does not change it.
- **A family told "dropped off" by mistake is not corrected and not told again** (decision 5). Same on Supabase; worth the owner's wording.
- **`GET /trips`, `GET /trips/{id}`, `GET /driver/assignments` and the events are still `additionalProperties: true`** in the OpenAPI file
  (fleet-9); `corrections` and the new reads are typed, the rest is not.
- **A driver archived or removed keeps an active assignment** (`vehicle_assignments` is not touched when a membership ends): the new read
  lists it with the driver's name. No `driver_active` flag is added; the staff record says whether they work here.
- **A route cannot be made inactive** through the API, so "inactive route" cannot happen here except through the database; the reads do not
  filter on it.
