-- Receipts on expenses (docs/EXPENSES.md, docs/STORAGE-OWNER-TYPES.md). Forward-only.
--
-- A photo or a PDF of a receipt is a stored file like any other, of the new owner type `expense_receipt`, and its owner is the expense. There is
-- no table of its own, so nothing can disagree with the files: the receipts of an expense are the files stored for it. owner_resource_id cannot
-- change after the row is made (storage_objects_before_update, migration 090), so a receipt never moves to another expense, and this type cannot
-- go without one. Who may send, read and remove a receipt, and that a cancelled expense keeps what it has, is decided in the API
-- (modules/storage/ownerTypes.ts, modules/finance/expenseReceipts.ts). The forced row security, the policies and the grants of storage_objects
-- stay as they are, and so does every stored file.

ALTER TABLE storage_objects
  DROP CONSTRAINT storage_objects_owner_type_chk,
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
      'school_logo',
      'expense_receipt'
    )
  ),
  DROP CONSTRAINT storage_objects_owner_id_required_chk,
  ADD CONSTRAINT storage_objects_owner_id_required_chk CHECK (
    owner_resource_type NOT IN ('payment_proof', 'avatar', 'expense_receipt') OR owner_resource_id IS NOT NULL
  );

-- The list of expenses reads the receipts of a whole page of expenses at once.
CREATE INDEX storage_objects_expense_receipt_idx ON storage_objects (tenant_id, owner_resource_id, created_at)
  WHERE owner_resource_type = 'expense_receipt';
