-- A discount on a learner's school fees: one term's invoice, given by a school administrator, with a reason. Forward-only. No earlier
-- migration is edited.
--
-- A discount is a change of the invoice's total, so it is written where every change of the total already is: finance_invoice_adjustments
-- (migration 037, "Change total"). It keeps that table's rules: append-only (the application role has SELECT and INSERT, never UPDATE or
-- DELETE), the recorded "from" must be the invoice's total at that moment, the new total is whole shillings and never below what is paid or
-- charged (finance_adjustments_guard, unchanged). What this adds is the mark that tells a discount from any other change of the total, so
-- discounts can be listed and added up (the Fee discounts report):
--
--   1. kind (nullable): 'discount' for a discount; NULL for every other change of the total, which is every existing row (nothing is
--      backfilled: a past "Change total" stays a change of total, whatever its reason says). A discount always LOWERS the total.
--   2. discount_percent (nullable): the percentage of the invoice's fees the discount was given as (for example 10.00), kept as typed so the
--      report shows it; NULL when the discount was given as an amount, and on every row that is not a discount. More than 0, at most 100.
--      (`kind IS NOT NULL` is spelled out: with a NULL kind, `kind = 'discount'` alone is NULL, and a CHECK lets NULL through.)
--   3. An index on a school's discounts, for the report.
--
-- The amount of a discount is delta_minor (negative) as for any change of the total; the API works out the amount of a percentage from the
-- invoice's fee lines (lines_minor) and keeps the discounts on one invoice to at most its fees.
--
-- Additive. Nothing the CHANGELOG lists as live is removed, renamed or given other arguments or returned columns.

ALTER TABLE finance_invoice_adjustments ADD COLUMN kind text;
ALTER TABLE finance_invoice_adjustments ADD COLUMN discount_percent numeric(5, 2);

ALTER TABLE finance_invoice_adjustments
  ADD CONSTRAINT finance_invoice_adjustments_kind_chk CHECK (kind IS NULL OR (kind = 'discount' AND delta_minor < 0));
ALTER TABLE finance_invoice_adjustments
  ADD CONSTRAINT finance_invoice_adjustments_discount_percent_chk
  CHECK (discount_percent IS NULL OR (kind IS NOT NULL AND kind = 'discount' AND discount_percent > 0 AND discount_percent <= 100));

COMMENT ON COLUMN finance_invoice_adjustments.kind IS
  '''discount'' for a discount on the invoice''s fees (it lowers the total); NULL for any other change of the total.';
COMMENT ON COLUMN finance_invoice_adjustments.discount_percent IS
  'The percentage of the invoice''s fees a discount was given as; NULL when given as an amount and on every row that is not a discount.';

CREATE INDEX finance_invoice_adjustments_discount_idx ON finance_invoice_adjustments (tenant_id, invoice_id) WHERE kind = 'discount';
