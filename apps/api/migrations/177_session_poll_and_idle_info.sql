-- 177: non-activity polling (`X-Figbloom-Poll: 1`, FIG-1875) and returning `last_seen_at` for `/v1/auth/me` (FIG-1878).
-- Forward-only. Leaves `auth_touch_session(text, double precision)` untouched so live callers/tests keep their exact contract.

CREATE FUNCTION public.auth_touch_session_v2(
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
       AND s.last_seen_at > now() - make_interval(secs => public.auth_session_idle_seconds(s.user_id))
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

REVOKE ALL ON FUNCTION public.auth_touch_session_v2(text, double precision, boolean) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_touch_session_v2(text, double precision, boolean) TO figbloom_app;
