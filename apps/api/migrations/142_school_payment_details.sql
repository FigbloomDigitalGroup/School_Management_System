-- Forward-only. Migrations 001-140 are not edited (141 is reserved for another branch). How a school asks to be paid (W2.20).
--
-- A parent, a learner and the bursar need to see where to send the money: the school's M-Pesa paybill, till, bank
-- details and a free-text note. They are four optional columns on the school's own profile row (016), written by a
-- full school administrator and read by every member who may read the school (`GET /v1/tenants/{tenantId}`).
--
-- Nothing is invented for a school that has not set them: every column is NULL until someone does. No new table, no new
-- policy (school_profiles_tenant / school_profiles_owner from 016 already cover every row, whatever its columns), no
-- SECURITY DEFINER function, no trigger, no per-row has_perm. Reads are covered by the table-level SELECT grant; the write is
-- a column-level UPDATE grant on exactly the four new columns (the table-level UPDATE was revoked in 027, so a column that is
-- not named in a grant cannot be changed by figbloom_app).
--
--   paybill, till     NULL or 5 to 7 digits (the M-Pesa numbers are 5 to 7 digits long).
--   bank details, notes   NULL or 1 to 500 characters with no leading or trailing white space (the API trims what it is sent).

ALTER TABLE school_profiles
  ADD COLUMN payment_paybill text,
  ADD COLUMN payment_till text,
  ADD COLUMN payment_bank_details text,
  ADD COLUMN payment_notes text;

ALTER TABLE school_profiles
  ADD CONSTRAINT school_profiles_payment_paybill_chk CHECK (
    payment_paybill IS NULL OR payment_paybill ~ '^[0-9]{5,7}$'
  ),
  ADD CONSTRAINT school_profiles_payment_till_chk CHECK (
    payment_till IS NULL OR payment_till ~ '^[0-9]{5,7}$'
  ),
  ADD CONSTRAINT school_profiles_payment_bank_details_chk CHECK (
    payment_bank_details IS NULL
    OR (char_length(payment_bank_details) BETWEEN 1 AND 500 AND payment_bank_details = btrim(payment_bank_details))
  ),
  ADD CONSTRAINT school_profiles_payment_notes_chk CHECK (
    payment_notes IS NULL
    OR (char_length(payment_notes) BETWEEN 1 AND 500 AND payment_notes = btrim(payment_notes))
  );

GRANT UPDATE (payment_paybill, payment_till, payment_bank_details, payment_notes) ON school_profiles TO figbloom_app;
