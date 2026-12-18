-- Uniform (docs/handoffs/FEE-STRUCTURE-DESIGN.md, slice 4). Forward-only. No earlier migration is edited.
--   1. finance_uniform_items: the school's uniform price list (an item per size: "Track suit" size "32-34" is one item). Amounts come ONLY
--      from here: a sale has no free amount.
--   2. finance_uniform_sales: one row per item sold to a learner, linked 1:1 to the finance_charges row that put it on the learner's
--      invoice. The sale snapshots the item's name, size and price. The invoice total is still derived by the existing triggers from its
--      live charges; nothing about invoices or charges changes (no column, trigger or grant of migration 037/131 is touched).
-- Stock is not tracked (inventory is separate). All additive: nothing the CHANGELOG lists as live is removed, renamed or given other
-- arguments or returned columns.

-- ---------------------------------------------------------------------------------------------------
-- 1. the price list
CREATE TABLE finance_uniform_items (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  name text NOT NULL,
  size_label text,
  price_minor bigint NOT NULL,
  applies_to text NOT NULL DEFAULT 'all',
  form_level integer,
  active boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT finance_uniform_items_id_tenant_uniq UNIQUE (id, tenant_id),
  CONSTRAINT finance_uniform_items_name_len CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  CONSTRAINT finance_uniform_items_size_len CHECK (size_label IS NULL OR char_length(btrim(size_label)) BETWEEN 1 AND 20),
  -- whole shillings, like fee items and charges
  CONSTRAINT finance_uniform_items_price_chk CHECK (price_minor > 0 AND price_minor <= 100000000000 AND price_minor % 100 = 0),
  CONSTRAINT finance_uniform_items_scope_chk CHECK (applies_to IN ('all', 'form_level')),
  CONSTRAINT finance_uniform_items_level_chk CHECK ((applies_to = 'form_level') = (form_level IS NOT NULL) AND (form_level IS NULL OR form_level BETWEEN 1 AND 12))
);
-- one item per (name, size, audience) in a school, ignoring case and spacing; a deactivated item keeps its place (reactivate it and change its price)
CREATE UNIQUE INDEX finance_uniform_items_key_uidx
  ON finance_uniform_items (tenant_id, lower(btrim(name)), COALESCE(lower(btrim(size_label)), ''), applies_to, COALESCE(form_level, 0));
CREATE INDEX finance_uniform_items_active_idx ON finance_uniform_items (tenant_id) WHERE active;

-- ---------------------------------------------------------------------------------------------------
-- 2. sales
CREATE TABLE finance_uniform_sales (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  -- the lines of one request share a batch id (it is what an idempotent replay re-reads)
  batch_id uuid NOT NULL,
  learner_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  uniform_item_id uuid NOT NULL,
  item_name text NOT NULL,
  size_label text,
  quantity smallint NOT NULL,
  unit_minor bigint NOT NULL,
  total_minor bigint NOT NULL,
  charge_id uuid NOT NULL,
  sold_by uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  voided_at timestamptz,
  voided_by uuid REFERENCES users (id) ON DELETE RESTRICT,
  void_reason text,
  CONSTRAINT finance_uniform_sales_id_tenant_uniq UNIQUE (id, tenant_id),
  -- one sale per charge: voiding a sale voids exactly its own charge
  CONSTRAINT finance_uniform_sales_charge_uniq UNIQUE (tenant_id, charge_id),
  CONSTRAINT finance_uniform_sales_learner_fk FOREIGN KEY (learner_id, tenant_id) REFERENCES learners (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT finance_uniform_sales_invoice_fk FOREIGN KEY (invoice_id, tenant_id) REFERENCES finance_invoices (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT finance_uniform_sales_item_fk FOREIGN KEY (uniform_item_id, tenant_id) REFERENCES finance_uniform_items (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT finance_uniform_sales_charge_fk FOREIGN KEY (charge_id, tenant_id) REFERENCES finance_charges (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT finance_uniform_sales_name_len CHECK (char_length(btrim(item_name)) BETWEEN 1 AND 80),
  CONSTRAINT finance_uniform_sales_size_len CHECK (size_label IS NULL OR char_length(btrim(size_label)) BETWEEN 1 AND 20),
  CONSTRAINT finance_uniform_sales_qty_chk CHECK (quantity BETWEEN 1 AND 20),
  CONSTRAINT finance_uniform_sales_unit_chk CHECK (unit_minor > 0 AND unit_minor % 100 = 0),
  -- the charge's own amount rule (037): positive whole shillings, at most 1e11
  CONSTRAINT finance_uniform_sales_total_chk CHECK (total_minor = quantity * unit_minor AND total_minor <= 100000000000),
  CONSTRAINT finance_uniform_sales_void_chk CHECK ((voided_at IS NULL) = (void_reason IS NULL) AND (voided_at IS NULL) = (voided_by IS NULL)),
  CONSTRAINT finance_uniform_sales_void_len CHECK (void_reason IS NULL OR char_length(btrim(void_reason)) BETWEEN 3 AND 300)
);
CREATE INDEX finance_uniform_sales_invoice_idx ON finance_uniform_sales (tenant_id, invoice_id);
CREATE INDEX finance_uniform_sales_learner_idx ON finance_uniform_sales (tenant_id, learner_id, created_at DESC);
CREATE INDEX finance_uniform_sales_item_idx ON finance_uniform_sales (tenant_id, uniform_item_id);
CREATE INDEX finance_uniform_sales_created_idx ON finance_uniform_sales (tenant_id, created_at DESC);
CREATE INDEX finance_uniform_sales_batch_idx ON finance_uniform_sales (tenant_id, batch_id);

-- ---------------------------------------------------------------------------------------------------
-- triggers (invoker, fixed search_path, RLS applies)
-- a price-list item: identity is fixed; the price, name, size, audience and active flag may change (past sales keep their own snapshot)
CREATE FUNCTION public.finance_uniform_items_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (NEW.tenant_id, NEW.created_by, NEW.created_at) IS DISTINCT FROM (OLD.tenant_id, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a uniform item cannot move' USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER finance_uniform_items_guard BEFORE UPDATE ON finance_uniform_items
  FOR EACH ROW EXECUTE FUNCTION public.finance_uniform_items_guard();

-- a sale: (insert) its charge is a live charge of the same invoice for exactly the sale's total, on the learner's own invoice;
-- (update) only the void columns change, once, and only after the charge itself is voided (the existing charge guard decides whether it may be)
CREATE FUNCTION public.finance_uniform_sales_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_charge public.finance_charges%ROWTYPE;
BEGIN
  SELECT * INTO v_charge FROM public.finance_charges c WHERE c.id = NEW.charge_id AND c.tenant_id = NEW.tenant_id;
  IF TG_OP = 'INSERT' THEN
    IF NOT FOUND OR v_charge.invoice_id IS DISTINCT FROM NEW.invoice_id OR v_charge.amount_minor IS DISTINCT FROM NEW.total_minor OR v_charge.voided_at IS NOT NULL THEN
      RAISE EXCEPTION 'a uniform sale needs its own live charge on the same invoice for the same amount' USING ERRCODE = '23514';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.finance_invoices i WHERE i.id = NEW.invoice_id AND i.tenant_id = NEW.tenant_id AND i.learner_id = NEW.learner_id) THEN
      RAISE EXCEPTION 'a uniform sale belongs to the invoice''s own learner' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF (NEW.tenant_id, NEW.batch_id, NEW.learner_id, NEW.invoice_id, NEW.uniform_item_id, NEW.item_name, NEW.size_label, NEW.quantity, NEW.unit_minor,
      NEW.total_minor, NEW.charge_id, NEW.sold_by, NEW.created_at)
     IS DISTINCT FROM
     (OLD.tenant_id, OLD.batch_id, OLD.learner_id, OLD.invoice_id, OLD.uniform_item_id, OLD.item_name, OLD.size_label, OLD.quantity, OLD.unit_minor,
      OLD.total_minor, OLD.charge_id, OLD.sold_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a uniform sale cannot change; void it instead' USING ERRCODE = '23514';
  END IF;
  IF OLD.voided_at IS NOT NULL THEN
    RAISE EXCEPTION 'a voided uniform sale is final' USING ERRCODE = '23514';
  END IF;
  IF NEW.voided_at IS NOT NULL AND v_charge.voided_at IS NULL THEN
    RAISE EXCEPTION 'void the sale''s charge first' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;
CREATE TRIGGER finance_uniform_sales_guard BEFORE INSERT OR UPDATE ON finance_uniform_sales
  FOR EACH ROW EXECUTE FUNCTION public.finance_uniform_sales_guard();

-- ---------------------------------------------------------------------------------------------------
-- RLS and grants: exactly the pattern of 037_finance_core.sql / 183. The worker reads none of these tables.
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['finance_uniform_items', 'finance_uniform_sales']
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

-- an item is edited (and deactivated, never deleted); a sale is only ever voided
GRANT UPDATE (name, size_label, price_minor, applies_to, form_level, active, updated_at) ON finance_uniform_items TO figbloom_app;
GRANT UPDATE (voided_at, voided_by, void_reason) ON finance_uniform_sales TO figbloom_app;

DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['finance_uniform_items_guard()', 'finance_uniform_sales_guard()']
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC', f);
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM figbloom_app', f);
  END LOOP;
END $$;
