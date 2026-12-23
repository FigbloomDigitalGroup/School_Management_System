-- Text messages (SMS) to parents through Celcom Africa (docs/SMS.md). Forward-only; additive: nothing the CHANGELOG lists as live is
-- removed, renamed or given other arguments or returned columns.
--   1. sms_settings: one row per school (seeded for every school, and for each school created later). The monthly limit (default 1000)
--      is set ONLY by the platform (a definer function below); no school can change it. 0 = the school cannot send.
--   2. sms_messages: the log. Insert + a one-way status update only, never deleted. Usage = segments of rows `queued` or `sent` this
--      calendar month in Africa/Nairobi.
--   3. Job types announcement.sms and attendance.absence_notice (the handlers come in later slices; absence notices are in-app, not texts).
--   4. sms_tenant_display_name(): the current school's name for the "<School>: ..." prefix, usable by the API and the worker without
--      giving either of them a SELECT on tenants.
--   5. platform_sms_overview() / platform_sms_limit_set(): Figbloom's per-school view and the audited limit change (style of 122).
-- Worker read access to guardians, guardian_links, class_memberships, classes, learners and attendance already exists (091, 194).

-- ---------------------------------------------------------------------------------------------------
-- 1. settings
CREATE TABLE public.sms_settings (
  tenant_id                 uuid PRIMARY KEY REFERENCES public.tenants (id) ON DELETE CASCADE,
  monthly_limit    integer NOT NULL DEFAULT 1000 CHECK (monthly_limit >= 0 AND monthly_limit <= 10000000),
  limit_updated_by uuid REFERENCES public.users (id) ON DELETE SET NULL,
  limit_updated_at timestamptz,
  created_at       timestamptz NOT NULL DEFAULT now()
);

-- ---------------------------------------------------------------------------------------------------
-- 2. the log
CREATE TABLE public.sms_messages (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES public.tenants (id) ON DELETE RESTRICT,
  purpose             text NOT NULL,
  source_id           uuid,
  guardian_id         uuid,
  phone               text NOT NULL,
  body                text NOT NULL,
  segments            smallint NOT NULL,
  status              text NOT NULL,
  provider_message_id text,
  error_code          text,
  dedupe_key          text,
  created_by          uuid REFERENCES public.users (id) ON DELETE SET NULL,
  created_at          timestamptz NOT NULL DEFAULT now(),
  sent_at             timestamptz,
  CONSTRAINT sms_messages_id_tenant_uniq UNIQUE (id, tenant_id),
  CONSTRAINT sms_messages_guardian_fk FOREIGN KEY (guardian_id, tenant_id)
    REFERENCES public.guardians (id, tenant_id) ON DELETE SET NULL (guardian_id),
  CONSTRAINT sms_messages_purpose_chk CHECK (purpose IN ('announcement', 'invoice', 'invitation')),
  CONSTRAINT sms_messages_status_chk CHECK (status IN ('queued', 'sent', 'failed', 'refused_limit', 'not_configured', 'invalid_number')),
  CONSTRAINT sms_messages_phone_len CHECK (char_length(phone) BETWEEN 1 AND 32),
  CONSTRAINT sms_messages_body_len CHECK (char_length(body) BETWEEN 1 AND 700),
  CONSTRAINT sms_messages_segments_chk CHECK (segments BETWEEN 1 AND 3),
  CONSTRAINT sms_messages_error_len CHECK (error_code IS NULL OR char_length(error_code) BETWEEN 1 AND 60),
  CONSTRAINT sms_messages_provider_id_len CHECK (provider_message_id IS NULL OR char_length(provider_message_id) BETWEEN 1 AND 100),
  CONSTRAINT sms_messages_dedupe_len CHECK (dedupe_key IS NULL OR char_length(dedupe_key) BETWEEN 1 AND 200)
);
-- one text per dedupe key in a school (a re-run job or a double click never sends twice)
CREATE UNIQUE INDEX sms_messages_dedupe_uidx ON public.sms_messages (tenant_id, dedupe_key) WHERE dedupe_key IS NOT NULL;
CREATE INDEX sms_messages_tenant_created_idx ON public.sms_messages (tenant_id, created_at DESC, id DESC);
-- the usage sum only looks at the rows that count
CREATE INDEX sms_messages_usage_idx ON public.sms_messages (tenant_id, created_at) WHERE status IN ('queued', 'sent');
CREATE INDEX sms_messages_source_idx ON public.sms_messages (tenant_id, purpose, source_id) WHERE source_id IS NOT NULL;

-- A text starts `queued` (it counts) and ends `sent` or `failed` once. Every other row is final when written. Nothing else changes after
-- the insert (the column grants already say so); this keeps a text from being turned from sent into failed to free up the limit.
CREATE FUNCTION public.sms_messages_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF OLD.status <> 'queued' OR NEW.status NOT IN ('sent', 'failed') THEN
    RAISE EXCEPTION 'a text message status only moves from queued to sent or failed' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER sms_messages_guard_before_update BEFORE UPDATE ON public.sms_messages
FOR EACH ROW EXECUTE FUNCTION public.sms_messages_guard();

-- ---------------------------------------------------------------------------------------------------
-- RLS and grants
ALTER TABLE public.sms_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sms_settings FORCE ROW LEVEL SECURITY;
ALTER TABLE public.sms_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sms_messages FORCE ROW LEVEL SECURITY;

CREATE POLICY sms_settings_tenant ON public.sms_settings FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY sms_settings_worker ON public.sms_settings FOR ALL TO figbloom_worker
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY sms_messages_tenant ON public.sms_messages FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY sms_messages_worker ON public.sms_messages FOR ALL TO figbloom_worker
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
-- the table owner (the definer functions below, run as the owner) is the only other reader
CREATE POLICY sms_settings_owner ON public.sms_settings FOR ALL TO PUBLIC
  USING (current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                          WHERE n.nspname = 'public' AND c.relname = 'sms_settings'))
  WITH CHECK (current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                               WHERE n.nspname = 'public' AND c.relname = 'sms_settings'));
CREATE POLICY sms_messages_owner ON public.sms_messages FOR ALL TO PUBLIC
  USING (current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                          WHERE n.nspname = 'public' AND c.relname = 'sms_messages'))
  WITH CHECK (current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                               WHERE n.nspname = 'public' AND c.relname = 'sms_messages'));

REVOKE ALL ON public.sms_settings, public.sms_messages FROM PUBLIC, figbloom_app, figbloom_worker;
-- settings: read-only for the runtime roles. The limit is written only by platform_sms_limit_set() (a school must never be able to
-- raise its own limit); rows are seeded below, so no INSERT is needed either.
GRANT SELECT ON public.sms_settings TO figbloom_app, figbloom_worker;
-- log: insert, read, and the one-way status update (the trigger above); no DELETE for anyone
GRANT SELECT, INSERT ON public.sms_messages TO figbloom_app, figbloom_worker;
GRANT UPDATE (status, provider_message_id, error_code, sent_at) ON public.sms_messages TO figbloom_app, figbloom_worker;

-- every school has a settings row (limit 0 until the platform sets one)
INSERT INTO public.sms_settings (tenant_id) SELECT t.id FROM public.tenants t ON CONFLICT (tenant_id) DO NOTHING;

CREATE FUNCTION public.sms_settings_seed() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  INSERT INTO public.sms_settings (tenant_id) VALUES (NEW.id) ON CONFLICT (tenant_id) DO NOTHING;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION public.sms_settings_seed() FROM PUBLIC, figbloom_app, figbloom_worker;
CREATE TRIGGER sms_settings_seed_after_tenant_insert AFTER INSERT ON public.tenants
FOR EACH ROW EXECUTE FUNCTION public.sms_settings_seed();

-- ---------------------------------------------------------------------------------------------------
-- 3. job types (every earlier type is kept)
ALTER TABLE jobs DROP CONSTRAINT jobs_type_chk;
ALTER TABLE jobs ADD CONSTRAINT jobs_type_chk
  CHECK (job_type IN ('mpesa.stk_settle', 'announcement.push', 'notification.dispatch', 'export.generate', 'announcement.sms', 'attendance.absence_notice'));

-- ---------------------------------------------------------------------------------------------------
-- 4. the current school's name (the text prefix). The tenants table has no row policy and the worker has no SELECT on it.
CREATE FUNCTION public.sms_tenant_display_name() RETURNS text
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT t.name FROM public.tenants t WHERE t.id = public.app_current_tenant_id()
$$;
REVOKE ALL ON FUNCTION public.sms_tenant_display_name() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.sms_tenant_display_name() TO figbloom_app, figbloom_worker;

-- ---------------------------------------------------------------------------------------------------
-- 5. platform: every school's limit and this month's usage (super administrator only; keyset by the school's C-collated name and id)
CREATE FUNCTION public.platform_sms_overview(p_before_id uuid, p_limit integer)
RETURNS TABLE (tenant_id uuid, tenant_name text, monthly_limit integer, used_this_month integer)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor uuid := public.app_current_user_id();
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 201);
  v_month_start timestamptz := date_trunc('month', now() AT TIME ZONE 'Africa/Nairobi') AT TIME ZONE 'Africa/Nairobi';
BEGIN
  IF v_actor IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.platform_roles pr WHERE pr.user_id = v_actor AND pr.role = 'super_admin'
  ) THEN
    RAISE EXCEPTION 'super administrator required' USING ERRCODE = '42501';
  END IF;

  RETURN QUERY
    SELECT t.id,
           t.name,
           COALESCE(s.monthly_limit, 1000),
           COALESCE((SELECT sum(m.segments)::integer FROM public.sms_messages m
                      WHERE m.tenant_id = t.id AND m.status IN ('queued', 'sent') AND m.created_at >= v_month_start), 0)
      FROM public.tenants t
      LEFT JOIN public.sms_settings s ON s.tenant_id = t.id
     WHERE p_before_id IS NULL
        OR (t.name COLLATE "C", t.id) > (SELECT ta.name COLLATE "C", ta.id FROM public.tenants ta WHERE ta.id = p_before_id)
     ORDER BY t.name COLLATE "C", t.id
     LIMIT v_limit;
END
$$;
REVOKE ALL ON FUNCTION public.platform_sms_overview(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_sms_overview(uuid, integer) TO figbloom_app;

-- The limit change: a recently re-authenticated super administrator (the route checks that); the previous and new limit go to the
-- immutable audit log in the same transaction. Counts only: no phone number or text is ever in an audit row.
CREATE FUNCTION public.platform_sms_limit_set(p_tenant_id uuid, p_monthly_limit integer)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor uuid := public.app_current_user_id();
  v_old integer;
BEGIN
  IF v_actor IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.platform_roles pr WHERE pr.user_id = v_actor AND pr.role = 'super_admin'
  ) THEN
    RAISE EXCEPTION 'super administrator required' USING ERRCODE = '42501';
  END IF;
  IF p_monthly_limit IS NULL OR p_monthly_limit < 0 OR p_monthly_limit > 10000000 THEN
    RAISE EXCEPTION 'invalid monthly limit' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = p_tenant_id) THEN
    RAISE EXCEPTION 'school not found' USING ERRCODE = 'P0002';
  END IF;

  INSERT INTO public.sms_settings (tenant_id) VALUES (p_tenant_id) ON CONFLICT (tenant_id) DO NOTHING;
  SELECT s.monthly_limit INTO v_old FROM public.sms_settings s WHERE s.tenant_id = p_tenant_id FOR UPDATE;
  IF v_old = p_monthly_limit THEN
    RETURN false;
  END IF;

  UPDATE public.sms_settings
     SET monthly_limit = p_monthly_limit, limit_updated_by = v_actor, limit_updated_at = now()
   WHERE tenant_id = p_tenant_id;

  INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail)
  VALUES (v_actor, NULL, 'platform.sms.limit_updated',
          jsonb_build_object('tenantId', p_tenant_id, 'previousLimit', v_old, 'monthlyLimit', p_monthly_limit));
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION public.platform_sms_limit_set(uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_sms_limit_set(uuid, integer) TO figbloom_app;
