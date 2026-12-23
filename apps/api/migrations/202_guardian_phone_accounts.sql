-- Parents who have only a phone number (docs/web-on-api/sign-in-invitations.md item 37, FIG-2374; owner decision 23 Dec 2026).
-- Forward-only.
--
-- Until now a phone (sms) guardian invitation could only be accepted by someone already signed in (migration 073 answers
-- `login_required`), and nothing made an account for a guardian who has only a phone. The owner chose: the invitation LINK is TEXTED
-- to the guardian's phone, the parent opens it, confirms their name, sets a password, and signs in afterwards with the school code,
-- the parent login ID (PT-xxxx, which acceptance already creates) and that password. The texted link is the proof that the phone is
-- theirs, so it is the only thing that lets a phone invitation create an account.
--
-- What changes (CREATE OR REPLACE, SAME arguments and returned columns, so every caller keeps working):
--   * guardian_accept_invitation(text, text, boolean, text, text, uuid): an `sms` invitation whose token WAS DELIVERED BY TEXT
--     (delivery_status = 'sent', written by the API only after Celcom accepted the text) can create a new account when there is
--     no session: a user with email NULL, the argon2id hash the API passes, active, then the existing parent membership + PT- login
--     ID + guardian_accounts path. An sms invitation that was NOT texted (the code was handed over by the office) keeps today's rule:
--     `login_required` without a session. A signed-in person accepting still attaches to their own account. Every other outcome
--     is the same. One deliberate widening of the contact echo for phones: the person may type the number as 07..., 7..., 254... or
--     +254... (the same number is compared by its last 9 digits, both sides at least 9 digits); a different number is still refused.
--   * guardian_preview_invitation(text): `existing_account` is false for a TEXTED phone invitation (the accept page then asks for a
--     password), true for a phone invitation that was not texted (as before), and unchanged for e-mail.
--
-- New: guardian_phone_login_for_token(text), a narrow read the accept route uses straight after a phone account was made, to text
-- the parent their login ID and to show it once on the page. It answers only for the token holder (the SHA-256 of a 256-bit token),
-- only for an invitation accepted in the last 30 minutes by an account CREATED BY THAT ACCEPTANCE (users.created_at = accepted_at,
-- both the transaction's now()), and returns ids, the PT- login ID and the school's slug (the school code): no name, phone, e-mail,
-- password or token.

CREATE OR REPLACE FUNCTION public.guardian_accept_invitation(
  p_token_hash text, p_contact text, p_confirm boolean, p_password_hash text, p_full_name text, p_session_user uuid
) RETURNS TABLE (outcome text, user_id uuid, tenant_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  i public.guardian_invitations%ROWTYPE;
  g public.guardians%ROWTYPE;
  v_contact text;
  v_match boolean;
  v_user uuid;
  v_role text;
  v_n integer;
  v_login text;
  v_account uuid;
  v_new boolean := false;
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid; RETURN;
  END IF;
  SELECT * INTO i FROM public.guardian_invitations x WHERE x.token_hash = p_token_hash FOR UPDATE;
  IF NOT FOUND OR i.status <> 'pending' OR i.expires_at <= now() THEN
    IF FOUND AND i.status = 'pending' AND i.expires_at <= now() THEN
      UPDATE public.guardian_invitations SET status = 'expired', closed_at = now() WHERE id = i.id;
    END IF;
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid; RETURN;
  END IF;
  IF NOT EXISTS (SELECT 1 FROM public.tenants t WHERE t.id = i.tenant_id AND t.status <> 'suspended') THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid; RETURN;
  END IF;
  SELECT * INTO g FROM public.guardians x WHERE x.id = i.guardian_id AND x.tenant_id = i.tenant_id FOR UPDATE;
  IF NOT FOUND OR g.archived_at IS NOT NULL OR g.active IS NOT TRUE
     OR NOT EXISTS (SELECT 1 FROM public.guardian_links l JOIN public.learners le ON le.id = l.learner_id AND le.tenant_id = l.tenant_id
                     WHERE l.guardian_id = i.guardian_id AND l.learner_id = i.learner_id AND l.archived_at IS NULL AND le.archived_at IS NULL)
     OR EXISTS (SELECT 1 FROM public.guardian_accounts a WHERE a.guardian_id = i.guardian_id AND a.revoked_at IS NULL) THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid; RETURN;
  END IF;
  -- contact echo: the person must know the invited contact (e-mail, or the phone number: the same number in any Kenyan format)
  IF i.contact_method = 'email' THEN
    v_contact := lower(btrim(coalesce(p_contact, '')));
    v_match := v_contact <> '' AND v_contact = i.contact_value;
  ELSE
    v_contact := regexp_replace(coalesce(p_contact, ''), '[^0-9]', '', 'g');
    v_match := v_contact <> '' AND (v_contact = i.contact_value
               OR (char_length(v_contact) >= 9 AND char_length(i.contact_value) >= 9 AND right(v_contact, 9) = right(i.contact_value, 9)));
  END IF;
  IF NOT v_match THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid; RETURN;
  END IF;
  IF p_confirm IS NOT TRUE THEN
    RETURN QUERY SELECT 'confirmation_required'::text, NULL::uuid, NULL::uuid; RETURN;
  END IF;

  IF i.contact_method = 'email' THEN
    SELECT u.id INTO v_user FROM public.users u WHERE lower(u.email) = i.contact_value;
  ELSE
    v_user := p_session_user;
    -- A phone invitation attaches to the account the person is signed in to. With no session it may MAKE an account only when the
    -- token was delivered by text (delivery_status 'sent'): the texted link is the proof that the phone is theirs. A code the office
    -- handed over by hand proves nothing about the phone, so it still needs a session.
    IF v_user IS NULL AND i.delivery_status IS DISTINCT FROM 'sent' THEN
      RETURN QUERY SELECT 'login_required'::text, NULL::uuid, NULL::uuid; RETURN;
    END IF;
  END IF;
  IF v_user IS NOT NULL THEN
    IF p_session_user IS DISTINCT FROM v_user THEN
      RETURN QUERY SELECT 'login_required'::text, NULL::uuid, NULL::uuid; RETURN;
    END IF;
    IF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = v_user AND u.status = 'active') THEN
      RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid; RETURN;
    END IF;
    IF EXISTS (SELECT 1 FROM public.platform_roles r WHERE r.user_id = v_user) THEN
      RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid; RETURN;
    END IF;
  ELSE
    IF p_password_hash IS NULL OR NOT public.auth_hash_format_ok(p_password_hash) OR p_password_hash NOT LIKE '$argon2id$%' THEN
      RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid; RETURN;
    END IF;
    -- e-mail invitation: the account is the guardian's e-mail address. Texted phone invitation: no e-mail (the parent signs in with
    -- the school code, the PT- login ID below and the password).
    INSERT INTO public.users (email, password_hash, full_name, status, must_change_password)
    VALUES (CASE i.contact_method WHEN 'email' THEN i.contact_value ELSE NULL END, p_password_hash,
            coalesce(nullif(btrim(p_full_name), ''), g.full_name), 'active', false)
    RETURNING id INTO v_user;
    v_new := true;
  END IF;

  -- school membership as a parent; a person who already holds a DIFFERENT role in this school is not silently re-roled
  SELECT m.role INTO v_role FROM public.school_memberships m WHERE m.user_id = v_user AND m.tenant_id = i.tenant_id;
  IF v_role IS NOT NULL AND v_role <> 'parent' THEN
    RETURN QUERY SELECT 'invalid'::text, NULL::uuid, NULL::uuid; RETURN;
  END IF;
  IF v_role IS NULL THEN
    PERFORM pg_advisory_xact_lock(hashtext('login_id:' || i.tenant_id::text));
    SELECT coalesce(max(substring(m.login_id from 4)::int), 0) + 1 INTO v_n
      FROM public.school_memberships m WHERE m.tenant_id = i.tenant_id AND m.login_id ~ '^PT-[0-9]+$';
    v_login := 'PT-' || lpad(v_n::text, 4, '0');
    INSERT INTO public.school_memberships (user_id, tenant_id, role, login_id) VALUES (v_user, i.tenant_id, 'parent', v_login);
  ELSE
    UPDATE public.school_memberships m SET archived_at = NULL WHERE m.user_id = v_user AND m.tenant_id = i.tenant_id AND m.archived_at IS NOT NULL;
  END IF;

  INSERT INTO public.guardian_accounts (tenant_id, guardian_id, user_id, invitation_id) VALUES (i.tenant_id, i.guardian_id, v_user, i.id)
  RETURNING id INTO v_account;
  UPDATE public.guardian_invitations SET status = 'accepted', accepted_at = now(), accepted_by = v_user, closed_at = now(),
         contact_verification = CASE WHEN delivery_status = 'sent' THEN 'delivered_token' ELSE 'token_and_contact_echo' END
   WHERE id = i.id;
  INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail)
  VALUES (v_user, i.tenant_id, 'guardian.invitation.accepted',
          jsonb_build_object('invitationId', i.id, 'guardianId', i.guardian_id, 'learnerId', i.learner_id, 'newAccount', v_new, 'guardianAccountId', v_account));
  RETURN QUERY SELECT 'accepted'::text, v_user, i.tenant_id;
END
$$;

CREATE OR REPLACE FUNCTION public.guardian_preview_invitation(p_token_hash text)
RETURNS TABLE (school_name text, relationship text, contact_method text, existing_account boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN RETURN; END IF;
  RETURN QUERY
    SELECT t.name, l.relationship, i.contact_method,
           -- a phone invitation whose link was texted makes a new account (the page asks for a password); one handed over by the
           -- office, as before, joins an account the person is already signed in to
           CASE WHEN i.contact_method = 'sms' THEN i.delivery_status IS DISTINCT FROM 'sent'
                ELSE EXISTS (SELECT 1 FROM public.users u WHERE lower(u.email) = i.contact_value) END
      FROM public.guardian_invitations i
      JOIN public.tenants t ON t.id = i.tenant_id AND t.status <> 'suspended'
      JOIN public.guardian_links l ON l.guardian_id = i.guardian_id AND l.learner_id = i.learner_id AND l.archived_at IS NULL
     WHERE i.token_hash = p_token_hash AND i.status = 'pending' AND i.expires_at > now();
END
$$;

-- What the accept route needs right after a texted phone invitation made an account: which invitation and guardian it was (for the
-- text log), the new PT- login ID and the school code (the school's slug). Token holder only; see the header.
CREATE FUNCTION public.guardian_phone_login_for_token(p_token_hash text)
RETURNS TABLE (invitation_id uuid, guardian_id uuid, tenant_id uuid, login_id text, school_code text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF p_token_hash IS NULL OR p_token_hash !~ '^[0-9a-f]{64}$' THEN RETURN; END IF;
  RETURN QUERY
    SELECT i.id, i.guardian_id, i.tenant_id, m.login_id, t.slug
      FROM public.guardian_invitations i
      JOIN public.users u ON u.id = i.accepted_by AND u.email IS NULL AND u.created_at = i.accepted_at
      JOIN public.school_memberships m ON m.user_id = u.id AND m.tenant_id = i.tenant_id AND m.role = 'parent' AND m.archived_at IS NULL
      JOIN public.tenants t ON t.id = i.tenant_id
     WHERE i.token_hash = p_token_hash AND i.status = 'accepted' AND i.contact_method = 'sms'
       AND i.contact_verification = 'delivered_token' AND i.accepted_at > now() - interval '30 minutes'
       AND m.login_id IS NOT NULL;
END
$$;
REVOKE ALL ON FUNCTION public.guardian_phone_login_for_token(text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.guardian_phone_login_for_token(text) TO figbloom_app;
