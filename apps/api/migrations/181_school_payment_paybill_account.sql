-- Forward-only. Migrations 001-180 are not edited (179 is the device-sessions branch, 180 the playgroup level). The account number that goes
-- with the school's paybill.
--
-- Paying a paybill by hand takes two numbers: the paybill (business number) and an account number. 142 stored the paybill; a parent had no way to
-- be told the account, so schools wrote it into the free-text note. It is one more optional column on the school's own profile row (016), written
-- by a full school administrator with the other four payment details and read by every member who may read the school (`GET /v1/tenants/{tenantId}`).
--
-- Nothing is invented for a school that has not set it: NULL until someone does. No new table, no new policy (school_profiles_tenant /
-- school_profiles_owner from 016 already cover every row, whatever its columns), no SECURITY DEFINER function, no trigger. Reads are covered by the
-- table-level SELECT grant; the write is a column-level UPDATE grant on exactly the new column (the table-level UPDATE was revoked in 027).
--
--   payment_paybill_account   NULL or 1 to 40 characters with no leading or trailing white space (the API trims what it is sent and refuses control
--                             characters, which the database does not check, as for the bank details). Free text and not digits only, because a
--                             paybill's account is often letters and digits (a school's own code, or "Admission number").
--   needs a paybill           an account number only means something beside a paybill, so the database refuses one with no paybill.

ALTER TABLE school_profiles
  ADD COLUMN payment_paybill_account text;

ALTER TABLE school_profiles
  ADD CONSTRAINT school_profiles_payment_paybill_account_chk CHECK (
    payment_paybill_account IS NULL
    OR (char_length(payment_paybill_account) BETWEEN 1 AND 40 AND payment_paybill_account = btrim(payment_paybill_account))
  ),
  ADD CONSTRAINT school_profiles_payment_paybill_account_needs_paybill_chk CHECK (
    payment_paybill_account IS NULL OR payment_paybill IS NOT NULL
  );

GRANT UPDATE (payment_paybill_account) ON school_profiles TO figbloom_app;
