-- Forward-only. Migrations 001-147 are not edited. Why a learner left the roll
-- (owner decision of 5 Dec 2026, answering owner question 6 of docs/CLASS-PROMOTION.md: leaving certificates, an alumni list).
--
-- Class promotion takes learners off the roll as "graduating" (completed their last class) or "leaving" (withdrawn from the
-- school). Supabase kept neither (both only set `students.active = false`); the API archived them with no reason. One nullable
-- column on the learner now records it:
--
--   departure_reason   NULL, 'graduated' or 'left'.
--
-- NULL means "no reason was recorded": every learner archived before this migration, and every learner archived through
-- `POST /learners/{id}/archive`, which takes no reason. The reason can only be on a learner who is off the roll (a second check,
-- so a bug cannot leave a stale reason on an active learner): `POST /learners/{id}/restore` clears it, and
-- `POST /classes/{classId}/promotion` sets it in the same UPDATE that archives the learner.
--
-- Additive and safe on a table of any size: a nullable column with no default is a catalogue-only change (no rewrite, no per-row
-- work). The two CHECK constraints are added NOT VALID (no scan under the lock) and then validated; every existing row has NULL,
-- so validation cannot fail.
--
-- No new table, policy, function or trigger: the learner's existing row-level security (006: one tenant-scoped policy, FORCEd)
-- already covers every column of every row. The runtime role may read the column through its table-level SELECT grant and may
-- change exactly this one more column (the table-level UPDATE was revoked in 027, so a column not named in a grant cannot be
-- changed by figbloom_app). Nothing else is granted: not to PUBLIC, not to any other role.

ALTER TABLE learners ADD COLUMN departure_reason text;

ALTER TABLE learners
  ADD CONSTRAINT learners_departure_reason_chk CHECK (
    departure_reason IS NULL OR departure_reason IN ('graduated', 'left')
  ) NOT VALID,
  ADD CONSTRAINT learners_departure_reason_archived_chk CHECK (
    departure_reason IS NULL OR (active = false AND archived_at IS NOT NULL)
  ) NOT VALID;

ALTER TABLE learners VALIDATE CONSTRAINT learners_departure_reason_chk;
ALTER TABLE learners VALIDATE CONSTRAINT learners_departure_reason_archived_chk;

GRANT UPDATE (departure_reason) ON learners TO figbloom_app;
