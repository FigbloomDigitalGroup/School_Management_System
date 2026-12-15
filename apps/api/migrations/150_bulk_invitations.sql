-- 150: bulk invitations and the "who has not signed in yet" read (docs/BULK-INVITATIONS.md).
-- Forward-only: four new functions, no existing object is changed or dropped.
--
-- Why this exists. At the cutover every person is invited again (Supabase passwords cannot move): staff, guardians with an
-- e-mail, and learners (office-made ST-NNNN logins). The single-person paths are one call each, and a Tx refuses SAVEPOINT, so
-- a route cannot make 25 invitations and report "this one was already invited" without the first expected refusal aborting the
-- whole transaction. These functions do the loop in the database, one subtransaction per person, and call the EXACT existing
-- functions for every rule (account_create_invitation, guardian_create_invitation, student_account_create), so each person
-- still gets their own invitation row, token hash and audit event as today. Nothing here adds a table, a column, a grant on a
-- table or a permission.
--
--   account_bulk_invite_staff(tenant, items, resend, expires)   DEFINER  school administrator / super administrator only
--   guardian_bulk_invite(tenant, items, resend, expires)        DEFINER  same
--   student_account_create_many(tenant, items)                  INVOKER  the office (the inner definer re-checks every item)
--   invitation_people(tenant, kind)                             DEFINER  the read behind "who has not signed in yet"
--
-- Token hashes and password hashes come from the API; the clear values are never in the database and never here.

-- ---------------------------------------------------------------------------------------------------------------------
-- Staff. items: [{"staff_id": uuid, "token_hash": hex}]. One row per item, in order (o_idx counts from 0).
-- o_outcome: created | already_invited | already_has_account | not_invited | refused | not_found
-- o_reason (refused only): administrator_role | no_email | invalid
-- o_email: the address to send to, ONLY for `created` (the route never returns it).
CREATE FUNCTION public.account_bulk_invite_staff(p_tenant uuid, p_items jsonb, p_resend boolean, p_expires_at timestamptz)
RETURNS TABLE (o_idx integer, o_outcome text, o_reason text, o_invitation_id uuid, o_email text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  it jsonb;
  v_idx integer := 0;
  s public.staff_members%ROWTYPE;
  v_email text;
  v_hash text;
  v_old public.account_tokens%ROWTYPE;
  v_has_old boolean;
  v_new uuid;
BEGIN
  IF NOT public.guardian_actor_may_manage(p_tenant) THEN
    RAISE EXCEPTION 'bulk invitations are sent by a school administrator in the school context' USING ERRCODE = '42501';
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) NOT BETWEEN 1 AND 100
     OR p_expires_at IS NULL OR p_expires_at <= now() OR p_expires_at > now() + interval '14 days' THEN
    RAISE EXCEPTION 'invalid bulk invitation parameters' USING ERRCODE = '22023';
  END IF;

  FOR it IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    o_idx := v_idx; v_idx := v_idx + 1;
    o_outcome := NULL; o_reason := NULL; o_invitation_id := NULL; o_email := NULL;
    v_hash := it ->> 'token_hash';

    SELECT * INTO s FROM public.staff_members x
     WHERE x.id = (it ->> 'staff_id')::uuid AND x.tenant_id = p_tenant AND x.archived_at IS NULL AND x.active;
    IF NOT FOUND THEN
      o_outcome := 'not_found'; RETURN NEXT; CONTINUE;
    END IF;
    IF s.classification = 'school_admin' THEN
      o_outcome := 'refused'; o_reason := 'administrator_role'; RETURN NEXT; CONTINUE;
    END IF;
    v_email := lower(btrim(coalesce(s.email, '')));
    IF v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' OR char_length(v_email) > 254 THEN
      o_outcome := 'refused'; o_reason := 'no_email'; RETURN NEXT; CONTINUE;
    END IF;
    -- already has an account in this school: linked to the record, or a live membership under this address
    IF s.user_id IS NOT NULL OR EXISTS (
         SELECT 1 FROM public.school_memberships m JOIN public.users u ON u.id = m.user_id
          WHERE m.tenant_id = p_tenant AND m.archived_at IS NULL AND lower(u.email) = v_email) THEN
      o_outcome := 'already_has_account'; RETURN NEXT; CONTINUE;
    END IF;

    -- the newest invitation that is still unused and not revoked (open, or past its time)
    SELECT * INTO v_old FROM public.account_tokens t
     WHERE t.tenant_id = p_tenant AND t.kind = 'invitation' AND lower(t.email) = v_email AND t.used_at IS NULL AND t.revoked_at IS NULL
     ORDER BY t.created_at DESC LIMIT 1 FOR UPDATE;
    v_has_old := FOUND;
    IF v_has_old AND v_old.expires_at > now() AND NOT p_resend THEN
      o_outcome := 'already_invited'; o_invitation_id := v_old.id; RETURN NEXT; CONTINUE;
    END IF;
    IF p_resend AND NOT v_has_old THEN
      o_outcome := 'not_invited'; RETURN NEXT; CONTINUE;
    END IF;

    BEGIN
      -- a re-send voids the old link first (its own audit event), in the same subtransaction as the new one
      IF p_resend AND v_old.expires_at > now() THEN
        PERFORM public.account_revoke_invitation(p_tenant, v_old.id);
      END IF;
      v_new := public.account_create_invitation(p_tenant, v_email, s.classification, s.full_name, v_hash, p_expires_at);
      o_outcome := 'created'; o_invitation_id := v_new; o_email := v_email;
    EXCEPTION
      WHEN unique_violation THEN
        o_outcome := 'already_invited'; o_invitation_id := NULL; o_email := NULL;
      WHEN invalid_parameter_value THEN
        o_outcome := 'refused'; o_reason := 'invalid'; o_invitation_id := NULL; o_email := NULL;
    END;
    RETURN NEXT;
  END LOOP;
END
$$;
REVOKE ALL ON FUNCTION public.account_bulk_invite_staff(uuid, jsonb, boolean, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.account_bulk_invite_staff(uuid, jsonb, boolean, timestamptz) TO figbloom_app;

-- ---------------------------------------------------------------------------------------------------------------------
-- Guardians (by e-mail only). items: [{"guardian_id": uuid, "learner_id": uuid or absent, "token_hash": hex}]. Without a
-- learner_id the guardian's earliest active relationship is used. A guardian record has ONE live login whatever the number of
-- children, so one invitation per guardian record is the whole job.
-- o_outcome: created | already_invited | already_has_account | not_invited | refused | not_found
-- o_reason (refused only): archived | no_email | no_relationship | invalid
CREATE FUNCTION public.guardian_bulk_invite(p_tenant uuid, p_items jsonb, p_resend boolean, p_expires_at timestamptz)
RETURNS TABLE (o_idx integer, o_outcome text, o_reason text, o_invitation_id uuid, o_email text)
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  it jsonb;
  v_idx integer := 0;
  g public.guardians%ROWTYPE;
  v_email text;
  v_hash text;
  v_learner uuid;
  v_open uuid;
  v_latest text;
  v_new uuid;
BEGIN
  IF NOT public.guardian_actor_may_manage(p_tenant) THEN
    RAISE EXCEPTION 'bulk invitations are sent by a school administrator in the school context' USING ERRCODE = '42501';
  END IF;
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) NOT BETWEEN 1 AND 100
     OR p_expires_at IS NULL OR p_expires_at <= now() OR p_expires_at > now() + interval '14 days' THEN
    RAISE EXCEPTION 'invalid bulk invitation parameters' USING ERRCODE = '22023';
  END IF;

  FOR it IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    o_idx := v_idx; v_idx := v_idx + 1;
    o_outcome := NULL; o_reason := NULL; o_invitation_id := NULL; o_email := NULL;
    v_hash := it ->> 'token_hash';

    -- the guardian row lock serialises two bulk runs over the same guardian, so the "already invited" check and the new
    -- invitation (which supersedes any open one) cannot interleave
    SELECT * INTO g FROM public.guardians x WHERE x.id = (it ->> 'guardian_id')::uuid AND x.tenant_id = p_tenant FOR UPDATE;
    IF NOT FOUND THEN
      o_outcome := 'not_found'; RETURN NEXT; CONTINUE;
    END IF;
    IF g.archived_at IS NOT NULL OR g.active IS NOT TRUE THEN
      o_outcome := 'refused'; o_reason := 'archived'; RETURN NEXT; CONTINUE;
    END IF;
    IF EXISTS (SELECT 1 FROM public.guardian_accounts a WHERE a.guardian_id = g.id AND a.revoked_at IS NULL) THEN
      o_outcome := 'already_has_account'; RETURN NEXT; CONTINUE;
    END IF;
    v_email := lower(btrim(coalesce(g.email, '')));
    IF v_email !~ '^[^@\s]+@[^@\s]+\.[^@\s]+$' OR char_length(v_email) > 254 THEN
      o_outcome := 'refused'; o_reason := 'no_email'; RETURN NEXT; CONTINUE;
    END IF;

    v_learner := nullif(it ->> 'learner_id', '')::uuid;
    IF v_learner IS NULL THEN
      SELECT l.learner_id INTO v_learner
        FROM public.guardian_links l JOIN public.learners le ON le.id = l.learner_id AND le.tenant_id = l.tenant_id
       WHERE l.guardian_id = g.id AND l.tenant_id = p_tenant AND l.archived_at IS NULL AND le.archived_at IS NULL
       ORDER BY l.created_at, l.learner_id LIMIT 1;
    END IF;
    IF v_learner IS NULL THEN
      o_outcome := 'refused'; o_reason := 'no_relationship'; RETURN NEXT; CONTINUE;
    END IF;

    SELECT i.id INTO v_open FROM public.guardian_invitations i
     WHERE i.guardian_id = g.id AND i.tenant_id = p_tenant AND i.status = 'pending' AND i.expires_at > now()
     ORDER BY i.created_at DESC LIMIT 1;
    IF v_open IS NOT NULL AND NOT p_resend THEN
      o_outcome := 'already_invited'; o_invitation_id := v_open; RETURN NEXT; CONTINUE;
    END IF;
    IF p_resend THEN
      -- something to send again: the newest invitation is open or went past its time (never accepted, not revoked)
      SELECT CASE WHEN i.status = 'pending' THEN 'pending' ELSE i.status END INTO v_latest
        FROM public.guardian_invitations i WHERE i.guardian_id = g.id AND i.tenant_id = p_tenant ORDER BY i.created_at DESC LIMIT 1;
      IF v_latest IS NULL OR v_latest NOT IN ('pending', 'expired') THEN
        o_outcome := 'not_invited'; RETURN NEXT; CONTINUE;
      END IF;
    END IF;

    BEGIN
      v_new := public.guardian_create_invitation(p_tenant, g.id, v_learner, 'email', v_hash, p_expires_at);
      o_outcome := 'created'; o_invitation_id := v_new; o_email := v_email;
    EXCEPTION
      WHEN unique_violation THEN
        o_outcome := 'already_invited'; o_invitation_id := NULL; o_email := NULL;
      WHEN SQLSTATE '55000' THEN
        o_outcome := 'already_has_account'; o_invitation_id := NULL; o_email := NULL;
      WHEN SQLSTATE 'P0002' THEN
        o_outcome := 'refused'; o_reason := 'no_relationship'; o_invitation_id := NULL; o_email := NULL;
      WHEN invalid_parameter_value THEN
        o_outcome := 'refused'; o_reason := 'invalid'; o_invitation_id := NULL; o_email := NULL;
    END;
    RETURN NEXT;
  END LOOP;
END
$$;
REVOKE ALL ON FUNCTION public.guardian_bulk_invite(uuid, jsonb, boolean, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.guardian_bulk_invite(uuid, jsonb, boolean, timestamptz) TO figbloom_app;

-- ---------------------------------------------------------------------------------------------------------------------
-- Learner logins. items: [{"learner_id": uuid, "hash": argon2id hash of that login's one-time password}].
-- INVOKER on purpose: it holds no privilege of its own and calls the existing definer student_account_create for every item
-- (office check, archived refusal, one live login per learner, ST-NNNN under the per-school lock, audit), each in a
-- subtransaction so an expected refusal leaves the other items alone. An office check that fails is the definer's 42501 on
-- the first item and is NOT caught: the whole call fails.
-- o_outcome: created | already_has_account | refused | not_found.   o_reason (refused only): archived | logins_exhausted
CREATE FUNCTION public.student_account_create_many(p_tenant uuid, p_items jsonb)
RETURNS TABLE (o_idx integer, o_outcome text, o_reason text, o_login_id text)
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  it jsonb;
  v_idx integer := 0;
BEGIN
  IF p_items IS NULL OR jsonb_typeof(p_items) <> 'array' OR jsonb_array_length(p_items) NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION 'invalid bulk login parameters' USING ERRCODE = '22023';
  END IF;
  FOR it IN SELECT value FROM jsonb_array_elements(p_items) LOOP
    o_idx := v_idx; v_idx := v_idx + 1;
    o_outcome := NULL; o_reason := NULL; o_login_id := NULL;
    BEGIN
      SELECT c.login_id INTO o_login_id FROM public.student_account_create(p_tenant, (it ->> 'learner_id')::uuid, it ->> 'hash') c;
      o_outcome := 'created';
    EXCEPTION
      WHEN unique_violation THEN o_outcome := 'already_has_account'; o_login_id := NULL;
      WHEN SQLSTATE '55000' THEN o_outcome := 'refused'; o_reason := 'archived'; o_login_id := NULL;
      WHEN SQLSTATE '54000' THEN o_outcome := 'refused'; o_reason := 'logins_exhausted'; o_login_id := NULL;
      WHEN SQLSTATE 'P0002' THEN o_outcome := 'not_found'; o_login_id := NULL;
    END;
    RETURN NEXT;
  END LOOP;
END
$$;
REVOKE ALL ON FUNCTION public.student_account_create_many(uuid, jsonb) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.student_account_create_many(uuid, jsonb) TO figbloom_app;

-- ---------------------------------------------------------------------------------------------------------------------
-- Who has not signed in yet. One row per active person of the school, for p_kind 'staff' | 'guardians' | 'learners'.
-- guardian_accounts, learner_accounts and account_tokens are owner-only, so this is a definer. The caller's route checks the
-- permission; this re-checks the actor in the database, like the single-person reads (school administrator or super
-- administrator for staff and guardians; the school office, as for a learner's login status, for learners).
--
-- o_state: not_invited | invited | expired | accepted
--   staff:     accepted = a live membership of this school under the record's e-mail, or the record is linked to a user;
--              else the newest unused, unrevoked invitation for that e-mail decides (open = invited, past its time = expired).
--   guardians: accepted = a live account link; else the newest invitation decides (pending and open = invited, pending past
--              its time or expired = expired, revoked or none = not_invited).
--   learners:  not_invited = no live login; invited = a login that has never signed in; accepted = has signed in.
-- o_last_sign_in_at is the newest session ever started by the linked account (sessions are what the API keeps), or null.
-- o_learner_id (guardians): the relationship an invitation would use. o_role (staff): the record's classification.
-- o_delivery (guardians, invited or expired): the newest invitation's delivery status. Nothing here holds a token, an
-- e-mail address, a phone number or an admission number.
CREATE FUNCTION public.invitation_people(p_tenant uuid, p_kind text)
RETURNS TABLE (o_person_id uuid, o_learner_id uuid, o_full_name text, o_role text, o_has_email boolean, o_state text,
               o_invited_at timestamptz, o_expires_at timestamptz, o_delivery text, o_last_sign_in_at timestamptz)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_kind NOT IN ('staff', 'guardians', 'learners') THEN
    RAISE EXCEPTION 'unknown kind' USING ERRCODE = '22023';
  END IF;
  IF p_kind = 'learners' THEN
    IF NOT public.student_account_actor_may_manage(p_tenant) THEN RAISE EXCEPTION 'insufficient permissions' USING ERRCODE = '42501'; END IF;
  ELSIF NOT public.guardian_actor_may_manage(p_tenant) THEN
    RAISE EXCEPTION 'insufficient permissions' USING ERRCODE = '42501';
  END IF;

  IF p_kind = 'staff' THEN
    RETURN QUERY
      SELECT s.id, NULL::uuid, s.full_name, s.classification, (btrim(coalesce(s.email, '')) <> ''),
             CASE WHEN acc.user_id IS NOT NULL THEN 'accepted'
                  WHEN inv.id IS NULL THEN 'not_invited'
                  WHEN inv.expires_at > now() THEN 'invited' ELSE 'expired' END,
             inv.created_at, inv.expires_at, NULL::text, ls.last_in
        FROM public.staff_members s
        LEFT JOIN LATERAL (
          SELECT m.user_id FROM public.school_memberships m JOIN public.users u ON u.id = m.user_id
           WHERE m.tenant_id = p_tenant AND m.archived_at IS NULL
             AND (m.user_id = s.user_id OR (btrim(coalesce(s.email, '')) <> '' AND lower(u.email) = lower(btrim(s.email))))
           ORDER BY (m.user_id = s.user_id) DESC LIMIT 1) acc ON true
        LEFT JOIN LATERAL (
          SELECT t.id, t.created_at, t.expires_at FROM public.account_tokens t
           WHERE t.tenant_id = p_tenant AND t.kind = 'invitation' AND btrim(coalesce(s.email, '')) <> ''
             AND lower(t.email) = lower(btrim(s.email)) AND t.used_at IS NULL AND t.revoked_at IS NULL
           ORDER BY t.created_at DESC LIMIT 1) inv ON true
        LEFT JOIN LATERAL (SELECT max(se.created_at) AS last_in FROM public.sessions se WHERE se.user_id = acc.user_id) ls ON true
       WHERE s.tenant_id = p_tenant AND s.archived_at IS NULL AND s.active;
  ELSIF p_kind = 'guardians' THEN
    RETURN QUERY
      SELECT g.id, rel.learner_id, g.full_name, NULL::text, (btrim(coalesce(g.email, '')) <> ''),
             CASE WHEN ga.id IS NOT NULL THEN 'accepted'
                  WHEN inv.id IS NULL THEN 'not_invited'
                  WHEN inv.status = 'pending' AND inv.expires_at > now() THEN 'invited'
                  WHEN inv.status IN ('pending', 'expired') THEN 'expired'
                  ELSE 'not_invited' END,
             CASE WHEN ga.id IS NULL AND inv.status IN ('pending', 'expired') THEN inv.created_at END,
             CASE WHEN ga.id IS NULL AND inv.status IN ('pending', 'expired') THEN inv.expires_at END,
             CASE WHEN ga.id IS NULL AND inv.status IN ('pending', 'expired') THEN inv.delivery_status END,
             ls.last_in
        FROM public.guardians g
        JOIN LATERAL (
          SELECT l.learner_id FROM public.guardian_links l JOIN public.learners le ON le.id = l.learner_id AND le.tenant_id = l.tenant_id
           WHERE l.guardian_id = g.id AND l.tenant_id = p_tenant AND l.archived_at IS NULL AND le.archived_at IS NULL
           ORDER BY l.created_at, l.learner_id LIMIT 1) rel ON true
        LEFT JOIN public.guardian_accounts ga ON ga.guardian_id = g.id AND ga.tenant_id = p_tenant AND ga.revoked_at IS NULL
        LEFT JOIN LATERAL (
          SELECT i.id, i.status, i.created_at, i.expires_at, i.delivery_status FROM public.guardian_invitations i
           WHERE i.guardian_id = g.id AND i.tenant_id = p_tenant ORDER BY i.created_at DESC LIMIT 1) inv ON true
        LEFT JOIN LATERAL (SELECT max(se.created_at) AS last_in FROM public.sessions se WHERE se.user_id = ga.user_id) ls ON true
       WHERE g.tenant_id = p_tenant AND g.archived_at IS NULL AND g.active;
  ELSE
    RETURN QUERY
      SELECT le.id, NULL::uuid, le.full_name, NULL::text, NULL::boolean,
             CASE WHEN a.id IS NULL THEN 'not_invited' WHEN ls.last_in IS NULL THEN 'invited' ELSE 'accepted' END,
             a.created_at, NULL::timestamptz, NULL::text, ls.last_in
        FROM public.learners le
        LEFT JOIN public.learner_accounts a ON a.learner_id = le.id AND a.tenant_id = p_tenant AND a.revoked_at IS NULL
        LEFT JOIN LATERAL (SELECT max(se.created_at) AS last_in FROM public.sessions se WHERE se.user_id = a.user_id) ls ON true
       WHERE le.tenant_id = p_tenant AND le.archived_at IS NULL AND le.active;
  END IF;
END
$$;
REVOKE ALL ON FUNCTION public.invitation_people(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.invitation_people(uuid, text) TO figbloom_app;
