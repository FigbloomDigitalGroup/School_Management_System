# Archive a term, archive a subject, restore a class

Migration `192_academic_term_archive.sql`. Code: `src/modules/academics/structure.ts` (`archiveTerm`, `archiveSubject`,
`restoreClass`, `TERM_RECORD_SOURCES`), routes in `src/http/routes/academicsStructure.ts`. Tests:
`test/academics.archiveRestore.test.ts`. All three routes need `resource.academics.write`, are idempotent
(`Idempotency-Key`), take no body, and write one audit event (`academics.term.archived`, `academics.subject.archived`,
`academics.class.restored`, all `provisioning`).

| Action | Route | Refused when |
|---|---|---|
| Archive a term | `POST /v1/tenants/{tenantId}/academic-terms/{termId}/archive` | already archived (400); it is the current term (409); any record names it (409, says what) |
| Archive a subject | `POST /v1/tenants/{tenantId}/subjects/{subjectId}/archive` | already archived (400) |
| Restore a class | `POST /v1/tenants/{tenantId}/classes/{classId}/restore` | not archived (400) |

## A term: only a term made by mistake

A term is archived only when nothing is recorded against it. "Anything" is every foreign key to `academic_terms.id`, named in
`TERM_RECORD_SOURCES` (18 table and column pairs: exams, attendance, competency assessments and ratings, fee-helper opt-ins,
arrears carry-forwards, imported arrears (migration 194), fees, invoices, course sections, homework, report card comments and publications, timetable
publications, transport prices). The test compares that list with `pg_constraint`: **add a table that points at a term, and
that test fails until the table is named in the list.**

What archiving does: `archived_at` is set. The term leaves `GET /academic-terms` (unless `include_archived=true`), cannot be edited
or made current, cannot take an attendance register or a timetable publication, and is ignored where the API picks "the term
covering this day" (sick-bay visits, the behaviour points period, the export counts). Its `(academic_year_id, index)` slot is
free again: the unique index is partial (`WHERE archived_at IS NULL`). The database refuses an archived term that is current
(`academic_terms_archived_not_current_chk`). There is no restore.

Known limit: the archive locks the term row, but a foreign key only takes a shared lock on it, so a record written in the same
instant by another request can still land on the term. Nothing in the screens writes against an archived term, and the other
modules do not refuse one either (they read it by id as before).

## A subject: stops being taught, history stays

Archiving ends, in the same transaction, the subject's active teaching assignments (every class) and its active timetable
periods; their ids are in the audit detail. Exams, marks, homework, materials, papers, report cards and a staff member's subject
list are kept and keep naming the subject. The code stays taken (the unique index on `lower(trim(code))` covers archived rows),
so a school that wants the code again must pick another. An archived subject cannot be edited, given a teaching assignment,
given a timetable period, or have a period moved to it (400). There is no restore.

## A class: restore brings back the class row only

`restoreClass` sets `active = true, archived_at = NULL`. The teaching assignments and class memberships that archiving ended are
NOT revived: the school gives the teachers the class again and places the learners in it again. The timetable periods were never
ended, so they are still there. The class name cannot clash with another class: the unique name index covers archived rows.

Owner decision N10 (`docs/handoffs/HIDDEN-CONTROLS-ROADMAP.md`) made "Delete" an archive with no unarchive. Restoring a class is a
deliberate step beyond N10, taken at the owner's request for classes only; terms and subjects still follow N10.
