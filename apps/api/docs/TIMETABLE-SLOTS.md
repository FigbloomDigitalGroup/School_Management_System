# Timetable slots: edit and archive (W1.9)

Status: API implemented on `feature/api-timetable-slots-w19` (no database migration needed). Web PR (`Setup.classTimetable`) follows after this PR merges into `dev-joe`.

## Why no migration is needed

Migration `029_academic_structure.sql` already created `timetable_slots` with:

- `active boolean NOT NULL DEFAULT true`, `archived_at timestamptz`, `updated_at timestamptz`, and `timetable_slots_archive_consistency`.
- Forced row-level security (`timetable_slots_tenant` and `timetable_slots_owner`).
- `GRANT UPDATE (subject_id, teaching_assignment_id, day_of_week, starts_at, ends_at, room, active, archived_at, updated_at) ON timetable_slots TO figbloom_app;`
- `REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON timetable_slots FROM figbloom_app;`

Delete means archive across the API; nothing is hard-deleted.

## Endpoints

### `PATCH /v1/tenants/{tenantId}/timetable-slots/{slotId}`

- **Authz**: `resource.academics.write` (same as `POST /v1/tenants/{tenantId}/timetable-slots`).
- **Body**: at least one of `subject_id`, `teaching_assignment_id` (nullable), `day_of_week` (1–7), `starts_at`, `ends_at`, `room` (nullable, trimmed 1–64 chars or cleared to `null`). `class_id` is not editable.
- **Rules**:
  - `404 not_found` when the slot does not exist in this tenant.
  - `400 validation_error` when the slot is already archived (`active = false`), when `ends_at <= starts_at` (comparing normalized `HH:MM:SS` times), when `subject_id` is not found in this tenant, or when a non-null `teaching_assignment_id` is not an active assignment for the slot's `(class_id, subject_id)`.
  - When `subject_id` changes and `teaching_assignment_id` is omitted, `teaching_assignment_id` is cleared to `null` so a stale assignment for the previous subject is not left behind.
  - Takes the same transaction advisory lock as `POST /timetable-slots` (`timetable:<tenantId>:<classId>:<dayOfWeek>`) and checks for overlap against other active slots (`id <> slotId`) for the same class and day. Returns `409 conflict` on overlap; adjacent `ends_at == starts_at` is allowed.
- **Audit**: `academics.timetable.slot_updated` (classified as `academic` in the school audit log).
- **Response**: `200 { slot }`.

### `POST /v1/tenants/{tenantId}/timetable-slots/{slotId}/archive`

- **Authz**: `resource.academics.write`.
- **Idempotency**: optional `Idempotency-Key` header (same pattern as `classes/{classId}/archive` and `teaching-assignments/{assignmentId}/archive`).
- **Rules**:
  - Sets `active = false, archived_at = now(), updated_at = now()`.
  - `404 not_found` when the slot does not exist in this tenant.
  - `400 validation_error` when the slot is already archived.
  - Archived slots no longer block overlaps on `POST` or `PATCH`, and are excluded from `GET /timetable-slots?active=true`.
- **Audit**: `academics.timetable.slot_archived` (classified as `academic` in the school audit log).
- **Response**: `200 { slot }`.

## Handoff for the W1.9 Web PR (next agent)

Once this API PR is merged into `dev-joe`, the follow-up web PR enables `Setup.classTimetable` (`docs/handoffs/HIDDEN-CONTROLS-ROADMAP.md` slice W1.9):

1. Create a worktree off `origin/dev-joe` (e.g. `C:\Users\Admin\Desktop\Projects\sms-wt\w19-timetable-slots-web`, branch `feature/web-api-timetable-slots-w19`).
2. Add `apiUpdateClassPeriod` (calls `PATCH /v1/tenants/{tenantId}/timetable-slots/{slotId}`) and `apiArchiveClassPeriod` (calls `POST /v1/tenants/{tenantId}/timetable-slots/{slotId}/archive`) to `packages/shared/src/api/timetableApi.ts`, and wire them into the shared timetable functions that the class timetable editor calls.
3. Flip `Setup.classTimetable` to `true` in `packages/shared/src/capabilities.ts`, and update its comment (remove the stale reason).
4. On the API build, ensure the remove/delete control says **Archive** (or clearly indicates archiving, consistent with the roadmap's "Delete means archive" rule) and handles `409 conflict` cleanly when moving/editing a slot onto an occupied time.
5. Add unit tests in `packages/shared/src/api/timetableApi.test.ts`, update `docs/web-on-api/timetable-classes-courses.md`, add a `CHANGELOG.md` bullet under `Unreleased`, run a browser pass against a throwaway API, and open the PR into `dev-joe`.
