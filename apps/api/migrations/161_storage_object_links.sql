-- Forward-only. File storage object links across all school modules (F2-F5):
--   - Widens storage_objects_owner_type_chk with announcement_attachment, chat_attachment, homework_hand_in
--   - Adds file_attachments tenant table (forced RLS) for multi-file attachments across homework, announcements, chat, papers, materials
--   - Adds storage_object_id link columns on finance_payment_proofs, learning_materials and online_exam_papers

ALTER TABLE storage_objects
  DROP CONSTRAINT IF EXISTS storage_objects_owner_type_chk;

ALTER TABLE storage_objects
  ADD CONSTRAINT storage_objects_owner_type_chk CHECK (
    owner_resource_type IN (
      'directory_document',
      'export_artifact',
      'medication_authorization',
      'general',
      'payment_proof',
      'homework_attachment',
      'homework_hand_in',
      'learning_material',
      'exam_paper',
      'announcement_attachment',
      'chat_attachment',
      'avatar',
      'school_logo'
    )
  );

-- Direct object links on existing domain tables
ALTER TABLE finance_payment_proofs
  ADD COLUMN IF NOT EXISTS storage_object_id uuid;
-- No UPDATE grant on this one: finance_payment_proofs_guard refuses any change outside the review columns, and a link is set on INSERT.

ALTER TABLE learning_materials
  ADD COLUMN IF NOT EXISTS storage_object_id uuid;
GRANT UPDATE (storage_object_id) ON learning_materials TO figbloom_app;

ALTER TABLE online_exam_papers
  ADD COLUMN IF NOT EXISTS storage_object_id uuid;
GRANT UPDATE (storage_object_id) ON online_exam_papers TO figbloom_app;

-- Unified file attachments table for homework, homework hand-ins, announcements, chat, exam papers, learning materials, and proofs
CREATE TABLE file_attachments (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id uuid NOT NULL REFERENCES tenants (id) ON DELETE RESTRICT,
  owner_type text NOT NULL CHECK (
    owner_type IN ('announcement', 'homework', 'homework_hand_in', 'learning_material', 'exam_paper', 'chat_message', 'payment_proof', 'document')
  ),
  owner_id uuid NOT NULL,
  storage_object_id uuid,
  kind text NOT NULL DEFAULT 'document' CHECK (kind IN ('document', 'video', 'image', 'audio', 'link')),
  title text NOT NULL,
  url text,
  original_filename text,
  content_type text,
  byte_size bigint,
  created_by uuid REFERENCES users (id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  archived_at timestamptz,
  CONSTRAINT file_attachments_title_len CHECK (char_length(btrim(title)) BETWEEN 1 AND 255),
  CONSTRAINT file_attachments_has_target CHECK (storage_object_id IS NOT NULL OR url IS NOT NULL)
);

CREATE INDEX file_attachments_owner_idx
  ON file_attachments (tenant_id, owner_type, owner_id, created_at)
  WHERE archived_at IS NULL;

ALTER TABLE file_attachments ENABLE ROW LEVEL SECURITY;
ALTER TABLE file_attachments FORCE ROW LEVEL SECURITY;

CREATE POLICY file_attachments_tenant ON file_attachments FOR ALL TO figbloom_app
  USING (tenant_id = app_current_tenant_id())
  WITH CHECK (tenant_id = app_current_tenant_id());

CREATE POLICY file_attachments_owner ON file_attachments FOR ALL TO PUBLIC
  USING (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'file_attachments'
  ))
  WITH CHECK (current_user = (
    SELECT pg_get_userbyid(c.relowner) FROM pg_class c
    JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'file_attachments'
  ));

GRANT SELECT, INSERT ON file_attachments TO figbloom_app;
GRANT UPDATE (archived_at) ON file_attachments TO figbloom_app;
REVOKE DELETE, TRUNCATE, REFERENCES, TRIGGER ON file_attachments FROM figbloom_app;
