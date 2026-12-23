-- "Put a fee back": a fee taken off a term's invoices (migration 205) goes back on them, in one run, when it turns out it should be billed
-- after all. Forward-only. No earlier migration is edited.
--
-- A fee came off as a row in the append-only finance_invoice_adjustments (kind 'fee_removed', naming the line, lowering the total by exactly
-- its amount). It goes back on the same way: one more row, kind 'fee_restored', naming the row it reverses (restores_adjustment_id) and
-- raising the total by exactly what that row took off. Nothing is updated or deleted: whoever reads the invoice sees the fee billed, taken
-- off and put back, when, by whom and why. A line is "taken off" while it has a removal that no put-back names.
--
--   1. restores_adjustment_id (nullable): the fee taken off that this change puts back. NULL on every existing row (nothing is backfilled)
--      and on every change that does not put a fee back.
--   2. kind gains 'fee_restored' (a fee put back: it always RAISES the total). restores_adjustment_id is set exactly when kind is
--      'fee_restored'. (`kind IS NOT NULL` is spelled out: with a NULL kind, `kind = 'fee_restored'` alone is NULL.)
--   3. A removal is put back at most once (a unique index), so a second run, or two at the same moment, can never put it back twice.
--   4. A fee put back can be taken off again. So "a line is taken off at most once" (migration 205's unique index on removed_line_id) becomes
--      "a line is taken off at most once AT A TIME": the index is replaced by a plain one (for the "is this line taken off" lookups every
--      report makes), and finance_adjustments_guard() refuses a removal of a line that is taken off now, with the same error code (23505) the
--      index gave. The guard locks the invoice row first and a line is on one invoice, so two removals of one line can never pass together;
--      and the "from" total check already refuses the second of two changes made from the same total.
--   5. finance_adjustments_guard() is replaced with the same signature, the same checks and the same errors, and two more: a removal of a line
--      that is taken off now is refused (4), and a put-back must reverse a removal of this invoice, raising the total by exactly what it took off.
--   6. finance_invoice_line_amount_guard() (migration 209, "Edit a fee on an invoice") is replaced with the same signature and every check it
--      had, but its "a fee taken off cannot change" now means taken off NOW: a removal that no put-back names. A fee put back is billed again,
--      so its amount may be edited like any other; if it is taken off again, exactly its amount at that moment comes off (the guard above), and
--      putting it back raises the total by exactly that. While a fee is off its amount still cannot change, so a removal's delta stays exactly
--      minus its line's amount.
--
-- Additive for every table, function and policy the CHANGELOG lists: one new nullable column, one CHECK widened, one CHECK added, one unique
-- index added; one unique partial index (migration 205's) replaced by a plain index as (4) says; finance_adjustments_guard() and
-- finance_invoice_line_amount_guard() replaced with the same signatures and every check they had.

ALTER TABLE finance_invoice_adjustments ADD COLUMN restores_adjustment_id uuid;
COMMENT ON COLUMN finance_invoice_adjustments.restores_adjustment_id IS
  'The fee taken off (a kind = ''fee_removed'' row of this table) that this change puts back (kind = ''fee_restored''); NULL for every other change of the total.';

ALTER TABLE finance_invoice_adjustments
  ADD CONSTRAINT finance_invoice_adjustments_restores_fk FOREIGN KEY (restores_adjustment_id, tenant_id)
  REFERENCES finance_invoice_adjustments (id, tenant_id) ON DELETE RESTRICT;

ALTER TABLE finance_invoice_adjustments DROP CONSTRAINT finance_invoice_adjustments_kind_chk;
ALTER TABLE finance_invoice_adjustments
  ADD CONSTRAINT finance_invoice_adjustments_kind_chk CHECK (
    kind IS NULL
    OR (kind IN ('discount', 'fee_removed') AND delta_minor < 0)
    OR (kind = 'fee_restored' AND delta_minor > 0)
  );
ALTER TABLE finance_invoice_adjustments
  ADD CONSTRAINT finance_invoice_adjustments_restores_chk CHECK ((kind IS NOT NULL AND kind = 'fee_restored') = (restores_adjustment_id IS NOT NULL));

COMMENT ON COLUMN finance_invoice_adjustments.kind IS
  '''discount'' for a discount on the invoice''s fees and ''fee_removed'' for a fee taken off (removed_line_id names its line): both lower the total; ''fee_restored'' for a fee put back (restores_adjustment_id names the removal it reverses): it raises the total. NULL for any other change of the total.';

CREATE UNIQUE INDEX finance_invoice_adjustments_restores_uidx ON finance_invoice_adjustments (tenant_id, restores_adjustment_id)
  WHERE restores_adjustment_id IS NOT NULL;

-- (4) a line may be taken off again once it is put back: at most once at a time, held by the guard below
DROP INDEX finance_invoice_adjustments_removed_line_uidx;
CREATE INDEX finance_invoice_adjustments_removed_line_idx ON finance_invoice_adjustments (tenant_id, removed_line_id)
  WHERE removed_line_id IS NOT NULL;

CREATE OR REPLACE FUNCTION public.finance_adjustments_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_inv public.finance_invoices%ROWTYPE;
  v_line_amount bigint;
  v_removed public.finance_invoice_adjustments%ROWTYPE;
BEGIN
  -- every change of one invoice's total takes this lock first, so the checks below read what is committed, one change at a time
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
    -- ... and it is not taken off now (migration 210: once put back, it may come off again)
    IF EXISTS (SELECT 1 FROM public.finance_invoice_adjustments r
                WHERE r.tenant_id = NEW.tenant_id AND r.removed_line_id = NEW.removed_line_id
                  AND NOT EXISTS (SELECT 1 FROM public.finance_invoice_adjustments b
                                   WHERE b.tenant_id = r.tenant_id AND b.restores_adjustment_id = r.id)) THEN
      RAISE EXCEPTION 'the fee is already taken off this invoice' USING ERRCODE = '23505';
    END IF;
  END IF;
  -- a fee put back (migration 210): it reverses a fee taken off this invoice, and exactly what came off goes back on
  IF NEW.restores_adjustment_id IS NOT NULL THEN
    SELECT * INTO v_removed FROM public.finance_invoice_adjustments r
     WHERE r.id = NEW.restores_adjustment_id AND r.tenant_id = NEW.tenant_id;
    IF v_removed.id IS NULL OR v_removed.kind IS DISTINCT FROM 'fee_removed' OR v_removed.invoice_id <> NEW.invoice_id
       OR NEW.delta_minor <> -v_removed.delta_minor THEN
      RAISE EXCEPTION 'a fee put back must reverse a fee taken off this invoice, and exactly what came off goes back on' USING ERRCODE = '23514';
    END IF;
  END IF;
  NEW.created_at := now();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.finance_adjustments_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.finance_adjustments_guard() FROM figbloom_app;

-- (6) a fee put back may be edited again (migration 209); a fee taken off now still cannot change
CREATE OR REPLACE FUNCTION public.finance_invoice_line_amount_guard() RETURNS trigger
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
  -- taken off now: a removal of this line that no put-back names (migration 210)
  IF EXISTS (SELECT 1 FROM public.finance_invoice_adjustments a
              WHERE a.tenant_id = OLD.tenant_id AND a.removed_line_id = OLD.id
                AND NOT EXISTS (SELECT 1 FROM public.finance_invoice_adjustments b
                                 WHERE b.tenant_id = a.tenant_id AND b.restores_adjustment_id = a.id)) THEN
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
