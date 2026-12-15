-- Forward-only. Narrows grants that migrations 158 and 160 gave the runtime role on the tables they created, to what the
-- modules write today (the rule every other tenant table follows: column-level UPDATE only, and DELETE only where the
-- owner has decided it, which test/stage910.rlsCatalogue.test.ts pins).
--
-- 160 gave figbloom_app table-level UPDATE on six new tables. That also makes tenant_id, the foreign keys and
-- created_by updatable. Only three of them are updated by any code:
--   ai_chats             title, messages, archived_at, updated_at   (PATCH chat, archive chat)
--   timetable_coverage   status                                     (cancel a cover)
--   he_section_marks     score, entered_by, updated_at              (the upsert's DO UPDATE)
-- he_section_assessments, activity_events and ai_usage_monthly are never updated (INSERT and SELECT stay).
--
-- 158 gave staff_subjects table-level DELETE (the whole-set replace of a teacher's subjects). The runtime role has no
-- DELETE on tenant tables outside two decided join tables, so the row is archived instead: archived_at, with UPDATE on
-- that one column, and the routes ignore archived rows. Re-adding an archived subject clears archived_at.

REVOKE UPDATE ON TABLE
  public.ai_chats,
  public.timetable_coverage,
  public.he_section_marks,
  public.he_section_assessments,
  public.activity_events,
  public.ai_usage_monthly
FROM figbloom_app;

GRANT UPDATE (title, messages, archived_at, updated_at) ON public.ai_chats TO figbloom_app;
GRANT UPDATE (status) ON public.timetable_coverage TO figbloom_app;
GRANT UPDATE (score, entered_by, updated_at) ON public.he_section_marks TO figbloom_app;

ALTER TABLE public.staff_subjects ADD COLUMN IF NOT EXISTS archived_at timestamptz;
REVOKE DELETE ON TABLE public.staff_subjects FROM figbloom_app;
GRANT UPDATE (archived_at) ON public.staff_subjects TO figbloom_app;
