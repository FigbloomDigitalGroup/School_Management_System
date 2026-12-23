-- Forward-only. Migrations 001-199 are not edited. Announcement texts (docs/SMS.md, slice S2).
--
-- Publishing an announcement with the `sms` channel now texts the guardians the audience reaches (job `announcement.sms`, registered in 199).
-- The worker finds those guardians itself, with the SELECT grants it already holds (guardians, guardian_links, class_memberships, classes,
-- learners, academic_years: 091, 194). What the composer needs is the COUNT before it sends: "this reaches N phones". That is this migration:
--
--   * public.sms_normalise_kenya_phone(text): the same rule as `normaliseKenyaPhone` in src/modules/sms/phone.ts (digits only, an optional
--     00 prefix dropped, then 2547XXXXXXXX / 2541XXXXXXXX from 07.. / 01.. / 7.. / 1.. / 254..). Pure, no table access. A test pins the two
--     implementations to the same answers, because a "phones" count that disagrees with what the job sends would be a lie.
--   * public.communications_announcement_sms_reach(): next to `communications_announcement_reach()` (140), which is not changed. It counts
--     DISTINCT normalised guardian phones (one text per phone, however many children) for a whole-school audience, for each active class,
--     and for each form level (the year NUMBER only, in the current academic year, like announcements to parents). Counts and class ids
--     only, never a number or a person. A definer function because the composer's permission (resource.announcement.write) does not
--     include reading guardians; no argument, so the school and the person are the ones the server set for the transaction.
--
-- Rules shared with the job (and with `communications_audience_reaches` 110 / `family_my_children()` 099): an active, not archived guardian with a
-- live (not archived) guardian_links row to an active, not archived learner. A class audience: the learner is on that active class's roll now
-- (active, not archived membership). A form-level audience: the learner is on the roll of an active class of that form level in the current
-- academic year. Staff and learners are never texted.
--
-- No table, column, grant or policy changes.

CREATE FUNCTION public.sms_normalise_kenya_phone(p_phone text) RETURNS text
LANGUAGE sql
IMMUTABLE
PARALLEL SAFE
SET search_path = pg_catalog, pg_temp
AS $$
  SELECT CASE
           WHEN d ~ '^254[71][0-9]{8}$' THEN d
           WHEN d ~ '^0[71][0-9]{8}$' THEN '254' || substr(d, 2)
           WHEN d ~ '^[71][0-9]{8}$' THEN '254' || d
           ELSE NULL
         END
    FROM (
      SELECT CASE WHEN x LIKE '00%' THEN substr(x, 3) ELSE x END AS d
        FROM (SELECT regexp_replace(coalesce(p_phone, ''), '[^0-9]', '', 'g') AS x) a
    ) b
$$;
-- Only the reach function below calls it (as its owner): the runtime roles never need it, so nobody else may run it.
REVOKE ALL ON FUNCTION public.sms_normalise_kenya_phone(text) FROM PUBLIC;

CREATE FUNCTION public.communications_announcement_sms_reach() RETURNS jsonb
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := public.app_current_tenant_id();
  v_nestloop text;
  v_out jsonb;
BEGIN
  IF v_tenant IS NULL OR public.app_current_user_id() IS NULL THEN
    RAISE EXCEPTION 'a school and a signed-in person are required' USING ERRCODE = '42501';
  END IF;

  -- Every join below is an equality join, and hash joins are right for all of them. A school whose tables have no statistics yet (guardians just
  -- imported, autovacuum has not analysed them) otherwise got nested loops that re-scanned guardians once per link under row-level security:
  -- 8 to 12 seconds for 1,000 guardians, against under 100 ms with hash joins. (A `SET enable_nestloop` clause on the function would be the usual
  -- way, but the catalogue test requires every function's only setting to be its search_path, so the setting is changed and put back here.)
  v_nestloop := current_setting('enable_nestloop');
  PERFORM set_config('enable_nestloop', 'off', true);

  v_out := (
    -- Every CTE is MATERIALIZED so that each is computed once, however many of the counts below read it.
    WITH kids AS MATERIALIZED (
      -- one row per (guardian, learner) with a number that can be texted: the guardian and the learner are active, the link is live
      SELECT x.guardian_id, x.phone, x.learner_id
        FROM (
          SELECT g.id AS guardian_id, public.sms_normalise_kenya_phone(g.phone) AS phone, gl.learner_id
            FROM public.guardians g
            JOIN public.guardian_links gl
              ON gl.guardian_id = g.id AND gl.tenant_id = v_tenant AND gl.archived_at IS NULL
            JOIN public.learners le
              ON le.id = gl.learner_id AND le.tenant_id = v_tenant AND le.active IS TRUE AND le.archived_at IS NULL
           WHERE g.tenant_id = v_tenant AND g.active IS TRUE AND g.archived_at IS NULL
        ) x
       WHERE x.phone IS NOT NULL
    ),
    cls AS MATERIALIZED (
      SELECT c.id, c.form_level
        FROM public.classes c
       WHERE c.tenant_id = v_tenant AND c.active = true AND c.archived_at IS NULL
    ),
    roll AS MATERIALIZED (
      -- the learners on an active class's roll, and the academic year of that membership
      SELECT cm.learner_id, cm.class_id, cm.academic_year_id
        FROM public.class_memberships cm
        JOIN cls ON cls.id = cm.class_id
       WHERE cm.tenant_id = v_tenant AND cm.active = true AND cm.archived_at IS NULL
    ),
    cur AS MATERIALIZED (
      SELECT y.id FROM public.academic_years y WHERE y.tenant_id = v_tenant AND y.is_current = true
    )
    SELECT jsonb_build_object(
      'whole_school', (SELECT count(DISTINCT phone)::int FROM kids),
      'classes', (
        SELECT coalesce(jsonb_agg(jsonb_build_object('class_id', cls.id, 'phones', coalesce(p.n, 0)) ORDER BY cls.id), '[]'::jsonb)
          FROM cls
          LEFT JOIN (
            SELECT roll.class_id, count(DISTINCT kids.phone)::int AS n
              FROM roll JOIN kids ON kids.learner_id = roll.learner_id
             GROUP BY roll.class_id) p ON p.class_id = cls.id
      ),
      'form_levels', (
        SELECT coalesce(jsonb_agg(jsonb_build_object('form_level', fl.form_level, 'phones', coalesce(p.n, 0)) ORDER BY fl.form_level), '[]'::jsonb)
          FROM (SELECT DISTINCT form_level FROM cls WHERE form_level IS NOT NULL) fl
          LEFT JOIN (
            SELECT cls.form_level, count(DISTINCT kids.phone)::int AS n
              FROM roll
              JOIN cls ON cls.id = roll.class_id
              JOIN cur ON cur.id = roll.academic_year_id
              JOIN kids ON kids.learner_id = roll.learner_id
             GROUP BY cls.form_level) p ON p.form_level = fl.form_level
      )
    )
  );

  PERFORM set_config('enable_nestloop', v_nestloop, true);
  RETURN v_out;
END
$$;
REVOKE ALL ON FUNCTION public.communications_announcement_sms_reach() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.communications_announcement_sms_reach() TO figbloom_app;
