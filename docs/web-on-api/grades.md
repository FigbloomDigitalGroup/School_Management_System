# Grades: exams, the gradebook, performance and reports

Part of [the web app on the new API](../WEB_ON_THE_NEW_API.md), which explains why each area has its own file.


Five pages: `admin/exams`, `teacher/gradebook`, `admin/performance` and `teacher/performance` (one screen), and `admin/reports`.
They are the Supabase app's own screens. The API side is `packages/shared/src/api/gradesApi.ts` (exams and marks),
`performanceApi.ts` (the charts) and `reportsApi.ts` (the term report); `gradesCapabilities()` and `fetchGradesAccess()` in
`capabilities.ts` and `teacherData.ts` say what is hidden. Report cards are not here (another slice).

## How the API's model differs

- **An exam is a name for the term** on Supabase. The API has no such record: it has an **assessment for each class and
  subject** (a title, a kind, `max_score`, a status of draft, published or closed). So on the API an exam is every assessment
  of kind `exam` with the same title in a term, and its id is `<termId>|<title>`. "New exam" makes one assessment for every
  class of the term's year and subject that has a teacher (one request each, four at a time). "Add new class subjects" makes
  the missing ones later, when a subject was given a teacher after the exam was made.
- **The paper's total is `max_score`** (up to 10,000, decimals allowed), not a fixed 100. "New exam" asks for it. The
  Gradebook header, the limit on a mark and the decimals follow it. Grades and means are worked out as percentages, so exams
  with different totals still compare.
- **Publishing is final and is the Academics area's.** A teacher who is assigned the class and subject can save marks (a
  draft) but cannot publish; the school office publishes from the Exams page (the "Papers" window: publish or close one paper,
  or all drafts). A published paper stays read-only in the Gradebook. Staff with `resource.academics.write` can use **Correct**
  beside a learner's mark, enter a 5–500 character reason, and send the mark's current `row_version` to
  `/assessments/{assessmentId}/mark-corrections`. The API keeps the original and replacement score, actor, time and reason in an
  append-only history; a missing mark starts at row version 0. "Withdraw results" remains unavailable.
- **Rename and archive work paper by paper (W1.5).** `PATCH /assessments/{id}` renames one exam-kind assessment and
  `POST /assessments/{id}/archive` archives one (idempotent, `resource.academics.write`); there is no grouped route and no
  `DELETE`. So **Rename** sends one call per paper of the exam, four at a time, and **Archive** (the API build's "Delete", owner
  decision N10) does the same. Both are safe to repeat, and the screen says how far they got: "Renamed 3 of 4 papers (1
  failed: ...). Press Rename again to finish the rest." and "Archived 3 of 4 papers of "Mock 1" (1 failed: ...). Press Archive
  again to finish the rest." After a part-way rename the exam is in two halves with two names until the second press; the rename
  joins them (it refuses a name only when another exam of the term has that name for one of the *same* classes and subjects).
  Archiving keeps every paper and mark and the report cards already published; the exam leaves every active list, the Gradebook,
  Performance, Reports, report-card sources and the results learners and parents see, and takes no more marks. The dialog says
  all of that, and that there is no restore. An archived exam's name can be used again for a new exam. Only assessments of kind
  `exam` are sent; homework or other kinds with the same title are never touched.
- **"Marks entered" is the sum of the papers' `marks_entered`** (the number of stored marks of an assessment, on every
  assessment the API lists). Supabase counts the exam's mark rows, which also include a learner marked absent; since W2.14 the
  API counts a missed or excused learner too (an absence is a stored mark row), so the two builds agree. A learner nobody has
  typed `abs` for still has no row. The "Papers" window still counts each paper with its own read (it could use `marks_entered`
  too; left as it was).
- **`abs` saves a missed paper, never a 0 (W2.14).** A blank score (`abs`, `absent` or `-`) is saved as `absence: "missed"` with
  no score (`apiSaveExamMarks`), over a saved mark too (draft papers only; a published paper is still refused before anything
  is written). A learner already recorded as missed or excused is left as they are, so an excused learner is never turned into
  a missed one. The Gradebook labels them "Missed" or "Excused" (`apiFetchMarkAbsences`, one more read of the paper's marks per
  load, the same read the marks use). Nothing in the Gradebook records "excused": the API accepts it, the web has no control for
  it. A published absence can be corrected to a score through the correction dialog, but the dialog takes a score only, so a
  published mark cannot be corrected *to* absent from the web. Family and learner results leave an absence out of the exam's
  subjects, the count and every mean, and list it under the exam as "Missed" or "Excused" (`Parent.examAbsences`,
  `Student.examAbsences`).
- **No bulk write.** Marks are sent four at a time; only marks that changed are sent (with the `row_version` they were read at);
  a failure says how many were saved ("Saved 2 of 3 marks (1 failed: ...)").

## What a person can do, by role (checked on a real API)

| | School admin | Teacher with the Academics and People areas | Plain teacher (class or subject teacher, no areas) |
|---|---|---|---|
| Exams | all of it: new exam, papers, publish, close, add new class subjects | no menu page unless the Academics area opens the admin console; publishing needs `resource.academics.write` | no page |
| Gradebook | not a teacher page (no classes of their own) | enters marks for the classes and subjects they teach, and publishes | enters and saves draft marks for the classes and subjects they are assigned to; cannot publish (the office does, in Exams) |
| Performance | the whole school, or one class | their classes | their classes (learner names from `/me/teaching/learners`) |
| Reports | all of it (full admins only, as on Supabase) | no page | no page |

A plain teacher can read classes, class memberships, assessments and marks of the classes they teach (OD-2), the terms of those classes' years,
and the names of their learners (`GET /me/teaching/learners`, the same read the register uses). The Gradebook opens for anyone who holds
`resource.teaching.read` (every teacher), and reads only those. A teacher's subjects in a class come from their own teaching
assignments, found through `GET /staff/me` when they may not read the staff list; a class teacher with no subject assigned in the
class sees "You aren't assigned any subjects in this class yet" and cannot save marks (the API lets only a teacher of the class
and subject, or an Academics writer, save a mark). Publishing still needs `resource.academics.write`. Someone who holds neither the Academics
and People areas nor `resource.teaching.read` (a role with no teaching link) still sees: "The new system does not let you read this school's terms,
subjects and learners with the access you have, so the Gradebook cannot open for you yet. Ask the school office to give you the
Academics and People areas." (Before this, that was what every plain teacher saw, and the same gap stopped the teacher's Attendance
page, finding 23; the register and Performance now read the teacher's own learners too.)

## What the API cannot do yet (hidden on the API build)

`gradesCapabilities()` hides these, and the shared function behind each throws `NotOnApiError`:

| Hidden on the API build | Missing in the API |
|---|---|
| Withdraw results | publication is final; a published paper cannot be taken back to draft |
| The CBE strand gradebook (the "Strand assessment" tab) | a subject has no learning area, so its strands cannot be found; CBE results are written by Academics writers only |
| The higher-education gradebook | the API keeps one final grade for each enrolment (`/he-enrolments/{id}/grade`), not a section's assessments and marks; the screen shows a sentence |

## How the figures are worked out

- **Performance** (`performanceApi.ts`): the published and closed papers of kind `exam` (one list), their marks (one read per
  paper, six at a time, kept for a minute because a published paper's marks are final), the terms, subjects, classes and who
  teaches each (staff names only if the staff list may be read). Rows are percentages of each paper's own total. Only published
  results count, like Supabase.
- **Reports** (`reportsApi.ts`): the API's reports (`/reports/overview`, `finance-summary`, `academics-summary`) are
  whole-school counts with nothing by class. So attendance comes from `/attendance-counted` (every entry of the term, 200 to a
  page, counted by class), fees from the term's invoices joined to each active learner's class, and the class means from the
  marks of the latest exam to go out. A class mean uses published papers only (Supabase's counted any entered mark, FIG-1441).
  A big school waits longer than it did on Supabase (finding 25).
- **CBE figures** (`performanceApi.ts`): the API lists CBE assessments with `classReadScope` applied before the web asks for
  results. Performance reads published assessments and their paginated results once per assessment (six assessments at a time),
  then groups learner judgements by month. Reports reads the latest published assessment per class and learning area for the
  selected term, reads each selected assessment's results once, and folds strand levels into EE/ME/AE/BE bands. The report
  needs Academics read for learning-area names; plain teachers only get the classes the API scopes to them.

## Things found in the API while doing this

(Numbered so that no other slice shares a number: this slice's findings are 23 to 28.)

23. **A plain teacher cannot read what the teacher pages need.** They read classes, memberships, teaching assignments, assessments
    and marks (OD-2 scoped), but `/academic-terms`, `/subjects`, `/learners` and `/staff` answer 403, so they have no term, no
    subject names, no learner names and cannot tell which subjects are theirs. The Gradebook, Performance and the teacher's
    Attendance page cannot work for them. A teacher read of the current term, of the subjects they teach, and of the names of
    the learners in classes they teach (on `/class-memberships`, say) would fix all three.
24. **A teacher cannot publish their own marks.** Mark writes are open to the assigned teacher; `publish` and `close` need
    `resource.academics.write`. Supabase let each teacher publish their own class and subject. If that is wanted, `publish`
    could accept the assigned teacher, as the mark write does. Publication is also final (no withdraw), and a mark cannot be
    deleted (an absence can be saved since W2.14: `score` is `null` with `absence` set).
25. **No per-class term figures.** Reports needs attendance, fees and marks by class for a term. Supabase did this in
    `term_class_figures`. On the API the web reads every attendance entry of the term (`/attendance-counted`, 200 a page): a
    school of 500 learners over a 60-day term is about 150 requests, one of 1,500 about 450. A `GET /reports/term-class-figures`
    (attendance here and total, billed and paid, and a mark mean for an exam, per class) would be one request. Also,
    `/attendance-counted` accepts `classId` in the route and the description, but the OpenAPI file does not list the parameter.
26. **An exam is not a record.** An exam is a title shared by the per-class assessments, so it has no rename, no delete, no
    mark count, and making one takes one request for each class and subject. A term-level exam record (name, total) that the
    assessments point to would give all of these, and let the web publish a whole exam in one call. (W1.5 added a rename, an
    archive and `marks_entered` for each assessment; the exam is still not a record, see ex-1.)
27. **A subject has no learning area**, so a CBE assessment (`learning_area_id`) cannot be chosen from the subject a teacher
    teaches, and the strands of a subject cannot be found. CBE results can be written only by Academics writers. W0.4 uses the
    learning area already recorded on published CBE assessments for read-only charts and reports; it does not add the missing
    subject-to-learning-area link or the CBE strand gradebook. (Update: the subject read now returns `learning_area_id`, so a
    linked subject can be turned into its learning area. The Subjects page on the API build now has the screen that links one:
    a "Learning area" choice on each subject (`Setup.subjectLearningArea`), which can also make the school's own learning area
    from the subject, so a school with none can start. See `docs/web-on-api/setup-classes-subjects.md`.)
28. **Higher education marks.** The API has one grade per enrolment and no section assessments with marks, so the course
    gradebook (`GpaGradebook`) has nothing to run on.

W1.5 (exam rename, archive and mark counts) findings, numbered `ex-`:

- **ex-1. Rename and archive are one call per paper, with no grouped route.** An exam is a title shared by one assessment per
  class and subject, so renaming or archiving it from the Exams page is N calls (4 at a time) and can stop part way, leaving
  an exam half renamed (two names) or half archived until the button is pressed again. The web says how many went through and a
  second press finishes, but a route that takes `{ term_id, title }` (or a term-level exam record, finding 26) would make it
  one atomic call.
- **ex-2. The marks of an archived exam can be read by no route.** The marks are kept in the database, and published report
  cards keep their snapshot, but `GET .../assessments/{id}/marks` on an archived assessment answers 404 "Assessment not found",
  `GET /assessments` has no way to list archived rows (`archived=true` is ignored), and there is no restore or unarchive. Writing
  a mark to an archived assessment is also a 404, not a 409, so the web cannot tell "archived" from "never existed" (its
  sentence says "...or the exam was archived"). An office that archives by mistake has no way back from the app. A read of
  archived exams for Academics writers, and an unarchive route, would close this.
- **ex-3. Nothing stops two papers with the same title for one class and subject.** There is no uniqueness on
  `(class, subject, term, title)`, so name uniqueness is the web's check (the Exams page before a create, the rename before it
  sends anything). Two people working at once can still make or rename into a duplicate; a unique index on active exam-kind
  rows would make the API the authority.
