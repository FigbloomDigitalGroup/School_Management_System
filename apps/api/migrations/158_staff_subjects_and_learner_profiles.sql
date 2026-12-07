-- Forward-only. Staff subjects (W2.8), learner home/bio/health profile fields and bio approval requests (W2.7a-d),
-- and avatar/logo object links on staff_members, learners and school_profiles (F4).
-- Forced RLS on every new tenant table; minimum column-level grants to figbloom_app.

-- 1. Staff subjects (W2.8): which subjects a teacher can teach.
CREATE TABLE staff_subjects (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  staff_id uuid NOT NULL,
  subject_id uuid NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT staff_subjects_uniq UNIQUE (tenant_id, staff_id, subject_id),
  CONSTRAINT staff_subjects_staff_fk FOREIGN KEY (staff_id, tenant_id)
    REFERENCES staff_members (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT staff_subjects_subject_fk FOREIGN KEY (subject_id, tenant_id)
    REFERENCES subjects (id, tenant_id) ON DELETE RESTRICT
);

CREATE INDEX staff_subjects_staff_idx ON staff_subjects (tenant_id, staff_id);

ALTER TABLE staff_subjects ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_subjects FORCE ROW LEVEL SECURITY;

CREATE POLICY staff_subjects_tenant ON staff_subjects FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

CREATE POLICY staff_subjects_owner ON staff_subjects FOR ALL TO PUBLIC
  USING (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'staff_subjects'
  ))
  WITH CHECK (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'staff_subjects'
  ));

GRANT SELECT, INSERT, DELETE ON staff_subjects TO figbloom_app;
REVOKE UPDATE, TRUNCATE, REFERENCES, TRIGGER ON staff_subjects FROM figbloom_app;

-- 2. Learner home, bio data and avatar fields (W2.7a, W2.7c, F4).
ALTER TABLE learners
  ADD COLUMN IF NOT EXISTS home_address text,
  ADD COLUMN IF NOT EXISTS home_landmark text,
  ADD COLUMN IF NOT EXISTS home_lat double precision,
  ADD COLUMN IF NOT EXISTS home_lng double precision,
  ADD COLUMN IF NOT EXISTS birth_cert_no text,
  ADD COLUMN IF NOT EXISTS upi_no text,
  ADD COLUMN IF NOT EXISTS nationality text,
  ADD COLUMN IF NOT EXISTS religion text,
  ADD COLUMN IF NOT EXISTS previous_school text,
  ADD COLUMN IF NOT EXISTS bio_updated_at timestamptz,
  ADD COLUMN IF NOT EXISTS bio_updated_by uuid REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS avatar_object_id uuid;

ALTER TABLE learners
  ADD CONSTRAINT learners_home_address_len CHECK (home_address IS NULL OR char_length(home_address) <= 300),
  ADD CONSTRAINT learners_home_landmark_len CHECK (home_landmark IS NULL OR char_length(home_landmark) <= 200),
  ADD CONSTRAINT learners_birth_cert_len CHECK (birth_cert_no IS NULL OR char_length(birth_cert_no) <= 30),
  ADD CONSTRAINT learners_upi_len CHECK (upi_no IS NULL OR char_length(upi_no) <= 20),
  ADD CONSTRAINT learners_nationality_len CHECK (nationality IS NULL OR char_length(nationality) <= 80),
  ADD CONSTRAINT learners_religion_len CHECK (religion IS NULL OR char_length(religion) <= 80),
  ADD CONSTRAINT learners_prev_school_len CHECK (previous_school IS NULL OR char_length(previous_school) <= 160);

GRANT UPDATE (
  home_address, home_landmark, home_lat, home_lng,
  birth_cert_no, upi_no, nationality, religion, previous_school,
  bio_updated_at, bio_updated_by, avatar_object_id
) ON learners TO figbloom_app;

-- 3. Learner bio data approval requests (W2.7c).
CREATE TABLE learner_bio_requests (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  learner_id uuid NOT NULL,
  requested_by uuid REFERENCES users (id) ON DELETE SET NULL,
  changes jsonb NOT NULL,
  previous jsonb NOT NULL DEFAULT '{}'::jsonb,
  status text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'approved', 'rejected', 'withdrawn')),
  decided_by uuid REFERENCES users (id) ON DELETE SET NULL,
  decided_at timestamptz,
  note text,
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT learner_bio_requests_learner_fk FOREIGN KEY (learner_id, tenant_id)
    REFERENCES learners (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT learner_bio_requests_note_len CHECK (note IS NULL OR char_length(note) <= 500)
);

CREATE INDEX learner_bio_requests_pending_idx
  ON learner_bio_requests (tenant_id, status, created_at)
  WHERE status = 'pending';

ALTER TABLE learner_bio_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE learner_bio_requests FORCE ROW LEVEL SECURITY;

CREATE POLICY learner_bio_requests_tenant ON learner_bio_requests FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

CREATE POLICY learner_bio_requests_owner ON learner_bio_requests FOR ALL TO PUBLIC
  USING (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'learner_bio_requests'
  ))
  WITH CHECK (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'learner_bio_requests'
  ));

GRANT SELECT, INSERT ON learner_bio_requests TO figbloom_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON learner_bio_requests FROM figbloom_app;
GRANT UPDATE (status, decided_by, decided_at, note) ON learner_bio_requests TO figbloom_app;

-- 4. Extended learner health profile fields (W2.7b).
ALTER TABLE learner_health_profiles
  ADD COLUMN IF NOT EXISTS medications text,
  ADD COLUMN IF NOT EXISTS special_needs text,
  ADD COLUMN IF NOT EXISTS doctor_name text,
  ADD COLUMN IF NOT EXISTS doctor_phone text,
  ADD COLUMN IF NOT EXISTS emergency_name text,
  ADD COLUMN IF NOT EXISTS emergency_relationship text,
  ADD COLUMN IF NOT EXISTS emergency_phone text;

GRANT UPDATE (
  medications, special_needs, doctor_name, doctor_phone,
  emergency_name, emergency_relationship, emergency_phone
) ON learner_health_profiles TO figbloom_app;

-- 5. Staff avatar and school crest object links (F4).
ALTER TABLE staff_members
  ADD COLUMN IF NOT EXISTS avatar_object_id uuid;
GRANT UPDATE (avatar_object_id) ON staff_members TO figbloom_app;

ALTER TABLE school_profiles
  ADD COLUMN IF NOT EXISTS logo_object_id uuid;
GRANT UPDATE (logo_object_id) ON school_profiles TO figbloom_app;
