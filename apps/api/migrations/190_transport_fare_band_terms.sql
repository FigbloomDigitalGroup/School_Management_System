-- Transport prices that change from one term to the next (follows 184_transport_fare_bands.sql). Forward-only. No earlier migration is edited.
--   1. transport_fare_band_terms: for one fare band and one term, the price that term charges INSTEAD of the band's usual price.
--      A price left empty (NULL) means "the band's usual price" for that way of travelling, so a school only writes down what differs:
--      "Zone A: usual 3,500 two way, Term 2: 3,800". A row with both prices empty changes nothing.
--   2. Billing (a term's transport lines, its preview and the transport report) reads the term's price where there is one and the band's
--      usual price where there is not. Nothing is backfilled: until a school writes a term price, every term bills the usual price exactly
--      as before, and an invoice already written keeps the amount it was billed.
-- All additive. Nothing the CHANGELOG lists as live is removed, renamed or given other arguments or returned columns.

CREATE TABLE transport_fare_band_terms (
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  band_id uuid NOT NULL,
  term_id uuid NOT NULL,
  two_way_minor bigint,
  one_way_minor bigint,
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, band_id, term_id),
  -- RESTRICT: a band that has term prices is switched off, never removed (the application role cannot DELETE it anyway), and a term that
  -- has prices cannot be removed from under them
  CONSTRAINT transport_fare_band_terms_band_fk FOREIGN KEY (band_id, tenant_id) REFERENCES transport_fare_bands (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT transport_fare_band_terms_term_fk FOREIGN KEY (term_id, tenant_id) REFERENCES academic_terms (id, tenant_id) ON DELETE RESTRICT,
  -- whole shillings, like the band's own prices
  CONSTRAINT transport_fare_band_terms_two_way_chk CHECK (two_way_minor IS NULL OR (two_way_minor > 0 AND two_way_minor <= 100000000000 AND two_way_minor % 100 = 0)),
  CONSTRAINT transport_fare_band_terms_one_way_chk CHECK (one_way_minor IS NULL OR (one_way_minor > 0 AND one_way_minor <= 100000000000 AND one_way_minor % 100 = 0))
);
CREATE INDEX transport_fare_band_terms_term_idx ON transport_fare_band_terms (tenant_id, term_id);

-- ---------------------------------------------------------------------------------------------------
-- RLS and grants: exactly the pattern of 184. The worker reads none of this. A term price is cleared by emptying both prices (UPDATE),
-- so the application role needs no DELETE.
ALTER TABLE transport_fare_band_terms ENABLE ROW LEVEL SECURITY;
ALTER TABLE transport_fare_band_terms FORCE ROW LEVEL SECURITY;
CREATE POLICY transport_fare_band_terms_tenant ON transport_fare_band_terms FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY transport_fare_band_terms_owner ON transport_fare_band_terms FOR ALL TO PUBLIC
  USING (current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'transport_fare_band_terms'))
  WITH CHECK (current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'transport_fare_band_terms'));
GRANT SELECT, INSERT ON transport_fare_band_terms TO figbloom_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON transport_fare_band_terms FROM figbloom_app;
GRANT UPDATE (two_way_minor, one_way_minor, updated_at) ON transport_fare_band_terms TO figbloom_app;
