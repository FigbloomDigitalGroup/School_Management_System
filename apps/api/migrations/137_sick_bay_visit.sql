-- Forward-only. Migrations 001-136 are not edited. The sick bay visit (W2.3, docs/SICK-BAY-VISIT.md):
--
--   1. time_in can be corrected, with a reason. 052 made time_in part of a visit's identity; 066 made a discharged visit final and
--      recorded every correction in the append-only sick_bay_visit_corrections. Now a CHANGE of time_in is allowed, but only with a
--      reason supplied in the same statement (3 characters or more after btrim) and a signed-in user, and it is recorded in
--      sick_bay_visit_corrections (the time it was, the time it is) for an open visit AND for a discharged one. One row per
--      statement, never two. Everything else the guard does is as 066 left it.
--   2. visit_medications: a medicine given at a visit (drug, dose, when, by whom), optionally taken off a Medical stock line. The
--      stock line's use is a real 'used' inventory movement posted by the API in the same transaction (movement_id says which), so
--      the stock ledger and reports count it once, through the movement. A medicine given is a record of care: it is never edited
--      or deleted (SELECT and INSERT only, as on Supabase).
--
-- No SECURITY DEFINER function is added (the guard below already was one, and stays one), no policy calls has_perm, and no grant
-- is widened except the single column UPDATE (time_in) on sick_bay_visits that the correction needs.

-- ================================================================ 1. time_in correction

-- The time it was and the time it is, on the correction that changed it. NULL on every other correction (and on every row that
-- exists today). The application still only has SELECT on this table; the guard (SECURITY DEFINER) writes it.
ALTER TABLE public.sick_bay_visit_corrections
  ADD COLUMN previous_time_in timestamptz,
  ADD COLUMN new_time_in timestamptz,
  ADD CONSTRAINT sick_bay_visit_corrections_time_in_pair_chk CHECK ((previous_time_in IS NULL) = (new_time_in IS NULL));

GRANT UPDATE (time_in) ON public.sick_bay_visits TO figbloom_app;

CREATE OR REPLACE FUNCTION public.sick_bay_visits_guard() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_reason text;
  v_time_in_changed boolean;
BEGIN
  IF TG_OP = 'INSERT' THEN
    NEW.row_version := 1;
    NEW.correction_reason := NULL;
  ELSIF TG_OP = 'UPDATE' THEN
    -- time_in is no longer part of the identity: it may be corrected, with a reason (below).
    IF NEW.tenant_id IS DISTINCT FROM OLD.tenant_id OR NEW.learner_id IS DISTINCT FROM OLD.learner_id
       OR NEW.logged_by IS DISTINCT FROM OLD.logged_by THEN
      RAISE EXCEPTION 'sick bay visit identity is immutable' USING ERRCODE = '23514';
    END IF;
    v_time_in_changed := NEW.time_in IS DISTINCT FROM OLD.time_in;
    -- A discharged visit is final: every correcting statement needs a reason. An open visit needs one only to change time_in.
    IF OLD.time_out IS NOT NULL OR v_time_in_changed THEN
      IF OLD.time_out IS NOT NULL AND NEW.time_out IS NULL THEN
        RAISE EXCEPTION 'a discharged sick bay visit cannot be reopened' USING ERRCODE = '23514';
      END IF;
      IF OLD.correction_reason IS NOT NULL AND NEW.correction_reason IS NOT DISTINCT FROM OLD.correction_reason THEN
        RAISE EXCEPTION 'a stale correction_reason cannot authorise another correction' USING ERRCODE = '23514';
      END IF;
      v_reason := btrim(coalesce(NEW.correction_reason, ''));
      IF char_length(v_reason) < 3 THEN
        IF OLD.time_out IS NOT NULL THEN
          RAISE EXCEPTION 'a discharged sick bay visit is final; a correction_reason is required in every correcting statement' USING ERRCODE = '23514';
        END IF;
        RAISE EXCEPTION 'changing the time a visit came in needs a correction_reason in the same statement' USING ERRCODE = '23514';
      END IF;
      IF public.app_current_user_id() IS NULL THEN
        RAISE EXCEPTION 'a correction must be attributable to a signed-in user' USING ERRCODE = '42501';
      END IF;
      INSERT INTO public.sick_bay_visit_corrections (tenant_id, visit_id, row_version, reason, corrected_by, previous_time_in, new_time_in)
      VALUES (OLD.tenant_id, OLD.id, OLD.row_version + 1, v_reason, public.app_current_user_id(),
              CASE WHEN v_time_in_changed THEN OLD.time_in END, CASE WHEN v_time_in_changed THEN NEW.time_in END);
    END IF;
    -- The reason is consumed: it lives in the correction history, never on the row, so it cannot go stale.
    NEW.correction_reason := NULL;
    NEW.row_version := OLD.row_version + 1;
  END IF;
  NEW.complaint := btrim(NEW.complaint);
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION public.sick_bay_visits_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.sick_bay_visits_guard() FROM figbloom_app;

-- ================================================================ 2. medicine given at a visit

CREATE TABLE visit_medications (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE CASCADE,
  visit_id uuid NOT NULL,
  drug text NOT NULL,
  dose text NOT NULL,
  given_at timestamptz NOT NULL DEFAULT now(),
  given_by uuid REFERENCES users (id) ON DELETE SET NULL,
  -- The Medical stock line it came out of and how many units (both or neither), and the 'used' movement that took them off.
  -- The line and the movement are NO ACTION, not SET NULL: a composite key that includes tenant_id cannot be set to NULL, and
  -- the pairs below would break if only one half were. The API never deletes an item (it retires it) or a movement (movements are
  -- history); a school's or a visit's deletion removes these rows in the same statement, which a NO ACTION key allows.
  inventory_item_id uuid,
  stock_quantity integer,
  movement_id uuid REFERENCES inventory_movements (id),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT visit_medications_id_tenant_uniq UNIQUE (id, tenant_id),
  CONSTRAINT visit_medications_visit_fk
    FOREIGN KEY (visit_id, tenant_id)
    REFERENCES sick_bay_visits (id, tenant_id)
    ON DELETE CASCADE,
  CONSTRAINT visit_medications_item_fk
    FOREIGN KEY (inventory_item_id, tenant_id)
    REFERENCES inventory_items (id, tenant_id),
  CONSTRAINT visit_medications_drug_chk CHECK (char_length(btrim(drug)) BETWEEN 1 AND 120),
  CONSTRAINT visit_medications_dose_chk CHECK (char_length(btrim(dose)) BETWEEN 1 AND 120),
  CONSTRAINT visit_medications_stock_quantity_chk CHECK (stock_quantity IS NULL OR stock_quantity BETWEEN 1 AND 1000),
  CONSTRAINT visit_medications_stock_pair_chk CHECK ((inventory_item_id IS NULL) = (stock_quantity IS NULL)),
  CONSTRAINT visit_medications_movement_chk CHECK (movement_id IS NULL OR inventory_item_id IS NOT NULL)
);

-- One visit's medicines in the order they were given, and the school's by time. The three keys that are not read by id each get
-- their own partial index so a deletion on the other side (a user, an item, a movement) does not scan the table.
CREATE INDEX visit_medications_visit_idx ON visit_medications (tenant_id, visit_id, given_at, id);
CREATE INDEX visit_medications_given_idx ON visit_medications (tenant_id, given_at DESC);
CREATE INDEX visit_medications_given_by_idx ON visit_medications (given_by) WHERE given_by IS NOT NULL;
CREATE INDEX visit_medications_item_idx ON visit_medications (inventory_item_id, tenant_id) WHERE inventory_item_id IS NOT NULL;
CREATE INDEX visit_medications_movement_idx ON visit_medications (movement_id) WHERE movement_id IS NOT NULL;

ALTER TABLE visit_medications ENABLE ROW LEVEL SECURITY;
ALTER TABLE visit_medications FORCE ROW LEVEL SECURITY;

CREATE POLICY visit_medications_tenant ON visit_medications
  FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

CREATE POLICY visit_medications_owner ON visit_medications
  FOR ALL TO PUBLIC
  USING (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'visit_medications'
  ))
  WITH CHECK (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'visit_medications'
  ));

-- A medicine given is never edited or removed.
GRANT SELECT, INSERT ON visit_medications TO figbloom_app;
REVOKE UPDATE, DELETE, TRUNCATE, REFERENCES, TRIGGER ON visit_medications FROM figbloom_app;
