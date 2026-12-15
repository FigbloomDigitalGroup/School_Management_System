-- Organisation console: the school administrators of one school, for an organisation administrator.
-- GET /v1/org/organizations/{organizationId}/schools/{schoolId}/admins read school_memberships directly on the identity
-- path. That table has forced row-level security and the runtime role's only policies on it need either the caller's own
-- row or a school in the request (migration 009), so the read saw no rows and the list was always empty. Same fix as
-- platform_school_admins (114) and org_school_kinds (133): one narrow SECURITY DEFINER reader.
--
--   * The actor is app_current_user_id(), set by the API from the verified session; there is no actor argument.
--   * The actor must be an org_admin of p_organization_id and that organization must be active; the school must belong to
--     it. Anything else raises 42501 (the route maps it to 403), so another organization's school id learns nothing.
--   * Active school administrators only (archived_at IS NULL): membership id, since, user id, name, e-mail, status.
--     Nothing else about the person, and no school-level power is given (ORG-ADMIN-POLICY.md points 2 to 4).
--   * At most 200 rows.
-- Forward-only.
CREATE FUNCTION public.org_school_admins(p_organization_id uuid, p_school_id uuid)
RETURNS TABLE (membership_id uuid, since timestamptz, user_id uuid, full_name text, email text, status text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor uuid := public.app_current_user_id();
BEGIN
  IF v_actor IS NULL OR p_organization_id IS NULL OR p_school_id IS NULL OR NOT EXISTS (
    SELECT 1
      FROM public.organization_memberships om
      JOIN public.organizations o ON o.id = om.organization_id AND o.status = 'active'
     WHERE om.user_id = v_actor AND om.organization_id = p_organization_id AND om.role = 'org_admin'
  ) THEN
    RAISE EXCEPTION 'not an administrator of this organization' USING ERRCODE = '42501';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = p_school_id AND t.organization_id = p_organization_id) THEN
    RAISE EXCEPTION 'school does not belong to this organization' USING ERRCODE = '42501';
  END IF;
  RETURN QUERY
    SELECT sm.id, sm.created_at, u.id, u.full_name, u.email, u.status
      FROM public.school_memberships sm
      JOIN public.users u ON u.id = sm.user_id
     WHERE sm.tenant_id = p_school_id AND sm.role = 'school_admin' AND sm.archived_at IS NULL
     ORDER BY sm.created_at, sm.id
     LIMIT 200;
END
$$;
REVOKE ALL ON FUNCTION public.org_school_admins(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.org_school_admins(uuid, uuid) TO figbloom_app;
