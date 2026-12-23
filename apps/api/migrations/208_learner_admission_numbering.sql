-- Automatic admission numbers: a school can have the API give each new learner the next admission number in its own format, a prefix
-- and a running number ("KR-1043"), carrying on from the last number it gave by hand or in its old system. Forward-only. No earlier
-- migration is edited.
--
-- One row per school that has set it up; no row means the school types every number, exactly as before. The setting is OFF until the
-- school administrator turns it on, so no school's admissions change by this migration.
--
--   enabled      the API fills in a blank admission number on "add learner" and in the learner CSV import. Off: a blank number is
--                refused as before. A number the office types is always kept, on or off.
--   prefix       the text before the running number ('KR-', 'GDS/', or '' for a plain number). It never ends in a digit: the running
--                number is all the digits at the end of the school's example ("KR-1042" is prefix 'KR-', number 1042).
--   digits       the running number is padded with zeros to at least this many digits (KR-0043 for 4); a number that outgrows it keeps
--                every digit (KR-10000).
--   next_number  the number the next learner gets, unless that admission number is already on the roster (typed by hand, imported,
--                or an archived learner's): then the API moves on to the next free one. Numbers are never reused: an archived learner
--                keeps theirs.
--
-- The application reads the row FOR UPDATE before it gives out a number, so two people adding learners at the same moment wait for
-- each other and never get the same number; the unique index learners_tenant_admission_uidx (migration 006) still refuses a duplicate.
-- Writes: the application role inserts and updates only the setting's own columns; there is no DELETE (turning it off is enabled =
-- false, which keeps the format and the next number for when it is turned back on).
--
-- Additive. Nothing the CHANGELOG lists as live is removed, renamed or given other arguments or returned columns.

CREATE TABLE learner_admission_numbering (
  tenant_id uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE RESTRICT,
  enabled boolean NOT NULL DEFAULT false,
  prefix text NOT NULL DEFAULT '',
  digits smallint NOT NULL DEFAULT 4,
  next_number bigint NOT NULL DEFAULT 1,
  updated_by uuid REFERENCES users (id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT learner_admission_numbering_prefix_len CHECK (char_length(prefix) <= 16),
  CONSTRAINT learner_admission_numbering_prefix_shape CHECK (prefix !~ '[0-9]$' AND prefix !~ '[[:cntrl:]]' AND prefix = btrim(prefix)),
  CONSTRAINT learner_admission_numbering_digits_range CHECK (digits BETWEEN 1 AND 12),
  CONSTRAINT learner_admission_numbering_next_range CHECK (next_number BETWEEN 1 AND 999999999999)
);

COMMENT ON TABLE learner_admission_numbering IS
  'Automatic admission numbers for one school: prefix + running number padded to digits; next_number is the next one given (taken numbers are skipped).';

ALTER TABLE learner_admission_numbering ENABLE ROW LEVEL SECURITY;
ALTER TABLE learner_admission_numbering FORCE ROW LEVEL SECURITY;

CREATE POLICY learner_admission_numbering_tenant ON learner_admission_numbering
  FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

CREATE POLICY learner_admission_numbering_owner ON learner_admission_numbering
  FOR ALL TO PUBLIC
  USING (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'learner_admission_numbering'
  ))
  WITH CHECK (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'learner_admission_numbering'
  ));

REVOKE ALL ON learner_admission_numbering FROM PUBLIC, figbloom_app, figbloom_worker;
GRANT SELECT, INSERT ON learner_admission_numbering TO figbloom_app;
GRANT UPDATE (enabled, prefix, digits, next_number, updated_by, updated_at) ON learner_admission_numbering TO figbloom_app;
