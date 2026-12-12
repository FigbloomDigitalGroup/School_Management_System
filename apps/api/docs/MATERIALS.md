# Learning materials API: drafts and archive (W1.2)

W1.2 extends the existing `learning_materials` metadata table and its current routes. Uploaded file bytes remain out of scope; an optional HTTPS link is stored directly on the material.

- Migration 127 adds `url`, `published_at`, and `archived_at`. Existing rows are backfilled as published at their creation time to preserve their current family visibility.
- New materials start as drafts. `PATCH` edits title, description, class, subject, or link. Publish and unpublish are separate explicit actions.
- Archive is a one-way, idempotent action. It hides a row from school, teacher, and family lists without deleting the record. There is no restore route.
- Family reads return only published, non-archived rows and may include an HTTPS external link. Teacher and school reads can see drafts.
- `created_at`, `created_by`, and `tenant_id` remain immutable; DELETE stays revoked on the table. Updates use column-level grants and every write emits an audit event with the material id.

## Who may write

**Who may write (teacher writes, owner decision of 3 Dec 2026).** A holder of `resource.academics.write` may write anything, as before. A teacher
without it (a holder of `resource.teaching.read`) may also write, but only for a class **and** subject they hold an **active teaching assignment** for:
their linked, active staff record, an active assignment, an active class (`teacherAssignedToClassSubject`, `src/modules/academics/teaching.ts`; checked by
`authoriseContentWrite`, `src/http/routeKit.ts`). Being only the class teacher, with no assignment for the subject, does not count. For a change to an existing
item the item's current class and subject must pass, and the new ones when the change moves it. That covers create, edit, publish, unpublish and archive of a material. A material that names no class or no subject (shared with every class) is never a teacher's: only the office may post, change, publish or archive it, and a teacher cannot move their own material to one. Everyone else (a parent, a student, a driver, a teacher
with no assignment, another teacher's item, a missing id, another school's teacher) gets the same audited 403 as before, so ids cannot be probed. The permission
annotation in the OpenAPI file stays `resource.academics.write` (as on the marks route); the operation descriptions state the teacher rule. Tests:
`test/teacher.contentWrites.test.ts`.
