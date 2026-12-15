-- Forward-only. Completes remaining school modules:
--   W2.16a: subjects.learning_area_id (KICD catalogue / CBE gradebook link)
--   W2.16b/c: he_section_assessments & he_section_marks (higher-ed GPA gradebook & learner self-read)
--   W2.19: ai_chats, ai_usage_monthly, finance_ai_helper_settings.ai_enabled
--   W2.5b/c & W2.6: transport_routes.speed_limit_kph, route_stops.active
--   W2.21: timetable_coverage (independent of the 4 pending attendance migrations)
--   W2.22: activity_events (fixtures, trips, awards, results)
-- Every new tenant table has forced RLS and minimum grants to figbloom_app.

-- 1. W2.16a: Subject -> CBE learning area link
ALTER TABLE subjects
  ADD COLUMN IF NOT EXISTS learning_area_id uuid;

ALTER TABLE subjects
  ADD CONSTRAINT subjects_learning_area_fk FOREIGN KEY (learning_area_id, tenant_id)
    REFERENCES learning_areas (id, tenant_id) ON DELETE SET NULL;

GRANT UPDATE (learning_area_id) ON subjects TO figbloom_app;

-- 2. W2.16b/c: Higher-ed section assessments & marks
CREATE TABLE he_section_assessments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  section_id uuid NOT NULL,
  title text NOT NULL,
  kind text NOT NULL DEFAULT 'cat' CHECK (kind IN ('cat', 'assignment', 'exam', 'lab', 'other')),
  weight numeric(5,2) NOT NULL DEFAULT 100 CHECK (weight > 0 AND weight <= 100),
  max_score numeric(8,2) NOT NULL DEFAULT 100 CHECK (max_score > 0 AND max_score <= 10000),
  archived_at timestamptz,
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT he_section_assessments_id_tenant_uniq UNIQUE (id, tenant_id),
  CONSTRAINT he_section_assessments_section_fk FOREIGN KEY (section_id, tenant_id)
    REFERENCES he_sections (id, tenant_id) ON DELETE RESTRICT
);

CREATE TABLE he_section_marks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  section_assessment_id uuid NOT NULL,
  learner_id uuid NOT NULL,
  score numeric(8,2) NOT NULL CHECK (score >= 0),
  entered_by uuid REFERENCES users (id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT he_section_marks_uniq UNIQUE (tenant_id, section_assessment_id, learner_id),
  CONSTRAINT he_section_marks_assessment_fk FOREIGN KEY (section_assessment_id, tenant_id)
    REFERENCES he_section_assessments (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT he_section_marks_learner_fk FOREIGN KEY (learner_id, tenant_id)
    REFERENCES learners (id, tenant_id) ON DELETE RESTRICT
);

-- 3. W2.19: AI saved chats, monthly study-helper usage & school AI toggle
ALTER TABLE finance_ai_helper_settings
  ADD COLUMN IF NOT EXISTS ai_enabled boolean NOT NULL DEFAULT true;
GRANT UPDATE (ai_enabled) ON finance_ai_helper_settings TO figbloom_app;

CREATE TABLE ai_chats (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  user_id uuid NOT NULL REFERENCES users (id) ON DELETE RESTRICT,
  title text NOT NULL,
  messages jsonb NOT NULL DEFAULT '[]'::jsonb,
  archived_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT ai_chats_title_len CHECK (char_length(title) BETWEEN 1 AND 200)
);

CREATE INDEX ai_chats_user_idx ON ai_chats (tenant_id, user_id, updated_at DESC) WHERE archived_at IS NULL;

CREATE TABLE ai_usage_monthly (
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  learner_id uuid NOT NULL,
  month_key text NOT NULL CHECK (month_key ~ '^\d{4}-\d{2}$'),
  questions_count integer NOT NULL DEFAULT 0 CHECK (questions_count >= 0),
  tokens_used integer NOT NULL DEFAULT 0 CHECK (tokens_used >= 0),
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, learner_id, month_key),
  CONSTRAINT ai_usage_monthly_learner_fk FOREIGN KEY (learner_id, tenant_id)
    REFERENCES learners (id, tenant_id) ON DELETE RESTRICT
);

-- 4. W2.5b/c & W2.6: Fleet stop editor & speed limit setting
ALTER TABLE transport_routes
  ADD COLUMN IF NOT EXISTS speed_limit_kph integer CHECK (speed_limit_kph IS NULL OR speed_limit_kph BETWEEN 10 AND 160);
GRANT UPDATE (speed_limit_kph) ON transport_routes TO figbloom_app;

ALTER TABLE route_stops
  ADD COLUMN IF NOT EXISTS active boolean NOT NULL DEFAULT true;
GRANT UPDATE (name, sequence, lat, lng, active) ON route_stops TO figbloom_app;

-- 5. W2.21: Period-level timetable coverage (independent of pending attendance migrations)
CREATE TABLE timetable_coverage (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  slot_id uuid NOT NULL,
  cover_date date NOT NULL,
  absent_staff_id uuid,
  cover_staff_id uuid,
  status text NOT NULL DEFAULT 'assigned' CHECK (status IN ('needed', 'assigned', 'cancelled')),
  note text,
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT timetable_coverage_slot_fk FOREIGN KEY (slot_id, tenant_id)
    REFERENCES timetable_slots (id, tenant_id) ON DELETE RESTRICT
);

CREATE INDEX timetable_coverage_date_idx ON timetable_coverage (tenant_id, cover_date);

-- 6. W2.22: Activity events (fixtures, competitions, trips, awards, results)
CREATE TABLE activity_events (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  activity_id uuid NOT NULL,
  title text NOT NULL,
  kind text NOT NULL DEFAULT 'fixture' CHECK (kind IN ('fixture', 'competition', 'trip', 'performance', 'award', 'other')),
  event_date date NOT NULL,
  location text,
  description text NOT NULL DEFAULT '',
  results_summary text,
  archived_at timestamptz,
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT activity_events_activity_fk FOREIGN KEY (activity_id, tenant_id)
    REFERENCES activities (id, tenant_id) ON DELETE RESTRICT
);

CREATE INDEX activity_events_activity_idx ON activity_events (tenant_id, activity_id, event_date DESC) WHERE archived_at IS NULL;

-- Forced RLS and grants for all 6 new tenant tables
DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY[
    'he_section_assessments',
    'he_section_marks',
    'ai_chats',
    'ai_usage_monthly',
    'timetable_coverage',
    'activity_events'
  ] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY %I ON %I FOR ALL TO figbloom_app USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id())',
      t || '_tenant', t
    );
    EXECUTE format(
      'CREATE POLICY %I ON %I FOR ALL TO PUBLIC USING (current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ''public'' AND c.relname = %L)) WITH CHECK (current_user = (SELECT pg_get_userbyid(c.relowner) FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = ''public'' AND c.relname = %L))',
      t || '_owner', t, t, t
    );
    EXECUTE format('GRANT SELECT, INSERT, UPDATE ON %I TO figbloom_app', t);
    EXECUTE format('REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON %I FROM figbloom_app', t);
  END LOOP;
END $$;
