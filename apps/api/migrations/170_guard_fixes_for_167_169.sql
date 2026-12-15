-- Migration 170: fixes found by the CI guard tests for migrations 167-169. Forward-only: 167 and 169 are
-- not edited (the migrator checksums every applied file), and nothing live on main is altered.

-- ---------------------------------------------------------------------------
-- 1. public_holidays: the UNIQUE constraint public_holidays_country_date_uidx (167) already keeps an index
--    on (country_code, holiday_date); the plain index created next to it is an identical twin. Drop the twin.
-- ---------------------------------------------------------------------------
DROP INDEX IF EXISTS public.public_holidays_country_date_idx;

-- ---------------------------------------------------------------------------
-- 2. Queue the member sync for a user who was just linked to Figbloom.
--    The sign-in callback runs on the identity plane (no tenant context), where the row security of
--    school_memberships and platform_school_links returns no rows, so the schools cannot be listed from
--    application code there. This narrow definer function lists them and queues one 'member' row per
--    linked school. It takes only the user id: the Cognito sub is read from the user's own active
--    external identity, never from the caller, so it cannot be used to queue a membership for a sub the
--    user does not hold.
-- ---------------------------------------------------------------------------
CREATE FUNCTION public.platform_member_enqueue_for_user(p_user_id uuid)
RETURNS integer
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_sub text;
  v_row record;
  v_count integer := 0;
BEGIN
  IF p_user_id IS NULL THEN
    RETURN 0;
  END IF;

  SELECT ei.subject
    INTO v_sub
    FROM public.external_identities ei
    JOIN public.users u ON u.id = ei.user_id
   WHERE ei.user_id = p_user_id
     AND ei.provider = 'figbloom_cognito'
     AND ei.status = 'active'
     AND u.status = 'active'
   LIMIT 1;

  IF v_sub IS NULL THEN
    RETURN 0;
  END IF;

  FOR v_row IN
    SELECT sm.tenant_id, sm.role
      FROM public.school_memberships sm
      JOIN public.platform_school_links l ON l.tenant_id = sm.tenant_id
     WHERE sm.user_id = p_user_id
       AND sm.archived_at IS NULL
       AND sm.role IN ('school_admin', 'teacher', 'staff')
  LOOP
    PERFORM public.platform_sync_enqueue(
      'member',
      NULL,
      v_row.tenant_id,
      jsonb_build_object(
        'user_id', p_user_id,
        'sub', v_sub,
        'status', 'active',
        'is_admin', v_row.role = 'school_admin'
      )
    );
    v_count := v_count + 1;
  END LOOP;

  RETURN v_count;
END
$$;

REVOKE ALL ON FUNCTION public.platform_member_enqueue_for_user(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_member_enqueue_for_user(uuid) TO figbloom_app;
