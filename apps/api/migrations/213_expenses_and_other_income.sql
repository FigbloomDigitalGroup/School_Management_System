-- Expenses and other income (docs/EXPENSES.md, step 1 of the plan approved on 25 Dec 2026). Forward-only. No earlier migration is edited.
--   1. The permissions resource.expense.read and resource.expense.write. The school's administrators hold them (role catalogue), and so does
--      anyone holding the Fees area (src/modules/rbac/authorize.ts, EXPENSES_IMPLIED; not added to FEES_AREA_IMPLIED, so a school could later
--      give one without the other). Teachers, other staff, parents and students hold neither.
--   2. finance_expense_categories: what a school spends money on. Every school starts with the same ready-made list (section 7) and may rename
--      it, add to it and archive from it. A category is never deleted: the entries recorded under it keep it.
--   3. finance_expenses: money the school has paid out, one row per payment, on the day it was paid. Corrected while it is live; cancelled with
--      a reason, never deleted.
--   4. finance_other_income: money received that is not a fee payment (a grant, a donation, hall hire). The same rules.
-- Additive. No fee, invoice or payment table is touched, and nothing the CHANGELOG lists as live is removed, renamed or given other arguments
-- or returned columns. The worker reads none of these tables.

-- ---------------------------------------------------------------------------------------------------
-- 1. the permissions
INSERT INTO permissions (code, description) VALUES
  ('resource.expense.read', 'Expenses and other income: see what the school has spent, what it received besides fees, and the expense categories'),
  ('resource.expense.write', 'Expenses and other income: record, correct and cancel entries, and manage the expense categories')
ON CONFLICT (code) DO NOTHING;
INSERT INTO role_permissions (role, permission_code) VALUES
  ('school_admin', 'resource.expense.read'),
  ('school_admin', 'resource.expense.write'),
  -- platform super administrators hold every catalogued permission
  ('super_admin', 'resource.expense.read'),
  ('super_admin', 'resource.expense.write')
ON CONFLICT DO NOTHING;

-- ---------------------------------------------------------------------------------------------------
-- 2. categories
CREATE TABLE finance_expense_categories (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  -- CASCADE, unlike the entries below: every school gets the ready-made list, and a school with nothing recorded can still be removed
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  name text NOT NULL,
  -- the ready-made list is 10, 20, ... and 'Other' is 1000; a category the school adds lands between them, by name
  sort_order integer NOT NULL DEFAULT 500,
  archived_at timestamptz,
  -- NULL on the ready-made list
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT finance_expense_categories_id_tenant_uniq UNIQUE (id, tenant_id),
  CONSTRAINT finance_expense_categories_name_len CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
  CONSTRAINT finance_expense_categories_order_chk CHECK (sort_order BETWEEN 0 AND 10000)
);
-- one category per name in a school, ignoring case and spacing at the ends; an archived one keeps its name (restore it instead of adding it again)
CREATE UNIQUE INDEX finance_expense_categories_name_uidx ON finance_expense_categories (tenant_id, lower(btrim(name)));

-- ---------------------------------------------------------------------------------------------------
-- 3. expenses
CREATE TABLE finance_expenses (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  -- the day the money was paid out, by the school's own calendar (the API refuses a day that has not come yet)
  spent_on date NOT NULL,
  category_id uuid NOT NULL,
  amount_minor bigint NOT NULL,
  payee text NOT NULL,
  method text NOT NULL,
  reference text,
  note text,
  created_by uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- the last correction: NULL until there is one
  updated_by uuid REFERENCES users (id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT now(),
  voided_at timestamptz,
  voided_by uuid REFERENCES users (id) ON DELETE RESTRICT,
  void_reason text,
  CONSTRAINT finance_expenses_id_tenant_uniq UNIQUE (id, tenant_id),
  CONSTRAINT finance_expenses_category_fk FOREIGN KEY (category_id, tenant_id) REFERENCES finance_expense_categories (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT finance_expenses_day_chk CHECK (spent_on >= DATE '2000-01-01'),
  -- cents are allowed, as for a payment
  CONSTRAINT finance_expenses_amount_chk CHECK (amount_minor > 0 AND amount_minor <= 100000000000),
  CONSTRAINT finance_expenses_payee_len CHECK (char_length(btrim(payee)) BETWEEN 1 AND 120),
  CONSTRAINT finance_expenses_method_chk CHECK (method IN ('mpesa', 'bank', 'cash', 'cheque')),
  CONSTRAINT finance_expenses_reference_len CHECK (reference IS NULL OR char_length(btrim(reference)) BETWEEN 1 AND 60),
  CONSTRAINT finance_expenses_note_len CHECK (note IS NULL OR char_length(btrim(note)) BETWEEN 1 AND 500),
  CONSTRAINT finance_expenses_void_chk CHECK ((voided_at IS NULL) = (void_reason IS NULL) AND (voided_at IS NULL) = (voided_by IS NULL)),
  CONSTRAINT finance_expenses_void_len CHECK (void_reason IS NULL OR char_length(btrim(void_reason)) BETWEEN 3 AND 300)
);
CREATE INDEX finance_expenses_day_idx ON finance_expenses (tenant_id, spent_on DESC, created_at DESC);
CREATE INDEX finance_expenses_category_idx ON finance_expenses (tenant_id, category_id, spent_on);

-- ---------------------------------------------------------------------------------------------------
-- 4. other income
CREATE TABLE finance_other_income (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  -- the day the money was received, by the school's own calendar
  received_on date NOT NULL,
  source text NOT NULL,
  amount_minor bigint NOT NULL,
  method text NOT NULL,
  reference text,
  note text,
  created_by uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_by uuid REFERENCES users (id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT now(),
  voided_at timestamptz,
  voided_by uuid REFERENCES users (id) ON DELETE RESTRICT,
  void_reason text,
  CONSTRAINT finance_other_income_id_tenant_uniq UNIQUE (id, tenant_id),
  CONSTRAINT finance_other_income_day_chk CHECK (received_on >= DATE '2000-01-01'),
  CONSTRAINT finance_other_income_amount_chk CHECK (amount_minor > 0 AND amount_minor <= 100000000000),
  CONSTRAINT finance_other_income_source_len CHECK (char_length(btrim(source)) BETWEEN 1 AND 120),
  CONSTRAINT finance_other_income_method_chk CHECK (method IN ('mpesa', 'bank', 'cash', 'cheque')),
  CONSTRAINT finance_other_income_reference_len CHECK (reference IS NULL OR char_length(btrim(reference)) BETWEEN 1 AND 60),
  CONSTRAINT finance_other_income_note_len CHECK (note IS NULL OR char_length(btrim(note)) BETWEEN 1 AND 500),
  CONSTRAINT finance_other_income_void_chk CHECK ((voided_at IS NULL) = (void_reason IS NULL) AND (voided_at IS NULL) = (voided_by IS NULL)),
  CONSTRAINT finance_other_income_void_len CHECK (void_reason IS NULL OR char_length(btrim(void_reason)) BETWEEN 3 AND 300)
);
CREATE INDEX finance_other_income_day_idx ON finance_other_income (tenant_id, received_on DESC, created_at DESC);

-- ---------------------------------------------------------------------------------------------------
-- 5. triggers (invoker, fixed search_path, RLS applies)
-- a category: it stays in its school; the name, the order and the archive state may change
CREATE FUNCTION public.finance_expense_categories_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.created_at) IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.created_at) THEN
    RAISE EXCEPTION 'an expense category cannot move' USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER finance_expense_categories_guard BEFORE UPDATE ON finance_expense_categories
  FOR EACH ROW EXECUTE FUNCTION public.finance_expense_categories_guard();

-- An expense or an other-income entry. Schools cannot read the audit log (migration 196), so the row itself has to say who recorded it, who
-- last corrected it and who cancelled it, and none of that may be rewritten:
--   * who recorded it, when and for which school never changes;
--   * a cancelled entry is final;
--   * cancelling changes nothing else, so the list shows the entry as it was;
--   * a correction names the person who made it and is stamped here, not by the caller.
CREATE FUNCTION public.finance_money_entries_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  c_void CONSTANT text[] := ARRAY['voided_at', 'voided_by', 'void_reason'];
BEGIN
  IF (NEW.id, NEW.tenant_id, NEW.created_by, NEW.created_at) IS DISTINCT FROM (OLD.id, OLD.tenant_id, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'who recorded an entry, when and for which school never changes' USING ERRCODE = '23514';
  END IF;
  IF OLD.voided_at IS NOT NULL THEN
    RAISE EXCEPTION 'a cancelled entry is final' USING ERRCODE = '23514';
  END IF;
  IF NEW.voided_at IS NOT NULL THEN
    IF (to_jsonb(NEW) - c_void) IS DISTINCT FROM (to_jsonb(OLD) - c_void) THEN
      RAISE EXCEPTION 'cancelling an entry changes nothing else on it' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.updated_by IS NULL THEN
    RAISE EXCEPTION 'a correction names the person who made it' USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER finance_expenses_guard BEFORE UPDATE ON finance_expenses
  FOR EACH ROW EXECUTE FUNCTION public.finance_money_entries_guard();
CREATE TRIGGER finance_other_income_guard BEFORE UPDATE ON finance_other_income
  FOR EACH ROW EXECUTE FUNCTION public.finance_money_entries_guard();

-- ---------------------------------------------------------------------------------------------------
-- 6. RLS and grants: exactly the pattern of 037_finance_core.sql / 186
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['finance_expense_categories', 'finance_expenses', 'finance_other_income']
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

-- what may change: a category's name, order and archive state; an entry's own content, who corrected it, and its cancellation. updated_at is
-- in none of the lists: the triggers above stamp it.
GRANT UPDATE (name, sort_order, archived_at) ON finance_expense_categories TO figbloom_app;
GRANT UPDATE (spent_on, category_id, amount_minor, payee, method, reference, note, updated_by, voided_at, voided_by, void_reason) ON finance_expenses TO figbloom_app;
GRANT UPDATE (received_on, source, amount_minor, method, reference, note, updated_by, voided_at, voided_by, void_reason) ON finance_other_income TO figbloom_app;

-- ---------------------------------------------------------------------------------------------------
-- 7. the ready-made list: for the schools there are, and for each school created later (as sms_settings_seed, migration 199). The two lists
--    are the same (test/finance.expenses.migration.test.ts compares them).
INSERT INTO finance_expense_categories (tenant_id, name, sort_order)
SELECT t.id, d.name, d.sort_order
  FROM public.tenants t
 CROSS JOIN (VALUES
   ('Salaries', 10),
   ('Food', 20),
   ('Transport and fuel', 30),
   ('Water, power and internet', 40),
   ('Repairs', 50),
   ('Teaching materials', 60),
   ('Office and printing', 70),
   ('Cleaning and security', 80),
   ('Exams and activities', 90),
   ('Rent', 100),
   ('Licences and insurance', 110),
   ('Bank charges', 120),
   ('Refunds to parents', 130),
   ('Other', 1000)
 ) AS d (name, sort_order);

CREATE FUNCTION public.finance_expense_categories_seed() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO public.finance_expense_categories (tenant_id, name, sort_order)
  VALUES
    (NEW.id, 'Salaries', 10),
    (NEW.id, 'Food', 20),
    (NEW.id, 'Transport and fuel', 30),
    (NEW.id, 'Water, power and internet', 40),
    (NEW.id, 'Repairs', 50),
    (NEW.id, 'Teaching materials', 60),
    (NEW.id, 'Office and printing', 70),
    (NEW.id, 'Cleaning and security', 80),
    (NEW.id, 'Exams and activities', 90),
    (NEW.id, 'Rent', 100),
    (NEW.id, 'Licences and insurance', 110),
    (NEW.id, 'Bank charges', 120),
    (NEW.id, 'Refunds to parents', 130),
    (NEW.id, 'Other', 1000)
  ON CONFLICT DO NOTHING;
  RETURN NEW;
END;
$$;
CREATE TRIGGER finance_expense_categories_seed_after_tenant_insert AFTER INSERT ON public.tenants
  FOR EACH ROW EXECUTE FUNCTION public.finance_expense_categories_seed();

DO $$
DECLARE
  f text;
BEGIN
  FOREACH f IN ARRAY ARRAY['finance_expense_categories_guard()', 'finance_money_entries_guard()', 'finance_expense_categories_seed()']
  LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, figbloom_app, figbloom_worker', f);
  END LOOP;
END $$;
