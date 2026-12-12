-- Forward-only. Migrations 001-142 are not edited. A teacher starts a chat with the parent of a learner they teach
-- (owner decision of 4 Dec 2026, answering open decision 4 of docs/TEACHER-READS.md; docs/CHAT-CONTACTS.md).
--
-- `may_talk` (110) already lets a teacher and a parent talk: the teacher is a class teacher, or holds an active teaching
-- assignment, of an active class of the current academic year that the parent's child is an active member of. What was missing is
-- a read that tells the teacher WHO those parents are: the parent's login is a row of `guardian_accounts`, which only the owner
-- can read (073, 099), and a guardian record carries no account id (FIG-1614).
--
-- This function is that rule, read for ONE caller (the teacher): the parent accounts `may_talk(teacher, parent)` would allow, and
-- nothing else. Every condition below is the one `may_talk` (110) applies, in the same words:
--   * the caller has a live `teacher` membership in this school and a linked, active, not archived staff record;
--   * the parent has a live `parent` membership, an active account and a live `guardian_accounts` link;
--   * the guardian record is active and not archived, the guardian-learner link is not archived, the learner is active and not archived;
--   * the learner is an active member of an active, not archived class whose academic year (on the membership) is the current one;
--   * the class's teacher is the caller's staff record, or an ACTIVE teaching assignment of the caller's staff record is for that class.
--
-- What it returns: one row per parent account, with the parent's name and a short reason that names the learner(s) of the CALLER's
-- classes and the class(es) that connect them ("Parent of Amina Ochieng (Form 1 East)"; at most three are named, then "and N more").
-- A child of the same parent in a class the caller does not teach is never named. No e-mail, phone, address or login id. It takes no
-- argument: the school and the caller are the ones the server set for the transaction (the route checks `resource.teaching.read`), so
-- nobody can ask about another teacher; it refuses to run without them (42501). It writes nothing.
--
-- No table, column, grant or policy changes. The existing `may_talk` is not touched: starting a chat and every message still check it.

CREATE FUNCTION public.teacher_chat_parents()
RETURNS TABLE (parent_user_id uuid, parent_full_name text, reason text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := public.app_current_tenant_id();
  v_user uuid := public.app_current_user_id();
BEGIN
  IF v_tenant IS NULL OR v_user IS NULL THEN
    RAISE EXCEPTION 'a school and a signed-in person are required' USING ERRCODE = '42501';
  END IF;

  -- may_talk's teacher side: a live teacher membership. Anyone else (administrator, office staff, driver, parent, learner) has no list.
  IF NOT EXISTS (
    SELECT 1
      FROM public.school_memberships m
     WHERE m.tenant_id = v_tenant AND m.user_id = v_user AND m.archived_at IS NULL AND m.role::text = 'teacher'
  ) THEN
    RETURN;
  END IF;

  RETURN QUERY
  WITH pairs AS (
    SELECT DISTINCT ga.user_id AS p_user, pu.full_name AS p_name, le.id AS l_id, le.full_name AS l_name, c.id AS c_id, c.name AS c_name
      FROM public.guardian_accounts ga
      JOIN public.users pu ON pu.id = ga.user_id AND pu.status = 'active'
      JOIN public.school_memberships pm
        ON pm.tenant_id = v_tenant AND pm.user_id = ga.user_id AND pm.archived_at IS NULL AND pm.role::text = 'parent'
      JOIN public.guardians g
        ON g.id = ga.guardian_id AND g.tenant_id = ga.tenant_id AND g.active IS TRUE AND g.archived_at IS NULL
      JOIN public.guardian_links gl
        ON gl.guardian_id = ga.guardian_id AND gl.tenant_id = ga.tenant_id AND gl.archived_at IS NULL
      JOIN public.learners le
        ON le.id = gl.learner_id AND le.tenant_id = gl.tenant_id AND le.active IS TRUE AND le.archived_at IS NULL
      JOIN public.class_memberships cm
        ON cm.tenant_id = v_tenant AND cm.learner_id = le.id AND cm.active IS TRUE AND cm.archived_at IS NULL
      JOIN public.classes c
        ON c.tenant_id = v_tenant AND c.id = cm.class_id AND c.active IS TRUE AND c.archived_at IS NULL
      JOIN public.academic_years y ON y.tenant_id = v_tenant AND y.id = cm.academic_year_id AND y.is_current IS TRUE
      JOIN public.staff_members sm
        ON sm.tenant_id = v_tenant AND sm.user_id = v_user AND sm.active IS TRUE AND sm.archived_at IS NULL
     WHERE ga.tenant_id = v_tenant AND ga.revoked_at IS NULL
       AND (c.class_teacher_staff_id = sm.id
            OR EXISTS (SELECT 1 FROM public.teaching_assignments ta
                        WHERE ta.tenant_id = v_tenant AND ta.class_id = c.id AND ta.staff_member_id = sm.id AND ta.active IS TRUE))
  )
  SELECT p.p_user,
         p.p_name,
         'Parent of ' ||
           array_to_string((array_agg(p.l_name || ' (' || p.c_name || ')' ORDER BY lower(p.l_name), p.l_id, p.c_id))[1:3], ', ') ||
           CASE WHEN count(*) > 3 THEN ' and ' || (count(*) - 3)::text || ' more' ELSE '' END
    FROM pairs p
   GROUP BY p.p_user, p.p_name;
END;
$$;
REVOKE ALL ON FUNCTION public.teacher_chat_parents() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.teacher_chat_parents() TO figbloom_app;
