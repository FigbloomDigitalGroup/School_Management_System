-- 132: higher-education course department, section room / capacity / meetings, and withdrawing an enrolment (W1.8).
-- Forward-only; 001-131 are not edited (131 is held by an open slice).
-- Design: docs/HIGHER-ED-COURSES.md.
--
-- Four hidden controls on the Courses screen had no API behind them: a course's department, a section's room and capacity,
-- a section's weekly meetings, and "Drop" on an enrolled learner. Nothing here touches the existing columns, policies or
-- functions; every existing read keeps its fields and only gains new ones.
--
--   1. he_courses.department: free text, optional, 1-100 characters when present. UPDATE is column-level and only
--      (title, department): the code and the credit hours never change after a course exists (grades and, later, GPA are
--      weighted by credit hours, so a silent edit would rewrite history).
--   2. he_sections.room and he_sections.capacity: both optional. UPDATE gains exactly those two columns next to
--      instructor_staff_id (107); the course, the term, the label and the provenance stay unchangeable. Capacity is
--      information the screens show ("12 / 30"); like the Supabase build, the database does not stop an enrolment above it.
--   3. he_section_meetings: a section's recurring weekly meetings (weekday, start, end, optional kind label and room). New
--      table with the same row security as every he_* table (ENABLE + FORCE, tenant policy, owner policy). Rows are
--      archived, never deleted (no DELETE grant), as timetable_slots (029). The same-section, same-day "no overlap" rule is
--      enforced by the API under an advisory lock, as for timetable_slots.
--   4. he_enrolments.withdrawn_at / withdrawn_by: who withdrew a learner from a section and when. The status column already
--      allows 'withdrawn' (032) but the runtime role had no UPDATE at all, so nothing could set it. UPDATE is granted on exactly
--      (status, withdrawn_at, withdrawn_by), and a guard trigger makes the withdrawal one-way and final for the runtime role:
--      it cannot re-open a withdrawn enrolment or rewrite who withdrew it. The learner, the section and the provenance stay
--      unchangeable. he_grades_guard (035) already refuses a first grade for an enrolment that is not 'enrolled'.
--
-- No SECURITY DEFINER function, no new policy that calls has_perm per row.

-- ------------------------------------------------------------------ 1. course department
ALTER TABLE he_courses
  ADD COLUMN department text,
  ADD CONSTRAINT he_courses_department_len
    CHECK (department IS NULL OR char_length(trim(department)) BETWEEN 1 AND 100);

GRANT UPDATE (title, department) ON he_courses TO figbloom_app;

-- ------------------------------------------------------------------ 2. section room and capacity
ALTER TABLE he_sections
  ADD COLUMN room text,
  ADD COLUMN capacity integer,
  ADD CONSTRAINT he_sections_room_len
    CHECK (room IS NULL OR char_length(trim(room)) BETWEEN 1 AND 64),
  ADD CONSTRAINT he_sections_capacity_range
    CHECK (capacity IS NULL OR capacity BETWEEN 1 AND 10000);

GRANT UPDATE (room, capacity) ON he_sections TO figbloom_app;

-- ------------------------------------------------------------------ 3. section meetings
CREATE TABLE he_section_meetings (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  section_id uuid NOT NULL,
  day_of_week smallint NOT NULL,
  starts_at time NOT NULL,
  ends_at time NOT NULL,
  label text,
  room text,
  active boolean NOT NULL DEFAULT true,
  archived_at timestamptz,
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT he_section_meetings_id_tenant_uniq UNIQUE (id, tenant_id),
  CONSTRAINT he_section_meetings_section_fk
    FOREIGN KEY (section_id, tenant_id)
    REFERENCES he_sections (id, tenant_id)
    ON DELETE RESTRICT,
  CONSTRAINT he_section_meetings_dow CHECK (day_of_week BETWEEN 1 AND 7),
  CONSTRAINT he_section_meetings_time_order CHECK (ends_at > starts_at),
  CONSTRAINT he_section_meetings_label_len CHECK (label IS NULL OR char_length(trim(label)) BETWEEN 1 AND 64),
  CONSTRAINT he_section_meetings_room_len CHECK (room IS NULL OR char_length(trim(room)) BETWEEN 1 AND 64),
  CONSTRAINT he_section_meetings_archive_consistency CHECK (
    (active = true AND archived_at IS NULL)
    OR (active = false AND archived_at IS NOT NULL)
  )
);

-- "The active meetings of one section, by weekday and time" (list) and the overlap check.
CREATE INDEX he_section_meetings_section_idx
  ON he_section_meetings (tenant_id, section_id, day_of_week, starts_at)
  WHERE active = true;

ALTER TABLE he_section_meetings ENABLE ROW LEVEL SECURITY;
ALTER TABLE he_section_meetings FORCE ROW LEVEL SECURITY;

CREATE POLICY he_section_meetings_tenant ON he_section_meetings
  FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

CREATE POLICY he_section_meetings_owner ON he_section_meetings
  FOR ALL TO PUBLIC
  USING (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'he_section_meetings'
  ))
  WITH CHECK (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'he_section_meetings'
  ));

GRANT SELECT, INSERT ON he_section_meetings TO figbloom_app;
GRANT UPDATE (day_of_week, starts_at, ends_at, label, room, active, archived_at, updated_at)
  ON he_section_meetings TO figbloom_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON he_section_meetings FROM figbloom_app;

-- ------------------------------------------------------------------ 4. withdrawing an enrolment
ALTER TABLE he_enrolments
  ADD COLUMN withdrawn_at timestamptz,
  ADD COLUMN withdrawn_by uuid REFERENCES users (id) ON DELETE SET NULL;

GRANT UPDATE (status, withdrawn_at, withdrawn_by) ON he_enrolments TO figbloom_app;

-- One-way and final for the runtime role. Not SECURITY DEFINER: it only reads OLD and NEW. The owner role (migrations, repairs)
-- is not restricted, so an operator can still correct a wrong withdrawal by hand.
CREATE FUNCTION public.he_enrolments_guard() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
  IF current_user <> 'figbloom_app' THEN
    RETURN NEW;
  END IF;
  IF OLD.status = 'withdrawn' THEN
    IF NEW.status IS DISTINCT FROM OLD.status
       OR NEW.withdrawn_at IS DISTINCT FROM OLD.withdrawn_at
       OR NEW.withdrawn_by IS DISTINCT FROM OLD.withdrawn_by THEN
      RAISE EXCEPTION 'A withdrawn enrolment cannot be changed' USING ERRCODE = '23514';
    END IF;
    RETURN NEW;
  END IF;
  IF NEW.status = 'withdrawn' AND NEW.withdrawn_at IS NULL THEN
    RAISE EXCEPTION 'A withdrawal needs its time' USING ERRCODE = '23514';
  END IF;
  IF NEW.status = 'enrolled' AND (NEW.withdrawn_at IS NOT NULL OR NEW.withdrawn_by IS NOT NULL) THEN
    RAISE EXCEPTION 'Only a withdrawn enrolment has a withdrawal time' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER he_enrolments_guard
  BEFORE UPDATE ON he_enrolments
  FOR EACH ROW EXECUTE FUNCTION public.he_enrolments_guard();

-- A trigger function needs no EXECUTE grant to fire; nobody may call it directly (as he_grades_guard, 035).
REVOKE ALL ON FUNCTION public.he_enrolments_guard() FROM PUBLIC;
