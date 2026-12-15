# Homework hand-in: marking one piece of homework done (W2.1, API half)

This note records the API design for W2.1. It extends `homework_items` (see `HOMEWORK.md`) and the family and learner homework read; it does not create a second homework feature. The web screens move in the W2.1 web slice after this API slice lands: `Parent.homeworkDone`, `Student.homeworkDone` and `Homework.submissions` stay off on the API build until then.

## What it does

A learner, or the parent of a young learner, marks one piece of homework done, or takes that back. The family and learner homework reads say whether each item is done and by whom. A teacher sees how many learners have handed in. "Done" is a row in `homework_submissions` with `cleared_at` empty; it is the same meaning as the live `assignment_submissions` row. Files and photos are **not** part of this slice (they are wave F3).

## Who may mark (mirrors `may_mark_submission` on Supabase)

| Caller | Rule |
|---|---|
| The learner (a `student` login) | Their own learner only (`student_my_learner()`), always. |
| A parent | A child linked to them (`family_my_children()`), and **only** when the child's class is young. A parent of an older learner gets `403` ("Homework for older learners is marked by the learner."). |
| Staff, administrators, an Academics-area holder | Not on this route (the family gate answers the usual audited `403`). Marking on a learner's behalf has no screen, so it is not built. |

The homework must be a non-archived item of the learner's **current-year class** (the class the family read lists from); any other id, another class's item, an archived item or an unknown id is `404`. Marking is allowed after the due date, as on Supabase (no rule there).

A "young" class is worked out as the live `is_young_class(level, year)` and the web's `isYoungLearner` do it, plus one level they do not have: `classes.education_level` is `'playgroup'` (the year before PP1, migration 180) or `'pre_primary'`, or `education_level = 'primary'` with `form_level <= 3`. A Playgroup class is as young as a pre-primary one. The API stores the level in `education_level` (migration 079) and the year in `form_level`, not in Supabase's `level` / `form_level`. A class with no `education_level`, or a primary class with no year, is **not** young (an SQL `NULL` comparison is not true, as on Supabase): the learner and the school can still mark; the parent cannot.

Permission: no new permission code. The route is a learner-record route, so it uses the permissions the per-learner reads already use, through the same gate (`inChild`): `resource.family.read` for a parent and `resource.student.self.read` for a learner, then "is this my child / my learner". This is how the other writes of those two roles are authorised (a learner's exam-answer save uses `resource.student.self.read`; a parent's transport-notification read mark uses `resource.transport.family_read`), so no role gains a new grant and the RBAC matrix gains one `ANY_OF` line, the same as the family reads. A teacher or administrator calling it gets the audited `403` for `resource.family.read`.

## The table (migration 135)

`homework_submissions` (forced RLS, tenant policy and owner-only policy, as every school table): `id`, `tenant_id`, `homework_id` and `learner_id` (composite foreign keys with `tenant_id`, `ON DELETE RESTRICT`), `marked_by` (the user, `ON DELETE SET NULL`), `marked_by_role` (`student`, `family` or `staff`: so a read can say who without reading profiles), `marked_at`, `cleared_at`, `cleared_by`, `created_at`, `updated_at`. One row per `(tenant_id, homework_id, learner_id)`.

Undo keeps the row and stamps `cleared_at` / `cleared_by` (the pattern of migration 134 for competency ratings); `DELETE` stays revoked. Marking again after a clear **reuses the row** (`cleared_at` back to empty, the new `marked_by`, `marked_by_role` and `marked_at`). Grants: `SELECT, INSERT` and a column-level `UPDATE` of `marked_by`, `marked_by_role`, `marked_at`, `cleared_at`, `cleared_by`, `updated_at` only. No `SECURITY DEFINER` function, no trigger, no new policy.

The mark is one statement, `INSERT ... ON CONFLICT (tenant_id, homework_id, learner_id) DO UPDATE ... WHERE cleared_at IS NOT NULL`; the clear is one `UPDATE ... WHERE cleared_at IS NULL`. Repeating the same request changes no row and writes no audit event, and two requests at once cannot both write.

## The route

`PUT /v1/tenants/{tenantId}/me/children/{learnerId}/homework/{homeworkId}/done`, body `{ "done": boolean }`, answers `200`:

```json
{ "homework_id": "...", "learner_id": "...", "done": true, "done_by": "you", "marked_at": "2026-12-01T08:00:00.000Z" }
```

`done_by` is `you` (the caller marked it), `learner` (the learner's account did, and the caller is not the learner), `family` (a parent did, and the caller is not that person) or `school` (staff did), and `null` with `marked_at: null` when not done. `400` for a body that is not `{ "done": boolean }` or a non-uuid id; `401`, `403` and `404` as above. The route takes the optional `Idempotency-Key` header: a replay with the same key and body answers the **current** state of that homework for that learner.

## Reads

- `GET .../me/children/{learnerId}/homework` (parent and learner): every item gains `done` and `done_by` (same words as above, from the caller's side; for the learner reading their own work, their own mark is `you`). The response gains `parent_may_mark_done`: true only when the reader is a parent **and** the class is young (always false for a learner's own read). One extra statement for the whole page (the class's young flag and the page's marks together), not one per item.
- Teacher reads: every homework item returned to staff (`POST`, `GET` and `PATCH` and archive on `/homework-items`, and `GET /me/teaching/homework-items`) gains `handed_in_count`: learners with an uncleared mark who are **currently active in the item's class** (an active membership of that class and a learner who is not archived). A learner who left the class, an archived learner and a cleared mark are not counted. It is a count only; there is no per-learner list.

Old paging cursors on the two staff lists are refused once after deploy (the query text is part of the cursor fingerprint).

## Audit

`academics.homework.marked_done` and `academics.homework.unmarked`, class `academic`, written only when the state changes, with the homework id, the learner id and the role (`student` or `family`) only; never a title or text.

## Not built

- Files and photos on a hand-in (wave F3): `homework_submissions` has no `file_path`.
- Staff marking on a learner's behalf: no screen uses it.
- A per-homework list of who has handed in: counts only.
- Any rule about due dates or late marks (the live app has none).

## Decisions and defaults

1. **No new permission code.** The two existing per-learner read permissions authorise this write, through the existing gate (above).
2. **Unknown level or year means not young** (a parent cannot mark; the learner and the school can). Mirrors the SQL `NULL` semantics of `is_young_class`. A class that never set `education_level` (for example one that was made with only a name and a year) is in this group. The web's `levelOfChildClass` guesses a level from a class's *name* ("PP1"); the API does not.
3. **Who may undo** is who may mark, as on Supabase: a parent of a young learner can take back a mark the learner made, and the learner can take back a mark a parent made.
4. **The 403 for an older learner is checked before the homework is looked up**, so a parent of an older learner always gets the same answer.
5. **A clear is not shown to anyone.** After an undo the item reads as not done, with no trace of who undid it (the row keeps `cleared_by` for the school's records).
6. **Marks of a class the learner left stay in the table** but are never read: the family read lists the current class's items only, and the teacher count needs an active membership.
7. **Audit only on change**, and the actor is the parent's or the learner's own account, so these events appear in the school's audit log as academic events.
