# Sick bay: telling the guardians, and the audit of health reads (W2.4, API half)

Covers the capability flags `Medical.guardianNoticesEmitted`, `Medical.recordOpenAudited` and `Parent.sickBayNotices`
(`docs/handoffs/HIDDEN-CONTROLS-ROADMAP.md`, slice W2.4; `docs/web-on-api/activities-and-medical.md`). A port of
the Supabase behaviour in `supabase/migrations/20261101300000_medical.sql` (`sick_bay_visits_notify`, `mark_medical_notices_read`,
`medical_notices`) and `packages/shared/src/medical.ts` (`notifiesGuardians`). API only; the web half is a separate PR. It builds on the
visit of `052`/`066`/`137` (`SICK-BAY-VISIT.md`) and on the family reads of `099` (`FAMILY-READS.md`); it does not create a second sick
bay feature. Migration `138_sick_bay_notices.sql`; nothing existing is removed or renamed, and every addition to a response is a new
field. The one existing value that changes is `guardian_notices_available` on the medical settings read and write: `false` -> `true`.

## What changed

| Change | Route | Gate |
| --- | --- | --- |
| A visit's outcome that is set or changes tells the learner's guardians (in-app notice and one push) | `PATCH /v1/tenants/{tenantId}/health/sick-bay/visits/{visitId}` (existing route, no new field) | `resource.medical.write` (as before) |
| `guardian_notices_available` is `true` | `GET` and `PUT .../health/medical-settings` (existing routes, existing field) | as before |
| A guardian's notices about one child | `GET .../me/children/{learnerId}/health/notices` (new) | `resource.family.read` + `assertMyChild` |
| The unread count across the caller's children | `GET .../me/health/notices/unread-count` (new) | `resource.family.read` |
| Mark a child's notices read | `POST .../me/children/{learnerId}/health/notices/read` (new) | `resource.family.read` + `assertMyChild` |
| The server records a health profile read and a dose record read | `GET .../health/learners/{learnerId}/profile` and `.../medications/mar` (existing routes) | `resource.medication.read` (as before) |

Why these gates: the three guardian routes are exactly the other per-child family reads (`resource.family.read`, then
`assertMyChild`: 404 for another family's child, another school's learner, a revoked or archived link, an archived learner or any made-up
id; the refusal is audited as `family.child.denied`). They are **parents only**, like the health read: no student page shows health, so a
learner signed in with a student account gets the audited `403`. The unread count has no learner, so it takes the permission only. Every
route checks the gate before it reads a query, so a refused caller always learns `403` or `404` and never a `400`. A staff member (a
school administrator, the nurse, a teacher), an organisation administrator and a driver are refused on all three. A platform super
administrator holds the permission but has no parent membership, so the link rule gives them no children (`404`, a count of `0`).

## 1. Who is told, when, and with what words

**When.** In `updateSickBayVisit`, after the `UPDATE` succeeds, when the visit's outcome is non-null and CHANGED by this request
(compared with the row that was locked at the start of the request), and the school's setting covers it. A correction of a discharged
visit that changes the outcome counts the same. A request that does not change the outcome (the same one again, a field that is not the
outcome, an outcome cleared to `null`) tells nobody. **Creating a visit never tells anyone** (it has no outcome).

**The setting.** `medical_settings.notify_guardians`, through the existing SQL function `public.medical_outcome_notifies(policy,
outcome)`: `serious` (the default, also when the school has no settings row) tells for `home`, `hospital` and `admitted`; `all` tells for
every outcome. The setting is read at the moment of the outcome: changing it later sends nothing and takes nothing back.

**Who.** The learner's guardians who have an account and are live NOW. The recipients are not an argument and not a client input: they
are the existing resolver `medication_learner_guardian_users()` (092: an account that is not revoked, a live link, an active user, a
`parent` membership that is not archived) narrowed to what `family_my_children()` (099) also requires: an active, unarchived guardian
record, a live link on that same record, an active learner and a school that is not suspended. So a guardian who is told is always one who
can read the notice afterwards.

**Who is NOT told.**

- A guardian with **no account** (a guardian record nobody has been invited to link): there is nobody to address. The API does not
  record that they were skipped, and does not expose how many guardians of a learner have no account.
- A guardian whose **account link was revoked**, whose **link to the learner is archived**, whose **guardian record is archived or
  inactive**, whose **user is disabled** or whose **parent membership is archived**.
- Another learner's guardians, and another school's guardians (the function is bound to the school of the request and to the visit's own
  learner).
- Nobody is told twice: **one notice per guardian per outcome of a visit** (a unique index). A guardian told `rest` and then `home` has
  two notices; a visit set back to an outcome that guardian was already told about (`home` -> `hospital` -> `home`, or `rest` -> cleared ->
  `rest`) does **not** tell them again, and the push is not sent again either (see the decisions).

**What is written, in the same transaction as the change.**

1. **The in-app notice**: one `medical_notices` row per guardian account (`title` is new, `summary` is the body, `outcome`, `visit_id`,
   `learner_id`, `read_at` empty). Written by the narrow definer function `medical_notices_emit` (below).
2. **One push** through the central notification engine (`enqueueNotificationEvent`, the way medication consent does it): category
   `medication`, channels `['push']` ONLY (the in-app copy is the `medical_notices` row, so the engine writes no second in-app row),
   recipients = the guardians newly told, the same title and body, an idempotency key built from the visit and the outcome
   (`sick_bay_visit:<visitId>:<outcome>`, so a retry or a second request with the same outcome enqueues nothing), metadata with ids only
   (`kind: 'sick_bay_visit'`, `visitId`, `learnerId`, `outcome`). The engine and the worker are not changed.
3. **The audit event** `health.sick_bay.notices_emitted` (`health`): the visit, the outcome and how many guardians were told; written
   only when at least one was. Never a name, a guardian id or the text.

**The words** (the Supabase wording; the time is the visit's `time_in` as the school reads its clock, `tenants.timezone`, default
Africa/Nairobi, where Supabase hard-coded Nairobi):

- Title: `<first name> visited the sick bay`, the first word of the learner's name, else `Your child`.
- Body: `<first name> was seen by the school nurse at <HH:MM> and <what>. Open Health for the details.` where `<what>` is
  `went back to class` (class), `is resting in the sick bay` (rest), `is being sent home. Please arrange to collect them` (home),
  `has been referred to <referred_to, or "hospital">` (hospital), `has been admitted` + ` at <referred_to>` when it is set (admitted).
- No complaint, no clinical detail, no surname. `referred_to` is the place the nurse typed (up to 200 characters) and goes into the notice
  and the push as it is, trimmed, exactly as on Supabase.

### Two designs for writing the notice, and the one chosen

`medical_notices` has a RESTRICTIVE INSERT policy (066, N-7) that lets only a `school_admin`, `teacher` or `staff` member of the school
write a notice for a `parent` member. `resource.medical.write` is also held by a **platform super administrator** and by an **organisation
administrator with `area.medical` delegated**, and neither has a membership of those roles in the school. For them a direct `INSERT`
fails, and a failed statement aborts the whole PostgreSQL transaction, so the outcome change itself would be lost. (The test file shows
the policy refusing exactly those two.)

- **Chosen: one narrow `SECURITY DEFINER` function for every actor**, `public.medical_notices_emit(visit, outcome, title, summary)`
  (registered in `SECURITY-DEFINER-INVENTORY.md` and `securityDefiner.test.ts`). Simplest and uniform: the change succeeds and tells for
  every role, with no branch on who the actor is and no savepoint to catch a policy failure. It is safe because it takes no recipient and
  no school: it works on a visit of the school of the request, with the outcome named, changed **in this very transaction**
  (`updated_at = now()`), when the school's setting covers it, and it resolves the recipients itself (above). Every other mismatch answers
  no rows and writes nothing; only a request with no school or no person is refused (`42501`).
- Not chosen: a direct `INSERT` for the roles the policy admits and the function only for the rest (two code paths, one of them
  untested for the roles it is not used for), or loosening the policy (a policy change for a notice the application writes anyway).

The function runs as the table owner, whose own policy is the only one that applies (the RESTRICTIVE policies are `TO figbloom_app`). No
policy, grant or trigger changes: the application still has `SELECT`, `INSERT` and `UPDATE (read_at)` on `medical_notices`.

## 2. The guardian's reads

All three are under `/v1/tenants/{tenantId}/me`, bearer session, school from the path.

- `GET /children/{learnerId}/health/notices`: the caller's own notices about that child, **newest first** (then newest id), keyset paged
  with the repo's paging (`limit` 1 to 200, default 50, `page.next_cursor`; no `sort`). `unread=true` keeps the notices not yet read
  (`unread=false` is the same as no filter). The query is strict: a parameter that is not `limit`, `cursor` or `unread`, and an `unread`
  that is not `true` or `false`, is `400` (checked after the gate). The cursor is bound to the school, the caller, the child and the
  filter. Each notice: `id`, `learner_id`, `visit_id`, `outcome`, `title`, `body` (the `summary`), `created_at`, `read_at`. **Never
  staff-only data**: no complaint, no clinical detail, no staff id. A notice row from any earlier code with no title would read as
  `Sick bay visit`.
- `GET /health/notices/unread-count`: `{ unread }`, the caller's unread notices about their **current** children only: the count joins
  `family_my_children()`, so a child whose link was revoked or archived, or who has left, stops counting.
- `POST /children/{learnerId}/health/notices/read`: marks the caller's OWN unread notices about that child read and answers
  `{ marked }`. It is idempotent by nature (a second call answers `{ marked: 0 }`). An optional `Idempotency-Key` is accepted as on the
  W2.1 `PUT`: a retry marks nothing again and answers `{ marked: 0 }` (`Idempotent-Replayed: true`), the same key for another request is
  `422`, and a key never grants access (the gate comes first). Another parent's copy of the same notice is never touched (the RESTRICTIVE
  update policy of 066 lets a guardian update only their own).

Nothing here changes what a guardian can already read: the health read (`GET .../health`) still shows the child's visits, and the notice
is the school's words about them.

Staff **cannot read** the notices through the application: the RESTRICTIVE read policy (066) is the guardian's own, so a school
administrator's or the nurse's session sees no row of `medical_notices`. What the school can see is that notices were sent and how many
(the audit event).

## 3. Audit of health reads (done by the server, so a client cannot skip it)

- `GET .../health/learners/{learnerId}/profile` writes `health.learner_profile.viewed` (detail: `learnerId`).
- `GET .../health/learners/{learnerId}/medications/mar` writes `health.medication_record.viewed` (detail: `learnerId` and `count`, the
  number of dose records that came back).
- **Only on success.** A refused request (`403`, `401`, another school's path, a bad id) writes none; the event is written in the
  transaction of an answered read. A profile read for a learner with no profile (or an id this school does not have) is still an
  answered read (`200`, `profile: null`, as before) and is recorded.
- Never a name, a health detail, a medicine or a dose in the detail.
- **The school cannot see these events.** Both are class `health`, and both are HIDDEN from the school's own audit log
  (`GET /audit-events`): migration 106 hides every event whose type ends in `.viewed` (like `health.sick_bay.visit_viewed`), so no
  migration was needed, and the classification test (`test/fixtures/schoolAuditClassification.json`) now pins them as `hidden`. Making
  them visible to a school is an owner decision and was not made. **The web must not promise that the school's audit trail shows who
  read a health profile or a dose record**; they exist for Figbloom's own platform log. `health.sick_bay.notices_emitted` IS shown to
  the school as a `health` event (it is a write, with a count only).

## Database (migration `138_sick_bay_notices.sql`)

- `medical_notices.title text` (nullable; a check of 1 to 300 characters). No row exists today.
- Unique index `medical_notices_visit_guardian_outcome_uniq` on `(visit_id, guardian_user_id, outcome)`.
- `public.medical_notices_emit(uuid, text, text, text) RETURNS SETOF uuid`: `SECURITY DEFINER`, `search_path = pg_catalog, pg_temp`,
  `REVOKE ... FROM PUBLIC`, `EXECUTE` for `figbloom_app` only. Answers the ids of the guardian accounts newly told.
- No policy, no table grant and no trigger changes (`stage910.rlsCatalogue`, `grants.matrix` and `stageC.rlsOwnership` are unchanged except
  that `grants.matrix` now also pins that `title` and `created_at` cannot be updated by the application).

## Decisions and defaults

1. **A definer function for every actor** (above), not a policy change and not two paths.
2. **The recipients are narrowed beyond the existing resolver** (an active guardian record, a live link on that same record, an active
   learner, a school that is not suspended). The resolver alone would still tell a guardian whose record was archived but whose link was
   left live (a state the API does not create but a database can reach), a deactivated guardian being the case that matters most (a
   guardian the school removed must not be pushed news of the child). It also keeps "told" and "can read" the same set.
3. **One notice per guardian per outcome, forever** (the Supabase rule). A visit set back to an outcome already told does not tell again,
   and neither does the push (the key is the visit and the outcome). The guardian's latest notice may therefore be an older outcome than
   the visit's current one; the health read shows the visit as it is.
4. **The push is to the guardians newly told**, not to everyone linked: a guardian linked after an earlier notice is told of the next new
   outcome, not of the old one. Because the engine's key is the visit and the outcome, a push is queued **at most once per visit and
   outcome**: a guardian who was linked after that push, and is told by a later flip back to that same outcome, gets the in-app notice but
   no second push (the lead's choice of key; a key that included the recipients would change this).
5. **The push event type is `health.sick_bay.guardian_notice`**, an engine event type, not an audit event kind.
6. **The school's time zone** for the time in the words (`tenants.timezone`, default Africa/Nairobi); Supabase used Nairobi always.
7. **`referred_to` is trimmed**; an empty one reads as `hospital` (Supabase tested only for null).
8. **`guardian_notices_available` stays in the response, always `true`**, so an older client that reads it keeps working. It is also in
   the audit event of a settings change, as `true`.
9. **The mark-read replay answers `{ marked: 0 }`**, not the original count (a replay marks nothing and the count is the truth).
10. **A profile or dose record read of a learner the school does not have is still an answered `200` and is recorded**: changing it to
    `404` would change a live contract.
11. **The notice read is not audited** (like the other family reads), and neither is marking read.
12. **`unread=false` is accepted** and means no filter.
13. **The change and its notices are one transaction, with no savepoint.** No role that may change a visit is refused because of the
    notices (above), and a guardian who cannot be told is not an error. But a genuine database fault while writing the notices or
    queueing the push aborts the whole `PATCH` (a `500`, nothing saved), so the nurse retries rather than a child being sent home with
    the outcome saved and the family never told. The alternative (a savepoint that swallows the failure) would save the outcome and
    skip the notice silently.

## Not built, and why

- Telling guardians that medicine was given, a medicine request, or anything other than a visit's outcome.
- A list of who was told and who could not be (the audit event carries a count only), or how many of a learner's guardians have no
  account: staff cannot read the notices and nothing records a skipped guardian.
- Retrying a notice for a guardian linked after the outcome, and re-sending a notice (a guardian can read it again; there is no resend).
- SMS or e-mail (the engine records those channels as deferred; this uses the push channel only).
- Marking one notice read (the route marks a child's notices; a client marks one by reading the child's list and calling it once).
- Making the two read events visible to schools (an owner decision).
- A notice about an outcome that was set before this change shipped (nothing is back-filled).

## What the web half can and cannot do

| Control | Can the API support it? | What is still needed |
| --- | --- | --- |
| `Medical.guardianNoticesEmitted` (the "tell guardians" setting: serious or all) | **Yes.** `GET/PUT .../health/medical-settings` already saved the choice; `guardian_notices_available` is now `true`, so the page can drop "notices are not sent". | Say who is told: guardians **with an account** only (a guardian nobody invited cannot be told, and the API cannot say how many). Say it applies to the next outcome. |
| `Parent.sickBayNotices` (a parent's notices on the Health page) | **Yes.** `GET .../me/children/{learnerId}/health/notices` (newest first, paged, `unread=true`). | Show `title`, `body` and the time (`created_at`); open the child's notices, then call `POST .../notices/read` once. |
| The Health badge (`Parent.sickBayNotices`) | **Yes.** `GET .../me/health/notices/unread-count`. | Poll it or refresh it on focus. It counts the caller's current children only. |
| `Medical.recordOpenAudited` (opening a learner's medical record is written to the audit trail) | **Yes for the write, no for the promise.** The server now records each answered profile and dose record read. The two events are hidden from the school's own audit log. | Turn the flag on, but do **not** show or promise "the school's audit trail lists who opened this record". The school's audit trail shows the emission (`health.sick_bay.notices_emitted`, a count), not who read a profile or a dose record. |

A phone app or screen that shows the notices must tolerate the three routes being absent on an older API (treat the badge as 0).
