-- 176: each school's own M-Pesa (Safaricom Daraja) connection. Forward-only; 001-175 untouched.
--
-- Until now the API used ONE platform-wide set of Daraja credentials read from the environment, so every school's online
-- payments would have landed in one paybill. A school now connects its OWN paybill: its shortcode, the consumer key and consumer
-- secret of its Daraja app, and the passkey Safaricom issued for that shortcode. The money goes straight to the school; the
-- platform never holds it.
--
-- One row per school. The three secrets are stored encrypted (AES-256-GCM, bound to the school and the column; see
-- apps/api/src/modules/finance/mpesaCredentials.ts and apps/api/docs/MPESA-SCHOOL-CONNECTION.md). The key is NOT in the database,
-- so a copy of this table is useless on its own. The API never returns them: it answers "connected" or "not connected".
--
--   shortcode_kind   'paybill' only for now (a till needs a store number and a different Daraja transaction type).
--   shortcode        5 to 7 digits.
--   environment      'sandbox' or 'production'. The API refuses 'production' unless it runs with APP_ENV=production.
--   verified_at      the last time the key and secret got an access token from Safaricom. NULL after ANY change to the
--                    credentials: a school cannot send a payment prompt until the connection is tested again.
--   last_test_outcome / last_tested_at   what the last "Test connection" saw.
--   disconnected_at  set when the school disconnects. Finance tables are never deleted from, so the row stays (shortcode and
--                    environment, for the audit trail) but the three secrets are set to NULL: a connected row has all three,
--                    a disconnected row has none. Connecting again clears it.
--
-- Policies follow the finance tables (037): a tenant policy for figbloom_app, a tenant policy for figbloom_worker (the settle job
-- must ask Safaricom about a prompt with the school's own credentials; its GRANT is SELECT only), and the owner-only policy that
-- lets the migrator work under FORCE. Only the API writes. No SECURITY DEFINER function, no trigger, no DELETE.

CREATE TABLE finance_mpesa_connections (
  tenant_id uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE RESTRICT,
  shortcode_kind text NOT NULL DEFAULT 'paybill',
  shortcode text NOT NULL,
  environment text NOT NULL,
  consumer_key_enc text,
  consumer_secret_enc text,
  passkey_enc text,
  verified_at timestamptz,
  last_test_outcome text,
  last_tested_at timestamptz,
  disconnected_at timestamptz,
  disconnected_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  updated_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT finance_mpesa_connections_kind_chk CHECK (shortcode_kind IN ('paybill')),
  CONSTRAINT finance_mpesa_connections_shortcode_chk CHECK (shortcode ~ '^[0-9]{5,7}$'),
  CONSTRAINT finance_mpesa_connections_env_chk CHECK (environment IN ('sandbox', 'production')),
  CONSTRAINT finance_mpesa_connections_outcome_chk CHECK (last_test_outcome IS NULL OR last_test_outcome IN ('ok', 'auth_failed', 'unreachable')),
  CONSTRAINT finance_mpesa_connections_secrets_chk CHECK (
    (
      disconnected_at IS NULL
      AND char_length(consumer_key_enc) BETWEEN 20 AND 2000
      AND char_length(consumer_secret_enc) BETWEEN 20 AND 2000
      AND char_length(passkey_enc) BETWEEN 20 AND 2000
    )
    OR (
      disconnected_at IS NOT NULL
      AND consumer_key_enc IS NULL
      AND consumer_secret_enc IS NULL
      AND passkey_enc IS NULL
      AND verified_at IS NULL
    )
  )
);

ALTER TABLE finance_mpesa_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE finance_mpesa_connections FORCE ROW LEVEL SECURITY;

CREATE POLICY finance_mpesa_connections_tenant ON finance_mpesa_connections
  FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

-- Same shape as the other finance tables (037, and the catalogue test requires it); what the worker may DO is set by its grant below: SELECT only.
CREATE POLICY finance_mpesa_connections_worker ON finance_mpesa_connections
  FOR ALL TO figbloom_worker
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

CREATE POLICY finance_mpesa_connections_owner ON finance_mpesa_connections
  FOR ALL TO PUBLIC
  USING (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'finance_mpesa_connections'
  ))
  WITH CHECK (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'finance_mpesa_connections'
  ));

REVOKE ALL ON finance_mpesa_connections FROM PUBLIC, figbloom_app, figbloom_worker;
-- The API connects (INSERT) and changes, tests and disconnects (column-level UPDATE). Nothing is ever deleted.
GRANT SELECT, INSERT ON finance_mpesa_connections TO figbloom_app;
GRANT UPDATE (
  shortcode,
  environment,
  consumer_key_enc,
  consumer_secret_enc,
  passkey_enc,
  verified_at,
  last_test_outcome,
  last_tested_at,
  disconnected_at,
  disconnected_by,
  updated_by,
  updated_at
) ON finance_mpesa_connections TO figbloom_app;
GRANT SELECT ON finance_mpesa_connections TO figbloom_worker;
