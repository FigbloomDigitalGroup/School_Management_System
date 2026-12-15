-- 175: the school's audit log shows the audit kinds of the FIG-1883 school operations (migrations 172-174). Forward-only; 001-174 untouched.
--
-- 106's function (re-created by 117), with one added block (marked "175"); everything else is as 117 wrote it. Same signature,
-- same returned columns, same grants. A kind this function does not name is never shown, so the nine kinds below were hidden
-- although test/fixtures/schoolAuditClassification.json records them as shown:
--   library.book.created, library.loan.issued, library.loan.returned   -> operations
--   boarding.house.created, boarding.allocation.created, boarding.allocation.vacated -> operations
--   learner.exeat.requested (and the exeat decision and status kinds)  -> operations
--   learner.nemis.updated                                              -> provisioning
--   school.retention_policy.updated                                    -> provisioning
-- finance.arrears.carried_forward is already shown under "financial" (the finance. rule). auth.account.deleted (172) stays hidden.

CREATE OR REPLACE FUNCTION public.school_audit_events(
  p_category text,
  p_since timestamptz,
  p_search text,
  p_before_at timestamptz,
  p_before_id uuid,
  p_limit integer
)
RETURNS TABLE (id uuid, occurred_at_text text, event_type text, category text, actor_user_id uuid, actor_name text)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant uuid := public.app_current_tenant_id();
  v_actor uuid := public.app_current_user_id();
  v_limit integer := least(greatest(coalesce(p_limit, 50), 1), 201);
  v_search text := lower(nullif(btrim(coalesce(p_search, '')), ''));
BEGIN
  -- The API checks the permission first; the database still needs a school and an account, and refuses without them.
  IF v_tenant IS NULL OR v_actor IS NULL THEN
    RAISE EXCEPTION 'no school or account in this request' USING ERRCODE = '42501';
  END IF;
  IF (p_before_at IS NULL) <> (p_before_id IS NULL) THEN
    RAISE EXCEPTION 'cursor needs both a time and an id' USING ERRCODE = '22023';
  END IF;
  IF p_category IS NOT NULL AND p_category NOT IN
     ('provisioning', 'access', 'academic', 'financial', 'health', 'transport', 'communication', 'operations') THEN
    RAISE EXCEPTION 'unknown category' USING ERRCODE = '22023';
  END IF;
  RETURN QUERY
    SELECT x.id,
           to_char(x.occurred_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
           x.event_type,
           x.cat,
           x.actor_user_id,
           u.full_name
      FROM (
        SELECT e.id, e.occurred_at, e.event_type, e.actor_user_id,
               CASE
                 -- two administrators' actions on an account belong to the log, though they are written under auth.
                 WHEN e.event_type IN ('auth.password.reset_issued', 'auth.mfa.admin_reset') THEN 'access'
                 -- never shown: sign-in and session events, refusals, read events, personal and internal ones
                 WHEN e.event_type ~ '^(auth|family|ai|notifications|identity)\.' THEN NULL
                 WHEN e.event_type ~ '[._](denied|viewed)$' THEN NULL
                 -- platform operators' notes on unmatched M-Pesa callbacks: not a school's own actions
                 WHEN e.event_type ~ '^finance\.unmatched\.' THEN NULL
                 WHEN e.event_type IN ('finance.mpesa.operator_inconclusive', 'communications.chat.started',
                                       'communications.notification_preferences.updated',
                                       'communications.device_token.reclaimed',
                                       'attendance.register.stale_ignored', 'import.learners.preview_expired',
                                       'rbac.org_delegation.legacy_inert', 'rbac.org_delegation.review_required') THEN NULL
                 WHEN e.event_type ~ '^storage\.' AND e.event_type <> 'storage.object.deleted' THEN NULL
                 -- shown, by category (the web console's eight)
                 WHEN e.event_type ~ '^(directory|import)\.' THEN 'provisioning'
                 WHEN e.event_type ~ '^academics\.(year|term|subject|class|teaching_assignment|membership)\.' THEN 'provisioning'
                 WHEN e.event_type ~ '^attendance\.settings\.' THEN 'provisioning'
                 WHEN e.event_type ~ '^rbac\.' THEN 'access'
                 -- invitations (staff and guardian), a member deactivated, a guardian link revoked: written by the database functions
                 WHEN e.event_type ~ '^(account|guardian)\.' THEN 'access'
                 -- 117: the "HR & Payroll" hand-off (opening HR, asking Figbloom for it) is an access event, as on Supabase
                 WHEN e.event_type ~ '^hr\.handoff\.' THEN 'access'
                 WHEN e.event_type ~ '^(academics|curriculum)\.' THEN 'academic'
                 WHEN e.event_type ~ '^reporting\.teacher_report\.' THEN 'academic'
                 WHEN e.event_type ~ '^finance\.' THEN 'financial'
                 WHEN e.event_type ~ '^(health|medication)\.' THEN 'health'
                 WHEN e.event_type ~ '^transport\.' THEN 'transport'
                 WHEN e.event_type ~ '^communications\.visit\.' THEN 'operations'
                 WHEN e.event_type ~ '^communications\.' OR e.event_type = 'admin.manual_notice' THEN 'communication'
                 WHEN e.event_type ~ '^(inventory|activities|attendance|hr|storage|reporting)\.' THEN 'operations'
                 -- 175: FIG-1883 school operations (library, boarding, exeats; NEMIS identifiers and the retention policy are set-up)
                 WHEN e.event_type ~ '^(library|boarding)\.' OR e.event_type ~ '^learner\.exeat\.' THEN 'operations'
                 WHEN e.event_type ~ '^learner\.nemis\.' OR e.event_type ~ '^school\.retention_policy\.' THEN 'provisioning'
                 ELSE NULL
               END AS cat
          FROM public.security_audit_events e
         WHERE e.tenant_id = v_tenant
           AND (p_since IS NULL OR e.occurred_at >= p_since)
           AND (p_before_at IS NULL
                OR e.occurred_at < p_before_at
                OR (e.occurred_at = p_before_at AND e.id > p_before_id))
      ) x
      LEFT JOIN public.users u ON u.id = x.actor_user_id
     WHERE x.cat IS NOT NULL
       AND (p_category IS NULL OR x.cat = p_category)
       AND (v_search IS NULL
            OR position(v_search IN lower(coalesce(u.full_name, ''))) > 0
            OR position(v_search IN replace(replace(x.event_type, '_', ' '), '.', ' ')) > 0)
     ORDER BY x.occurred_at DESC, x.id
     LIMIT v_limit;
END
$$;
REVOKE ALL ON FUNCTION public.school_audit_events(text, timestamptz, text, timestamptz, uuid, integer) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.school_audit_events(text, timestamptz, text, timestamptz, uuid, integer) TO figbloom_app;
