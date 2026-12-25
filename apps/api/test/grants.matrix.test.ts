import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { createTestApp } from "./support.js";

/** DML figbloom_app may hold. Anything else, including TRUNCATE, is drift. */
const EXPECTED: Record<string, string[]> = {
  organizations: ["SELECT"],
  tenants: ["SELECT"],
  // Migration 014: session writes are SECURITY DEFINER + HMAC; runtime retains SELECT only.
  sessions: ["SELECT"],
  platform_roles: ["SELECT"],
  organization_memberships: ["SELECT"],
  permissions: ["SELECT"],
  role_permissions: ["SELECT"],
  school_memberships: ["SELECT"],
  school_roles: ["SELECT"],
  school_role_assignments: ["SELECT"],
  auth_rate_buckets: ["INSERT", "SELECT", "UPDATE"],
  external_identities: ["INSERT", "SELECT", "UPDATE"],
  external_identity_link_events: ["INSERT"],
  staff_area_grants: ["DELETE", "INSERT", "SELECT"],
  // Migration 025: UPDATE only on (revoked_at, revoked_by), asserted as column grants below.
  org_admin_school_delegations: ["INSERT", "SELECT"],
  // Migration 027: every directory table's UPDATE is column-level — only the columns its module
  // writes — so no table-level UPDATE appears here. The exact column sets are asserted below.
  learners: ["INSERT", "SELECT"],
  guardians: ["INSERT", "SELECT"],
  guardian_links: ["INSERT", "SELECT"],
  school_profiles: ["INSERT", "SELECT"],
  staff_members: ["INSERT", "SELECT"],
  // Migration 025 (FIG-1614 Option D): grant rows are inserted and soft-revoked (UPDATE), never deleted.
  staff_resource_grants: ["INSERT", "SELECT"],
  directory_documents: ["INSERT", "SELECT"],
  idempotency_keys: ["INSERT", "SELECT", "UPDATE"],
  security_audit_events: ["INSERT"],
  // Stage 9 structure (029) and assessments/CBC/higher-ed (030–032).
  // UPDATE is column-level only, so it does not appear as a table privilege.
  academic_years: ["INSERT", "SELECT"],
  academic_terms: ["INSERT", "SELECT"],
  subjects: ["INSERT", "SELECT"],
  classes: ["INSERT", "SELECT"],
  class_memberships: ["INSERT", "SELECT"],
  teaching_assignments: ["INSERT", "SELECT"],
  timetable_slots: ["INSERT", "SELECT"],
  timetable_publications: ["INSERT", "SELECT"],
  assessments: ["INSERT", "SELECT"],
  assessment_components: ["INSERT", "SELECT"],
  mark_entries: ["INSERT", "SELECT"],
  homework_items: ["INSERT", "SELECT"],
  // Migration 135 (W2.1): a learner's or a parent's "done" mark on one homework item; cleared, never deleted.
  homework_submissions: ["INSERT", "SELECT"],
  learning_materials: ["INSERT", "SELECT"],
  report_card_publications: ["INSERT", "SELECT"],
  // Migration 153 (W2.9): the class teacher's and principal's comment per learner; cleared by setting the text to NULL, never deleted.
  report_card_comments: ["INSERT", "SELECT"],
  grading_schemes: ["INSERT", "SELECT"],
  curriculum_provenance: ["INSERT", "SELECT"],
  learning_areas: ["INSERT", "SELECT"],
  strands: ["INSERT", "SELECT"],
  sub_strands: ["INSERT", "SELECT"],
  learning_outcomes: ["INSERT", "SELECT"],
  rubric_descriptor_configs: ["INSERT", "SELECT"],
  cbe_assessments: ["INSERT", "SELECT"],
  cbe_results: ["INSERT", "SELECT"],
  evidence_assets: ["INSERT", "SELECT"],
  learner_competency_ratings: ["INSERT", "SELECT"],
  learner_competency_rating_revisions: ["INSERT", "SELECT"],
  curriculum_reference_entries: ["SELECT"],
  he_courses: ["INSERT", "SELECT"],
  he_sections: ["INSERT", "SELECT"],
  he_enrolments: ["INSERT", "SELECT"],
  he_section_meetings: ["INSERT", "SELECT"],
  he_grades: ["INSERT", "SELECT"],
  online_exam_papers: ["INSERT", "SELECT"],
  online_exam_attempts: ["INSERT", "SELECT"],
  attempt_marks: ["INSERT", "SELECT"],
  // Stage 10 attendance (033).
  attendance_settings: ["INSERT", "SELECT"],
  attendance: ["INSERT", "SELECT"],
  attendance_afternoon: ["INSERT", "SELECT"],
  attendance_coverage: ["INSERT", "SELECT"],
  vehicle_locations: ["INSERT", "SELECT"],
  mfa_factors: ["INSERT", "SELECT"],
  mfa_recovery_codes: ["INSERT", "SELECT"],
  early_sign_outs: ["INSERT", "SELECT"],
  early_sign_out_collectors: ["INSERT", "SELECT"],
  // Migration 035 (owner decisions OD-1/3/5): append-only revision tables. No UPDATE, no DELETE.
  mark_corrections: ["INSERT", "SELECT"],
  cbe_result_revisions: ["INSERT", "SELECT"],
  he_grade_revisions: ["INSERT", "SELECT"],
  // Migrations 036-039 (Stage 11 finance and the job runtime): INSERT + SELECT only; UPDATE is column-level.
  // jobs: column-level only since migration 065 (INSERT of enqueue columns, SELECT excluding lease_token): no table-level grant
  finance_fee_items: ["INSERT", "SELECT"],
  // Migration 183 (fee structure core): categories and fees are added and edited (column-level UPDATE below), a choice is added and removed. Nothing here is ever deleted except a choice.
  finance_fee_categories: ["INSERT", "SELECT"],
  finance_fees: ["INSERT", "SELECT"],
  finance_fee_choices: ["DELETE", "INSERT", "SELECT"],
  // Migration 184 (transport fare bands): the price list is added and edited (column-level UPDATE below), never deleted.
  transport_fare_bands: ["INSERT", "SELECT"],
  // Migration 190 (a band's price in one term): added, and its two prices changed or emptied (column-level UPDATE), never deleted.
  transport_fare_band_terms: ["INSERT", "SELECT"],
  finance_invoices: ["INSERT", "SELECT"],
  // Migration 212 (owner decision 24 Dec 2026, "Take a fee off" removes the fee from the invoice for good): a line may be deleted, under
  // finance_invoice_line_delete_guard (invoice live, total never below paid or charges). The fee then counts as never billed.
  finance_invoice_lines: ["DELETE", "INSERT", "SELECT"],
  finance_charges: ["INSERT", "SELECT"],
  // Migration 186 (uniform): a price list that is edited (column-level UPDATE below) and sales that are only ever voided. Nothing is deleted.
  finance_uniform_items: ["INSERT", "SELECT"],
  finance_uniform_sales: ["INSERT", "SELECT"],
  // Migration 191 (uniform orders): uniform chosen before it is billed; an order's quantity changes while it waits, then it is billed or cancelled. Nothing is deleted.
  finance_uniform_orders: ["INSERT", "SELECT"],
  // Migration 213 (expenses and other income): categories are renamed, ordered and archived; an entry is corrected, or cancelled with a reason (column-level UPDATE below). Nothing is deleted.
  finance_expense_categories: ["INSERT", "SELECT"],
  finance_expenses: ["INSERT", "SELECT"],
  finance_other_income: ["INSERT", "SELECT"],
  // Migration 214 (the expense budget): an amount is set, changed or emptied (column-level UPDATE below); the row stays, to say who changed it last.
  finance_expense_budgets: ["INSERT", "SELECT"],
  finance_invoice_adjustments: ["INSERT", "SELECT"],
  finance_payments: ["INSERT", "SELECT"],
  finance_mpesa_events: ["INSERT", "SELECT"],
  // Migration 176: a school's own M-Pesa connection: connected (INSERT), changed, tested and disconnected (column-level UPDATE); never deleted.
  finance_mpesa_connections: ["INSERT", "SELECT"],
  // Migration 199 (text messages, docs/SMS.md): the log is insert + a one-way status update (column-level, asserted below); the settings are read-only
  // (the limit is written only by the platform_sms_limit_set definer, so a school can never raise its own).
  sms_messages: ["INSERT", "SELECT"],
  sms_settings: ["SELECT"],
  // Migration 211 (a school's own SMS account): read-only for the runtime roles (the sender needs the keys); every write is a super-admin definer function.
  sms_connections: ["SELECT"],
  // Migration 207: the school's own text choices (payment receipts on/off): added, then changed through column-level
  // UPDATE (payment_receipts, updated_by, updated_at); never deleted. The worker holds nothing on it.
  sms_school_preferences: ["INSERT", "SELECT"],
  finance_payment_proofs: ["INSERT", "SELECT"],
  finance_reconciliation_runs: ["INSERT", "SELECT"],
  finance_reconciliation_findings: ["INSERT", "SELECT"],
  finance_ai_helper_settings: ["INSERT", "SELECT"],
  finance_ai_helper_optins: ["INSERT", "SELECT"],
  finance_ai_helper_optin_log: ["INSERT", "SELECT"],
  finance_bank_statements: ["INSERT", "SELECT"],
  finance_bank_statement_lines: ["INSERT", "SELECT"],
  teacher_reports: ["INSERT", "SELECT"],
  // Migration 048 (Stage 12 announcements): UPDATE is column-level only.
  communications_announcements: ["INSERT", "SELECT"],
  communications_announcement_reads: ["INSERT", "SELECT"],
  communications_announcement_deliveries: ["INSERT", "SELECT"],
  // Migration 050–051.
  notification_preferences: ["DELETE", "INSERT", "SELECT"],
  device_tokens: ["DELETE", "INSERT", "SELECT"],
  gate_visits: ["INSERT", "SELECT"],
  medical_settings: ["INSERT", "SELECT"],
  sick_bay_visit_corrections: ["SELECT"], // 066: append-only history, written only by the guard trigger
  sick_bay_visits: ["INSERT", "SELECT"],
  // Migration 137 (W2.3): a medicine given at a visit is a record of care: added, never edited or removed (no column UPDATE either).
  visit_medications: ["INSERT", "SELECT"],
  medical_notices: ["INSERT", "SELECT"],
  conversations: ["INSERT", "SELECT"],
  conversation_members: ["INSERT", "SELECT"],
  chat_messages: ["INSERT", "SELECT"],
  inventory_items: ["INSERT", "SELECT"],
  inventory_issues: ["INSERT", "SELECT"],
  // Migration 118 (docs/BEHAVIOUR.md): an entry is only ever voided or followed up (column grants), a staff note never changes.
  behaviour_settings: ["INSERT", "SELECT"],
  behaviour_categories: ["INSERT", "SELECT"],
  behaviour_entries: ["INSERT", "SELECT"],
  behaviour_staff_notes: ["INSERT", "SELECT"],
  // Migration 115: a stock movement is never rewritten or removed.
  inventory_movements: ["INSERT", "SELECT"],
  leave_requests: ["INSERT", "SELECT"],
  activities: ["INSERT", "SELECT"],
  activity_patrons: ["DELETE", "INSERT", "SELECT"],
  activity_members: ["DELETE", "INSERT", "SELECT"],
  vehicles: ["INSERT", "SELECT"],
  transport_routes: ["INSERT", "SELECT"],
  route_stops: ["INSERT", "SELECT"],
  vehicle_assignments: ["INSERT", "SELECT"],
  // Migration 193: a learner is taken off the bus by deleting the one row that says which route they ride (a junction, like activity_members;
  // no money in it, audited as transport.learner.unassigned). UPDATE stays column-level (route_id, stop_id, trip).
  learner_transport: ["DELETE", "INSERT", "SELECT"],
  trips: ["INSERT", "SELECT"],
  trip_events: ["INSERT", "SELECT"],
  // Migration 139 (W2.5): a child's mark taken back is a row beside the event, never an edit of it: append-only like the ledger.
  trip_event_corrections: ["INSERT", "SELECT"],
  transport_notifications: ["SELECT"],
  notification_outbox: ["INSERT", "SELECT"],
  notifications: ["SELECT"],
  notification_delivery_attempts: ["SELECT"],
  storage_objects: ["INSERT", "SELECT"],
  export_jobs: ["INSERT", "SELECT"],
  learner_health_profiles: ["INSERT", "SELECT"],
  medication_authorizations: ["INSERT", "SELECT"],
  medication_schedules: ["INSERT", "SELECT"],
  medication_administration_records: ["INSERT", "SELECT"],
  medication_administration_corrections: ["INSERT", "SELECT"],
  medication_incidents: ["INSERT", "SELECT"],
  curriculum_import_batches: ["INSERT", "SELECT"],
  transport_incidents: ["INSERT", "SELECT"],
  import_batches: ["INSERT", "SELECT"],
  // Migration 108 (My HR): the platform link is written by an operator as the migrator; the API reads it. Migration 117 adds a
  // column-level UPDATE of the three HR-answer columns (asserted below), so no table-level UPDATE appears here.
  platform_school_links: ["SELECT"],
  // Migration 158 (W2.7c): bio-data change requests; decided or withdrawn by a column-level UPDATE (status, decided_by, decided_at, note),
  // never deleted.
  learner_bio_requests: ["INSERT", "SELECT"],
  // Migration 161 (F2-F5): attachments are archived (column-level UPDATE (archived_at)), never deleted.
  file_attachments: ["INSERT", "SELECT"],
  // Migrations 158 and 160 (narrowed by 165): the tables below carry no table-level UPDATE or DELETE. The few updates the modules make
  // are column-level (ai_chats title/messages/archived_at/updated_at, timetable_coverage status, he_section_marks score/entered_by/
  // updated_at, staff_subjects archived_at); the rest are INSERT and SELECT only.
  he_section_assessments: ["INSERT", "SELECT"],
  he_section_marks: ["INSERT", "SELECT"],
  ai_chats: ["INSERT", "SELECT"],
  ai_usage_monthly: ["INSERT", "SELECT"],
  timetable_coverage: ["INSERT", "SELECT"],
  activity_events: ["INSERT", "SELECT"],
  staff_subjects: ["INSERT", "SELECT"],
  // Migration 167: shared public holidays (SELECT-only) and per-school days off (column-level UPDATE, no DELETE).
  public_holidays: ["SELECT"],
  school_days_off: ["INSERT", "SELECT"],
  // Migrations 173-174 (FIG-1883): added, then changed only through column-level UPDATE (no table-level UPDATE, never deleted).
  finance_arrears_carry_forwards: ["INSERT", "SELECT"],
  learner_exeats: ["INSERT", "SELECT"],
  library_books: ["INSERT", "SELECT"],
  library_loans: ["INSERT", "SELECT"],
  boarding_houses: ["INSERT", "SELECT"],
  boarding_allocations: ["INSERT", "SELECT"],
  school_retention_policies: ["INSERT", "SELECT"],
  finance_arrears_imports: ["INSERT", "SELECT"],
  // Migration 208: automatic admission numbers, one row per school; changed only through column-level UPDATE, never deleted.
  learner_admission_numbering: ["INSERT", "SELECT"],
};

/** Stage 12: columns figbloom_app may UPDATE on announcements (identity/provenance never listed). */
const EXPECTED_COMMUNICATIONS_UPDATE_COLUMNS: Record<string, string[]> = {
  communications_announcements: ["audience", "body", "channels", "published_at", "subject"],
  conversations: ["last_message_at"],
  conversation_members: ["last_read_at"],
  medical_settings: ["notify_guardians", "updated_at", "updated_by"],
  medical_notices: ["read_at"],
  notification_preferences: [
    "absence_today",
    "chat_messages",
    "fee_reminders",
    "general_notices",
    "results_published",
    "updated_at",
  ],
  gate_visits: [
    "escalated",
    "escalated_at",
    "escalation_notified_at",
    "host_notified_at",
    "left_at",
    "note",
    "reception_at",
    "status",
    "updated_at",
    "with_host_at",
  ],
  sick_bay_visits: [
    "assessment",
    "attendance_mark",
    "attendance_marked_at",
    "complaint",
    "correction_reason",
    "follow_up",
    "observations",
    "outcome",
    "pulse_bpm",
    "referred_to",
    "row_version",
    "temperature_c",
    "time_in", // 137 (W2.3): a correction of when the learner came in; the guard demands a reason and records it
    "time_out",
    "treatment",
    "updated_at",
  ],
};

/**
 * Stage 11: the ONLY columns each runtime role may UPDATE on the finance tables and jobs. Money (amounts, totals,
 * paid, currency), identity, provenance and the payment's method/reference/msisdn are in no list: no
 * application path changes them, and the privilege is absent as well as the code. Widening any list is a security change.
 */
const EXPECTED_FINANCE_UPDATE_COLUMNS: Record<"figbloom_app" | "figbloom_worker", Record<string, string[]>> = {
  figbloom_app: {
    finance_fee_items: ["active", "amount_minor", "applies_to", "archived_at", "education_level", "form_level", "learner_id", "name", "updated_at"],
    // Migration 183: a category and a fee are edited by name, heading, rules and archive state; a fee's source and a fee item's fee are never writable.
    finance_fee_categories: ["active", "name", "sort_order", "updated_at"],
    finance_fees: ["active", "applies_to", "archived_at", "category_id", "education_level", "form_level", "frequency", "learner_id", "name", "new_learners_only", "optional", "unit_count", "unit_period", "updated_at"],
    finance_invoices: ["due_on", "updated_at", "void_reason", "voided_at", "voided_by"],
    // Migration 209 (owner decision 23 Dec 2026, "Edit" on a fee in the invoice window): a line's amount changes in place, under
    // finance_invoice_line_amount_guard (whole shillings above zero, invoice live, not a line taken off, total never below paid or charges).
    // Nothing else of a line is writable: its name, fee, heading, invoice and school stay as billed.
    finance_invoice_lines: ["amount_minor"],
    finance_charges: ["void_reason", "voided_at", "voided_by"],
    // Migration 186: a price list item is edited by name, size, price, audience and active flag; a sale is only ever voided.
    finance_uniform_items: ["active", "applies_to", "education_level", "form_level", "name", "price_minor", "size_label", "updated_at"],
    finance_uniform_sales: ["void_reason", "voided_at", "voided_by"],
    // Migration 191: a waiting order changes its quantity, then is billed (with its sale) or cancelled.
    finance_uniform_orders: ["billed_at", "cancelled_at", "cancelled_by", "quantity", "sale_id", "updated_at"],
    // Migration 213: a category's name, order and archive state; an entry's own content, who corrected it, and its cancellation. Who recorded it
    // and when are fixed, and updated_at is stamped by the triggers (finance_expense_categories_guard, finance_money_entries_guard): in no list.
    finance_expense_categories: ["archived_at", "name", "sort_order"],
    finance_expenses: ["amount_minor", "category_id", "method", "note", "payee", "reference", "spent_on", "updated_by", "void_reason", "voided_at", "voided_by"],
    finance_other_income: ["amount_minor", "method", "note", "received_on", "reference", "source", "updated_by", "void_reason", "voided_at", "voided_by"],
    // Migration 214: the amount, and who changed it when. The year, the category and who set it first never change.
    finance_expense_budgets: ["amount_minor", "updated_at", "updated_by"],
    finance_payments: ["checkout_request_id", "completed_at", "failure_reason", "merchant_request_id", "mpesa_receipt", "status", "updated_at"],
    // Migration 161 also grants UPDATE (storage_object_id) here. NOT BLESSED: no code writes it, INSERT already covers a link at creation,
    // and finance_payment_proofs_guard refuses any change outside these five columns, so the grant can only ever be refused. This test is
    // red on that one column until 161 drops the grant (or the guard and a writer are added on purpose).
    finance_payment_proofs: ["payment_id", "rejection_reason", "reviewed_at", "reviewed_by", "status"],
    finance_reconciliation_runs: ["findings_count"],
    finance_reconciliation_findings: ["assigned_at", "owner_user_id", "resolution_evidence", "resolution_note", "resolved_at", "resolved_by", "status"],
    // Migration 160 (W2.19): ai_enabled, the school's switch for the study helper (PUT /ai/settings).
    finance_ai_helper_settings: ["access_mode", "ai_enabled", "cancel_days", "price_minor", "updated_at", "updated_by"],
    finance_ai_helper_optins: ["changed_at", "changed_by", "opted_in"],
    // Migration 176: no identity, provenance (created_*) or kind column; the three secrets are replaced or wiped, never read back by a UPDATE.
    finance_mpesa_connections: [
      "consumer_key_enc",
      "consumer_secret_enc",
      "disconnected_at",
      "disconnected_by",
      "environment",
      "last_test_outcome",
      "last_tested_at",
      "passkey_enc",
      "shortcode",
      "updated_at",
      "updated_by",
      "verified_at",
    ],
    finance_bank_statements: ["matched_count", "status", "unmatched_count"],
    finance_bank_statement_lines: ["match_note", "match_status", "matched_at", "matched_by", "matched_invoice_id", "matched_payment_id"],
  },
  figbloom_worker: {
    // F-8 & F8-A (migrations 047, 061): worker has no direct UPDATE on finance_payments, finance_invoices or jobs.
  },
};
const FINANCE_NEVER_UPDATABLE: Array<[string, string[]]> = [
  ["finance_invoices", ["lines_minor", "charges_minor", "adjustments_minor", "total_minor", "paid_minor", "currency", "learner_id", "term_id", "tenant_id"]],
  ["finance_payments", ["amount_minor", "currency", "method", "reference", "msisdn", "invoice_id", "proof_id", "recorded_by", "tenant_id", "applied_minor", "unapplied_minor"]],
  // amount_minor left this list in migration 209 (Edit a fee on an invoice; figbloom_app only, guarded; the worker has no finance UPDATE at all)
  ["finance_invoice_lines", ["name", "fee_item_id", "invoice_id", "tenant_id", "category_name", "category_order", "missed_fees_run_id", "created_at"]],
  ["finance_invoice_adjustments", ["to_total_minor", "delta_minor", "reason", "kind", "discount_percent", "removed_line_id", "restores_adjustment_id"]],
  // Migration 213: a school cannot read the audit log, so the row itself says who recorded an entry and when; none of that is writable
  ["finance_expense_categories", ["id", "tenant_id", "created_by", "created_at", "updated_at"]],
  ["finance_expenses", ["id", "tenant_id", "created_by", "created_at", "updated_at"]],
  ["finance_other_income", ["id", "tenant_id", "created_by", "created_at", "updated_at"]],
  ["finance_expense_budgets", ["id", "tenant_id", "academic_year_id", "category_id", "created_by", "created_at"]],
  ["jobs", ["tenant_id", "job_type", "payload", "idempotency_key", "enqueued_by_user_id", "attempts", "cancel_reason", "status", "leased_by", "lease_expires_at", "run_after", "last_error_code", "finished_at"]],
];

/**
 * Migration 027 (P3-AUDIT-009). Identity (`id`, `tenant_id`), provenance (`created_at`,
 * `created_by`, `uploaded_by`) and storage-contract columns (`storage_key`, `storage_status`,
 * `logo_object_key`) are absent from every list: no application path updates them, and the
 * privilege is now gone as well as the code. Widening any of these lists is a security change.
 * Migration 142 adds the four `payment_*` columns of `school_profiles` (how the school asks to be paid).
 * Migration 148 adds `learners.departure_reason` (why a learner left the roll: set by class promotion, cleared by restore).
 * Migration 158 adds the learner home and bio-data columns (home_address, home_landmark, home_lat, home_lng, birth_cert_no, upi_no,
 * nationality, religion, previous_school), who and when the bio data was last changed (bio_updated_by, bio_updated_at: the last editor, not
 * the creator), and the object link `avatar_object_id` on learners and staff_members and `logo_object_id` on school_profiles (plain uuid
 * links with no foreign key; the staff and logo routes check the object is in the school, the learner update does not: reviewer finding).
 * 162 revokes the `users` UPDATE that 157 granted: no users row here.
 * Migration 173 adds `learners.nemis_synced_at` (when the learner's NEMIS identifiers were last marked as synced; `upi_no` and
 * `birth_cert_no` were already writable from 158).
 * Migration 183 adds `learners.new_admission` (the explicit new-comer tick; the API clears it when a new-comers-only fee is billed).
 */
const EXPECTED_DIRECTORY_UPDATE_COLUMNS: Record<string, string[]> = {
  learners: [
    "active",
    "admission_no",
    "archived_at",
    "avatar_object_id",
    "bio_updated_at",
    "bio_updated_by",
    "birth_cert_no",
    "boarding",
    "date_of_birth",
    "departure_reason",
    "full_name",
    "gender",
    "home_address",
    "home_landmark",
    "home_lat",
    "home_lng",
    "nationality",
    "nemis_synced_at",
    "new_admission", // 183: the new-comer tick; cleared by billing a new-comers-only fee
    "previous_school",
    "religion",
    "updated_at",
    "upi_no",
  ],
  guardians: ["active", "alt_phone", "archived_at", "email", "full_name", "phone", "updated_at"],
  guardian_links: ["archived_at", "archived_reason"],
  staff_members: [
    "active",
    "archived_at",
    "avatar_object_id",
    "classification",
    "email",
    "full_name",
    "phone",
    "staff_title",
    "updated_at",
    "user_id",
  ],
  school_profiles: [
    "accent",
    "contact_email",
    "contact_phone",
    "country",
    "county",
    "institution_type",
    "level",
    "logo_object_id",
    "moe_registration",
    "payment_bank_details",
    "payment_notes",
    "payment_paybill",
    "payment_paybill_account",
    "payment_till",
    "updated_at",
  ],
  directory_documents: ["archived_at", "updated_at"],
  // Migration 208: the setting's own columns; the counter moves under SELECT ... FOR UPDATE.
  learner_admission_numbering: ["digits", "enabled", "next_number", "prefix", "updated_at", "updated_by"],
};

/**
 * Migration 079 (CBC engine) column-level UPDATE grants, plus prior Stage 9 grants they extend.
 * Migration 101 adds classes.room and the subject level, year range and core flag (class, subject and
 * teaching-assignment updates); teaching_assignments keeps its 029 columns.
 * Migration 107 adds the one column a higher-education section may change, its instructor.
 * Identity/provenance columns (id, tenant_id, created_*) must never appear.
 */
const EXPECTED_ACADEMICS_079_UPDATE_COLUMNS: Record<string, string[]> = {
  // Migration 029 granted (label, starts_on, ends_on, is_current, updated_at); migration 192 adds archived_at (archive a term). Nothing else.
  academic_terms: ["archived_at", "ends_on", "is_current", "label", "starts_on", "updated_at"],
  classes: [
    "active",
    "archived_at",
    "class_teacher_staff_id",
    "education_level",
    "form_level",
    "name",
    "pathway",
    "room",
    "stream",
    "updated_at",
  ],
  subjects: [
    "active",
    "archived_at",
    "code",
    "education_level",
    "is_core",
    "learning_area_id", // 160 (W2.16a): the subject's CBE learning-area link (PATCH subject learning area), composite key to the same school
    "max_form_level",
    "min_form_level",
    "name",
    "updated_at",
  ],
  teaching_assignments: ["active", "archived_at", "staff_member_id", "updated_at"],
  learning_areas: ["code", "education_level", "is_core", "max_grade", "min_grade", "name", "pathway"],
  rubric_descriptor_configs: ["criteria", "descriptors", "name", "scoring_mode", "version"],
  cbe_assessments: [
    "assessment_date",
    "closed_at",
    "curriculum_version_label",
    "instructions",
    "instrument_type",
    "learning_outcome_id",
    "published_at",
    "row_version",
    "rubric_config_id",
    "status",
    "strand_id",
    "sub_strand_id",
    "title",
  ],
  cbe_results: [
    "completion_status",
    "criterion_scores",
    "evidence_asset_id",
    "level_code",
    "marked_at",
    "marked_by",
    "observation",
    "points",
    "row_version",
    "teacher_feedback",
  ],
  // Migration 134 adds cleared_at / cleared_by: a rating is cleared, never deleted (W1.10c).
  learner_competency_ratings: ["cleared_at", "cleared_by", "level_code", "rated_at", "rated_by", "row_version"],
  // Migration 153 (W2.9): the two comment texts and who and when; the cell (school, term, class, learner) never changes.
  report_card_comments: ["principal_comment", "teacher_comment", "updated_at", "updated_by"],
  // Migration 107: a higher-education section's instructor. Migration 132 (W1.8): its room and capacity, and nothing else about the
  // section; a course's title and department (never the code or the credit hours); an enrolment's withdrawal (status, who, when);
  // a section meeting's weekday, times, label, room and archive state.
  he_courses: ["department", "title"],
  he_sections: ["capacity", "instructor_staff_id", "room"],
  he_enrolments: ["status", "withdrawn_at", "withdrawn_by"],
  he_section_meetings: ["active", "archived_at", "day_of_week", "ends_at", "label", "room", "starts_at", "updated_at"],
  homework_items: ["archived_at", "archived_by", "body", "class_id", "due_on", "hand_in", "parent_guide", "subject_id", "title", "updated_at"],
  // Migration 135 (W2.1): the marking columns only. The item, the learner and the school never change on a row.
  homework_submissions: ["cleared_at", "cleared_by", "marked_at", "marked_by", "marked_by_role", "updated_at"],
  assessments: ["archived_at", "published_at", "status", "title", "updated_at", "version"],
  // Migration 156 (W2.12) adds the paper fields: kind, mode, instructions, body, the window, the time allowed and the assessment link.
  // Migration 159 (W2.13, N17) adds results_released_at and results_released_by (when and by whom a paper's results were released: the
  // releaser, not the creator); 161 adds the object link storage_object_id (a plain uuid, no foreign key; no code writes it yet).
  online_exam_papers: ["archived_at", "assessment_id", "body", "closes_at", "duration_minutes", "instructions", "kind", "max_score", "mode", "opens_at", "published_at", "questions", "results_released_at", "results_released_by", "storage_object_id", "title"],
  // Migration 161 adds the object link storage_object_id (a plain uuid, no foreign key; no code writes it yet).
  learning_materials: ["archived_at", "class_id", "description", "published_at", "storage_object_id", "subject_id", "title", "url"],
};

const EXPECTED_ACTIVITIES_UPDATE_COLUMNS: Record<string, string[]> = {
  // Migration 185 (activity fees) adds the activity fee and the activity's own price: set with resource.finance.write (the route asks for it).
  activities: ["active", "archived_at", "category", "description", "fee_id", "meeting_schedule", "name", "price_minor"],
  activity_members: ["role"],
};

const ACADEMICS_079_NEVER_UPDATABLE: Record<string, string[]> = {
  classes: ["id", "tenant_id", "academic_year_id", "created_at", "created_by"],
  subjects: ["id", "tenant_id", "created_at", "created_by"],
  teaching_assignments: ["id", "tenant_id", "class_id", "subject_id", "created_at", "created_by"],
  learning_areas: ["id", "tenant_id", "provenance_id", "created_at", "created_by"],
  rubric_descriptor_configs: ["id", "tenant_id", "created_at", "created_by"],
  cbe_assessments: ["id", "tenant_id", "class_id", "learning_area_id", "term_id", "created_at", "created_by"],
  cbe_results: ["id", "tenant_id", "cbe_assessment_id", "learner_id", "strand_id", "learning_outcome_id", "created_at"],
  learner_competency_ratings: ["id", "tenant_id", "term_id", "learner_id", "kind", "item", "created_at"],
  report_card_comments: ["id", "tenant_id", "term_id", "class_id", "learner_id", "created_at"],
  he_courses: ["id", "tenant_id", "code", "credit_hours", "created_at", "created_by"],
  he_sections: ["id", "tenant_id", "course_id", "term_id", "label", "created_at", "created_by"],
  he_enrolments: ["id", "tenant_id", "section_id", "learner_id", "created_at", "created_by"],
  he_section_meetings: ["id", "tenant_id", "section_id", "created_at", "created_by"],
  homework_items: ["id", "tenant_id", "term_id", "created_by", "created_at"],
  homework_submissions: ["id", "tenant_id", "homework_id", "learner_id", "created_at"],
  assessments: ["id", "tenant_id", "class_id", "subject_id", "term_id", "kind", "max_score", "created_by", "created_at"],
  online_exam_papers: ["id", "tenant_id", "class_id", "subject_id", "created_by", "created_at"],
  learning_materials: ["id", "tenant_id", "created_by", "created_at"],
};

describe("migration 009 grants and policies", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;

  beforeAll(async () => {
    ctx = await createTestApp();
  }, 120_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("UPDATE on the two grant tables is column-level, revocation columns only (review M-1)", async () => {
    const r = await ctx.pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.column_privileges
        WHERE grantee = 'figbloom_app' AND table_schema = 'public' AND privilege_type = 'UPDATE'
          AND table_name IN ('org_admin_school_delegations', 'staff_resource_grants')
        ORDER BY table_name, column_name`,
    );
    const by: Record<string, string[]> = {};
    for (const row of r.rows) (by[row.table_name] ??= []).push(row.column_name);
    expect(by).toEqual({
      org_admin_school_delegations: ["revoked_at", "revoked_by"],
      staff_resource_grants: ["revoke_reason", "revoked_at", "revoked_by"],
    });
  });

  it("finance tables and jobs: UPDATE is column-level and money, identity and provenance are never updatable (Stage 11)", async () => {
    for (const role of ["figbloom_app", "figbloom_worker"] as const) {
      const tables = Object.keys(EXPECTED_FINANCE_UPDATE_COLUMNS[role]);
      const r = await ctx.pool.query<{ table_name: string; column_name: string }>(
        `SELECT table_name, column_name FROM information_schema.column_privileges
          WHERE grantee = $1 AND table_schema = 'public' AND privilege_type = 'UPDATE'
            AND (table_name LIKE 'finance\\_%' OR table_name = 'jobs')
          ORDER BY table_name, column_name`,
        [role],
      );
      const by: Record<string, string[]> = {};
      for (const row of r.rows) (by[row.table_name] ??= []).push(row.column_name);
      expect(by, role).toEqual(EXPECTED_FINANCE_UPDATE_COLUMNS[role]);
      for (const t of tables) {
        const tbl = await ctx.pool.query<{ tbl: boolean }>(`SELECT has_table_privilege($1, $2, 'UPDATE') AS tbl`, [role, `public.${t}`]);
        expect(tbl.rows[0]?.tbl, `${role} ${t} table-level UPDATE`).toBe(false);
      }
      for (const [t, cols] of FINANCE_NEVER_UPDATABLE) {
        for (const col of cols) {
          const eff = await ctx.pool.query<{ upd: boolean }>(`SELECT has_column_privilege($1, $2, $3, 'UPDATE') AS upd`, [role, `public.${t}`, col]);
          expect(eff.rows[0]?.upd, `${role} ${t}.${col}`).toBe(false);
        }
      }
    }
    // neither runtime role may DELETE or TRUNCATE any finance table or jobs. TWO exceptions, both for the application role only:
    // - finance_fee_choices (docs/handoffs/FEE-STRUCTURE-DESIGN.md, migration 183) is a plain opt-in list (which learner takes which optional fee), removed
    //   row by row when the choice is withdrawn; it holds no money and no invoice refers to it (a bill snapshots its own lines).
    // - finance_invoice_lines (migration 212, owner decision 24 Dec 2026): "Take a fee off" deletes the fee's line from the invoice, under
    //   finance_invoice_line_delete_guard (invoice live, total never below paid or charges); the invoice's totals follow by trigger.
    // Every other privilege listed here is still refused for both.
    const del = await ctx.pool.query(
      `SELECT grantee, table_name, privilege_type FROM information_schema.role_table_grants
        WHERE grantee IN ('figbloom_app', 'figbloom_worker') AND table_schema = 'public'
          AND (table_name LIKE 'finance\\_%' OR table_name = 'jobs') AND privilege_type IN ('DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER')
          AND NOT (table_name IN ('finance_fee_choices', 'finance_invoice_lines') AND privilege_type = 'DELETE' AND grantee = 'figbloom_app')`,
    );
    expect(del.rows).toEqual([]);
  });

  it("communications announcements: UPDATE is column-level; identity and provenance are never updatable (Stage 12)", async () => {
    const tables = Object.keys(EXPECTED_COMMUNICATIONS_UPDATE_COLUMNS);
    const r = await ctx.pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.column_privileges
        WHERE grantee = 'figbloom_app' AND table_schema = 'public' AND privilege_type = 'UPDATE'
          AND table_name = ANY($1::text[])
        ORDER BY table_name, column_name`,
      [tables],
    );
    const by: Record<string, string[]> = {};
    for (const row of r.rows) (by[row.table_name] ??= []).push(row.column_name);
    expect(by).toEqual(EXPECTED_COMMUNICATIONS_UPDATE_COLUMNS);
    const forbiddenByTable: Record<string, string[]> = {
      communications_announcements: ["id", "tenant_id", "author_id", "created_at"],
      conversations: ["id", "tenant_id", "pair_key", "created_by", "created_at"],
      conversation_members: ["conversation_id", "tenant_id", "user_id"],
      medical_settings: ["tenant_id"],
      // 138 (W2.4) adds `title`: written once by the emit function, never updatable by the application (only `read_at` is).
      medical_notices: ["id", "tenant_id", "visit_id", "guardian_user_id", "learner_id", "outcome", "summary", "title", "created_at"],
      notification_preferences: ["user_id"],
      gate_visits: ["id", "tenant_id", "recorded_by", "arrived_at"],
      sick_bay_visits: ["id", "tenant_id", "learner_id", "logged_by"],
    };
    for (const [table, columns] of Object.entries(EXPECTED_COMMUNICATIONS_UPDATE_COLUMNS)) {
      for (const column of forbiddenByTable[table] ?? ["id", "tenant_id"]) {
        if (columns.includes(column)) continue;
        const eff = await ctx.pool.query<{ upd: boolean }>(
          `SELECT has_column_privilege('figbloom_app', $1, $2, 'UPDATE') AS upd`,
          [`public.${table}`, column],
        );
        expect(eff.rows[0]?.upd, `${table}.${column}`).toBe(false);
      }
      const priv = await ctx.pool.query<{ tbl: boolean; any_col: boolean }>(
        `SELECT has_table_privilege('figbloom_app', $1, 'UPDATE') AS tbl,
                has_any_column_privilege('figbloom_app', $1, 'UPDATE') AS any_col`,
        [`public.${table}`],
      );
      expect(priv.rows[0]?.tbl, `${table} table-level UPDATE`).toBe(false);
      expect(priv.rows[0]?.any_col, `${table} any-column UPDATE`).toBe(true);
    }
    const worker = await ctx.pool.query<{ table_name: string; privilege_type: string }>(
      `SELECT table_name, privilege_type FROM information_schema.role_table_grants
        WHERE grantee = 'figbloom_worker' AND table_schema = 'public'
          AND table_name LIKE 'communications\\_%'
        ORDER BY table_name, privilege_type`,
    );
    const wBy: Record<string, string[]> = {};
    for (const row of worker.rows) (wBy[row.table_name] ??= []).push(row.privilege_type);
    expect(wBy).toEqual({
      communications_announcement_deliveries: ["INSERT", "SELECT"],
      communications_announcements: ["SELECT"],
    });
  });

  it("directory tables: UPDATE is column-level and names only the columns the modules write (P3-AUDIT-009)", async () => {
    const tables = Object.keys(EXPECTED_DIRECTORY_UPDATE_COLUMNS);
    const r = await ctx.pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.column_privileges
        WHERE grantee = 'figbloom_app' AND table_schema = 'public' AND privilege_type = 'UPDATE'
          AND table_name = ANY($1::text[])
        ORDER BY table_name, column_name`,
      [tables],
    );
    const by: Record<string, string[]> = {};
    for (const row of r.rows) (by[row.table_name] ??= []).push(row.column_name);
    expect(by).toEqual(EXPECTED_DIRECTORY_UPDATE_COLUMNS);

    // The point of the change: identity and provenance are not updatable at all, as PostgreSQL
    // itself computes it — not merely absent from the list above.
    for (const [table, columns] of Object.entries(EXPECTED_DIRECTORY_UPDATE_COLUMNS)) {
      const forbidden = ["id", "tenant_id", "created_at", "created_by"].filter(
        (c) => !columns.includes(c),
      );
      for (const column of forbidden) {
        const exists = await ctx.pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
          [table, column],
        );
        if (exists.rows[0]!.n === 0) continue;
        const eff = await ctx.pool.query<{ upd: boolean }>(
          `SELECT has_column_privilege('figbloom_app', $1, $2, 'UPDATE') AS upd`,
          [`public.${table}`, column],
        );
        expect(eff.rows[0]?.upd, `${table}.${column} UPDATE`).toBe(false);
      }
      // Table-level UPDATE really is gone, and only the column-level privilege remains.
      const priv = await ctx.pool.query<{ tbl: boolean; any_col: boolean }>(
        `SELECT has_table_privilege('figbloom_app', $1, 'UPDATE') AS tbl,
                has_any_column_privilege('figbloom_app', $1, 'UPDATE') AS any_col`,
        [`public.${table}`],
      );
      expect(priv.rows[0]?.tbl, `${table} table-level UPDATE`).toBe(false);
      expect(priv.rows[0]?.any_col, `${table} any-column UPDATE`).toBe(true);
    }
  });

  it("academics CBC tables: UPDATE is column-level including migration 079 metadata/lifecycle columns", async () => {
    const tables = Object.keys(EXPECTED_ACADEMICS_079_UPDATE_COLUMNS);
    const r = await ctx.pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.column_privileges
        WHERE grantee = 'figbloom_app' AND table_schema = 'public' AND privilege_type = 'UPDATE'
          AND table_name = ANY($1::text[])
        ORDER BY table_name, column_name`,
      [tables],
    );
    const by: Record<string, string[]> = {};
    for (const row of r.rows) (by[row.table_name] ??= []).push(row.column_name);
    expect(by).toEqual(EXPECTED_ACADEMICS_079_UPDATE_COLUMNS);

    for (const [table, columns] of Object.entries(EXPECTED_ACADEMICS_079_UPDATE_COLUMNS)) {
      for (const column of ACADEMICS_079_NEVER_UPDATABLE[table] ?? ["id", "tenant_id"]) {
        if (columns.includes(column)) continue;
        const exists = await ctx.pool.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM information_schema.columns
            WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
          [table, column],
        );
        if (exists.rows[0]!.n === 0) continue;
        const eff = await ctx.pool.query<{ upd: boolean }>(
          `SELECT has_column_privilege('figbloom_app', $1, $2, 'UPDATE') AS upd`,
          [`public.${table}`, column],
        );
        expect(eff.rows[0]?.upd, `${table}.${column} UPDATE`).toBe(false);
      }
      const priv = await ctx.pool.query<{ tbl: boolean; any_col: boolean }>(
        `SELECT has_table_privilege('figbloom_app', $1, 'UPDATE') AS tbl,
                has_any_column_privilege('figbloom_app', $1, 'UPDATE') AS any_col`,
        [`public.${table}`],
      );
      expect(priv.rows[0]?.tbl, `${table} table-level UPDATE`).toBe(false);
      expect(priv.rows[0]?.any_col, `${table} any-column UPDATE`).toBe(true);
    }
  });

  it("activities: only detail/status/archive fields and member role are updatable", async () => {
    const tables = Object.keys(EXPECTED_ACTIVITIES_UPDATE_COLUMNS);
    const r = await ctx.pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.column_privileges
        WHERE grantee = 'figbloom_app' AND table_schema = 'public' AND privilege_type = 'UPDATE'
          AND table_name = ANY($1::text[])
        ORDER BY table_name, column_name`,
      [tables],
    );
    const by: Record<string, string[]> = {};
    for (const row of r.rows) (by[row.table_name] ??= []).push(row.column_name);
    expect(by).toEqual(EXPECTED_ACTIVITIES_UPDATE_COLUMNS);
    for (const table of tables) {
      const priv = await ctx.pool.query<{ tbl: boolean; any_col: boolean }>(
        `SELECT has_table_privilege('figbloom_app', $1, 'UPDATE') AS tbl,
                has_any_column_privilege('figbloom_app', $1, 'UPDATE') AS any_col`,
        [`public.${table}`],
      );
      expect(priv.rows[0]?.tbl, `${table} table-level UPDATE`).toBe(false);
      expect(priv.rows[0]?.any_col, `${table} any-column UPDATE`).toBe(true);
    }
  });

  it("row locking still works under column-level grants, so read-modify-write stays serialised (P3-AUDIT-012)", async () => {
    // The lost-update fix depends on SELECT ... FOR UPDATE, which needs an UPDATE privilege.
    // PostgreSQL accepts a column-level one, but that is not obvious from the catalogue
    // (has_table_privilege says false), so it is proved by executing the lock.
    const client = await ctx.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE figbloom_app");
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [ctx.ids.tenantA]);
      for (const table of Object.keys(EXPECTED_DIRECTORY_UPDATE_COLUMNS)) {
        await client.query("SAVEPOINT sp_lock");
        await expect(
          client.query(`SELECT 1 FROM ${table} LIMIT 1 FOR UPDATE`),
          `${table} FOR UPDATE`,
        ).resolves.toBeDefined();
        await client.query("RELEASE SAVEPOINT sp_lock");
      }
      await client.query("ROLLBACK");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
    }
  });

  it("matches the code-audit grant matrix", async () => {
    const grants = await ctx.pool.query<{ table_name: string; privilege_type: string }>(
      `SELECT table_name, privilege_type
       FROM information_schema.role_table_grants
       WHERE grantee = 'figbloom_app' AND table_schema = 'public'
       ORDER BY table_name, privilege_type`,
    );
    const actual: Record<string, string[]> = {};
    for (const row of grants.rows) {
      (actual[row.table_name] ??= []).push(row.privilege_type);
    }
    expect(actual).toEqual(EXPECTED);
    const excess = grants.rows.filter((r) =>
      ["TRUNCATE", "REFERENCES", "TRIGGER"].includes(r.privilege_type),
    );
    expect(excess).toEqual([]);
  });

  it("inventory item stock configuration uses only column-level UPDATE grants (migration 130)", async () => {
    const cols = await ctx.pool.query<{ column_name: string }>(
      `SELECT column_name FROM information_schema.column_privileges
        WHERE grantee = 'figbloom_app' AND table_schema = 'public'
          AND table_name = 'inventory_items' AND privilege_type = 'UPDATE'
        ORDER BY column_name`,
    );
    // Migration 054 already gave column-level UPDATE on the item's details; migration 130 adds the three stock columns (unit, consumable,
    // reorder_level). Nothing else is updatable (quantity moves through inventory_movements, id and tenant_id never change), and the
    // role has no table-level UPDATE.
    expect(cols.rows.map((r) => r.column_name)).toEqual([
      "asset_tag", "category", "condition", "consumable", "location", "name", "notes", "purchased_on", "quantity", "reorder_level",
      "retired_at", "tracking", "unit", "unit_cost_cents", "updated_at",
    ]);
    const priv = await ctx.pool.query<{ tbl: boolean }>(`SELECT has_table_privilege('figbloom_app', 'public.inventory_items', 'UPDATE') AS tbl`);
    expect(priv.rows[0]?.tbl).toBe(false);
  });

  it("users: no table-level privilege; password_hash is neither selectable nor updatable by the runtime role (migrations 011 and 013)", async () => {
    const cols = await ctx.pool.query<{ column_name: string; privilege_type: string }>(
      `SELECT column_name, privilege_type
         FROM information_schema.role_column_grants
        WHERE grantee = 'figbloom_app' AND table_schema = 'public' AND table_name = 'users'
        ORDER BY privilege_type, column_name`,
    );
    const sel = cols.rows.filter((r) => r.privilege_type === "SELECT").map((r) => r.column_name).sort();
    const upd = cols.rows.filter((r) => r.privilege_type === "UPDATE").map((r) => r.column_name).sort();
    // Migration 157 adds SELECT on second_phone and avatar_object_id (same exposure as phone: users has no RLS, the API filters by school).
    // Its UPDATE grant on users was revoked again by 162 (R-02 restored): the only write path is auth_update_own_profile(), so upd stays empty.
    expect(sel).toEqual(["avatar_object_id", "created_at", "email", "full_name", "id", "must_change_password", "phone", "second_phone", "status", "updated_at"]);
    expect(sel).not.toContain("password_hash");
    expect(upd).toEqual([]);
    expect(cols.rows.filter((r) => !["SELECT", "UPDATE"].includes(r.privilege_type))).toEqual([]);
    // Effective privilege on the hash column, as PostgreSQL computes it.
    const eff = await ctx.pool.query<{ sel: boolean; upd: boolean; ins: boolean; tbl_sel: boolean }>(
      `SELECT has_column_privilege('figbloom_app', 'public.users', 'password_hash', 'SELECT') AS sel,
              has_column_privilege('figbloom_app', 'public.users', 'password_hash', 'UPDATE') AS upd,
              has_column_privilege('figbloom_app', 'public.users', 'password_hash', 'INSERT') AS ins,
              has_table_privilege('figbloom_app', 'public.users', 'SELECT') AS tbl_sel`,
    );
    expect(eff.rows[0]).toEqual({ sel: false, upd: false, ins: false, tbl_sel: false });
  });

  it("HR & Payroll hand-off (migration 117): platform_school_links UPDATE is the three HR-answer columns only; tenants stays SELECT-only", async () => {
    const cols = await ctx.pool.query<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.column_privileges
        WHERE grantee = 'figbloom_app' AND table_schema = 'public' AND privilege_type = 'UPDATE'
          AND table_name IN ('platform_school_links', 'tenants')
        ORDER BY table_name, column_name`,
    );
    expect(cols.rows).toEqual([
      { table_name: "platform_school_links", column_name: "hr_checked_at" },
      { table_name: "platform_school_links", column_name: "hr_enabled" },
      { table_name: "platform_school_links", column_name: "hr_reason" },
    ]);
    const eff = await ctx.pool.query<Record<string, boolean>>(
      `SELECT has_table_privilege('figbloom_app', 'public.platform_school_links', 'UPDATE') AS links_tbl,
              has_column_privilege('figbloom_app', 'public.platform_school_links', 'tenant_id', 'UPDATE') AS links_tenant,
              has_column_privilege('figbloom_app', 'public.platform_school_links', 'platform_tenant_id', 'UPDATE') AS links_platform_id,
              has_column_privilege('figbloom_app', 'public.platform_school_links', 'registered_at', 'UPDATE') AS links_registered,
              has_table_privilege('figbloom_app', 'public.platform_school_links', 'INSERT') AS links_ins,
              has_table_privilege('figbloom_app', 'public.platform_school_links', 'DELETE') AS links_del,
              has_any_column_privilege('figbloom_app', 'public.tenants', 'UPDATE') AS tenants_upd,
              has_column_privilege('figbloom_app', 'public.tenants', 'hr_requested_at', 'SELECT') AS tenants_hr_sel`,
    );
    expect(eff.rows[0]).toEqual({
      links_tbl: false,
      links_tenant: false,
      links_platform_id: false,
      links_registered: false,
      links_ins: false,
      links_del: false,
      tenants_upd: false,
      tenants_hr_sel: true,
    });
  });

  it("revokes CREATE on schema public and does not reference a mode GUC", async () => {
    const create = await ctx.pool.query<{ app: boolean; pub: number }>(
      `SELECT has_schema_privilege('figbloom_app', 'public', 'CREATE') AS app,
              (SELECT count(*)::int FROM pg_namespace n, aclexplode(n.nspacl) x
                WHERE n.nspname = 'public' AND x.grantee = 0 AND x.privilege_type = 'CREATE') AS pub`,
    );
    expect(create.rows[0]?.app).toBe(false);
    expect(create.rows[0]?.pub).toBe(0);

    const sql = readFileSync(join(process.cwd(), "migrations", "009_runtime_rls_hardening.sql"), "utf8");
    expect(sql).not.toMatch(/authz_mode/);
    const policies = await ctx.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_policy
       WHERE pg_get_expr(polqual, polrelid) ILIKE '%authz_mode%'
          OR pg_get_expr(polwithcheck, polrelid) ILIKE '%authz_mode%'`,
    );
    expect(policies.rows[0]?.n).toBe(0);

    const owner = await ctx.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM pg_policy WHERE polname LIKE '%_owner' AND pg_get_expr(polqual, polrelid) ILIKE '%relowner%'`,
    );
    expect(owner.rows[0]?.n).toBeGreaterThanOrEqual(8);
  });

  it("asserts TEMPORARY is revoked from figbloom_app (effective privilege)", async () => {
    const temp = await ctx.pool.query<{ app_temp: boolean; public_temp: boolean }>(
      `SELECT has_database_privilege('figbloom_app', current_database(), 'TEMPORARY') AS app_temp,
              has_database_privilege('public', current_database(), 'TEMPORARY') AS public_temp`,
    );
    expect(temp.rows[0]?.app_temp).toBe(false);
    expect(temp.rows[0]?.public_temp).toBe(false);
  });

  it("a probe role with SELECT is not the owner and sees zero learner rows", async () => {
    await ctx.pool.query(`
      DO $$ BEGIN
        IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'figbloom_probe') THEN
          REVOKE ALL ON TABLE public.learners FROM figbloom_probe;
          REVOKE ALL ON SCHEMA public FROM figbloom_probe;
          IF EXISTS (
            SELECT 1 FROM pg_auth_members m
            JOIN pg_roles granted ON granted.oid = m.roleid
            JOIN pg_roles member ON member.oid = m.member
            WHERE granted.rolname = 'figbloom_probe' AND member.rolname = current_user
          ) THEN
            REVOKE figbloom_probe FROM CURRENT_USER;
          END IF;
          DROP ROLE figbloom_probe;
        END IF;
      END $$
    `);
    await ctx.pool.query(`CREATE ROLE figbloom_probe NOLOGIN`);
    await ctx.pool.query(`GRANT figbloom_probe TO CURRENT_USER`);
    await ctx.pool.query(`GRANT USAGE ON SCHEMA public TO figbloom_probe`);
    await ctx.pool.query(`GRANT SELECT ON learners TO figbloom_probe`);
    const client = await ctx.pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("SET LOCAL ROLE figbloom_probe");
      await client.query(`SELECT set_config('app.tenant_id', $1, true)`, [ctx.ids.tenantA]);
      const rows = await client.query(`SELECT id FROM learners`);
      expect(rows.rowCount).toBe(0);
      await client.query("ROLLBACK");
    } finally {
      await client.query("ROLLBACK").catch(() => undefined);
      client.release();
      await ctx.pool.query(`REVOKE figbloom_probe FROM CURRENT_USER`);
      await ctx.pool.query(`REVOKE ALL ON TABLE public.learners FROM figbloom_probe`);
      await ctx.pool.query(`REVOKE ALL ON SCHEMA public FROM figbloom_probe`);
      await ctx.pool.query(`DROP ROLE figbloom_probe`);
    }
  });
});
