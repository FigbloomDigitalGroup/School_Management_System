-- 149: tell the family when a class is promoted (docs/CLASS-PROMOTION.md, "Family notices"). Forward-only; 001-148 untouched.
--
-- The Supabase Promote screen tells every guardian of a learner, and the learner's own login, what happened to the learner
-- (moved up, repeating, graduated, left). The API promotion call (POST /classes/{classId}/promotion) now does the same when the
-- caller asks (`notify_families`), in the SAME transaction as the promotion. guardian_accounts and learner_accounts are owner-only
-- (073, 110), so the runtime role cannot read which accounts belong to a learner. This one narrow definer function answers exactly
-- one question: which accounts must be told about THESE learners of the class I am promoting in THIS transaction.
--
-- It returns nothing unless every one of these holds, decided inside the database so no route can widen it by mistake:
--   * there is a school and a signed-in account in the request (app_current_tenant_id, app_current_user_id), the class is this
--     school's, and at most 500 learners are asked about (the promotion call's own limit);
--   * each learner is this school's and was PROMOTED OUT OF THAT CLASS IN THIS VERY TRANSACTION, which is what makes it "whom do I
--     tell about the promotion I just wrote" and never "who are this learner's guardians". Postgres now() is the transaction's start
--     time, so a row stamped now() was written by the transaction that is asking, and by no other. Concretely:
--       - the learner's membership in the class was ended now (class_memberships.active = false, archived_at = now()); AND
--       - EITHER the learner was taken off the roll now with a reason recorded (active = false, archived_at = now(),
--         departure_reason NOT NULL: only the promotion call writes a reason, `POST /learners/{id}/archive` records none, so an
--         ordinary archive cannot be used here);
--         OR the learner was moved now: an ACTIVE membership of the learner in ANOTHER class of a LATER academic year than the
--         class's, created now (created_at = now()) and recorded as created by the caller (created_by = the signed-in account).
--     A learner who merely stayed in the class, a learner promoted in an earlier transaction, another school's learner and an
--     unknown id answer nothing. (A learner taken off the roll records no "by whom": the transaction is the bound, and a
--     transaction has one signed-in account.)
-- and then returns only (learner id, opaque account id) pairs, no name and no contact data, for accounts that are live by the rule
-- of family_my_children() and student_my_learner() EXCEPT that the learner need not be active (a leaver is archived by the very
-- call that is being announced):
--   * a parent: a live account link (not revoked), an active user, a parent membership of this school that is not archived, an
--     active guardian record, a live guardian-learner link, a school that is not suspended;
--   * the learner's own login: a live learner account (not revoked), an active user, a student membership of this school that is
--     not archived, a school that is not suspended.
-- A person who cannot sign in to read the notice is never told. A learner nobody can reach answers no rows (not an error).
--
-- No table, column, grant or policy change. The notices themselves are ordinary rows of communications_announcements (audience
-- {"kind":"user"}, channel in_app), which the runtime role already inserts and which the family and student inboxes already show.

CREATE FUNCTION public.class_promotion_notice_users(p_class uuid, p_learner_ids uuid[])
RETURNS TABLE (learner_id uuid, user_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := public.app_current_tenant_id();
  v_actor  uuid := public.app_current_user_id();
  v_year_start date;
BEGIN
  IF v_tenant IS NULL OR v_actor IS NULL THEN
    RAISE EXCEPTION 'class_promotion_notice_users requires an authenticated school context' USING ERRCODE = '42501';
  END IF;
  IF p_class IS NULL OR p_learner_ids IS NULL OR cardinality(p_learner_ids) = 0 THEN RETURN; END IF;
  IF cardinality(p_learner_ids) > 500 THEN
    RAISE EXCEPTION 'at most 500 learners can be asked about' USING ERRCODE = '22023';
  END IF;

  SELECT y.starts_on INTO v_year_start
    FROM public.classes c
    JOIN public.academic_years y ON y.tenant_id = c.tenant_id AND y.id = c.academic_year_id
   WHERE c.tenant_id = v_tenant AND c.id = p_class;
  IF NOT FOUND THEN RETURN; END IF;

  RETURN QUERY
    WITH promoted AS (
      SELECT le.id AS learner_id
        FROM public.learners le
       WHERE le.tenant_id = v_tenant
         AND le.id = ANY (p_learner_ids)
         -- this learner's membership in the class was ended by this transaction
         AND EXISTS (SELECT 1 FROM public.class_memberships e
                      WHERE e.tenant_id = v_tenant AND e.learner_id = le.id AND e.class_id = p_class
                        AND e.active = false AND e.archived_at = now())
         AND (
              -- taken off the roll by this transaction, with the reason the promotion call records
              (le.active = false AND le.archived_at = now() AND le.departure_reason IS NOT NULL)
              OR
              -- moved by this transaction, by the caller, into a class of a later academic year
              (le.active = true AND EXISTS (
                 SELECT 1
                   FROM public.class_memberships n
                   JOIN public.classes nc ON nc.tenant_id = n.tenant_id AND nc.id = n.class_id
                   JOIN public.academic_years ny ON ny.tenant_id = nc.tenant_id AND ny.id = nc.academic_year_id
                  WHERE n.tenant_id = v_tenant AND n.learner_id = le.id AND n.class_id <> p_class
                    AND n.active = true AND n.created_at = now() AND n.created_by = v_actor
                    AND ny.starts_on > v_year_start))
         )
    )
    SELECT DISTINCT r.learner_id, r.user_id
      FROM (
        SELECT p.learner_id, ga.user_id
          FROM promoted p
          JOIN public.guardian_links gl ON gl.tenant_id = v_tenant AND gl.learner_id = p.learner_id AND gl.archived_at IS NULL
          JOIN public.guardians g ON g.id = gl.guardian_id AND g.tenant_id = gl.tenant_id AND g.active IS TRUE AND g.archived_at IS NULL
          JOIN public.guardian_accounts ga ON ga.guardian_id = gl.guardian_id AND ga.tenant_id = gl.tenant_id AND ga.revoked_at IS NULL
          JOIN public.users u ON u.id = ga.user_id AND u.status = 'active'
          JOIN public.tenants t ON t.id = ga.tenant_id AND t.status <> 'suspended'
          JOIN public.school_memberships m
            ON m.user_id = ga.user_id AND m.tenant_id = ga.tenant_id AND m.archived_at IS NULL AND m.role::text = 'parent'
        UNION ALL
        SELECT p.learner_id, la.user_id
          FROM promoted p
          JOIN public.learner_accounts la ON la.tenant_id = v_tenant AND la.learner_id = p.learner_id AND la.revoked_at IS NULL
          JOIN public.users u ON u.id = la.user_id AND u.status = 'active'
          JOIN public.tenants t ON t.id = la.tenant_id AND t.status <> 'suspended'
          JOIN public.school_memberships m
            ON m.user_id = la.user_id AND m.tenant_id = la.tenant_id AND m.archived_at IS NULL AND m.role::text = 'student'
      ) r;
END;
$$;
REVOKE ALL ON FUNCTION public.class_promotion_notice_users(uuid, uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.class_promotion_notice_users(uuid, uuid[]) TO figbloom_app;
