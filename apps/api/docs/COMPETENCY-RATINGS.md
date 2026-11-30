# Competency and value ratings: clearing a rating (W1.10c)

`learner_competency_ratings` holds one current rating per (term, learner, kind, item): `POST /v1/tenants/{tenantId}/competency-ratings`
(rate, change with `row_version`), `GET` (list, paged). This slice adds the way back to "unrated":

`DELETE /v1/tenants/{tenantId}/competency-ratings/{ratingId}`  (`resource.academics.write`, the same right as rating)

- Query `row_version` (optional, positive whole number). When sent it must be the rating's current version, else `409`.
- `200 { "cleared": true }` when it cleared the rating, `200 { "cleared": false }` when the rating was already cleared (nothing
  changes, nothing is audited). It is `200` with a body, not `204`, because every `academics` operation answers with a documented
  JSON body (the OA-1 contract tour checks it).
- `400` for a `ratingId` that is not a uuid or a `row_version` that is not a positive whole number; `404` for a rating that does
  not exist in this school (another school's rating is a `404` too: RLS and the `tenant_id` filter); `403` without the right.

## Why a clear, not a delete (migration 134)

`DELETE` on the table is revoked for the app role (079), and the rating's revision history
(`learner_competency_rating_revisions`, 081) points at the row with `ON DELETE RESTRICT`. Nothing in this API is lost by
"delete", so clearing keeps the row and its last level and sets `cleared_at` / `cleared_by` (new nullable columns, column-level
`UPDATE` grant only; no new policy: the 079 tenant and owner policies already cover every row). `row_version` moves on, so a
client holding the old version cannot overwrite the clear.

- **Readers skip cleared rows**: the list (`GET /competency-ratings`, so also `GET .../{id}` replays), the class and term read
  that feeds a report card (`listCompetencyRatingsForClassTerm`, the report-card builder in `assessments.ts`), and the
  `competency_ratings` count in the reporting overview.
- **Rating again** after a clear is a new current rating: `201 created` with the **same row id**, `row_version + 1`, `cleared_at`
  and `cleared_by` back to `NULL`, and a `learner_competency_rating_revisions` row (previous level = the level it had when it was
  cleared). The list no longer shows the row, so the client has nothing to send as `row_version`: none, `0` or the cleared row's
  own version are accepted; any other number is `409`. Idempotent replay of an old `POST` whose rating was cleared since answers
  `409` ("no longer available"), as for any resource that is gone.
- **Audit**: `academics.competency.cleared` (class `academic`; label "Competency rating cleared") with the rating id, kind, item,
  learner id, term id and the two row versions. The level is not copied into the log. A rating again after a clear is the existing
  `academics.competency.rated` event with `afterClear: true`.

## A published report card keeps what it was published with

`POST /report-cards` stores the class's figures, ratings included, in `report_card_publications.figures` (a snapshot). Clearing a
live rating afterwards does not change a card that was already published, and the existing `POST /competency-ratings` never
looked at publication either, so clearing mirrors it and is **not** refused on a published card. The next card published for the
class and term does not carry the cleared rating. (A report card cannot be withdrawn: decision N11.)

## For the web half

`ReportCards.clearCompetencyRating` (packages/shared/src/capabilities.ts) and `apiSaveCompetencyRating(..., null)` in
`packages/shared/src/api/reportCardsApi.ts` (it throws `NotOnApiError` today). The list gives each rating's `id`, so cache the id
next to the `row_version` it already caches, call `DELETE .../competency-ratings/{id}?row_version=...`, and drop the cached
version after a clear (rating again needs none). Teachers still get `403` (no `resource.academics.write`).
