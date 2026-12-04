# Online exam paper editing and archive (W1.3)

W1.3 extends the existing online exam paper routes. It does not delete a paper or change the attempt and mark records.

- Migration 128 adds `online_exam_papers.archived_at` and allows column-scoped updates to `title`, `max_score`, `questions`, and `archived_at`. Existing `published_at` behavior and grants remain unchanged.
- `PATCH /v1/tenants/{tenantId}/online-exam-papers/{paperId}` edits title, score ceiling, and question set. Score ceiling and questions become immutable after the first attempt so saved answers, automatic marks, and existing score meaning stay stable; title remains editable.
- `POST .../{paperId}/archive` is idempotent, retains the paper, hides it from school, teacher, and learner lists, prevents publishing and new attempts, and leaves existing in-progress attempts finishable.
- Lifecycle audit events contain only the paper id and changed field names, not question text or answer keys. DELETE stays revoked.

## Who may write

**Who may write (teacher writes, owner decision of 3 Dec 2026).** A holder of `resource.academics.write` may write anything, as before. A teacher
without it (a holder of `resource.teaching.read`) may also write, but only for a class **and** subject they hold an **active teaching assignment** for:
their linked, active staff record, an active assignment, an active class (`teacherAssignedToClassSubject`, `src/modules/academics/teaching.ts`; checked by
`authoriseContentWrite`, `src/http/routeKit.ts`). Being only the class teacher, with no assignment for the subject, does not count. For a change to an existing
item the item's current class and subject must pass, and the new ones when the change moves it. That covers create, edit, publish and archive of an online paper. Publishing a paper makes it visible to the class's learners, so it is the assigned teacher's call for their own paper; publishing exam MARKS and report cards still needs `resource.academics.write`. Everyone else (a parent, a student, a driver, a teacher
with no assignment, another teacher's item, a missing id, another school's teacher) gets the same audited 403 as before, so ids cannot be probed. The permission
annotation in the OpenAPI file stays `resource.academics.write` (as on the marks route); the operation descriptions state the teacher rule. Tests:
`test/teacher.contentWrites.test.ts`.
