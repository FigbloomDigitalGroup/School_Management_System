-- Forward-only. FIG-1883 completion:
--   1. `learners.anonymized_at` for irreversible retention anonymisation of departed learners.
--   2. Append-only `finance_arrears_imports` ledger for duplicate detection and idempotency replay.
--   3. Read-only `figbloom_worker` SELECT grants + tenant-bound RLS policies so async `full_school`
--      exports execute cleanly under `figbloom_worker` (preserving strict tenant isolation).
--   4. Extend `public.worker_enforce_retention_policies(integer)` (same signature) to anonymise
--      departed learners past `learner_records_retention_days` and prune old morning/afternoon
--      attendance rows past `attendance_retention_days`, alongside existing departed visitor-log
--      pruning. Financial and audit ledgers are never deleted.
-- Preserves migrations 001-193 unchanged.

-- ---------------------------------------------------------------------------------------------------
-- 1. Learners anonymisation marker (written only by SECURITY DEFINER worker retention function)
ALTER TABLE learners
  ADD COLUMN anonymized_at timestamptz;

ALTER TABLE learners
  ADD CONSTRAINT learners_anonymized_archived_chk CHECK (
    anonymized_at IS NULL OR (active = false AND archived_at IS NOT NULL)
  ) NOT VALID;

ALTER TABLE learners VALIDATE CONSTRAINT learners_anonymized_archived_chk;

CREATE INDEX learners_retention_due_idx
  ON learners (tenant_id, archived_at)
  WHERE active = false AND archived_at IS NOT NULL AND anonymized_at IS NULL;

-- Do NOT grant UPDATE (anonymized_at) to figbloom_app; only worker_enforce_retention_policies sets it.

-- ---------------------------------------------------------------------------------------------------
-- 2. Append-only arrears import ledger (duplicate detection + Idempotency-Key replay)
CREATE TABLE finance_arrears_imports (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  batch_id uuid NOT NULL,
  term_id uuid NOT NULL,
  learner_id uuid NOT NULL,
  invoice_id uuid NOT NULL,
  charge_id uuid NOT NULL,
  amount_minor bigint NOT NULL,
  reason text NOT NULL,
  created_by uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT finance_arrears_imports_charge_uniq UNIQUE (tenant_id, charge_id),
  CONSTRAINT finance_arrears_imports_term_fk FOREIGN KEY (term_id, tenant_id) REFERENCES academic_terms (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT finance_arrears_imports_learner_fk FOREIGN KEY (learner_id, tenant_id) REFERENCES learners (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT finance_arrears_imports_invoice_fk FOREIGN KEY (invoice_id, tenant_id) REFERENCES finance_invoices (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT finance_arrears_imports_charge_fk FOREIGN KEY (charge_id, tenant_id) REFERENCES finance_charges (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT finance_arrears_imports_amount_chk CHECK (amount_minor > 0 AND amount_minor <= 100000000000 AND amount_minor % 100 = 0),
  CONSTRAINT finance_arrears_imports_reason_len CHECK (char_length(btrim(reason)) BETWEEN 1 AND 200)
);

CREATE INDEX finance_arrears_imports_batch_idx
  ON finance_arrears_imports (tenant_id, batch_id, created_at, id);

CREATE INDEX finance_arrears_imports_dedupe_idx
  ON finance_arrears_imports (tenant_id, term_id, learner_id, amount_minor, lower(btrim(reason)));

ALTER TABLE finance_arrears_imports ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance_arrears_imports FORCE ROW LEVEL SECURITY;

CREATE POLICY finance_arrears_imports_tenant ON finance_arrears_imports
  FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

CREATE POLICY finance_arrears_imports_owner ON finance_arrears_imports
  FOR ALL TO PUBLIC
  USING (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'finance_arrears_imports'
  ))
  WITH CHECK (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'finance_arrears_imports'
  ));

REVOKE ALL ON finance_arrears_imports FROM PUBLIC, figbloom_app, figbloom_worker;
GRANT SELECT, INSERT ON finance_arrears_imports TO figbloom_app;

-- ---------------------------------------------------------------------------------------------------
-- 3. Read-only worker SELECT grants + tenant-bound RLS policies for async `full_school` exports.
-- Matches migration 091 pattern: GRANT SELECT only (no write privileges) with FOR ALL tenant-bound
-- USING + WITH CHECK so stage11.final.workerIsolation verifies every worker policy binds tenant_id.
DO $$
DECLARE
  t text;
  export_tables text[] := ARRAY[
    -- Record-level export sections
    'school_retention_policies',
    'academic_years',
    'subjects',
    'guardians',
    'guardian_links',
    'class_memberships',
    'mark_entries',
    'attendance_afternoon',
    'early_sign_outs',
    'boarding_houses',
    'boarding_allocations',
    'learner_exeats',
    'library_books',
    'library_loans',
    -- Summary tables queried by schoolOverview() and academicsSummary()
    -- (communications_announcements already granted + policy in 048;
    --  learners/academic_terms/attendance/assessments/classes/staff_members in 091;
    --  finance_invoices/finance_payments in 037/091)
    'school_memberships',
    'vehicles',
    'transport_routes',
    'inventory_items',
    'leave_requests',
    'gate_visits',
    'sick_bay_visits',
    'cbe_assessments',
    'report_card_publications',
    'learner_competency_ratings',
    'learning_areas'
  ];
BEGIN
  FOREACH t IN ARRAY export_tables LOOP
    EXECUTE format('GRANT SELECT ON %I TO figbloom_worker', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I FOR ALL TO figbloom_worker USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id())',
      t || '_worker_select',
      t
    );
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------------------------------
-- 4. Extend worker_enforce_retention_policies(integer) - exact same signature and return type.
CREATE OR REPLACE FUNCTION public.worker_enforce_retention_policies(p_limit integer DEFAULT 500) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_limit integer := GREATEST(1, LEAST(COALESCE(p_limit, 500), 1000));
  v_visitors_deleted integer := 0;
  v_learners_anon integer := 0;
  v_att_deleted integer := 0;
  v_att_pm_deleted integer := 0;
BEGIN
  IF session_user <> 'figbloom_worker' THEN
    RAISE EXCEPTION 'worker_enforce_retention_policies requires figbloom_worker' USING ERRCODE = '42501';
  END IF;

  IF NOT pg_try_advisory_xact_lock(hashtext('figbloom.worker_retention')) THEN
    RETURN jsonb_build_object(
      'skipped', true,
      'visitor_logs_purged', 0,
      'learners_anonymized', 0,
      'attendance_rows_purged', 0,
      'afternoon_attendance_rows_purged', 0
    );
  END IF;

  -- (1) Departed visitor logs past visitor_log_retention_days
  WITH doomed AS (
    SELECT gv.id
      FROM public.gate_visits gv
      JOIN public.school_retention_policies p ON p.tenant_id = gv.tenant_id
     WHERE p.auto_archive_enabled = true
       AND gv.status = 'left'
       AND gv.arrived_at < now() - make_interval(days => p.visitor_log_retention_days)
     ORDER BY gv.arrived_at ASC
     LIMIT v_limit
  )
  DELETE FROM public.gate_visits gv
   USING doomed d
   WHERE gv.id = d.id;
  GET DIAGNOSTICS v_visitors_deleted = ROW_COUNT;

  -- (2) Departed learners past learner_records_retention_days (in-place PII anonymisation; preserves FKs/ledgers)
  WITH doomed_learners AS (
    SELECT l.id, l.tenant_id
      FROM public.learners l
      JOIN public.school_retention_policies p ON p.tenant_id = l.tenant_id
     WHERE p.auto_archive_enabled = true
       AND l.active = false
       AND l.archived_at IS NOT NULL
       AND l.anonymized_at IS NULL
       AND l.archived_at < now() - make_interval(days => p.learner_records_retention_days)
     ORDER BY l.archived_at ASC
     LIMIT v_limit
  ),
  scrubbed_learners AS (
    UPDATE public.learners l
       SET full_name = 'Anonymized learner ' || left(l.id::text, 8),
           admission_no = 'ANON-' || substr(replace(l.id::text, '-', ''), 1, 12),
           date_of_birth = NULL,
           home_address = NULL,
           home_landmark = NULL,
           home_lat = NULL,
           home_lng = NULL,
           birth_cert_no = NULL,
           upi_no = NULL,
           nationality = NULL,
           religion = NULL,
           previous_school = NULL,
           avatar_object_id = NULL,
           nemis_synced_at = NULL,
           anonymized_at = now(),
           updated_at = now()
      FROM doomed_learners d
     WHERE l.id = d.id AND l.tenant_id = d.tenant_id
     RETURNING l.id, l.tenant_id
  ),
  deleted_bio AS (
    DELETE FROM public.learner_bio_requests br
     USING scrubbed_learners s
     WHERE br.learner_id = s.id AND br.tenant_id = s.tenant_id
  ),
  redacted_exeats AS (
    UPDATE public.learner_exeats ex
       SET guardian_contact = NULL,
           destination = 'Redacted',
           reason = 'Redacted',
           decision_note = NULL,
           updated_at = now()
      FROM scrubbed_learners s
     WHERE ex.learner_id = s.id AND ex.tenant_id = s.tenant_id
  ),
  revoked_accounts AS (
    UPDATE public.learner_accounts la
       SET revoked_at = now(),
           revoke_reason = 'retention_anonymized'
      FROM scrubbed_learners s
     WHERE la.learner_id = s.id
       AND la.tenant_id = s.tenant_id
       AND la.revoked_at IS NULL
  )
  SELECT COUNT(*)::integer INTO v_learners_anon FROM scrubbed_learners;

  -- (3) Morning attendance registers past attendance_retention_days
  WITH doomed_att AS (
    SELECT a.id
      FROM public.attendance a
      JOIN public.school_retention_policies p ON p.tenant_id = a.tenant_id
     WHERE p.auto_archive_enabled = true
       AND a.taken_on < (current_date - p.attendance_retention_days)
     ORDER BY a.taken_on ASC
     LIMIT v_limit
  )
  DELETE FROM public.attendance a
   USING doomed_att d
   WHERE a.id = d.id;
  GET DIAGNOSTICS v_att_deleted = ROW_COUNT;

  -- (4) Afternoon attendance registers past attendance_retention_days
  WITH doomed_att_pm AS (
    SELECT a.id
      FROM public.attendance_afternoon a
      JOIN public.school_retention_policies p ON p.tenant_id = a.tenant_id
     WHERE p.auto_archive_enabled = true
       AND a.taken_on < (current_date - p.attendance_retention_days)
     ORDER BY a.taken_on ASC
     LIMIT v_limit
  )
  DELETE FROM public.attendance_afternoon a
   USING doomed_att_pm d
   WHERE a.id = d.id;
  GET DIAGNOSTICS v_att_pm_deleted = ROW_COUNT;

  RETURN jsonb_build_object(
    'skipped', false,
    'visitor_logs_purged', v_visitors_deleted,
    'learners_anonymized', v_learners_anon,
    'attendance_rows_purged', v_att_deleted,
    'afternoon_attendance_rows_purged', v_att_pm_deleted
  );
END;
$$;

REVOKE ALL ON FUNCTION public.worker_enforce_retention_policies(integer) FROM PUBLIC, figbloom_app;
GRANT EXECUTE ON FUNCTION public.worker_enforce_retention_policies(integer) TO figbloom_worker;

-- ---------------------------------------------------------------------------------------------------
-- 5. Make finance_school_today(uuid) SECURITY DEFINER so async figbloom_worker exports can resolve
--    the school's local date without granting SELECT on the non-RLS `tenants` table to the worker.
CREATE OR REPLACE FUNCTION public.finance_school_today(p_tenant uuid) RETURNS date
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF session_user = 'figbloom_worker' AND p_tenant IS DISTINCT FROM public.app_current_tenant_id() THEN
    RAISE EXCEPTION 'finance_school_today tenant mismatch' USING ERRCODE = '42501';
  END IF;

  RETURN (now() AT TIME ZONE COALESCE(
    (SELECT t.timezone FROM public.tenants t WHERE t.id = p_tenant),
    'Africa/Nairobi'
  ))::date;
END;
$$;

REVOKE ALL ON FUNCTION public.finance_school_today(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.finance_school_today(uuid) TO figbloom_app, figbloom_worker;

