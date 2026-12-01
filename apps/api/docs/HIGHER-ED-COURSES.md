# Higher-education courses and sections: department, room, capacity, weekly meetings, withdrawing (W1.8)

Status: API implemented on `feature/api-he-courses-sections-w18` (migration `132_he_courses_sections_meetings_withdraw.sql`). The web
half (`Courses.courseDepartment`, `Courses.sectionRoomAndCapacity`, `Courses.sectionSchedule`, `Courses.dropEnrolment`) follows after
this PR merges into `dev-joe`. Nothing on Supabase or the web changes here.

Everything below applies only to a school whose `school_profiles.institution_type` is `higher_ed` (the existing rule for every `he_*`
route: another school is `400`).

## What the Supabase build does, and what this mirrors

| Control | Supabase build | New API |
|---|---|---|
| Course department | `courses.department text`, free text, optional, set when adding a course; no edit screen | `he_courses.department` (1-100 characters, trimmed, blank = none). Settable on create and on `PATCH`. |
| Section room | `course_sections.room text`, optional | `he_sections.room` (1-64 characters, blank = none) |
| Section capacity | `course_sections.capacity int > 0`, optional; shown as `enrolled / capacity`; **not enforced** on enrolment | `he_sections.capacity` (1-10000, null = no limit); shown, **not enforced** on enrolment, as there |
| Section schedule | `course_section_timetable_slots`: weekday (Mon-Fri), a start time, a label, an optional room; saved as "delete all, insert again" | `he_section_meetings`: weekday (1-7), start and end time, optional label and room; rows are added, changed and archived one at a time |
| Drop a learner | `enrollments.status = 'dropped'` (can be set back) | `he_enrolments.status = 'withdrawn'` with time and person; final |

Differences that the web half has to know about:

- A meeting has an **end time** (`ends_at`, required, after `starts_at`). The Supabase editor has a start time and a label only. The
  web half either adds an end-time box or picks a default length; the API does not guess one.
- Weekdays are numbers 1 (Monday) to 7 (Sunday), as `timetable_slots`; the Supabase build's `Mon`..`Fri` map to 1..5. Evening and
  Saturday classes are allowed (6 and 7).
- There is no "replace the whole schedule" call. The editor's save is: for each row that is new `POST`, changed `PATCH`, removed
  `POST .../archive`. Nothing is ever deleted; an archived meeting stays in history and frees its time.
- "Withdrawn" is the screens' "dropped". It is **final**: Supabase can set a dropped enrolment back to `enrolled`; the API cannot
  (see "Withdrawing" below).

## Migration 132

Forward-only; 001-131 are not edited. No `SECURITY DEFINER` function and no policy that calls `has_perm` per row.

- `he_courses.department text` with `he_courses_department_len` (1-100 trimmed characters when present). Column-level `UPDATE` on
  `(title, department)` only: **never the code or the credit hours** (grades are weighted by credit hours, so a silent edit would
  rewrite history).
- `he_sections.room text` (1-64) and `he_sections.capacity integer` (1-10000), each nullable. Column-level `UPDATE` on `(room,
  capacity)` next to `instructor_staff_id` (107); never the course, the term, the label or the provenance.
- `he_section_meetings` (new): `id`, `tenant_id`, `section_id` (composite foreign key `(section_id, tenant_id)` to `he_sections`,
  `ON DELETE RESTRICT`), `day_of_week smallint 1-7`, `starts_at time`, `ends_at time` (after the start), `label` (1-64, optional),
  `room` (1-64, optional), `active` / `archived_at` (the same consistency check as `timetable_slots`), `created_by`, `created_at`,
  `updated_at`. `ENABLE` + `FORCE` row security with the standard tenant and owner policies. `SELECT, INSERT` and a column-level
  `UPDATE` on weekday, times, label, room, `active`, `archived_at`, `updated_at`. No `DELETE`. Partial index on
  `(tenant_id, section_id, day_of_week, starts_at) WHERE active`.
- `he_enrolments.withdrawn_at timestamptz` and `withdrawn_by uuid` (a user, `ON DELETE SET NULL`). The status column already allowed
  `'withdrawn'` (032) but the runtime role had **no `UPDATE` at all**, so nothing could set it. `UPDATE` is now granted on
  `(status, withdrawn_at, withdrawn_by)`, and the trigger `he_enrolments_guard` (not definer, fixed `search_path`) makes a withdrawal
  final **for `figbloom_app`**: it cannot re-open a withdrawn enrolment, change who withdrew it or when, set `withdrawn` without a
  time, or give an enrolled row a withdrawal time. The owner role (migrations, an operator's repair) is not restricted. The learner,
  the section and the provenance stay unchangeable, and there is still no `DELETE`.
- No check constraint ties `status` to `withdrawn_at`: a withdrawal made by hand before this migration has a null `withdrawn_at`, and
  the API reads that as "withdrawn, time unknown".

## Endpoints

All tenant scoped, all `resource.academics.write` for writes and `resource.academics.read` for reads (as the rest of the HE routes).
Read the OpenAPI document for the exact shapes.

| Method and path | What | Notes |
|---|---|---|
| `POST /he-courses` | adds `department` (optional, nullable) | response and list carry `department` |
| `PATCH /he-courses/{courseId}` | `title` and/or `department` (null clears) | at least one field; `code` and `credit_hours` are refused (`400`); a no-op writes no audit event |
| `POST /he-sections` | adds `room`, `capacity` (optional, nullable) | response and list carry them |
| `PATCH /he-sections/{sectionId}` | `instructor_staff_id`, `room`, `capacity` (each nullable; at least one) | was instructor-only and required; still accepts exactly the old body |
| `GET /he-sections/{sectionId}/meetings` | the section's meetings by weekday then time | `?active=false` lists the archived ones; paged |
| `POST /he-sections/{sectionId}/meetings` | `day_of_week`, `starts_at`, `ends_at`, optional `label`, `room` | idempotency key supported; `201 { meeting }` |
| `PATCH /he-section-meetings/{meetingId}` | any of the five fields | active meetings only |
| `POST /he-section-meetings/{meetingId}/archive` | archive | idempotent: archiving an archived meeting returns it unchanged |
| `POST /he-enrolments/{enrolmentId}/withdraw` | withdraw | idempotent; `200 { enrolment }` |
| `GET /me/teaching/he-sections` | each item gains `room`, `capacity` | additive |

New response fields (all additive): `HeCourse.department`, `HeSection.room`, `HeSection.capacity`, `HeEnrolment.withdrawn_at`,
`TeachingHeSection.room`, `TeachingHeSection.capacity`.

### Capacity

Shown, not enforced, as on Supabase: enrolling above capacity still succeeds (`POST /he-enrolments` is unchanged). The one rule is on
the number itself: **`PATCH` cannot set a capacity below the learners holding a seat now** (`409`), so a screen never reads "12 / 10".
"Holding a seat" is the same count the screens show as enrolled: status `enrolled` and the learner still active (a withdrawn
enrolment or an archived learner holds none). A section that is already over its capacity from before can still be saved with the
same capacity (the check runs only when the capacity changes).

### Meetings and the overlap rule

Within one section and one weekday, **active meetings must not overlap** (`409`); adjacent windows (one ends when the next starts) are
fine; other weekdays and other sections are independent. The check and the write run under a transaction advisory lock keyed on
`(tenant, section, weekday)`, so two requests at the same moment cannot both pass (tested: of two identical windows sent together, one
is `201` and one is `409`). An edit that moves a meeting is checked against the others, never against itself; archiving frees the time.

Not checked, as on Supabase: two sections in the same room at the same time, one instructor in two sections at the same time, a
meeting outside the term's dates.

### Withdrawing

`POST /he-enrolments/{enrolmentId}/withdraw` sets `status = 'withdrawn'`, `withdrawn_at = now()`, `withdrawn_by` = the caller, and
writes `academics.he.enrolment.withdrawn`. The row stays, and so does any grade on it (an existing grade can still be corrected; a
**first** grade is refused, as before, by the `he_grades_guard` trigger from 035). The learner stops holding a seat and leaves the
instructor's roster and the enrolled count at once (both already filter on `status = 'enrolled'`). The row is locked while it changes,
and a grade being recorded at the same moment finishes first (the grade's foreign key share-locks the enrolment row).

- **Who may withdraw:** whoever may enrol: `resource.academics.write` (the school administrator and the Academics area). A lecturer,
  a parent, a student and a driver cannot: `403`. A learner cannot withdraw themselves.
- **Idempotent:** withdrawing an already withdrawn enrolment returns it unchanged (`200`, same `withdrawn_at`, no second audit event);
  the `Idempotency-Key` replay also works.
- **Final:** the API has no way back. `POST /he-enrolments` for a learner who has a withdrawn enrolment in that section answers `409`
  ("Learner withdrew from this section; a withdrawn enrolment cannot be re-opened"); a different message from "already enrolled" (the
  status code is unchanged). A wrongly withdrawn learner needs an operator (the owner role is not restricted by the guard). A
  "reinstate" route is **not built**; it is a decision for the owner (finding he-3).

## Refusals

| Situation | Answer |
|---|---|
| Not signed in | `401` |
| Parent, student, driver (any write; also reading meetings) | `403` |
| School is not a higher-education school | `400` |
| Another school's course, section, meeting or enrolment; an unknown id | `404` (never says which) |
| A malformed id in the path | `400` |
| Empty `PATCH` body; an unknown field; `code` or `credit_hours` on a course `PATCH`; `label` / `course_id` / `term_id` on a section `PATCH` | `400` |
| Department over 100 characters; room or label over 64; capacity 0, negative, fractional or over 10000 | `400` |
| Weekday outside 1-7; a time that is not `HH:MM` or `HH:MM:SS` (24-hour); `ends_at` not after `starts_at` | `400` |
| Editing an archived meeting | `400` ("add a new one") |
| Capacity below the learners enrolled now | `409` |
| A meeting overlapping another active one of the section on that weekday | `409` |
| Enrolling a learner whose enrolment in that section was withdrawn | `409` (message names the withdrawal) |
| First grade on a withdrawn enrolment | `409` (existing rule) |
| `Idempotency-Key` reused with a different body | `422` |

## Audit

Added (all classified `academic` in the school audit log; none carries a value, only ids and field names):

- `academics.he.course.updated` `{courseId, fields}`
- `academics.he.section.updated` `{sectionId, fields}` for room and capacity; an instructor change keeps `academics.he.section.instructor_changed`
- `academics.he.section_meeting.created` `{meetingId, sectionId, dayOfWeek}`, `.updated` `{meetingId, sectionId, fields}`, `.archived`
- `academics.he.enrolment.withdrawn` `{enrolmentId, sectionId, learnerId}`

## Findings (for the owner and the web half)

- **he-1:** there is no edit of a course's credit hours or code, by design (grades). If a school needs it, it is a decision, not a field.
- **he-2:** capacity is information, not a limit, on both builds. Enforcing it on enrolment would change a live route (`409`s that did
  not exist); not done here.
- **he-3:** withdrawing is final. Supabase lets a dropped learner be put back. A "reinstate" route (one more column-level grant and a
  relaxed guard) is a small follow-up if the owner wants it.
- **he-4:** `GET /me/teaching/he-sections` still has no meetings, and a learner still has no read of their own sections' meetings
  (student finding student-10), so the learner's combined timetable stays off the API build. Both are reads on `he_section_meetings`
  that could be added without a migration.
- **he-5:** old paging cursors for `GET /he-courses`, `/he-sections`, `/he-enrolments` and `/me/teaching/he-sections` are refused once
  after deploy (`400`, "cursor does not match this query"): the query text is part of the cursor fingerprint and the selected columns
  changed. A client that pages restarts from the first page.
