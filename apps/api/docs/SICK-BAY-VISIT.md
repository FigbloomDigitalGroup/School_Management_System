# The sick bay visit: time in, medicine given, the stock picker and the register mark (W2.3, API half)

Covers the capability flags `Medical.editVisitTimeIn`, `Medical.visitMedications`, `Medical.markVisitAttendance` and
`Inventory.sickBayUsesStock` (`docs/handoffs/HIDDEN-CONTROLS-ROADMAP.md`, slice W2.3). A port of the Supabase behaviour in
`supabase/migrations/20261101300000_medical.sql` (`visit_medications`, `visit_medications_stamp`, `medical_stock`) and
`20261106000200_afternoon_attendance.sql` (`medical_mark_attendance`, its latest definition). API only; the web half is a separate PR.
It extends the visit of `052`/`066` (and the lists of `SICK-BAY-LISTS.md`); it does not create a second sick bay feature. Migration
`137_sick_bay_visit.sql`; nothing existing is removed or renamed, and every addition to a response is a new field.

## What changed

| Change | Route | Gate |
| --- | --- | --- |
| `time_in` on create and on patch, with a correction reason | `POST` and `PATCH /v1/tenants/{tenantId}/health/sick-bay/visits[/{visitId}]` (existing routes, one new optional field) | `resource.medical.write` (as before) |
| Medicine given at an open visit | `POST .../health/sick-bay/visits/{visitId}/medications` (new) | `resource.medical.write` |
| The register marked from a visit | `POST .../health/sick-bay/visits/{visitId}/attendance` (new) | `resource.medical.write` |
| The nurse's stock picker | `GET .../health/medical-stock` (new) | `resource.medical.read` |
| `medications` on every visit the API returns | board, `GET .../visits`, `GET .../visits/{visitId}`, `POST` and `PATCH` (additive field) | as the route |

Why these gates: the Medical area already holds `resource.medical.read` and `.write` (school administrators, the Medical area, an
organisation administrator with `area.medical` delegated, a super administrator), and every one of these is a thing the nurse does on
a visit. None needs another permission: the nurse **does not** gain the attendance area or the inventory permissions. Each route
checks the gate before it reads the body or query, so a refused caller always learns `403` and never a `400`. A teacher, a parent, a
student, a driver and an organisation administrator without a delegation are refused on all four; anonymous is `401`.

## 1. `time_in` with a correction reason

- `POST .../visits` takes an optional `time_in`: an ISO-8601 time **with an offset** (`2026-03-09T09:30:00+03:00` or `...Z`). The default
  is still now. It may be at most **5 minutes ahead** of the database clock (the nurse's phone and the server differ a little) and at
  most **366 days back**; anything else, and any value that is not a time with an offset, is `400`. The creating audit event says
  `timeInSupplied: true|false` and never the time.
- `PATCH .../visits/{visitId}` takes `time_in` with the same bounds, and it must not be after the visit's `time_out` (the new one, if
  the same request sets it). A **change** of `time_in` needs a `correction_reason` of at least 3 characters **in the same request**,
  whether or not the visit is discharged. On an open visit a missing reason is `400 validation_error`. On a discharged visit the
  existing rule is unchanged and still comes first: any change needs a reason, else `409`, and a visit cannot be reopened.
- A `time_in` equal to the current one is **not a change**: no reason, no history row, not in `changedFields`. Equal means equal to the
  millisecond the API shows (the database keeps microseconds and JSON carries milliseconds, so a form that sends the whole visit back
  would otherwise be asked for a reason it never meant to give).
- The database guard `sick_bay_visits_guard()` (replaced with `CREATE OR REPLACE`, still `SECURITY DEFINER`, no new function) keeps every
  behaviour of its 066 definition: the learner, the school and who logged it stay immutable; a discharged visit is final and needs a
  fresh reason in every correcting statement; it cannot be reopened; a stale reason cannot authorise anything; the reason is consumed
  and cleared; `row_version` is bumped; the complaint is trimmed; `updated_at` is set. It adds: **a change of `time_in` is allowed only
  with a reason supplied in that statement (3 characters or more after `btrim`) and a signed-in user**, and it is written to the
  append-only `sick_bay_visit_corrections` for an open visit as well as a discharged one: **one row per statement, never two**. The
  correction table gains the nullable `previous_time_in` and `new_time_in` (both or neither; `NULL` on every older row and on any
  correction that did not change the time). The application still has only `SELECT` on that table; `UPDATE (time_in)` on
  `sick_bay_visits` is the one grant added.
- The `PATCH` audit event lists `time_in` in `changedFields`. As before, the event for a correction carries the reason; no event carries a
  name.

## 2. Medicine given at a visit (`visit_medications`)

`POST .../visits/{visitId}/medications`, body `{ drug, dose, given_at?, inventory_item_id?, stock_quantity? }` (strict; both stock fields
or neither), answers `201 { medication }`.

- `drug` and `dose`: 1 to 120 characters after trimming. `given_at` defaults to now (and is never earlier than the visit's `time_in`); a
  given time may be at most 5 minutes ahead and not before the visit began, to the millisecond the API shows.
- **Only an open visit takes medicine.** A discharged visit is final: `409 "A discharged sick bay visit is final"`. (Supabase allows it;
  see the decisions.) The visit is locked first, so a discharge cannot slip in between the check and the insert.
- **With a stock line**, the same transaction calls `recordStockMovement` (the code behind `POST /inventory/movements`) with kind
  `used`, the units, purpose `Sick bay`, note `Medicine given at a sick bay visit`, on the **school's day of `given_at`** (never later
  than the school's today), and stores the movement's id on the row. **No learner name, drug or dose is in the movement.** The item must be
  a Medical stock line of this school (`category = medical`, else `400 "Pick a Medical stock line from this school's inventory"`);
  `recordStockMovement` then refuses a written-off item (`409`), an item that is not a stock line (`400`), more than is left (`409`, with
  the real numbers) and the register's "out with people" rule (`409`). **Any refusal rolls the whole request back**: no medicine row,
  no movement, no audit event, the count unchanged. Another school's item, or visit, and an unknown one are all `404` with the same
  message.
- A medicine given is **never edited or removed** (as on Supabase). The table grants `SELECT` and `INSERT` only: no `UPDATE`, no
  `DELETE`, not even a column grant.
- `Idempotency-Key` works as on the W2.1 `PUT`: a retry with the same key and body answers the original medicine (`Idempotent-Replayed:
  true`) and **does not take stock a second time**; the same key with another body is `422`; two requests at once make one medicine.
  A key never grants access (the permission is checked first).
- Audit `health.sick_bay.medication_given`: the visit, the medicine and the learner (ids), whether stock was used, and how many units.
  **Never the drug, the dose or a name.** The movement writes its own `inventory.movement.recorded`.

### `medications` on every visit

Every visit record the API returns (the board, `GET .../visits`, `GET .../visits/{visitId}`, the `POST` and the `PATCH` responses, and the
register answer below) carries `medications`: an array, oldest first by `given_at` then id, each
`{ id, visit_id, drug, dose, given_at, given_by, inventory_item_id, stock_quantity }`. The stock movement's id and any name are not
shown. It is loaded with **one extra statement per response** (`WHERE tenant_id = $1 AND visit_id = ANY($2)`), through one shared
function (`withMedications`), so the routes cannot disagree; the number of statements does not grow with the number of visits. The
paging sort and cursor definitions are unchanged, so cursors issued before this deploy keep working. The parent's own read
(`GET /me/children/{id}/health`, `FAMILY-READS.md`) returns its own, smaller visit shape and is **not** changed: a family does not
see what medicine was given.

## 3. The nurse's stock picker

`GET .../health/medical-stock`: `{ items: [{ id, name, quantity, unit }], page }` for the school's items with category `medical`,
tracking `stock` and not written off, by name then id, keyset-paged (`limit` 1 to 200, **default 200**; the cursor is bound to the
school). It lists nothing a picker does not need: no price, location or notes. Supabase's `medical_stock()` is the twin; the unit is
the one addition. A parameter that is not `limit` or `cursor` is `400` (checked after the permission). **No audit event**: it is a list
of stock lines, with no health data and no person in it.

## 4. Marking the register from a visit

`POST .../visits/{visitId}/attendance`, body `{ mark: "excused" | "absent" }`, answers `200 { visit, register: { taken_on, sessions,
mark } }`. A port of `medical_mark_attendance` (the latest definition):

- the visit's outcome must be `home`, `hospital` or `admitted` (else `409`);
- the day is the **school's calendar day** (the school's time zone, default Africa/Nairobi) of `coalesce(time_out, time_in)`;
- the learner must be in a class (an active class membership, else `409 "This learner is not in a class."`) and a term must cover the
  day (else `409 "No term at this school covers <day>."`, the current term preferred if two overlap); the entry is filed under the class
  the learner was in for that **term's year** (an archived membership of that year counts, as for a past register correction);
- the note is `Sick bay: sent home`, `Sick bay: referred to hospital` or `Sick bay: admitted`; the upsert is on (learner, day), so marking
  again **replaces** the mark;
- the register write reuses `upsertMorningRegister` / `upsertAfternoonRegister` (so its checks, its newest-wins rule and its
  `attendance.register.upserted` event are the register's own), after the permission check: the nurse needs **no attendance area** for
  this one learner-day, and still cannot use `POST /attendance-registers`. The visit's `attendance_mark` and `attendance_marked_at` are
  then stamped (the application already held `UPDATE` on those columns);
- **which register**: the API has no session cutoff of its own, so the rule of `attendance_session_at` is ported: the moment is the
  afternoon's when the school takes an afternoon register (`attendance_settings.afternoon_enabled`) and the school time of the moment is
  12:00 or later (`AFTERNOON_STARTS`, the web's constant). The **morning** register is written when the moment is before 12:00 or the
  school takes no afternoon register; the **afternoon** register is written whenever the school takes one (so a morning mark is carried
  into it: a learner sent home is not back in the afternoon). `sessions` says which were written. A mark in the afternoon leaves the
  morning register as the teacher took it;
- `Idempotency-Key` as above (a replay answers the current state and writes no second register change or event). Audit
  `health.sick_bay.attendance_marked`: the visit, the learner, the mark, the registers and the day; no name or note.

**The finality guard still applies to the stamp.** A learner is usually marked after the visit is discharged, and the guard (066) counts
*every* statement that touches a discharged visit as a correction that needs a reason, recorded and attributed. Rather than exempt the
attendance columns from a rule the owner pinned, the stamp on a **discharged** visit is made with the reason `Marked in the register from
the sick bay`: it leaves one line in the visit's correction history (attributed to the nurse) and bumps `row_version`. On an open visit
the stamp leaves no line. See the decisions.

## 5. Stock reports

With a stock-linked medicine the use is a real `used` movement, so the stock ledger, usage, stock levels, cost reports and the
consumption flags (`INVENTORY-STOCK.md`) count it **once, through the movement**. The ledger reads movements only; nothing reads
`visit_medications` for stock, so nothing double counts (Supabase's ledger added `visit_medications` as a second source, which is why it
had to be added there and is not needed here). A medicine given **without** a stock line is a record of care only and moves no stock.
`inventory_consumption_flags` already used the weekly sick bay visit count as the driver of the Medical store's flags; it still does.
No report query was changed.

## Database (migration `137_sick_bay_visit.sql`)

- `sick_bay_visit_corrections`: nullable `previous_time_in`, `new_time_in` (both or neither). `sick_bay_visits`: `UPDATE (time_in)` for
  `figbloom_app`. `sick_bay_visits_guard()` replaced (above).
- `visit_medications` (forced row security, the tenant and owner policies, `SELECT, INSERT` only): `id`, `tenant_id`, `visit_id`
  (composite key with `tenant_id`, `ON DELETE CASCADE`, like `medical_notices`), `drug`, `dose` (1 to 120 after `btrim`), `given_at`,
  `given_by` (`ON DELETE SET NULL`), `inventory_item_id` and `stock_quantity` (1 to 1000; both or neither), `movement_id`, `created_at`.
  Indexes `(tenant_id, visit_id, given_at, id)` and `(tenant_id, given_at DESC)`, and a partial index on each of the three keys that
  can be deleted from the other side, so a deletion does not scan the table.
- The stock line is a composite key `(inventory_item_id, tenant_id)` with **`NO ACTION`**, not `SET NULL`: a composite key that includes
  `tenant_id` cannot be set to `NULL` (PostgreSQL's `ON DELETE SET NULL (column)` could name only `inventory_item_id`, but the
  both-or-neither check would then fail). The API never deletes an item (it retires it) or a movement, and a school's or a visit's
  deletion removes the rows in one statement, which `NO ACTION` allows. `movement_id` is a plain key to `inventory_movements (id)`
  (that table has no `(id, tenant_id)` key, and adding one would change a live object): its school is the application's, set in the same
  transaction as the movement.
- No `SECURITY DEFINER` function, no trigger and no `has_perm` policy is added.

## Decisions and defaults

1. **Reason for a `time_in` change on an open visit** (the lead's decision D1): required in the same request, recorded in the same
   history table as a discharged visit's corrections.
2. **Only an open visit takes medicine** (D2). Supabase allows it on any visit. A medicine forgotten at discharge is put right by
   correcting the visit (a reason, recorded), not by adding to a final record.
3. **`given_at` is bounded** by the visit's `time_in` and 5 minutes ahead; the default is stamped no earlier than the visit's start (a
   visit that came in a few minutes ahead of the server's clock still accepts "now").
4. **`NO ACTION` on the stock line and the movement** (above), not `SET NULL`.
5. **The register session is ported, not simplified.** The brief allowed the fallback "morning, and also afternoon when the school
   takes one" if the API had no cutoff concept. The API has none in code, but the Supabase rule is two lines and the web already has the
   constant, so it is ported exactly: with the fallback, a learner who fell ill at 14:00 would also be marked absent in the morning
   register the teacher took.
6. **The stamp on a discharged visit leaves a correction line** (above) rather than a guard exemption. The alternative is a guard
   exemption for `attendance_mark` and `attendance_marked_at` only (no history, no `row_version` bump); that weakens a rule the owner
   pinned (N-4) and is the owner's call. Change it only with a migration and a test.
7. **The class is the term's year's class.** Supabase files the entry under the learner's class now. The API has a class per academic
   year, so a visit in a past term is filed under the class of that year when there is one, and is `409` (not a guess) when the learner
   was not in a class that year. A learner with no active class at all is `409`, as on Supabase.
8. **`medications` is a required field of `SickBayVisit`** in the OpenAPI schema (always present, possibly empty), so every typed client
   can rely on it.
9. **The picker has a default `limit` of 200**, not the usual 50, because a picker wants all its lines at once; the paging, the cursor
   and the strict query are the repo's.
10. **No audit event for the picker**; it carries no health data and no person.
11. **A reason is still in the `PATCH` audit event** for a correction, as before; this slice adds none to any new event.

## Not built, and why

- Editing or removing a medicine given (a record of care; Supabase has no edit either).
- Medicine on a discharged visit (decision 2); a per-learner list of medicines across visits (read `GET .../visits?learnerId=` with the
  range you need; each visit carries its `medications`).
- Notifying a guardian that medicine was given. (The sick bay notices to guardians were a separate feature, deferred when this slice was
  built; **W2.4 built them** for a visit's outcome: `SICK-BAY-NOTICES.md`. A medicine given still tells nobody, and
  `guardian_notices_available` is `true` since W2.4.)
- A same-school key from `visit_medications` to the movement (above).
- Changing `learner_id` or the person who logged a visit (still immutable).
- `stock_insights` (unchanged; `INVENTORY-STOCK.md`).

## What the web half can and cannot do

| Flag | Can the API support it? | What is still needed |
| --- | --- | --- |
| `Medical.editVisitTimeIn` | **Yes.** `time_in` on the log form (`datetime-local`, sent with its offset) and on the visit's edit form. | A **reason** box that appears when the person changes the time of a saved visit (3 or more characters), sent as `correction_reason` in the same `PATCH`. Do not send `time_in` back unchanged with no reason: it is harmless (no change) but pointless. On a discharged visit the reason is already asked for every edit. Show the `400`/`409` message in words. |
| `Medical.visitMedications` | **Yes.** Show `visit.medications` on the visit; add one with `POST .../medications`; the picker is `GET .../medical-stock` (200 lines in one call; page on `page.next_cursor` if you ever need more). | The form must **hide "add medicine" on a discharged visit** (the API answers `409`). Send a fresh `Idempotency-Key` per tap so a double tap or a retry does not take stock twice. A stock-linked line needs both `inventory_item_id` and `stock_quantity`; the API answers `409` with the real numbers when there is not enough. The list is never edited. |
| `Medical.markVisitAttendance` | **Yes.** `POST .../attendance` with `excused` or `absent`; offered only when the visit's outcome is `home`, `hospital` or `admitted`. | Show the answer (`register.sessions`, `taken_on`). `409` messages (no class, no term, wrong outcome) are in plain words. The visit's `attendance_mark` / `attendance_marked_at` tell the screen it was done; a discharged visit gains one line in its correction history. |
| `Inventory.sickBayUsesStock` | **Yes, through the movement.** Sick-bay medicine given from a Medical stock line now appears in the ledger, usage and flags as `used` for purpose `Sick bay`. | Turn the flag on and drop the "record it by hand" blurb. A medicine given **without** a stock line still moves no stock. |

A phone app or screen that shows the visit must tolerate `medications` being absent on an older API (treat it as empty).
