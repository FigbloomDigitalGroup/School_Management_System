-- W2.14: Absent or excused marks (apps/api/docs/EXAM-ABSENCES.md).
-- Forward-only. Migrations 030 and 035 are not edited.
--
-- A learner who missed or was excused from an assessment has a mark_entries row with
-- score IS NULL, grade IS NULL and absence IN ('missed', 'excused'). It is never a 0
-- and is excluded from averages and report-card sums. Published marks remain locked
-- under OD-1 (migration 035); mark_corrections carries previous_absence / new_absence
-- so an academics writer can correct between a score and an absence with a reason.

-- ---------------------------------------------------------------- mark_entries
ALTER TABLE mark_entries
  ALTER COLUMN score DROP NOT NULL;

ALTER TABLE mark_entries
  ADD COLUMN absence text;

ALTER TABLE mark_entries
  DROP CONSTRAINT mark_entries_score_chk;

ALTER TABLE mark_entries
  ADD CONSTRAINT mark_entries_score_chk CHECK (score IS NULL OR (score >= 0 AND score <= 10000)),
  ADD CONSTRAINT mark_entries_absence_chk CHECK (absence IS NULL OR absence IN ('missed', 'excused')),
  ADD CONSTRAINT mark_entries_score_or_absence_chk CHECK (
    (score IS NOT NULL AND absence IS NULL) OR (score IS NULL AND absence IS NOT NULL)
  ),
  ADD CONSTRAINT mark_entries_absence_no_grade_chk CHECK (absence IS NULL OR grade IS NULL);

GRANT UPDATE (absence) ON mark_entries TO figbloom_app;

-- ---------------------------------------------------------------- mark_corrections (OD-1)
ALTER TABLE mark_corrections
  ALTER COLUMN new_score DROP NOT NULL;

ALTER TABLE mark_corrections
  ADD COLUMN previous_absence text,
  ADD COLUMN new_absence text;

ALTER TABLE mark_corrections
  DROP CONSTRAINT mark_corrections_score_chk;

ALTER TABLE mark_corrections
  ADD CONSTRAINT mark_corrections_score_chk CHECK (new_score IS NULL OR (new_score >= 0 AND new_score <= 10000)),
  ADD CONSTRAINT mark_corrections_previous_absence_chk CHECK (
    previous_absence IS NULL OR previous_absence IN ('missed', 'excused')
  ),
  ADD CONSTRAINT mark_corrections_new_absence_chk CHECK (
    new_absence IS NULL OR new_absence IN ('missed', 'excused')
  ),
  ADD CONSTRAINT mark_corrections_new_score_or_absence_chk CHECK (
    (new_score IS NOT NULL AND new_absence IS NULL) OR (new_score IS NULL AND new_absence IS NOT NULL)
  ),
  ADD CONSTRAINT mark_corrections_new_absence_no_grade_chk CHECK (new_absence IS NULL OR new_grade IS NULL);

-- Keep both OD-1 trigger functions SECURITY INVOKER with pinned search_path and no runtime EXECUTE grant.
CREATE OR REPLACE FUNCTION public.mark_corrections_before_insert() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_status text;
  v_score numeric;
  v_grade text;
  v_absence text;
  v_version integer;
BEGIN
  SELECT a.status INTO v_status
    FROM public.assessments a
   WHERE a.id = NEW.assessment_id AND a.tenant_id = NEW.tenant_id
   FOR SHARE;
  IF v_status IS NULL THEN
    RAISE EXCEPTION 'unknown assessment' USING ERRCODE = '23503';
  END IF;
  IF v_status = 'draft' THEN
    RAISE EXCEPTION 'A draft assessment is edited directly, not corrected' USING ERRCODE = '23514';
  END IF;
  SELECT m.score, m.grade, m.absence, m.row_version INTO v_score, v_grade, v_absence, v_version
    FROM public.mark_entries m
   WHERE m.tenant_id = NEW.tenant_id AND m.assessment_id = NEW.assessment_id AND m.learner_id = NEW.learner_id;
  IF NOT FOUND THEN
    IF NEW.previous_score IS NOT NULL
       OR NEW.previous_grade IS NOT NULL
       OR NEW.previous_absence IS NOT NULL
       OR NEW.resulting_row_version <> 1 THEN
      RAISE EXCEPTION 'The correction does not match the current mark' USING ERRCODE = 'FB409';
    END IF;
  ELSIF NEW.previous_score IS DISTINCT FROM v_score
     OR NEW.previous_grade IS DISTINCT FROM v_grade
     OR NEW.previous_absence IS DISTINCT FROM v_absence
     OR NEW.resulting_row_version <> v_version + 1 THEN
    RAISE EXCEPTION 'The correction does not match the current mark' USING ERRCODE = 'FB409';
  END IF;
  NEW.corrected_at := now();
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.mark_corrections_before_insert() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.mark_corrections_before_insert() FROM figbloom_app;

CREATE OR REPLACE FUNCTION public.mark_entries_publication_lock() RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
  v_status text;
BEGIN
  SELECT a.status INTO v_status
    FROM public.assessments a
   WHERE a.id = NEW.assessment_id AND a.tenant_id = NEW.tenant_id;
  IF v_status IS DISTINCT FROM 'draft' AND NOT EXISTS (
    SELECT 1 FROM public.mark_corrections c
     WHERE c.tenant_id = NEW.tenant_id
       AND c.assessment_id = NEW.assessment_id
       AND c.learner_id = NEW.learner_id
       AND c.resulting_row_version = NEW.row_version
       AND c.new_score IS NOT DISTINCT FROM NEW.score
       AND c.new_grade IS NOT DISTINCT FROM NEW.grade
       AND c.new_absence IS NOT DISTINCT FROM NEW.absence
  ) THEN
    RAISE EXCEPTION 'Marks of a published assessment are locked; record a correction' USING ERRCODE = '23514';
  END IF;
  IF TG_OP = 'UPDATE' AND (NEW.assessment_id, NEW.learner_id, NEW.tenant_id) IS DISTINCT FROM (OLD.assessment_id, OLD.learner_id, OLD.tenant_id) THEN
    RAISE EXCEPTION 'A mark cannot move' USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$;

REVOKE ALL ON FUNCTION public.mark_entries_publication_lock() FROM PUBLIC;
REVOKE ALL ON FUNCTION public.mark_entries_publication_lock() FROM figbloom_app;
