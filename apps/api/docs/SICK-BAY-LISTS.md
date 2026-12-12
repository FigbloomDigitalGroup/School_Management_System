# Sick bay and medication lists (W2.2)

Covers the capability flags `Medical.visitHistory`, `Medical.medicationRound`, `Medical.medicationRequests` and `Medical.reports`
(`docs/handoffs/HIDDEN-CONTROLS-ROADMAP.md`, slice W2.2; findings am-5 and am-6 in `docs/web-on-api/activities-and-medical.md`).
API only, read only, additive; the web half is a separate PR. Migration `136_sick_bay_medication_list_indexes.sql` adds two indexes and
nothing else (no table, column, grant, policy or function).

## Routes

All four are `GET`, tenant scoped, keyset paged (`limit` 1 to 200, default 50, `page.next_cursor`; no `sort`), with a fixed
newest-first order (then newest id, so the order is total). A cursor is bound to the school, the range and every filter: replayed
under another filter, range or school it is a `400`. The paths sit next to their existing `POST` under `/health`.

| Route | Gate | Query | Answers |
| --- | --- | --- | --- |
| `GET /v1/tenants/{tenantId}/health/sick-bay/visits` | `resource.medical.read` | `from`, `to` (required), `learnerId`, `status` = `all` (default), `open`, `closed` | `{ visits, page }` |
| `GET /v1/tenants/{tenantId}/health/medications/authorizations` | `resource.medication.read` | `status`, `consent`, `learnerId` | `{ authorizations, page }` |
| `GET /v1/tenants/{tenantId}/health/medications/schedules` | `resource.medication.read` | `learnerId`, `active` = `true` or `false` | `{ schedules, page }` |
| `GET /v1/tenants/{tenantId}/health/medications/administrations` | `resource.medication.read` | `from`, `to` (required), `learnerId` | `{ records, corrections, page }` |

### Why these gates

A list is at least as restricted as the single reads it generalises. The visit list uses the board's and the single visit's gate
(`resource.medical.read`: school administrators, the Medical area, an organisation administrator with `area.medical` delegated).
The three medication lists use the gate of the per-learner dose record and health record (`resource.medication.read`), which today
only school administrators and super administrators hold: **no admin area implies it**, so a nurse who holds only the Medical area
gets `403` on all three (the same finding as am-1; the Medical area implies `resource.medical.*` only). The tests pin that each
person gets the same answer from the list as from the single read. A parent, a student, a driver, a plain teacher and an
organisation administrator without a delegation are refused on all four. The gate is checked before the query is read, so a refused
caller always learns `403` and never a `400`.

### Date range (visits and dose records)

- `from` and `to` are school calendar days (`YYYY-MM-DD`), **both required, both inclusive**, in the school's own time zone
  (`tenants.timezone`, default Africa/Nairobi, the same clock as the rest of the API): 23:59:59 on the 10th is the 10th, midnight is
  the 11th. There is no default range; a client that wants "today" sends today for both.
- At most **366 days** counting both ends. `from` after `to`, a longer span, a date that is not real (`2026-02-31`) or outside
  1900-01-01 to 2999-12-31, and an empty or repeated parameter are `400`.
- A visit belongs to the day it **came in** (`time_in`), as on Supabase; a visit still open from an earlier day is on the board, not in
  an earlier range. A dose record belongs to the day of its **scheduled** time (`scheduled_for`), not the time it was recorded.

### What each answers

- **Visits**: exactly the board's and the single visit's record (one column list, `COLS`), discharged ones included, newest `time_in`
  first. A learner of another school (or an unknown id) gives an empty list, not an error. There is no name or class in it: the board
  has none either, and names need the People area. **Since W2.3 every visit also carries `medications`** (the medicines given at it,
  oldest first; empty when none), loaded with one extra statement for the page (`SICK-BAY-VISIT.md`). The sort and the cursor are
  unchanged, so a cursor issued before that change still works.
- **Authorizations**: exactly the record `POST .../authorizations`, `.../consent` and `.../review` answer. No learner name. In this
  API's flow a request **waits for the family** while `status = pending_consent` and `guardian_consent_status = pending`, and
  **waits for the office's review** while `status = pending_consent` and `guardian_consent_status = granted` (the family said yes;
  approving in `POST .../review` needs exactly this, rejecting does not): ask for it with `?status=pending_consent&consent=granted`.
  A review leaves it `approved` or `rejected`, a family that declines makes it `rejected`, and an approved one becomes `revoked` if the
  family withdraws consent. `draft` and `expired` are valid filter values the database allows but nothing sets yet. `consent` is the one
  filter added beyond the brief: without it "waiting for the office" cannot be told from "waiting for the family".
- **Schedules**: exactly the record `POST .../schedules` answers (times of day `HH:MM` in the school's zone, the window, `active`, why
  and when it was stopped). The medicine and dose are on the authorization (`authorization_id`), not repeated here.
- **Dose records**: `records` are exactly the per-learner MAR's records (`MAR_COLS`, one definition in `medication.ts`), and
  `corrections` are the corrections **of the records on that page** in the per-learner shape (oldest first, each with `mar_id`; a
  record is never changed, the last correction is the outcome to show). The per-learner read still returns its own latest 200.

### Audit

All four reads are audited, hidden from schools like the board's: `health.sick_bay.visit_list_viewed` (count, range, status, whether
one learner) and `health.medication.list_viewed` (which list and the count). Never a name, a complaint or a medicine. The single
medication reads wrote no audit event when this slice was built (finding am-6); **since W2.4 the per-learner health profile and dose
record reads are audited too** (`health.learner_profile.viewed`, `health.medication_record.viewed`, hidden from schools the same way;
`SICK-BAY-NOTICES.md` section 3), so the single medication reads are audited now. A refused or malformed request writes no view
event.

### Strict queries

A query parameter that is not listed for the route is a `400` that names it (`learner_id` for `learnerId` must not silently become
"every learner"). This is stricter than the older lists, which ignore unknown parameters; it applies to these four only.

### Database (migration `136_sick_bay_medication_list_indexes.sql`)

`sick_bay_visits (tenant_id, time_in DESC, id DESC)` and `medication_administration_records (tenant_id, scheduled_for DESC, id DESC)`.
The existing indexes lead with `(tenant_id, learner_id, ...)` or are the partial board index, so one school's week was found by reading
the whole table. Measured on PostgreSQL 16 with a one-week range and a page of 51: 800,000 visits across two schools 104 ms (parallel
sequential scan), 600,000 dose records 64 ms; with the indexes 0.07 ms and 0.27 ms, and the keyset second page is the same scan.
Authorizations and schedules need no index: a school has hundreds, and the `(tenant_id, learner_id, ...)` indexes already lead with
the school.

## What the web half can and cannot show

| Flag | Can the lists support it? | Who | What is still needed |
| --- | --- | --- | --- |
| `visitHistory` ("Today's visits", a learner's past visits) | **Yes, as is.** `from = to = today`; `learnerId` for one learner. | Everyone who sees the board (the Medical area) | Nothing from the API. Names still come from the People area and read "Name not shown" without it, as on the board. |
| `reports`, the visit half (visits per day and week, common complaints, frequent visitors) | **Yes.** The ranges of 7, 30 and 90 days fit the 366-day cap; the web pages at 200 a page and counts itself. | The Medical area | None. Frequent visitors need names (People area) or show ids. |
| `reports`, the compliance half (given of due, refused, missed, not recorded) | **Yes, for school administrators only.** It needs schedules, authorizations (dates, medicine) and dose records. | `resource.medication.read` | A Medical-area nurse gets `403`; the web has to show the visit half to everyone and the compliance half only to holders of `resource.medication.read` (`MedicalAccess.healthRecords`), saying why. |
| `medicationRound` and the overdue banner | **The read side, for school administrators only.** Today's doses = active schedules + their authorizations (`approved`, `start_date` to `end_date`) + today's dose records; a slot time is `HH:MM` in the school's zone, so the web must use the school's `timezone`, not the device clock. | `resource.medication.read`; recording a dose needs `resource.medication.administer` (also administrators only) | **Owner decision.** The nurse runs the round on Supabase and holds none of these permissions on the API. Either the Medical area implies `resource.medication.read` and `.administer` (a permission change, not made here), or the round stays an administrators' screen. There is also no route to **stop** a schedule (it stops only when its authorization is revoked), and the API records six outcomes where the screen has three. |
| `medicationRequests` ("Requests") | **Not as the screen is.** The list can show a different thing honestly: authorizations waiting for the family and waiting for the office. | `resource.medication.read`; reviewing needs `resource.medication.write` (administrators) | **Owner decision.** Supabase: the family asks, the nurse approves and sets the times in one step. API: the school asks (`POST .../authorizations`), the family consents, the office approves (`POST .../review`), then a **second** call makes the schedule. There is no family-initiated request, no prescriber field and no prescription photo viewer. Either relabel the tab "Authorizations" and accept the API flow (the web composes review and schedule in two calls, not atomic), or decide to build the family-asks flow (a new route and permission; not built here). Keep the flag off until decided. |

So: **`visitHistory` and the visit half of `reports` can be switched on now. `medicationRound`, the compliance half of `reports` and
`medicationRequests` have their reads, but are honest only for school administrators and, for `medicationRequests`, need the flow
decision above.**

## Not built, and why

- Stopping a schedule, a family-initiated request, a prescriber or prescription photo: not reads, and the first two change the flow (not
  decided). Medicine given at a visit, marking the register from a visit and changing `time_in` were not reads either; they are slice
  W2.3, built in `SICK-BAY-VISIT.md`.
- Names, classes or health details in any list: the single reads have none; names need the People area.
- Server-side "due now" or "overdue" slots and report aggregates: the web computes them from the lists (the slot rules are in
  `packages/shared/src/medical.ts`). A year of visits is at most a few thousand rows.
- Paging for the per-learner dose record (it still answers its latest 200). (An audit event for the single medication reads was not
  built here; W2.4 added it, `SICK-BAY-NOTICES.md`.)

## Decisions and defaults

1. **Gate = the single read's gate**, no new permission and no change to what the Medical area implies. The nurse cannot read the
   medication lists until the owner decides (above).
2. **`from` and `to` are required**, no default range; 366 days maximum, both ends counted; the school's own calendar day.
3. A visit is placed by when it **came in**; a dose record by its **scheduled** time.
4. **Newest first** for all four. Supabase listed pending requests oldest first; a client that wants a queue reads all pages (a few
   rows) and sorts.
5. Path under `/health/medications/...` (where the `POST`s are), not `/medications/...`.
6. The extra `consent` filter on authorizations; `draft` and `expired` accepted as status values.
7. Unknown query parameters are `400`; an empty or repeated parameter is `400`.
8. The lists are audited (count only) though the single medication reads were not when this slice was built (they are since W2.4).
9. A learner of another school in `learnerId` gives an empty list, not `404`.
10. Corrections are returned for the page's own records, not paged on their own.
11. Two indexes (migration 136) rather than no migration: the measurement is above.
