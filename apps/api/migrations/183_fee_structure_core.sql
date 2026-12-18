-- Fee structure core (docs/handoffs/FEE-STRUCTURE-DESIGN.md, slice 1). Forward-only. No earlier migration is edited.
--   1. finance_fee_categories: the school's own headings ("Compulsory", "Optional", "Transport", "Uniform") with a sort order.
--   2. finance_fees: the stable definition of a fee (name, category, how often, who pays, optional or not, where the amount comes from).
--      A fee item (finance_fee_items, migration 037) becomes the fee's amount in ONE term. Every item belongs to exactly one fee.
--   3. finance_fee_items.fee_id (backfilled, then NOT NULL) and the amount rule relaxed to >= 0 (a transport item carries 0 in slice 2).
--      A BEFORE INSERT trigger names a fee for an item inserted WITHOUT one, so the live POST /fee-items and a task still running the
--      previous release keep working unchanged.
--   4. finance_invoice_lines.category_name / category_order: the heading a line was billed under, snapshotted like its name and amount.
--   5. finance_fee_choices: a learner opted in to an optional fee (stays until removed).
--   6. learners.new_admission: the explicit "new comer" tick (never inferred from billing history).
-- All additive. Nothing the CHANGELOG lists as live is removed, renamed or given other arguments or returned columns.

-- ---------------------------------------------------------------------------------------------------
-- 1. categories
CREATE TABLE finance_fee_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  name text NOT NULL,
  sort_order integer NOT NULL DEFAULT 0,
  active boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT finance_fee_categories_id_tenant_uniq UNIQUE (id, tenant_id),
  CONSTRAINT finance_fee_categories_name_len CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  CONSTRAINT finance_fee_categories_sort_chk CHECK (sort_order BETWEEN -1000000 AND 1000000)
);
CREATE UNIQUE INDEX finance_fee_categories_name_uidx ON finance_fee_categories (tenant_id, lower(btrim(name)));

-- ---------------------------------------------------------------------------------------------------
-- 2. fees
CREATE TABLE finance_fees (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  name text NOT NULL,
  category_id uuid,
  frequency text NOT NULL DEFAULT 'term',
  new_learners_only boolean NOT NULL DEFAULT false,
  optional boolean NOT NULL DEFAULT false,
  source text NOT NULL DEFAULT 'fixed',
  applies_to text NOT NULL DEFAULT 'all',
  form_level integer,
  active boolean NOT NULL DEFAULT true,
  archived_at timestamptz,
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT finance_fees_id_tenant_uniq UNIQUE (id, tenant_id),
  CONSTRAINT finance_fees_category_fk FOREIGN KEY (category_id, tenant_id) REFERENCES finance_fee_categories (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT finance_fees_name_len CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  CONSTRAINT finance_fees_frequency_chk CHECK (frequency IN ('term', 'year')),
  CONSTRAINT finance_fees_source_chk CHECK (source IN ('fixed', 'transport', 'activity')),
  -- transport and activity are opted into by riding or joining, never by a separate choice
  CONSTRAINT finance_fees_optional_source_chk CHECK (source = 'fixed' OR NOT optional),
  CONSTRAINT finance_fees_scope_chk CHECK (applies_to IN ('all', 'boarders', 'day', 'form_level')),
  CONSTRAINT finance_fees_level_chk CHECK ((applies_to = 'form_level') = (form_level IS NOT NULL) AND (form_level IS NULL OR form_level BETWEEN 1 AND 12)),
  CONSTRAINT finance_fees_archive_chk CHECK ((active AND archived_at IS NULL) OR (NOT active AND archived_at IS NOT NULL))
);
CREATE INDEX finance_fees_tenant_idx ON finance_fees (tenant_id) WHERE active;
CREATE INDEX finance_fees_category_idx ON finance_fees (tenant_id, category_id);

-- ---------------------------------------------------------------------------------------------------
-- 3. fee items belong to a fee
ALTER TABLE finance_fee_items ADD COLUMN fee_id uuid;

-- Backfill (owner role). ONE fee per distinct (school, lower(btrim(name)), applies_to, coalesce(form_level, 0)) over the ACTIVE items, so
-- "School fees" in terms 1, 2 and 3 becomes one fee with three items. Two ACTIVE items of the same name in the SAME term must not collapse
-- into one fee (that breaks UNIQUE (fee_id, term_id) WHERE active): they are numbered within the term and grouped by (key, number).
-- Every ARCHIVED item gets its own archived fee. The fee takes the name of the newest item of its group. Items are not renamed.
-- The item guard trigger is switched off for the backfill only (it would refuse an archived item and stamp updated_at on every item).
ALTER TABLE finance_fee_items DISABLE TRIGGER finance_fee_items_guard;
DO $$
DECLARE
  g record;
  v_fee uuid;
BEGIN
  FOR g IN
    SELECT x.tenant_id, x.applies_to, x.form_level, x.n,
           (array_agg(btrim(x.name) ORDER BY x.created_at DESC, x.id DESC))[1] AS name,
           (array_agg(x.created_by ORDER BY x.created_at, x.id))[1] AS created_by,
           min(x.created_at) AS created_at,
           max(x.updated_at) AS updated_at,
           array_agg(x.id) AS item_ids
      FROM (
        SELECT i.*, row_number() OVER (
                 PARTITION BY i.tenant_id, i.term_id, lower(btrim(i.name)), i.applies_to, COALESCE(i.form_level, 0)
                 ORDER BY i.created_at, i.id) AS n
          FROM finance_fee_items i
         WHERE i.active
      ) x
     GROUP BY x.tenant_id, lower(btrim(x.name)), x.applies_to, x.form_level, x.n
     ORDER BY min(x.created_at), min(x.id::text)
  LOOP
    INSERT INTO finance_fees (tenant_id, name, applies_to, form_level, created_by, created_at, updated_at)
    VALUES (g.tenant_id, g.name, g.applies_to, g.form_level, g.created_by, g.created_at, g.updated_at)
    RETURNING id INTO v_fee;
    UPDATE finance_fee_items SET fee_id = v_fee WHERE id = ANY (g.item_ids);
  END LOOP;

  FOR g IN SELECT i.id, i.tenant_id, btrim(i.name) AS name, i.applies_to, i.form_level, i.created_by, i.created_at, i.updated_at, i.archived_at
             FROM finance_fee_items i WHERE NOT i.active ORDER BY i.created_at, i.id
  LOOP
    INSERT INTO finance_fees (tenant_id, name, applies_to, form_level, active, archived_at, created_by, created_at, updated_at)
    VALUES (g.tenant_id, g.name, g.applies_to, g.form_level, false, g.archived_at, g.created_by, g.created_at, g.updated_at)
    RETURNING id INTO v_fee;
    UPDATE finance_fee_items SET fee_id = v_fee WHERE id = g.id;
  END LOOP;
END $$;
ALTER TABLE finance_fee_items ENABLE TRIGGER finance_fee_items_guard;

ALTER TABLE finance_fee_items ALTER COLUMN fee_id SET NOT NULL;
ALTER TABLE finance_fee_items
  ADD CONSTRAINT finance_fee_items_fee_fk FOREIGN KEY (fee_id, tenant_id) REFERENCES finance_fees (id, tenant_id) ON DELETE RESTRICT;
CREATE UNIQUE INDEX finance_fee_items_fee_term_uidx ON finance_fee_items (fee_id, term_id) WHERE active;
CREATE INDEX finance_fee_items_fee_idx ON finance_fee_items (tenant_id, fee_id);

-- the amount rule: still whole shillings and at most 1e11, but 0 is allowed here; the trigger below demands more than 0 for every fee
-- whose price is written on the item (source 'fixed' or 'activity'). A 'transport' item carries 0: its price comes from the price list.
ALTER TABLE finance_fee_items DROP CONSTRAINT finance_fee_items_amount_chk;
ALTER TABLE finance_fee_items
  ADD CONSTRAINT finance_fee_items_amount_chk CHECK (amount_minor >= 0 AND amount_minor <= 100000000000 AND amount_minor % 100 = 0);

-- ---------------------------------------------------------------------------------------------------
-- triggers (created after the backfill so they do not touch it)
CREATE FUNCTION public.finance_fee_categories_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (NEW.tenant_id, NEW.created_by, NEW.created_at) IS DISTINCT FROM (OLD.tenant_id, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a fee category cannot move' USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER finance_fee_categories_guard BEFORE UPDATE ON finance_fee_categories
  FOR EACH ROW EXECUTE FUNCTION public.finance_fee_categories_guard();

-- a fee: identity and source are fixed, archive is one-way and final
CREATE FUNCTION public.finance_fees_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (NEW.tenant_id, NEW.source, NEW.created_by, NEW.created_at) IS DISTINCT FROM (OLD.tenant_id, OLD.source, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a fee cannot move' USING ERRCODE = '23514';
  END IF;
  IF NOT OLD.active THEN
    RAISE EXCEPTION 'an archived fee is final' USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER finance_fees_guard BEFORE UPDATE ON finance_fees
  FOR EACH ROW EXECUTE FUNCTION public.finance_fees_guard();

-- fee items: (insert) an item without a fee gets one, (update) the fee never changes, (both) the amount rule by the fee's source.
-- An item inserted without a fee_id is a plain legacy item: it is billed every term to everyone it applies to. It joins the school's oldest
-- ACTIVE plain fee of the same name and scope that has no active item in this term yet (so "School fees" created term by term through the
-- live POST /fee-items becomes one fee, exactly as the backfill groups it), else it makes a new fee. An archived item always gets its own
-- archived fee. A fee that is yearly, new-learners-only, optional or not 'fixed' is never joined this way: that would change what the
-- item is billed for.
CREATE FUNCTION public.finance_fee_items_fee_rules() RETURNS trigger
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
         AND NOT EXISTS (SELECT 1 FROM public.finance_fee_items i WHERE i.tenant_id = f.tenant_id AND i.fee_id = f.id AND i.term_id = NEW.term_id AND i.active)
       ORDER BY f.created_at, f.id
       LIMIT 1;
    END IF;
    IF NEW.fee_id IS NULL THEN
      INSERT INTO public.finance_fees (tenant_id, name, applies_to, form_level, active, archived_at, created_by)
      VALUES (NEW.tenant_id, btrim(NEW.name), NEW.applies_to, NEW.form_level, NEW.active, NEW.archived_at, NEW.created_by)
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
CREATE TRIGGER finance_fee_items_fee_rules BEFORE INSERT OR UPDATE ON finance_fee_items
  FOR EACH ROW EXECUTE FUNCTION public.finance_fee_items_fee_rules();

-- ---------------------------------------------------------------------------------------------------
-- 4. the heading a line was billed under (snapshot, like the line's name and amount)
ALTER TABLE finance_invoice_lines
  ADD COLUMN category_name text,
  ADD COLUMN category_order integer NOT NULL DEFAULT 0;
ALTER TABLE finance_invoice_lines
  ADD CONSTRAINT finance_invoice_lines_category_len CHECK (category_name IS NULL OR char_length(category_name) BETWEEN 1 AND 80);

-- ---------------------------------------------------------------------------------------------------
-- 5. choices: a learner opted in to an optional fee
CREATE TABLE finance_fee_choices (
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  learner_id uuid NOT NULL,
  fee_id uuid NOT NULL,
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, learner_id, fee_id),
  CONSTRAINT finance_fee_choices_learner_fk FOREIGN KEY (learner_id, tenant_id) REFERENCES learners (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT finance_fee_choices_fee_fk FOREIGN KEY (fee_id, tenant_id) REFERENCES finance_fees (id, tenant_id) ON DELETE RESTRICT
);
CREATE INDEX finance_fee_choices_fee_idx ON finance_fee_choices (tenant_id, fee_id);

CREATE FUNCTION public.finance_fee_choices_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM public.finance_fees f WHERE f.id = NEW.fee_id AND f.tenant_id = NEW.tenant_id AND f.optional AND f.source = 'fixed') THEN
    RAISE EXCEPTION 'a choice is only recorded for an optional fee' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER finance_fee_choices_guard BEFORE INSERT ON finance_fee_choices
  FOR EACH ROW EXECUTE FUNCTION public.finance_fee_choices_guard();

-- ---------------------------------------------------------------------------------------------------
-- 6. the new-admission tick
ALTER TABLE learners ADD COLUMN new_admission boolean NOT NULL DEFAULT false;

-- ---------------------------------------------------------------------------------------------------
-- RLS and grants: exactly the pattern of 037_finance_core.sql. The worker reads none of these tables.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['finance_fee_categories', 'finance_fees', 'finance_fee_choices']
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format('CREATE POLICY %I ON %I FOR ALL TO figbloom_app USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id())', t || '_tenant', t);
    EXECUTE format($f$
      CREATE POLICY %I ON %I FOR ALL TO PUBLIC
      USING (current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = %L))
      WITH CHECK (current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = %L))
    $f$, t || '_owner', t, t, t);
    EXECUTE format('GRANT SELECT, INSERT ON %I TO figbloom_app', t);
    EXECUTE format('REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON %I FROM figbloom_app', t);
  END LOOP;
END $$;

GRANT UPDATE (name, sort_order, active, updated_at) ON finance_fee_categories TO figbloom_app;
GRANT UPDATE (name, category_id, frequency, new_learners_only, optional, applies_to, form_level, active, archived_at, updated_at) ON finance_fees TO figbloom_app;
-- a choice is added and removed; it is never edited
GRANT DELETE ON finance_fee_choices TO figbloom_app;
GRANT UPDATE (new_admission) ON learners TO figbloom_app;

DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['finance_fee_categories_guard()', 'finance_fees_guard()', 'finance_fee_items_fee_rules()', 'finance_fee_choices_guard()']
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f);
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM figbloom_app', f);
  END LOOP;
END $$;
