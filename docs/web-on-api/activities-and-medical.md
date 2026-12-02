# Activities and medical

Part of [the web app on the new API](../WEB_ON_THE_NEW_API.md), which explains why each area has its own file.

Three pages open from the menu on an API build: **Sports & activities** for school administrators (`admin/activities`) and for teachers
who hold the Activities area (`teacher/activities`, the same screen), and **Sick bay** (`admin/medical`). They are the Supabase app's
own screens. The API sides are `packages/shared/src/api/activitiesApi.ts` and `medicalApi.ts` (with `learnerNamesApi.ts`, the name and
class lookups both use); `activitiesCapabilities()` and `medicalCapabilities()` in `capabilities.ts` say what is hidden, and the shared
function behind each hidden control throws `NotOnApiError`. Both pages are **partial**.

## Activities

**Works** (slice W1.4 turned on edit, close and reopen, archive, patrons and member changes; every item below was checked on a real API):

- The list of activities with a member count each, **closed ones included** (badged *Closed*; archived ones are not listed), and a **Patrons** column.
- Add an activity (name, kind, when it meets, about) and pick its patrons when it is made.
- Open one (**Manage**) to change its name, kind, meeting times and description (`PATCH`; a name that is taken says "There's already an
  activity with that name"), to **close** or **reopen** it (`PATCH` with `active`), and to **archive** it.
- **Archive** is the API's "delete" (owner decision N10). The button says Archive and the dialog says that nothing is deleted, that
  the activity leaves the lists and the pages families see, and that it cannot be brought back from here (there is no unarchive route).
  Its members and patrons stay on record. The Supabase build still says Delete.
- Patrons: the picker shows who is a patron (read from `GET .../patrons`), and ticking or unticking adds (`POST`) or takes away
  (`DELETE .../patrons/{teacherUserId}`). A patron who is not in the teacher list (a teacher who has since left, a school administrator)
  is still listed, so that they can be taken away. A save that goes part of the way says how many changes went through, and a second
  try finishes the rest.
- Members: see them (name, class, role), add members from the learner list, **change a role** (type in the box, blank clears it) and
  **take a member out**. Taking a member out deletes the membership row (the owner approved it): the join date and role are not kept.

| Hidden on the API build | Missing in the API |
|---|---|
| Fixtures, competitions, trips and performances; who is taking part; results; "Tell families" (`events`) | no event endpoints at all: slice W2.22 |
| Un-archiving an activity | no unarchive route (decision N10: archive keeps the record, nothing brings it back) |
| Adding a member or a patron to a **closed** activity (the button is disabled, with the reason) | the API answers 404 "Activity not found" for a closed activity; reopen it first (am-8) |
| A member's role box and **Remove** on a row whose name is not shown | the members read has no name; without the People area every row reads "Learner (name not shown)", so rows cannot be told apart (am-9) |

How the model is mapped (`activitiesApi.ts`):

- A member has a learner id and nothing else. Names come from the learner list (an archived member is read by id), classes from the
  class memberships. Without the People or Academics area the member shows as "Learner (name not shown)" (`nameHidden`), the learner
  picker says it needs the People area, and the row offers no role box or Remove.
- A patron is a sign-in (user id) of an active teacher or school administrator, so the picker lists teaching staff that have a sign-in.
- Patrons and counts: there is no count or patron on the activity row, so each activity's patrons and members are read, four at a
  time (am-10). The teacher page asks for the activities and for "mine" in the same turn and they share one set of patron reads.
- "The activities I am patron of" (the teacher page) is worked out from the patron lists. A closed activity you are patron of still shows.
- The learner card on People (`admin/people`) reads activities and their members only (no patrons), and now also lists **closed**
  activities, marked closed; archived ones leave it. The parent and learner pages read the family endpoint, which leaves out archived
  activities and shows closed ones as "closed".
- Only school administrators and holders of the Activities area may read or change activities (`resource.activity.read` and `.write`).
  **A plain teacher cannot open the page**: it says "Activities are not open to teachers yet" and what to ask for (finding am-3).

**What each role can do** (the API's rule, then what the screen offers):

- **School administrator:** everything above, on every activity.
- **Teacher who holds the Activities area:** the API lets them do everything an administrator can (it does not tell a patron from any
  other holder of the area, finding am-7). The teacher page keeps the Supabase rule: it lists only **the activities they are patron
  of**, and offers the description, the meeting times and the members; the name, the kind, the patrons, Close, Reopen and Archive are
  the office's (the administrator page). With only the Activities area they see members without names and so cannot change a role or
  take one out; with the People area as well they can add, change and take out members.
- **Plain teacher (no area):** nothing. Every route answers 403; the page says so.
- **Parent and learner:** read only. Their pages show the clubs and teams their child is in; an archived activity, or one the child was
  taken out of, is gone from them, and a patron who was taken away is gone from the "Patron:" line.

## Sick bay

**Works:** who is in the sick bay now (the board, refreshed every minute); log a visit (learner box, complaint, temperature, pulse,
observations, assessment, treatment, outcome, where they went, follow-up) and change an open visit; open a learner's medical record
(allergies and conditions, blood group, diet, emergency notes, open visits, the last 60 days of dose records); choose when families are
told. Since W2.2 (web half; the API half is `GET /health/sick-bay/visits`, `apps/api/docs/SICK-BAY-LISTS.md`) the board also has **Today's visits**, discharged ones included, and the **Reports** tab shows the visit numbers: visits per day or week, the most common complaints, learners with frequent visits, each with a CSV, over the last 7, 30 or 90 days. Both need the Medical area, like the board. A long list names only the learners with three or more visits ("Name not shown" for the rest, as everywhere the People area is missing), because a name is one read each. A visit that has left the sick bay is final on the API: opening one from "Today's visits" asks **why it is being changed** (at least three characters, a fresh reason each time), and the reason is kept with the correction.

| Hidden on the API build | Missing in the API |
|---|---|
| The medication round, the overdue-doses banner and Requests | the API's medication flow is different (the school asks, the family consents, the office approves, a schedule, then one record per dose) from the one these screens are built on (the family asks, the nurse approves, and the screen adds and stops schedules itself). The school-wide lists exist now (W2.2) but only school administrators may read them, so this waits on the owner's decision on the flow (`SICK-BAY-LISTS.md`, "What the web half can and cannot show") |
| The medication compliance figure and table on Reports ("Doses given") | they need the schedules, authorizations and dose records, which only school administrators may read (`resource.medication.read`); not built on the API lists yet |
| Doctor, support needs, emergency contact and "medicines taken" on a health record | the API's health record holds a blood group, allergies, conditions, diet notes and emergency notes only. `saveStudentHealth` refuses a form that fills in anything else, and names it |
| The People page's Health editor (`admin/people`) | it stays hidden: it asks for the fields above |

**Since W2.3 (web half; the API half is `apps/api/docs/SICK-BAY-VISIT.md`, migration 137)** the visit window has the three controls that were hidden:

- **Time in.** A new visit is logged at the time on the form (when the nurse began, or what they set), not the moment of saving, so a medicine
  given while the form was open does not come before the visit. Changing the time in of a saved visit asks for a reason (`timeInNeedsReason`),
  even while the learner is still in the sick bay; the old and the new time are kept in the visit's correction history. The same minute is the same
  time (the time box has no seconds), so a visit sent back unchanged is never asked for a reason.
- **Medicine given, optionally off the Medical stock** (`visitMedications`). The stock picker is `GET /health/medical-stock`, the Medical area's
  own door onto the register (the nurse has no inventory access). A medicine taken from a stock line is a real "used" movement, so the stock
  levels and the usage reports count it once and the Clinic page says it comes off by itself (`Inventory.sickBayUsesStock`). A medicine goes on
  **before** a visit is closed: the API closes a visit with a second call, and a visit that has left the sick bay is final and takes no more
  (the window says so and offers no medicine row for it). `logVisit` and `updateVisit` take a `beforeClose` hook for this; on Supabase it runs
  after the one write. A medicine that is saved leaves the list at once, so saving again after a refusal never gives it twice. If a medicine is
  refused (not enough stock, a line that is not Medical) on a **new** visit, the visit is already logged and the window says so and not to log it
  again; the visit is open under "In the sick bay now" and can be finished there. The medicine given shows on the visit and, for a visit still in the
  sick bay, in the learner's record ("Given: ..."): on the API build that record lists the open visits only.
- **"Mark in today's register"** (`markVisitAttendance`) after a learner is sent home, referred or admitted. The API checks the same things as
  Supabase (an outcome of home, hospital or admitted; the learner in a class; a term covering the day) and says which one is missing. On a visit
  that has already left the sick bay, stamping the mark counts as a change to the visit (its version moves on and the correction history gets a line
  "Marked in the register from the sick bay"), so the adapter keeps the version the answer carries.

| Still missing | Why |
|---|---|
| A medicine on a visit that has left the sick bay | the API treats a discharged visit as final (Supabase allows it); a correction route for medicine does not exist |
| Medicine given shown to parents | the parent's health read on the API does not carry it (parent pages are W2.4 and later) |
| Moving a visit's time in past a medicine already given | the API does not check a corrected time in against the medicines of the visit |

**Since W2.4** opening a learner's record is recorded by the server (the profile read and the dose-record read each write an event), so the
record window says "Opening this record is recorded by the system. The school's own audit log does not list it." That is deliberate: the
API hides every `viewed` event from the school's own audit log (`Medical.recordOpenAuditVisibleToSchool` is off on the API build), so the
window does not promise what the school cannot see. Making these events visible to the school is an owner decision. Only a school
administrator can open a record at all on the API (the Medical area lacks `resource.medication.read`, finding am-1).

How the model is mapped (`medicalApi.ts`):

- A visit carries a learner id only, so the board reads each learner by id (a few visits cost a few calls; the whole school's learners
  are not read). Without the People area the board says "Name not shown" and the page says why.
- **What a person may do depends on their areas.** The Medical area opens the board, visits and settings (`resource.medical.*`). Names
  need `resource.learner.read` (the People area) and health records and dose records need `resource.medication.read`, which only
  school administrators hold. So a nurse with only the Medical area can log and change visits but cannot search for a learner, sees
  no names, and sees no allergies. The page tells them (a note at the top, and in the visit and record windows) so that "nothing
  shown" never reads as "no allergies" (finding am-1).
- A new visit with an outcome, a place, a time out or a follow-up is two calls: the server's create takes none of them, so a change
  follows. If the change is refused the nurse is told the visit was logged and must not be logged again. A time out is never sent
  earlier than the time the server stamped (the database refuses it).
- A change to a visit carries the `row_version` it was read at; a clash is a 409 with the server's sentence. A visit that has left
  the sick bay is final, so it is not on the board to be changed.
- Dose records: an outcome of `administered` or `delayed` counts as given, `refused` as refused, `missed` as missed; the last
  correction of a record replaces its outcome. `held` and `exception` are counted on their own ("held back or noted as an
  exception"). Only the last 60 days show.
- The learner box uses the API's own search (`q`, eight at most) and does not read the whole school on each key.
- Telling families (W2.4): the choice is saved and now acts. When a visit's outcome is set or changes, the learner's guardians who
  have an account are told in the app and by a push, if the school's setting covers that outcome ("serious" is sent home, referred or
  admitted; "all" is every outcome). A guardian with no account cannot be told, and the page does not say how many there are. It applies
  to the next outcome; nothing already sent is sent again. A notice names the child's first name and where they went, never the
  complaint or the nurse's notes.

## Checked on a real API, by role

| | School administrator | Teacher with only the Medical area | Teacher with the Activities area | Plain teacher |
|---|---|---|---|---|
| Sports & activities | all of the above | no page (it needs the Activities area) | the activities they are patron of; description, meeting times, members (names need the People area too) | cannot open it: the page says why |
| Sick bay | all of the above | board, visits and settings; no names, no learner search, no health records | no page | no page |

## API findings: activities and medical (numbered am-1 to am-11 so that no other slice shares a number)

- **am-1. The Medical area is not enough to run a sick bay.** `resource.medical.read` and `.write` open the board, visits and settings,
  but the learner list needs `resource.learner.read` and the health record and dose records need `resource.medication.read`
  (school administrators only). A nurse cannot find a learner, sees no names on the board and no allergies. Either the Medical
  area should also carry a learner lookup and the health read, or the visit and board answers should carry the learner's name and
  admission number.
- **am-2. A health record cannot be cleared.** `PUT /health/learners/{id}/profile` keeps the old blood group, diet notes and emergency
  notes when sent `null` (a `COALESCE` in `upsertLearnerHealthProfile`). The web sends `""` (and `"unknown"` for the blood group)
  to clear them. A `PATCH`, or treating `null` as "clear", would be clearer. The record also has no field for medicines taken,
  support needs, the family doctor or an emergency contact.
- **am-3. A patron who is a plain teacher still cannot see their own activities.** Activities are readable only by school administrators
  and the Activities area (`resource.activity.read`); a plain teacher, even the patron, gets a 403. Since W1.4 patrons can be read
  (`GET .../patrons`), so a teacher who holds the area gets "my activities" on the web, worked out from the patron lists (one read per
  activity). A teacher read scoped to the activities they are patron of (as classes are for teachers), with the patrons in the
  activity record, would fix it for a plain teacher and save the reads.
- **am-4. (Resolved by W1.4 for activities, patrons and members; events remain.)** `PATCH` and `DELETE` (archive) on an activity,
  `GET` and `DELETE` on patrons, and `PATCH` and `DELETE` on a member exist, and `GET /activities` lists closed activities. Still true:
  re-adding a member with a role does nothing (`ON CONFLICT DO NOTHING`; the web changes a role with `PATCH` instead), and fixtures,
  competitions, trips, results and the family notice have no endpoints (slice W2.22).
- **am-5. The sick bay has no register link.** *The visit history is resolved: `GET /health/sick-bay/visits` (W2.2) and the web's Today's visits and Reports.* `time_in` cannot be set (a visit logged
  late gets the wrong time), a visit's outcome fields cannot be sent when it is created (so the web makes two calls and can
  fail between them), and `attendance_mark` has columns and a grant but no endpoint.
- **am-6. Medication has no reads for the school.** *The lists exist now (W2.2, `apps/api/docs/SICK-BAY-LISTS.md`: authorizations, schedules and dose records, school administrators only), and the web's round, requests and overdue banner still wait on the flow below.* The round,
  the requests, the overdue banner and the compliance report had nothing to show. The flow (the nurse asks, the family consents, the office
  approves, a schedule) is also not the one the Supabase screens have (the family asks, the nurse approves). Reading a health
  record or dose records writes no audit event, though the screen used to promise one.
- **am-7. A patron has no more right than anyone else who holds the Activities area.** `resource.activity.write` is area-wide: any holder
  can rename, close, archive and change the patrons of any activity, and add or take out any member. The teacher page limits a teacher
  to the activities they are patron of, and to the description, the meeting times and the members, but that is the screen's rule and
  nothing on the server enforces it (on Supabase the database did). A write that checks the caller is a patron (or holds `.write` for
  the whole school) would put the rule where it belongs.
- **am-8. Adding to a closed activity says "Activity not found".** `POST .../members` and `POST .../patrons` answer 404 for an activity that
  exists but is closed, while `PATCH`, role changes and removals work on it. `apps/api/docs/ACTIVITIES.md` says "changes require an
  open, unarchived activity", which is not true of those routes. The web disables adding on a closed activity and says why; a 409 or 400
  with "Reopen the activity first" would let any client say it.
- **am-9. The members read has no name.** A member is a learner id, a role and a join date; names need `resource.learner.read` (People
  area). An Activities-area holder without it sees identical rows and cannot tell whom a role change or a removal would hit, so the web
  hides both for such rows and says why (it cannot offer them safely). `full_name` and `admission_no` on the member (as a patron has
  `full_name`) would fix this and the picker's People-area dependency for reading.
- **am-10. Patrons and member counts cost one read per activity.** The activity row has neither, so a page of ten activities makes about
  twenty reads (four at a time) and a teacher's page reads the patron lists once more (shared when asked in the same turn). `patrons`
  (names) and `member_count` on `GET /activities` would make it one read.
- **am-11. Removing a patron or member that is already gone is a 404, and so is a gone activity.** `DELETE .../patrons/{id}` answers
  "Activity patron not found" both when the patron was already removed and when the activity is archived. The web reads the patron
  list after such a 404 to tell the two apart, so a second try of a save that went part of the way can finish; an idempotent
  `DELETE` (204 when already absent) would remove the extra read.
