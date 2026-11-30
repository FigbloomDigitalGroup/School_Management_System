-- Forward-only. Migrations 001-133 are not edited. Clearing a competency rating back to "unrated" (W1.10c).
--
-- DELETE on learner_competency_ratings stays revoked for figbloom_app (079): the rating's revision history
-- (learner_competency_rating_revisions, 081) points at the row with ON DELETE RESTRICT, and nothing in this API is lost by
-- "delete". A cleared rating keeps its row and its last level; cleared_at / cleared_by say when and by whom. Every reader
-- filters cleared_at IS NULL; rating the item again revives the same row (cleared_at back to NULL, row_version + 1, and a
-- revision row), so the history continues.
--
-- No new policy: the tenant and owner policies from 079 already cover every row, cleared or not. The grant is column-level.

ALTER TABLE learner_competency_ratings
  ADD COLUMN cleared_at timestamptz,
  ADD COLUMN cleared_by uuid REFERENCES users (id) ON DELETE SET NULL;

-- cleared_by is only ever set together with cleared_at (it goes back to NULL when the rating is revived).
ALTER TABLE learner_competency_ratings
  ADD CONSTRAINT learner_competency_ratings_cleared_chk CHECK (cleared_by IS NULL OR cleared_at IS NOT NULL);

GRANT UPDATE (cleared_at, cleared_by) ON learner_competency_ratings TO figbloom_app;
