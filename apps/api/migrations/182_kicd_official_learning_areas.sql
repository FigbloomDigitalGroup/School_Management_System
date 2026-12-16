-- KICD learning areas for every level, so "Add from KICD" on the Subjects page offers each one a Kenyan school can teach today.
-- Forward-only, data only: adds platform (tenant_id NULL) rows to curriculum_reference_entries under the existing platform provenance
-- (079). No table, column, constraint, function, grant, policy or view changes, and no existing row is touched (ON CONFLICT DO NOTHING
-- on the table's own unique key). Preserves 001-181 unchanged.
--
-- Where the names come from (read 16 December 2026): KICD's own published lists of curriculum designs (Lower Primary, Upper Primary,
-- Junior School and Senior School pages on kicd.ac.ke), KICD's rationalised lesson allocation for Pre-Primary to Junior School and its
-- Senior School pathways, tracks and subject list (KICD, "Curriculum Development for Senior School", April 2025), and KICD's addendum
-- of 16 December 2025 for the four Senior School core learning areas (English, Kiswahili, Core or Essential Mathematics, CSL).
-- Only titles, levels, years and (Senior School) pathways are stored. The designs themselves are view-only on KICD's site and their
-- strands and outcomes were not read, so every row stays 'unverified' and says so, as the nine rows of 084 do.
--
-- The 32-character limit matters: a school's own learning area takes the entry's code as its code (learning_areas_code_len), so a longer
-- code here would make "Add" fail for every school. The check at the end refuses the migration if one is longer.

INSERT INTO curriculum_reference_entries (
  provenance_id, entry_kind, code, title, body, education_level, grade_band, pathway,
  source_organisation, source_title, source_uri, publication_or_version, retrieved_at,
  verification_status, known_limitations
)
SELECT
  'a1000000-0000-4000-8000-000000000001', 'learning_area', v.code, v.title, v.body, v.education_level, v.grade_band, v.pathway,
  'Kenya Institute of Curriculum Development (KICD)', s.source_title, s.source_uri, 'progressive-reference-2026-12', DATE '2026-12-16',
  'unverified',
  'Learning-area title only, taken from KICD''s published list of designs (read 16 December 2026). Strands and specific learning outcomes are not seeded: the designs are view-only on KICD''s site and were not read for content.'
    || COALESCE(' ' || v.note, '')
FROM (VALUES
  -- ------------------------------------------------------------------ Pre-Primary (PP1-PP2): five activity areas, 25 lessons
  ('kicd_pp_creative', 'Creative Activities', NULL, 'pre_primary', 'PP1-PP2', NULL, 'pp',
   'KICD''s April 2025 slides name it "Creative Activities (formerly Movement and Creative Activities)".'),
  ('kicd_pp_environmental', 'Environmental Activities', NULL, 'pre_primary', 'PP1-PP2', NULL, 'pp', NULL),
  ('kicd_pp_religious', 'Religious Education Activities', NULL, 'pre_primary', 'PP1-PP2', NULL, 'pp',
   'KICD''s April 2025 slides write "Religious Activities" for this area.'),

  -- ------------------------------------------------------------------ Primary: Lower (Grade 1-3, 7 areas) and Upper (Grade 4-6, 8 areas)
  ('kicd_pri_cre', 'Christian Religious Education', 'Religious Education is one learning area with three designs: Christian, Islamic and Hindu.', 'primary', 'Grade 1-6', NULL, 'pri', NULL),
  ('kicd_pri_ire', 'Islamic Religious Education', 'Religious Education is one learning area with three designs: Christian, Islamic and Hindu.', 'primary', 'Grade 1-6', NULL, 'pri', NULL),
  ('kicd_pri_hre', 'Hindu Religious Education', 'Religious Education is one learning area with three designs: Christian, Islamic and Hindu.', 'primary', 'Grade 1-6', NULL, 'pri', NULL),
  ('kicd_pri_indigenous_language', 'Indigenous Language', 'Indigenous Language Activities in Grades 1-3 (2 lessons a week); a non-formal programme in Grades 4-6.', 'primary', 'Grade 1-6', NULL, 'pri', NULL),
  ('kicd_pri_environmental', 'Environmental Activities', 'Includes Hygiene and Nutrition Activities since the 2023 rationalisation.', 'primary', 'Grade 1-3', NULL, 'lp', NULL),
  ('kicd_pri_creative_activities', 'Creative Activities', 'Art, Craft, Music and Physical Education (7 lessons a week).', 'primary', 'Grade 1-3', NULL, 'lp', NULL),
  ('kicd_pri_social_studies', 'Social Studies', NULL, 'primary', 'Grade 4-6', NULL, 'up', NULL),
  ('kicd_pri_agriculture', 'Agriculture', 'Includes Nutrition: Home Science was folded into it in 2023. Some KICD papers call it "Agriculture and Nutrition".', 'primary', 'Grade 4-6', NULL, 'up', NULL),
  ('kicd_pri_creative_arts', 'Creative Arts', 'Art and Craft, Music and Physical Education.', 'primary', 'Grade 4-6', NULL, 'up', NULL),
  ('kicd_pri_arabic', 'Arabic', 'A non-formal foreign-language programme.', 'primary', 'Grade 4-6', NULL, 'up', 'Not examined.'),
  ('kicd_pri_french', 'French', 'A non-formal foreign-language programme.', 'primary', 'Grade 4-6', NULL, 'up', 'Not examined.'),
  ('kicd_pri_german', 'German', 'A non-formal foreign-language programme.', 'primary', 'Grade 4-6', NULL, 'up', 'Not examined.'),
  ('kicd_pri_mandarin', 'Mandarin', 'A non-formal foreign-language programme.', 'primary', 'Grade 4-6', NULL, 'up', 'Not examined.'),

  -- ------------------------------------------------------------------ Junior School (Grade 7-9): nine learning areas, all compulsory, plus language programmes
  ('kicd_js_english', 'English', NULL, 'junior_secondary', 'Grade 7-9', NULL, 'js', NULL),
  ('kicd_js_kiswahili', 'Kiswahili', 'Kiswahili / Kenya Sign Language.', 'junior_secondary', 'Grade 7-9', NULL, 'js', NULL),
  ('kicd_js_math', 'Mathematics', NULL, 'junior_secondary', 'Grade 7-9', NULL, 'js', NULL),
  ('kicd_js_pre_technical', 'Pre-Technical Studies', 'Includes Business Studies and Computer Studies since the 2023 rationalisation.', 'junior_secondary', 'Grade 7-9', NULL, 'js', NULL),
  ('kicd_js_agriculture', 'Agriculture', 'Includes Home Science since the 2023 rationalisation. Some KICD papers call it "Agriculture and Nutrition".', 'junior_secondary', 'Grade 7-9', NULL, 'js', NULL),
  ('kicd_js_creative_arts_sports', 'Creative Arts and Sports', 'Physical Education and Sports, Visual Arts and Performing Arts together.', 'junior_secondary', 'Grade 7-9', NULL, 'js', NULL),
  ('kicd_js_cre', 'Christian Religious Education', 'Religious Education is one learning area with three designs: Christian, Islamic and Hindu.', 'junior_secondary', 'Grade 7-9', NULL, 'js',
   'KICD''s page listed no Grade 9 Christian Religious Education design when it was read.'),
  ('kicd_js_ire', 'Islamic Religious Education', 'Religious Education is one learning area with three designs: Christian, Islamic and Hindu.', 'junior_secondary', 'Grade 7-9', NULL, 'js', NULL),
  ('kicd_js_hre', 'Hindu Religious Education', 'Religious Education is one learning area with three designs: Christian, Islamic and Hindu.', 'junior_secondary', 'Grade 7-9', NULL, 'js', NULL),
  ('kicd_js_indigenous_language', 'Indigenous Language', 'A non-formal programme.', 'junior_secondary', 'Grade 7-9', NULL, 'js', 'Not examined.'),
  ('kicd_js_arabic', 'Arabic', 'A non-formal foreign-language programme.', 'junior_secondary', 'Grade 7-9', NULL, 'js', 'Not examined.'),
  ('kicd_js_french', 'French', 'A non-formal foreign-language programme.', 'junior_secondary', 'Grade 7-9', NULL, 'js', 'Not examined.'),
  ('kicd_js_german', 'German', 'A non-formal foreign-language programme.', 'junior_secondary', 'Grade 7-9', NULL, 'js', 'Not examined.'),
  ('kicd_js_mandarin', 'Mandarin', 'A non-formal foreign-language programme.', 'junior_secondary', 'Grade 7-9', NULL, 'js', 'Not examined.'),

  -- ------------------------------------------------------------------ Senior School (Grade 10-12): core and for every learner (no pathway)
  ('kicd_ss_english', 'English', 'Core.', 'senior_school', 'Grade 10-12', NULL, 'ss', NULL),
  ('kicd_ss_kiswahili', 'Kiswahili', 'Core. Kiswahili / Kenya Sign Language.', 'senior_school', 'Grade 10-12', NULL, 'ss', NULL),
  ('kicd_ss_core_math', 'Core Mathematics', 'Core: the Mathematics a learner on the STEM pathway takes. KICD''s April 2025 slides listed Mathematics under STEM instead; its December 2025 addendum makes it core.', 'senior_school', 'Grade 10-12', NULL, 'ss', NULL),
  ('kicd_ss_essential_math', 'Essential Mathematics', 'Core: the Mathematics a learner on the Social Sciences or the Arts and Sports Science pathway takes.', 'senior_school', 'Grade 10-12', NULL, 'ss', NULL),
  ('kicd_ss_pe', 'Physical Education', 'Timetabled for every learner (3 lessons a week). KICD''s April 2025 slides list it as core; its December 2025 addendum no longer does.', 'senior_school', 'Grade 10-12', NULL, 'ss', NULL),
  ('kicd_ss_ict', 'ICT', 'ICT skills are offered to every learner (2 lessons a week). Computer Studies is a separate STEM subject.', 'senior_school', 'Grade 10-12', NULL, 'ss', NULL),

  -- ------------------------------------------------------------------ Senior School: Arts and Sports Science pathway
  ('kicd_ss_sports_recreation', 'Sports and Recreation', 'Track: Sports Science.', 'senior_school', 'Grade 10-12', 'arts_sports', 'ss', NULL),
  ('kicd_ss_music_dance', 'Music and Dance', 'Track: Arts.', 'senior_school', 'Grade 10-12', 'arts_sports', 'ss', NULL),
  ('kicd_ss_theatre_film', 'Theatre and Film', 'Track: Arts.', 'senior_school', 'Grade 10-12', 'arts_sports', 'ss', NULL),
  ('kicd_ss_fine_arts', 'Fine Arts', 'Track: Arts.', 'senior_school', 'Grade 10-12', 'arts_sports', 'ss', NULL),

  -- ------------------------------------------------------------------ Senior School: Social Sciences pathway
  ('kicd_ss_literature_english', 'Literature in English', 'Track: Languages and Literature.', 'senior_school', 'Grade 10-12', 'social_sciences', 'ss', NULL),
  ('kicd_ss_indigenous_languages', 'Indigenous Languages', 'Track: Languages and Literature.', 'senior_school', 'Grade 10-12', 'social_sciences', 'ss', NULL),
  ('kicd_ss_fasihi_kiswahili', 'Fasihi ya Kiswahili', 'Track: Languages and Literature.', 'senior_school', 'Grade 10-12', 'social_sciences', 'ss', NULL),
  ('kicd_ss_sign_language', 'Sign Language', 'Track: Languages and Literature.', 'senior_school', 'Grade 10-12', 'social_sciences', 'ss',
   'On KICD''s Senior School subject list, but KICD''s design page showed no Sign Language design when it was read.'),
  ('kicd_ss_arabic', 'Arabic', 'Track: Languages and Literature.', 'senior_school', 'Grade 10-12', 'social_sciences', 'ss', NULL),
  ('kicd_ss_french', 'French', 'Track: Languages and Literature.', 'senior_school', 'Grade 10-12', 'social_sciences', 'ss', NULL),
  ('kicd_ss_german', 'German', 'Track: Languages and Literature.', 'senior_school', 'Grade 10-12', 'social_sciences', 'ss', NULL),
  ('kicd_ss_mandarin', 'Mandarin Chinese', 'Track: Languages and Literature.', 'senior_school', 'Grade 10-12', 'social_sciences', 'ss', NULL),
  ('kicd_ss_cre', 'Christian Religious Education', 'Track: Humanities and Business Studies.', 'senior_school', 'Grade 10-12', 'social_sciences', 'ss', NULL),
  ('kicd_ss_ire', 'Islamic Religious Education', 'Track: Humanities and Business Studies.', 'senior_school', 'Grade 10-12', 'social_sciences', 'ss', NULL),
  ('kicd_ss_hre', 'Hindu Religious Education', 'Track: Humanities and Business Studies.', 'senior_school', 'Grade 10-12', 'social_sciences', 'ss', NULL),
  ('kicd_ss_business_studies', 'Business Studies', 'Track: Humanities and Business Studies.', 'senior_school', 'Grade 10-12', 'social_sciences', 'ss', NULL),
  ('kicd_ss_history_citizenship', 'History and Citizenship', 'Track: Humanities and Business Studies.', 'senior_school', 'Grade 10-12', 'social_sciences', 'ss', NULL),
  ('kicd_ss_geography', 'Geography', 'Track: Humanities and Business Studies.', 'senior_school', 'Grade 10-12', 'social_sciences', 'ss', NULL),

  -- ------------------------------------------------------------------ Senior School: STEM pathway
  ('kicd_ss_biology', 'Biology', 'Track: Pure Sciences.', 'senior_school', 'Grade 10-12', 'stem', 'ss', NULL),
  ('kicd_ss_chemistry', 'Chemistry', 'Track: Pure Sciences.', 'senior_school', 'Grade 10-12', 'stem', 'ss', NULL),
  ('kicd_ss_physics', 'Physics', 'Track: Pure Sciences.', 'senior_school', 'Grade 10-12', 'stem', 'ss', NULL),
  ('kicd_ss_general_science', 'General Science', 'Track: Pure Sciences.', 'senior_school', 'Grade 10-12', 'stem', 'ss', NULL),
  ('kicd_ss_agriculture', 'Agriculture', 'Track: Applied Sciences.', 'senior_school', 'Grade 10-12', 'stem', 'ss', NULL),
  ('kicd_ss_computer_studies', 'Computer Studies', 'Track: Applied Sciences.', 'senior_school', 'Grade 10-12', 'stem', 'ss', NULL),
  ('kicd_ss_home_science', 'Home Science', 'Track: Applied Sciences.', 'senior_school', 'Grade 10-12', 'stem', 'ss', NULL),
  ('kicd_ss_aviation', 'Aviation', 'Track: Technical Studies.', 'senior_school', 'Grade 10-12', 'stem', 'ss', NULL),
  ('kicd_ss_building_construction', 'Building and Construction', 'Track: Technical Studies.', 'senior_school', 'Grade 10-12', 'stem', 'ss', NULL),
  ('kicd_ss_electricity', 'Electricity', 'Track: Technical Studies.', 'senior_school', 'Grade 10-12', 'stem', 'ss', NULL),
  ('kicd_ss_metalwork', 'Metalwork', 'Track: Technical Studies.', 'senior_school', 'Grade 10-12', 'stem', 'ss', NULL),
  ('kicd_ss_power_mechanics', 'Power Mechanics', 'Track: Technical Studies.', 'senior_school', 'Grade 10-12', 'stem', 'ss', NULL),
  ('kicd_ss_woodwork', 'Woodwork', 'Track: Technical Studies. KICD''s December 2025 addendum calls it "Wood Technology".', 'senior_school', 'Grade 10-12', 'stem', 'ss', NULL),
  ('kicd_ss_media_technology', 'Media Technology', 'Track: Technical Studies. Offered in selected schools only.', 'senior_school', 'Grade 10-12', 'stem', 'ss', NULL),
  ('kicd_ss_marine_fisheries', 'Marine and Fisheries Technology', 'Track: Technical Studies. Offered in selected schools only.', 'senior_school', 'Grade 10-12', 'stem', 'ss', NULL)
) AS v(code, title, body, education_level, grade_band, pathway, src, note)
JOIN (VALUES
  ('pp', 'KICD: rationalised Pre-Primary learning areas (Curriculum Development for Senior School, April 2025)',
   'https://nac.knec.ac.ke/wp-content/uploads/2025/04/KICD-CURRICULUM-DEVELOPMENT-FOR-SENIOR-SCHOOL.pdf'),
  ('lp', 'KICD: Lower Primary curriculum designs (Grades 1-3)', 'https://kicd.ac.ke/cbc-materials/lower-primary/'),
  ('up', 'KICD: Upper Primary curriculum designs (Grades 4-6)', 'https://kicd.ac.ke/cbc-materials/curriculum-designs/upper-primary-designs/'),
  ('pri', 'KICD: Lower and Upper Primary curriculum designs (Grades 1-6)', 'https://kicd.ac.ke/cbc-materials/curriculum-designs/upper-primary-designs/'),
  ('js', 'KICD: Junior School curriculum designs (Grades 7-9)', 'https://kicd.ac.ke/cbc-materials/curriculum-designs/junior-school-designs/'),
  ('ss', 'KICD: Senior School curriculum designs (Grades 10-12), pathways and subject list',
   'https://kicd.ac.ke/cbc-materials/curriculum-designs/senior-school-designs/')
) AS s(src, source_title, source_uri) ON s.src = v.src
ON CONFLICT DO NOTHING;

-- Refuse the migration if any learning-area code is longer than a school's own learning area may carry (32): "Add" would fail for everyone.
DO $$
DECLARE
  too_long text;
BEGIN
  SELECT string_agg(code, ', ') INTO too_long
    FROM curriculum_reference_entries
   WHERE entry_kind = 'learning_area' AND char_length(trim(code)) > 32;
  IF too_long IS NOT NULL THEN
    RAISE EXCEPTION 'KICD learning-area codes longer than 32 characters: %', too_long;
  END IF;
END
$$;
