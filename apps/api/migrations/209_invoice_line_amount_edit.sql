-- Edit a fee on an invoice: a school administrator changes the amount of one fee line on an invoice, from the invoice window, and the line simply
-- shows the new amount. Forward-only. No earlier migration is edited.
--
-- Owner decision (23 Dec 2026): "can we build it without leaving the old figure staying on record and we dont need to have a reason for that edit".
-- So an edit is NOT a change of the total (finance_invoice_adjustments, migration 037): no reason is asked for, nothing is listed under the
-- invoice's changes, and the invoice, its PDF, the reports and the family's Fees screens show the new amount only. The line itself changes.
--
-- Until now invoice lines never changed (migration 037: the application role has SELECT and INSERT only, and test/grants.matrix.test.ts holds
-- `amount_minor` as never updatable). This migration lets exactly one column change, under a guard:
--
--   1. GRANT UPDATE (amount_minor) ON finance_invoice_lines TO figbloom_app. No other column of a line becomes writable: its name, fee, heading,
--      invoice, school and when it was written stay as billed. figbloom_worker gets nothing.
--   2. finance_invoice_line_amount_guard() (new, BEFORE UPDATE, invoker): only the amount may change; it stays whole shillings and above zero
--      (the CHECK of 037 still holds too); the invoice is locked (FOR UPDATE, as the charge, adjustment and payment guards do, so an edit and a
--      payment or another change serialise) and must not be voided; a line taken off the invoice (migration 205: an adjustment names it, and its
--      delta must stay exactly minus the line's amount) cannot change; and the invoice's total afterwards is never below what is paid or below
--      the live charges (the floor "Change total" keeps, migration 037), so a family is never left overpaid and the fees, after any discount,
--      fee taken off or change of the total, never come to less than nothing.
--   3. finance_invoice_lines_touch_update (new, AFTER UPDATE): the invoice recomputes its totals from its lines (finance_touch_invoice(), 037), so
--      lines_minor, total_minor and the balance follow at once. The application still never writes a total.
--
-- Additive. Nothing the CHANGELOG lists as live is removed, renamed or given other arguments or returned columns. finance_invoice_lines_guard()
-- (BEFORE INSERT, migration 195) is unchanged.

CREATE FUNCTION public.finance_invoice_line_amount_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_inv public.finance_invoices%ROWTYPE;
  v_new_total bigint;
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.invoice_id, NEW.fee_item_id, NEW.name, NEW.created_at, NEW.category_name, NEW.category_order, NEW.missed_fees_run_id)
     IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.invoice_id, OLD.fee_item_id, OLD.name, OLD.created_at, OLD.category_name, OLD.category_order, OLD.missed_fees_run_id) THEN
    RAISE EXCEPTION 'only the amount of an invoice line can change' USING ERRCODE = '23514';
  END IF;
  IF NEW.amount_minor IS NOT DISTINCT FROM OLD.amount_minor THEN
    RETURN NEW;
  END IF;
  IF NEW.amount_minor <= 0 OR NEW.amount_minor % 100 <> 0 THEN
    RAISE EXCEPTION 'a line''s amount is whole shillings above zero' USING ERRCODE = '23514';
  END IF;
  SELECT * INTO v_inv FROM public.finance_invoices WHERE id = OLD.invoice_id AND tenant_id = OLD.tenant_id FOR UPDATE;
  IF v_inv.voided_at IS NOT NULL THEN
    RAISE EXCEPTION 'the invoice is voided' USING ERRCODE = '23514';
  END IF;
  IF EXISTS (SELECT 1 FROM public.finance_invoice_adjustments a WHERE a.tenant_id = OLD.tenant_id AND a.removed_line_id = OLD.id) THEN
    RAISE EXCEPTION 'a fee taken off the invoice cannot change' USING ERRCODE = '23514';
  END IF;
  v_new_total := v_inv.total_minor - OLD.amount_minor + NEW.amount_minor;
  IF v_new_total < v_inv.paid_minor OR v_new_total < v_inv.charges_minor THEN
    RAISE EXCEPTION 'the new total is below what is paid or charged' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.finance_invoice_line_amount_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.finance_invoice_line_amount_guard() FROM figbloom_app;

CREATE TRIGGER finance_invoice_line_amount_guard BEFORE UPDATE ON finance_invoice_lines
  FOR EACH ROW EXECUTE FUNCTION public.finance_invoice_line_amount_guard();
CREATE TRIGGER finance_invoice_lines_touch_update AFTER UPDATE OF amount_minor ON finance_invoice_lines
  FOR EACH ROW WHEN (NEW.amount_minor IS DISTINCT FROM OLD.amount_minor) EXECUTE FUNCTION public.finance_touch_invoice();

GRANT UPDATE (amount_minor) ON finance_invoice_lines TO figbloom_app;
