-- Uniform orders: uniform chosen for a learner BEFORE it is billed. Forward-only. No earlier migration is edited.
--
-- Uniform (migration 186) is sold on the spot: a sale puts a charge on the learner's live invoice for the current term. A school that
-- already knows what a learner will buy (a new comer's full set, at admission) had no way to say so and have it billed with the term. An
-- ORDER is that choice: a learner, a price-list item (item and size are one row there) and a quantity, kept until it is billed once.
--   * The billing planner (billingPlan.ts) reads the pending orders of the learners it is about to invoice for the CURRENT term and the run
--     (billTerm) writes each as the same `finance_charges` row and `finance_uniform_sales` row a sale writes, so the invoice, the uniform
--     report, voiding a sale and the sale history keep working unchanged.
--   * For a learner who already has an invoice for the term (a run skips them), the same orders are billed by an explicit "bill now" action.
--   * The price is NOT stored on the order: it is read from the price list when the order is billed, and the sale snapshots it.
--   * An order is billed ONCE (`billed_at` + `sale_id`) or cancelled (`cancelled_at`); both are final. Nothing is deleted.
--
-- ADDITIVE: one new table; no live table, column, function, grant or policy is changed.

CREATE TABLE finance_uniform_orders (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  learner_id uuid NOT NULL,
  uniform_item_id uuid NOT NULL,
  quantity smallint NOT NULL,
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- set together when the order is billed: the sale that put it on the invoice
  billed_at timestamptz,
  sale_id uuid,
  cancelled_at timestamptz,
  cancelled_by uuid REFERENCES users (id) ON DELETE SET NULL,
  CONSTRAINT finance_uniform_orders_id_tenant_uniq UNIQUE (id, tenant_id),
  CONSTRAINT finance_uniform_orders_learner_fk FOREIGN KEY (learner_id, tenant_id) REFERENCES learners (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT finance_uniform_orders_item_fk FOREIGN KEY (uniform_item_id, tenant_id) REFERENCES finance_uniform_items (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT finance_uniform_orders_sale_fk FOREIGN KEY (sale_id, tenant_id) REFERENCES finance_uniform_sales (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT finance_uniform_orders_qty_chk CHECK (quantity BETWEEN 1 AND 20),
  -- billed or cancelled, never both; billed means a sale
  CONSTRAINT finance_uniform_orders_state_chk CHECK ((billed_at IS NULL) = (sale_id IS NULL) AND (billed_at IS NULL OR cancelled_at IS NULL))
);
-- one waiting order per learner and item: asking for more of it changes the quantity of that order
CREATE UNIQUE INDEX finance_uniform_orders_pending_uidx
  ON finance_uniform_orders (tenant_id, learner_id, uniform_item_id) WHERE billed_at IS NULL AND cancelled_at IS NULL;
-- one order per sale
CREATE UNIQUE INDEX finance_uniform_orders_sale_uidx ON finance_uniform_orders (tenant_id, sale_id) WHERE sale_id IS NOT NULL;
CREATE INDEX finance_uniform_orders_pending_idx ON finance_uniform_orders (tenant_id, learner_id) WHERE billed_at IS NULL AND cancelled_at IS NULL;
CREATE INDEX finance_uniform_orders_item_idx ON finance_uniform_orders (tenant_id, uniform_item_id);
CREATE INDEX finance_uniform_orders_created_idx ON finance_uniform_orders (tenant_id, created_at DESC);

-- ---------------------------------------------------------------------------------------------------
-- trigger (invoker, fixed search_path, RLS applies): who and what an order is for never moves; only a WAITING order may change (its
-- quantity, or be billed, or be cancelled); a billed or cancelled order is final; a billed order names a sale of the same learner and item.
CREATE FUNCTION public.finance_uniform_orders_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF TG_OP = 'UPDATE' THEN
    IF (NEW.tenant_id, NEW.learner_id, NEW.uniform_item_id, NEW.created_at) IS DISTINCT FROM (OLD.tenant_id, OLD.learner_id, OLD.uniform_item_id, OLD.created_at) THEN
      RAISE EXCEPTION 'a uniform order cannot move' USING ERRCODE = '23514';
    END IF;
    IF OLD.billed_at IS NOT NULL OR OLD.cancelled_at IS NOT NULL THEN
      RAISE EXCEPTION 'a billed or cancelled uniform order is final' USING ERRCODE = '23514';
    END IF;
  ELSIF NEW.billed_at IS NOT NULL OR NEW.cancelled_at IS NOT NULL THEN
    RAISE EXCEPTION 'a uniform order starts waiting' USING ERRCODE = '23514';
  END IF;
  IF NEW.sale_id IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM public.finance_uniform_sales s
     WHERE s.id = NEW.sale_id AND s.tenant_id = NEW.tenant_id AND s.learner_id = NEW.learner_id AND s.uniform_item_id = NEW.uniform_item_id
  ) THEN
    RAISE EXCEPTION 'a billed uniform order names a sale of the same learner and item' USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER finance_uniform_orders_guard BEFORE INSERT OR UPDATE ON finance_uniform_orders
  FOR EACH ROW EXECUTE FUNCTION public.finance_uniform_orders_guard();

-- ---------------------------------------------------------------------------------------------------
-- RLS and grants: exactly the pattern of 186_uniform.sql. The worker reads none of it.
ALTER TABLE finance_uniform_orders ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance_uniform_orders FORCE ROW LEVEL SECURITY;
CREATE POLICY finance_uniform_orders_tenant ON finance_uniform_orders FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY finance_uniform_orders_owner ON finance_uniform_orders FOR ALL TO PUBLIC
  USING (current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'finance_uniform_orders'))
  WITH CHECK (current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'finance_uniform_orders'));
GRANT SELECT, INSERT ON finance_uniform_orders TO figbloom_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON finance_uniform_orders FROM figbloom_app;
-- an order's quantity changes while it waits, then it is billed or cancelled; it is never deleted
GRANT UPDATE (quantity, billed_at, sale_id, cancelled_at, cancelled_by, updated_at) ON finance_uniform_orders TO figbloom_app;

REVOKE ALL ON FUNCTION public.finance_uniform_orders_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.finance_uniform_orders_guard() FROM figbloom_app;
