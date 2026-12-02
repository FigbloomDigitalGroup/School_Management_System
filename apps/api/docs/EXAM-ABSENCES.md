# Absent or excused marks (W2.14)

Migration `141_mark_absences.sql`. Tracks why a learner has no score on an assessment without recording a `0` and without counting the paper in averages or report-card totals.

## Model

- `mark_entries.score` becomes nullable and gains `absence text` (`'missed' | 'excused'`).
- Database constraints enforce a strict exclusive-or: every row has either a numeric `score` (with `absence IS NULL`), or an `absence` in `('missed', 'excused')` (with `score IS NULL` and `grade IS NULL`).
- Column-level `UPDATE` on `mark_entries` adds `absence` alongside `score, grade, marked_at, marked_by, row_version`. `DELETE` remains revoked.
- `mark_corrections` gains `previous_absence` and `new_absence`, and `new_score` becomes nullable with the same exclusive-or and no-grade rules. Both OD-1 triggers (`mark_corrections_before_insert` and `mark_entries_publication_lock`) check `absence` alongside `score` and `grade`, so published absent/excused marks stay locked and can transition cleanly to or from a numeric score with a recorded reason.

## Endpoints (additive changes to existing routes)

- `POST /v1/tenants/{tenantId}/assessments/{assessmentId}/marks`: accepts either `{ learner_id, score, grade?, row_version? }` or `{ learner_id, score?: null, absence: "missed" | "excused", row_version? }`. Supplying both `score` and `absence`, supplying neither, or supplying `grade` with `absence` returns `400 validation_error`. Same authorization as scored marks (`resource.academics.write` or the class-subject teacher).
- `GET /v1/tenants/{tenantId}/assessments/{assessmentId}/marks`: each `Mark` now returns `score: string | null` and `absence: "missed" | "excused" | null`.
- `POST` / `GET /v1/tenants/{tenantId}/assessments/{assessmentId}/mark-corrections`: accepts either `score` or `absence` (not both, no `grade` with `absence`) and returns `previous_absence` and `new_absence` on each `MarkCorrection`. `resource.academics.write` only.
- `GET /v1/tenants/{tenantId}/me/children/{learnerId}/results`: each item in `marks` returns `score: string | null` and `absence: "missed" | "excused" | null`. Works for both parents (`resource.family.read`) and learners (`resource.student.self.read`) on published/closed non-archived assessments only; draft assessments never appear.

## Averages and report cards

- Absent/excused rows are never treated as `0`.
- `class_mean` on `GET .../me/children/{learnerId}/results` averages only rows where `score IS NOT NULL` and requires at least `CLASS_MEAN_MIN_MARKS` (3) scored marks; on an absent/excused row itself `class_mean` is `null`.
- `publishReportCard` (`sum_and_mean_of_published_scores`) aggregates only rows where `m.score IS NOT NULL`.
- `assessments.marks_entered` counts all `mark_entries` rows (scored and absent/excused), matching Gradebook completeness.
