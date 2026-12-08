-- Point 4: Figbloom console (`platform-schools`) and automatic platform sync / webhooks (`platform-sync`,
-- `platform-decisions`, `platform-events`) on apps/api so all cross-product contracts work at cutover.
-- Forward-only.

ALTER TABLE public.tenants
  ADD COLUMN IF NOT EXISTS previous_status text
    CHECK (previous_status IS NULL OR previous_status IN ('active', 'trial', 'onboarding', 'overdue', 'setup_stalled')),
  ADD COLUMN IF NOT EXISTS status_reason text
    CHECK (status_reason IS NULL OR char_length(btrim(status_reason)) BETWEEN 1 AND 500),
  ADD COLUMN IF NOT EXISTS status_changed_at timestamptz;

ALTER TABLE public.organizations
  ADD COLUMN IF NOT EXISTS status_reason text,
  ADD COLUMN IF NOT EXISTS decided_by text,
  ADD COLUMN IF NOT EXISTS decided_at timestamptz;

CREATE TABLE public.platform_organization_links (
  organization_id uuid PRIMARY KEY REFERENCES public.organizations (id) ON DELETE RESTRICT,
  platform_org_id text,
  registered_at   timestamptz NOT NULL DEFAULT now(),
  last_synced_at  timestamptz
);

CREATE TABLE public.platform_sync_queue (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  kind            text NOT NULL CHECK (kind IN ('organization', 'school', 'staff_event')),
  organization_id uuid REFERENCES public.organizations (id) ON DELETE CASCADE,
  tenant_id       uuid REFERENCES public.tenants (id) ON DELETE CASCADE,
  payload         jsonb NOT NULL DEFAULT '{}'::jsonb,
  attempts        integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  last_error      text,
  delivered_at    timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX platform_sync_queue_due_idx ON public.platform_sync_queue (next_attempt_at, created_at) WHERE delivered_at IS NULL;

CREATE TABLE public.platform_webhook_deliveries (
  delivery_id text PRIMARY KEY,
  event_type  text NOT NULL,
  applied     boolean NOT NULL DEFAULT false,
  received_at timestamptz NOT NULL DEFAULT now()
);

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['platform_organization_links', 'platform_sync_queue', 'platform_webhook_deliveries']
  LOOP
    EXECUTE format('ALTER TABLE public.%I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE public.%I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format($f$
      CREATE POLICY %I ON public.%I FOR ALL TO PUBLIC
      USING (current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = %L))
      WITH CHECK (current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = %L))
    $f$, t || '_owner', t, t, t);
    EXECUTE format('REVOKE ALL ON public.%I FROM PUBLIC, figbloom_app, figbloom_worker', t);
  END LOOP;
END $$;

-- ---------------------------------------------------------------------------------------------------------------------
-- platform_console_list_schools(): aggregate counts + up to 20 school-admin mailboxes per school for console.figbloom.org.
CREATE FUNCTION public.platform_console_list_schools()
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  WITH counts AS (
    SELECT m.tenant_id,
           count(*) FILTER (WHERE m.role = 'teacher' AND m.archived_at IS NULL) AS teachers,
           count(*) FILTER (WHERE m.role = 'parent' AND m.archived_at IS NULL) AS parents
      FROM public.school_memberships m
     GROUP BY m.tenant_id
  ),
  learner_counts AS (
    SELECT l.tenant_id, count(*) AS students
      FROM public.learners l
     WHERE l.active AND l.archived_at IS NULL
     GROUP BY l.tenant_id
  ),
  activity AS (
    SELECT s.active_tenant_id AS tenant_id, max(s.last_seen_at) AS last_activity_at
      FROM public.sessions s
     WHERE s.active_tenant_id IS NOT NULL
     GROUP BY s.active_tenant_id
  ),
  admin_lists AS (
    SELECT m.tenant_id,
           jsonb_agg(
             jsonb_build_object('email', u.email, 'name', u.full_name, 'role', 'school_admin')
             ORDER BY m.created_at, u.id
           ) AS admins,
           (array_agg(u.email ORDER BY m.created_at, u.id))[1] AS first_email
      FROM public.school_memberships m
      JOIN public.users u ON u.id = m.user_id
     WHERE m.role = 'school_admin'
       AND m.archived_at IS NULL
       AND u.status <> 'disabled'
       AND u.email IS NOT NULL
       AND u.email !~ '\.(internal|invalid)$'
     GROUP BY m.tenant_id
  )
  SELECT coalesce(jsonb_agg(jsonb_build_object(
    'id', t.id,
    'name', t.name,
    'slug', t.slug,
    'status', t.status,
    'status_reason', t.status_reason,
    'organization', jsonb_build_object('id', o.id, 'name', o.name),
    'created_at', to_char(t.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
    'admin_email', al.first_email,
    'admins', coalesce(
      (SELECT jsonb_agg(x) FROM (SELECT elem AS x FROM jsonb_array_elements(al.admins) elem LIMIT 20) sub),
      '[]'::jsonb
    ),
    'students', coalesce(lc.students, 0),
    'teachers', coalesce(c.teachers, 0),
    'parents', coalesce(c.parents, 0),
    'last_activity_at', CASE WHEN act.last_activity_at IS NULL THEN NULL
                             ELSE to_char(act.last_activity_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END,
    'hr_requested_at', CASE WHEN t.hr_requested_at IS NULL THEN NULL
                            ELSE to_char(t.hr_requested_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS"Z"') END
  ) ORDER BY t.name COLLATE "C", t.id), '[]'::jsonb)
  FROM public.tenants t
  JOIN public.organizations o ON o.id = t.organization_id
  LEFT JOIN counts c ON c.tenant_id = t.id
  LEFT JOIN learner_counts lc ON lc.tenant_id = t.id
  LEFT JOIN activity act ON act.tenant_id = t.id
  LEFT JOIN admin_lists al ON al.tenant_id = t.id;
$$;

REVOKE ALL ON FUNCTION public.platform_console_list_schools() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_console_list_schools() TO figbloom_app;

-- ---------------------------------------------------------------------------------------------------------------------
-- platform_console_set_school_status(): suspend or reactivate one school on behalf of console.figbloom.org.
CREATE FUNCTION public.platform_console_set_school_status(
  p_school_id uuid,
  p_status text,
  p_reason text,
  p_actor_email text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_t public.tenants%ROWTYPE;
  v_org_status text;
  v_reason text := nullif(btrim(coalesce(p_reason, '')), '');
  v_next text;
  v_row jsonb;
BEGIN
  SELECT * INTO v_t FROM public.tenants WHERE id = p_school_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

  SELECT status INTO v_org_status FROM public.organizations WHERE id = v_t.organization_id;

  IF p_status = 'suspended' THEN
    IF v_t.status = 'suspended' THEN
      RETURN jsonb_build_object('outcome', 'already');
    END IF;
    IF v_t.status NOT IN ('active', 'trial', 'overdue') THEN
      RETURN jsonb_build_object('outcome', 'not_settable');
    END IF;
    UPDATE public.tenants
       SET previous_status = v_t.status,
           status = 'suspended',
           status_reason = v_reason,
           status_changed_at = now()
     WHERE id = v_t.id;

    INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail)
    VALUES (
      NULL,
      v_t.id,
      'platform.school.suspended',
      jsonb_build_object('source', 'Figbloom (via Figbloom console)', 'reason', v_reason)
    );
    INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail)
    VALUES (
      NULL,
      NULL,
      'platform.console.school_suspended',
      jsonb_build_object('tenantId', v_t.id, 'actorEmail', p_actor_email, 'reason', v_reason)
    );
  ELSIF p_status = 'active' THEN
    IF v_t.status <> 'suspended' THEN
      RETURN jsonb_build_object('outcome', 'not_suspended');
    END IF;
    IF v_org_status = 'suspended' OR v_org_status = 'rejected' THEN
      RETURN jsonb_build_object('outcome', 'organization_suspended');
    END IF;
    v_next := coalesce(v_t.previous_status, 'active');
    UPDATE public.tenants
       SET status = v_next,
           previous_status = NULL,
           status_reason = v_reason,
           status_changed_at = now()
     WHERE id = v_t.id;

    INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail)
    VALUES (
      NULL,
      v_t.id,
      'platform.school.reactivated',
      jsonb_build_object('source', 'Figbloom (via Figbloom console)', 'restoredStatus', v_next, 'reason', v_reason)
    );
    INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail)
    VALUES (
      NULL,
      NULL,
      'platform.console.school_reactivated',
      jsonb_build_object('tenantId', v_t.id, 'actorEmail', p_actor_email, 'restoredStatus', v_next, 'reason', v_reason)
    );
  ELSE
    RETURN jsonb_build_object('outcome', 'not_settable');
  END IF;

  SELECT elem INTO v_row
    FROM jsonb_array_elements(public.platform_console_list_schools()) AS elem
   WHERE elem->>'id' = v_t.id::text
   LIMIT 1;
  RETURN jsonb_build_object('outcome', 'ok', 'school', v_row);
END
$$;

REVOKE ALL ON FUNCTION public.platform_console_set_school_status(uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_console_set_school_status(uuid, text, text, text) TO figbloom_app;

-- ---------------------------------------------------------------------------------------------------------------------
-- Platform sync queue & link helpers (called by API or ECS worker).
CREATE FUNCTION public.platform_sync_enqueue(
  p_kind text,
  p_org_id uuid,
  p_tenant_id uuid,
  p_payload jsonb
)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_id uuid;
BEGIN
  IF coalesce(p_kind, '') NOT IN ('organization', 'school', 'staff_event') THEN
    RAISE EXCEPTION 'invalid sync kind' USING ERRCODE = '22023';
  END IF;
  INSERT INTO public.platform_sync_queue (kind, organization_id, tenant_id, payload)
  VALUES (p_kind, p_org_id, p_tenant_id, coalesce(p_payload, '{}'::jsonb))
  RETURNING id INTO v_id;
  RETURN v_id;
END
$$;

REVOKE ALL ON FUNCTION public.platform_sync_enqueue(text, uuid, uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_sync_enqueue(text, uuid, uuid, jsonb) TO figbloom_app;

CREATE FUNCTION public.platform_sync_claim_due(p_limit integer)
RETURNS TABLE (
  id uuid,
  kind text,
  organization_id uuid,
  tenant_id uuid,
  payload jsonb,
  attempts integer
)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 200);
BEGIN
  RETURN QUERY
  WITH picked AS (
    SELECT q.id
      FROM public.platform_sync_queue q
     WHERE q.delivered_at IS NULL
       AND q.next_attempt_at <= now()
       AND q.attempts < 20
     ORDER BY q.next_attempt_at, q.created_at, q.id
     LIMIT v_limit
     FOR UPDATE SKIP LOCKED
  )
  UPDATE public.platform_sync_queue q
     SET attempts = q.attempts + 1,
         next_attempt_at = now() + interval '2 minutes'
    FROM picked
   WHERE q.id = picked.id
  RETURNING q.id, q.kind, q.organization_id, q.tenant_id, q.payload, q.attempts;
END
$$;

REVOKE ALL ON FUNCTION public.platform_sync_claim_due(integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_sync_claim_due(integer) TO figbloom_app, figbloom_worker;

CREATE FUNCTION public.platform_sync_mark_result(
  p_id uuid,
  p_ok boolean,
  p_error text,
  p_next_attempt_at timestamptz
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_ok THEN
    UPDATE public.platform_sync_queue
       SET delivered_at = now(), last_error = NULL
     WHERE id = p_id;
  ELSE
    UPDATE public.platform_sync_queue
       SET last_error = left(coalesce(p_error, 'sync_failed'), 500),
           next_attempt_at = coalesce(p_next_attempt_at, now() + interval '5 minutes')
     WHERE id = p_id AND delivered_at IS NULL;
  END IF;
END
$$;

REVOKE ALL ON FUNCTION public.platform_sync_mark_result(uuid, boolean, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_sync_mark_result(uuid, boolean, text, timestamptz) TO figbloom_app, figbloom_worker;

CREATE FUNCTION public.platform_school_link_upsert(
  p_tenant_id uuid,
  p_platform_tenant_id text,
  p_hr_enabled boolean,
  p_hr_reason text
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO public.platform_school_links (tenant_id, platform_tenant_id, hr_enabled, hr_reason, hr_checked_at)
  VALUES (
    p_tenant_id,
    nullif(btrim(coalesce(p_platform_tenant_id, '')), ''),
    p_hr_enabled,
    CASE WHEN p_hr_enabled IS NULL THEN NULL ELSE left(nullif(btrim(coalesce(p_hr_reason, '')), ''), 64) END,
    CASE WHEN p_hr_enabled IS NULL THEN NULL ELSE now() END
  )
  ON CONFLICT (tenant_id) DO UPDATE
    SET platform_tenant_id = COALESCE(EXCLUDED.platform_tenant_id, public.platform_school_links.platform_tenant_id),
        hr_enabled = COALESCE(EXCLUDED.hr_enabled, public.platform_school_links.hr_enabled),
        hr_reason = CASE WHEN EXCLUDED.hr_enabled IS NULL THEN public.platform_school_links.hr_reason ELSE EXCLUDED.hr_reason END,
        hr_checked_at = CASE WHEN EXCLUDED.hr_enabled IS NULL THEN public.platform_school_links.hr_checked_at ELSE now() END;
END
$$;

REVOKE ALL ON FUNCTION public.platform_school_link_upsert(uuid, text, boolean, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_school_link_upsert(uuid, text, boolean, text) TO figbloom_app, figbloom_worker;

CREATE FUNCTION public.platform_org_link_upsert(
  p_org_id uuid,
  p_platform_org_id text
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO public.platform_organization_links (organization_id, platform_org_id, last_synced_at)
  VALUES (p_org_id, nullif(btrim(coalesce(p_platform_org_id, '')), ''), now())
  ON CONFLICT (organization_id) DO UPDATE
    SET platform_org_id = COALESCE(EXCLUDED.platform_org_id, public.platform_organization_links.platform_org_id),
        last_synced_at = now();
END
$$;

REVOKE ALL ON FUNCTION public.platform_org_link_upsert(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_org_link_upsert(uuid, text) TO figbloom_app, figbloom_worker;

CREATE FUNCTION public.platform_org_decision_apply(
  p_org_id uuid,
  p_status text,
  p_reason text,
  p_decided_by text,
  p_decided_at timestamptz,
  p_delivery_id text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_org public.organizations%ROWTYPE;
BEGIN
  IF coalesce(p_status, '') NOT IN ('pending', 'active', 'suspended', 'rejected') THEN
    RETURN jsonb_build_object('outcome', 'invalid_status');
  END IF;
  IF p_delivery_id IS NOT NULL THEN
    INSERT INTO public.platform_webhook_deliveries (delivery_id, event_type, applied)
    VALUES (p_delivery_id, 'organization.status_changed', true)
    ON CONFLICT (delivery_id) DO NOTHING;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('outcome', 'duplicate');
    END IF;
  END IF;

  SELECT * INTO v_org FROM public.organizations WHERE id = p_org_id FOR UPDATE;
  IF NOT FOUND THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

  IF p_decided_at IS NOT NULL AND v_org.decided_at IS NOT NULL AND p_decided_at < v_org.decided_at THEN
    RETURN jsonb_build_object('outcome', 'stale', 'status', v_org.status);
  END IF;

  IF v_org.status = p_status THEN
    RETURN jsonb_build_object('outcome', 'unchanged', 'status', v_org.status);
  END IF;

  UPDATE public.organizations
     SET status = p_status,
         status_reason = left(nullif(btrim(coalesce(p_reason, '')), ''), 500),
         decided_by = left(nullif(btrim(coalesce(p_decided_by, '')), ''), 200),
         decided_at = coalesce(p_decided_at, now())
   WHERE id = v_org.id;

  INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail)
  VALUES (
    NULL,
    NULL,
    'platform.organization.decision_applied',
    jsonb_build_object('organizationId', v_org.id, 'fromStatus', v_org.status, 'toStatus', p_status)
  );
  RETURN jsonb_build_object('outcome', 'applied', 'status', p_status);
END
$$;

REVOKE ALL ON FUNCTION public.platform_org_decision_apply(uuid, text, text, text, timestamptz, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_org_decision_apply(uuid, text, text, text, timestamptz, text) TO figbloom_app, figbloom_worker;

CREATE FUNCTION public.platform_webhook_record_delivery(
  p_delivery_id text,
  p_event_type text,
  p_applied boolean
)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO public.platform_webhook_deliveries (delivery_id, event_type, applied)
  VALUES (p_delivery_id, p_event_type, coalesce(p_applied, false))
  ON CONFLICT (delivery_id) DO NOTHING;
  RETURN FOUND;
END
$$;

REVOKE ALL ON FUNCTION public.platform_webhook_record_delivery(text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_webhook_record_delivery(text, text, boolean) TO figbloom_app;

CREATE FUNCTION public.platform_staff_left_apply(
  p_tenant_id uuid,
  p_person_id uuid,
  p_employee_number text,
  p_delivery_id text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_user_id uuid;
  v_staff_id uuid;
BEGIN
  IF p_delivery_id IS NOT NULL THEN
    INSERT INTO public.platform_webhook_deliveries (delivery_id, event_type, applied)
    VALUES (p_delivery_id, 'hr.employee.left', true)
    ON CONFLICT (delivery_id) DO NOTHING;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('outcome', 'duplicate');
    END IF;
  END IF;

  SELECT sm.id, sm.user_id
    INTO v_staff_id, v_user_id
    FROM public.staff_members sm
   WHERE sm.tenant_id = p_tenant_id AND (sm.id = p_person_id OR sm.user_id = p_person_id)
   LIMIT 1
   FOR UPDATE;

  IF NOT FOUND THEN
    SELECT m.user_id INTO v_user_id
      FROM public.school_memberships m
     WHERE m.tenant_id = p_tenant_id AND m.user_id = p_person_id AND m.role IN ('school_admin', 'teacher', 'driver', 'staff')
     LIMIT 1
     FOR UPDATE;
    IF NOT FOUND THEN
      RETURN jsonb_build_object('outcome', 'not_found');
    END IF;
  END IF;

  IF v_staff_id IS NOT NULL THEN
    UPDATE public.staff_members
       SET active = false, archived_at = coalesce(archived_at, now()), updated_at = now()
     WHERE id = v_staff_id AND tenant_id = p_tenant_id;
  END IF;

  IF v_user_id IS NOT NULL THEN
    UPDATE public.school_memberships
       SET archived_at = coalesce(archived_at, now())
     WHERE tenant_id = p_tenant_id AND user_id = v_user_id AND archived_at IS NULL;
    UPDATE public.sessions
       SET revoked_at = coalesce(revoked_at, now())
     WHERE user_id = v_user_id AND active_tenant_id = p_tenant_id AND revoked_at IS NULL;
  END IF;

  INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail)
  VALUES (
    NULL,
    p_tenant_id,
    'platform.hr.employee_left',
    jsonb_build_object('personId', p_person_id, 'employeeNumber', left(coalesce(p_employee_number, ''), 64))
  );
  RETURN jsonb_build_object('outcome', 'applied');
END
$$;

REVOKE ALL ON FUNCTION public.platform_staff_left_apply(uuid, uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_staff_left_apply(uuid, uuid, text, text) TO figbloom_app;
