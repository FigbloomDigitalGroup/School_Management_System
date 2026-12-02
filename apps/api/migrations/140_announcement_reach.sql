-- Forward-only. Migrations 001-139 are not edited. Announcement reach (W2.18, docs/ANNOUNCEMENT-REACH.md).
--
-- The composer asks "how many people does this reach?" before it sends. On the API the answer is a function of who the server shows an
-- announcement to: `communications_audience_reaches` (048, last redefined in 110) decides that for ONE signed-in person. This function
-- is that same rule counted for the whole school, so the number the composer shows is the number of accounts that would see it.
--
--   * roles:       accounts with a live membership, by role, and in all ("everyone" and "role" audiences).
--   * classes:     for each active class: the parent accounts, the learner accounts and the staff accounts a `class` audience reaches.
--   * form_levels: the same for each `form_level` audience (the server matches on the form level number only, in the current
--                  academic year for parents and learners).
--
-- Why a definer function: the parent and learner accounts live in `guardian_accounts` and `learner_accounts`, which only the owner can
-- read (099, 110), exactly as for `family_my_children()` and `student_my_learner()`. This function reads them the way those two do
-- (an active user, a live link, an active guardian and learner, a live membership of the right role), but for everyone at once and
-- ONLY to count: it returns numbers and ids of classes, never a person. It takes no argument; the school and the signed-in person are
-- the ones the server set for the transaction, and it refuses to run without them. The route checks `resource.announcement.write`.
--
-- No table, column, grant or policy changes.

CREATE FUNCTION public.communications_announcement_reach() RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := public.app_current_tenant_id();
BEGIN
  IF v_tenant IS NULL OR public.app_current_user_id() IS NULL THEN
    RAISE EXCEPTION 'a school and a signed-in person are required' USING ERRCODE = '42501';
  END IF;

  RETURN (
    WITH live_members AS (
      -- one row per account with a live membership at this school (the audience function's first step, plus an active user)
      SELECT m.user_id, m.role::text AS role
        FROM public.school_memberships m
        JOIN public.users u ON u.id = m.user_id AND u.status = 'active'
       WHERE m.tenant_id = v_tenant AND m.archived_at IS NULL
    ),
    cls AS (
      SELECT c.id, c.form_level, c.class_teacher_staff_id
        FROM public.classes c
       WHERE c.tenant_id = v_tenant AND c.active = true AND c.archived_at IS NULL
    ),
    mem AS (
      -- learners of this school who are active and on a class's roll
      SELECT cm.class_id, cm.learner_id, cm.academic_year_id
        FROM public.class_memberships cm
        JOIN cls ON cls.id = cm.class_id
        JOIN public.learners le
          ON le.id = cm.learner_id AND le.tenant_id = v_tenant AND le.active IS TRUE AND le.archived_at IS NULL
       WHERE cm.tenant_id = v_tenant AND cm.active = true AND cm.archived_at IS NULL
    ),
    par AS (
      -- family_my_children(), for every parent account at once
      SELECT mem.class_id, mem.academic_year_id, ga.user_id
        FROM mem
        JOIN public.guardian_links gl
          ON gl.tenant_id = v_tenant AND gl.learner_id = mem.learner_id AND gl.archived_at IS NULL
        JOIN public.guardians g
          ON g.id = gl.guardian_id AND g.tenant_id = v_tenant AND g.active IS TRUE AND g.archived_at IS NULL
        JOIN public.guardian_accounts ga
          ON ga.guardian_id = gl.guardian_id AND ga.tenant_id = v_tenant AND ga.revoked_at IS NULL
        JOIN live_members lm ON lm.user_id = ga.user_id AND lm.role = 'parent'
    ),
    stu AS (
      -- student_my_learner(), for every learner account at once
      SELECT mem.class_id, mem.academic_year_id, la.user_id
        FROM mem
        JOIN public.learner_accounts la
          ON la.learner_id = mem.learner_id AND la.tenant_id = v_tenant AND la.revoked_at IS NULL
        JOIN live_members lm ON lm.user_id = la.user_id AND lm.role = 'student'
    ),
    stf AS (
      -- the audience function's staff branch: a class teacher or a teacher assigned to the class
      SELECT cls.id AS class_id, cls.form_level, sm.user_id
        FROM cls
        JOIN public.staff_members sm
          ON sm.tenant_id = v_tenant AND sm.user_id IS NOT NULL AND sm.active = true AND sm.archived_at IS NULL
        JOIN live_members lm ON lm.user_id = sm.user_id AND lm.role NOT IN ('parent', 'student')
       WHERE cls.class_teacher_staff_id = sm.id
          OR EXISTS (
               SELECT 1 FROM public.teaching_assignments ta
                WHERE ta.tenant_id = v_tenant AND ta.class_id = cls.id AND ta.staff_member_id = sm.id AND ta.active = true)
    ),
    cur AS (
      SELECT y.id FROM public.academic_years y WHERE y.tenant_id = v_tenant AND y.is_current = true
    )
    SELECT jsonb_build_object(
      'everyone', (SELECT count(DISTINCT user_id)::int FROM live_members),
      'roles', (
        SELECT coalesce(jsonb_agg(jsonb_build_object('role', r.role, 'accounts', r.n) ORDER BY r.role), '[]'::jsonb)
          FROM (SELECT role, count(DISTINCT user_id)::int AS n FROM live_members GROUP BY role) r
      ),
      'classes', (
        SELECT coalesce(jsonb_agg(jsonb_build_object(
                 'class_id', cls.id,
                 'parents',  coalesce(p.n, 0),
                 'students', coalesce(s.n, 0),
                 'staff',    coalesce(f.n, 0)) ORDER BY cls.id), '[]'::jsonb)
          FROM cls
          LEFT JOIN (SELECT class_id, count(DISTINCT user_id)::int AS n FROM par GROUP BY class_id) p ON p.class_id = cls.id
          LEFT JOIN (SELECT class_id, count(DISTINCT user_id)::int AS n FROM stu GROUP BY class_id) s ON s.class_id = cls.id
          LEFT JOIN (SELECT class_id, count(DISTINCT user_id)::int AS n FROM stf GROUP BY class_id) f ON f.class_id = cls.id
      ),
      'form_levels', (
        SELECT coalesce(jsonb_agg(jsonb_build_object(
                 'form_level', fl.form_level,
                 'parents',  coalesce(p.n, 0),
                 'students', coalesce(s.n, 0),
                 'staff',    coalesce(f.n, 0)) ORDER BY fl.form_level), '[]'::jsonb)
          FROM (SELECT DISTINCT form_level FROM cls WHERE form_level IS NOT NULL) fl
          LEFT JOIN (
            SELECT cls.form_level, count(DISTINCT par.user_id)::int AS n
              FROM par JOIN cls ON cls.id = par.class_id JOIN cur ON cur.id = par.academic_year_id
             GROUP BY cls.form_level) p ON p.form_level = fl.form_level
          LEFT JOIN (
            SELECT cls.form_level, count(DISTINCT stu.user_id)::int AS n
              FROM stu JOIN cls ON cls.id = stu.class_id JOIN cur ON cur.id = stu.academic_year_id
             GROUP BY cls.form_level) s ON s.form_level = fl.form_level
          LEFT JOIN (SELECT form_level, count(DISTINCT user_id)::int AS n FROM stf GROUP BY form_level) f ON f.form_level = fl.form_level
      )
    )
  );
END
$$;
REVOKE ALL ON FUNCTION public.communications_announcement_reach() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.communications_announcement_reach() TO figbloom_app;
