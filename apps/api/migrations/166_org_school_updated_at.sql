-- Last-updated timestamp on the organisation school list (Org.schoolUpdated). Forward-only.
--
-- GET /v1/org/schools runs on the identity path with no school context, and school_profiles (where updated_at lives,
-- migration 016) is tenant-scoped with forced row-level security, so an organisation administrator cannot read it
-- directly. This adds one narrow SECURITY DEFINER reader matching org_school_kinds(uuid[]) (migration 133):
--
--   * The actor is app_current_user_id(), set by the API from the verified session; no actor argument.
--   * Only schools whose organisation is active and in which the actor is an org_admin are answered.
--   * Returns tenant_id and COALESCE(sp.updated_at, t.created_at) only — no contact, county, logo or other columns.
--   * At most 500 ids per call.
CREATE FUNCTION public.org_school_updated_at(p_tenant_ids uuid[])
RETURNS TABLE (tenant_id uuid, updated_at timestamptz)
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
    SELECT t.id, COALESCE(sp.updated_at, t.created_at)
      FROM public.tenants t
      JOIN public.organizations o ON o.id = t.organization_id AND o.status = 'active'
      JOIN public.organization_memberships om
        ON om.organization_id = o.id AND om.user_id = v_actor AND om.role = 'org_admin'
      LEFT JOIN public.school_profiles sp ON sp.tenant_id = t.id
     WHERE t.id = ANY (p_tenant_ids);
END
$$;
REVOKE ALL ON FUNCTION public.org_school_updated_at(uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.org_school_updated_at(uuid[]) TO figbloom_app;
