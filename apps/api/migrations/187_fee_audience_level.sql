-- A fee can name the LEVEL of the year group it is aimed at, as well as the year number. Forward-only. No earlier migration is edited.
--
-- Until now a fee "for one year group" (finance_fees / finance_fee_items: applies_to = 'form_level') carried the year NUMBER only, so a fee for
-- "Grade 1" also reached Playgroup, PP1 and Form 1, which are all form_level 1. This adds the level beside the number: (education_level,
-- form_level) is a class's own pair (classes_level_year_chk, migration 180), so "Grade 1 only" can now mean Grade 1 and nothing else.
--
-- ADDITIVE, and no live fee changes meaning: the column is NULL on every existing row, and NULL keeps the old rule (every class at that
-- year number). Nothing is backfilled. A new fee names a level only when the client sends one.
--   1. finance_fees.education_level and finance_fee_items.education_level (nullable). The item carries a copy, exactly as it carries a copy of
--      applies_to and form_level (an item never carries a scope its fee does not: applyFeeIdentity in modules/finance/fees.ts).
--   2. a CHECK on each: a level is only named by a 'form_level' fee, and only a level that takes that year (the classes' own pairs).
--   3. a column-level UPDATE grant on each (the application role has no table-level UPDATE on either table).
--   4. finance_fee_items_fee_rules() (migration 183) is replaced with the same signature: an item inserted WITHOUT a fee (the live
--      POST /fee-items, which knows no level) joins only a fee that names no level, and a fee it makes names none.

ALTER TABLE finance_fees ADD COLUMN education_level text;
ALTER TABLE finance_fee_items ADD COLUMN education_level text;

ALTER TABLE finance_fees
  ADD CONSTRAINT finance_fees_education_level_chk CHECK (
    education_level IS NULL
    OR (
      applies_to = 'form_level'
      AND form_level IS NOT NULL
      AND (
        (education_level = 'playgroup' AND form_level = 1)
        OR (education_level = 'pre_primary' AND form_level BETWEEN 1 AND 2)
        OR (education_level = 'primary' AND form_level BETWEEN 1 AND 6)
        OR (education_level = 'junior_secondary' AND form_level BETWEEN 7 AND 9)
        OR (education_level = 'senior_school' AND form_level BETWEEN 10 AND 12)
        OR (education_level = 'secondary' AND form_level BETWEEN 1 AND 4)
      )
    )
  );

ALTER TABLE finance_fee_items
  ADD CONSTRAINT finance_fee_items_education_level_chk CHECK (
    education_level IS NULL
    OR (
      applies_to = 'form_level'
      AND form_level IS NOT NULL
      AND (
        (education_level = 'playgroup' AND form_level = 1)
        OR (education_level = 'pre_primary' AND form_level BETWEEN 1 AND 2)
        OR (education_level = 'primary' AND form_level BETWEEN 1 AND 6)
        OR (education_level = 'junior_secondary' AND form_level BETWEEN 7 AND 9)
        OR (education_level = 'senior_school' AND form_level BETWEEN 10 AND 12)
        OR (education_level = 'secondary' AND form_level BETWEEN 1 AND 4)
      )
    )
  );

GRANT UPDATE (education_level) ON finance_fees TO figbloom_app;
GRANT UPDATE (education_level) ON finance_fee_items TO figbloom_app;

-- Same body as migration 183 with one more condition and one more column: a fee that names a level is never joined by an item that names
-- none (it would change what the item is billed for), and a fee made for such an item names none either.
CREATE OR REPLACE FUNCTION public.finance_fee_items_fee_rules() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_source text;
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF NEW.fee_id IS DISTINCT FROM OLD.fee_id THEN
      RAISE EXCEPTION 'a fee item cannot move to another fee' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.fee_id IS NULL THEN
    IF NEW.active THEN
      SELECT f.id INTO NEW.fee_id
        FROM public.finance_fees f
       WHERE f.tenant_id = NEW.tenant_id AND f.active AND f.frequency = 'term' AND NOT f.new_learners_only AND NOT f.optional AND f.source = 'fixed'
         AND lower(btrim(f.name)) = lower(btrim(NEW.name)) AND f.applies_to = NEW.applies_to AND COALESCE(f.form_level, 0) = COALESCE(NEW.form_level, 0)
         AND f.education_level IS NOT DISTINCT FROM NEW.education_level
         AND NOT EXISTS (SELECT 1 FROM public.finance_fee_items i WHERE i.tenant_id = f.tenant_id AND i.fee_id = f.id AND i.term_id = NEW.term_id AND i.active)
       ORDER BY f.created_at, f.id
       LIMIT 1;
    END IF;
    IF NEW.fee_id IS NULL THEN
      INSERT INTO public.finance_fees (tenant_id, name, applies_to, form_level, education_level, active, archived_at, created_by)
      VALUES (NEW.tenant_id, btrim(NEW.name), NEW.applies_to, NEW.form_level, NEW.education_level, NEW.active, NEW.archived_at, NEW.created_by)
      RETURNING id INTO NEW.fee_id;
    END IF;
  END IF;
  SELECT f.source INTO v_source FROM public.finance_fees f WHERE f.id = NEW.fee_id AND f.tenant_id = NEW.tenant_id;
  IF NEW.amount_minor = 0 AND v_source IN ('fixed', 'activity') THEN
    RAISE EXCEPTION 'a fee item amount must be more than zero unless its price comes from the transport price list' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
