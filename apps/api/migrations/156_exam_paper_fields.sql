-- Online exam paper fields (W2.12, docs/EXAM-PAPERS.md "W2.12 and W2.13"): paper kind, how it is taken (online or read on
-- screen), instructions, a typed body for a read-only paper, the window it is open, the time allowed, and the link to an
-- assessment so its scores can reach the Gradebook (the sending is W2.13). Forward-only: migrations 001-155 are not edited.
--
-- Columns on the existing table (no new table, so no new RLS policy: the forced tenant policy of migration 032 already
-- covers every column). Every column is optional or defaulted, so a paper made before this migration reads back as an
-- online paper of kind "exam" with no instructions, no window and no time limit, and behaves exactly as it did.

ALTER TABLE online_exam_papers
  ADD COLUMN kind text NOT NULL DEFAULT 'exam',
  ADD COLUMN mode text NOT NULL DEFAULT 'online',
  ADD COLUMN instructions text NOT NULL DEFAULT '',
  ADD COLUMN body text,
  ADD COLUMN opens_at timestamptz,
  ADD COLUMN closes_at timestamptz,
  ADD COLUMN duration_minutes integer,
  ADD COLUMN assessment_id uuid;

ALTER TABLE online_exam_papers
  ADD CONSTRAINT online_exam_papers_kind_chk CHECK (kind IN ('exam', 'assessment')),
  ADD CONSTRAINT online_exam_papers_mode_chk CHECK (mode IN ('online', 'read')),
  ADD CONSTRAINT online_exam_papers_instructions_len CHECK (char_length(instructions) <= 4000),
  ADD CONSTRAINT online_exam_papers_body_len CHECK (body IS NULL OR char_length(body) BETWEEN 1 AND 50000),
  ADD CONSTRAINT online_exam_papers_window_chk CHECK (opens_at IS NULL OR closes_at IS NULL OR closes_at > opens_at),
  ADD CONSTRAINT online_exam_papers_duration_chk CHECK (duration_minutes IS NULL OR duration_minutes BETWEEN 1 AND 600),
  -- A typed body belongs to a read-only paper; a time limit belongs to a paper sat online. A read-only paper has no online questions.
  ADD CONSTRAINT online_exam_papers_mode_shape_chk CHECK (
    (mode = 'online' AND body IS NULL)
    OR (mode = 'read' AND duration_minutes IS NULL AND (questions IS NULL OR jsonb_array_length(questions) = 0))
  ),
  -- The linked assessment must be of the same school (composite key). That it is the same class and subject, an exam, still
  -- a draft and of the current term is checked by the API when the link is made (modules/academics/higherEd.ts).
  ADD CONSTRAINT online_exam_papers_assessment_fk FOREIGN KEY (assessment_id, tenant_id)
    REFERENCES assessments (id, tenant_id) ON DELETE RESTRICT;

CREATE INDEX online_exam_papers_assessment_idx ON online_exam_papers (tenant_id, assessment_id) WHERE assessment_id IS NOT NULL;

-- Column-level UPDATE, as for the columns of migrations 110 and 128. INSERT is covered by the table-level grant of migration 032.
GRANT UPDATE (kind, mode, instructions, body, opens_at, closes_at, duration_minutes, assessment_id)
  ON online_exam_papers TO figbloom_app;
