-- A school's OWN SMS account (docs/SMS-SCHOOL-ACCOUNTS.md). Forward-only; additive: nothing the CHANGELOG lists as live is removed, renamed or
-- given other arguments or returned columns (platform_sms_overview is replaced with the same arguments and the same columns).
--   1. sms_connections: one row per school that ever had an own account with Celcom Africa or Onfon Media. The API key and the partner / client
--      ID are stored encrypted (AES-256-GCM, bound to the school and the column; src/modules/sms/credentials.ts), the key is NOT in the database.
--      The runtime roles can only READ the table (the sender needs the keys); every write goes through the definer functions below, which
--      check the actor is a platform super administrator and write the audit event (provider and sender name only: never a key or ciphertext).
--   2. sms_messages.account / .provider: whose account a text went through, and which provider was asked. Every older row is Figbloom's.
--   3. platform_sms_overview(): counts only Figbloom's account (what Figbloom bills); the school's own account is counted separately by
--      platform_sms_connections().
-- A school with a connected row sends ONLY through it: until a test succeeds its texts are recorded not_configured, never sent through
-- Figbloom's account instead. Disconnecting erases the keys and puts the school back on Figbloom's account.

-- ---------------------------------------------------------------------------------------------------
-- 1. the connection
CREATE TABLE public.sms_connections (
  tenant_id         uuid PRIMARY KEY REFERENCES public.tenants (id) ON DELETE RESTRICT,
  provider          text NOT NULL,
  sender_id         text NOT NULL,
  api_key_enc       text,
  account_id_enc    text,
  verified_at       timestamptz,
  last_test_outcome text,
  last_tested_at    timestamptz,
  disconnected_at   timestamptz,
  disconnected_by   uuid REFERENCES public.users (id) ON DELETE SET NULL,
  created_by        uuid REFERENCES public.users (id) ON DELETE SET NULL,
  updated_by        uuid REFERENCES public.users (id) ON DELETE SET NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  updated_at        timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT sms_connections_provider_chk CHECK (provider IN ('celcom', 'onfon')),
  CONSTRAINT sms_connections_sender_chk CHECK (
    char_length(sender_id) BETWEEN 1 AND 11 AND sender_id ~ '^[A-Za-z0-9 ._-]+$' AND sender_id = btrim(sender_id)
  ),
  CONSTRAINT sms_connections_outcome_chk CHECK (last_test_outcome IS NULL OR last_test_outcome IN ('ok', 'rejected', 'unreachable')),
  -- a connected row has both secrets; a disconnected row has neither and is never verified
  CONSTRAINT sms_connections_secrets_chk CHECK (
    (
      disconnected_at IS NULL
      AND api_key_enc IS NOT NULL AND char_length(api_key_enc) BETWEEN 20 AND 2000
      AND account_id_enc IS NOT NULL AND char_length(account_id_enc) BETWEEN 20 AND 2000
    )
    OR (
      disconnected_at IS NOT NULL
      AND api_key_enc IS NULL
      AND account_id_enc IS NULL
      AND verified_at IS NULL
    )
  )
);

ALTER TABLE public.sms_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sms_connections FORCE ROW LEVEL SECURITY;

-- The API and the worker (it sends the announcement texts) see only their own school's row. The policies are the usual tenant predicate on
-- both USING and WITH CHECK (as for sms_settings in 199, and as the RLS catalogue tests require of every runtime policy), but the GRANTs below
-- are SELECT only: neither role can write a row at all.
CREATE POLICY sms_connections_tenant ON public.sms_connections FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY sms_connections_worker ON public.sms_connections FOR ALL TO figbloom_worker
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
-- the table owner (the definer functions below, run as the owner) is the only writer
CREATE POLICY sms_connections_owner ON public.sms_connections FOR ALL TO PUBLIC
  USING (current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                          WHERE n.nspname = 'public' AND c.relname = 'sms_connections'))
  WITH CHECK (current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                               WHERE n.nspname = 'public' AND c.relname = 'sms_connections'));

REVOKE ALL ON public.sms_connections FROM PUBLIC, figbloom_app, figbloom_worker;
GRANT SELECT ON public.sms_connections TO figbloom_app, figbloom_worker;

-- ---------------------------------------------------------------------------------------------------
-- 2. the log says whose account a text went through
ALTER TABLE public.sms_messages
  ADD COLUMN account  text NOT NULL DEFAULT 'figbloom',
  ADD COLUMN provider text,
  ADD CONSTRAINT sms_messages_account_chk CHECK (account IN ('figbloom', 'school')),
  ADD CONSTRAINT sms_messages_provider_chk CHECK (provider IS NULL OR provider IN ('celcom', 'onfon'));
-- the usage sum of a school's own account only looks at the rows that count
CREATE INDEX sms_messages_school_usage_idx ON public.sms_messages (tenant_id, created_at)
  WHERE account = 'school' AND status IN ('queued', 'sent');

-- ---------------------------------------------------------------------------------------------------
-- 3. platform: the connection of one school (super administrator only). Returns the stored row, secrets still encrypted: the API decrypts
-- them for "Test connection" (the key is in the API's environment, never in the database). 0 or 1 row; P0002 for an unknown school.
CREATE FUNCTION public.platform_sms_connection_get(p_tenant_id uuid)
RETURNS TABLE (provider text, sender_id text, api_key_enc text, account_id_enc text, connected boolean, verified_at timestamptz,
               last_test_outcome text, last_tested_at timestamptz, updated_at timestamptz, version text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor uuid := public.app_current_user_id();
BEGIN
  IF v_actor IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.platform_roles pr WHERE pr.user_id = v_actor AND pr.role = 'super_admin'
  ) THEN
    RAISE EXCEPTION 'super administrator required' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = p_tenant_id) THEN
    RAISE EXCEPTION 'school not found' USING ERRCODE = 'P0002';
  END IF;

  RETURN QUERY
    SELECT c.provider, c.sender_id, c.api_key_enc, c.account_id_enc, (c.disconnected_at IS NULL), c.verified_at,
           c.last_test_outcome, c.last_tested_at, c.updated_at,
           to_char(c.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US')
      FROM public.sms_connections c
     WHERE c.tenant_id = p_tenant_id;
END
$$;
REVOKE ALL ON FUNCTION public.platform_sms_connection_get(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_sms_connection_get(uuid) TO figbloom_app;

-- Connect or replace. Clears the proof (verified_at, the last test) and any disconnect, and returns the new version. The caller (the route)
-- has already encrypted the two secrets and checked the recent sign-in. The audit event holds the provider and the sender name only.
CREATE FUNCTION public.platform_sms_connection_save(
  p_tenant_id uuid, p_provider text, p_sender_id text, p_api_key_enc text, p_account_id_enc text
) RETURNS text
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor uuid := public.app_current_user_id();
  v_previous text;
  v_version text;
BEGIN
  IF v_actor IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.platform_roles pr WHERE pr.user_id = v_actor AND pr.role = 'super_admin'
  ) THEN
    RAISE EXCEPTION 'super administrator required' USING ERRCODE = '42501';
  END IF;
  IF p_provider IS NULL OR p_provider NOT IN ('celcom', 'onfon')
     OR p_sender_id IS NULL OR char_length(p_sender_id) NOT BETWEEN 1 AND 11 OR p_sender_id !~ '^[A-Za-z0-9 ._-]+$' OR p_sender_id <> btrim(p_sender_id)
     OR p_api_key_enc IS NULL OR char_length(p_api_key_enc) NOT BETWEEN 20 AND 2000
     OR p_account_id_enc IS NULL OR char_length(p_account_id_enc) NOT BETWEEN 20 AND 2000 THEN
    RAISE EXCEPTION 'invalid SMS connection' USING ERRCODE = '22023';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = p_tenant_id) THEN
    RAISE EXCEPTION 'school not found' USING ERRCODE = 'P0002';
  END IF;

  SELECT c.provider INTO v_previous FROM public.sms_connections c WHERE c.tenant_id = p_tenant_id AND c.disconnected_at IS NULL FOR UPDATE;

  INSERT INTO public.sms_connections AS c
    (tenant_id, provider, sender_id, api_key_enc, account_id_enc, created_by, updated_by)
  VALUES (p_tenant_id, p_provider, p_sender_id, p_api_key_enc, p_account_id_enc, v_actor, v_actor)
  ON CONFLICT (tenant_id) DO UPDATE SET
    provider = EXCLUDED.provider,
    sender_id = EXCLUDED.sender_id,
    api_key_enc = EXCLUDED.api_key_enc,
    account_id_enc = EXCLUDED.account_id_enc,
    verified_at = NULL,
    last_test_outcome = NULL,
    last_tested_at = NULL,
    disconnected_at = NULL,
    disconnected_by = NULL,
    updated_by = EXCLUDED.updated_by,
    updated_at = now()
  RETURNING to_char(c.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') INTO v_version;

  INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail)
  VALUES (v_actor, NULL, 'platform.sms.connection_saved',
          jsonb_build_object('tenantId', p_tenant_id, 'provider', p_provider, 'senderId', p_sender_id, 'previousProvider', v_previous));
  RETURN v_version;
END
$$;
REVOKE ALL ON FUNCTION public.platform_sms_connection_save(uuid, text, text, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_sms_connection_save(uuid, text, text, text, text) TO figbloom_app;

-- Record what "Test connection" saw. False, and nothing written, unless the row is still connected and still at `p_version` (the version the
-- test started from): a save or a disconnect while the provider was being asked makes the answer stale. `ok` proves the keys (verified_at),
-- `rejected` withdraws the proof, `unreachable` proves nothing either way. It does NOT change updated_at, so the version stays.
CREATE FUNCTION public.platform_sms_connection_tested(p_tenant_id uuid, p_version text, p_outcome text)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor uuid := public.app_current_user_id();
  v_provider text;
  v_current text;
BEGIN
  IF v_actor IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.platform_roles pr WHERE pr.user_id = v_actor AND pr.role = 'super_admin'
  ) THEN
    RAISE EXCEPTION 'super administrator required' USING ERRCODE = '42501';
  END IF;
  IF p_outcome IS NULL OR p_outcome NOT IN ('ok', 'rejected', 'unreachable') THEN
    RAISE EXCEPTION 'invalid test outcome' USING ERRCODE = '22023';
  END IF;

  SELECT c.provider, to_char(c.updated_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US') INTO v_provider, v_current
    FROM public.sms_connections c
   WHERE c.tenant_id = p_tenant_id AND c.disconnected_at IS NULL
     FOR UPDATE;
  IF v_provider IS NULL OR p_version IS NULL OR v_current <> p_version THEN
    RETURN false;
  END IF;

  UPDATE public.sms_connections
     SET last_test_outcome = p_outcome,
         last_tested_at = now(),
         verified_at = CASE WHEN p_outcome = 'ok' THEN now() WHEN p_outcome = 'rejected' THEN NULL ELSE verified_at END
   WHERE tenant_id = p_tenant_id;

  INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail)
  VALUES (v_actor, NULL, 'platform.sms.connection_tested',
          jsonb_build_object('tenantId', p_tenant_id, 'provider', v_provider, 'outcome', p_outcome));
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION public.platform_sms_connection_tested(uuid, text, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_sms_connection_tested(uuid, text, text) TO figbloom_app;

-- Disconnect: the two secrets are erased and the row stays for the audit trail. False when the school has no connected account.
CREATE FUNCTION public.platform_sms_connection_disconnect(p_tenant_id uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor uuid := public.app_current_user_id();
  v_provider text;
BEGIN
  IF v_actor IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.platform_roles pr WHERE pr.user_id = v_actor AND pr.role = 'super_admin'
  ) THEN
    RAISE EXCEPTION 'super administrator required' USING ERRCODE = '42501';
  END IF;

  SELECT c.provider INTO v_provider FROM public.sms_connections c WHERE c.tenant_id = p_tenant_id AND c.disconnected_at IS NULL FOR UPDATE;
  IF v_provider IS NULL THEN
    RETURN false;
  END IF;

  UPDATE public.sms_connections
     SET api_key_enc = NULL, account_id_enc = NULL, verified_at = NULL,
         disconnected_at = now(), disconnected_by = v_actor, updated_by = v_actor, updated_at = now()
   WHERE tenant_id = p_tenant_id;

  INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail)
  VALUES (v_actor, NULL, 'platform.sms.connection_disconnected',
          jsonb_build_object('tenantId', p_tenant_id, 'provider', v_provider));
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION public.platform_sms_connection_disconnect(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_sms_connection_disconnect(uuid) TO figbloom_app;

-- For the platform SMS page: the connected accounts among the schools on one page (at most 201 ids), with this month's use of the school's
-- own account (segments queued or sent, Africa/Nairobi month). No key and no ciphertext.
CREATE FUNCTION public.platform_sms_connections(p_tenant_ids uuid[])
RETURNS TABLE (tenant_id uuid, provider text, sender_id text, verified boolean, last_test_outcome text, used_this_month integer)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor uuid := public.app_current_user_id();
  v_month_start timestamptz := date_trunc('month', now() AT TIME ZONE 'Africa/Nairobi') AT TIME ZONE 'Africa/Nairobi';
BEGIN
  IF v_actor IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.platform_roles pr WHERE pr.user_id = v_actor AND pr.role = 'super_admin'
  ) THEN
    RAISE EXCEPTION 'super administrator required' USING ERRCODE = '42501';
  END IF;
  IF p_tenant_ids IS NULL OR cardinality(p_tenant_ids) > 201 THEN
    RAISE EXCEPTION 'too many schools' USING ERRCODE = '22023';
  END IF;

  RETURN QUERY
    SELECT c.tenant_id, c.provider, c.sender_id, (c.verified_at IS NOT NULL), c.last_test_outcome,
           COALESCE((SELECT sum(m.segments)::integer FROM public.sms_messages m
                      WHERE m.tenant_id = c.tenant_id AND m.account = 'school' AND m.status IN ('queued', 'sent')
                        AND m.created_at >= v_month_start), 0)
      FROM public.sms_connections c
     WHERE c.tenant_id = ANY (p_tenant_ids) AND c.disconnected_at IS NULL;
END
$$;
REVOKE ALL ON FUNCTION public.platform_sms_connections(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_sms_connections(uuid[]) TO figbloom_app;

-- ---------------------------------------------------------------------------------------------------
-- 4. platform_sms_overview: same arguments, same columns; used_this_month counts only Figbloom's account (what Figbloom bills)
CREATE OR REPLACE FUNCTION public.platform_sms_overview(p_before_id uuid, p_limit integer)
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
                      WHERE m.tenant_id = t.id AND m.account = 'figbloom' AND m.status IN ('queued', 'sent') AND m.created_at >= v_month_start), 0)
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
