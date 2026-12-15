-- Migration 172: Self-service account deletion/deactivation (FIG-1877, docs/DELETE-OWN-ACCOUNT.md).
-- Forward-only. Follows the migration 013 / 162 SECURITY DEFINER contract:
--   * figbloom_app holds no direct UPDATE/DELETE on users, sessions, account_tokens, or mfa_demo_codes.
--   * The caller is derived solely from p_session_id (joined to app_current_user_id() and active user status).
--   * Refuses the last active platform super_admin, org_admin, or school_admin before mutating anything.
--   * Scrubs personal login fields on users and revokes all access tokens, links, MFA factors, external identities,
--     device tokens, and active sessions while keeping school legal records (learners, attendance, marks, fees).

CREATE FUNCTION public.auth_delete_own_account(
  p_session_id uuid,
  p_reason text,
  p_ip inet
) RETURNS text
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor uuid := public.app_current_user_id();
  v_user uuid;
  v_tenant uuid;
BEGIN
  IF p_session_id IS NULL OR v_actor IS NULL THEN
    RETURN 'invalid_session';
  END IF;

  SELECT s.user_id, s.active_tenant_id
    INTO v_user, v_tenant
    FROM public.sessions s
    JOIN public.users u ON u.id = s.user_id
   WHERE s.id = p_session_id
     AND s.user_id = v_actor
     AND s.revoked_at IS NULL
     AND s.expires_at > now()
     AND u.status = 'active'
     FOR UPDATE OF u;
  IF NOT FOUND THEN
    RETURN 'invalid_session';
  END IF;

  -- Last-admin guards: serialize/verify before mutating any state.
  IF EXISTS (
    SELECT 1 FROM public.platform_roles pr
     WHERE pr.user_id = v_user AND pr.role = 'super_admin'
  ) AND NOT EXISTS (
    SELECT 1
      FROM public.platform_roles pr2
      JOIN public.users u2 ON u2.id = pr2.user_id
     WHERE pr2.role = 'super_admin'
       AND pr2.user_id <> v_user
       AND u2.status = 'active'
  ) THEN
    RETURN 'last_platform_admin';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.organization_memberships om
      JOIN public.organizations o ON o.id = om.organization_id
     WHERE om.user_id = v_user
       AND om.role = 'org_admin'
       AND o.status NOT IN ('rejected', 'suspended')
       AND NOT EXISTS (
         SELECT 1
           FROM public.organization_memberships om2
           JOIN public.users u2 ON u2.id = om2.user_id
          WHERE om2.organization_id = om.organization_id
            AND om2.role = 'org_admin'
            AND om2.user_id <> v_user
            AND u2.status = 'active'
       )
  ) THEN
    RETURN 'last_org_admin';
  END IF;

  IF EXISTS (
    SELECT 1
      FROM public.school_memberships sm
      JOIN public.tenants t ON t.id = sm.tenant_id
     WHERE sm.user_id = v_user
       AND sm.role = 'school_admin'
       AND sm.archived_at IS NULL
       AND t.status <> 'suspended'
       AND NOT EXISTS (
         SELECT 1
           FROM public.school_memberships sm2
           JOIN public.users u2 ON u2.id = sm2.user_id
          WHERE sm2.tenant_id = sm.tenant_id
            AND sm2.role = 'school_admin'
            AND sm2.archived_at IS NULL
            AND sm2.user_id <> v_user
            AND u2.status = 'active'
       )
  ) THEN
    RETURN 'last_school_admin';
  END IF;

  -- Scrub identity PII and disable login on users (triggers on users.status also revoke delegations/grants).
  UPDATE public.users u
     SET status = 'disabled',
         full_name = 'Deleted account',
         email = NULL,
         phone = NULL,
         second_phone = NULL,
         avatar_object_id = NULL,
         password_hash = '!',
         must_change_password = false,
         updated_at = now()
   WHERE u.id = v_user;

  -- Revoke guardian/learner login links before archiving memberships so *_revoke_chk constraints record the reason.
  UPDATE public.guardian_accounts ga
     SET revoked_at = now(),
         revoked_by = v_user,
         revoke_reason = 'user_deleted_account'
   WHERE ga.user_id = v_user
     AND ga.revoked_at IS NULL;

  UPDATE public.learner_accounts la
     SET revoked_at = now(),
         revoked_by = v_user,
         revoke_reason = 'user_deleted_account'
   WHERE la.user_id = v_user
     AND la.revoked_at IS NULL;

  UPDATE public.school_memberships sm
     SET archived_at = now()
   WHERE sm.user_id = v_user
     AND sm.archived_at IS NULL;

  DELETE FROM public.organization_memberships om
   WHERE om.user_id = v_user;

  DELETE FROM public.platform_roles pr
   WHERE pr.user_id = v_user;

  UPDATE public.account_tokens atok
     SET revoked_at = now()
   WHERE atok.user_id = v_user
     AND atok.used_at IS NULL
     AND atok.revoked_at IS NULL;

  UPDATE public.mfa_factors mf
     SET disabled_at = now()
   WHERE mf.user_id = v_user
     AND mf.disabled_at IS NULL;

  UPDATE public.mfa_recovery_codes mrc
     SET used_at = now()
   WHERE mrc.user_id = v_user
     AND mrc.used_at IS NULL;

  DELETE FROM public.mfa_demo_codes mdc
   WHERE mdc.user_id = v_user;

  DELETE FROM public.external_identities ei
   WHERE ei.user_id = v_user;

  DELETE FROM public.device_tokens dt
   WHERE dt.user_id = v_user;

  UPDATE public.sessions s
     SET revoked_at = now()
   WHERE s.user_id = v_user
     AND s.revoked_at IS NULL;

  INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail, ip)
  VALUES (
    v_user,
    v_tenant,
    'auth.account.deleted',
    jsonb_build_object('reason_provided', p_reason IS NOT NULL AND btrim(p_reason) <> ''),
    p_ip
  );

  RETURN 'deleted';
END
$$;

REVOKE ALL ON FUNCTION public.auth_delete_own_account(uuid, text, inet) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_delete_own_account(uuid, text, inet) TO figbloom_app;
