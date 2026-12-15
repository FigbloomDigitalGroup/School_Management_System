-- Playgroup: a new class level with exactly one year (form_level 1), the year before Pre-primary 1. Forward-only.
-- Widening only: classes, subjects and learning areas may now carry education_level 'playgroup'. The five CHECKs that
-- list the levels (079 for classes and learning areas, 101 for subjects) are dropped and re-added under the same names
-- with 'playgroup' added; every row that was valid stays valid. Preserves 001-178 unchanged (the runner ignores the gap at
-- 179). No new column, table, function, grant, policy or view; pre-primary keeps years 1-2 and primary 1-6.
-- Not touched: classes_form_level_range, subjects_form_level_range_chk and learning_areas_grade_band_chk already allow
-- year 1, and curriculum_reference_entries gets no Playgroup rows. The API checks the same rule first
-- (modules/academics/structure.ts, LEVEL_YEAR); these CHECKs are the last line.

ALTER TABLE classes
  DROP CONSTRAINT classes_education_level_chk,
  DROP CONSTRAINT classes_level_year_chk,
  ADD CONSTRAINT classes_education_level_chk CHECK (
    education_level IS NULL
    OR education_level IN (
      'playgroup', 'pre_primary', 'primary', 'junior_secondary', 'senior_school', 'secondary'
    )
  ),
  ADD CONSTRAINT classes_level_year_chk CHECK (
    education_level IS NULL
    OR form_level IS NULL
    OR (
      (education_level = 'playgroup' AND form_level = 1)
      OR (education_level = 'pre_primary' AND form_level BETWEEN 1 AND 2)
      OR (education_level = 'primary' AND form_level BETWEEN 1 AND 6)
      OR (education_level = 'junior_secondary' AND form_level BETWEEN 7 AND 9)
      OR (education_level = 'senior_school' AND form_level BETWEEN 10 AND 12)
      OR (education_level = 'secondary' AND form_level BETWEEN 1 AND 4)
    )
  );

ALTER TABLE subjects
  DROP CONSTRAINT subjects_education_level_chk,
  DROP CONSTRAINT subjects_level_year_chk,
  ADD CONSTRAINT subjects_education_level_chk CHECK (
    education_level IS NULL
    OR education_level IN ('playgroup', 'pre_primary', 'primary', 'junior_secondary', 'senior_school', 'secondary')
  ),
  ADD CONSTRAINT subjects_level_year_chk CHECK (
    education_level IS NULL
    OR (education_level = 'playgroup'
      AND (min_form_level IS NULL OR min_form_level = 1)
      AND (max_form_level IS NULL OR max_form_level = 1))
    OR (education_level = 'pre_primary'
      AND (min_form_level IS NULL OR min_form_level BETWEEN 1 AND 2)
      AND (max_form_level IS NULL OR max_form_level BETWEEN 1 AND 2))
    OR (education_level = 'primary'
      AND (min_form_level IS NULL OR min_form_level BETWEEN 1 AND 6)
      AND (max_form_level IS NULL OR max_form_level BETWEEN 1 AND 6))
    OR (education_level = 'junior_secondary'
      AND (min_form_level IS NULL OR min_form_level BETWEEN 7 AND 9)
      AND (max_form_level IS NULL OR max_form_level BETWEEN 7 AND 9))
    OR (education_level = 'senior_school'
      AND (min_form_level IS NULL OR min_form_level BETWEEN 10 AND 12)
      AND (max_form_level IS NULL OR max_form_level BETWEEN 10 AND 12))
    OR (education_level = 'secondary'
      AND (min_form_level IS NULL OR min_form_level BETWEEN 1 AND 4)
      AND (max_form_level IS NULL OR max_form_level BETWEEN 1 AND 4))
  );

ALTER TABLE learning_areas
  DROP CONSTRAINT learning_areas_education_level_chk,
  ADD CONSTRAINT learning_areas_education_level_chk CHECK (
    education_level IS NULL
    OR education_level IN (
      'playgroup', 'pre_primary', 'primary', 'junior_secondary', 'senior_school', 'secondary'
    )
  );
