-- Forward-only. Migrations 001-137 are not edited. Guardian notices from the sick bay (W2.4, docs/SICK-BAY-NOTICES.md):
--
-- 052 made `medical_notices` (what a guardian is told about a visit) and 066 wrote its policies, but nothing ever wrote a row. The
-- API now tells a learner's guardians when a visit's outcome is set or changes (the Supabase `sick_bay_visits_notify` trigger), and
-- a guardian reads and marks their own notices read. This migration adds exactly what that needs:
--
--   1. `medical_notices.title` (nullable: no row exists today, and a row from any earlier code would have none). The body is the
--      existing `summary` column.
--   2. A UNIQUE index on (visit_id, guardian_user_id, outcome): one notice per guardian per outcome of a visit, as on Supabase
--      ("rest" then "sent home" is two), so a repeated request can never tell a guardian twice.
--   3. ONE narrow SECURITY DEFINER function, `medical_notices_emit(visit, outcome, title, summary)`, which writes the rows.
--
-- Why a definer function and not a plain INSERT: the INSERT policy `medical_notices_staff_insert` (066) lets only a school
-- administrator, a teacher or a staff member of the school write a notice. `resource.medical.write` is also held by a platform
-- super administrator and by an organisation administrator with `area.medical` delegated, neither of whom has such a membership, so
-- for them the policy would refuse the insert, and a refused statement aborts the whole PostgreSQL transaction: the outcome change
-- itself would be lost. The function makes the write independent of who made the change. No policy and no grant changes: the
-- guardian's own read and read-mark policies are as 066 left them, and the application still has only SELECT, INSERT and
-- UPDATE (read_at) on the table.

ALTER TABLE public.medical_notices
  ADD COLUMN title text,
  ADD CONSTRAINT medical_notices_title_len_chk CHECK (title IS NULL OR char_length(title) BETWEEN 1 AND 300);

CREATE UNIQUE INDEX medical_notices_visit_guardian_outcome_uniq
  ON public.medical_notices (visit_id, guardian_user_id, outcome);

-- Writes the notices of ONE visit outcome and answers the ids of the guardian accounts that were newly told (the caller pushes to
-- exactly those). What it checks, all in the database, so a caller cannot widen it:
--   * the request has a school and a signed-in person (app.tenant_id, app.user_id), else 42501 (the one loud refusal);
--   * the visit is a visit of THAT school, its outcome is the outcome named, and it was changed in THIS transaction
--     (updated_at = now(), which the visit guard sets on every update): it cannot be used to tell anyone about an old visit;
--   * the school's setting covers that outcome (medical_outcome_notifies, the same rule as Supabase);
--   * the recipients are not an argument: they are the accounts of the learner's guardians that are live NOW. The existing resolver
--     medication_learner_guardian_users() (092) gives the accounts with a live link, an active account and a parent membership;
--     this adds what family_my_children() (099) also requires, so a guardian who is told is always one who can read the notice: an
--     active guardian record, a live link on that same record, an active learner, a school that is not suspended. A guardian
--     without an account is never told (there is nobody to address).
-- Any other mismatch (another school's visit, a stale one, a different outcome, a school whose setting says no, a learner with no
-- live guardian account) answers no rows and writes nothing: those are not errors, so the nurse's change is never refused for them.
-- A repeat inserts nothing (ON CONFLICT DO NOTHING on the unique index), so a retry or a second PATCH with the same outcome tells
-- nobody twice. The text is the caller's, bounded here.
--
-- The function runs as the table owner, whose own policy (medical_notices_owner) is the only one that applies to it; the
-- RESTRICTIVE policies of 066 are written TO figbloom_app and do not. The runtime role can EXECUTE it and nothing else can.
CREATE FUNCTION public.medical_notices_emit(p_visit_id uuid, p_outcome text, p_title text, p_summary text)
RETURNS SETOF uuid
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant  uuid := public.app_current_tenant_id();
  v_learner uuid;
BEGIN
  IF v_tenant IS NULL OR public.app_current_user_id() IS NULL THEN
    RAISE EXCEPTION 'a school and a signed-in person are required' USING ERRCODE = '42501';
  END IF;
  IF p_title IS NULL OR char_length(p_title) NOT BETWEEN 1 AND 300
     OR p_summary IS NULL OR char_length(p_summary) NOT BETWEEN 1 AND 2000 THEN
    RAISE EXCEPTION 'the notice text is empty or too long' USING ERRCODE = '22023';
  END IF;

  SELECT v.learner_id INTO v_learner
    FROM public.sick_bay_visits v
    LEFT JOIN public.medical_settings s ON s.tenant_id = v.tenant_id
   WHERE v.id = p_visit_id AND v.tenant_id = v_tenant
     AND v.outcome = p_outcome
     AND v.updated_at = now()
     AND public.medical_outcome_notifies(s.notify_guardians, v.outcome);
  IF v_learner IS NULL THEN
    RETURN;
  END IF;

  RETURN QUERY
    WITH told AS (
      INSERT INTO public.medical_notices (tenant_id, visit_id, guardian_user_id, learner_id, outcome, title, summary)
      SELECT v_tenant, p_visit_id, h.uid, v_learner, p_outcome, p_title, p_summary
        FROM public.medication_learner_guardian_users(v_learner) AS h(uid)
       WHERE EXISTS (
               SELECT 1
                 FROM public.guardian_accounts ga
                 JOIN public.guardians gu
                   ON gu.id = ga.guardian_id AND gu.tenant_id = ga.tenant_id AND gu.active IS TRUE AND gu.archived_at IS NULL
                 JOIN public.guardian_links gl
                   ON gl.guardian_id = ga.guardian_id AND gl.tenant_id = ga.tenant_id AND gl.learner_id = v_learner
                  AND gl.archived_at IS NULL
                 JOIN public.learners le
                   ON le.id = gl.learner_id AND le.tenant_id = gl.tenant_id AND le.active IS TRUE AND le.archived_at IS NULL
                 JOIN public.tenants t ON t.id = ga.tenant_id AND t.status <> 'suspended'
                WHERE ga.user_id = h.uid AND ga.tenant_id = v_tenant AND ga.revoked_at IS NULL)
      ON CONFLICT (visit_id, guardian_user_id, outcome) DO NOTHING
      RETURNING guardian_user_id
    )
    SELECT told.guardian_user_id FROM told;
END
$$;
REVOKE ALL ON FUNCTION public.medical_notices_emit(uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.medical_notices_emit(uuid, text, text, text) TO figbloom_app;
