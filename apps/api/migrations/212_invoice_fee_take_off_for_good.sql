-- "Take a fee off" removes the fee from the invoice for good. Forward-only. No earlier migration is edited.
--
-- Owner decision (24 Dec 2026). Asked "can we remove a taken off fee from the invoice totally and should be able to bill that fee that was
-- taken off again if needed", and offered "hide it, keep Put a fee back" or "delete it for good", the owner chose "Delete it for good".
-- Until now a fee came off as a row in finance_invoice_adjustments (kind 'fee_removed', migration 205) and its line stayed on the invoice,
-- struck through and marked "Taken off", with the change listed under the invoice's history, on the printout and on the PDF. From now on the
-- line itself is deleted: the invoice, its printout and PDF, the family's Fees screens and the reports show the fee nowhere, the total drops by
-- the line's amount, and nothing on the invoice says it was ever billed. The fee then counts as never billed, so it can be billed again:
-- "Add missed fees" offers it to every learner the billing rules give it to (an optional fee: those who chose it), a yearly fee is billed again
-- by a later term of the year, and a one-off fee again. "Put a fee back" (migration 210) has nothing left to put back.
--
--   1. Fees already taken off, on every invoice that is not voided: each line taken off now (a removal no put-back names) is deleted, with
--      every 'fee_removed' and 'fee_restored' row of that invoice. A fee taken off and put back again keeps its line; only the two rows that
--      cancel out go. The totals do not move: a removal had already lowered the total by exactly its line's amount, so deleting both the line
--      and the removal leaves the total where it was, and a removal with its put-back added up to nothing. The step checks that every total
--      and every paid figure is what it was, and stops (the whole migration rolls back) if one is not. A voided invoice is final (migration
--      037) and is left exactly as it is, taken-off lines and all. finance_invoice_adjustments is locked against new rows meanwhile, so an
--      API still running the old code cannot take a fee off half-way through this (and step 5 refuses it afterwards).
--   2. GRANT DELETE ON finance_invoice_lines TO figbloom_app, the owner's decision above (a new exception to "no DELETE on finance tables":
--      test/grants.matrix.test.ts names it). figbloom_worker gets nothing. Row security is unchanged: the tenant policy of migration 037 covers
--      DELETE, so a school only ever deletes its own lines.
--   3. finance_invoice_line_delete_guard() (new, BEFORE DELETE, invoker): locks the invoice (FOR UPDATE, as the charge, adjustment, payment and
--      line-amount guards do, so a deletion and a payment or another change serialise), refuses a line of a voided invoice, and refuses when
--      the invoice without the line would come to less than what is paid or less than its live charges: the floor "Change total", taking a
--      fee off and editing a fee all keep, so a family is never left overpaid. The total is worked out from the invoice's rows at that moment,
--      not from its stored total, so a statement that deletes several lines of one invoice is checked line by line (each check sees the
--      lines the statement deleted before it).
--   4. finance_touch_invoice_after_delete() (new, AFTER DELETE): the invoice recomputes its totals from its rows (finance_invoices_recompute,
--      migration 037), so lines_minor, total_minor and the balance follow at once. finance_touch_invoice() reads NEW, which a DELETE does not
--      have, so it is left as it is and this twin reads OLD. The application still never writes a total.
--   5. finance_adjustments_no_new_fee_removal() (new, BEFORE INSERT of a 'fee_removed' row, invoker): only the table's owner (a migration)
--      may still write a removal of the old kind. While this release goes out, an API task still running the old code would otherwise take
--      a fee off the old way after step 1, leaving a struck-through line on a live invoice that the new code can neither delete nor bill
--      again; the database refuses it instead (23514, which the old code answers with "try again"). Put a fee back is not refused: with no
--      removal left on a live invoice it has nothing to put back.
--
-- Nothing the CHANGELOG lists as live is dropped, renamed or given other arguments or returned columns: removed_line_id, restores_adjustment_id,
-- the 'fee_removed' and 'fee_restored' kinds, their guards and indexes all stay (the application stops writing removals, and step 5 holds it
-- to that); the endpoints keep their requests and answers. Rows ARE deleted, by step 1 only: the taken-off lines of live invoices and the
-- take-off and put-back rows of the same invoices.

-- ---------------------------------------------------------------------------------------------------
-- 1. Fees already taken off are removed for good

LOCK TABLE finance_invoice_adjustments IN SHARE ROW EXCLUSIVE MODE;

-- (no temporary tables: migration 009 revoked TEMPORARY on the database from PUBLIC; ids are uuids, unique across schools)
DO $$
DECLARE
  v_invoices uuid[];
  v_totals bigint[];
  v_paid bigint[];
  v_lines uuid[];
  v_moved int;
BEGIN
  -- live invoices with a fee taken off or put back, and what they come to and have paid now
  SELECT COALESCE(array_agg(i.id ORDER BY i.id), '{}'), COALESCE(array_agg(i.total_minor ORDER BY i.id), '{}'), COALESCE(array_agg(i.paid_minor ORDER BY i.id), '{}')
    INTO v_invoices, v_totals, v_paid
    FROM finance_invoices i
   WHERE i.voided_at IS NULL
     AND EXISTS (SELECT 1 FROM finance_invoice_adjustments a
                  WHERE a.tenant_id = i.tenant_id AND a.invoice_id = i.id AND a.kind IN ('fee_removed', 'fee_restored'));
  IF cardinality(v_invoices) = 0 THEN
    RETURN;
  END IF;

  -- their lines taken off now: a removal that no put-back names
  SELECT COALESCE(array_agg(DISTINCT r.removed_line_id), '{}') INTO v_lines
    FROM finance_invoice_adjustments r
   WHERE r.invoice_id = ANY (v_invoices) AND r.kind = 'fee_removed'
     AND NOT EXISTS (SELECT 1 FROM finance_invoice_adjustments b WHERE b.tenant_id = r.tenant_id AND b.restores_adjustment_id = r.id);

  -- put-backs first (each names a removal), then the removals (each names a line), then the lines
  DELETE FROM finance_invoice_adjustments WHERE invoice_id = ANY (v_invoices) AND kind = 'fee_restored';
  DELETE FROM finance_invoice_adjustments WHERE invoice_id = ANY (v_invoices) AND kind = 'fee_removed';
  DELETE FROM finance_invoice_lines WHERE id = ANY (v_lines);

  -- each invoice recomputes from its rows (finance_invoices_recompute) and must come to exactly what it did
  UPDATE finance_invoices SET updated_at = now() WHERE id = ANY (v_invoices);
  SELECT count(*) INTO v_moved
    FROM unnest(v_invoices, v_totals, v_paid) AS x (id, total_minor, paid_minor)
    JOIN finance_invoices i ON i.id = x.id
   WHERE i.total_minor <> x.total_minor OR i.paid_minor <> x.paid_minor;
  IF v_moved > 0 THEN
    RAISE EXCEPTION 'migration 212: removing the fees taken off for good would change % invoice total(s); nothing was changed', v_moved;
  END IF;
END $$;

-- ---------------------------------------------------------------------------------------------------
-- 2-4. From now on a fee comes off by deleting its line, under a guard

CREATE FUNCTION public.finance_invoice_line_delete_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_inv public.finance_invoices%ROWTYPE;
  v_lines bigint;
  v_charges bigint;
  v_adjustments bigint;
  v_new_total bigint;
BEGIN
  SELECT * INTO v_inv FROM public.finance_invoices WHERE id = OLD.invoice_id AND tenant_id = OLD.tenant_id FOR UPDATE;
  IF v_inv.voided_at IS NOT NULL THEN
    RAISE EXCEPTION 'the invoice is voided' USING ERRCODE = '23514';
  END IF;
  -- what the invoice comes to without this line, from its rows as they are now (this line is still there; lines the same statement deleted
  -- before it are not)
  v_lines := COALESCE((SELECT sum(l.amount_minor) FROM public.finance_invoice_lines l WHERE l.invoice_id = OLD.invoice_id AND l.tenant_id = OLD.tenant_id), 0);
  v_charges := COALESCE((SELECT sum(c.amount_minor) FROM public.finance_charges c
                          WHERE c.invoice_id = OLD.invoice_id AND c.tenant_id = OLD.tenant_id AND c.voided_at IS NULL), 0);
  v_adjustments := COALESCE((SELECT sum(a.delta_minor) FROM public.finance_invoice_adjustments a
                              WHERE a.invoice_id = OLD.invoice_id AND a.tenant_id = OLD.tenant_id), 0);
  v_new_total := v_lines - OLD.amount_minor + v_charges + v_adjustments;
  IF v_new_total < v_inv.paid_minor OR v_new_total < v_charges THEN
    RAISE EXCEPTION 'the new total is below what is paid or charged' USING ERRCODE = '23514';
  END IF;
  RETURN OLD;
END;
$$;
REVOKE ALL ON FUNCTION public.finance_invoice_line_delete_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.finance_invoice_line_delete_guard() FROM figbloom_app;

CREATE FUNCTION public.finance_touch_invoice_after_delete() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE public.finance_invoices SET updated_at = now() WHERE id = OLD.invoice_id AND tenant_id = OLD.tenant_id;
  RETURN NULL;
END;
$$;
REVOKE ALL ON FUNCTION public.finance_touch_invoice_after_delete() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.finance_touch_invoice_after_delete() FROM figbloom_app;

CREATE TRIGGER finance_invoice_line_delete_guard BEFORE DELETE ON finance_invoice_lines
  FOR EACH ROW EXECUTE FUNCTION public.finance_invoice_line_delete_guard();
CREATE TRIGGER finance_invoice_lines_touch_delete AFTER DELETE ON finance_invoice_lines
  FOR EACH ROW EXECUTE FUNCTION public.finance_touch_invoice_after_delete();

GRANT DELETE ON finance_invoice_lines TO figbloom_app;

-- 5. The application takes no fee off the old way any more

CREATE FUNCTION public.finance_adjustments_no_new_fee_removal() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF current_user <> pg_get_userbyid((SELECT c.relowner FROM pg_class c WHERE c.oid = TG_RELID)) THEN
    RAISE EXCEPTION 'a fee is taken off by deleting its line (migration 212)' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.finance_adjustments_no_new_fee_removal() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.finance_adjustments_no_new_fee_removal() FROM figbloom_app;

CREATE TRIGGER finance_adjustments_no_new_fee_removal BEFORE INSERT ON finance_invoice_adjustments
  FOR EACH ROW WHEN (NEW.kind = 'fee_removed') EXECUTE FUNCTION public.finance_adjustments_no_new_fee_removal();

COMMENT ON FUNCTION public.finance_invoice_line_delete_guard() IS
  'Migration 212: an invoice line is deleted (Take a fee off, for good) only from a live invoice, and never leaving its total below what is paid or its live charges; locks the invoice.';
COMMENT ON FUNCTION public.finance_touch_invoice_after_delete() IS
  'Migration 212: a deleted invoice line touches its invoice, which recomputes its totals from its rows.';
COMMENT ON FUNCTION public.finance_adjustments_no_new_fee_removal() IS
  'Migration 212: a fee is taken off by deleting its line; only the table owner (a migration) may still write a removal of the old kind (fee_removed).';
