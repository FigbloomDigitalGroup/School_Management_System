-- Forward-only. Migrations 001-134 are not edited. Marking one piece of homework done (W2.1, docs/HOMEWORK-HAND-IN.md).
--
-- The live app keeps this in assignment_submissions(assignment_id, student_id, marked_by, file_path): "done" is a row. This is the
-- API's version, without files (an uploaded file is wave F3). A learner, or the parent of a young learner, marks one homework
-- item done for one learner; the family and learner homework reads say whether it is done, and a teacher's read counts them.
--
-- One row per (school, homework item, learner). Undo is a clear, not a delete (the pattern of 134 for competency ratings):
-- DELETE stays revoked, cleared_at / cleared_by say when and by whom, and marking again reuses the same row (cleared_at and
-- cleared_by back to NULL, a new marked_by, marked_by_role and marked_at). "Done" is a row with cleared_at IS NULL.
-- marked_by_role says who it was (the learner's own account, a parent, or staff) so a read can say "you / the learner / a parent /
-- the school" without reading anyone's profile; marked_by is ON DELETE SET NULL, the role stays.
--
-- Row-level security is the same as every school table: ENABLE + FORCE, the figbloom_app tenant policy and the owner-only policy.
-- Who may mark is decided in the application (a learner for their own learner, a parent for a young learner's class), as for the
-- other learner-record writes; the composite foreign keys keep a row inside one school.
-- Grants: SELECT and INSERT, and a column-level UPDATE of the marking columns only. No DELETE, no wholesale UPDATE.
-- No SECURITY DEFINER function, no trigger, no policy that calls has_perm.

CREATE TABLE homework_submissions (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  homework_id uuid NOT NULL,
  learner_id uuid NOT NULL,
  marked_by uuid REFERENCES users (id) ON DELETE SET NULL,
  marked_by_role text NOT NULL,
  marked_at timestamptz NOT NULL DEFAULT now(),
  cleared_at timestamptz,
  cleared_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT homework_submissions_id_tenant_uniq UNIQUE (id, tenant_id),
  CONSTRAINT homework_submissions_one_per_learner UNIQUE (tenant_id, homework_id, learner_id),
  CONSTRAINT homework_submissions_homework_fk
    FOREIGN KEY (homework_id, tenant_id)
    REFERENCES homework_items (id, tenant_id)
    ON DELETE RESTRICT,
  CONSTRAINT homework_submissions_learner_fk
    FOREIGN KEY (learner_id, tenant_id)
    REFERENCES learners (id, tenant_id)
    ON DELETE RESTRICT,
  CONSTRAINT homework_submissions_role_valid CHECK (marked_by_role IN ('student', 'family', 'staff')),
  -- cleared_by is only ever set together with cleared_at (it goes back to NULL when the item is marked again).
  CONSTRAINT homework_submissions_cleared_chk CHECK (cleared_by IS NULL OR cleared_at IS NOT NULL)
);

-- "One learner's marks on a page of homework" (the family read) is served by the unique index above (tenant, homework, learner).
-- "All of one learner's marks" and the two ON DELETE SET NULL columns need their own index: without it each learner or user
-- deletion would scan the table (as in 027).
CREATE INDEX homework_submissions_learner_idx ON homework_submissions (tenant_id, learner_id);
CREATE INDEX homework_submissions_marked_by_idx ON homework_submissions (marked_by) WHERE marked_by IS NOT NULL;
CREATE INDEX homework_submissions_cleared_by_idx ON homework_submissions (cleared_by) WHERE cleared_by IS NOT NULL;

ALTER TABLE homework_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE homework_submissions FORCE ROW LEVEL SECURITY;

CREATE POLICY homework_submissions_tenant ON homework_submissions
  FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

CREATE POLICY homework_submissions_owner ON homework_submissions
  FOR ALL TO PUBLIC
  USING (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'homework_submissions'
  ))
  WITH CHECK (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'homework_submissions'
  ));

GRANT SELECT, INSERT ON homework_submissions TO figbloom_app;
GRANT UPDATE (marked_by, marked_by_role, marked_at, cleared_at, cleared_by, updated_at)
  ON homework_submissions TO figbloom_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON homework_submissions FROM figbloom_app;
