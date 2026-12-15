-- 179: Phone device sessions (`PHONE-SESSIONS.md` Option A, FIG-1878 Slice 3).
-- Forward-only. Preserves all existing `auth_mint_session`, `auth_touch_session`,
-- `auth_session_idle_seconds`, and `auth_touch_session_v2` signatures and return shapes.

ALTER TABLE public.sessions
  ADD COLUMN IF NOT EXISTS kind text NOT NULL DEFAULT 'web'
    CHECK (kind IN ('web', 'device')),
  ADD COLUMN IF NOT EXISTS device_label text
    CHECK (device_label IS NULL OR char_length(device_label) <= 120);

ALTER TABLE public.sessions
  DROP CONSTRAINT IF EXISTS sessions_absolute_lifetime_chk;

ALTER TABLE public.sessions
  ADD CONSTRAINT sessions_absolute_lifetime_chk CHECK (
    (kind = 'web' AND expires_at <= created_at + interval '8 hours 1 minute')
    OR (kind = 'device' AND expires_at <= created_at + interval '30 days 1 minute')
  ) NOT VALID;

CREATE FUNCTION public.auth_device_session_policy(p_user_id uuid)
RETURNS TABLE (
  eligible boolean,
  max_ttl_seconds integer,
  idle_seconds integer
)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_has_privileged boolean := false;
  v_has_driver boolean := false;
  v_has_parent boolean := false;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN QUERY SELECT false, 28800, 900;
    RETURN;
  END IF;

  SELECT (
    EXISTS (SELECT 1 FROM public.platform_roles r WHERE r.user_id = p_user_id)
    OR EXISTS (SELECT 1 FROM public.organization_memberships o WHERE o.user_id = p_user_id)
    OR EXISTS (SELECT 1 FROM public.staff_area_grants g WHERE g.user_id = p_user_id)
    OR EXISTS (SELECT 1 FROM public.school_role_assignments sra WHERE sra.user_id = p_user_id)
    OR EXISTS (
      SELECT 1
        FROM public.school_memberships m
       WHERE m.user_id = p_user_id
         AND m.archived_at IS NULL
         AND m.role::text NOT IN ('parent', 'driver')
    )
  ) INTO v_has_privileged;

  IF v_has_privileged THEN
    RETURN QUERY SELECT false, 28800, 900;
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM public.school_memberships m
     WHERE m.user_id = p_user_id
       AND m.archived_at IS NULL
       AND m.role::text = 'driver'
  ) INTO v_has_driver;

  IF v_has_driver THEN
    -- Drivers: 14 days absolute, 3 days idle.
    RETURN QUERY SELECT true, 1209600, 259200;
    RETURN;
  END IF;

  SELECT EXISTS (
    SELECT 1
      FROM public.school_memberships m
     WHERE m.user_id = p_user_id
       AND m.archived_at IS NULL
       AND m.role::text = 'parent'
  ) INTO v_has_parent;

  IF v_has_parent THEN
    -- Parents/guardians: 30 days absolute, 14 days idle.
    RETURN QUERY SELECT true, 2592000, 1209600;
    RETURN;
  END IF;

  RETURN QUERY SELECT false, 28800, 900;
END
$$;

REVOKE ALL ON FUNCTION public.auth_device_session_policy(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_device_session_policy(uuid) TO figbloom_app;

CREATE FUNCTION public.auth_session_idle_seconds_for_kind(
  p_user_id uuid,
  p_kind text
) RETURNS integer
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_eligible boolean := false;
  v_idle integer := 900;
BEGIN
  IF p_kind = 'device' THEN
    SELECT p.eligible, p.idle_seconds
      INTO v_eligible, v_idle
      FROM public.auth_device_session_policy(p_user_id) p;
    IF v_eligible THEN
      RETURN v_idle;
    END IF;
  END IF;
  RETURN public.auth_session_idle_seconds(p_user_id);
END
$$;

REVOKE ALL ON FUNCTION public.auth_session_idle_seconds_for_kind(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_session_idle_seconds_for_kind(uuid, text) TO figbloom_app;

CREATE OR REPLACE FUNCTION public.auth_touch_session_v2(
  p_token_hash text,
  p_interval_seconds double precision,
  p_is_poll boolean DEFAULT false
) RETURNS TABLE (
  id uuid,
  user_id uuid,
  active_tenant_id uuid,
  active_organization_id uuid,
  expires_at timestamptz,
  revoked_at timestamptz,
  last_seen_at timestamptz
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_token_hash IS NULL OR char_length(p_token_hash) < 32 THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH valid AS (
    SELECT s.id, s.user_id, s.active_tenant_id, s.active_organization_id, s.expires_at, s.revoked_at, s.last_seen_at
      FROM public.sessions s
     WHERE s.token_hash = p_token_hash
       AND s.revoked_at IS NULL
       AND s.expires_at > now()
       AND s.last_seen_at > now() - make_interval(secs => public.auth_session_idle_seconds_for_kind(s.user_id, s.kind))
  ), touched AS (
    UPDATE public.sessions s
       SET last_seen_at = now()
      FROM valid v
     WHERE s.id = v.id
       AND NOT COALESCE(p_is_poll, false)
       AND s.last_seen_at <= now() - make_interval(secs => COALESCE(p_interval_seconds, 0)::double precision)
    RETURNING s.id, s.last_seen_at
  )
  SELECT v.id,
         v.user_id,
         v.active_tenant_id,
         v.active_organization_id,
         v.expires_at,
         v.revoked_at,
         COALESCE(t.last_seen_at, v.last_seen_at) AS last_seen_at
    FROM valid v
    LEFT JOIN touched t ON t.id = v.id;
END
$$;

CREATE FUNCTION public.auth_mint_session_v2(
  p_user_id uuid,
  p_token_hash text,
  p_expires_at timestamptz,
  p_active_tenant_id uuid,
  p_active_organization_id uuid,
  p_user_agent text,
  p_ip inet,
  p_minted_by text,
  p_actor_user_id uuid,
  p_issued_at timestamptz,
  p_nonce text,
  p_mac text,
  p_kind text,
  p_device_label text
) RETURNS TABLE (
  id uuid,
  user_id uuid,
  active_tenant_id uuid,
  active_organization_id uuid,
  expires_at timestamptz,
  revoked_at timestamptz,
  kind text,
  device_label text
)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_payload text;
  v_tenant_ok boolean := false;
  v_eligible boolean := false;
  v_max_ttl integer := 28800;
  v_label text;
BEGIN
  IF p_user_id IS NULL OR p_token_hash IS NULL OR p_expires_at IS NULL
     OR p_minted_by IS NULL OR p_actor_user_id IS NULL
     OR p_minted_by NOT IN ('login', 'refresh')
     OR p_kind IS NULL OR p_kind NOT IN ('web', 'device')
     OR char_length(p_token_hash) < 32 OR char_length(p_token_hash) > 128 THEN
    RETURN;
  END IF;

  IF p_actor_user_id <> p_user_id THEN
    RETURN;
  END IF;

  IF NOT EXISTS (
    SELECT 1 FROM public.users u
     WHERE u.id = p_user_id AND u.status = 'active'
  ) THEN
    RETURN;
  END IF;

  IF p_kind = 'device' THEN
    SELECT p.eligible, p.max_ttl_seconds
      INTO v_eligible, v_max_ttl
      FROM public.auth_device_session_policy(p_user_id) p;
    IF NOT v_eligible OR p_expires_at > now() + make_interval(secs => v_max_ttl + 60) THEN
      RETURN;
    END IF;
  ELSIF p_expires_at > now() + interval '8 hours 1 minute' THEN
    RETURN;
  END IF;

  IF p_active_tenant_id IS NOT NULL THEN
    SELECT EXISTS (
      SELECT 1
        FROM public.school_memberships m
       WHERE m.user_id = p_user_id
         AND m.tenant_id = p_active_tenant_id
         AND m.archived_at IS NULL
      UNION ALL
      SELECT 1
        FROM public.platform_roles pr
       WHERE pr.user_id = p_user_id AND pr.role = 'super_admin'
      UNION ALL
      SELECT 1
        FROM public.organization_memberships om
        JOIN public.tenants t ON t.organization_id = om.organization_id
       WHERE om.user_id = p_user_id AND t.id = p_active_tenant_id
    ) INTO v_tenant_ok;
    IF NOT v_tenant_ok THEN
      RETURN;
    END IF;
  END IF;

  v_payload := concat_ws(
    '|',
    'v2',
    'mint',
    p_user_id::text,
    p_token_hash,
    to_char(p_expires_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    to_char(p_issued_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    p_nonce,
    p_minted_by,
    p_actor_user_id::text,
    COALESCE(p_active_tenant_id::text, '-'),
    COALESCE(p_active_organization_id::text, '-'),
    p_kind
  );

  IF NOT public.auth_consume_session_proof('mint', v_payload, p_mac, p_issued_at, p_nonce) THEN
    RETURN;
  END IF;

  v_label := NULLIF(left(btrim(COALESCE(p_device_label, '')), 120), '');

  RETURN QUERY
  INSERT INTO public.sessions (
    user_id, token_hash, active_tenant_id, active_organization_id,
    expires_at, user_agent, ip, minted_by, minted_actor_user_id, kind, device_label
  ) VALUES (
    p_user_id, p_token_hash, p_active_tenant_id, p_active_organization_id,
    p_expires_at, p_user_agent, p_ip, p_minted_by, p_actor_user_id, p_kind, v_label
  )
  RETURNING
    sessions.id,
    sessions.user_id,
    sessions.active_tenant_id,
    sessions.active_organization_id,
    sessions.expires_at,
    sessions.revoked_at,
    sessions.kind,
    sessions.device_label;

  INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail, ip)
  VALUES (
    p_actor_user_id,
    p_active_tenant_id,
    'auth.session.minted',
    jsonb_build_object(
      'mintedBy', p_minted_by,
      'ipClientSupplied', true,
      'userId', p_user_id,
      'kind', p_kind
    ),
    p_ip
  );
END
$$;

REVOKE ALL ON FUNCTION public.auth_mint_session_v2(
  uuid, text, timestamptz, uuid, uuid, text, inet, text, uuid, timestamptz, text, text, text, text
) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_mint_session_v2(
  uuid, text, timestamptz, uuid, uuid, text, inet, text, uuid, timestamptz, text, text, text, text
) TO figbloom_app;

CREATE FUNCTION public.auth_list_user_sessions(p_user_id uuid)
RETURNS TABLE (
  id uuid,
  kind text,
  device_label text,
  created_at timestamptz,
  last_seen_at timestamptz,
  expires_at timestamptz
)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT s.id,
         s.kind,
         s.device_label,
         s.created_at,
         s.last_seen_at,
         s.expires_at
    FROM public.sessions s
   WHERE s.user_id = p_user_id
     AND s.revoked_at IS NULL
     AND s.expires_at > now()
     AND s.last_seen_at > now() - make_interval(secs => public.auth_session_idle_seconds_for_kind(s.user_id, s.kind))
   ORDER BY s.last_seen_at DESC, s.id DESC
   LIMIT 50;
$$;

REVOKE ALL ON FUNCTION public.auth_list_user_sessions(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_list_user_sessions(uuid) TO figbloom_app;

CREATE FUNCTION public.auth_revoke_own_session(
  p_session_id uuid,
  p_actor_user_id uuid,
  p_issued_at timestamptz,
  p_nonce text,
  p_mac text
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_payload text;
  v_owner uuid;
  v_tenant uuid;
BEGIN
  IF p_session_id IS NULL OR p_actor_user_id IS NULL THEN
    RETURN false;
  END IF;

  SELECT s.user_id, s.active_tenant_id
    INTO v_owner, v_tenant
    FROM public.sessions s
   WHERE s.id = p_session_id;
  IF NOT FOUND OR v_owner <> p_actor_user_id THEN
    RETURN false;
  END IF;

  v_payload := concat_ws(
    '|',
    'v1',
    'revoke',
    p_session_id::text,
    to_char(p_issued_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    p_nonce,
    p_actor_user_id::text
  );

  IF NOT public.auth_consume_session_proof('revoke', v_payload, p_mac, p_issued_at, p_nonce) THEN
    RETURN false;
  END IF;

  UPDATE public.sessions s
     SET revoked_at = now()
   WHERE s.id = p_session_id
     AND s.user_id = p_actor_user_id
     AND s.revoked_at IS NULL;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail)
  VALUES (
    p_actor_user_id,
    v_tenant,
    'auth.session.revoked',
    jsonb_build_object('sessionId', p_session_id)
  );
  RETURN true;
END
$$;

REVOKE ALL ON FUNCTION public.auth_revoke_own_session(uuid, uuid, timestamptz, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_revoke_own_session(uuid, uuid, timestamptz, text, text) TO figbloom_app;
