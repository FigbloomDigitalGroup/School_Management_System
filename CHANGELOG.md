# Changelog

What is live in production for the School Management System, and what every branch has to keep working.

`main` is production. If a feature is listed here, schools are using it today. Your branch must not remove it,
rename it or change how it behaves without a PR that Mike approves.

## Rules for every branch

1. **Bring `main` into your branch before you build on it.** `dev-staging` and `dev-joe` are missing everything
   under [2026-11-24](#2026-11-24) below. Merge `main` in first (see
   [Catching up with main](#catching-up-with-main)).
2. **Don't rebuild something that is already live.** Check this file first. If what you need is close to something
   here, extend it instead of writing a second version.
3. **Database objects listed here are a contract.** Don't drop, rename or change the arguments or returned columns
   of these tables, functions or policies. Add new ones next to them instead. If one really has to change, say so in
   the PR description and add a line to this file.
4. **New migrations get a timestamp later than the newest one on `main`.** The newest on `main` is
   `20261124400000_behaviour_log.sql`, and `20261124500000` is taken by open PR #393. A migration dated earlier than
   one already applied in production is skipped or refused when we deploy.
5. **New row-level security policies use the once-per-query helpers** (`my_perm_tenant_ids`, `my_office_tenant_ids`,
   and the others under [RLS: once per query](#rls-work-out-rights-once-per-query-not-once-per-row-374)). Don't call
   `has_perm` / `has_office_perm` per row. That is what made the bursar's Fees page time out.
6. **The new API (`apps/api`, being built on `dev-joe`) has to cover every endpoint here before the web app moves
   onto it.** [Missing from apps/api](#missing-from-appsapi-on-dev-joe) lists what it doesn't cover yet.
7. **Every change to live behaviour adds an entry to this file** in the same PR, under
   [Unreleased](#unreleased). Mike moves it to a dated section when it goes live.
8. **Run `sh scripts/pre-pr-check.sh` before every PR into `dev-staging` or `main`, and only open the PR once it
   passes.** It checks rules 1, 3, 4 and 7, that no migration or edge function already on `main` was edited or
   deleted, and the security scan. Put its output in the PR description.

## Unreleased

- **Sick bay visit on the API web build: time in, medicine given (off the Medical stock) and the register mark (W2.3, web half, `docs/web-on-api/activities-and-medical.md`)**: web and shared code only; no endpoint, migration or database change (uses the routes and migration 137 of the W2.3 API half, `apps/api/docs/SICK-BAY-VISIT.md`). `Medical.editVisitTimeIn`, `visitMedications` and `markVisitAttendance` turn on for the API build, and `Inventory.sickBayUsesStock` too (a medicine taken from a stock line is a real "used" movement, so the Clinic page says it comes off by itself). New flag `Medical.timeInNeedsReason` (API on, Supabase off). **Time in:** a new visit is logged at the time on the form, and changing the time in of a saved visit asks for a reason, even while the learner is still in the sick bay (the same minute counts as unchanged). **Medicine given:** `addVisitMedication`, `fetchMedicalStock` and `markVisitAttendance` now work on the API build (`apiAddVisitMedication`, `apiFetchMedicalStock`, `apiMarkVisitAttendance` in `medicalApi.ts`; each call carries a fresh idempotency key). `logVisit` and `updateVisit` take an optional `beforeClose` hook: on the API build the medicine is added after the visit is logged and before it is closed (a visit that has left the sick bay is final and takes no more; the window offers no medicine row for one), and on Supabase the hook runs after the one write. A medicine that is saved leaves the list at once, so saving again after a refusal never gives it twice; if a medicine is refused on a new visit the window says the visit was logged and not to log it again. Visits now map `medications` to `visit_medications`, so the visit window, and the learner's record for a visit still in the sick bay (it lists open visits only on the API build), show "Given: ...". The register mark keeps the visit's new version from the answer (stamping a discharged visit moves its version on). Not done: medicine on a discharged visit (the API refuses it), medicine given shown to parents, and checking a corrected time in against the medicines already given. The Supabase build is unchanged except that its visit window now passes the medicine list through the same hook.
- **Sick bay visit: time in, medicine given, the stock picker and the register mark on the new API (W2.3, `apps/api/docs/SICK-BAY-VISIT.md`)**: migration `137_sick_bay_visit.sql` (forward-only). Adds the table `visit_medications` (a medicine given at a visit: drug, dose, when, by whom, optionally a Medical stock line, the units and the `used` movement they caused; forced row security with the tenant and owner policies; `SELECT, INSERT` only, so a medicine given is never edited or removed; composite keys to the visit and the stock line; no `SECURITY DEFINER` function, no trigger, no `has_perm` policy), the nullable `previous_time_in` and `new_time_in` on `sick_bay_visit_corrections` (the application still has only `SELECT` there), and `UPDATE (time_in)` on `sick_bay_visits` for `figbloom_app` (no other grant widened). The existing definer guard `sick_bay_visits_guard()` is replaced by `CREATE OR REPLACE` and keeps every behaviour of its 066 text (identity immutable, a discharged visit is final and needs a fresh reason in every correcting statement, no reopening, no stale reason, the reason consumed and cleared, `row_version`, trimmed complaint, `updated_at`); it adds that a CHANGE of `time_in` is allowed only with a reason of 3 characters or more supplied in the same statement and a signed-in user, and is recorded once (with the time it was and the time it is) in `sick_bay_visit_corrections` for an open visit as well as a discharged one. New endpoints: `POST /v1/tenants/{tenantId}/health/sick-bay/visits/{visitId}/medications` (`resource.medical.write`, `{ drug, dose, given_at?, inventory_item_id?, stock_quantity? }`, `201 { medication }`, optional `Idempotency-Key`; an OPEN visit only, a discharged one is `409`; with a stock line the same transaction posts a `used` inventory movement for purpose `Sick bay` (no name, drug or dose in it) through `recordStockMovement`, so the Medical item must be a live stock line with enough left or the whole request, medicine row included, rolls back; a retry with the key does not take stock twice), `POST .../visits/{visitId}/attendance` (`resource.medical.write`, `{ mark: excused|absent }`, `200 { visit, register: { taken_on, sessions, mark } }`, optional `Idempotency-Key`; a port of `medical_mark_attendance`: outcome home, hospital or admitted, the learner in a class and a term covering the school day of `coalesce(time_out, time_in)`, the note `Sick bay: ...`, the morning register before 12:00 school time or when the school takes no afternoon register and the afternoon register whenever the school takes one; the nurse needs no attendance area; on a discharged visit the stamp leaves one line in the correction history) and `GET .../health/medical-stock` (`resource.medical.read`, `{ items: [{ id, name, quantity, unit }], page }`, live Medical stock lines by name, `limit` default 200). Changed, all additive: `POST .../visits` and `PATCH .../visits/{visitId}` take `time_in` (an ISO-8601 time with an offset, at most 5 minutes ahead and 366 days back, not after `time_out`; a change needs `correction_reason` in the same request, `400` on an open visit, the existing `409` first on a discharged one; a value equal to the current one is no change), and every visit the API returns (board, `GET .../visits`, `GET .../visits/{visitId}`, `POST`, `PATCH`) gains `medications` (oldest first, loaded with one extra statement per response; sort and cursors unchanged). Adds audit events `health.sick_bay.medication_given` (ids, whether stock was used, the units) and `health.sick_bay.attendance_marked` (visit, mark, registers, day), both class `health` and without any name, drug or dose; the creating event gains `timeInSupplied` and the update event lists `time_in` in `changedFields`. The stock reports count sick-bay medicine once, through the movement (`INVENTORY-STOCK.md` item 3 is updated; no report query changed). Nothing on Supabase or the web changes yet: `Medical.editVisitTimeIn`, `visitMedications`, `markVisitAttendance` and `Inventory.sickBayUsesStock` stay off for the API build until the web half.
- **Sick bay visit history and the visit reports on the API web build (W2.2, web half, `docs/web-on-api/activities-and-medical.md`)**: web and shared code only; no endpoint, migration or database change (uses `GET /health/sick-bay/visits` from the W2.2 API half, migration 136). `Medical.visitHistory` and `Medical.reports` turn on for the API build. The sick bay board shows **Today's visits** (the school day, discharged visits included), and the **Reports** tab shows visits per day or week, the most common complaints and learners with frequent visits, each with a CSV, over the last 7, 30 or 90 days (`fetchVisits` reads the school days the range covers, 366 at most, a page at a time, the newest 2,000). Both need the Medical area, like the board. A name is one read each, so a list of more than 60 learners names only those with three or more visits and shows "Name not shown" for the rest. A visit that has already left the sick bay is final on the API: opening one from Today's visits asks **why it is being changed** (`correction_reason`, at least three characters, fresh each time; `closedVisitNeedsReason`, API only), so the change is not refused for want of one. Two new capability flags: `closedVisitNeedsReason` (API only) and `medicationCompliance` (true on Supabase, false on the API): the Reports tab on the API build leaves out the "Doses given" figure and the medication compliance table and does not read schedules or doses. `medicationRound`, `medicationRequests` and the compliance report stay off on the API build: the lists exist (school administrators only), but the screens are built on the Supabase flow (the family asks, the nurse approves) and the API's is different (the school asks, the family consents, the office approves), so they wait on the owner's decisions. The Supabase build is unchanged. Not done: the compliance report and the round on the API lists, and the visit's time in, medicine given and the register link (no endpoints).
- **Sick bay visit history and school-wide medication lists on the new API (W2.2, `apps/api/docs/SICK-BAY-LISTS.md`)**: four read-only, paged, newest-first `GET`s, all additive (no existing route, request or response changes). `GET /v1/tenants/{tenantId}/health/sick-bay/visits` (`resource.medical.read`, as the board) lists visits that came in on school days `from` to `to` (both required, both inclusive, the school's own time zone, at most 366 days), discharged visits included, optionally `learnerId` and `status=open|closed|all`; each visit is the board's record. `GET .../health/medications/authorizations` (`status`, `consent`, `learnerId`; "waiting for the office" is `status=pending_consent&consent=granted`), `GET .../health/medications/schedules` (`learnerId`, `active`) and `GET .../health/medications/administrations` (`from`, `to`, `learnerId`; the dose records of the days asked, each exactly as `GET .../learners/{learnerId}/medications/mar` returns it, with the corrections of that page's records) need `resource.medication.read` like the per-learner dose record, which only school administrators hold: a nurse with only the Medical area is refused (the web half needs an owner decision, listed in the note). The per-learner dose record's column list is now one shared definition; its answer is unchanged. No names or health details beyond the single reads; an unknown query parameter, an empty or repeated one, or a range over 366 days is `400` (checked after the permission, so a refused caller never sees a `400`); a cursor is bound to the school, range and every filter. The four reads are audited, counts only (`health.sick_bay.visit_list_viewed`, `health.medication.list_viewed`, both hidden from schools). Migration `136_sick_bay_medication_list_indexes.sql` adds `sick_bay_visits (tenant_id, time_in DESC, id DESC)` and `medication_administration_records (tenant_id, scheduled_for DESC, id DESC)` (a one-week range over 800,000 visits took 104 ms by sequential scan, 0.07 ms with the index); no table, grant, policy or function changes. Nothing on Supabase or the web changes yet: `Medical.visitHistory`, `medicationRound`, `medicationRequests` and `reports` stay off for the API build until the web half, and `medicationRound`, `medicationRequests` and the compliance half of `reports` also wait for the owner's decisions on the nurse's access and on the medication request flow.
- **Homework hand-in on the API web build (W2.1, web half, `docs/web-on-api/homework.md`)**: web and shared code only; no endpoint, migration or database change (uses the route and fields from the W2.1 API half, migration 135). `Parent.homeworkDone`, `Student.homeworkDone` and `Homework.submissions` turn on for the API build. A learner's **Mark as handed in** (`markAssignmentHandedIn`) and a parent's **Mark done** and **Undo** (`setHomeworkDone`) call `PUT .../me/children/{learnerId}/homework/{homeworkId}/done` (`apiSetHomeworkDone` in `parentApi.ts`, a fresh idempotency key per call). A parent can mark work only when the server says so for that child (`parent_may_mark_done`, a learner in a young class); for an older learner the page says the learner marks their own work, and a stray call is refused with the API's `403`. The parent and learner homework lists show done work (`done`, and `done_by` as "you", "the child" or "the school"; another parent reads as "the school"), the learner's Work page has its To do and Done tabs again, and the teacher's homework list shows "handed in" from `handed_in_count`. The learner's **Attach a file** button and its hint are shown only where files exist (`homeworkFiles`, off on the API build), so no learner is offered an upload that has nowhere to go. The Supabase build is unchanged. Not done: a per-learner list of who has handed in (counts only), staff marking for a learner, files on a mark, and a "late" state (the API records no submission time).
- **Marking homework done on the new API (W2.1, `apps/api/docs/HOMEWORK-HAND-IN.md`)**: migration `135_homework_submissions.sql` adds `homework_submissions` (one row per school, homework item and learner; forced row security with the tenant and owner policies; `SELECT, INSERT` and a column-level `UPDATE` of the marking columns only; no `DELETE`; no `SECURITY DEFINER` function, trigger or `has_perm` policy). Undo stamps `cleared_at` and `cleared_by` and keeps the row (as 134 does for competency ratings), and marking again reuses it. New `PUT /v1/tenants/{tenantId}/me/children/{learnerId}/homework/{homeworkId}/done` (body `{ done }`, answers `{ homework_id, learner_id, done, done_by, marked_at }`, optional `Idempotency-Key`, idempotent: repeating a state changes no row and writes no second audit event): the learner for their own learner, and a parent only for a young learner's class (pre-primary, or primary year 3 or below, read from `classes.education_level` and `form_level` as the live `is_young_class` does; a class with no level, or a primary class with no year, is not young; any other parent gets a plain `403`), `404` for another class's, an archived or an unknown homework. It uses `resource.family.read` and `resource.student.self.read` through the same gate as the per-learner reads, so no permission code is added. Additive: `GET .../me/children/{learnerId}/homework` items gain `done` and `done_by` (`you`, `learner`, `family`, `school` or `null`, from the reader's side) and the response gains `parent_may_mark_done` (one extra statement for the whole page); every homework item returned to staff (`POST`, `GET`, `PATCH` and archive on `/homework-items`, and `GET /me/teaching/homework-items`) gains `handed_in_count` (learners with an uncleared mark who are currently active in the item's class; a count only). Old cursors on the two staff homework lists are refused once after deploy (the query text is part of the cursor fingerprint). Adds audit events `academics.homework.marked_done` and `academics.homework.unmarked` (class `academic`, ids and role only). Files and photos are not part of it (wave F3), and staff cannot mark for a learner (no screen uses it). Nothing on Supabase or the web changes yet: `Parent.homeworkDone`, `Student.homeworkDone` and `Homework.submissions` stay off for the API build until the web half.
- **Higher-education course department, section room and capacity, weekly schedule and dropping a learner on the API web build (W1.8, web half, `docs/web-on-api/timetable-classes-courses.md`)**: web and shared code only; no endpoint, migration or database change (uses the routes from PR #477, migration 132). `Courses.courseDepartment`, `sectionRoomAndCapacity`, `sectionSchedule` and `dropEnrolment` turn on for the API build. **Add course** sends the optional department and the course list shows it; **Add section** sends the optional room and capacity, and the section table and a lecturer's **My sections** show the room and "enrolled / capacity" (capacity is shown, not enforced, as on Supabase). The **Schedule** window on the API build is a new `SectionMeetings` window (`coursesCapabilities().sectionMeetings`, API only): it lists the section's meetings by weekday (Monday to Sunday) and adds, edits and archives them one at a time, each with a start and an end time, an optional kind and an optional room; an overlap is refused by the API (409) and the window shows its message. The Supabase week grid (`TimetableEditor`) is unchanged and is not offered on the API build. **Drop** in a roster calls `POST /he-enrolments/{id}/withdraw` and asks first, because a withdrawal is final on the API (`coursesCapabilities().dropIsFinal`): a dropped learner is not offered in "Add students" and is listed as dropped. New shared functions: `fetchSectionMeetings`, `addSectionMeeting`, `updateSectionMeeting`, `archiveSectionMeeting` (API build only; they throw on Supabase), and `setEnrollmentStatus(id, "dropped")` now withdraws on the API. Not done: editing a course's title or department or a section's room or capacity after it is made (the routes exist; the Supabase screens have no edit either), putting a dropped learner back (API finding he-3), and a learner's combined timetable (finding he-4). The Supabase build is unchanged.
- **Clear a competency rating on the API web build (W1.10c, web half, `docs/web-on-api/report-cards.md`)**: web and shared code only; no endpoint, migration or database change (uses the route from PR #475). `ReportCards.clearCompetencyRating` turns on for the API build: tapping the chosen level again on the core-competencies panel (`admin/report-cards`, `teacher/report-cards`) clears the rating with `DELETE /competency-ratings/{id}?row_version=` (the id and version come from the list, or from one read of the learner's ratings; both are dropped after a clear, so rating it again sends no version). Refusals (no Academics access, a changed rating, a missing rating) are worded in plain language, and after a refusal the panel reads the class's ratings again. Anyone without `resource.academics.write` already sees the panel read-only, so no one is offered a clear that always fails. The Supabase build is unchanged (its clear is still a row delete).
- **Chat unread counts and last message on the API web build (W1.10e, web half, `docs/web-on-api/chats-notices-messages.md`)**: web and shared code only; no endpoint, migration or database change (uses the route from PR #466). `Chat.unreadCounts` turns on for the API build: each chat in the list shows the API's `unread_count` (a bold name and the orange count) and its `last_message` as the preview, so the list no longer asks for the newest message of each of the 30 latest chats (one request each). The menu badge is the sum of `unread_count` over every page of `GET /chat/conversations` (`fetchChatUnreadCount`, the same total as Supabase's `my_chat_unread_count`). Opening a chat still calls `POST .../read` and the list and badge reload, so the count drops to 0; the caller's own messages never count, so sending does not make a chat unread. The Supabase build is unchanged. Not done: a dedicated `GET /chat/unread-count` (the badge reads the list), and names or roles from `peer_full_name`/`peer_role`.
- **Read state on notices on the API web build (W1.10d, web half, `docs/web-on-api/chats-notices-messages.md`)**: web and shared code only; no endpoint, migration or database change (it uses the route from PR #465, `read_at` on the announcements inbox, and the existing `POST .../read`). `Notices.readState` turns on for the API build: a notice not opened yet shows the orange dot and a bold subject on `teacher/notices`, `staff/notices` and the parent's Inbox, and the teacher's **Notices** and the parent's **Inbox** menu entries show the number of notices not opened yet (`useApiNoticeUnread`, from `apiCountUnreadNotices`, which pages the inbox and counts without reading the staff list). A person's own notices (the inbox includes what they wrote) are never unread to them, and an item with no `read_at` (an older API) counts as read. Opening a notice tells the server once, clears the dot and drops the number at once; a list read that was already on its way does not bring the dot back. The count reads the newest 400 notices, like the list, so an older unread notice is not counted. The Supabase build is unchanged (the Notices and Inbox screens take the new path only on the API build). The learner's notices page and the other staff console's menu show no badge, as on Supabase. Stacked on #465.
- **Escalating a visit after arrival on the API web build (W1.10, web half, `docs/web-on-api/visitors.md`)**: web and shared code only; no endpoint, migration or database change (uses the route from PR #464). `Visitors.escalateAfterArrival` turns on for the API build: the **Escalate** button on `admin/visitors` and `staff/visitors` calls `POST /gate-visits/{visitId}/escalate` through the shared `escalateVisit` (which now returns the updated visit on the API build, so the list moves it to "Waiting for the principal's office" at once; Supabase still returns nothing and is unchanged). The refusals are in plain words (visitor already signed out, not allowed, visit not found). There is no phone push on the API build yet, so the office sees an escalation on the visit list's next poll. Tests in `visitorsApi.test.ts` follow the change.

- **School kind on the organisation console on the API web build (W1.10a, web half, `docs/web-on-api/org-console.md`)**: web and shared code only; no endpoint, migration or database change (uses the route from PR #471). `Org.schoolKind` turns on for the API build: `orgSchoolFromApi` reads `institutionType` from `GET /v1/org/schools` (`k12`, `higher_ed`; none, or an older API that does not send it, reads as K-12, as the Supabase screen does), so the **Type** column, the **K-12** / **Higher-ed** filters and the kind in the school page's heading show. The API has no higher-ed subtype, no delivery mode and no update time for a school, so the Type column says only "K-12" or "Higher-ed", no delivery mode is shown, and a new `orgCapabilities().schoolUpdated` flag (true on Supabase, false on the API) keeps "last updated" off the school page, which keeps showing the school's web address on the API build as before. No Supabase behaviour changes: its page heading reads exactly as it did.
- **Issue history, hand-out notes and charging to fees on the API web build (W1.7, web half, `docs/web-on-api/inventory.md`)**: web and shared code only; no endpoint, migration or database change (uses the routes from PR #470). `Inventory.issueHistory`, `issueNote` and `chargeToFees` turn on for the API build. The **History** tab, an item's history, the Uniforms page and the **Lost** card read `GET /inventory/issues?status=all` (Out now and Overdue still read the open issues only; the cards add up the open and lost issues without reading names; a closed issue for an item written off since is named by reading the item by its id). The Issue window's **Note** goes with the hand-out (up to 1,000 characters on the API build; the Return window sends the old note and the new one together, since a close note replaces the hand-out's). **Charge to fees** finds the learner's current-term invoice (`GET /finance/invoices?learnerId=&termId=`) and charges it with `inventory_issue_id`; **Cancel the charge** uses `.../charges/{chargeId}/void`, which frees the hand-out to be charged again; the refusals (already charged, not lost or damaged, not the current term, no invoice yet, not allowed) are said in words. "Charged" marks and "Billed to families" read the invoices of each learner who has a lost or damaged item. Charging needs the Fees area (`resource.finance.administer` and `.read`): the new `canChargeToFees()` reads the person's permission codes, and only a person who has both is shown Charge to fees, the "Charged" marks, "Billed to families" and the Return window's hint (on Supabase it is always true and nothing is waited for). `apiFetchInventoryIssues`/`listApiIssues` take a status; `INVENTORY_ISSUE_NOTE_MAX` is new. `e2e/api/inventory.spec.ts` now expects the History tab and the Lost card and records a hand-out note. Findings inventory-18 to inventory-24 in the doc (no item filter on issues, no charges-by-hand-out list, the charge route answers the invoice, permission probe, current-term-only charges, the note limit, names need People). The Supabase build is unchanged.
- **Unread count and last message on the conversation list on the new API (W1.10e, `apps/api/docs/CHAT-UNREAD.md`)**: `GET /v1/tenants/{tenantId}/chat/conversations` adds two list-only fields to each conversation: `unread_count` (the other person's messages newer than the caller's `conversation_members.last_read_at`, all of them while it was never set; the caller's own messages never count; `POST .../read` sets it to 0) and `last_message` (`{ id, sender_id, body, created_at }` of the newest message, or `null` while the chat is empty). Additive only: no field removed or renamed, `POST /chat/conversations` answers the old shape, cursor paging unchanged. One statement with two `LATERAL` lookups on `chat_messages_conv_time_idx`; no database migration (the grants and the `last_read_at` column are from migrations `053` and `060`). Nothing on Supabase or the web changes yet: `chatCapabilities().unreadCounts` stays off on the API build until the web half.
- **Higher-education course department, section room, capacity and weekly meetings, and withdrawing an enrolment on the new API (W1.8, `apps/api/docs/HIGHER-ED-COURSES.md`)**: migration `132_he_courses_sections_meetings_withdraw.sql` (forward-only; no `SECURITY DEFINER` function, no per-row `has_perm`). Adds `he_courses.department`, `he_sections.room` and `capacity`, `he_enrolments.withdrawn_at` and `withdrawn_by`, and the new table `he_section_meetings` (weekday 1-7, start and end time, optional label and room; archive, never delete; standard tenant and owner policies). Column-level `UPDATE` grants only: `he_courses (title, department)` (never the code or the credit hours), `he_sections (room, capacity)` next to `instructor_staff_id`, `he_enrolments (status, withdrawn_at, withdrawn_by)`, and the meeting's own editable columns. The trigger `he_enrolments_guard` (not definer) makes a withdrawal final for the runtime role; the owner role can still repair one. New routes (`resource.academics.write`, reads `resource.academics.read`): `PATCH /he-courses/{courseId}` (title, department), `GET` and `POST /he-sections/{sectionId}/meetings`, `PATCH /he-section-meetings/{meetingId}`, `POST /he-section-meetings/{meetingId}/archive`, `POST /he-enrolments/{enrolmentId}/withdraw` (idempotent; keeps the row and any grade, frees the seat, `409` if the learner is enrolled in that section again). Changed, all additive: `POST /he-courses` takes `department`; `POST /he-sections` takes `room` and `capacity`; `PATCH /he-sections/{sectionId}` now takes any of `instructor_staff_id`, `room`, `capacity` (at least one; the old instructor-only body still works) and refuses a capacity below the learners enrolled now (`409`; capacity is shown, not enforced on enrolment, as on Supabase); the course, section, enrolment and `GET /me/teaching/he-sections` responses gain the new fields; the enrol route's `409` for a withdrawn enrolment now says the learner withdrew. Active meetings of a section may not overlap on a weekday (`409`, under an advisory lock). Adds audit events `academics.he.course.updated`, `academics.he.section.updated`, `academics.he.section_meeting.created`, `.updated`, `.archived` and `academics.he.enrolment.withdrawn` (all `academic`). Old paging cursors on the four HE lists are refused once after deploy (the selected columns changed). Nothing on Supabase or the web changes yet: `Courses.courseDepartment`, `sectionRoomAndCapacity`, `sectionSchedule` and `dropEnrolment` stay off for the API build until the web half.
- **Read state on the announcement inbox of the new API (W1.10d, `apps/api/docs/ANNOUNCEMENT-INBOX.md`)**: `GET /v1/tenants/{tenantId}/communications/announcements/inbox` now returns `read_at` on every item: when the signed-in person first marked the notice read (`POST .../announcements/{announcementId}/read`), or `null` while they have not. It is read from `communications_announcement_reads` (migration `048`, which already holds the row that `POST .../read` writes), joined in the same query for the caller only (the table's user-scope row-level security refuses anyone else's row), so there is no database migration and no new endpoint. A second read keeps the first time. The change is additive: the response items use a new `CommunicationsInboxAnnouncement` schema (the old fields plus a required nullable `read_at`); the admin list, get and publish responses still return `CommunicationsAnnouncement`. The inbox's cursors from before this change are refused as stale once (the query text is part of the cursor fingerprint), so a poll in flight at deploy time restarts from the first page. The handoff's note that the read state sat in `notifications.read_at` was wrong: that table is the push and in-app notification feed, not the announcement inbox. Nothing on Supabase or the web changes yet: `Notices.readState` stays off for the API build until the web half lands.
- **Visitor escalation after arrival on the new API (W1.10)**: adds `POST /v1/tenants/{tenantId}/gate-visits/{visitId}/escalate` (`resource.visitor.write`, optional `{ note }`), reusing the `escalated` / `escalated_at` / `note` UPDATE grants already in migration `051_gate_visits.sql` (no database migration). Marks an open visit escalated (`escalated_at = updated_at` in the same transaction so the admin alert check matches), is idempotent on repeat calls, refuses signed-out (`left`) visits (`400`), and records `communications.visit.escalated` (classified as `operations`). Follow-up web PR flips `Visitors.escalateAfterArrival` and wires `escalateVisit` in `packages/shared/src/api/visitorsApi.ts`. Nothing on Supabase or the web changes yet.
- **Clear a competency rating on the new API (W1.10c, `apps/api/docs/COMPETENCY-RATINGS.md`)**: migration `134_competency_rating_clear.sql` adds `cleared_at` and `cleared_by` to `learner_competency_ratings` (column-level `UPDATE` grant, no new policy; `DELETE` stays revoked). Adds `DELETE /v1/tenants/{tenantId}/competency-ratings/{ratingId}` (`resource.academics.write`, optional `row_version` query, `200 { cleared }`, idempotent): it puts an item back to unrated by keeping the row with its last level and stamping `cleared_at`, so nothing is lost and the revision history stays. The list, the class-and-term read that feeds a report card, the report-card builder and the reporting overview's `competency_ratings` count skip cleared rows (old list cursors are refused once after deploy, because the query text is part of the cursor fingerprint). Rating a cleared item again is `201 created` on the same row (`row_version + 1`, a revision row, no `row_version` needed from the caller). A report card already published keeps the rating it was published with (it is a snapshot in `report_card_publications.figures`), and as with `POST /competency-ratings` there is no refusal on a published card. New audit event `academics.competency.cleared` (class `academic`). Nothing on the web changes yet: `ReportCards.clearCompetencyRating` stays off.
- **School kind on the organisation school list on the new API (W1.10a, `apps/api/docs/ORG-CONSOLE.md`)**: migration `133_org_school_kinds.sql` adds one narrow `SECURITY DEFINER` reader, `org_school_kinds(uuid[])` (actor from `app_current_user_id()`, only schools of an active organisation the actor administers, only `school_profiles.institution_type`, at most 500 ids per call); no table, policy or table grant changes. `GET /v1/org/schools` gains `institutionType` (`k12`, `higher_ed` or `null` when the school has not set one) on every item, read for the page in one extra call (no per-school query); existing fields, order, paging and cursors are unchanged. Nothing on Supabase or the web changes yet: `Org.schoolKind` stays off for the web until the web half. The database has no `higher_ed_subtype` or `delivery_mode`, so a higher-ed school will show as plain "Higher-ed".
- **Inventory issue history, notes and lost/damaged item fees on the new API (W1.7, `apps/api/docs/INVENTORY-ISSUES-FEES.md`)**: `GET /inventory/issues` keeps open issues as its default and gains `?status=all|out|returned|damaged|lost`; every issue now returns `note`, and `POST /inventory/issues` accepts one (a close note still replaces it). Migration `131_inventory_issue_charges.sql` (renumbered from `130_` of the older branch `feature/api-inventory-issues-fees-w17`, which W1.6 overtook) links one lost/damaged learner issue to at most one **active** same-school finance charge: `POST /finance/invoices/{invoiceId}/charges` accepts an optional `inventory_issue_id` (`404` unknown or another school's, `409` not lost/damaged or already actively charged, `400` another learner's or a staff issue), voiding that charge frees the issue to be charged again, and invoice detail returns `inventory_issue_id` on each charge. A database guard trigger backs the API checks. Additive: existing requests and responses keep their fields. No Supabase behavior changes; nothing on the web changes yet (`Inventory.issueHistory`, `issueNote` and `chargeToFees` stay off until the web half).
- **Fix: class timetable period buttons no longer fail the web typecheck (follow-up to W1.9 web, #463)**: `ClassPeriods` passed `size="sm"` to `Button`, which has no `size` prop, so `tsc -b` (and the Vercel build) failed on `dev-joe` after #463. The six buttons now use the same compact padding through `className`. No endpoint, migration, database or behaviour change.
- **Timetable slot editing and archive on the API web build (W1.9, web half, `docs/web-on-api/timetable-classes-courses.md`)**: web and shared code only; no endpoint, migration or database change (uses the routes from PR #462). `Setup.classTimetable` turns on for the API build. `ClassPeriods` on `admin/classes` gains inline **Edit** (`PATCH /timetable-slots/{slotId}`, re-linking the active teaching assignment for the chosen subject and surfacing `409` overlap refusals) and **Archive** (`POST /timetable-slots/{slotId}/archive` with inline confirmation; leaves active lists and frees the time window, kept in history with no restore). `Classes.tsx` guards the Supabase whole-week `TimetableEditor` with `!timetableCaps.classPeriods` so only `ClassPeriods` opens on the API build; the Supabase build is unchanged.
- **Timetable slot editing and archive on the new API (W1.9, `apps/api/docs/TIMETABLE-SLOTS.md`)**: adds `PATCH /v1/tenants/{tenantId}/timetable-slots/{slotId}` and idempotent `POST .../{slotId}/archive` (`resource.academics.write`), reusing the column-level `UPDATE` grants already in migration `029_academic_structure.sql` (no database migration). `PATCH` updates subject, teaching assignment, day, time window and room on active slots, clears a previous teaching assignment when `subject_id` changes without an explicit link, and enforces the same-class/same-day non-overlap rule (`409 conflict`) under the timetable advisory lock. `POST .../archive` marks slots inactive so they leave active lists and free their time window; `DELETE` stays revoked. Adds `academics.timetable.slot_updated` and `academics.timetable.slot_archived` audit events (classified as `academic`). Nothing on Supabase or the web changes yet.
- **Inventory item editing, restore, cost and notes on the API web build (W1.6, web half, `docs/web-on-api/inventory.md`)**: web and shared code only; no endpoint, migration or database change (it uses the routes from PR #455). `editItem`, `unretireItem` and `itemCostAndNotes` turn on for the API build, so Inventory can change an item (`PATCH`: the web sends only the fields that differ, so the audit event names what really changed), put a written-off item back (`unretire`), and keep a purchase date, a cost (whole cents, shown with the app's money format) and notes. The edit form shows the count and the tracking type read-only and says where a count moves (Stock-take and Receive), because the API never changes either in an edit. The API's register list leaves written-off items out, so after **Write off** the item's window stays open to put it back, and one item is read by its id (`fetchInventoryItem`), which also opens a written-off item from its link. The Receive form is now pre-filled with the item's price. The item form's price box (both builds) reads its text exactly (no floating-point sum), refuses a third decimal, a minus sign and an amount too large to keep, and names the currency; its notes box stops at 2,000 characters (the column's own limit). `e2e/api/inventory.spec.ts` follows the change. `issueHistory`, `issueNote` and `chargeToFees` stay off (slice W1.7). The doc records findings inventory-13 to inventory-17 (written-off items cannot be listed; a refused `PATCH` always says "at least one item field is required"; cost and notes have no gate of their own; no precondition on an edit; the Receive form's own price sum). No Supabase flag or database change: `INVENTORY_ON_SUPABASE` is untouched, and the one visible difference there is the price and notes check in the shared form.
- **Exam rename, archive and mark counts on the API web build (W1.5, web half, `docs/web-on-api/grades.md`)**: web and shared code only; no endpoint, migration or database change (it uses the routes from PR #454: `PATCH` and `POST .../archive` on `/assessments/{id}`, and `marks_entered`). `renameExam`, `deleteExam` and `examMarkCounts` turn on for the API build, so the Exams page can rename an exam, archive it and show a real "Marks entered" total. On the API an exam is one assessment per class and subject, so Rename and Archive send one call per paper (four at a time), say how many papers went through if some fail ("Renamed 3 of 4 papers (1 failed: ...). Press Rename again to finish the rest."), and finish on a second press (both calls are safe to repeat; a rename also joins the two halves of a rename that stopped part way). "Delete" is **Archive** there (owner decision N10): the dialog says the marks and any report cards already published are kept, the exam leaves the lists, the Gradebook, Performance, Reports and the results learners and parents see, and takes no more marks, and that there is no restore. Only exam-kind assessments are sent. "Marks entered" adds up the papers' `marks_entered`. The Gradebook's "no paper" sentence now also says the exam may have been archived. The doc records three new API findings (ex-1 to ex-3) and brings finding 26 up to date. No Supabase behavior changes: only `GRADES_ON_API` changed (`renameExam`, `deleteExam`, `examMarkCounts` to true); Supabase Delete, Rename and counts take the same paths as before.
- **Online exam paper editing and archive on the API web build (W1.3 web half, `docs/web-on-api/exam-papers.md`)**: web and shared code only; no endpoint, migration or database change. **Edit** opens a saved paper with its class and subject fixed, an editable title and total marks, and a *Replace the questions* step (`PATCH`; the API sends no saved questions to staff, so they are replaced, never edited blind). The total marks and questions lock after a learner starts the paper: the screen says so in words when the API answers 409, keeps the new title in the box and saves it on the next press. "Delete" becomes *Archive* on every paper at any time (`POST .../archive`: the record is kept, the paper leaves the school, teacher and learner lists, it cannot be published, changed or sat again, a learner part-way through can finish; owner decision N10), and the confirmation says so. `editPaper` and `deletePaper` turn on for the API build in `EXAM_PAPERS_ON_API`; `readMode`, `scheduling`, `examLink`, `writtenQuestions` and `scripts` stay off (W2.12 and W2.13), and `oneStepCreate` stays on (Save draft and Save and publish are unchanged). No Supabase behavior changes.
- **Activity editing, archive, patrons and member changes on the API web build (W1.4, web half, `docs/web-on-api/activities-and-medical.md`)**: web and shared code only; no endpoint, migration or database change (it uses the routes from PR #451). `editActivity`, `deleteActivity`, `listPatrons`, `editMemberRole` and `removeMember` turn on for the API build, so Sports & activities can change an activity's details, close and reopen it, show and change its patrons, change a member's role and take a member out. "Delete" is **Archive** there (owner decision N10): the activity leaves the lists and the pages families see, nothing is deleted, and the dialog says it cannot be brought back from here. Closed activities now show in the list. The teacher page lists only the activities the teacher is patron of (worked out from the patron lists) and keeps the description, meeting times and members; adding to a closed activity is disabled with the reason (the API refuses it), and a member whose name the person may not read gets no role box or Remove button. `events` stays off (slice W2.22). The doc records five new API findings (am-7 to am-11) and brings am-3 and am-4 up to date. No Supabase behavior changes: only `ACTIVITIES_ON_API` changed.
- **Learning-material drafts, editing and archive on the API web build (W1.2 web half, `docs/web-on-api/learning-materials.md`)**: web and shared code only; no endpoint, migration or database change. Fixes a regression on the API build since the W1.2 API half (PR #452): a new material is a draft and the screens had no way to publish it, so parents and learners never saw a new material (reproduced on a throwaway API, then fixed). The create form offers *Save draft* and *Save and publish*; the list shows Draft or Published with Publish and Unpublish buttons; Edit changes title, description, class and subject (`PATCH`); "Delete" becomes *Archive* (`POST .../archive`: the record is kept, nothing is restorable; owner decision N10). Parents and learners see the published date as "Shared" instead of the creation date. `draftWorkflow`, `editMaterial` and `deleteMaterial` turn on for the API build; `filesAndLinks` stays off (no object storage yet, and the optional link `url` the API stores has no web field yet). No Supabase behavior changes.
- **Demo seeds: Term 3, 2026 now covers today (CI fix)**: the seeded Alliance and Kijani Ridge schools' current term ended on 27 November 2026, and a register may not be dated outside its term, so from 28 November the "Browser tests (local Supabase)" job (the all-present register flow) and four RLS check scripts (`afternoon_attendance`, `attendance`, `report_figures`, `integrity`) failed on every PR on the date alone. `DEMO_TERM_3` in `packages/shared/src/demo.ts` is now the one place the dates live, used by `supabase/seed.ts` and `supabase/seed-cbe.ts`, and the term runs to 4 January 2027, the day before the 2027 terms the setup e2e starts. When today passes that date the demo calendar has to move on a year. Seed data and a test comment only: no migration, function or policy changes, and nothing on `main` or on the API build is touched.
- **Inventory item editing and restoration on the new API (W1.6, `apps/api/docs/INVENTORY-STOCK.md`)**: migration `130_inventory_item_stock_edit_grants.sql` grants column-level updates for `unit`, `consumable` and `reorder_level`. Inventory item create/read responses now include purchase date, unit cost and notes. `PATCH /v1/tenants/{tenantId}/inventory/items/{itemId}` edits item metadata and stock configuration without changing tracking type or quantity; `POST .../{itemId}/unretire` restores retired items. Both require `resource.inventory.write`; updates and restorations are audited without recording notes or costs. No Supabase behavior changes.
- **Exam rename, archive and mark counts on the API build (W1.5, `apps/api/docs/EXAMS.md`)**: migration `129_assessment_exam_archive_counts.sql` adds `assessments.archived_at` and narrow title/archive UPDATE grants. `PATCH /v1/tenants/{tenantId}/assessments/{assessmentId}` renames exam-kind assessments; `POST .../{assessmentId}/archive` retains and hides exams, blocks new mark writes, and keeps existing report-card snapshots. Active assessment rows include `marks_entered`. Family results and newly generated report cards omit archived exams. Adds exam update/archive audit events; other assessment kinds and mark-correction history remain intact.
- **Activities edit, archive and association management on the new API (W1.4, `apps/api/docs/ACTIVITIES.md`)**: migration `126_activities_edit_archive.sql` adds `activities.archived_at`, column-level `activities.archived_at` / `activity_members.role` update grants, and table-level `DELETE` on the two link tables `activity_patrons` and `activity_members` only (an owner-approved exception to the "no wholesale DELETE" rule in `stage910.rlsCatalogue.test.ts`, which now names those two tables and nothing else; a patron or member is removed by deleting the link row, and `activities` itself never gets a delete privilege). `PATCH` updates activity details or its existing `active` state (close/reopen); `DELETE /activities/{id}` archives without cascading the history. Patron reads/removal and member role updates/removal are added. Archived activities leave normal and family lists. New audit events record activity, patron and member changes. No existing route, table, or permission is removed or changed.
- **Learning-paper editing and archive on the API build (W1.3, `apps/api/docs/EXAM-PAPERS.md`)**: migration `128_exam_paper_edit_archive.sql` adds `online_exam_papers.archived_at` and column-scoped updates. `PATCH /v1/tenants/{tenantId}/online-exam-papers/{paperId}` edits title, score ceiling and questions; score and question edits stop after the first attempt. `POST .../{paperId}/archive` retains and hides the paper, blocks new attempts, and lets existing attempts finish. Adds update/archive audit events; DELETE remains revoked. Existing publish and attempt contracts remain intact.
- **Learning-material drafts, links, editing and archive on the API build (W1.2, `apps/api/docs/MATERIALS.md`)**: migration `127_materials_drafts_edit_archive.sql` adds the HTTPS `url`, `published_at` and `archived_at` columns to `learning_materials` and backfills existing rows as published. New rows are drafts. Adds `PATCH /v1/tenants/{tenantId}/learning-materials/{materialId}` and `POST .../{materialId}/publish`, `/unpublish` and `/archive`; archives retain rows and disappear from school, teacher and family lists. Family reads show only published, non-archived materials. Adds material lifecycle audit events. UPDATE remains restricted to editable metadata and lifecycle columns; DELETE stays revoked. API material metadata only; file storage is unchanged.
- **Homework editing and learner details on the API web build (W1.1)**: enables editing, hand-in method, parent guides, and blank instructions on `teacher/homework`, and labels API deletion as Archive through the existing `PATCH` and archive endpoints from PR #441. Parent and learner reads now display the teacher and hand-in method; learners see only the guide's `needs` and `minutes`. This web slice adds no endpoint or database object.
- **Hidden-control cleanup (W0.7)**: removes the unused People.bulkChangeClass, People.bulkExport, and Timetable.classTimetableEditor capability flags; corrects stale Appendix B notes; and updates the roadmap count to 179 controls across 28 areas. No runtime or database behavior changes.
- **Headcounts, plan and invoice balance on each school of the platform Tenants page, API build (W0.6, platform half, `docs/web-on-api/platform-console.md`)**: web only; no endpoint, migration or database change. The school detail gains *Headcounts* (active learners, staff and guardian links from `GET /v1/platform/usage`, counts only) and *Billing* (plan, price, trial end or renewal from `GET /v1/platform/subscriptions`; unpaid total, overdue part, earliest due date and paid count from `GET /v1/platform/invoices`, with overdue worked out from the due date in Nairobi). Each read fails on its own without hiding the others. `tenantFiguresAndBilling` turns on for the API build; MRR and learner seats are split into a new `tenantMrrAndSeats` flag that stays off there (owner decision Q2: no invented figures). Also fixes "Invalid Date" on that screen (six timestamps were passed to a date-only formatter, among them the school's created date and an invitation's expiry). The Supabase platform console is unchanged.
- **Delegated organization-admin school console on the API build (W0.6, org half, `docs/web-on-api/org-console.md`)**: web only; no endpoint, migration or database change. The school detail enables console entry only when `GET /v1/rbac/permissions` confirms delegated `tenant.read`; session lookup finds the school through the caller's own organizations and rechecks the school record. The shell and page routes expose only delegated `area.*` permissions, with an organization banner and exit link. School profile access remains optional, HR is available only to a delegate with the fees area, and API requests remain subject to the server's delegation checks.

- **W1.1 API contract follow-up**: corrects the OpenAPI path for the existing homework archive route, regenerates shared API types, and records the existing academic audit classifications and creator-name response in the tests. No API route or database behavior changes.
- **RLS test fixtures**: the attendance check reuses a term covering each test date or creates a temporary term in a gap. The inventory trend check accounts for the 21 visitors in its baseline week. No live Supabase behavior changes.

- **Learner logins in People on the API build (W0.3, first PR, `docs/web-on-api/people.md`)**: adds the Login column and Create logins action using the existing student-account status and create endpoints. Login status is read for the current page only, with bounded concurrency; one-time passwords remain visible only in the create response and modal. The Supabase provisioning path is unchanged.
- **Homework editing and archive on the new API (W1.1, `apps/api/docs/HOMEWORK.md`)**: migration `125_homework_edit_archive.sql` adds `hand_in`, the optional parent guide, archive metadata, and `updated_at` to `homework_items`; instructions may now be blank. `PATCH /v1/tenants/{tenantId}/homework-items/{homeworkId}` updates allowed fields, and `POST .../{homeworkId}/archive` archives without deleting (both use `resource.academics.write`). Lists omit archived items. Parent and learner homework reads now include hand-in method, teacher name only, and guide fields; learner reads expose only `needs` and `minutes`. Audit events `academics.homework.updated` and `.archived` omit the homework text. No Supabase behavior changes; file attachments remain separate.
- **Organisation sign-up on the API build (slice S6b, `docs/web-on-api/signup.md`)**: `/signup` and `/signup/verify` open on
  `VITE_BACKEND=api` (`apps/web/src/api/ApiSignup.tsx`; no password and no web address: the platform sets the address and the first
  administrator chooses a password after approval), the sign-in page links to them, and `platform/organizations` gains a "Sign-up
  requests" tab where a super administrator approves or rejects a request and can send a new password link
  (`ApiPlatformOrgSignups.tsx`; a recent sign-in is asked for by itself). New shared module `packages/shared/src/api/orgSignupApi.ts`.
  The Supabase build is unchanged. Off until the API's `ORG_SIGNUP_ENABLED` is switched on.
- **Organisation sign-up on the new API (slice S6a, `apps/api/docs/ORG-SIGNUP.md`)**: the owner's decisions D8 (the platform
  approves; a rate-limited public route with an e-mail check) and D2 (this API's console approves and rejects). Migration
  `124_org_signup.sql`: permission `platform.org_signups.manage` (super administrators only), owner-only table
  `organization_signups` (no `tenant_id`, no privilege for the runtime role) and six SECURITY DEFINER functions. New endpoints
  `POST /v1/signup/organizations` and `POST /v1/signup/organizations/verify` (public: they store a request and prove the mailbox;
  they never create an account, an organisation or a school) and `GET /v1/platform/org-signups`, `POST .../{signupId}/approve`,
  `.../reject` and `.../reissue-setup` (super administrators, a recent sign-in for the writes). Approving creates the organisation, an
  `invited` administrator with an `org_admin` membership and a 7-day password link. New settings `ORG_SIGNUP_ENABLED` (**off by
  default**) and `ORG_SIGNUP_DAILY_CAP` (50). New audit events `org_signup.*` and `platform.org_signup.*`, hidden from schools. The
  account notifier gains three message kinds and a `configured` flag. Nothing on Supabase changes. The console.figbloom.org link
  that D2 mentions is not built (finding signup-6).
- **Leave approvals on the new API (L1)**: migration `120_hr_leave_approvals.sql` adds `resource.hr.leave_approvals`; school administrators and Leave or Fees area holders may approve, and organisation administrators need a matching area delegation. `GET /v1/tenants/{tenantId}/me/hr/leave/access`, `GET .../approvals` and `POST .../approvals/{applicationId}/decide` use the caller's own HR identity. The switch defaults off (`HR_LEAVE_ENABLED`); comments and HR response text are not audited or logged, and document URLs are forwarded only over HTTPS. This is the approvals side only: staff leave submission and HR decision events (L3/L4) must exist before enabling it for a school. See `apps/api/docs/HR-HANDOFF.md` section 10.
- **Exam papers: publish on the API build (W0.1, web only, no database or endpoint change)**: a paper made from the API-build web
  screen was never visible to learners, because the web showed it as published (`publishedAt` was its creation time) and never called
  `POST /v1/tenants/{tenantId}/online-exam-papers/{paperId}/publish`, while migration `110_student_accounts.sql` makes a new paper
  unpublished and learners read only published ones. `packages/shared/src/api/examPapersApi.ts` now reads `published_at`; the list
  shows **Draft** or **Open now** and a **Publish** button; the editor offers **Save draft** and **Save and publish** (refused with no
  questions). `examPapersCapabilities()`: `draftWorkflow` on the API build is now true, new `unpublishPaper` stays false there (the API
  has no unpublish) and new API-only `oneStepCreate` switches the API editor. The Supabase build is unchanged (`unpublishPaper: true`,
  `oneStepCreate: false`). Papers made on the API before migration 110 are unpublished and now show Draft. See
  `docs/web-on-api/exam-papers.md`.
- **People learner record tabs on the API build (W0.3, second PR, `docs/web-on-api/people.md`)**: the Fees column uses current-term invoices only for callers with Finance and academic-term read access; learner records add a bounded early sign-out history for full administrators and Attendance-area holders, and a bounded clubs and teams summary for full administrators and Activities-area holders. Unassigning archives the current class membership, and migration 101 allows a learner to rejoin a class they left. No API endpoints or database objects change; the Supabase build keeps its existing reads.
- **Published mark corrections and CBE reports on the API build (W0.4, `docs/web-on-api/grades.md`)**: the Gradebook keeps published marks read-only and adds a correction dialog that requires a reason, sends the current mark version, and uses the existing append-only `/mark-corrections` endpoint (Academics writers only). Performance and Reports now read published CBE assessments and results through class-scoped API reads; Reports shows the latest assessment by class and learning area for the selected term. No API routes, database objects or Supabase behavior change.
- **Family progress and bus updates on the API build (W0.5, `docs/web-on-api/parent-pages.md`, `student-pages.md`)**: parent and learner Results charts use the existing family-scoped results read across terms (500-row cap), including CBE levels, without staff-only reads. The parent Bus page lists the guardian's own transport notifications and marks them read using the existing endpoints. No API routes, database objects or Supabase behavior change.

On `main` or in an open PR, not live in production yet.

- **Guards for stock movements and the behaviour log**: migration `20261125000000_behaviour_inventory_guards.sql`
  fixes the three RLS-check failures on `main` since 2026-11-24.
  - `inventory_movements`, `behaviour_settings`, `behaviour_categories`, `behaviour_entries` and
    `behaviour_staff_notes` get all three audit triggers (insert, update, delete) and a `zz_<table>_same_school`
    trigger over every reference to another school table.
  - `behaviour_period` is no longer callable by signed-in users (it returned any school's term dates). It's now
    internal to `behaviour_points`, which is unchanged. Don't call `behaviour_period` from the apps; use
    `packages/shared/src/behaviour.ts`.
- **Pre-PR check and agent instructions**: `scripts/pre-pr-check.sh`, plus a "Before opening a PR into dev-staging
  or main" section in `CLAUDE.md` and `AGENTS.md`. Docs and tooling only.
- **CI runs the pre-PR check** on every PR into `dev-staging` or `main` (job "Pre-PR check (CHANGELOG rules)" in
  `.github/workflows/ci.yml`). A PR that fails it shows a red check.
- **Platform console on the new API (slices P2–P5)**: `super_admin` sign-in, platform shell (`ApiPlatform.tsx`),
  `platform/tenants` (directory, active school admins via `GET /v1/platform/schools/:schoolId/admins`, onboarding via
  `POST /v1/platform/schools`), `platform/organizations` (read-only directory + org admins via `GET /v1/platform/organizations*`,
  migration `111_platform_organizations_and_admins_read.sql`), `platform/health` (`GET /v1/platform/ops/status`),
  `platform/usage` (counts-only `GET /v1/platform/usage`, migration `112_platform_usage_counts.sql`), and
  `platform/audit` (`GET /v1/platform/audit-events`, migration `113_platform_audit_read.sql`, read-audited). Migration
  `114_platform_school_admins_read.sql` fixes the school administrators list, which always came back empty (row-level
  security hid the rows from a request with no school).
  Pages that still depend on open owner decisions remain gated behind `platformCapabilities()`.
- **Platform subscription billing API (slice S6a, migration `122_platform_billing_subscriptions.sql`)**: D3 makes the API the
  source for Figbloom's school subscriptions and KES plan prices. Owner-only `platform_subscriptions` and `plan_pricing`
  tables are read through audited-scope SECURITY DEFINER functions; no legacy placeholder prices are seeded. The
  `platform.billing.read` and `.manage` permissions are super-admin only. `GET /v1/platform/subscriptions` lists terms and
  configured prices; `PUT /v1/platform/subscriptions/{schoolId}` and `PUT /v1/platform/plan-pricing/{plan}` require recent
  password confirmation and audit every money change in the same transaction. Nothing changes the Supabase build, and
  overdue invoices do not suspend schools.
- **Platform invoices API (slice S6b, migration `123_platform_billing_invoices.sql`)**: adds an owner-only invoices table
  and `GET /v1/platform/invoices`, `POST /v1/platform/invoices`, and
  `PUT /v1/platform/invoices/{invoiceId}/mark-paid`. Create and mark-paid require recent password confirmation, audit the
  money action in the same transaction, and do not connect overdue invoices to school suspension. Nothing changes the
  Supabase build. The API table starts empty; historical Supabase invoice rows need a separate transfer before a production API cutover.
- **Platform invoices API page (slice S6c)**: routes /platform/invoices to the new API list and school directory, and
  uses API writes to create invoices and record manual payments. Overdue state comes from the due date; the page shows
  no estimated MRR or seat counts.
- **Platform subscriptions web page on the API (slice S6a)**: connects `platform/subscriptions` to the typed API reads and
  audited writes. Super admins can configure KES plan prices and edit subscription terms after the automatic recent-password
  prompt. The page shows actual configured prices and statuses without MRR or licensed-seat estimates.
- **Behaviour log on the new API, part 1 (S2a, `apps/api/docs/BEHAVIOUR.md`)**: a port of the live behaviour log, with the same rules.
  Migration `118_behaviour_log.sql`: the `discipline` admin area, permissions `resource.discipline.read`, `resource.discipline.write` and
  `resource.behaviour.record` (teachers), tables `behaviour_settings`, `behaviour_categories`, `behaviour_entries` and
  `behaviour_staff_notes` (forced row security, an entry is only ever voided or followed up). Routes under
  `/v1/tenants/{tenantId}/behaviour`: `settings`, `categories` (create, edit, archive, defaults), `entries` (record for 1 to 80
  learners, list, void), `points`, `classes`, `recorders`. Nothing live changes; the web pages follow in S2c and S2d. The area is not
  delegable to an organisation administrator until the owner decides. Incidents, notices and the family reads are part 2.
- **Behaviour log on the new API, part 2 (S2b, `apps/api/docs/BEHAVIOUR.md`)**: migration `119_behaviour_family_notice.sql` (one
  narrow definer function, `behaviour_notice_family_users`). `PUT /v1/tenants/{tenantId}/behaviour/entries/{entryId}/incident` (the
  office's follow-up), in-app notices to the class teacher and the family when a serious entry is recorded, and
  `GET /v1/tenants/{tenantId}/me/children/{learnerId}/behaviour` (a parent's child, a learner's own record). A behaviour entry
  recorded as an incident with no category may carry 0 points. Nothing live changes.
- **Behaviour log on the API build (S2c and S2d, `docs/web-on-api/behaviour.md`)**: `admin/behaviour`, `teacher/behaviour`,
  `parent/behaviour` and `student/behaviour` now open on the API build (`apps/web/src/api/pages/behaviour.pages.tsx`), and the
  behaviour tab of a learner on the People page is on (`peopleCapabilities().learnerBehaviour`). The shared functions in
  `packages/shared/src/behaviour.ts` branch on `onApi()`; the Supabase build is unchanged (`fetchFamilyBehaviour` is the three reads the
  component made before). Nothing live changes.
- **`main` brought into `dev-joe`** (PR `sync/main-into-dev-joe`). Nothing live changes. On the API build the paged Fees and
  Inventory screens from #375 now work too (`feesPaging.ts`, `inventoryPaging.ts` answer from the API's own lists and page them
  in the browser); the stock overview, the behaviour log and the HR & Payroll screens stay Supabase-only and are hidden on the
  API build until their slices land (`inventoryCapabilities().stockMovements`, `peopleCapabilities().learnerBehaviour`,
  `docs/handoffs/WEB-ON-API-ROADMAP.md`). `HrLaunch.tsx` asks `hasSession()` instead of calling `supabase()` (same answer).
- **HR & Payroll hand-off on the new API (slice H1, API only)**: the `open-hr` actions on `apps/api`, off by default
  (`PLATFORM_HANDOFF_ENABLED` plus the four `PLATFORM_*` settings). Supabase and the web are unchanged.
  - `GET /v1/tenants/{t}/me/hr/handoff-status` (`{enabled, connection, requested_at, can_request_hr}`),
    `POST .../me/hr/handoff-request` (`{requested_at}`, 409 `already_connected`) and `POST .../me/hr/handoff` (`{url, expires_at}`,
    https only, the one-time link never logged or audited). Audit kinds `hr.handoff.opened` and `hr.handoff.requested`.
  - `GET /v1/platform/schools` and `/{schoolId}` gain `hrRequestedAt` and `hrRequestedBy` (the account's id).
  - Migration `117_hr_handoff.sql`: permission `resource.hr.handoff` (school admins and the Fees area; never Figbloom staff;
    org admins only with an `area.fees` delegation), `platform_school_links.platform_tenant_id` and a column-level `UPDATE` of
    its three HR-answer columns, `tenants.hr_requested_at` / `hr_requested_by` with the definer `hr_record_request()`, and
    `school_audit_events` filing `hr.handoff.*` under access.
  - Design and differences from the live rules: `apps/api/docs/HR-HANDOFF.md` section 9.
- **HR & Payroll on the API build (slice H2, web only)**: the same HR screens run on `VITE_BACKEND=api`. Nothing live changes:
  the Supabase paths of `hrHandoff.ts` are as before, and no database object or endpoint is added or changed. Off until the owner
  switches the hand-off on for the API (H1).
  - `hrHandoff.ts` (`fetchHrStatus`, `requestFigbloomHr`, `requestHrLink`, `fetchHrHandoffStatus`) gains `onApi()` branches over the
    three routes of H1 (`packages/shared/src/api/hrHandoffApi.ts`). `requestHrLink`'s `expires_at` is now `string | null`. The API's
    five new error codes are in `api/errors.ts`.
  - The "HR & Payroll" side item is in the API build's admin, teacher and staff consoles (`sideActions` in `ApiConsole.tsx`: the
    only edit to that file), shown only while the API says the hand-off is on; `admin/hr` (`api/pages/hr.pages.tsx`) and the
    top-level `/hr/launch` (`api/ApiHrRoutes.tsx`) are registered for the API build.
  - The school's audit log words `hr.handoff.opened` and `hr.handoff.requested` as the Supabase build does (`auditApi.ts`).
    `platform/tenants` shows which schools asked for HR & Payroll (`hrRequestedAt`, `hrRequestedBy`): a badge, a filter and a block in
    the detail.
  - Write-up, findings `hr-handoff-1` to `-9` and what was not verified: `docs/web-on-api/hr-handoff.md`.
- **Stock movements on the new API (slice S1a, `apps/api` only)**: a port of the live "stock in and out" feature, same
  rules (`apps/api/docs/INVENTORY-STOCK.md`, which also lists what differs and why). Migration
  `115_inventory_movements.sql`: `unit`, `consumable`, `reorder_level` on `inventory_items`; table `inventory_movements`
  (insert-only, forced RLS) with the `inventory_movements_apply` trigger that moves the count under a lock on the item.
  New endpoints `POST` and `GET /v1/tenants/{t}/inventory/movements` and `GET /v1/tenants/{t}/inventory/stock-levels`
  (existing `resource.inventory.read` / `.write`); `POST /inventory/items` takes the three new columns and a stock line may
  start at 0. New audit event `inventory.movement.recorded`. Nothing on Supabase or the web changes.
- **Stock reports on the new API (slice S1b, `apps/api` only)**: migration `116_inventory_stock_reports.sql` ports the
  live report functions (`inventory_ledger`, `inventory_usage`, `inventory_spend_by_month`, `inventory_cost_per_meal`,
  `inventory_stock_levels`, `inventory_headcount`, `inventory_consumption_flags`, `inventory_price_on`,
  `inventory_qty_text`) as SECURITY INVOKER functions with the same maths (checked row for row against the live text), plus
  `inventory_assert_tenant` and `inventory_headcount_days`. New read endpoints `GET /v1/tenants/{t}/inventory/reports/`
  `ledger`, `usage`, `spend-by-month`, `cost-per-meal`, `headcount` and `flags` (`resource.inventory.read`; flags default
  to the last 8 weeks). `GET /inventory/stock-levels` now reads `inventory_stock_levels`. The AI `stock_insights` task is
  not ported: it needs a change to the Bloom contract (`apps/api/docs/INVENTORY-STOCK.md`).
- **Stock screens on the new API build (slice S1c, web only)**: the Stock & kitchen tab, its nine pages
  (`admin/inventory/stock/:section`, no menu entry of their own), Receive / Use / Stock-take and an item's movement history now
  run on `VITE_BACKEND=api`, on the endpoints of slices S1a and S1b (`packages/shared/src/api/stockApi.ts`, branches in
  `inventoryStock.ts` and `inventoryPaging.ts`; `inventoryCapabilities().stockMovements` is on). Nothing on Supabase changes.
  Hidden on the API build, with the reason in `docs/web-on-api/inventory.md`: the AI briefing (`stockInsights`: not in the
  Bloom contract), editing an existing item's unit, consumable flag or reorder level (`editItem`: no item PATCH), and, on
  the Uniforms page, what was billed to families and uniforms that came back (`chargeToFees`, `issueHistory`). A report
  period is cut to 366 days (`reportMaxDays`), "This term" is left out when the person may not read the term's dates (`termDatesNeedAcademics`), and
  the Clinic page says sick-bay medicine is recorded by hand (`sickBayUsesStock`), as the API's sick bay does not take it
  from stock. A new stock line may start at 0 on the API build.
- **Platform incidents on the new API (slice S5, `apps/api/docs/PLATFORM-CONSOLE.md` section 7.1)**: the
  owner's decision D5, a hand-typed incident list for Figbloom staff. Migration `121_platform_incidents.sql`: permission
  `platform.incidents.manage` (super admins only), owner-only table `platform_incidents` (no `tenant_id`, no privilege for the
  runtime role) and three SECURITY DEFINER functions (`platform_incidents_list`, `platform_incident_declare`,
  `platform_incident_resolve`). New endpoints `GET` and `POST /v1/platform/incidents` and
  `POST /v1/platform/incidents/{incidentId}/resolve`; the two writes need a recent sign-in. Audit events
  `platform.incident.declared` and `platform.incident.resolved`. A second resolve changes nothing. The existing hand-typed
  `platform/incidents` page now uses these API endpoints on the API build; the Supabase build is unchanged.
- **School setup on the API build: classes and subjects (slice W0.2, web only, `docs/web-on-api/setup-classes-subjects.md`)**: on
  `VITE_BACKEND=api`, `setupCapabilities()` turns on `changeClassTeacher`, `deleteClass`, `classRoom`, `editSubject`, `subjectDetails`
  and `changeSubjectTeacher`, using what migration 101 already added (`PATCH` and `POST .../archive` on classes, `PATCH` on subjects,
  `PATCH` and `POST .../archive` on teaching assignments). "Delete" on a class is an archive there: the button says Archive, the API
  refuses while a learner is in the class, and there is no restore. "Add from KICD" is split into its own flag, `kicdCatalogue`
  (true on Supabase, false on the API). Two API-only controls are added behind their own flags, `editClassRoom` and
  `editSubjectLevelAndCore`. Still hidden on the API build: `promoteClass`, `classTimetable`, `feeSetup`, `schoolCrest`,
  `aiSettings`. Nothing on Supabase changes, and no database object or endpoint is added or changed.

- **Attendance fixes (FIG-1406, FIG-1407, FIG-1408)**: on `main` since 2026-11-10 but **left out of production on
  purpose** until they're reviewed. Production doesn't have these migrations yet:
  - `20261110160000_group_present_today_counts_late.sql`
  - `20261110170000_attendance_class_is_learners_class.sql`
  - `20261110180000_attendance_follows_class_moves.sql`
  - `20261110190000_register_keeps_original_taker.sql`

  Code on your branch must work **with and without** them.
- **Bus tick change (FIG-770, `48118fe`)**: on `main`, not deployed. Production `bus-tick` is still at `9d5e572`.
- **#393 Performance round 2** (open): migration `20261124500000_perf_round2.sql` for activities, stock analytics,
  `my_students` and the remaining per-row checks. Database only.
- **#390 Stock flags and paging** (open): stock flags always use the last 8 weeks, failed sections retry, and paging
  resets before refetching. Web only. Held back until after the 2026-11-25 demo.

## 2026-11-24

Everything here is live in production: database migrations, edge functions (on both AWS Lambda and the database
server's edge runtime), and the web app on Vercel. **None of it is on `dev-staging` or `dev-joe` yet.** Both
branches split from `main` at `c15189a` (PR #322, 2026-11-13).

### Behaviour and discipline log (#378)

Merit and demerit points that each school sets up.

- **Migration**: `20261124400000_behaviour_log.sql`
- **Tables**: `behaviour_settings`, `behaviour_categories`, `behaviour_entries`, `behaviour_staff_notes` (all with
  RLS and audit triggers)
- **Functions (RPC)**:
  - `record_behaviour(p_student_ids uuid[], p_kind text, p_category_id uuid, p_points int, p_note text, p_staff_note text, p_occurred_on date, p_subject_id uuid, p_severity text) returns int`
  - `void_behaviour_entry(p_id uuid, p_reason text)`
  - `set_behaviour_incident(p_id uuid, p_action text, p_status text, p_parent_notified boolean)`
  - `add_default_behaviour_categories(p_tenant uuid) returns int`
  - `behaviour_period(p_tenant uuid, p_reset text, p_on date)`
  - `behaviour_points(p_student_ids uuid[], p_on date)`
  - `my_taught_student_ids()`, `my_behaviour_family_kinds()`, `is_admin_area(p_area text)`
- **Triggers**: `behaviour_entry_prepare` (before insert), `behaviour_entry_notify` (after insert, notifies the
  family)
- **New admin area**: `discipline` (`packages/shared/src/adminAreas.ts` and
  `supabase/functions/_shared/adminAreas.ts`)
- **Rules**:
  - Points mode per school: merits only, demerits only (counted down from a starting balance), or both.
  - Points reset per term, per year or never.
  - Any teacher of the learner can record an entry. The office manages it through the `discipline` area.
  - Parents see what the school allows: merits always, demerits and incidents only if the school turns them on,
    staff-only notes never.
- **Shared code**: `packages/shared/src/behaviour.ts`
- **Screens**: `admin/Behaviour.tsx`, `teacher/Behaviour.tsx`, `parent/Behaviour.tsx`, `student/Behaviour.tsx`
- **RLS checks**: `supabase/rls-checks/behaviour_log.sql`

### RLS: work out rights once per query, not once per row (#374)

A performance fix with no change in who can see what. The bursar's invoice list went from 2,261 ms to 8 ms in
production.

- **Migration**: `20261124300000_rls_once_per_query.sql`
- **New set-returning helpers**, which are now the way to write policies:
  - `my_administered_tenant_ids()`
  - `my_perm_tenant_ids(p_area text)`
  - `my_office_tenant_ids()`
  - `my_guardian_student_ids()`
  - `my_teaching_pairs()` returns `(class_id, subject_id)`
- **Policies rewritten** (same rules, new helpers) on `students`, `fee_invoices`, `payments`, `payment_proofs`,
  `fee_items`, `classes`, `guardians`, `profiles`, `attendance`, `marks`, `cbe_results`, `cbe_assessments`, `exams`,
  `teaching_assignments`, `mark_publications`, `inventory_items`, `inventory_issues`, `inventory_movements`,
  `sick_bay_visits`, `visit_medications`.
- **Important for branches**: a migration on your branch that re-creates any of these policies the old way undoes
  this fix. Redo it with the helpers above.
- **RLS checks**: `supabase/rls-checks/rls_once_per_query.sql`

### Inventory: stock in and out, stock overview, flags and AI insights (#360, #375)

- **Migration**: `20261124200000_inventory_movements.sql`
- **New columns on `inventory_items`**: `unit` (text), `consumable` (boolean, default false), `reorder_level` (int)
- **New table**: `inventory_movements`
  - `kind`: `received`, `used`, `wasted` or `adjusted`
  - other columns: `quantity`, `unit_cost_cents`, `supplier`, `reference`, `occurred_on`, `purpose`, and meals
    served
  - The `inventory_movements_apply` trigger keeps stock levels up to date.
- **Functions (RPC)**, all granted to `authenticated`:
  - `inventory_ledger(p_tenant_id, p_from, p_to)`
  - `inventory_usage(p_tenant_id, p_from, p_to, p_bucket default 'week')`
  - `inventory_spend_by_month(p_tenant_id, p_from, p_to)`
  - `inventory_cost_per_meal(p_tenant_id, p_from, p_to, p_bucket default 'month')`
  - `inventory_stock_levels(p_tenant_id, p_as_of default current_date)`
  - `inventory_headcount(p_tenant_id, p_from, p_to)`
  - `inventory_consumption_flags(p_tenant_id, p_from, p_to)`
  - `inventory_price_on(p_item_id, p_day)`, `inventory_qty_text(p_qty, p_unit)`, `inventory_may_read(p_tenant_id)`
- **New AI task `stock_insights`** in `ai-assist`: the caller sends only a period. The function reads the figures
  with the caller's own rights, and the result contains item names and numbers, never people. The
  `ai_usage_task_check` constraint now allows it.
- **Shared code**: `packages/shared/src/inventoryStock.ts`, `inventoryPaging.ts`
- **Screens**: `admin/InventoryStock.tsx`, `InventoryStockPages.tsx`, `InventoryFlags.tsx`, `InventoryTrends.tsx`,
  `inventoryStockData.ts`
- **#375 web**: lists are paginated and cached (Fees through `packages/shared/src/feesPaging.ts`), and the stock
  overview widgets open their own pages with charts.
- **RLS checks**: `supabase/rls-checks/inventory_movements.sql`

### M-Pesa: per-school allowlist, confirmation retry and the "check" action (#366, #372)

- **`mpesa-stk-push`**:
  - **New action** `{ "action": "check", "payment_id": "<id>" }`, which answers `{ payment_id, status }`. The paying
    app calls it about every 15 s while it waits. Daraja is only asked about prompts at least 20 s old, at most 6
    times a minute per payment. Anyone who can read the payment may call it. It never sends a new prompt.
  - **`DARAJA_TENANTS`** (function setting): when it's set, only those schools can raise a prompt or be credited.
    Every other school gets the same `503 "M-Pesa payments aren't set up for this school yet."` as a school with no
    M-Pesa settings. In production it is set to the Kijani Ridge demo school only, on the Daraja sandbox.
  - If an earlier prompt turns out to be paid, it is now settled right away and the endpoint answers `409`.
- **`mpesa-callback`**: when Daraja's STK query is busy (429), the confirmation is retried with backoff.
- **New shared helpers**:
  - `supabase/functions/_shared/mpesaSettle.ts`: `settleFromDaraja`, the one place a payment is settled, used by
    both functions.
  - `_shared/daraja.ts`: `darajaTenants`, `tenantMayUseDaraja`, retrying `queryStk`.
- **Shared code**: `packages/shared/src/mpesaPay.ts`
- **Warning**: the Daraja sandbox took **real money** from a real phone in testing. Never describe it as free.

### HR and Payroll: connect page, Request Figbloom HR, open HR in a new tab (#355)

- **Migration**: `20261124100000_hr_request.sql`
  - **New columns on `tenants`**: `hr_requested_at`, `hr_requested_by`
  - **New function**: `platform_record_hr_request(p_tenant_id, p_profile_id)`
  - **Changed function**: `platform_console_schools(p_school_id)`, which now returns the HR request for the
    console. Service role only.
- **`open-hr`**: takes `POST {"tenant_id", "action"?: "open" | "status" | "request"}`
  - `status` returns `{enabled, connection, requested_at, can_request_hr}`. `connection` is one of `not_connected`,
    `setting_up`, `connected` or `unknown`.
  - `request` returns `{requested_at}` and records the school's request for HR. It answers `409 already_connected`
    if HR is already on.
  - `open` (the default) returns `{url, expires_at}`, a one-time sign-in link into HR.
- **`platform-schools`**: the console now sees the HR request.
- **`_shared/platformClient.ts`**: new `getTenantModule(id, module)` and `getTenantLink(id, module)`.
- **Screens**: `hr/HrLaunch.tsx`, `HrLaunchView.tsx`, `HrPayroll.tsx`, `HrPayrollViews.tsx`
- **Shared code**: `packages/shared/src/hrHandoff.ts`
- **RLS checks**: `supabase/rls-checks/hr_request.sql`

### Demo seeders (#365)

- `supabase/seed-kijani-full.ts` and `supabase/seed-kijani-behaviour.ts` fill the Kijani Ridge demo school.
- Both are idempotent, touch only Kijani, and use `@kijaniridge-demo.invalid` addresses. Nothing they create sends
  SMS, email or push.
- Don't point them at any other school.

## Missing from apps/api on dev-joe

Checked against `dev-joe` on 2026-11-25. The new API has to cover these before the web app uses it for these
screens:

| Live feature | What `apps/api` has | What's missing |
|---|---|---|
| Behaviour log | All of it: settings, categories, recording, voiding, points, staff notes (S2a, migration 118), incidents and their follow-up, the notices, the family and learner read (S2b, migration 119) | Nothing (the web pages still run on Supabase) |
| Inventory stock | `items` and `issues` routes | Stock movements (in, used, wasted, adjusted), `unit` / `consumable` / `reorder_level`, the ledger, usage, spend, cost per meal, stock levels, headcount and flags reports |
| AI stock insights | `ai/query` | The `stock_insights` task |
| M-Pesa | STK push and query in `finance.ts`, callback in `mpesa.ts` | The `DARAJA_TENANTS` allowlist, and retrying the STK query when Daraja answers 429 |
| HR and Payroll | `GET .../me/hr/handoff-status`, `POST .../me/hr/handoff-request`, `POST .../me/hr/handoff` (slice H1, off by default) | Nothing: the web screens run on it (slice H2, `docs/web-on-api/hr-handoff.md`). Switching it on for a real school needs the owner's answers on ids, credentials and network (`HR-HANDOFF.md` section 6) |
| Console: HR requests | `GET /v1/platform/schools` with `hrRequestedAt` / `hrRequestedBy` (slice H1) | Nothing: `platform/tenants` on the API build shows it (slice H2) |
| RLS performance | Its own RLS (`apps/api/migrations`) | Make sure the new policies don't check rights per row either |

## Catching up with main

`dev-staging` and `dev-joe` are 16 commits (8 PRs) behind `main`. To bring them up to date:

```bash
git checkout dev-joe && git pull
git checkout -b fix/bring-main-into-dev-joe
git pull origin main          # fix any conflicts here
git push -u origin fix/bring-main-into-dev-joe
gh pr create --base dev-joe --title "Bring main into dev-joe" --body ""
```

Do the same for `dev-staging`, with the PR going into `dev-staging`. That PR needs Mike's approval.

Before you merge, check these things your branch has that clash with `main`:

- **Early sign-out and afternoon attendance migrations** (`20261106000000`, `20261106000100`, `20261106000200` and
  `20261106060000`) are dated **before** migrations that are already live. Rename them to a timestamp after the
  newest on `main` (see rule 4) before they go to `main`.
- **New attendance policies** (`attendance_settings_*`, `attendance_afternoon_*`) should use the helpers from #374.
- **`20261110160000_group_present_today_counts_late.sql` was edited on your branch** (commit `99e7ccf`, 2026-11-21)
  so that it uses `attendance_afternoon` and `attendance_percentage_mode`. Once the `20261106*` migrations are
  renamed to later dates, that file runs **before** those tables exist and the deploy fails. Undo the edit (bring
  the file back exactly as it is on `main`), and put the reconciled `refresh_organization_tenant_summary` in a new
  migration dated after the renamed ones.
- **`term_class_figures`** is re-created by your migrations. Make sure it still works with the four pending
  attendance migrations above, both with and without them.

## Earlier history

Everything before 2026-11-13 is shared by `main`, `dev-staging` and `dev-joe`. See `git log` and the merged PRs on
GitHub.
