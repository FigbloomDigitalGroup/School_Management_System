-- "Add missed fees": put a fee a learner should have been billed onto the invoice they already have for the term. Forward-only. No earlier
-- migration is edited.
--
-- A billing run skips every learner who already has a live invoice for the term, so a fee added to the structure after billing, an optional
-- fee chosen after billing, an activity joined after billing or a bus taken after billing never reached the invoice. The missed-fees run
-- (modules/finance/missedFees.ts) plans with the ONE billing planner (billingPlan.ts) and writes the lines the invoice is missing.
--
--   1. finance_invoice_lines.missed_fees_run_id (nullable): the missed-fees run that added the line AFTER the invoice was billed. NULL is a
--      line written when the invoice was billed, which is every existing line (nothing is backfilled). So it can always be told which part
--      of an invoice was added later, and by which run (the run's audit event, finance.term.missed_fees_added, names who and when).
--   2. finance_invoice_lines_guard() (migration 037) is replaced with the same signature and the same error. A voided invoice still takes no
--      line at all. An invoice with payments still takes no line written by billing; it takes a line that carries a missed_fees_run_id, so a
--      family that has paid part of the term can still be billed the fee they were missed (the balance goes up; what was paid stays applied,
--      and a payment above the old total stays unapplied exactly as before: migration 044). Lines still never change and are never deleted:
--      the application role keeps SELECT and INSERT only (migration 037).
--
-- Additive. Nothing the CHANGELOG lists as live is removed, renamed or given other arguments or returned columns.

ALTER TABLE finance_invoice_lines ADD COLUMN missed_fees_run_id uuid;
COMMENT ON COLUMN finance_invoice_lines.missed_fees_run_id IS
  'The "Add missed fees" run that added this line after the invoice was billed; NULL for a line written when the invoice was billed.';

CREATE OR REPLACE FUNCTION public.finance_invoice_lines_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM public.finance_invoices i WHERE i.id = NEW.invoice_id AND i.tenant_id = NEW.tenant_id AND i.voided_at IS NOT NULL)
     OR (NEW.missed_fees_run_id IS NULL
         AND EXISTS (SELECT 1 FROM public.finance_payments p WHERE p.invoice_id = NEW.invoice_id AND p.tenant_id = NEW.tenant_id)) THEN
    RAISE EXCEPTION 'lines are fixed once an invoice has payments or is voided' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.finance_invoice_lines_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.finance_invoice_lines_guard() FROM figbloom_app;
