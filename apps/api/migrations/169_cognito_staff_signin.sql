-- Migration 169: Figbloom Cognito staff/admin sign-in, session auth_method tracking,
-- single-use SPA exchange codes, and PLATFORM_MEMBERS sync support.
-- Forward-only; preserves all live tables and functions on main.

-- ---------------------------------------------------------------------------
-- 1. Allow 'figbloom_cognito' on external_identities (max 1 active per user)
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname
      FROM pg_constraint
     WHERE conrelid = 'public.external_identities'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%provider%'
  LOOP
    EXECUTE format('ALTER TABLE public.external_identities DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE public.external_identities
  ADD CONSTRAINT external_identities_provider_chk
    CHECK (provider IN ('supabase_auth', 'figbloom_cognito'));

CREATE UNIQUE INDEX IF NOT EXISTS external_identities_one_active_figbloom_cognito
  ON public.external_identities (user_id)
  WHERE provider = 'figbloom_cognito' AND status = 'active';

-- ---------------------------------------------------------------------------
-- 2. Track how each session was started ('password' vs 'cognito')
-- ---------------------------------------------------------------------------
ALTER TABLE public.sessions
  ADD COLUMN IF NOT EXISTS auth_method text NOT NULL DEFAULT 'password'
    CHECK (auth_method IN ('password', 'cognito'));

-- ---------------------------------------------------------------------------
-- 3. Allow kind = 'member' on platform_sync_queue and platform_sync_enqueue
-- ---------------------------------------------------------------------------
DO $$
DECLARE
  c record;
BEGIN
  FOR c IN
    SELECT conname
      FROM pg_constraint
     WHERE conrelid = 'public.platform_sync_queue'::regclass
       AND contype = 'c'
       AND pg_get_constraintdef(oid) LIKE '%kind%'
  LOOP
    EXECUTE format('ALTER TABLE public.platform_sync_queue DROP CONSTRAINT %I', c.conname);
  END LOOP;
END $$;

ALTER TABLE public.platform_sync_queue
  ADD CONSTRAINT platform_sync_queue_kind_chk
    CHECK (kind IN ('organization', 'school', 'staff_event', 'member'));

CREATE OR REPLACE FUNCTION public.platform_sync_enqueue(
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
  IF coalesce(p_kind, '') NOT IN ('organization', 'school', 'staff_event', 'member') THEN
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

-- ---------------------------------------------------------------------------
-- 4. Short-lived, single-use Cognito exchange codes (owner-only table)
-- ---------------------------------------------------------------------------
CREATE TABLE public.figbloom_auth_exchanges (
  code_hash    text PRIMARY KEY,
  user_id      uuid NOT NULL REFERENCES public.users (id) ON DELETE CASCADE,
  identity_sub text NOT NULL,
  next_path    text NOT NULL,
  expires_at   timestamptz NOT NULL,
  consumed_at  timestamptz,
  created_at   timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX figbloom_auth_exchanges_expires_idx
  ON public.figbloom_auth_exchanges (expires_at)
  WHERE consumed_at IS NULL;

ALTER TABLE public.figbloom_auth_exchanges ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.figbloom_auth_exchanges FORCE ROW LEVEL SECURITY;

CREATE POLICY figbloom_auth_exchanges_owner ON public.figbloom_auth_exchanges
  FOR ALL TO PUBLIC
  USING (current_user = (
    SELECT pg_get_userbyid(c.relowner)
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = 'figbloom_auth_exchanges'
  ))
  WITH CHECK (current_user = (
    SELECT pg_get_userbyid(c.relowner)
      FROM pg_class c
      JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = 'public' AND c.relname = 'figbloom_auth_exchanges'
  ));

REVOKE ALL ON public.figbloom_auth_exchanges FROM PUBLIC, figbloom_app, figbloom_worker;

-- ---------------------------------------------------------------------------
-- 5. Narrow SECURITY DEFINER identity & exchange helpers
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.auth_resolve_figbloom_staff_user(
  p_sub text,
  p_email text,
  p_email_verified boolean
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_sub text := nullif(btrim(coalesce(p_sub, '')), '');
  v_email text := nullif(lower(btrim(coalesce(p_email, ''))), '');
  v_user_id uuid;
  v_user_email text;
  v_status text;
  v_staff boolean := false;
  v_existing_sub text;
  v_ext_id uuid;
BEGIN
  IF v_sub IS NULL THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

  -- 1. Lookup by active linked Figbloom sub.
  SELECT ei.user_id, u.email, u.status
    INTO v_user_id, v_user_email, v_status
    FROM public.external_identities ei
    JOIN public.users u ON u.id = ei.user_id
   WHERE ei.provider = 'figbloom_cognito'
     AND ei.subject = v_sub
     AND ei.status = 'active'
   LIMIT 1;

  IF FOUND THEN
    IF v_status <> 'active' THEN
      RETURN jsonb_build_object('outcome', 'not_found');
    END IF;
    SELECT (
      EXISTS (SELECT 1 FROM public.platform_roles pr WHERE pr.user_id = v_user_id)
      OR EXISTS (SELECT 1 FROM public.organization_memberships om WHERE om.user_id = v_user_id)
      OR EXISTS (
        SELECT 1 FROM public.school_memberships sm
         WHERE sm.user_id = v_user_id
           AND sm.archived_at IS NULL
           AND sm.role IN ('school_admin', 'teacher', 'staff')
      )
    ) INTO v_staff;
    IF NOT v_staff THEN
      RETURN jsonb_build_object('outcome', 'not_staff');
    END IF;
    RETURN jsonb_build_object(
      'outcome', 'ok',
      'user_id', v_user_id,
      'email', v_user_email,
      'linked_now', false
    );
  END IF;

  -- 2. Fallback by verified email ONLY; never creates a new Schools user.
  IF v_email IS NULL THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

  SELECT u.id, u.email, u.status
    INTO v_user_id, v_user_email, v_status
    FROM public.users u
   WHERE u.email = v_email
   LIMIT 1;

  IF NOT FOUND OR v_status <> 'active' THEN
    RETURN jsonb_build_object('outcome', 'not_found');
  END IF;

  IF NOT coalesce(p_email_verified, false) THEN
    RETURN jsonb_build_object('outcome', 'email_unverified');
  END IF;

  SELECT (
    EXISTS (SELECT 1 FROM public.platform_roles pr WHERE pr.user_id = v_user_id)
    OR EXISTS (SELECT 1 FROM public.organization_memberships om WHERE om.user_id = v_user_id)
    OR EXISTS (
      SELECT 1 FROM public.school_memberships sm
       WHERE sm.user_id = v_user_id
         AND sm.archived_at IS NULL
         AND sm.role IN ('school_admin', 'teacher', 'staff')
    )
  ) INTO v_staff;

  IF NOT v_staff THEN
    RETURN jsonb_build_object('outcome', 'not_staff');
  END IF;

  SELECT ei.subject
    INTO v_existing_sub
    FROM public.external_identities ei
   WHERE ei.user_id = v_user_id
     AND ei.provider = 'figbloom_cognito'
     AND ei.status = 'active'
   LIMIT 1;

  IF FOUND AND v_existing_sub <> v_sub THEN
    RETURN jsonb_build_object('outcome', 'sub_conflict');
  END IF;

  INSERT INTO public.external_identities (
    user_id, provider, subject, email_at_link, linked_at, verified_at, status, metadata
  )
  VALUES (
    v_user_id, 'figbloom_cognito', v_sub, v_email, now(), now(), 'active',
    jsonb_build_object('linked_via', 'cognito_signin')
  )
  ON CONFLICT (provider, subject) DO NOTHING
  RETURNING id INTO v_ext_id;

  IF v_ext_id IS NOT NULL THEN
    INSERT INTO public.external_identity_link_events (external_identity_id, user_id, event_type, detail)
    VALUES (
      v_ext_id,
      v_user_id,
      'figbloom_cognito_linked_on_signin',
      jsonb_build_object('provider', 'figbloom_cognito')
    );
  END IF;

  RETURN jsonb_build_object(
    'outcome', 'ok',
    'user_id', v_user_id,
    'email', v_user_email,
    'linked_now', v_ext_id IS NOT NULL
  );
END
$$;

REVOKE ALL ON FUNCTION public.auth_resolve_figbloom_staff_user(text, text, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_resolve_figbloom_staff_user(text, text, boolean) TO figbloom_app;

CREATE FUNCTION public.auth_can_switch_figbloom_account(p_sub text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT EXISTS (
    SELECT 1
      FROM public.external_identities ei
      JOIN public.users u ON u.id = ei.user_id
     WHERE ei.provider = 'figbloom_cognito'
       AND ei.subject = nullif(btrim(coalesce(p_sub, '')), '')
       AND ei.status = 'active'
       AND u.status = 'active'
       AND (
         EXISTS (SELECT 1 FROM public.platform_roles pr WHERE pr.user_id = u.id)
         OR EXISTS (SELECT 1 FROM public.organization_memberships om WHERE om.user_id = u.id)
         OR EXISTS (
           SELECT 1 FROM public.school_memberships sm
            WHERE sm.user_id = u.id
              AND sm.archived_at IS NULL
              AND sm.role IN ('school_admin', 'teacher', 'staff')
         )
       )
  );
$$;

REVOKE ALL ON FUNCTION public.auth_can_switch_figbloom_account(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_can_switch_figbloom_account(text) TO figbloom_app;

CREATE FUNCTION public.auth_create_figbloom_exchange(
  p_code_hash text,
  p_user_id uuid,
  p_identity_sub text,
  p_next_path text,
  p_expires_at timestamptz
)
RETURNS void
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  DELETE FROM public.figbloom_auth_exchanges
   WHERE expires_at < now() - interval '1 hour';

  INSERT INTO public.figbloom_auth_exchanges (code_hash, user_id, identity_sub, next_path, expires_at)
  VALUES (p_code_hash, p_user_id, p_identity_sub, p_next_path, p_expires_at);
END
$$;

REVOKE ALL ON FUNCTION public.auth_create_figbloom_exchange(text, uuid, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_create_figbloom_exchange(text, uuid, text, text, timestamptz) TO figbloom_app;

CREATE FUNCTION public.auth_consume_figbloom_exchange(p_code_hash text)
RETURNS TABLE (user_id uuid, identity_sub text, next_path text)
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  RETURN QUERY
  UPDATE public.figbloom_auth_exchanges e
     SET consumed_at = now()
   WHERE e.code_hash = p_code_hash
     AND e.consumed_at IS NULL
     AND e.expires_at > now()
  RETURNING e.user_id, e.identity_sub, e.next_path;
END
$$;

REVOKE ALL ON FUNCTION public.auth_consume_figbloom_exchange(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_consume_figbloom_exchange(text) TO figbloom_app;

CREATE FUNCTION public.auth_mark_session_cognito(p_session_id uuid, p_user_id uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  UPDATE public.sessions s
     SET auth_method = 'cognito'
   WHERE s.id = p_session_id
     AND s.user_id = p_user_id
     AND s.revoked_at IS NULL;
  RETURN FOUND;
END
$$;

REVOKE ALL ON FUNCTION public.auth_mark_session_cognito(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_mark_session_cognito(uuid, uuid) TO figbloom_app;

CREATE FUNCTION public.auth_figbloom_session_context(
  p_user_id uuid,
  p_session_id uuid,
  p_tenant_id uuid
)
RETURNS jsonb
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT jsonb_build_object(
    'auth_method', coalesce((
      SELECT s.auth_method
        FROM public.sessions s
       WHERE s.id = p_session_id
         AND s.user_id = p_user_id
         AND s.revoked_at IS NULL
       LIMIT 1
    ), 'password'),
    'identity_sub', (
      SELECT ei.subject
        FROM public.external_identities ei
       WHERE ei.user_id = p_user_id
         AND ei.provider = 'figbloom_cognito'
         AND ei.status = 'active'
       LIMIT 1
    ),
    'platform_tenant_id', CASE
      WHEN p_tenant_id IS NULL THEN NULL
      WHEN EXISTS (SELECT 1 FROM public.platform_roles pr WHERE pr.user_id = p_user_id)
        OR EXISTS (
          SELECT 1 FROM public.school_memberships sm
           WHERE sm.user_id = p_user_id
             AND sm.tenant_id = p_tenant_id
             AND sm.archived_at IS NULL
             AND sm.role IN ('school_admin', 'teacher', 'staff')
        )
        OR EXISTS (
          SELECT 1 FROM public.tenants t
          JOIN public.organization_memberships om ON om.organization_id = t.organization_id
           WHERE t.id = p_tenant_id
             AND om.user_id = p_user_id
        )
      THEN (
        SELECT l.platform_tenant_id
          FROM public.platform_school_links l
         WHERE l.tenant_id = p_tenant_id
         LIMIT 1
      )
      ELSE NULL
    END
  );
$$;

REVOKE ALL ON FUNCTION public.auth_figbloom_session_context(uuid, uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_figbloom_session_context(uuid, uuid, uuid) TO figbloom_app;

CREATE FUNCTION public.auth_link_figbloom_identity(
  p_user_id uuid,
  p_sub text,
  p_email text,
  p_source text
)
RETURNS jsonb
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_sub text := nullif(btrim(coalesce(p_sub, '')), '');
  v_email text := nullif(lower(btrim(coalesce(p_email, ''))), '');
  v_source text := coalesce(nullif(btrim(coalesce(p_source, '')), ''), 'backfill');
  v_user_status text;
  v_existing_sub text;
  v_other_user uuid;
  v_ext_id uuid;
BEGIN
  IF v_sub IS NULL THEN
    RETURN jsonb_build_object('outcome', 'invalid_sub');
  END IF;

  SELECT u.status INTO v_user_status FROM public.users u WHERE u.id = p_user_id;
  IF NOT FOUND OR v_user_status <> 'active' THEN
    RETURN jsonb_build_object('outcome', 'user_not_found');
  END IF;

  SELECT ei.user_id INTO v_other_user
    FROM public.external_identities ei
   WHERE ei.provider = 'figbloom_cognito'
     AND ei.subject = v_sub
     AND ei.status = 'active'
   LIMIT 1;
  IF FOUND THEN
    IF v_other_user = p_user_id THEN
      RETURN jsonb_build_object('outcome', 'already_linked');
    END IF;
    RETURN jsonb_build_object('outcome', 'conflict');
  END IF;

  SELECT ei.subject INTO v_existing_sub
    FROM public.external_identities ei
   WHERE ei.user_id = p_user_id
     AND ei.provider = 'figbloom_cognito'
     AND ei.status = 'active'
   LIMIT 1;
  IF FOUND THEN
    RETURN jsonb_build_object('outcome', 'conflict');
  END IF;

  INSERT INTO public.external_identities (
    user_id, provider, subject, email_at_link, linked_at, verified_at, status, metadata
  )
  VALUES (
    p_user_id, 'figbloom_cognito', v_sub, v_email, now(), now(), 'active',
    jsonb_build_object('linked_via', v_source)
  )
  RETURNING id INTO v_ext_id;

  INSERT INTO public.external_identity_link_events (external_identity_id, user_id, event_type, detail)
  VALUES (
    v_ext_id,
    p_user_id,
    'figbloom_cognito_linked',
    jsonb_build_object('provider', 'figbloom_cognito', 'source', v_source)
  );

  RETURN jsonb_build_object('outcome', 'linked', 'external_identity_id', v_ext_id);
END
$$;

REVOKE ALL ON FUNCTION public.auth_link_figbloom_identity(uuid, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_link_figbloom_identity(uuid, text, text, text) TO figbloom_app;
