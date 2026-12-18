-- Transport fare bands (docs/handoffs/FEE-STRUCTURE-DESIGN.md, slice 2). Forward-only. No earlier migration is edited.
--   1. transport_fare_bands: the school's price list for transport ("Zone A: 3,500 two way"), with the sheet's list of areas for reference.
--   2. route_stops.fare_band_id: the band a stop is in (a stop with no band cannot be priced).
--   3. learner_transport.trip: a rider takes the bus both ways or one way.
--   4. finance_fees.unit_period / unit_count: a transport fee is billed per term or per month, and how many (used when source = 'transport').
-- All additive. Nothing the CHANGELOG lists as live is removed, renamed or given other arguments or returned columns.

-- ---------------------------------------------------------------------------------------------------
-- 1. fare bands
CREATE TABLE transport_fare_bands (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  name text NOT NULL,
  areas text NOT NULL DEFAULT '',
  two_way_minor bigint NOT NULL,
  one_way_minor bigint,
  active boolean NOT NULL DEFAULT true,
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT transport_fare_bands_id_tenant_uniq UNIQUE (id, tenant_id),
  CONSTRAINT transport_fare_bands_name_len CHECK (char_length(btrim(name)) BETWEEN 1 AND 80),
  CONSTRAINT transport_fare_bands_areas_len CHECK (char_length(areas) <= 1000),
  -- whole shillings, like a fee item
  CONSTRAINT transport_fare_bands_two_way_chk CHECK (two_way_minor > 0 AND two_way_minor <= 100000000000 AND two_way_minor % 100 = 0),
  CONSTRAINT transport_fare_bands_one_way_chk CHECK (one_way_minor IS NULL OR (one_way_minor > 0 AND one_way_minor <= 100000000000 AND one_way_minor % 100 = 0))
);
CREATE UNIQUE INDEX transport_fare_bands_name_uidx ON transport_fare_bands (tenant_id, lower(btrim(name)));

-- a band never moves between schools; updated_at is stamped by the database
CREATE FUNCTION public.transport_fare_bands_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF (NEW.tenant_id, NEW.created_by, NEW.created_at) IS DISTINCT FROM (OLD.tenant_id, OLD.created_by, OLD.created_at) THEN
    RAISE EXCEPTION 'a fare band cannot move' USING ERRCODE = '23514';
  END IF;
  NEW.updated_at := now();
  RETURN NEW;
END;
$$;
CREATE TRIGGER transport_fare_bands_guard BEFORE UPDATE ON transport_fare_bands
  FOR EACH ROW EXECUTE FUNCTION public.transport_fare_bands_guard();

-- ---------------------------------------------------------------------------------------------------
-- 2. a stop's band (RESTRICT: a band that stops use is deactivated, never removed; the application role cannot DELETE it anyway)
ALTER TABLE route_stops ADD COLUMN fare_band_id uuid;
ALTER TABLE route_stops
  ADD CONSTRAINT route_stops_fare_band_fk FOREIGN KEY (fare_band_id, tenant_id) REFERENCES transport_fare_bands (id, tenant_id) ON DELETE RESTRICT;
CREATE INDEX route_stops_fare_band_idx ON route_stops (tenant_id, fare_band_id) WHERE fare_band_id IS NOT NULL;

-- ---------------------------------------------------------------------------------------------------
-- 3. the rider's trip type
ALTER TABLE learner_transport ADD COLUMN trip text NOT NULL DEFAULT 'two_way';
ALTER TABLE learner_transport ADD CONSTRAINT learner_transport_trip_chk CHECK (trip IN ('two_way', 'one_way'));

-- ---------------------------------------------------------------------------------------------------
-- 4. a transport fee is billed per term or per month, and how many of them. Only a transport fee has a unit: every other fee keeps
-- 'term' and 1, and a per-term fee is one unit.
ALTER TABLE finance_fees
  ADD COLUMN unit_period text NOT NULL DEFAULT 'term',
  ADD COLUMN unit_count smallint NOT NULL DEFAULT 1;
ALTER TABLE finance_fees
  ADD CONSTRAINT finance_fees_unit_period_chk CHECK (unit_period IN ('term', 'month')),
  ADD CONSTRAINT finance_fees_unit_count_chk CHECK (unit_count BETWEEN 1 AND 12),
  ADD CONSTRAINT finance_fees_unit_source_chk CHECK ((source = 'transport' OR (unit_period = 'term' AND unit_count = 1)) AND (unit_period = 'month' OR unit_count = 1));

-- ---------------------------------------------------------------------------------------------------
-- RLS and grants: exactly the pattern of 037_finance_core.sql / 183. The worker reads none of this.
ALTER TABLE transport_fare_bands ENABLE ROW LEVEL SECURITY;
ALTER TABLE transport_fare_bands FORCE ROW LEVEL SECURITY;
CREATE POLICY transport_fare_bands_tenant ON transport_fare_bands FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id());
CREATE POLICY transport_fare_bands_owner ON transport_fare_bands FOR ALL TO PUBLIC
  USING (current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'transport_fare_bands'))
  WITH CHECK (current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relname = 'transport_fare_bands'));
GRANT SELECT, INSERT ON transport_fare_bands TO figbloom_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON transport_fare_bands FROM figbloom_app;
GRANT UPDATE (name, areas, two_way_minor, one_way_minor, active, updated_at) ON transport_fare_bands TO figbloom_app;

GRANT UPDATE (fare_band_id) ON route_stops TO figbloom_app;
GRANT UPDATE (trip) ON learner_transport TO figbloom_app;
GRANT UPDATE (unit_period, unit_count) ON finance_fees TO figbloom_app;

REVOKE ALL ON FUNCTION public.transport_fare_bands_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.transport_fare_bands_guard() FROM figbloom_app;
