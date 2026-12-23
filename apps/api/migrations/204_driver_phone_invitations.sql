-- 204: a driver can be invited by phone number (owner request 23 Dec 2026: "the driver should be invited also by phone number").
-- Forward-only; 001-203 untouched. Design: apps/api/docs/ACCOUNT-LIFECYCLE.md ("Drivers invited by text"), apps/api/docs/SMS.md.
--
-- Until now a staff invitation (account_tokens, 072) was always to an e-mail address, and the account it made signed in with that
-- address. Many drivers have only a phone. This is the parents' texted-invitation pattern (migration 202) for a driver:
--   * a school administrator invites a driver by PHONE (account_create_phone_invitation); the API texts the invitation LINK to that
--     number through Figbloom's Celcom account and, only once Celcom accepted the text, records it as texted
--     (account_mark_invitation_texted). A text that did not go makes the API revoke the invitation, so an untexted phone invitation
--     is never left open;
--   * the driver opens the link, sets a password and gets an account with NO e-mail. They sign in with the school code, the DR- login
--     ID that acceptance already makes (072) and that password. The texted link is the proof that the phone is theirs, so only a
--     TEXTED phone invitation can make an account; a phone invitation never attaches to an existing account (there is no address to
--     match one by), so a session on the accepting browser changes nothing;
--   * straight after, account_phone_login_for_token gives the accept route the DR- login ID and the school code, to show once on the
--     page and to text to the driver (never the password).
--
-- What changes:
--   * account_tokens gains three nullable columns: phone (2547XXXXXXXX / 2541XXXXXXXX, only on an invitation), staff_id (the staff
--     record the invitation was made from, linked on acceptance) and texted_at. The invitation check is widened from "has an e-mail" to
--     "has an e-mail, or is a DRIVER invitation with a phone"; every existing row already satisfies it. Once a new phone invitation has
--     been TEXTED it replaces the open one to the same number or from the same staff record ("send again"), so a resend that fails
--     (no texts left this month, Celcom refused) never kills the link the driver already has; a unique index allows one open TEXTED
--     phone invitation per number per school, as 072's does per e-mail. Every existing reader of account_tokens matches invitations by
--     e-mail (lower(t.email) = ...), which a phone invitation's NULL never equals, so none of them sees one.
--   * account_accept_invitation(text, text, text, uuid): CREATE OR REPLACE with the SAME arguments and returned columns. The body is
--     104's, unchanged except for the blocks marked "204": a phone invitation must have been texted, makes a new user with no e-mail,
--     records that user on the token (account_tokens.user_id, so the login read below can find it), and links the exact staff record it
--     was made from when that record is still active and unlinked. E-mail invitations behave exactly as before.
--   * three new definer functions, below. No grant on a table, no permission, no policy changes.

ALTER TABLE public.account_tokens
  ADD COLUMN phone text,
  ADD COLUMN staff_id uuid,
  ADD COLUMN texted_at timestamptz,
  ADD CONSTRAINT account_tokens_phone_chk CHECK (phone IS NULL OR (kind = 'invitation' AND phone ~ '^254[17][0-9]{8}$')),
  ADD CONSTRAINT account_tokens_staff_chk CHECK (staff_id IS NULL OR kind = 'invitation'),
  ADD CONSTRAINT account_tokens_texted_chk CHECK (texted_at IS NULL OR phone IS NOT NULL),
  ADD CONSTRAINT account_tokens_staff_fk FOREIGN KEY (staff_id, tenant_id)
    REFERENCES public.staff_members (id, tenant_id) ON DELETE SET NULL (staff_id);

ALTER TABLE public.account_tokens DROP CONSTRAINT account_tokens_invitation_chk;
ALTER TABLE public.account_tokens ADD CONSTRAINT account_tokens_invitation_chk CHECK (
  kind <> 'invitation' OR (tenant_id IS NOT NULL AND role IN ('school_admin', 'teacher', 'staff', 'driver')
                           AND (email IS NOT NULL OR (phone IS NOT NULL AND role = 'driver'))));

CREATE UNIQUE INDEX account_tokens_open_phone_invitation_uidx ON public.account_tokens (tenant_id, phone)
  WHERE kind = 'invitation' AND phone IS NOT NULL AND texted_at IS NOT NULL AND used_at IS NULL AND revoked_at IS NULL;

-- ---------------------------------------------------------------------------------------------------------------------
-- Invite a driver by phone. Same caller rule as account_create_invitation (072): a school administrator of this school, or a super
-- administrator, in the caller's own school context. p_phone is already normalised by the API (2547XXXXXXXX); p_staff, when given,
-- is the driver's staff record of this school, which must be active and not yet linked to a sign-in.
CREATE FUNCTION public.account_create_phone_invitation(
  p_tenant uuid, p_phone text, p_role text, p_full_name text, p_staff uuid, p_token_hash text, p_expires_at timestamptz
) RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor uuid := public.app_current_user_id();
  v_phone text := btrim(coalesce(p_phone, ''));
  v_staff public.staff_members%ROWTYPE;
  v_id uuid;
BEGIN
  IF v_actor IS NULL OR p_tenant IS DISTINCT FROM public.app_current_tenant_id() THEN
    RAISE EXCEPTION 'invitations are issued in the caller''s own school context' USING ERRCODE = '42501';
  END IF;
  IF NOT (public.account_actor_is_super() OR EXISTS (
      SELECT 1 FROM public.school_memberships m WHERE m.tenant_id = p_tenant AND m.user_id = v_actor AND m.role = 'school_admin' AND m.archived_at IS NULL)) THEN
    RAISE EXCEPTION 'only a school administrator may invite' USING ERRCODE = '42501';
  END IF;
  -- only a driver is invited by phone (the owner's request); everyone else is still invited by e-mail
  IF p_role IS DISTINCT FROM 'driver' OR v_phone !~ '^254[17][0-9]{8}$' THEN
    RAISE EXCEPTION 'invalid invitation' USING ERRCODE = '22023';
  END IF;
  IF p_staff IS NOT NULL THEN
    SELECT * INTO v_staff FROM public.staff_members s WHERE s.id = p_staff AND s.tenant_id = p_tenant FOR UPDATE;
    IF NOT FOUND OR v_staff.archived_at IS NOT NULL OR v_staff.active IS NOT TRUE THEN
      RAISE EXCEPTION 'staff record not found' USING ERRCODE = 'P0002';
    END IF;
    IF v_staff.user_id IS NOT NULL THEN
      RAISE EXCEPTION 'this person already belongs to the school' USING ERRCODE = '23505';
    END IF;
  END IF;
  -- Nothing is replaced here: the open invitations to this number or from this record stay valid until THIS one has been texted
  -- (account_mark_invitation_texted replaces them then), so a resend whose text does not go leaves the driver's earlier link working.
  INSERT INTO public.account_tokens (kind, token_hash, tenant_id, phone, staff_id, role, full_name, created_by, expires_at)
  VALUES ('invitation', p_token_hash, p_tenant, v_phone, p_staff, p_role,
          coalesce(nullif(btrim(p_full_name), ''), v_staff.full_name), v_actor, p_expires_at)
  RETURNING id INTO v_id;
  INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail)
  VALUES (v_actor, p_tenant, 'account.invitation.created',
          jsonb_build_object('invitationId', v_id, 'role', p_role, 'method', 'sms', 'staffId', p_staff));
  RETURN v_id;
END
$$;
REVOKE ALL ON FUNCTION public.account_create_phone_invitation(uuid, text, text, text, uuid, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.account_create_phone_invitation(uuid, text, text, text, uuid, text, timestamptz) TO figbloom_app;

-- ---------------------------------------------------------------------------------------------------------------------
-- The API calls this ONLY after Celcom accepted the text that carries the link: from then on the invitation can make an account.
-- Same caller rule as the create. Once only; never on an e-mail invitation, a used, revoked or expired one. It then REPLACES every
-- other open invitation to the same number, and every other open one made from the same staff record (a number typed wrong the first
-- time stops working the moment the right one is texted): that is how "send again" works, as for a guardian (073). Each one replaced
-- is audited as revoked.
CREATE FUNCTION public.account_mark_invitation_texted(p_tenant uuid, p_invitation uuid) RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor uuid := public.app_current_user_id();
  t public.account_tokens%ROWTYPE;
  v_old uuid;
BEGIN
  IF v_actor IS NULL OR p_tenant IS DISTINCT FROM public.app_current_tenant_id() THEN
    RAISE EXCEPTION 'delivery is recorded in the caller''s own school context' USING ERRCODE = '42501';
  END IF;
  IF NOT (public.account_actor_is_super() OR EXISTS (
      SELECT 1 FROM public.school_memberships m WHERE m.tenant_id = p_tenant AND m.user_id = v_actor AND m.role = 'school_admin' AND m.archived_at IS NULL)) THEN
    RAISE EXCEPTION 'only a school administrator may record an invitation''s delivery' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO t FROM public.account_tokens a
   WHERE a.id = p_invitation AND a.tenant_id = p_tenant AND a.kind = 'invitation' AND a.phone IS NOT NULL AND a.texted_at IS NULL
     AND a.used_at IS NULL AND a.revoked_at IS NULL AND a.expires_at > now()
   FOR UPDATE;
  IF NOT FOUND THEN RETURN false; END IF;
  FOR v_old IN
    UPDATE public.account_tokens a SET revoked_at = now()
     WHERE a.tenant_id = p_tenant AND a.kind = 'invitation' AND a.id <> t.id AND a.used_at IS NULL AND a.revoked_at IS NULL
       AND (a.phone = t.phone OR (t.staff_id IS NOT NULL AND a.staff_id = t.staff_id))
    RETURNING a.id
  LOOP
    INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail)
    VALUES (v_actor, p_tenant, 'account.invitation.revoked', jsonb_build_object('invitationId', v_old, 'replacedBy', t.id));
  END LOOP;
  UPDATE public.account_tokens a SET texted_at = now() WHERE a.id = t.id;
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION public.account_mark_invitation_texted(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.account_mark_invitation_texted(uuid, uuid) TO figbloom_app;

-- ---------------------------------------------------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.account_accept_invitation(p_token_hash text, p_password_hash text, p_full_name text, p_session_user uuid)
RETURNS TABLE (outcome text, user_id uuid, tenant_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  t public.account_tokens%ROWTYPE;
  v_user uuid;
  v_prefix text;
  v_n integer;
  v_login text;
  v_staff uuid[];
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid; RETURN;
  END IF;
  SELECT * INTO t FROM public.account_tokens a WHERE a.token_hash = p_token_hash AND a.kind = 'invitation' FOR UPDATE;
  IF NOT FOUND OR t.used_at IS NOT NULL OR t.revoked_at IS NOT NULL OR t.expires_at <= now() THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid; RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.tenants x WHERE x.id = t.tenant_id AND x.status <> 'suspended') THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid; RETURN;
  END IF;
  IF t.email IS NULL THEN
    -- 204: a phone invitation (a driver). Only a TEXTED one makes an account (the texted link proves the phone is theirs); it always
    -- makes a NEW account with no e-mail, whoever is signed in on the accepting browser.
    IF t.phone IS NULL OR t.texted_at IS NULL THEN
      RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid; RETURN;
    END IF;
    IF p_password_hash IS NULL OR NOT public.auth_hash_format_ok(p_password_hash) OR p_password_hash NOT LIKE '$argon2id$%' THEN
      RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid; RETURN;
    END IF;
    INSERT INTO public.users (email, password_hash, full_name, status, must_change_password)
    VALUES (NULL, p_password_hash, coalesce(nullif(btrim(p_full_name), ''), nullif(t.full_name, ''), 'Driver'), 'active', false)
    RETURNING id INTO v_user;
  ELSE
    SELECT u.id INTO v_user FROM public.users u WHERE lower(u.email) = t.email;
    IF v_user IS NOT NULL THEN
      IF p_session_user IS DISTINCT FROM v_user THEN
        RETURN QUERY SELECT 'login_required'::text, NULL::uuid, NULL::uuid; RETURN;
      END IF;
      IF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = v_user AND u.status = 'active') THEN
        RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid; RETURN;
      END IF;
    ELSE
      IF p_password_hash IS NULL OR NOT public.auth_hash_format_ok(p_password_hash) OR p_password_hash NOT LIKE '$argon2id$%' THEN
        RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid; RETURN;
      END IF;
      INSERT INTO public.users (email, password_hash, full_name, status, must_change_password)
      VALUES (t.email, p_password_hash, coalesce(nullif(btrim(p_full_name), ''), nullif(t.full_name, ''), t.email), 'active', false)
      RETURNING id INTO v_user;
    END IF;
  END IF;
  v_prefix := CASE t.role WHEN 'school_admin' THEN 'AD' WHEN 'teacher' THEN 'TC' WHEN 'driver' THEN 'DR' ELSE 'SF' END;
  PERFORM pg_advisory_xact_lock(hashtext('login_id:' || t.tenant_id::text));
  SELECT coalesce(max(substring(m.login_id from 4)::int), 0) + 1 INTO v_n
    FROM public.school_memberships m WHERE m.tenant_id = t.tenant_id AND m.login_id ~ ('^' || v_prefix || '-[0-9]+$');
  v_login := v_prefix || '-' || lpad(v_n::text, 4, '0');
  INSERT INTO public.school_memberships (user_id, tenant_id, role, login_id) VALUES (v_user, t.tenant_id, t.role, v_login)
  ON CONFLICT ON CONSTRAINT school_memberships_user_id_tenant_id_key DO UPDATE SET role = EXCLUDED.role, archived_at = NULL
    WHERE public.school_memberships.archived_at IS NOT NULL;

  IF t.staff_id IS NOT NULL THEN
    -- 204: the invitation names the staff record it was made from: link exactly that one, if it is still active and unlinked and the
    -- account has no staff record in this school yet (a new account never has). Anything else changes nothing (linked by hand).
    IF NOT EXISTS (SELECT 1 FROM public.staff_members s WHERE s.tenant_id = t.tenant_id AND s.user_id = v_user) THEN
      UPDATE public.staff_members sm SET user_id = v_user, updated_at = now()
       WHERE sm.id = t.staff_id AND sm.tenant_id = t.tenant_id AND sm.user_id IS NULL AND sm.active IS TRUE AND sm.archived_at IS NULL;
      IF FOUND THEN
        INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail)
        VALUES (v_user, t.tenant_id, 'directory.staff.linked_on_invitation', jsonb_build_object('invitationId', t.id, 'staffId', t.staff_id));
      END IF;
    END IF;
  -- 104: link the one matching staff record (see 104's header). Locked so two accepts cannot both take the same record.
  ELSIF t.email IS NOT NULL AND t.role IN ('school_admin', 'teacher', 'staff', 'driver')
     AND NOT EXISTS (SELECT 1 FROM public.staff_members s WHERE s.tenant_id = t.tenant_id AND s.user_id = v_user) THEN
    SELECT array_agg(s.id ORDER BY s.id) INTO v_staff
      FROM (SELECT s.id FROM public.staff_members s
             WHERE s.tenant_id = t.tenant_id AND s.user_id IS NULL AND s.active IS TRUE AND s.archived_at IS NULL
               AND s.email IS NOT NULL AND lower(btrim(s.email)) = t.email
             FOR UPDATE) s;
    IF coalesce(array_length(v_staff, 1), 0) = 1 THEN
      UPDATE public.staff_members sm SET user_id = v_user, updated_at = now() WHERE sm.id = v_staff[1] AND sm.tenant_id = t.tenant_id;
      INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail)
      VALUES (v_user, t.tenant_id, 'directory.staff.linked_on_invitation', jsonb_build_object('invitationId', t.id, 'staffId', v_staff[1]));
    END IF;
  END IF;

  UPDATE public.account_tokens SET used_at = now() WHERE id = t.id;
  -- 204: a phone invitation also records WHICH account it made (account_phone_login_for_token reads it); e-mail ones as before
  IF t.email IS NULL THEN
    UPDATE public.account_tokens a SET user_id = v_user WHERE a.id = t.id;
  END IF;
  UPDATE public.tenants SET status = 'active' WHERE id = t.tenant_id AND status = 'onboarding' AND t.role = 'school_admin';
  INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail)
  VALUES (v_user, t.tenant_id, 'account.invitation.accepted',
          jsonb_build_object('invitationId', t.id, 'role', t.role) || CASE WHEN t.email IS NULL THEN jsonb_build_object('method', 'sms') ELSE '{}'::jsonb END);
  RETURN QUERY SELECT 'accepted'::text, v_user, t.tenant_id;
END
$$;
REVOKE ALL ON FUNCTION public.account_accept_invitation(text, text, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.account_accept_invitation(text, text, text, uuid) TO figbloom_app;

-- ---------------------------------------------------------------------------------------------------------------------
-- What the accept route needs right after a texted phone invitation made an account: the invitation, the school, the new DR- login
-- ID, the school code (the school's slug) and the invited number (to text the login ID to). It answers only for the token holder (the
-- SHA-256 of a 256-bit token), only for a phone invitation used in the last 30 minutes, and only for the account THAT acceptance made
-- (account_tokens.user_id, users.created_at = used_at: both the accepting transaction's now()). No name, e-mail, password or token.
CREATE FUNCTION public.account_phone_login_for_token(p_token_hash text)
RETURNS TABLE (invitation_id uuid, tenant_id uuid, login_id text, school_code text, phone text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN RETURN; END IF;
  RETURN QUERY
    SELECT t.id, t.tenant_id, m.login_id, x.slug, t.phone
      FROM public.account_tokens t
      JOIN public.users u ON u.id = t.user_id AND u.email IS NULL AND u.created_at = t.used_at
      JOIN public.school_memberships m ON m.user_id = u.id AND m.tenant_id = t.tenant_id AND m.role = t.role AND m.archived_at IS NULL
      JOIN public.tenants x ON x.id = t.tenant_id
     WHERE t.token_hash = p_token_hash AND t.kind = 'invitation' AND t.email IS NULL AND t.phone IS NOT NULL
       AND t.texted_at IS NOT NULL AND t.used_at IS NOT NULL AND t.used_at > now() - interval '30 minutes'
       AND m.login_id IS NOT NULL;
END
$$;
REVOKE ALL ON FUNCTION public.account_phone_login_for_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.account_phone_login_for_token(text) TO figbloom_app;
