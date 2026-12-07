-- Forward-only. Own-profile writes go through a definer function, not a table grant (restores R-02).
--
-- Migration 157 (user profile fields, W2.17 / F4) ran
--   GRANT UPDATE (full_name, phone, second_phone, avatar_object_id, updated_at) ON public.users TO figbloom_app;
-- which undid migration 013 (R-02): the runtime role holds NO UPDATE privilege of any kind on users, a table
-- without RLS, so SQL running as that role could rename or re-phone ANY account, silently. After this migration:
--   * figbloom_app has no UPDATE privilege on users again (table or column); the SELECT grants of 157 stay.
--   * The only way to change a user's own name, phone, second phone or avatar link is
--     public.auth_update_own_profile(), which, like auth_change_own_password() (013):
--       - takes a SESSION id, not a user id. The account is read from that session row, so the caller cannot
--         name a victim. The session must be unrevoked and unexpired and its user active;
--       - changes only the fields the caller marks as set, and only to well-formed values (name 1-160
--         characters; phones trimmed, empty means none, at most 40 characters);
--       - writes the auth.profile.updated audit row, naming the fields and never the values, in the same call,
--         so a profile cannot change without a trace;
--       - returns false (and changes nothing) in every refusal case. No message reveals which.
-- Same hardening contract as migrations 010, 011 and 013: SECURITY DEFINER, owned by the migrator,
-- search_path = pg_catalog, pg_temp, every object schema-qualified, EXECUTE only for figbloom_app.

CREATE FUNCTION public.auth_update_own_profile(
  p_session_id uuid,
  p_set_full_name boolean,
  p_full_name text,
  p_set_phone boolean,
  p_phone text,
  p_set_second_phone boolean,
  p_second_phone text,
  p_set_avatar boolean,
  p_avatar_object_id uuid,
  p_ip inet
) RETURNS boolean
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_user uuid;
  v_tenant uuid;
  v_name text;
  v_phone text;
  v_second text;
  v_fields text[] := ARRAY[]::text[];
BEGIN
  IF p_session_id IS NULL THEN
    RETURN false;
  END IF;

  -- The account comes from the session. Lock the user row so concurrent changes serialise.
  SELECT s.user_id, s.active_tenant_id
    INTO v_user, v_tenant
    FROM public.sessions s
    JOIN public.users u ON u.id = s.user_id
   WHERE s.id = p_session_id
     AND s.revoked_at IS NULL
     AND s.expires_at > now()
     AND u.status = 'active'
     FOR UPDATE OF u;
  IF NOT FOUND THEN
    RETURN false;
  END IF;

  IF COALESCE(p_set_full_name, false) THEN
    v_name := btrim(p_full_name);
    IF v_name IS NULL OR char_length(v_name) NOT BETWEEN 1 AND 160 THEN
      RETURN false;
    END IF;
    v_fields := v_fields || 'full_name'::text;
  END IF;
  IF COALESCE(p_set_phone, false) THEN
    v_phone := NULLIF(btrim(p_phone), '');
    IF v_phone IS NOT NULL AND char_length(v_phone) > 40 THEN
      RETURN false;
    END IF;
    v_fields := v_fields || 'phone'::text;
  END IF;
  IF COALESCE(p_set_second_phone, false) THEN
    v_second := NULLIF(btrim(p_second_phone), '');
    IF v_second IS NOT NULL AND char_length(v_second) > 40 THEN
      RETURN false;
    END IF;
    v_fields := v_fields || 'second_phone'::text;
  END IF;
  IF COALESCE(p_set_avatar, false) THEN
    v_fields := v_fields || 'avatar_object_id'::text;
  END IF;

  -- Nothing to change is a refusal too, not a silent success.
  IF cardinality(v_fields) = 0 THEN
    RETURN false;
  END IF;

  UPDATE public.users u
     SET full_name = CASE WHEN COALESCE(p_set_full_name, false) THEN v_name ELSE u.full_name END,
         phone = CASE WHEN COALESCE(p_set_phone, false) THEN v_phone ELSE u.phone END,
         second_phone = CASE WHEN COALESCE(p_set_second_phone, false) THEN v_second ELSE u.second_phone END,
         avatar_object_id = CASE WHEN COALESCE(p_set_avatar, false) THEN p_avatar_object_id ELSE u.avatar_object_id END,
         updated_at = now()
   WHERE u.id = v_user;

  INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail, ip)
  VALUES (v_user, v_tenant, 'auth.profile.updated', jsonb_build_object('fields', to_jsonb(v_fields)), p_ip);

  RETURN true;
END
$$;

REVOKE ALL ON FUNCTION public.auth_update_own_profile(uuid, boolean, text, boolean, text, boolean, text, boolean, uuid, inet) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_update_own_profile(uuid, boolean, text, boolean, text, boolean, text, boolean, uuid, inet) TO figbloom_app;

-- Removes the UPDATE privileges 157 granted, table-level and column-level (PostgreSQL revokes the column
-- privileges together with the table privilege), so the 013 contract holds again.
REVOKE UPDATE ON TABLE public.users FROM figbloom_app;
