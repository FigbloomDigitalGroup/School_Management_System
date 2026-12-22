-- Learner updates CSV import: a third kind of import batch (next to 'learners_csv', migration 059, and 'guardians_csv', migration 188).
-- Forward-only and additive. The preview ledger, its row-level security, its grants, the seven-day retention (067) and the permission
-- `resource.import.write` are all unchanged: this only lets the ledger hold a batch of kind 'learner_updates_csv'.
--
-- The importer changes learners ALREADY in the school (found by admission number) through the existing write paths (learner details, class
-- placement, bus assignment, activity membership, boarding allocation), so those paths' own rules, grants and audit events apply. No new
-- permission is added: `resource.import.write` and `resource.learner.read` are checked up front, and each group of columns in the file
-- additionally needs the permission that group's own screen needs (checked in the API, see docs/LEARNER-UPDATES-CSV-IMPORT.md).

ALTER TABLE public.import_batches DROP CONSTRAINT import_batches_kind_chk;
ALTER TABLE public.import_batches
  ADD CONSTRAINT import_batches_kind_chk CHECK (kind IN ('learners_csv', 'guardians_csv', 'learner_updates_csv'));
