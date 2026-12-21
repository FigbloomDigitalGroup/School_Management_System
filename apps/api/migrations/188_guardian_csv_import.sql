-- Guardian CSV import: a second kind of import batch (next to 'learners_csv', migration 059).
-- Forward-only and additive. The preview ledger, its row-level security, its grants, the seven-day
-- retention (067) and the permission `resource.import.write` are all unchanged: this only lets the
-- ledger hold a batch of kind 'guardians_csv'.
--
-- The importer reads and writes guardians through the existing routes' rules (`resource.guardian.read`,
-- `resource.guardian.write`, `resource.learner.read` are checked next to `resource.import.write`), so no
-- permission is added.

ALTER TABLE public.import_batches DROP CONSTRAINT import_batches_kind_chk;
ALTER TABLE public.import_batches
  ADD CONSTRAINT import_batches_kind_chk CHECK (kind IN ('learners_csv', 'guardians_csv'));
