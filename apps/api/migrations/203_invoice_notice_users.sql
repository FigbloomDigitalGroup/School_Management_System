-- Forward-only. Migrations 001-202 are not edited. Fee invoices reach parents IN THE APP (owner decision 23 Dec 2026).
--
-- Sending a fee invoice offers "app notification" and "phone notification" next to e-mail, text and WhatsApp, but the API never
-- found the parents' accounts: `prepareInvoiceDelivery` set every guardian's account to null, because `guardian_accounts` (the
-- link from a guardian record to a parent's sign-in) is owner-only. So those two channels never sent anything.
--
-- ONE narrow SECURITY DEFINER function, `finance_invoice_notice_users(invoice)`, answers which parent accounts to tell about ONE
-- invoice, the same way the behaviour (119) and class-promotion (149) notices find theirs:
--   * runs only inside a school's own transaction with a signed-in person (app.tenant_id + app.user_id), else 42501;
--   * the routes authorise `resource.finance.write` first (a school administrator, a holder of the Fees area however it is held,
--     an organisation administrator with that delegation, or a super administrator). As defence in depth, the same coarse rule as
--     `hr_record_request` (117): the person must be an active account and either a super administrator, a live staff member of
--     THIS school (school_admin, teacher or staff), or an organisation administrator with a live delegation of the Fees area or
--     of `resource.finance.write` there. A parent or learner account gets nothing;
--   * answers nothing for a voided invoice or one of another school;
--   * the accounts are those of the invoice learner's guardians that are live NOW: a live guardian link, an active guardian
--     record, an unrevoked account, an active user, a live parent membership of this school, and a school that is not suspended.
--     The learner need not be active: a learner who has left can still owe, and e-mail and text go to the same guardians;
--   * returns (guardian_id, user_id) pairs only: no name, phone, e-mail or anything else.
-- Only the API login (figbloom_app) can EXECUTE it. No table, grant, policy or existing function changes.

CREATE FUNCTION public.finance_invoice_notice_users(p_invoice uuid)
RETURNS TABLE (guardian_id uuid, user_id uuid)
LANGUAGE plpgsql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_tenant  uuid := public.app_current_tenant_id();
  v_actor   uuid := public.app_current_user_id();
  v_learner uuid;
BEGIN
  IF v_tenant IS NULL OR v_actor IS NULL THEN
    RAISE EXCEPTION 'finance_invoice_notice_users requires an authenticated school context' USING ERRCODE = '42501';
  END IF;

  IF NOT EXISTS (SELECT 1 FROM public.users u WHERE u.id = v_actor AND u.status = 'active')
     OR NOT (
       EXISTS (SELECT 1 FROM public.platform_roles pr WHERE pr.user_id = v_actor AND pr.role = 'super_admin')
       OR EXISTS (SELECT 1 FROM public.school_memberships sm
                   WHERE sm.user_id = v_actor AND sm.tenant_id = v_tenant AND sm.archived_at IS NULL
                     AND sm.role IN ('school_admin', 'teacher', 'staff'))
       OR EXISTS (SELECT 1 FROM public.org_admin_school_delegations d
                   WHERE d.delegate_user_id = v_actor AND d.tenant_id = v_tenant AND d.revoked_at IS NULL
                     AND d.permission_code IN ('area.fees', 'resource.finance.write'))
     ) THEN
    RETURN;
  END IF;

  SELECT i.learner_id INTO v_learner
    FROM public.finance_invoices i
   WHERE i.id = p_invoice AND i.tenant_id = v_tenant AND i.voided_at IS NULL;
  IF NOT FOUND THEN
    RETURN;
  END IF;

  RETURN QUERY
    SELECT DISTINCT ga.guardian_id, ga.user_id
      FROM public.guardian_links gl
      JOIN public.guardians g
        ON g.id = gl.guardian_id AND g.tenant_id = gl.tenant_id AND g.active IS TRUE AND g.archived_at IS NULL
      JOIN public.guardian_accounts ga
        ON ga.guardian_id = gl.guardian_id AND ga.tenant_id = gl.tenant_id AND ga.revoked_at IS NULL
      JOIN public.users u ON u.id = ga.user_id AND u.status = 'active'
      JOIN public.tenants t ON t.id = ga.tenant_id AND t.status <> 'suspended'
      JOIN public.school_memberships m
        ON m.user_id = ga.user_id AND m.tenant_id = ga.tenant_id AND m.archived_at IS NULL AND m.role::text = 'parent'
     WHERE gl.tenant_id = v_tenant AND gl.learner_id = v_learner AND gl.archived_at IS NULL;
END;
$$;

COMMENT ON FUNCTION public.finance_invoice_notice_users(uuid) IS
  'Migration 203: the live parent accounts (guardian_id, user_id) to tell in the app about ONE fee invoice of THIS school; answers only an active staff member, a super administrator or an organisation administrator with the Fees delegation (the route authorises resource.finance.write first); nothing for a voided invoice.';

REVOKE ALL ON FUNCTION public.finance_invoice_notice_users(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.finance_invoice_notice_users(uuid) TO figbloom_app;
