-- Decision #1: One Kenya public-holiday calendar for all schools, plus per-school days off.
--
-- public_holidays: platform-wide statutory calendar (default KE). Read-only for figbloom_app via RLS SELECT policy;
-- writes go exclusively through SECURITY DEFINER functions gated to super_admin (platform.holidays.manage).
--
-- school_days_off: tenant-isolated custom closures / mid-term breaks / school holidays with forced RLS and column-level
-- UPDATE grants (no DELETE; archived_at soft-archive).
-- Forward-only.

INSERT INTO permissions (code, description) VALUES
  ('platform.holidays.manage', 'Platform: add, update or remove shared statutory public holidays')
ON CONFLICT (code) DO NOTHING;

INSERT INTO role_permissions (role, permission_code) VALUES
  ('super_admin', 'platform.holidays.manage')
ON CONFLICT (role, permission_code) DO NOTHING;

CREATE TABLE public.public_holidays (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  country_code text NOT NULL DEFAULT 'KE' CHECK (country_code ~ '^[A-Z]{2}$'),
  holiday_date date NOT NULL,
  name         text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  created_at   timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT public_holidays_country_date_uidx UNIQUE (country_code, holiday_date)
);

CREATE INDEX public_holidays_country_date_idx ON public.public_holidays (country_code, holiday_date);

-- Seed Kenya 2027 statutory public holidays (idempotent).
INSERT INTO public.public_holidays (country_code, holiday_date, name) VALUES
  ('KE', DATE '2027-01-01', 'New Year''s Day'),
  ('KE', DATE '2027-03-26', 'Good Friday'),
  ('KE', DATE '2027-03-29', 'Easter Monday'),
  ('KE', DATE '2027-05-01', 'Labour Day'),
  ('KE', DATE '2027-06-01', 'Madaraka Day'),
  ('KE', DATE '2027-10-10', 'Mazingira Day'),
  ('KE', DATE '2027-10-20', 'Mashujaa Day'),
  ('KE', DATE '2027-12-12', 'Jamhuri Day'),
  ('KE', DATE '2027-12-25', 'Christmas Day'),
  ('KE', DATE '2027-12-26', 'Boxing Day')
ON CONFLICT (country_code, holiday_date) DO NOTHING;

ALTER TABLE public.public_holidays ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.public_holidays FORCE ROW LEVEL SECURITY;

CREATE POLICY public_holidays_read ON public.public_holidays
  FOR SELECT TO figbloom_app
  USING (true);

CREATE POLICY public_holidays_owner ON public.public_holidays
  FOR ALL TO PUBLIC
  USING (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'public_holidays'
  ))
  WITH CHECK (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'public_holidays'
  ));

REVOKE ALL ON public.public_holidays FROM PUBLIC, figbloom_app, figbloom_worker;
GRANT SELECT ON public.public_holidays TO figbloom_app;

-- Platform-only write functions for public_holidays.
CREATE FUNCTION public.platform_upsert_public_holiday(
  p_country_code text,
  p_holiday_date date,
  p_name text
)
RETURNS uuid
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor uuid := public.app_current_user_id();
  v_country text := upper(btrim(coalesce(p_country_code, '')));
  v_name text := btrim(coalesce(p_name, ''));
  v_id uuid;
BEGIN
  IF v_actor IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.platform_roles pr WHERE pr.user_id = v_actor AND pr.role = 'super_admin'
  ) THEN
    RAISE EXCEPTION 'super administrator required' USING ERRCODE = '42501';
  END IF;
  IF v_country !~ '^[A-Z]{2}$' OR p_holiday_date IS NULL OR char_length(v_name) NOT BETWEEN 1 AND 120 THEN
    RAISE EXCEPTION 'invalid public holiday' USING ERRCODE = '22023';
  END IF;

  INSERT INTO public.public_holidays (country_code, holiday_date, name)
  VALUES (v_country, p_holiday_date, v_name)
  ON CONFLICT (country_code, holiday_date) DO UPDATE SET name = EXCLUDED.name
  RETURNING id INTO v_id;

  INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail)
  VALUES (
    v_actor,
    NULL,
    'platform.public_holiday.upserted',
    jsonb_build_object('holidayId', v_id, 'countryCode', v_country, 'holidayDate', p_holiday_date::text)
  );
  RETURN v_id;
END
$$;

REVOKE ALL ON FUNCTION public.platform_upsert_public_holiday(text, date, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_upsert_public_holiday(text, date, text) TO figbloom_app;

CREATE FUNCTION public.platform_delete_public_holiday(p_holiday_id uuid)
RETURNS boolean
LANGUAGE plpgsql
VOLATILE
SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_actor uuid := public.app_current_user_id();
  v_deleted uuid;
  v_country text;
  v_date date;
BEGIN
  IF v_actor IS NULL OR NOT EXISTS (
    SELECT 1 FROM public.platform_roles pr WHERE pr.user_id = v_actor AND pr.role = 'super_admin'
  ) THEN
    RAISE EXCEPTION 'super administrator required' USING ERRCODE = '42501';
  END IF;
  IF p_holiday_id IS NULL THEN
    RAISE EXCEPTION 'holiday id required' USING ERRCODE = '22023';
  END IF;

  DELETE FROM public.public_holidays
   WHERE id = p_holiday_id
  RETURNING id, country_code, holiday_date INTO v_deleted, v_country, v_date;

  IF v_deleted IS NULL THEN
    RETURN false;
  END IF;

  INSERT INTO public.security_audit_events (actor_user_id, tenant_id, event_type, detail)
  VALUES (
    v_actor,
    NULL,
    'platform.public_holiday.deleted',
    jsonb_build_object('holidayId', v_deleted, 'countryCode', v_country, 'holidayDate', v_date::text)
  );
  RETURN true;
END
$$;

REVOKE ALL ON FUNCTION public.platform_delete_public_holiday(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.platform_delete_public_holiday(uuid) TO figbloom_app;

-- Per-school custom days off (mid-term breaks, school closures, founder's day, etc.).
CREATE TABLE public.school_days_off (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES public.tenants (id) ON DELETE RESTRICT,
  starts_on   date NOT NULL,
  ends_on     date NOT NULL,
  name        text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 120),
  kind        text NOT NULL DEFAULT 'school_holiday' CHECK (kind IN ('school_holiday', 'mid_term', 'closure', 'other')),
  created_by  uuid REFERENCES public.users (id) ON DELETE SET NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  CONSTRAINT school_days_off_dates_chk CHECK (ends_on >= starts_on)
);

CREATE INDEX school_days_off_tenant_dates_idx ON public.school_days_off (tenant_id, starts_on, ends_on) WHERE archived_at IS NULL;

ALTER TABLE public.school_days_off ENABLE ROW LEVEL SECURITY;
ALTER TABLE public.school_days_off FORCE ROW LEVEL SECURITY;

CREATE POLICY school_days_off_tenant ON public.school_days_off
  FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

CREATE POLICY school_days_off_owner ON public.school_days_off
  FOR ALL TO PUBLIC
  USING (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'school_days_off'
  ))
  WITH CHECK (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'school_days_off'
  ));

REVOKE ALL ON public.school_days_off FROM PUBLIC, figbloom_app, figbloom_worker;
GRANT SELECT, INSERT ON public.school_days_off TO figbloom_app;
GRANT UPDATE (starts_on, ends_on, name, kind, archived_at) ON public.school_days_off TO figbloom_app;
