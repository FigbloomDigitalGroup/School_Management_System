-- A uniform price list item can name the LEVEL of the year group it is aimed at, as well as the year number. Forward-only. No earlier migration is edited.
--
-- The same gap migration 187 closed for fees: an item "for one year group" (finance_uniform_items: applies_to = 'form_level', migration 186) carries
-- the year NUMBER only, so a "Grade 1 jersey" was also sold to Playgroup, PP1 and Form 1 learners, which are all form_level 1, and could not be priced
-- differently from them. This adds the level beside the number: (education_level, form_level) is a class's own pair (classes_level_year_chk,
-- migration 180), so "Grade 1 only" can now mean Grade 1 and nothing else.
--
-- ADDITIVE, and no live item changes meaning: the column is NULL on every existing row, and NULL keeps the old rule (every class at that year
-- number). Nothing is backfilled. A new item names a level only when the client sends one.
--   1. finance_uniform_items.education_level (nullable).
--   2. a CHECK: a level is only named by a 'form_level' item, and only a level that takes that year (the classes' own pairs, as in migration 187).
--   3. a column-level UPDATE grant (the application role has no table-level UPDATE on the table).
--   4. the uniqueness of an item (name, size, audience) now includes the level, so "Jersey (M)" for Grade 1 and for PP1 are two items. The index
--      only gets looser: every existing row has no level, so no existing pair can collide.
-- Sales snapshot an item's name, size and price and carry no audience, so finance_uniform_sales is untouched.

ALTER TABLE finance_uniform_items ADD COLUMN education_level text;

ALTER TABLE finance_uniform_items
  ADD CONSTRAINT finance_uniform_items_education_level_chk CHECK (
    education_level IS NULL
    OR (
      applies_to = 'form_level'
      AND form_level IS NOT NULL
      AND (
        (education_level = 'playgroup' AND form_level = 1)
        OR (education_level = 'pre_primary' AND form_level BETWEEN 1 AND 2)
        OR (education_level = 'primary' AND form_level BETWEEN 1 AND 6)
        OR (education_level = 'junior_secondary' AND form_level BETWEEN 7 AND 9)
        OR (education_level = 'senior_school' AND form_level BETWEEN 10 AND 12)
        OR (education_level = 'secondary' AND form_level BETWEEN 1 AND 4)
      )
    )
  );

GRANT UPDATE (education_level) ON finance_uniform_items TO figbloom_app;

DROP INDEX finance_uniform_items_key_uidx;
CREATE UNIQUE INDEX finance_uniform_items_key_uidx
  ON finance_uniform_items (tenant_id, lower(btrim(name)), COALESCE(lower(btrim(size_label)), ''), applies_to, COALESCE(form_level, 0), COALESCE(education_level, ''));
