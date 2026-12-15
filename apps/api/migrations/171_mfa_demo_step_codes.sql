-- Migration 171: a fixed two-step "step code" for DEMO logins only (apps/api/docs/MFA-DESIGN.md, "Demo step codes").
-- Forward-only: 088 is not edited (the migrator checksums every applied file); its function is replaced below.
--
-- Administrators, a group owner and anyone holding the Fees area are always asked for two-step sign-in (088). For a demo
-- school whose logins are meant to be shared, scanning a QR code into an authenticator app is the wrong ask. The operator
-- command `demo-logins` (DEMO_STEP_CODE=123456) can now give such an account one fixed six-digit code instead.
--
--   * mfa_demo_codes holds, per user, only a SHA-256 of (user id + code); never the code. It is owner-only, as
--     platform_incidents (121): forced row-level security whose only policy is for the table owner, and NO privilege for
--     figbloom_app or figbloom_worker. Nothing in the product can write it: only the operator command, which runs as the
--     database owner, and it refuses an account that reaches anything outside the one demo school (a platform role,
--     another school, an organization with other schools).
--   * auth_demo_step_code_ok(code) is the one way the API reads it. It answers only for the CALLER (app.user_id), so it
--     cannot be used to try codes against somebody else: true = the code matches, false = the account has a demo code and
--     this is not it, NULL = the account has none (the normal two-step rules apply, unchanged).
--   * auth_mfa_state() (088) is replaced with the same signature and the same three columns: `enrolled` is now also true
--     for an account that has a demo code, so the clients (which read `next` from GET /v1/auth/mfa/status) show the code
--     prompt instead of the authenticator-app set-up. `required` and `assured` are exactly as before.
--   * The code goes through the normal challenge route and its throttle (5 attempts at once, then one a minute, and ten
--     wrong in 15 minutes), is checked for the caller only, and a success is audited as auth.mfa.verified with
--     method "demo_code".

CREATE TABLE public.mfa_demo_codes (
  user_id    uuid PRIMARY KEY REFERENCES public.users (id) ON DELETE CASCADE,
  code_hash  text NOT NULL CHECK (code_hash ~ '^[0-9a-f]{64}$'),
  created_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE public.mfa_demo_codes ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.mfa_demo_codes FORCE ROW LEVEL SECURITY;
CREATE POLICY mfa_demo_codes_owner ON public.mfa_demo_codes FOR ALL TO PUBLIC
  USING (current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                          WHERE n.nspname = 'public' AND c.relname = 'mfa_demo_codes'))
  WITH CHECK (current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                               WHERE n.nspname = 'public' AND c.relname = 'mfa_demo_codes'));
REVOKE ALL ON public.mfa_demo_codes FROM PUBLIC, figbloom_app, figbloom_worker;

CREATE FUNCTION public.auth_demo_step_code_ok(p_code text) RETURNS boolean
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_user uuid := public.app_current_user_id();
BEGIN
  IF v_user IS NULL THEN
    RAISE EXCEPTION 'auth_demo_step_code_ok requires app.user_id' USING ERRCODE = '42501';
  END IF;
  -- NULL when the caller has no demo code (the subquery finds no row); otherwise whether this is it.
  RETURN (SELECT d.code_hash = encode(sha256(convert_to('figbloom-demo-step:' || v_user::text || ':' || COALESCE(p_code, ''), 'UTF8')), 'hex')
            FROM public.mfa_demo_codes d
           WHERE d.user_id = v_user);
END;
$$;

REVOKE ALL ON FUNCTION public.auth_demo_step_code_ok(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.auth_demo_step_code_ok(text) TO figbloom_app;

-- 088's function with ONE change: `enrolled` is also true for an account that has a demo code. Same signature, same
-- returned columns, same owner, search_path and grants (CREATE OR REPLACE keeps them).
CREATE OR REPLACE FUNCTION public.auth_mfa_state(p_session uuid, p_user uuid, p_extra_roles text[])
RETURNS TABLE (required boolean, assured boolean, enrolled boolean)
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT
    (   EXISTS (SELECT 1 FROM public.platform_roles r WHERE r.user_id = p_user)
     OR EXISTS (SELECT 1 FROM public.organization_memberships o WHERE o.user_id = p_user)
     OR EXISTS (SELECT 1 FROM public.school_memberships m
                 WHERE m.user_id = p_user AND m.archived_at IS NULL
                   AND (m.role = 'school_admin' OR m.role = ANY (COALESCE(p_extra_roles, ARRAY[]::text[]))))
     OR EXISTS (SELECT 1 FROM public.staff_area_grants g
                  JOIN public.school_memberships m ON m.user_id = g.user_id AND m.tenant_id = g.tenant_id AND m.archived_at IS NULL
                 WHERE g.user_id = p_user AND g.area = 'fees')
     OR EXISTS (SELECT 1 FROM public.school_role_assignments a
                  JOIN public.school_roles sr ON sr.id = a.role_id
                  JOIN public.school_memberships m ON m.user_id = a.user_id AND m.tenant_id = a.tenant_id AND m.archived_at IS NULL
                 WHERE a.user_id = p_user AND 'fees' = ANY (sr.areas))
    ) AS required,
    EXISTS (SELECT 1 FROM public.sessions s
             WHERE s.id = p_session AND s.user_id = p_user AND s.revoked_at IS NULL AND s.mfa_verified_at IS NOT NULL) AS assured,
    (   EXISTS (SELECT 1 FROM public.mfa_factors f
                 WHERE f.user_id = p_user AND f.disabled_at IS NULL AND f.verified_at IS NOT NULL)
     OR EXISTS (SELECT 1 FROM public.mfa_demo_codes c WHERE c.user_id = p_user)
    ) AS enrolled
$$;
