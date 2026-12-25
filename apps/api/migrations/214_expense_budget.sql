-- The expense budget (docs/EXPENSES.md, step 4 of the plan approved on 25 Dec 2026). Forward-only. No earlier migration is edited.
--   finance_expense_budgets: what a school means to spend under one category in one academic year: one amount for each. It is a plan, not money
--   that moved: it may be changed or taken away at any time, and it stops no expense.
-- It is read and written with the permissions of migration 213 (resource.expense.read, resource.expense.write). Additive: nothing the CHANGELOG
-- lists as live is removed, renamed or given other arguments or returned columns. The worker does not read it.

CREATE TABLE finance_expense_budgets (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  academic_year_id uuid NOT NULL,
  category_id uuid NOT NULL,
  -- NULL: the budget was taken away again. The row stays, so the page can still say who last changed the year's budget, and when.
  amount_minor bigint,
  created_by uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  -- who last set, changed or took away the amount (the person who set it, until then)
  updated_by uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  updated_at timestamptz NOT NULL DEFAULT now(),
  -- one amount for a category in a year; it also finds a year's budget
  CONSTRAINT finance_expense_budgets_one UNIQUE (tenant_id, academic_year_id, category_id),
  CONSTRAINT finance_expense_budgets_year_fk FOREIGN KEY (academic_year_id, tenant_id) REFERENCES academic_years (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT finance_expense_budgets_category_fk FOREIGN KEY (category_id, tenant_id) REFERENCES finance_expense_categories (id, tenant_id) ON DELETE RESTRICT,
  -- nothing at all may be the plan for a category; the most is an expense's own limit
  CONSTRAINT finance_expense_budgets_amount_chk CHECK (amount_minor >= 0 AND amount_minor <= 100000000000)
);

-- RLS and grants: exactly the pattern of 213
ALTER TABLE finance_expense_budgets ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance_expense_budgets FORCE ROW LEVEL SECURITY;
CREATE POLICY finance_expense_budgets_tenant ON finance_expense_budgets FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY finance_expense_budgets_owner ON finance_expense_budgets FOR ALL TO PUBLIC
  USING (current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'finance_expense_budgets'))
  WITH CHECK (current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'finance_expense_budgets'));
GRANT SELECT, INSERT ON finance_expense_budgets TO figbloom_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON finance_expense_budgets FROM figbloom_app;
-- the amount and who changed it; the year, the category and who set it first never change
GRANT UPDATE (amount_minor, updated_by, updated_at) ON finance_expense_budgets TO figbloom_app;
