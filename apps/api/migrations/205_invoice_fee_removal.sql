-- "Take a fee off invoices": a fee that reached a term's invoices by mistake (an optional fee billed to everyone, a fee for the wrong year
-- group) comes off the invoices it should not be on, in one run. Forward-only. No earlier migration is edited.
--
-- Invoice lines never change and are never deleted (migration 037: the application role has SELECT and INSERT only), so a fee is not taken
-- off by touching its line. It is taken off the way every other change of an invoice's total is made: a row in the append-only
-- finance_invoice_adjustments ("Change total", migration 037; discounts, migration 198) that lowers the total by exactly the line's amount,
-- and names the line it takes off. The line stays on record; whoever reads the invoice can see it was billed, taken off, when, by whom and why.
--
--   1. removed_line_id (nullable): the invoice line the change takes off. NULL on every existing row (nothing is backfilled) and on every
--      change that does not take a fee off.
--   2. kind gains 'fee_removed' (a fee taken off: it always LOWERS the total, as a discount does). removed_line_id is set exactly when kind
--      is 'fee_removed'. (`kind IS NOT NULL` is spelled out: with a NULL kind, `kind = 'fee_removed'` alone is NULL.)
--   3. A line is taken off at most once (a unique index), so a second run, or two at the same moment, can never take it off twice.
--   4. finance_adjustments_guard() (migration 037) is replaced with the same signature, the same checks and the same errors, and one more:
--      a change that names a line must be on that line's invoice and lower the total by exactly the line's amount. Everything else it
--      checked is unchanged: the invoice is not voided, the recorded "from" is the invoice's total at that moment (else FB409), the new total
--      is never below what is paid or charged. So a fee is never taken off an invoice where that would leave the family overpaid.
--
-- Additive. Nothing the CHANGELOG lists as live is removed, renamed or given other arguments or returned columns.

ALTER TABLE finance_invoice_adjustments ADD COLUMN removed_line_id uuid;
COMMENT ON COLUMN finance_invoice_adjustments.removed_line_id IS
  'The invoice line this change takes off (kind = ''fee_removed''); NULL for every other change of the total.';

ALTER TABLE finance_invoice_adjustments
  ADD CONSTRAINT finance_invoice_adjustments_removed_line_fk FOREIGN KEY (removed_line_id, tenant_id)
  REFERENCES finance_invoice_lines (id, tenant_id) ON DELETE RESTRICT;

ALTER TABLE finance_invoice_adjustments DROP CONSTRAINT finance_invoice_adjustments_kind_chk;
ALTER TABLE finance_invoice_adjustments
  ADD CONSTRAINT finance_invoice_adjustments_kind_chk CHECK (kind IS NULL OR (kind IN ('discount', 'fee_removed') AND delta_minor < 0));
ALTER TABLE finance_invoice_adjustments
  ADD CONSTRAINT finance_invoice_adjustments_removed_line_chk CHECK ((kind IS NOT NULL AND kind = 'fee_removed') = (removed_line_id IS NOT NULL));

COMMENT ON COLUMN finance_invoice_adjustments.kind IS
  '''discount'' for a discount on the invoice''s fees, ''fee_removed'' for a fee taken off (removed_line_id names its line); both lower the total. NULL for any other change of the total.';

CREATE UNIQUE INDEX finance_invoice_adjustments_removed_line_uidx ON finance_invoice_adjustments (tenant_id, removed_line_id)
  WHERE removed_line_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.finance_adjustments_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_inv public.finance_invoices%ROWTYPE;
  v_line_amount bigint;
BEGIN
  SELECT * INTO v_inv FROM public.finance_invoices WHERE id = NEW.invoice_id AND tenant_id = NEW.tenant_id FOR UPDATE;
  IF v_inv.voided_at IS NOT NULL THEN
    RAISE EXCEPTION 'the invoice is voided' USING ERRCODE = '23514';
  END IF;
  IF NEW.from_total_minor <> v_inv.total_minor THEN
    RAISE EXCEPTION 'the invoice total changed meanwhile' USING ERRCODE = 'FB409';
  END IF;
  IF NEW.to_total_minor < v_inv.paid_minor OR NEW.to_total_minor < v_inv.charges_minor THEN
    RAISE EXCEPTION 'the new total is below what is paid or charged' USING ERRCODE = '23514';
  END IF;
  -- a fee taken off (migration 205): the line is on this invoice, and exactly its amount comes off
  IF NEW.removed_line_id IS NOT NULL THEN
    SELECT l.amount_minor INTO v_line_amount FROM public.finance_invoice_lines l
     WHERE l.id = NEW.removed_line_id AND l.tenant_id = NEW.tenant_id AND l.invoice_id = NEW.invoice_id;
    IF v_line_amount IS NULL OR NEW.delta_minor <> -v_line_amount THEN
      RAISE EXCEPTION 'a fee taken off must be a line of this invoice, and exactly its amount comes off' USING ERRCODE = '23514';
    END IF;
  END IF;
  NEW.created_at := now();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.finance_adjustments_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.finance_adjustments_guard() FROM figbloom_app;
