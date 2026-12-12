# Timetable, My classes and Courses

Part of [the web app on the new API](../WEB_ON_THE_NEW_API.md), which explains why each area has its own file.


Pages: `teacher/timetable`, `teacher/classes`, the Timetable window of a class on `admin/classes`, and `admin/courses` (higher-education
schools). `teacher/sections` ("My sections") is on the API build since the section instructor was added; it and the instructor controls
of Courses are described in [higher-ed-sections.md](higher-ed-sections.md). Capability flags: `timetableCapabilities()` and
`coursesCapabilities()` in `packages/shared/src/capabilities.ts`. The API side is `api/timetableApi.ts`, `api/teachingLookups.ts`,
`api/teachingApi.ts` and `api/coursesApi.ts`.

**Needs API PR #363 merged first:** `GET /v1/tenants/{id}/staff/me` (a person's own staff record) and a teacher-scoped
`GET /subjects` (the subjects of the classes they teach). Without them these pages still open, but a plain teacher cannot tell which
periods and classes are theirs, a period's subject shows as "Lesson", and My classes lists no subjects.

## What works

- **Timetable (teacher):** the classes the teacher teaches or leads; one class's week or all of them; the class teacher sees the
  whole week of their homeroom (each period says whose it is), a subject teacher sees only their own periods. Times and rooms come
  from the class's timetable slots.
- **My classes (teacher):** the classes, the person's role in each (class teacher or subject teacher), the subjects they teach
  there, the roll size.
- **Classes > Timetable (admin):** the class's periods, Monday to Friday, with start and end times, subject, teacher and room; add,
  edit (`PATCH /timetable-slots/{slotId}`), and archive (`POST /timetable-slots/{slotId}/archive`) periods (W1.9, `Setup.classTimetable`
  is now `true` on the API build). An overlapping period on add or edit is refused by the API (`409`) and the window says so. Archiving
  keeps the record in history, removes it from active lists, and frees the time window (no restore).
- **Courses (admin, higher-education schools):** semesters (= academic terms: list, add, set as current), the course catalogue (list,
  add, with an optional department shown under the course name), sections of a semester (list, add, with the instructor named or
  changed, and an optional room and capacity; the table shows the room and "enrolled / capacity"), a section's roster (list, enrol
  learners, drop a learner) and a section's weekly **Schedule** (W1.8, web half: `Courses.courseDepartment`,
  `sectionRoomAndCapacity`, `sectionSchedule` and `dropEnrolment` are now `true` on the API build; the API half is PR #477, migration
  132, see `apps/api/docs/HIGHER-ED-COURSES.md`). A lecturer's **My sections** shows each section's room and capacity too.

## How the model is mapped

- A timetable **slot** has a subject, a day number, a start and an end time and a room. It has no free-text label, so a period is
  named by its subject; "Games", "Library" or "Break" can only be periods if the school makes them subjects. Saturday and Sunday
  slots are not shown (the screens' week is Monday to Friday).
- Who teaches a period is the **teaching assignment** of that subject in that class (the slot's own link when it has one). "Mine"
  means "assigned to my staff id", found with `GET .../staff/me`.
- A class records its class teacher as a staff id. In a teacher's own class list, a class they lead carries their sign-in id as
  `class_teacher_id`, so the screens' existing "am I this class's teacher" check works (this also fixes the early sign-out check on
  the teacher Attendance screen).
- A **semester is an academic term**. "Add semester" finds or makes the calendar year (1 January to 31 December), then the term.
  "Set as current" also sets the term's year current. Every higher-education call is refused (400) unless the school's profile says
  it is a higher-education school.
- A course's **title** is the screens' course name and its **credit hours** are its credits. The API has no batch, so enrolling
  several learners goes one at a time (four at once) and a refusal part-way says how many went in.
- A course's **department** is free text (up to 100 characters) sent with the course when it is made. There is no screen to change a
  department or a title afterwards: `PATCH /he-courses/{courseId}` exists (title and department only, never the code or credit
  hours) and nothing calls it yet, because the Supabase screen has no edit either.
- A section's **room** (up to 64 characters) and **capacity** (1 to 10,000) are sent with the section when it is made. Capacity is
  information, as on Supabase: enrolling above it still works, and the API refuses a capacity below the learners enrolled now (409).
  There is no screen to change them afterwards (`PATCH /he-sections/{sectionId}` takes them; Supabase has no edit either).
- A section's **schedule** is its weekly **meetings** (`he_section_meetings`), added, changed and archived one at a time in the
  Schedule window (`SectionMeetings.tsx`, `courses.ts` `fetchSectionMeetings`, `addSectionMeeting`, `updateSectionMeeting`,
  `archiveSectionMeeting`; `coursesCapabilities().sectionMeetings`). It is not the Supabase week grid (`TimetableEditor`), which has a
  start time and a label and replaces the whole week: a meeting has a weekday (Monday to Sunday, so evening and Saturday classes are
  possible), a start **and an end** time, an optional kind ("Lecture", "Lab") and an optional room. The API refuses two meetings of
  one section that overlap on the same day (409) and the window says so; archiving keeps the meeting in history, frees its time and
  cannot be undone there. The Supabase week grid is unchanged and is not offered on the API build.
- **Dropping** a learner is a withdrawal (`POST /he-enrolments/{enrolmentId}/withdraw`): the learner leaves the roster and the enrolled
  count. It is **final** (finding he-3): there is no way back, and enrolling that learner in the same section again is refused (409). So
  the Drop button asks first on the API build, the Roster window does not offer a dropped learner in "Add students", and lists them
  as dropped. On Supabase a dropped learner can still be enrolled again; nothing there changes.
- The school-wide lookups of a timetable page (subject names, staff names, the person's own staff id) are kept for 8 seconds so a
  page of six classes asks for them once.

## What a plain teacher can and cannot do on the API

A plain teacher (no area) reads only the classes they teach (OD-2), and those classes' memberships, assignments and timetable
slots. They cannot read the staff list, learners or academic years/terms. So on the Timetable page they see their periods; a colleague's
name is missing from the class teacher's whole-class view; and the page's "Timetable · Term 1" heading is missing (no term read).
A teacher who teaches nothing sees "You aren't assigned to any classes yet." A person with no staff record (a school administrator
who was never added to the directory) has no periods of their own.

## What the API cannot do yet (hidden on the API build)

| Hidden on the API build | Missing in the API |
|---|---|
| Whole-week grid replacement and CSV import | the API manages one period at a time (`ClassPeriods`: add, edit, archive) rather than replacing the entire week in one call |
| A free-text period label ("Games", "Library", "Break") | a slot is a subject's period, with no label |
| "Needs cover" and "Covered by" on a teacher's timetable | `/attendance-coverage` is attendance cover by class and day, not cover for a period, and a plain teacher cannot read others' leave |
| The "Live classes" panel on the teacher Timetable | calls and live classes are not in the API |
| Putting a dropped learner back in a section | a withdrawal is final on the API (finding he-3); a "reinstate" route is an owner decision |
| A learner's own combined weekly timetable (`student/timetable`, higher education) and a lecturer's meetings on "My sections" | no read of a learner's own sections' meetings, and `GET /me/teaching/he-sections` has no meetings (findings he-4 and student-10); neither needs a migration |
| Editing a course's title or department, or a section's room or capacity, after it is made | not offered on either build; the API routes exist (`PATCH /he-courses`, `PATCH /he-sections`) and nothing calls them |

## Publishing a class timetable (what learners and parents see)

A learner or a parent never reads the live periods. `GET /me/children/{learnerId}/timetable` returns the newest **published**
snapshot of the class's periods (`/timetable-publications`: a versioned snapshot, a draft until it is published, and drafts never
appear). Teachers and the office read the live periods (`/timetable-slots`). So on the API build a period the office adds is seen by
teachers at once and by learners and parents only after the office publishes. (On Supabase a saved timetable is seen by everyone at
once; there is no publishing there.)

The class's Timetable window (`ClassPeriods`) therefore says what the class's families see and publishes:

- **Not published yet**: no snapshot was ever published, so learners and parents see no timetable (the student page says it has not
  been published yet). Button: *Publish timetable*.
- **Changes not published yet**: the live periods differ from the published snapshot (a period added, edited or archived since:
  compared by day, times, subject and room). Learners and parents still see the older snapshot. Button: *Publish changes*.
- **Published**: they are the same. No button.

*Publish* makes a snapshot of the class's active periods (`POST /timetable-publications` with the class id) and publishes it
(`POST /timetable-publications/{id}/publish`); both need `resource.academics.write`, as editing periods does, and each is an audit
event (`academics.timetable.publication_drafted`, `academics.timetable.published`). If the second call fails the snapshot stays a
draft, which no family sees; publishing again takes a fresh one. Publishing is not undone: a later publish replaces what families
see (a published snapshot is never withdrawn, as in the API). What is published is read back with
`GET /timetable-publications?classId=` (`resource.academics.read`; `classId` is now declared in the OpenAPI file, the route
already honoured it). Not done: publishing every class in one step, a term on the snapshot (the web leaves `term_id` empty, and the
family read ignores it), and showing the office the version history.

## API findings (numbered 38 to 44 so that no other slice shares a number)

38. **A plain teacher cannot learn their own staff id.** Class teachers, teaching assignments and timetable slots name staff ids, a
    teacher cannot read the staff list, and `/auth/me` has no staff id. Fixed in API PR #363 with `GET /staff/me`.
39. **A plain teacher cannot read the subject list**, so a timetable slot or a teaching assignment (subject ids) cannot be named, and
    "My classes" cannot list subjects. Fixed in API PR #363: `GET /subjects` is scoped like the class list (OD-2) to the subjects of
    the active teaching assignments and timetable slots of the classes they teach.
40. **Colleagues' names:** the class teacher's whole-class timetable would name each period's teacher, which needs the staff list.
    A plain teacher sees no name. A staff name inside the teaching-assignment record, or a scoped staff read, would fix it.
41. **A timetable slot cannot be changed or removed**, and a slot needs a subject (no "Break", "Games", "Assembly").
42. **A higher-education section has no instructor, room, capacity or schedule**, and an enrolment cannot be ended. So a lecturer's
    "My sections" cannot be built on the API, and the admin cannot name an instructor.
    *Resolved for the instructor and "My sections" in API PR #406 (migration 107, `PATCH /he-sections/{id}`, `/me/teaching/he-sections`)
    and web PR #409: see [higher-ed-sections.md](higher-ed-sections.md). Room, capacity, the weekly schedule and ending an enrolment
    were added in API PR #477 (migration 132, W1.8) and are on the web in W1.8's web half (see "How the model is mapped" above).*
43. **The OpenAPI file does not declare** `sectionId` on `GET /he-enrolments` or `courseId` on `GET /he-sections`, although the routes
    honour them. The typed client cannot send them, so a section's roster lists every enrolment of the school and picks the section
    out. Declaring them would make it one small call.
    *Resolved in API PR #406: both are declared, and the roster asks for one section.*
44. **Per-period cover for approved leave** (the Supabase "Needs cover" list) has no API counterpart: `/attendance-coverage` assigns
    who may take a class's register on a day.
