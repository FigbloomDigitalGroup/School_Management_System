-- Forward-only. Migrations 001-200 are not edited. In-app notice to a learner's parents when the morning register says "absent"
-- (owner decision 23 Dec 2026: the register notice is in the app, never a text; docs/SMS.md, job type added by 199).
--
-- The API queues job `attendance.absence_notice` in the register write (10 minutes later, one per learner per day). The worker
-- runs it and must tell the learner's guardians through the notification engine (089): an outbox row, then the engine's own
-- `notification.dispatch` job writes the in-app notices and pushes by each parent's preference. The worker cannot do that itself:
-- it has no INSERT on `notification_outbox` or `jobs` (the API writes those), and its pinned grants on both stay as they are.
--
-- ONE narrow SECURITY DEFINER function, `attendance_absence_notice_emit(learner, day, title, body)`, does the whole write:
--   * runs only inside a school's own transaction (app.tenant_id), else 42501;
--   * writes nothing unless, right now, THIS school's morning register for that day says the learner is `absent` AND that day is
--     the school's own today (tenants.timezone, default Africa/Nairobi): it cannot be used to tell anyone about an old absence or
--     about a learner who has since been marked present;
--   * the recipients are not an argument: they are the accounts of the learner's guardians that are live NOW, the same rule as
--     the sick-bay notices (138): medication_learner_guardian_users() (a live link, an active account, a parent membership) plus
--     an active guardian record, an active learner and a school that is not suspended. A guardian without an account is never told
--     (there is nobody to address, and this notice is never a text);
--   * one outbox row per learner per day (idempotency key `absence:<learner>:<day>`, ON CONFLICT DO NOTHING) and its dispatch job
--     in the same statement sequence, so a second run tells nobody twice. Answers how many accounts were newly addressed
--     (0: nothing was written).
-- Only the worker can EXECUTE it. No table grant, no policy and no existing function changes.

CREATE FUNCTION public.attendance_absence_notice_emit(p_learner_id uuid, p_taken_on date, p_title text, p_body text)
RETURNS integer
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := public.app_current_tenant_id();
  v_users  uuid[];
  v_outbox uuid;
BEGIN
  IF v_tenant IS NULL THEN
    RAISE EXCEPTION 'a school is required' USING ERRCODE = '42501';
  END IF;
  IF p_learner_id IS NULL OR p_taken_on IS NULL
     OR p_title IS NULL OR char_length(btrim(p_title)) NOT BETWEEN 1 AND 200
     OR p_body IS NULL OR char_length(btrim(p_body)) NOT BETWEEN 1 AND 2000 THEN
    RAISE EXCEPTION 'the notice is incomplete or too long' USING ERRCODE = '22023';
  END IF;

  -- still absent in the morning register of THIS school, and still the school's today
  IF NOT EXISTS (
       SELECT 1 FROM public.attendance a
        WHERE a.tenant_id = v_tenant AND a.learner_id = p_learner_id AND a.taken_on = p_taken_on AND a.mark = 'absent')
     OR p_taken_on IS DISTINCT FROM (now() AT TIME ZONE COALESCE((SELECT t.timezone FROM public.tenants t WHERE t.id = v_tenant), 'Africa/Nairobi'))::date THEN
    RETURN 0;
  END IF;

  SELECT array_agg(h.uid ORDER BY h.uid) INTO v_users
    FROM public.medication_learner_guardian_users(p_learner_id) AS h(uid)
   WHERE EXISTS (
           SELECT 1
             FROM public.guardian_accounts ga
             JOIN public.guardians gu
               ON gu.id = ga.guardian_id AND gu.tenant_id = ga.tenant_id AND gu.active IS TRUE AND gu.archived_at IS NULL
             JOIN public.guardian_links gl
               ON gl.guardian_id = ga.guardian_id AND gl.tenant_id = ga.tenant_id AND gl.learner_id = p_learner_id
              AND gl.archived_at IS NULL
             JOIN public.learners le
               ON le.id = gl.learner_id AND le.tenant_id = gl.tenant_id AND le.active IS TRUE AND le.archived_at IS NULL
             JOIN public.tenants t ON t.id = ga.tenant_id AND t.status <> 'suspended'
            WHERE ga.user_id = h.uid AND ga.tenant_id = v_tenant AND ga.revoked_at IS NULL);
  IF v_users IS NULL THEN
    RETURN 0;
  END IF;

  INSERT INTO public.notification_outbox
    (tenant_id, event_type, category, idempotency_key, recipient_user_ids, title, body, channels, metadata, max_attempts, created_by)
  VALUES
    (v_tenant, 'attendance.absence_notice', 'attendance', 'absence:' || p_learner_id::text || ':' || p_taken_on::text, v_users,
     btrim(p_title), btrim(p_body), ARRAY['in_app', 'push'],
     jsonb_build_object('learner_id', p_learner_id, 'taken_on', p_taken_on), 5, NULL)
  ON CONFLICT (tenant_id, idempotency_key) DO NOTHING
  RETURNING id INTO v_outbox;
  IF v_outbox IS NULL THEN
    RETURN 0; -- already told (a second run of the same job)
  END IF;

  INSERT INTO public.jobs (tenant_id, job_type, payload, idempotency_key, enqueued_by_user_id)
  VALUES (v_tenant, 'notification.dispatch', jsonb_build_object('outboxId', v_outbox), 'notif:' || v_outbox::text, NULL)
  ON CONFLICT (tenant_id, job_type, idempotency_key) DO NOTHING;

  RETURN cardinality(v_users);
END
$$;
REVOKE ALL ON FUNCTION public.attendance_absence_notice_emit(uuid, date, text, text) FROM PUBLIC, figbloom_app;
GRANT EXECUTE ON FUNCTION public.attendance_absence_notice_emit(uuid, date, text, text) TO figbloom_worker;
