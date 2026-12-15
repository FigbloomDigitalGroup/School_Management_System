-- Forward-only. Report cards draft-then-send workflow (W2.10, no withdraw per N11)
-- and online exam scripts, written-question marking, release (N17), extensions/excusals and gradebook transfer (W2.13).

-- 1. Report card draft workflow (W2.10). Existing rows default to 'published' so live cards are unchanged.
ALTER TABLE report_card_publications
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'published',
  ADD COLUMN IF NOT EXISTS sent_at timestamptz;

ALTER TABLE report_card_publications
  ADD CONSTRAINT report_card_publications_status_chk CHECK (status IN ('draft', 'published'));

GRANT UPDATE (status, sent_at, published_at) ON report_card_publications TO figbloom_app;

-- 2. Online exam papers results release (W2.13, owner decision N17).
ALTER TABLE online_exam_papers
  ADD COLUMN IF NOT EXISTS results_released_at timestamptz,
  ADD COLUMN IF NOT EXISTS results_released_by uuid REFERENCES users (id) ON DELETE SET NULL;

GRANT UPDATE (results_released_at, results_released_by) ON online_exam_papers TO figbloom_app;

-- 3. Online exam attempts marking, extensions, excusals and gradebook sync (W2.13).
ALTER TABLE online_exam_attempts
  ADD COLUMN IF NOT EXISTS manual_marks jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS feedback jsonb NOT NULL DEFAULT '{}'::jsonb,
  ADD COLUMN IF NOT EXISTS final_score numeric,
  ADD COLUMN IF NOT EXISTS marked_at timestamptz,
  ADD COLUMN IF NOT EXISTS marked_by uuid REFERENCES users (id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS extended_until timestamptz,
  ADD COLUMN IF NOT EXISTS excused boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS excuse_reason text,
  ADD COLUMN IF NOT EXISTS sent_to_gradebook_at timestamptz;

ALTER TABLE online_exam_attempts
  ADD CONSTRAINT online_exam_attempts_excuse_len CHECK (excuse_reason IS NULL OR char_length(excuse_reason) <= 500);

GRANT UPDATE (
  manual_marks, feedback, final_score, marked_at, marked_by,
  extended_until, excused, excuse_reason, sent_to_gradebook_at
) ON online_exam_attempts TO figbloom_app;
