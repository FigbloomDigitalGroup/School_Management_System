# School setup: classes and subjects

Part of [the web app on the new API](../WEB_ON_THE_NEW_API.md), which explains why each area has its own file.

Pages: `admin/classes` (with the Subjects window of each class), `admin/subjects`, and the "Assign class teachers" step of the
setup checklist on `admin/settings`. Capability flags: `setupCapabilities()` in `packages/shared/src/capabilities.ts`. The API
side is `api/setupApi.ts`, behind the functions of `schoolSetup.ts`. The API work is migration 101
([api-gap-fixes.md](api-gap-fixes.md)); this slice is the web side of it. No change to `apps/api`.

## What works on the API build

| Control | Endpoint | Rules the person meets |
|---|---|---|
| Change or clear a class's teacher (Classes list, and the checklist step) | `PATCH /classes/{classId}` with `class_teacher_staff_id` (null clears) | the new teacher must be an active member of staff (400) |
| A class's room: shown, entered when the class is made, edited in the list | `room` on `POST` and `PATCH /classes` and on every class read | up to 64 characters; blank clears it |
| Archive a class (the button the Supabase screens call Delete) | `POST /classes/{classId}/archive` | refused (409) while an active learner is in it; its teaching assignments end; can be restored (next row) |
| Restore an archived class (Classes page, "Archived classes" list under the table, `restoreClass`) | `POST /classes/{classId}/restore`; the list reads `GET /classes?academicYearId=&active=false` | 400 when it is not archived; only the class comes back: its teachers and learners stay off it and the screen says so (migration-free; a step beyond owner decision N10, for classes only) |
| Archive a subject (Subjects page, Archive on each row, `archiveSubject`; archived ones are listed apart) | `POST /subjects/{subjectId}/archive`; the list reads `GET /subjects?active=false` | its teaching assignments and timetable periods end, every record that names it is kept, its code stays taken, no restore; an archived subject cannot be edited, given a teacher or timetabled (400) |
| Archive a term made by mistake (School settings, Term dates step, "terms this year", `archiveTerm`) | `POST /academic-terms/{termId}/archive` (migration 192) | refused (409) for the current term and for a term any record names (the message says what); an archived term leaves the lists and gives its number back; no restore |
| A subject's level, years and core flag: shown, entered when the subject is made | `education_level`, `min_form_level`, `max_form_level`, `is_core` on `POST /subjects` and on every subject read | years 1 to 12, and inside the level's own years when a level is set (400) |
| Edit a subject (name, code, years; on this build also level and core) | `PATCH /subjects/{subjectId}` | a code another subject has (409); an archived subject cannot change (400) |
| Change a subject's teacher in a class | `PATCH /teaching-assignments/{assignmentId}` (same id, so timetable slots keep their link) | the new teacher must be an active member of staff (400) |
| Clear a subject's teacher in a class | `POST /teaching-assignments/{assignmentId}/archive` | none; a new teacher can be named straight away |

All of them need `resource.academics.write`. The error sentences come from the API and reach the person as they are
(for example "The class still has 1 learner. Move them to another class first.").

## What differs from the Supabase screens

- **Archive, not delete.** On the API build the button says "Archive". The confirmation says the class leaves the list, its teachers
  are taken off it, its timetable and history are kept, it can be brought back from "Archived classes" (its teachers and learners are not put back), and a class that still has learners cannot be
  archived. The screen also checks the roll first and says how many learners to move; the API's own 409 is the last word. The
  Supabase build keeps "Delete" and its wording (`archives = onApi()` in `Classes.tsx`).
- **Two controls that the Supabase screens never had**, offered on the API build only, each behind its own flag:
  - `editClassRoom`: the Room column is a field you can change in the list (saved on Enter or when you leave it).
  - `editSubjectLevelAndCore`: a subject's row gets a Level select and a Core box next to its name, code and years.

  The Supabase screens showed a class's room but never changed it, and never changed a subject's level or core flag once it was made.
  Both flags are false on Supabase, so that build is unchanged. The shared functions `setClassRoom` and `updateSubject` (with the
  optional `level` and `isCore`) work on both backends; the Supabase paths are tested but no Supabase screen calls them.
- **A class's subject list follows the subject's years**, as on Supabase: a subject whose level or years leave the class out is not
  listed in that class's Subjects window, unless it already has a teacher there (so the teacher can still be changed or cleared).
- The teacher lists hold active teachers only (staff whose classification is "teacher").

## Still hidden on the API build, and why

| Flag | Why |
|---|---|
| `kicdCatalogue` ("Add from KICD") | on, and working on the API: the picker lists the KICD learning areas the API serves (`GET .../curriculum-reference?entryKind=learning_area`: an unverified list of KICD learning-area titles for every level, from Pre-Primary to Senior School with its pathways (78 since migration 182; titles, years and pathway only, no strands), not a catalogue the school links to; D6: each school keeps its own learning areas). Adding a choice makes the SCHOOL'S OWN learning area from the entry (under the school's "Added from the KICD reference list (Subjects page)" provenance; reused if the school already has an area with the entry's code, or the same name at that level), then the subject (a short code from the title), then links them (`PUT .../subjects/{subjectId}/learning-area`); `createSubject(s)` takes a `learningAreaId` on the API and links after making the subject. `fetchKicdChoices` and `addSubjectsFromKicd` (`kicdChoices.ts`) are the two calls the picker makes on either backend; on Supabase they are the old catalogue read and the old one-request insert. |
| `subjectLearningArea` (API only) | a "Learning area" choice on each subject in the Subjects list: Not linked, one of the school's learning areas, or "+ Make <subject> a learning area" (made from the subject's code, name, level and core flag under the school's own "Added from the Subjects page" provenance, then linked; left out when an area already has that code). It saves at once with `PUT .../subjects/{subjectId}/learning-area` (null unlinks) and is left out of the row when the area list is refused (it needs Academics read). Supabase has no such choice: it links a subject when it is made from the KICD catalogue. |
| `schoolCrest` | needs file storage |
| `aiSettings` | the API has no explicit Bloom on/off setting |

## Promoting a class (`promoteClass`, on since W2.15, web half)

The Promote link in the Classes list opens `PromoteClassOnApi` (`apps/web/src/screens/admin/`), which makes ONE call, `POST .../classes/{classId}/promotion` (`apps/api/docs/CLASS-PROMOTION.md`), through `apiPromoteClass` (`packages/shared/src/api/setupApi.ts`). The Supabase window is unchanged.

- **Rows.** "Stay in {class} (not moved)" (the learner is not named in the call), "Repeat — same year-group next year ({class}, {year})", a class of a later academic year (grouped by year in the list), "Graduating" and "Leaving". Graduating rows are sent as `graduates` (the API stores reason `graduated`) and Leaving rows as `leavers` (reason `left`); both are archived. `graduates` is left out of the body when nobody graduates, so an API from before it still accepts the call. Owner decision of 5 Dec 2026 (`apps/api/docs/CLASS-PROMOTION.md` question 6): the reason is stored.
- **Repeat** (`repeatTargetFor`, `packages/shared/src/promotion.ts`; owner question 8 answered 5 Dec 2026: repeaters read as a move into next year's class of the same year-group). It puts the learner in the class of the SAME year-group (the same level and year, not the next one) in the earliest later year that has one, the same stream first (and, in senior school, the same pathway before the first class of the list), found the way the default target is found. It works at the top of the school too (Form 4 repeats Form 4, where the default is Graduating). Its value is that class's id, which is exactly what picking the class from the list sets, so the plan, the call and the Idempotency-Key are the same either way (the select shows "Repeat" for a row holding that class, being the first option with that value). When no later year has a class of the year-group (the bottom and top year-groups, until their class is made; or no next year at all) the choice is shown disabled, "Repeat is not available: Next year has no class for this year-group yet. Set up next year first.", and no other year-group is offered in its place. The default targets do not change.
- **Safe defaults** (`defaultPromotionTarget`, `packages/shared/src/promotion.ts`): the next year-group's class in the earliest later year that has one, the same stream first; Graduating only at the top of the school; **Stay** when there is a next year-group but its class has not been made. A class is never defaulted off the roll because next year's classes are missing.
- **One read, and who may open it.** The window is built from ONE call, `GET .../classes/{classId}/promotion-roster` (`apiFetchPromotionRosterRead`; `promotionWindowFromRoster`, `packages/shared/src/promotion.ts`, maps it): the class, its active learners, the later academic years and the active classes in them. It works for an Academics-only administrator and for the CLASS TEACHER of the class, neither of whom can build the window from the lists of classes, memberships and learners (the reads below, `apiFetchPromotionRoster` and `apiFetchPromotionTargets`, are no longer used by the window and are kept only with their tests). **Teacher entry:** on My classes (`teacher/classes`, API build, `promoteClass` on) a row where the person is the CLASS TEACHER (the role badge) gets a Promote button that opens the same window; a subject teacher gets none (the API would refuse and audit it). **The People right:** the API refuses `leavers` and `graduates` unless the person also holds `resource.learner.write` (a class teacher does not by default: `CLASS_TEACHER_NEEDS_LEARNER_RIGHT_TO_TAKE_OFF_ROLL`). The window reads the person's own permission list (`GET /v1/rbac/permissions`, `apiMayTakeLearnersOffRoll`; unreadable counts as no) and, without that right, offers no Graduating or Leaving, says "Graduating and leaving are done by the school office.", makes the top of the school default to Stay, and never sends `graduates` or `leavers` (`planPromotion(..., { mayTakeOffRoll: false })`). **Cut short:** when the read says `truncated` (over 500 learners, 500 target classes or 100 years) the window says so and shows no learners and no Apply.
- **Targets** (the window's years and classes come from the roster read above). With none, the window says so and points to the Classes page; leavers-only is still a legal call for someone with the People right.
- **Not on the API build:** the "promote if exam mean" control (no API read). **The families are told by the call itself:** the window ALWAYS sends `notify_families: true` (`promotionCallInput`; no opt-out, because Supabase's window always told them), the idempotency signature covers it, and the toast adds "N notices sent." (or "1 notice sent."; for 0, the plain "No one could be reached with a notice (no guardian or learner login linked)."; an answer without `notices`, an API from before migration 149, gets the sentence it always got). The words under the title say who is told (each guardian and the learner's own login), that a learner moved into a class of the same year-group (a repeat) is announced as repeating, that a learner left at Stay is not named and not told anything, and that the current academic year is changed separately; the confirm sentence ends with "Each guardian and each learner's own login will get a notice in the app." **Deploy order: the API with migration 149 (#546) must be live before a web build that sends `notify_families`** (an API from before it refuses the unknown field).
- **Apply** sends movers grouped by target class, the graduates and the leavers, with an `Idempotency-Key` made per click and kept for a retry after no answer (same key, same body; the key's signature covers `graduates`, so moving a learner from Leaving to Graduating is a new request); over 500 learners (movers, graduates and leavers together) is said before any request. The API's own sentences reach the person (409: close and reopen the class; 403 with graduates or leavers: the People right is needed too). The confirm sentence is "Move 2 up, take 1 off the roll. 3 stay." while nobody graduates, and "Move 2 up, graduate 1, take 1 off the roll as leaving the school. 3 stay." once someone does; the counts above the list say "leaving the roll" until then and "graduating" and "leaving the school" after; the toast is "2 moved up, 1 taken off the roll." or "2 moved up, 1 graduated, 1 left the school.", read from the API's `departures`.
- **Where next year's classes come from: "Set up next year" (`nextYearClasses`, API build only).** `apiCreateClass` and `apiCreateClasses` make classes in the CURRENT year only, and "Start a term" makes its year current, so the Classes page gets a **Set up next year** button that makes next year's classes before anyone is promoted. It does not need the API changed: the API makes a year without making it current (`POST /academic-years`), accepts a class in a non-current year, and refuses a used class name in a year (409), so a second run is safe.
  - **Target year.** The calendar year after the current one. If the school has it, it is used as it is; if not, `apiEnsureAcademicYear` makes it (label = the number, 1 January to 31 December, the convention `apiStartTerm` uses) and does NOT make it current. A second call finds it.
  - **Plan** (`planNextYear`, `packages/shared/src/nextYearPlan.ts`, no network): one row per active class of the current year for the year-group above it (and a second row for the same year-group again where nothing else makes it, next bullet). The year-group one up through `nextYear` (PP2 to Grade 1, Grade 6 to Grade 7, Grade 9 to Grade 10), the same stream, pathway and room, the name made as the Classes page makes one (`standardClassName`; a school's own pattern is kept where the old year-group is in the name, `nextClassName`), editable. NOT copied: the class teacher, subjects, teaching assignments, the timetable. The top of the school (`nextYear` is null) and a class whose year above is a level the school does not teach (`levelsForTenant`) are listed greyed and get no proposal. A class next year already has (same level, year-group, pathway and stream, or the same name) is "Already made" and disabled. Next year's classes are read with `listClasses` (`apiFetchNextYearSetup`), never guessed.
  - **The same year-group again (added 5 Dec 2026, owner-approved).** A class one year-group up feeds only the years above the school's first, so Form 1 (or PP1, or Grade 7 of a junior-only school) would have no class next year, new learners would have nowhere to go, and the Promote window's **Repeat** could not work there. So the plan also proposes, for every active class of this year, the SAME year-group again (stream, pathway and room copied; class teacher, subjects and timetable not), unless it is covered: next year already has an active class with the same level, year-group, pathway and stream (case and spaces ignored in the stream), or another row of the plan makes exactly that class (the usual case: the class one year-group below). So the extra rows are the entry year-group, and a stream or pathway that has no counterpart below it. Rows carry `purpose`: `above` (as before), `intake` (shown "New intake": no year-group below is taught here, `hasYearBelow` in `levels.ts`, which uses `previousYear` and the school's levels, so 8-4-4 and CBE tracks stay apart) or `repeat` (shown "For learners who repeat"). Ticked by default, editable name, untickable; the name is the standard one for that year-group and stream, or the school's own pattern kept (`nextClassName` with the same year-group). No "Already made" row is shown for these: a class that is there is just not proposed. Two classes of this year with the same shape share one row. A graduating class (Form 4) keeps its row; its Form 4 next year is normally made from Form 3, so no extra row appears at the top. Because two rows can now come from one class, every row has a `key` (the class id, plus `:again` for this row) and the window's ticks, names and name problems are keyed by it. Running it again proposes only what is still missing. Limits: unticking the row for the year above also removes what the plan counted on for that year-group (the plan does not know the person unticked it); a pathway class is named without its pathway, so a Grade 10 STEM and a Grade 10 with no pathway in the same stream are proposed with the same name and the window asks for one to be renamed.
  - **Apply** (`apiSetUpNextYear`): the year if needed, then the ticked classes one by one (`apiCreateClassesInYear`), stopping at the first refusal with `partialFailure`'s "N of M classes were added" sentence; the window reads again and Apply makes the rest. Names are checked before any request (blank, over 64 characters, used by a class of the year, used twice in the window). It touches no learner and does not make the year current; "Start a term" does that when everyone has moved.
  - **Notices that name it:** the Promote window's empty state ("Press Set up next year on the Classes page to make next year's classes first") and the setup checklist's "Roll learners forward" panel. The Classes page shows "2027: N classes ready" when next year already has classes (three reads when the page opens and after Apply).
  - **Real run (throwaway API and database):** year made not current; 4 classes made (one with a room, none with a teacher); run again, 0 made and every row "already"; a seeded class promoted into the new class, its learner then in the new class and the new year. The API accepted a year overlapping another (`POST /academic-years` does not check overlap; "the year of that number" is then the first the list returns), refused a duplicate year label and a duplicate class name (409), and answered a 65-character class name with a misleading 400 ("academic_year_id and name are required").
  - **Not built:** copying class teachers, subjects or the timetable forward; a school copied from Supabase has all its classes in the current year, so its first "Set up next year" proposes the whole school one year up.
- `fetchLatestExamMeans`, `markLearnersLeft`, `moveLearnersToClass`, `fetchGuardianProfileIds` and `sendInAppNotices` still throw `NotOnApiError` on the API build; the screen does not use them there (the notices are the call's `notify_families`, not `sendInAppNotices`).

## The fee structure step (`feeSetup`, on since W2.20, web half)

`feeSetup` is on for the API build and now means only the "Fee structure" step (and the note about what parents see once learners are billed). The "Payment methods"
step and form moved to their own flag, `paymentMethods`, which is on too (see "The payment methods step" below). `fetchTermSetup` no longer says 0: `apiCountFeeItems` reads
`GET /v1/tenants/{tenantId}/finance/fee-items?termId=<current term>&active=true` (every page, 200 to a page) and counts the active items (an archived item is not
part of the structure). The read needs `resource.finance.read` (school administrators and the Fees area). Where the person may not read it (403) the count is
**null**, not 0: the step shows "Your account can't read fee items, so this can't be checked here. Someone with access to Fees can see them." and is not ticked;
any other failure (a 5xx, no network) is raised like the other lists. No current term: 0, with no call. `TermSetupData.feeItemsCount` is `number | null` (always a
number on Supabase).

## The payment methods step (`paymentMethods`, on since W2.20)

The "Payment methods" form (paybill, till, bank details, a note) saves with `apiSaveSchoolPaymentMethods`: one `PATCH /v1/tenants/{tenantId}/school-profile` carrying all four
fields (`payment_paybill`, `payment_till`, `payment_bank_details`, `payment_notes`), so the form always saves exactly what it shows, and a blank is sent as `null`, which clears
the value. The paybill and the till must be 5 to 7 digits, and each text at most 500 characters; the web says so in words before sending (the API checks the same, and
also refuses control characters). Only a full school administrator may save it (anyone else gets the API's 403 sentence), the API asks for the password again (the client
prompts and retries once, as for the school's name), and the change is audited by field name, never by value. The page's own copy of the school (`tenant.payment_*`) is
filled on sign-in from `GET /v1/tenants/{tenantId}` for every member, which is also what shows "How to pay" to parents and learners. The page's copy is not refreshed
after a save: another screen of the same tab shows the new details after a reload, as on the Supabase build.

## How the model is mapped

- A write that names no school (a class's teacher or room, a subject's code) goes to the school the tab is in
  (`apiClient().activeTenant()`), as the other API modules do.
- A teaching assignment keeps its id when its teacher changes. Clearing archives it, and a new one can be made straight away.
  The window reads the class's active assignments only.
- `subjectFromApi` now carries the API's level, years and core flag, and `classGroupFromApi` carries the room. Both are used by other
  areas (fees, announcements, attendance, grades, homework, People), which only gain the values.
- Bulk add of classes and subjects still goes one at a time and says how far it got if one is refused. Bulk add now sends each
  subject's years.

## What a person without the Academics area sees

Nothing new needs a per-person check today. `admin/classes` and `admin/subjects` open only for someone who holds the Academics area
(or is a full administrator), and that area gives both `resource.academics.read` and `.write`. `admin/settings` is for full
administrators. A plain teacher is not offered these pages (the API answers a teacher's `PATCH` on a class with 403, checked). See
finding setup-1 for what changes when organisation administrators can open a school console.

## Verified, and not verified

Verified on 2026-11-26 against a throwaway API (Postgres container on 59902, API on 4292, web on 5292; rows named `ZZW02`):

- 103 unit tests in `setupApi.test.ts` and `schoolSetup.test.ts`, written before the code: the request each function sends, the 409
  and 400 answers and the sentence the person reads, and the flag sets of both builds.
- Browser pass (Edge, signed in as the school admin with two-step): 42 checks scripted, 41 passed in the full run. The one miss was the
  script pressing the checklist's step header instead of its Assign button; a follow-up script showed the step assigning Form 2 West's
  teacher ("Class teacher assigned for Form 2 West.") and the API holding it. Covered: change, clear and re-set a class's teacher; edit
  a room (saved on Enter, kept after a reload); make a class with a room; the screen's own refusal to archive a class with a learner;
  the API's 409 reaching the screen in its own words (the roll was blanked in the browser so the request went out); the Archive
  confirmation text; archive an empty class (it is `active=false` on the API, not deleted, and leaves the list); make a subject with
  level and years; a level that does not fit the years refused on the screen; rename and untick Core (saved on the API); level back to
  "Any level" (null); a duplicate code refused with the API's 409 sentence; name, change (same assignment id) and clear a subject's
  teacher in a class; a subject outside the class's level not listed; the checklist's class-teacher step. Hidden and staying hidden:
  Promote, Add from KICD, and on School settings the fee structure, payment methods, roll forward, crest and AI settings. No page errors.
- `tsc` for shared, web, web tests, mobile and mobile node tests; `eslint .` (0 errors; 6 warnings, none in files this slice touches);
  full `vitest run`: 186 files, 3194 passed, 16 expected failures.

Not verified:

- **The Supabase build was not run in a browser.** Its screens and functions are unchanged in behaviour: the two new flags are false
  there, `kicdCatalogue` is true, the Delete wording is behind `onApi()`, the existing Supabase tests of `schoolSetup.ts` pass
  unchanged, and the new Supabase branches (`setClassRoom`, `updateSubject` with `level` and `isCore`) have unit tests. A read-only pass
  needs the owner's local Supabase, which this work may not use.
- The week-grid editor's absence (`classTimetable`) was checked by the flag value and the code, not by opening a class's Timetable.
- The phone app uses none of these screens. The shared code compiles in the phone's type check.
- The one existing end-to-end spec that visits the Subjects page (`e2e/api/signin-and-console.spec.ts`) looked for "Mathematics" as
  text; on the API build a subject's name is now the value of a field, so the spec reads the fields instead. The edited lines were
  linted but the spec was not run locally (CI's "Browser tests (local API)" job runs it); the field-reading expression is the one the
  browser pass used.
- No new end-to-end spec (the owner's lighter checks), and no mutation tests.
- Nobody with only part of an organisation's delegation was tried (see setup-1).

## What this leaves stale in other files (not edited here)

`WEB_ON_THE_NEW_API.md` ("Where the model differs..." and its setup table), `api-gap-fixes.md` (first paragraph: "the web flags ...
stay off until a small web PR"), and `handoffs/WEB-ON-API-TODO.md` ("No class edit or delete", "No subject edit") still describe the web
build before this slice, for classes and subjects. The People flags that `api-gap-fixes.md` also names are slice W0.3's.

## API findings (numbered `setup-N`)

1. **A per-person gate will be needed when organisation administrators open school consoles (slice W0.6).** `adminAccessFor` treats an
   org admin acting in a school as having every page, but the API gives them only the permissions delegated to them (`area.academics`
   is delegable and implies read and write; `tenant.read` alone is not enough). Today `Org.openSchoolConsole` is off, so nobody gets
   here. When it is on, an org admin without an Academics delegation will meet a 403 on the page's first read, so the page will show its
   load error; if a later delegation ever grants `resource.academics.read` without write, the controls would fail on save. Then
   check `resource.academics.write` with `permissionCodes(tenantId)`, as the Gradebook (`apiFetchGradesAccess`) and report cards do, and
   pass the answer to these screens. Not built now; read from the code, not run.
2. **An archived class can be restored, but only the class row comes back.** `POST /classes/{classId}/restore` and the "Archived classes" list
   under the Classes table (api-gap-fixes gap-2) were added at the owner's request; this relaxes the "archive, no restore" rule (owner decision
   N10) for classes only. The teaching assignments and learner memberships that archiving ended stay ended: the screen tells the person to give
   the teachers the class again and place the learners in it. Terms and subjects stay one-way.
3. **A class whose teacher is no longer an active member of staff shows "Unassigned"** in the class-teacher select, because the select
   lists active teachers only and the class still names the old one. Read from the code, not run. Showing the stored name as a
   disabled option, or having the API clear the link when staff are archived, would remove the doubt.
4. **Nothing reads `is_core`** on either build: it is stored, and now editable on the API build, but no screen or report uses it
   (grep over `apps` and `packages`). Fine as a record; worth knowing before the owner expects it to change what a learner takes.
5. **The roll count on the Classes page can over-count for a person who cannot read learners.** `GET /learners` answers 403 to a holder
   of Academics without People, so the count then includes memberships of archived learners (rows left from before migration 101), and
   the screen can refuse an archive the API would allow. Read from the code, not run. The API's 409 count is exact.
6. **A `POST` with `content-type: application/json` and no body is refused with 400 "Invalid request"** (seen calling
   `POST /classes/{classId}/archive` from a script). The web client sends no content type on a body-less POST, so the app is not
   affected; other callers may trip on it.
7. **Subjects cannot be archived or deleted** through the API (api-gap-fixes lists it as not built), so the Subjects page has no remove
   control on either build. Nothing changes here.
