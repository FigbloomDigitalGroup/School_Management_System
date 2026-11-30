-- W1.10a: the school's kind on the organisation school list (docs/ORG-CONSOLE.md). Forward-only.
--
-- GET /v1/org/schools runs on the identity path with no school context, and school_profiles (where institution_type lives,
-- migration 016) is tenant-scoped with forced row-level security, so an organisation administrator cannot read it. This
-- adds one narrow SECURITY DEFINER reader of exactly one column. No table, policy or table grant changes, and no
-- school-level power is given to an org admin (ORG-ADMIN-POLICY.md points 2 to 4).
--
--   * The actor is app_current_user_id(), set by the API from the verified session; there is no actor argument, so the
--     function cannot be asked about anyone else.
--   * Only schools whose organisation is active and in which the actor is an org_admin are answered (the same rule as
--     GET /v1/org/schools). A tenant id outside that set, or an unknown one, simply returns no row.
--   * Returns tenant_id and institution_type ('k12', 'higher_ed', or NULL when the school has no profile row or has not
--     set one). Nothing else from school_profiles (county, contact details, logo) is returned.
--   * At most 500 ids per call (the list pages at 200 at most), so it cannot be used to scan.
CREATE FUNCTION public.org_school_kinds(p_tenant_ids uuid[])
RETURNS TABLE (tenant_id uuid, institution_type text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor uuid := public.app_current_user_id();
BEGIN
  IF v_actor IS NULL THEN
    RAISE EXCEPTION 'not an administrator of an organization' USING ERRCODE = '42501';
  END IF;
  IF p_tenant_ids IS NULL OR cardinality(p_tenant_ids) > 500 THEN
    RAISE EXCEPTION 'p_tenant_ids needs between 0 and 500 ids' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT t.id, sp.institution_type
      FROM public.tenants t
      JOIN public.organizations o ON o.id = t.organization_id AND o.status = 'active'
      JOIN public.organization_memberships om
        ON om.organization_id = o.id AND om.user_id = v_actor AND om.role = 'org_admin'
      LEFT JOIN public.school_profiles sp ON sp.tenant_id = t.id
     WHERE t.id = ANY (p_tenant_ids);
END
$$;
REVOKE ALL ON FUNCTION public.org_school_kinds(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.org_school_kinds(uuid[]) TO figbloom_app;
