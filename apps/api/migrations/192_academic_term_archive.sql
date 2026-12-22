-- A school can archive an academic term it made by mistake. Forward-only. No earlier migration is edited.
--
-- Until now a term could be made, edited (label and dates) and made current, but never taken out of the school's lists. Fifteen tables hold a
-- RESTRICT foreign key to academic_terms, so a DELETE is out of the question (and the application role has no DELETE on the table). An archived
-- term keeps its row: it leaves the term lists, cannot be made current or edited, and gives its slot (year + index) back, so "Term 3" can be made
-- again. The API only archives a term that nothing is recorded against and that is not the current one (apps/api/src/modules/academics/structure.ts,
-- archiveTerm); the database enforces the one rule that never bends, that an archived term is not current.
--
-- ADDITIVE: no live column, grant, policy, function or route changes meaning, and no row is touched (the column is NULL on every existing term).
--   1. academic_terms.archived_at (nullable).
--   2. a CHECK: an archived term is never the current one.
--   3. a column-level UPDATE grant (the application role has no table-level UPDATE on the table; 029).
--   4. the uniqueness of a term's slot (school, year, index) now holds only for terms that are not archived. The index only gets looser: no existing
--      term is archived, so no existing pair can collide. Nothing in the code names this index or uses it for ON CONFLICT.

ALTER TABLE academic_terms ADD COLUMN archived_at timestamptz;

ALTER TABLE academic_terms
  ADD CONSTRAINT academic_terms_archived_not_current_chk CHECK (archived_at IS NULL OR is_current = false);

GRANT UPDATE (archived_at) ON academic_terms TO figbloom_app;

DROP INDEX academic_terms_year_index_uidx;
CREATE UNIQUE INDEX academic_terms_year_index_uidx
  ON academic_terms (tenant_id, academic_year_id, index)
  WHERE archived_at IS NULL;
