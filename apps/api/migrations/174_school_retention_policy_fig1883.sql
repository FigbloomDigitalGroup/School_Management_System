-- Forward-only. Phase 3 FIG-1883 school data retention policy configuration.
-- Forced RLS + tenant/owner policies + column-level UPDATE grants only (no DELETE).

CREATE TABLE school_retention_policies (
  tenant_id uuid PRIMARY KEY REFERENCES tenants (id) ON DELETE RESTRICT,
  audit_retention_days integer NOT NULL DEFAULT 2555 CHECK (audit_retention_days BETWEEN 365 AND 3650),
  attendance_retention_days integer NOT NULL DEFAULT 2555 CHECK (attendance_retention_days BETWEEN 365 AND 3650),
  finance_retention_days integer NOT NULL DEFAULT 2555 CHECK (finance_retention_days BETWEEN 1825 AND 3650),
  learner_records_retention_days integer NOT NULL DEFAULT 3650 CHECK (learner_records_retention_days BETWEEN 1825 AND 7300),
  visitor_log_retention_days integer NOT NULL DEFAULT 365 CHECK (visitor_log_retention_days BETWEEN 30 AND 1825),
  auto_archive_enabled boolean NOT NULL DEFAULT false,
  updated_by uuid REFERENCES users (id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE school_retention_policies ENABLE ROW LEVEL SECURITY;
ALTER TABLE school_retention_policies FORCE ROW LEVEL SECURITY;

CREATE POLICY school_retention_policies_tenant ON school_retention_policies
  FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

CREATE POLICY school_retention_policies_owner ON school_retention_policies
  FOR ALL TO PUBLIC
  USING (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'school_retention_policies'
  ))
  WITH CHECK (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'school_retention_policies'
  ));

REVOKE ALL ON school_retention_policies FROM PUBLIC, figbloom_app, figbloom_worker;
GRANT SELECT, INSERT ON school_retention_policies TO figbloom_app;
GRANT UPDATE (
  audit_retention_days,
  attendance_retention_days,
  finance_retention_days,
  learner_records_retention_days,
  visitor_log_retention_days,
  auto_archive_enabled,
  updated_by,
  updated_at
) ON school_retention_policies TO figbloom_app;
