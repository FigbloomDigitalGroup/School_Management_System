-- Payment receipts to parents (owner decisions 23 Dec 2026, docs/SMS.md "The four texts"). Forward-only: earlier migrations are not
-- edited. Additive: nothing the CHANGELOG lists as live is removed, renamed or given other arguments or returned columns.
--
-- When the office records a fee payment (POST .../finance/payments, which also confirms a parent's proof) or matches a bank statement
-- line to an invoice (which records a bank payment), the learner's guardians are told: a text to each guardian phone on file, and an
-- in-app notice to each live parent account. Online M-Pesa prompts are not included (switched off on the API; added when it is on).
--
--   1. sms_messages may hold a fourth kind of text, `payment`. The CHECK is widened in one statement; every existing row satisfies it.
--   2. sms_school_preferences: the SCHOOL's own switch for receipt texts, ON by default (a school with no row texts receipts). Unlike
--      sms_settings (the monthly limit, which only the platform may set), this is the school's choice and spends only the school's
--      own texts, so the API login may insert it and update the switch; a full school administrator changes it through
--      PUT /v1/tenants/{tenantId}/sms/preferences (audited). The worker never reads it. Nothing is ever deleted.
-- The in-app notice reuses finance_invoice_notice_users (203): the same invoice, the same live parent accounts. No function is added
-- or changed, and no existing grant or policy changes.

-- ---------------------------------------------------------------------------------------------------
-- 1. a fourth kind of text
ALTER TABLE public.sms_messages
  DROP CONSTRAINT sms_messages_purpose_chk,
  ADD CONSTRAINT sms_messages_purpose_chk CHECK (purpose IN ('announcement', 'invoice', 'invitation', 'payment'));

-- ---------------------------------------------------------------------------------------------------
-- 2. the school's switch
CREATE TABLE public.sms_school_preferences (
  tenant_id        uuid PRIMARY KEY REFERENCES public.tenants (id) ON DELETE CASCADE,
  payment_receipts boolean NOT NULL DEFAULT true,
  updated_by       uuid REFERENCES public.users (id) ON DELETE SET NULL,
  updated_at       timestamptz NOT NULL DEFAULT now()
);

COMMENT ON TABLE public.sms_school_preferences IS
  'Migration 207: a school''s own text-message choices. payment_receipts (default true; no row = true): text the guardians a receipt when the office records a fee payment or matches a bank line to an invoice.';

ALTER TABLE public.sms_school_preferences ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.sms_school_preferences FORCE ROW LEVEL SECURITY;

CREATE POLICY sms_school_preferences_tenant ON public.sms_school_preferences FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());

REVOKE ALL ON public.sms_school_preferences FROM PUBLIC, figbloom_app, figbloom_worker;
GRANT SELECT, INSERT ON public.sms_school_preferences TO figbloom_app;
GRANT UPDATE (payment_receipts, updated_by, updated_at) ON public.sms_school_preferences TO figbloom_app;
