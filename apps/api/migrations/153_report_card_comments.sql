-- Forward-only. Migrations 001-149 are not edited (150-152 belong to other branches). Report card comments (W2.9,
-- apps/api/docs/REPORT-CARDS-OPTIONS.md).
--
-- On Supabase the class teacher and the principal each write a comment for every learner, and the card carries them. The API's
-- report card (report_card_publications, 030) is an insert-only class snapshot with no per-learner text. This table holds the
-- comments BEFORE a publication; publishing copies them into `figures.comments`, so a published card never changes.
--
--   one row per (school, term, class, learner); teacher_comment and principal_comment are NULL or 1 to 600 characters with no
--   leading or trailing white space (the API trims what it is sent; blank means none), the same limit as Supabase.
--
-- Tenant table, so the standing rule (TENANT-ISOLATION.md) applies in this same migration: tenant_id NOT NULL, ENABLE + FORCE row
-- level security, one FOR ALL TO figbloom_app policy on tenant_id = app_current_tenant_id() in USING and WITH CHECK, and the
-- owner-only PUBLIC policy. Grants are the minimum: SELECT and INSERT, and a column-level UPDATE on the two texts and who and when.
-- There is NO DELETE: clearing a comment sets the text to NULL, and the row stays.
--
-- No SECURITY DEFINER function, no trigger, no per-row has_perm.

CREATE TABLE report_card_comments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  term_id uuid NOT NULL,
  class_id uuid NOT NULL,
  learner_id uuid NOT NULL,
  teacher_comment text,
  principal_comment text,
  updated_by uuid REFERENCES users (id) ON DELETE SET NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  created_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT report_card_comments_id_tenant_uniq UNIQUE (id, tenant_id),
  CONSTRAINT report_card_comments_cell_uniq UNIQUE (tenant_id, term_id, class_id, learner_id),
  CONSTRAINT report_card_comments_term_fk FOREIGN KEY (term_id, tenant_id)
    REFERENCES academic_terms (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT report_card_comments_class_fk FOREIGN KEY (class_id, tenant_id)
    REFERENCES classes (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT report_card_comments_learner_fk FOREIGN KEY (learner_id, tenant_id)
    REFERENCES learners (id, tenant_id) ON DELETE RESTRICT,
  CONSTRAINT report_card_comments_teacher_chk CHECK (
    teacher_comment IS NULL
    OR (char_length(teacher_comment) BETWEEN 1 AND 600 AND teacher_comment = btrim(teacher_comment))
  ),
  CONSTRAINT report_card_comments_principal_chk CHECK (
    principal_comment IS NULL
    OR (char_length(principal_comment) BETWEEN 1 AND 600 AND principal_comment = btrim(principal_comment))
  )
);

CREATE INDEX report_card_comments_class_term_idx ON report_card_comments (tenant_id, class_id, term_id);

ALTER TABLE report_card_comments ENABLE ROW LEVEL SECURITY;
ALTER TABLE report_card_comments FORCE ROW LEVEL SECURITY;

CREATE POLICY report_card_comments_tenant ON report_card_comments FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

CREATE POLICY report_card_comments_owner ON report_card_comments FOR ALL TO PUBLIC
  USING (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'report_card_comments'
  ))
  WITH CHECK (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'report_card_comments'
  ));

GRANT SELECT, INSERT ON report_card_comments TO figbloom_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON report_card_comments FROM figbloom_app;
GRANT UPDATE (teacher_comment, principal_comment, updated_by, updated_at) ON report_card_comments TO figbloom_app;
