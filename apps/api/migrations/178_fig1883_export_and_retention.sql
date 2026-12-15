-- Forward-only. FIG-1883: full-school export dataset option + worker retention purge helper.
-- Preserves 001-177 unchanged.

ALTER TABLE export_jobs DROP CONSTRAINT export_jobs_dataset_chk;
ALTER TABLE export_jobs ADD CONSTRAINT export_jobs_dataset_chk
  CHECK (dataset IN ('overview', 'attendance', 'finance', 'academics', 'learners', 'full_school'));

-- Bounded cross-tenant worker cleanup for schools that opted into automatic archival/purging
-- in school_retention_policies (auto_archive_enabled = true). Only COMPLETED visitor logs
-- ('left') older than visitor_log_retention_days are pruned; financial/audit/academic history
-- is never destroyed here.
CREATE FUNCTION public.worker_enforce_retention_policies(p_limit integer DEFAULT 500) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_deleted integer := 0;
BEGIN
  IF session_user <> 'figbloom_worker' THEN
    RAISE EXCEPTION 'worker_enforce_retention_policies requires figbloom_worker' USING ERRCODE = '42501';
  END IF;

  IF NOT pg_try_advisory_xact_lock(hashtext('figbloom.worker_retention')) THEN
    RETURN jsonb_build_object('skipped', true, 'visitor_logs_purged', 0);
  END IF;

  WITH doomed AS (
    SELECT gv.id
      FROM public.gate_visits gv
      JOIN public.school_retention_policies p ON p.tenant_id = gv.tenant_id
     WHERE p.auto_archive_enabled = true
       AND gv.status = 'left'
       AND gv.arrived_at < now() - make_interval(days => p.visitor_log_retention_days)
     ORDER BY gv.arrived_at ASC
     LIMIT GREATEST(1, LEAST(COALESCE(p_limit, 500), 1000))
  )
  DELETE FROM public.gate_visits gv
   USING doomed d
   WHERE gv.id = d.id;

  GET DIAGNOSTICS v_deleted = ROW_COUNT;
  RETURN jsonb_build_object('skipped', false, 'visitor_logs_purged', v_deleted);
END;
$$;

REVOKE ALL ON FUNCTION public.worker_enforce_retention_policies(integer) FROM PUBLIC, figbloom_app;
GRANT EXECUTE ON FUNCTION public.worker_enforce_retention_policies(integer) TO figbloom_worker;
