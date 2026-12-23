-- Custom fees for a chosen learner and "one-off" (once-ever per learner) fees. Forward-only. No earlier migration is edited.
--
--   1. finance_fees.frequency gains 'one_off': billed once ever per learner, in the first term they are billed and the fee has an amount
--      (skipped once the learner has a live, not voided, invoice line for the fee in ANY term of ANY academic year).
--   2. finance_fees and finance_fee_items gain applies_to = 'learner' and a nullable learner_id (composite FK to learners): a fee aimed at
--      one specific learner with a custom amount (e.g. bespoke or additional tuition for a learner of choice). Existing rows keep learner_id
--      NULL and behave exactly as before. A single-learner fee cannot be optional (the learner is already chosen) and carries no form_level
--      or education_level (enforced by the existing level checks).
--   3. Column-level UPDATE grant on learner_id for figbloom_app on both tables, matching migration 187.
--
-- Additive. Nothing the CHANGELOG lists as live is removed, renamed or given other arguments or returned columns.

-- 1. frequency: allow 'one_off'
ALTER TABLE finance_fees DROP CONSTRAINT finance_fees_frequency_chk;
ALTER TABLE finance_fees
  ADD CONSTRAINT finance_fees_frequency_chk CHECK (frequency IN ('term', 'year', 'one_off'));

-- 2. applies_to = 'learner' + learner_id on finance_fees and finance_fee_items
ALTER TABLE finance_fees ADD COLUMN learner_id uuid;
ALTER TABLE finance_fee_items ADD COLUMN learner_id uuid;

ALTER TABLE finance_fees
  ADD CONSTRAINT finance_fees_learner_fk FOREIGN KEY (learner_id, tenant_id) REFERENCES learners (id, tenant_id) ON DELETE RESTRICT;
ALTER TABLE finance_fee_items
  ADD CONSTRAINT finance_fee_items_learner_fk FOREIGN KEY (learner_id, tenant_id) REFERENCES learners (id, tenant_id) ON DELETE RESTRICT;

ALTER TABLE finance_fees DROP CONSTRAINT finance_fees_scope_chk;
ALTER TABLE finance_fees
  ADD CONSTRAINT finance_fees_scope_chk CHECK (applies_to IN ('all', 'boarders', 'day', 'form_level', 'learner'));

ALTER TABLE finance_fee_items DROP CONSTRAINT finance_fee_items_scope_chk;
ALTER TABLE finance_fee_items
  ADD CONSTRAINT finance_fee_items_scope_chk CHECK (applies_to IN ('all', 'boarders', 'day', 'form_level', 'learner'));

ALTER TABLE finance_fees
  ADD CONSTRAINT finance_fees_learner_chk CHECK ((applies_to = 'learner') = (learner_id IS NOT NULL));
ALTER TABLE finance_fee_items
  ADD CONSTRAINT finance_fee_items_learner_chk CHECK ((applies_to = 'learner') = (learner_id IS NOT NULL));

ALTER TABLE finance_fees
  ADD CONSTRAINT finance_fees_optional_learner_chk CHECK (applies_to <> 'learner' OR NOT optional);

CREATE INDEX finance_fees_learner_idx ON finance_fees (tenant_id, learner_id) WHERE learner_id IS NOT NULL;

COMMENT ON COLUMN finance_fees.learner_id IS
  'The learner a ''learner''-scoped custom fee is billed to; NULL for school-wide, boarding and year-group fees.';
COMMENT ON COLUMN finance_fee_items.learner_id IS
  'Copy of the owning fee''s learner_id (kept in step by applyFeeIdentity); NULL for non-learner fees.';

-- 3. column-level UPDATE grants (figbloom_app has no table-level UPDATE on either table)
GRANT UPDATE (learner_id) ON finance_fees TO figbloom_app;
GRANT UPDATE (learner_id) ON finance_fee_items TO figbloom_app;
