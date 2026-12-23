# Rename and archive a bus route

No migration: the application role has had column-level `UPDATE (name, description, active)` on `transport_routes` since `057`, and
`DELETE` on `learner_transport` since `193`. Code: `src/modules/transport/transport.ts` (`updateRoute`, `archiveRoute`,
`assertRouteNameFree`), routes in `src/http/routes/transport.ts`. Tests: `test/transport.routeEditArchive.test.ts`. Both routes need
`resource.transport.write` (school administrators and the Transport area) and check it before the path id and the body are read, so
a refused caller never learns a `400`. Web: "Edit" and "Archive" on each route's card on the Fleet page.

| Action | Route | Refused when |
|---|---|---|
| Rename, change the description | `PATCH /v1/tenants/{tenantId}/transport-routes/{routeId}` (`name`, `description`, at least one) | blank name, unknown field, too long (400); archived, missing or another school's route (404); a name another route has (409) |
| Archive | `POST /v1/tenants/{tenantId}/transport-routes/{routeId}/archive` (no body) | a learner of the school rides it (409, says how many); a trip on it is under way (409); missing or another school's route (404) |

## Rename

The name is trimmed; a route may change the case of its own name. Names are unique per school ignoring case and outer spaces, and
the unique index of `057` covers archived routes too, so an archived route's name stays taken. A clash with an archived route says so
("An archived route already has this name: choose another name"), because that route is no longer listed anywhere; adding a route
with that name answers the same. A call that changes nothing answers the route and audits nothing. Audit: `transport.route.updated`,
`{ routeId, fields }` (the names of the fields that changed, never their text). Riders, stops and buses stay on the route.

## Archive: nothing is deleted, no restore

"Delete" is "Archive" (owner decision N10). `active` is set to false: the route leaves `GET /transport-routes`, which lists routes in
use, and every write that names a route refuses it as not found (`PUT /learner-transport`, `POST` and `PUT .../stops`, a bus
assignment, `POST /trips`, `PATCH`). Its trips, its stops, invoices and audit events are kept; the office can still read its stops and
riders (`GET .../stops`, `.../riders`), so a finished trip's replay still draws them. Archiving an archived route answers it unchanged
and audits nothing.

Refused while a learner of the school (not archived) rides it, so nobody is billed for a route nobody can see: the person moves them
to another route or takes them off the bus first. Refused while a trip on it is under way. In the same transaction:

- a learner who has **left** the school and was still on the route is taken off it, exactly as `DELETE /learner-transport/{learnerId}`
  does, each audited `transport.learner.unassigned` (route, stop, trip). Otherwise their row would point at a route that cannot be
  seen or changed, and a restored learner would be billed for it (billing reads every `learner_transport` row);
- a bus whose current assignment names the route keeps its driver and has no route (`vehicle_assignments.route_id` set to null, as
  the foreign key's `ON DELETE SET NULL` would have); assignments that already ended keep the route as history. Its driver cannot
  start a trip from the phone until the office gives the bus another route (`POST /driver/trips` already refuses an assignment with
  no route: "assign a route before starting a trip");
- the route's stops are switched off (`route_stops.active`), so a fare band they were in is no longer counted as used and can be
  switched off.

Audit: `transport.route.archived`, `{ routeId, vehicleIds, stopCount, departedRiderCount }` (ids and counts only). Both new kinds are
in the `transport` category by the existing `transport.` rule (no migration; `test/fixtures/schoolAuditClassification.json`).

**Races.** The archive locks the route row (`FOR UPDATE`). Putting a learner on a route already locked it (`FOR UPDATE`); adding a
stop, saving the stop list, assigning a bus and starting a trip now take `FOR SHARE` on the route when they check it is in use, so a
write that started first finishes first and the archive then sees it (a rider: 409; a trip: 409), and a write that starts after waits
and then finds the route archived (404). That includes a driver starting a trip from an assignment read just before the archive:
`startTrip` re-checks the route under the lock and answers 404.

## Not built

- A restore. N10 says none; a route archived by mistake is added again under another name.
- Freeing an archived route's name (the unique index would need to become partial: a migration).
- Edit or remove a vehicle (B11 in `docs/web-on-api/buses-fleet-driver.md`).
