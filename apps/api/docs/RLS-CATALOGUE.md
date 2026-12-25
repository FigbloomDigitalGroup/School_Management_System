# RLS catalogue: protected tables and policies (FIG-1605)

Maintained by hand, enforced by `test/fig1605.policyCatalogue.test.ts`: every table that has row security
in the live catalogue must appear here (in backticks), be `FORCE`d, and carry no policy that lets the
runtime role `figbloom_app` (directly or through `PUBLIC`) in without a predicate. A new table with RLS
that is not listed here fails the suite.

Policy shape (migration 009 onward): one `FOR ALL TO figbloom_app` policy whose `USING` and `WITH CHECK`
are `tenant_id = app_current_tenant_id()`, plus one `FOR ALL TO PUBLIC` **owner-only** policy
(`current_user = pg_get_userbyid(relowner)`), which is what lets the migrator work under `FORCE`. There is
no mode GUC and no application-settable bypass.

| Table | Kind | Runtime policy (figbloom_app) | Created / hardened in | Runtime isolation test |
|---|---|---|---|---|
| `staff_area_grants` | tenant | `tenant_id = app_current_tenant_id()` | 004, 009 | `runtimeRls.http`, `stageC.*` |
| `school_role_assignments` | tenant | same | 004, 009 | same |
| `school_roles` | tenant | same | 004, 009 | same |
| `org_admin_school_delegations` | tenant | same | 005, 009 | same; FIG-1609 suites |
| `learners` | tenant, personal data | same | 006, 009 | `phase3.runtimeIsolation`, `vs1.learners` |
| `guardians` | tenant, personal data | same | 007, 009 | `phase3.runtimeIsolation`, `vs2.guardians` |
| `guardian_links` | tenant, personal data | same | 007, 009 | same |
| `school_profiles` | tenant | same | 016 | `phase3.runtimeIsolation` |
| `staff_members` | tenant, personal data | same | 018 | `phase3.runtimeIsolation` |
| `directory_documents` | tenant, personal data | same | 020 | `phase3.runtimeIsolation` |
| `staff_resource_grants` | tenant, access grants (guardian read/write, FIG-1614) | same | 025 | `phase3.runtimeIsolation`, `fig1614.guardianAccess` |
| `idempotency_keys` | tenant | tenant policy | 012 | `idempotency` |
| `school_memberships` | identity plane | tenant policy (active rows only) plus a SELECT-only self-read policy (`user_id = app_current_user_id()` while no tenant is set) so login and `/auth/me` work before a tenant is chosen | 009 | `runtimeRls.http`, `stageC.rlsOwnership` |
| `academic_years` | tenant | `tenant_id = app_current_tenant_id()` | 029 | `stage9.academics` |
| `academic_terms` | tenant | same | 029 | `stage9.academics` |
| `subjects` | tenant | same | 029 | `stage9.academics` |
| `classes` | tenant | same | 029 | `stage9.academics` |
| `class_memberships` | tenant | same | 029 | `stage9.academics` |
| `teaching_assignments` | tenant | same | 029 | `stage9.academics` |
| `timetable_slots` | tenant | same | 029 | `stage9.academics` |
| `assessments` | tenant | same | 030 | `stage9.academics` |
| `assessment_components` | tenant | same | 030 | `stage9.academics` |
| `mark_entries` | tenant | same | 030 | `stage9.academics` |
| `homework_items` | tenant | same | 030 | `stage9.academics` |
| `homework_submissions` | tenant (`SELECT, INSERT` + column-level `UPDATE` of the marking columns only: who marked it, in which role, when, and the clear; no `DELETE`: an undo keeps the row; the item and the learner are composite foreign keys) | same | 135 | `homework.handIn` |
| `learning_materials` | tenant, metadata only | same | 030 | `stage9.academics` |
| `report_card_publications` | tenant | same | 030 | `stage9.academics` |
| `report_card_comments` | tenant (`SELECT, INSERT` and a column-level `UPDATE` of the two texts, who and when; no `DELETE`: clearing sets the text to NULL) | same | 153 | `reportCards.options` |
| `grading_schemes` | tenant | same | 030 | `stage9.academics` |
| `curriculum_provenance` | tenant (platform rows have a null tenant and are invisible to the runtime role) | same | 031 | `stage9.academics` |
| `learning_areas` | tenant | same | 031 | `stage9.academics` |
| `strands` | tenant | same | 031 | `stage9.academics` |
| `sub_strands` | tenant | same | 031 | `stage9.academics` |
| `learning_outcomes` | tenant | same | 031 | `stage9.academics` |
| `rubric_descriptor_configs` | tenant | same | 031 | `stage9.academics` |
| `cbe_assessments` | tenant | same | 031 | `stage9.academics` |
| `cbe_results` | tenant | same | 031 | `stage9.academics` |
| `evidence_assets` | tenant, metadata only | same | 031 | `stage9.academics` |
| `learner_competency_ratings` | tenant | `tenant_id = app_current_tenant_id()` | 079 | `stage9.academics` |
| `learner_competency_rating_revisions` | tenant | `tenant_id = app_current_tenant_id()` | 081 | `stage9.academics` |
| `vehicle_locations` | tenant | `tenant_id = app_current_tenant_id()` | 082 | `stage13.transport` |
| `attendance_coverage` | tenant | `tenant_id = app_current_tenant_id()` | 083 | `stage10.attendance` |
| `timetable_publications` | tenant | `tenant_id = app_current_tenant_id()` | 084 | `stage9.academics` |
| `mfa_factors` | user | `user_id = app_current_user_id()` | 085 | `auth.mfa` |
| `mfa_recovery_codes` | user | `user_id = app_current_user_id()` | 085 | `auth.mfa` |
| `curriculum_reference_entries` | platform + optional school rows (`tenant_id` nullable); `figbloom_app` SELECT-only via `curriculum_reference_entries_read`; migrator/owner writes | `tenant_id IS NULL OR tenant_id = app_current_tenant_id()` | 079 | `stage910.rlsCatalogue` / FIG-1605 |
| `he_courses` | tenant (`SELECT, INSERT` + column-level `UPDATE (title, department)`; never the code or the credit hours) | same | 032, 132 | `stage9.academics`, `he.coursesSections` |
| `he_sections` | tenant (`SELECT, INSERT` + column-level `UPDATE (instructor_staff_id, room, capacity)`; the instructor is a staff record of the same school by a composite foreign key) | same | 032, 107, 132 | `stage9.academics`, `he.sectionInstructor`, `he.coursesSections` |
| `he_section_meetings` | tenant (`SELECT, INSERT` + column-level `UPDATE` of weekday, times, label, room and archive state; no `DELETE`; the section is a composite foreign key) | same | 132 | `he.coursesSections` |
| `he_enrolments` | tenant (`SELECT, INSERT` + column-level `UPDATE (status, withdrawn_at, withdrawn_by)`; the `he_enrolments_guard` trigger makes a withdrawal final for the runtime role) | same | 032, 132 | `stage9.academics`, `he.coursesSections` |
| `he_grades` | tenant | same | 032 | `stage9.academics` |
| `online_exam_papers` | tenant | same | 032 | `stage9.academics` |
| `online_exam_attempts` | tenant | same | 032 | `stage9.academics` |
| `attempt_marks` | tenant | same | 032 | `stage9.academics` |
| `attendance_settings` | tenant | same | 033 | `stage10.attendance` |
| `attendance` | tenant | same | 033 | `stage10.attendance` |
| `attendance_afternoon` | tenant | same | 033 | `stage10.attendance` |
| `early_sign_outs` | tenant | same | 033 | `stage10.attendance` |
| `early_sign_out_collectors` | tenant, collector PII | same | 033 | `stage10.attendance` |
| `mark_corrections` | tenant, append-only (SELECT + INSERT) | same | 035 | `stage910.ownerDecisions` |
| `cbe_result_revisions` | tenant, append-only (SELECT + INSERT) | same | 035 | `stage910.ownerDecisions` |
| `he_grade_revisions` | tenant, append-only (SELECT + INSERT) | same | 035 | `stage910.ownerDecisions` |
| `jobs` | tenant (`figbloom_app`: enqueue/read; `figbloom_worker`: SELECT only — all lifecycle updates go through `jobs_claim`, `jobs_complete`, `jobs_retry`, `jobs_dead`, `jobs_extend_lease` DEFINERs per 061) | `jobs_worker` mirrors the tenant predicate | 036, 061 | `stage11.finance`, `stage11.f8.settlementAuthority` |
| `finance_fee_items` | tenant | same (+ worker read) | 037 | `stage11.finance` |
| `finance_fee_categories` | tenant | same | 183 | `finance.feeStructure` |
| `finance_fees` | tenant | same | 183 | `finance.feeStructure` |
| `finance_fee_choices` | tenant | same | 183 | `finance.feeStructure` |
| `transport_fare_bands` | tenant | same | 184 | `finance.transport` |
| `transport_fare_band_terms` | tenant | same | 190 | `finance.transport` |
| `finance_invoices` | tenant; money columns derived by trigger, not writable | same (+ worker read) | 037 | `stage11.finance` |
| `finance_invoice_lines` | tenant; only a line's amount is edited (209, guarded); a line is deleted only by `figbloom_app`, from a live invoice, never leaving the total below paid or charged (212, guarded: "Take a fee off") | same (+ worker read) | 037, 209, 212 | `stage11.finance`, `finance.invoiceLineEdit`, `finance.feeRemoval` |
| `finance_charges` | tenant; void-only, never deleted | same (+ worker read) | 037 | `stage11.finance` |
| `finance_uniform_items` | tenant; edited and deactivated, never deleted | same | 186 | `finance.uniform` |
| `finance_uniform_sales` | tenant; void-only, never deleted; one sale per charge | same | 186 | `finance.uniform` |
| `finance_uniform_orders` | tenant; waits, then billed once or cancelled, never deleted; guard trigger | same | 191 | `finance.uniformOrders` |
| `finance_expense_categories` | tenant; renamed, ordered and archived, never deleted by the app (it goes with a school that has recorded nothing); the ready-made list is seeded for every school by 213 and a trigger on `tenants` | same | 213 | `finance.expenses` |
| `finance_expenses` | tenant; corrected while live, then cancelled with a reason, never deleted; guard trigger (who recorded it never changes, a cancelled entry is final) | same | 213 | `finance.expenses` |
| `finance_other_income` | tenant; the same rules and the same guard as `finance_expenses` | same | 213 | `finance.expenses` |
| `finance_expense_budgets` | tenant; one amount per category and academic year, set, changed and emptied, never deleted | same | 214 | `finance.incomeExpenditure` |
| `finance_invoice_adjustments` | tenant, append-only | same (+ worker read) | 037 | `stage11.finance` |
| `finance_payments` | tenant; settled payments immutable | same (+ worker settles pending prompts) | 037 | `stage11.finance` |
| `finance_mpesa_events` | tenant, append-only provider log (masked phone) | same (+ worker insert) | 038 | `stage11.finance` |
| `finance_mpesa_connections` | tenant, a school's own M-Pesa paybill and its encrypted Daraja secrets (`SELECT, INSERT` + column-level `UPDATE`; no `DELETE`: disconnecting wipes the secrets and keeps the row; `figbloom_worker` has a SELECT-only tenant policy so the settle job can ask Safaricom with the school's own credentials) | same | 176 | `mpesaConnection` |
| `finance_mpesa_unmatched_callbacks` | none: operator-only quarantine, no runtime privilege; written through a SECURITY DEFINER function | owner policy only | 038 | `stage910.rlsCatalogue` |
| `finance_payment_proofs` | tenant; reviewed proofs final, never deleted; file metadata only | same (+ worker read) | 038 | `stage11.finance` |
| `finance_reconciliation_runs` | tenant, append-only | same | 038 | `stage11.finance` |
| `finance_reconciliation_findings` | tenant; resolve-once | same | 038 | `stage11.finance` |
| `finance_ai_helper_settings` | tenant; billing held off by CHECK | same | 039 | `stage11.finance` |
| `finance_ai_helper_optins` | tenant | same | 039 | `stage11.finance` |
| `finance_ai_helper_optin_log` | tenant, append-only | same | 039 | `stage11.finance` |
| `communications_announcements` | tenant | same | 048 | `stage12.announcements` |
| `communications_announcement_reads` | tenant + user-scoped (`AS RESTRICTIVE` `user_id = app_current_user_id()` + audience check) | tenant + restrictive own-user policy | 048, 063 | `stage12.announcements`, `stage12.adversarial` |
| `communications_announcement_deliveries` | tenant | same (+ worker insert/select) | 048 | `stage12.announcements` |
| `notification_preferences` | user-scoped (`user_id = app_current_user_id()`) | own-row | 050 | `stage12.visitsPrefs` |
| `device_tokens` | user-scoped (`user_id = app_current_user_id()`) | own-row | 050 | `stage12.visitsPrefs` |
| `gate_visits` | tenant (operational status/timestamp column-scoped `UPDATE`) | same | 051, 063 | `stage12.visitsPrefs`, `stage12.adversarial` |
| `medical_settings` | tenant | same | 052 | `stage12.sickBay` |
| `sick_bay_visits` | tenant (a discharged visit needs a fresh `correction_reason` in every correcting statement; the guard consumes it into the corrections history and clears the column; since 137 a change of `time_in`, whether the visit is open or discharged, needs one too, and `UPDATE (time_in)` is the one column grant added) | same | 052, 063, 066, 137 | `stage12.sickBay`, `postAudit.boundaries`, `sickBay.visit` |
| `sick_bay_visit_corrections` | tenant `SELECT` only for the app; append-only (written by the definer guard with `corrected_by = app_current_user_id()`; 137 adds the nullable `previous_time_in` and `new_time_in` it records when `time_in` was corrected) | tenant | 066, 137 | `postAudit.boundaries`, `sickBay.visit` |
| `visit_medications` | tenant (`SELECT, INSERT` only: a medicine given is a record of care and is never edited or removed; the visit is a composite foreign key with `ON DELETE CASCADE`, the stock line a composite foreign key with `NO ACTION`, the stock movement a plain foreign key) | same | 137 | `sickBay.visit` |
| `medical_notices` | tenant + `AS RESTRICTIVE`: guardian `SELECT`/`UPDATE (read_at)` only their own (`guardian_user_id = app_current_user_id()`); `INSERT` only by a staff member of the tenant for a parent member of the tenant. Since 138 (W2.4) the API writes notices only through the definer function `medical_notices_emit` (so a super administrator and a delegated organisation administrator, who may change an outcome but are not members of those roles, are not refused), adds the nullable `title` and a unique index on `(visit_id, guardian_user_id, outcome)`; the policies and grants are unchanged (staff read no notices through the application: the read policy is the guardian's own) | tenant + restrictive guardian/staff policies | 052, 063, 066, 138 | `stage12.sickBay`, `postAudit.boundaries`, `sickBay.notices` |
| `conversations` | tenant + user-scoped (`AS RESTRICTIVE` `user_a_id = app_current_user_id() OR user_b_id = app_current_user_id()`) | tenant + restrictive participant policy | 053, 063 | `stage12.chat`, `stage12.adversarial` |
| `conversation_members` | tenant + user-scoped (`AS RESTRICTIVE` participant check via `conversations`) | tenant + restrictive participant policy | 053, 063 | `stage12.chat`, `stage12.adversarial` |
| `chat_messages` | tenant + user-scoped (`AS RESTRICTIVE` participant `SELECT`, `sender_id = app_current_user_id()` `INSERT`) | tenant + restrictive participant/sender policy | 053, 063 | `stage12.chat`, `stage12.adversarial` |
| `inventory_items` | tenant | same | 054, 064 | `stage13.inventory`, `stage13.adversarial` |
| `inventory_issues` | tenant | same | 054, 064 | `stage13.inventory`, `stage13.adversarial` |
| `behaviour_settings` | tenant; the app may `SELECT`, `INSERT` and `UPDATE` the setting columns, never `DELETE` (`BEHAVIOUR.md`) | same | 118 | `behaviour` |
| `behaviour_categories` | tenant; `UPDATE` only of name, points, severity, order and `archived_at`: a category is archived, never deleted. Same-school entries through the composite key `(category_id, tenant_id)` | same | 118 | `behaviour` |
| `behaviour_entries` | tenant; `SELECT`, `INSERT`, and `UPDATE` of the void and incident columns only. `behaviour_entries_guard` (invoker trigger) refuses every other change, so an entry is only ever voided or followed up; no `DELETE`. Same-school learner, category, class and subject through composite keys | same | 118 | `behaviour` |
| `behaviour_staff_notes` | tenant; `SELECT` and `INSERT` only (a staff-only note never changes). Same-school entry through `(entry_id, tenant_id)` | same | 118 | `behaviour` |
| `inventory_movements` | tenant; `SELECT` and `INSERT` only for the app (a stock movement is never rewritten or removed; the `inventory_movements_apply` trigger refuses any `UPDATE`, the owner's too). Same-school item through the composite key `(item_id, tenant_id)` (`INVENTORY-STOCK.md`) | same | 115 | `inventory.stock` |
| `leave_requests` | tenant | same | 055, 064 | `stage13.leave`, `stage13.adversarial` |
| `activities` | tenant | same (185 adds `fee_id` and `price_minor`, column-level `UPDATE`, and two INVOKER guard triggers) | 056, 185 | `stage13.activities`, `finance.activities` |
| `activity_patrons` | tenant | same | 056 | `stage13.activities` |
| `activity_members` | tenant | same (185: a `BEFORE INSERT` trigger allows one activity per fee) | 056, 185 | `stage13.activities`, `finance.activities` |
| `vehicles` | tenant | same | 057 | `stage13.transport` |
| `transport_routes` | tenant | same | 057 | `stage13.transport` |
| `route_stops` | tenant | same | 057, 064 | `stage13.transport`, `stage13.adversarial` |
| `vehicle_assignments` | tenant | same | 057 | `stage13.transport` |
| `learner_transport` | tenant | same | 057, 064 | `stage13.transport`, `stage13.adversarial`, `transport.learnerUnassign` (policy unchanged; migration 193 only grants DELETE) |
| `trips` | tenant | same | 057, 064 | `stage13.transport`, `stage13.adversarial` |
| `trip_events` | tenant (append-only: `SELECT, INSERT` only) | same | 086 | `transport.operations` |
| `trip_event_corrections` | tenant (append-only: `SELECT, INSERT` only; a child's drop-off or not-here mark taken back; `UNIQUE (event_id)`; composite keys to the trip, the event and the learner) | same | 139 | `fleet.reads` |
| `transport_notifications` | tenant + user-scoped (`AS RESTRICTIVE` recipient `SELECT`/`UPDATE (in_app_read_at)`; rows inserted only by a definer function) | tenant + restrictive recipient policy | 086 | `transport.operations` |
| `notification_outbox` | tenant (`SELECT, INSERT` for app; worker updates status/attempts) | tenant + worker | 089 | `notifications.engine` |
| `notifications` | tenant + user-scoped (`AS RESTRICTIVE` `recipient_user_id = app_current_user_id()`; `SELECT` + `UPDATE (read_at)` for app; worker inserts) | tenant + restrictive own-recipient + worker | 089 | `notifications.engine` |
| `notification_delivery_attempts` | tenant (`SELECT` for app; `SELECT, INSERT` for worker) | tenant + worker | 089 | `notifications.engine` |
| `storage_objects` | tenant (server-generated key trigger; immutable identity; worker cleans abandoned uploads) | tenant + worker | 090 | `storage.s3` |
| `export_jobs` | tenant (`SELECT, INSERT` for app; worker updates status/artifact) | tenant + worker | 091 | `exports.ooxml` |
| `learner_health_profiles` | tenant (restricted to `resource.medication.read/write`) | same | 092 | `health.medication` |
| `sms_settings` | tenant (`SELECT` only for app and worker: the monthly limit is written solely by the audited definer `platform_sms_limit_set`, rows are seeded for every school by 199 and a trigger on `tenants`; no `INSERT`, `UPDATE` or `DELETE`) + owner policy for the definers | same (SELECT) | 199 | `sms` |
| `sms_messages` | tenant, the text message log (`SELECT, INSERT` + column-level `UPDATE (status, provider_message_id, error_code, sent_at)`; a trigger lets a row move only `queued` to `sent` / `failed`; no `DELETE`; unique `(tenant_id, dedupe_key)` where set; invitation bodies are stored with the link replaced by `[link]`) + owner policy for the definers | same (`SELECT, INSERT` + the same column `UPDATE`) | 199 | `sms` |
| `sms_connections` | tenant, a school's own SMS account (Celcom or Onfon; the API key and partner / client ID AES-256-GCM encrypted, bound to the school and column; never returned): `SELECT` only for app and worker (the sender needs the keys; the worker sends announcement texts); no `INSERT`, `UPDATE` or `DELETE` for any runtime role: every write is a super-admin definer function (`platform_sms_connection_save/_tested/_disconnect`) + owner policy for the definers | same (`SELECT` only) | 211 | `sms.schoolAccounts` |
| `sms_school_preferences` | tenant, the school's own text choices (`payment_receipts`, on by default; `SELECT, INSERT` + column-level `UPDATE (payment_receipts, updated_by, updated_at)` for the app, written by `PUT /sms/preferences` for full school administrators only; no `DELETE`) | same (`SELECT, INSERT` + the same column `UPDATE`); the worker holds no grant | 207 | `payment.receipts` |
| `learner_admission_numbering` | tenant, one row per school: the automatic admission-number setting (`SELECT, INSERT` + column-level `UPDATE (enabled, prefix, digits, next_number, updated_by, updated_at)` for the app; no `DELETE`, turning it off is `enabled = false`) + owner policy for the table owner (no definers) | same (`SELECT, INSERT` + the same column `UPDATE`); the worker holds no grant | 208 | `learners.admissionNumbering` |
| `medication_authorizations` | tenant (trigger enforces explicit guardian consent before approval) | same | 092 | `health.medication` |
| `medication_schedules` | tenant (trigger enforces approved + consented authorization & active learner) | same | 092 | `health.medication` |
| `medication_administration_records` | tenant (append-only MAR; `SELECT, INSERT` only; unique per schedule+slot) | same | 092 | `health.medication` |
| `medication_administration_corrections` | tenant (append-only auditable MAR corrections; `SELECT, INSERT` only) | same | 092 | `health.medication` |
| `medication_incidents` | tenant (incident acknowledgement and resolution) | same | 092 | `health.medication` |
| `curriculum_import_batches` | tenant (import batch provenance and validation error reports) | same | 093 | `curriculum.catalogue` |
| `transport_incidents` | tenant (incident acknowledge/escalate/resolve lifecycle) | same | 094 | `stage78.transportAndBloom` |
| `import_batches` | tenant (`UPDATE (status, applied_at, preview_json)` for post-apply PII redaction) | same | 059, 062 | `stage16.importLearners`, `stage16.importLearners.adversarial` |
| `account_tokens` | **owner-only** (no runtime privilege; reached only through the `account_*` SECURITY DEFINER functions; stores token SHA-256 only) | same | 072 | `accounts.lifecycle` |
| `worker_heartbeats` | **owner-only** (written by `worker_heartbeat()`; read by `finance_ops_snapshot()`) | same | 071 | `finance.reconciliationCases` |
| `guardian_invitations` | **owner-only** (token hash only; reached only through the `guardian_*` SECURITY DEFINER functions) | same | 073 | `guardian.invitations` |
| `guardian_accounts` | **owner-only** (live guardian-record to login links; own links via `guardian_my_links()`; a parent's children in the current school via `family_my_children()`, 099; the parents a teacher may chat with via `teacher_chat_parents()`, 147) | same | 073 | `guardian.invitations`, `family.reads` |
| `learner_accounts` | **owner-only** (live login-to-learner links; the caller's own learner via `student_my_learner()`; made, reset, revoked and read by the school office only through the `student_account_*` SECURITY DEFINER functions) | same | 110 | `student.accounts` |
| `finance_unmatched_cases` | **owner-only** (platform operators reach it only through the `finance_unmatched_*` SECURITY DEFINER functions; no school owns an unmatched callback) | same | 074 | `finance.unmatchedCallbacks` |
| `finance_unmatched_case_notes` | **owner-only** (append-only operator notes) | same | 074 | `finance.unmatchedCallbacks` |
| `platform_incidents` | **owner-only**, no `tenant_id` (Figbloom's hand-typed incident list; super administrators reach it only through `platform_incidents_list`, `platform_incident_declare` and `platform_incident_resolve`; no school sees it; never deleted) | same | 121 | `platform.incidents` |
| `organization_signups` | **owner-only**, no `tenant_id` (organisation sign-up requests: a name, an address, a phone and the reviewer's reason; the public route stores one only through `org_signup_submit` and confirms it through `org_signup_verify`, super administrators read and decide them only through the `platform_org_signup*` SECURITY DEFINER functions; no school sees them) | same | 124 | `org.signup` |
| `plan_pricing` | **owner-only** (Figbloom plan prices; read and written only through `platform_billing_*` SECURITY DEFINER functions) | same | 122 | `platform.billing` |
| `platform_subscriptions` | **owner-only** (school subscription terms; read and written only through `platform_billing_*` SECURITY DEFINER functions) | same | 122 | `platform.billing` |
| `platform_invoices` | **owner-only** (Figbloom invoices for schools; read and written only through `platform_billing_invoice_*` SECURITY DEFINER functions) | same | 123 | `platform.billing` |
| `public_holidays` | **platform reference**, no `tenant_id` (the statutory public-holiday calendar, default `KE`; every school reads the same rows); `figbloom_app` SELECT-only via `public_holidays_read`, whose `USING (true)` is the one allowed unconditional runtime policy (named in `fig1605.policyCatalogue`); written only through the `platform_upsert_public_holiday` and `platform_delete_public_holiday` SECURITY DEFINER functions (`platform.holidays.manage`) | `true` (SELECT only) | 167 | `holidays`, `stage910.rlsCatalogue` |
| `school_days_off` | tenant (`SELECT, INSERT` + column-level `UPDATE (starts_on, ends_on, name, kind, archived_at)`; no `DELETE`) | same | 167 | `holidays` |
| `platform_organization_links` | **owner-only**, no `tenant_id` (organisation id to Figbloom platform id; written only by `platform_org_link_upsert()`) | same | 168 | `platformSync` |
| `platform_sync_queue` | **owner-only**, nullable `tenant_id` (the outbox to the Figbloom platform; queued by `platform_sync_enqueue()` and, for members, `platform_member_enqueue_for_user()`; claimed and settled only by `platform_sync_claim_due()` and `platform_sync_mark_result()`) | same | 168, 169, 170 | `platformSync` |
| `platform_webhook_deliveries` | **owner-only**, no `tenant_id` (delivery ids of signed platform webhooks, so a repeat is a no-op; written only by `platform_webhook_record_delivery()`) | same | 168 | `platformSync` |
| `figbloom_auth_exchanges` | **owner-only**, no `tenant_id` (SHA-256 of single-use, 60-second sign-in exchange codes; written and consumed only by `auth_create_figbloom_exchange()` and `auth_consume_figbloom_exchange()`) | same | 169 | `figbloomCognito` |
| `mfa_demo_codes` | **owner-only**, no `tenant_id` (a SHA-256 of user id + code, never the code, for the fixed step code of a DEMO account; written only by the operator command `demo-logins` as the database owner; the runtime role reaches it only through `auth_demo_step_code_ok` and `auth_mfa_state`, which answer for the caller only) | same | 171 | `auth.mfa` |
| `finance_bank_statements` | tenant (`SELECT, INSERT` + column-level `UPDATE (matched_count, unmatched_count, status)`) | same | 097 | `bankReconciliation.unit` |
| `finance_bank_statement_lines` | tenant (`SELECT, INSERT` + column-level `UPDATE (match_status, matched_payment_id, matched_invoice_id, matched_by, matched_at, match_note)`) | same | 097 | `bankReconciliation.unit` |
| `teacher_reports` | tenant (`SELECT, INSERT` + column-level `UPDATE` on editable/review fields) | same | 098 | `teacherReports.unit` |
| `platform_school_links` | tenant; `SELECT` plus column-level `UPDATE (hr_enabled, hr_reason, hr_checked_at)` for the app (117: the HR & Payroll hand-off records the platform's last answer about HR for its own school); an operator adds, removes and re-points rows (and sets `platform_tenant_id`) as the migrator | same | 108, 117 | `myHr`, `hrHandoff` |
| `staff_subjects` | tenant (`SELECT, INSERT` at table level and `UPDATE (archived_at)`; no `DELETE` (migration 165 revoked the one 158 granted): the staff route replaces a teacher's whole subject set by archiving the subjects left out and clearing the stamp on any added back. Same-school staff member and subject through composite keys; `UNIQUE (tenant_id, staff_id, subject_id)`) | same | 158, 165 | `stage910.rlsCatalogue` (policy shape only; no isolation test yet) |
| `learner_bio_requests` | tenant, personal data (`SELECT, INSERT` + column-level `UPDATE (status, decided_by, decided_at, note)`; the requested `changes`, the `previous` values and `requested_by` are never updatable; no `DELETE`: a request is decided or withdrawn, never removed. Same-school learner through `(learner_id, tenant_id)`) | same | 158 | `family.reads` |
| `he_section_assessments` | tenant (`SELECT, INSERT` only (the table-level `UPDATE` 160 granted was revoked by 165: the code only inserts and reads); no `DELETE`. Same-school section through `(section_id, tenant_id)`) | same | 160, 165 | `stage910.rlsCatalogue` (policy shape only; no isolation test yet) |
| `he_section_marks` | tenant, learner marks (`SELECT, INSERT` and `UPDATE (score, entered_by, updated_at)` since 165; the marks route upserts exactly those; one row per assessment and learner; an overwritten score leaves no revision row, unlike `he_grades` and `he_grade_revisions`. Same-school assessment and learner through composite keys) | same | 160 | `stage910.rlsCatalogue` (policy shape only; no isolation test yet) |
| `ai_chats` | tenant, one person's saved AI conversations in `messages` (`SELECT, INSERT` and `UPDATE (title, messages, archived_at, updated_at)` since 165; no `DELETE`: archived, never removed. Only the tenant policy: "only my own chats" is the `user_id` filter in the route, there is no `AS RESTRICTIVE` `user_id = app_current_user_id()` policy as on `conversations`) | same | 160 | `stage910.rlsCatalogue` (policy shape only; no isolation test yet) |
| `ai_usage_monthly` | tenant, per-learner counters (primary key `(tenant_id, learner_id, month_key)`; `SELECT, INSERT` only since 165 revoked the table-level `UPDATE`; the API only reads it today (`GET /ai/usage`), nothing inserts or updates a counter. Same-school learner through `(learner_id, tenant_id)`) | same | 160 | `stage910.rlsCatalogue` (policy shape only; no isolation test yet) |
| `timetable_coverage` | tenant (`SELECT, INSERT` and `UPDATE (status)` since 165; the route only sets `status = 'cancelled'`; no `DELETE`. Same-school slot through `(slot_id, tenant_id)`; `absent_staff_id` and `cover_staff_id` are plain `uuid` with no foreign key) | same | 160 | `stage910.rlsCatalogue` (policy shape only; no isolation test yet) |
| `activity_events` | tenant (`SELECT, INSERT` only since 165 revoked the table-level `UPDATE`; the API only inserts and reads today; no `DELETE`: archived by `archived_at`. Same-school activity through `(activity_id, tenant_id)`) | same | 160 | `stage910.rlsCatalogue` (policy shape only; no isolation test yet) |
| `file_attachments` | tenant (`SELECT, INSERT` + column-level `UPDATE (archived_at)`; no `DELETE`: an attachment is archived. `storage_object_id` and the polymorphic `owner_id` are plain `uuid` with no foreign key; the route checks the object is in the school before it inserts) | same | 161 | `stage910.rlsCatalogue` (policy shape only; no isolation test yet) |
| `finance_arrears_carry_forwards` | tenant (`SELECT, INSERT` only; immutable carry-forward ledger linking source invoice/term, target invoice/term, charge, and learner via composite foreign keys) | same | 173 | `schoolOperations.fig1883`, `stage910.rlsCatalogue` |
| `learner_exeats` | tenant (`SELECT, INSERT` + column-level `UPDATE (status, decided_by, decided_at, decision_note, returned_at, updated_at)`; no `DELETE`) | same | 173 | `schoolOperations.fig1883`, `stage910.rlsCatalogue` |
| `library_books` | tenant (`SELECT, INSERT` + column-level `UPDATE (title, author, category, isbn, shelf_location, copies_total, copies_available, archived_at, updated_at)`; no `DELETE`) | same | 173 | `schoolOperations.fig1883`, `stage910.rlsCatalogue` |
| `library_loans` | tenant (`SELECT, INSERT` + column-level `UPDATE (status, returned_at, returned_by, condition_note)`; no `DELETE`) | same | 173 | `schoolOperations.fig1883`, `stage910.rlsCatalogue` |
| `boarding_houses` | tenant (`SELECT, INSERT` + column-level `UPDATE (name, gender, capacity, patron_user_id, active, updated_at)`; no `DELETE`) | same | 173 | `schoolOperations.fig1883`, `stage910.rlsCatalogue` |
| `boarding_allocations` | tenant (`SELECT, INSERT` + column-level `UPDATE (status, vacated_at, bed_label, notes, updated_at)`; partial unique active index per `(tenant_id, learner_id)`) | same | 173 | `schoolOperations.fig1883`, `stage910.rlsCatalogue` |
| `school_retention_policies` | tenant (`SELECT, INSERT` + column-level `UPDATE (audit_retention_days, attendance_retention_days, finance_retention_days, learner_records_retention_days, visitor_log_retention_days, auto_archive_enabled, updated_by, updated_at)`; no `DELETE`; `tenant_id` primary key; worker `SELECT` via `school_retention_policies_worker_select` from 194) | same | 174, 194 | `schoolOperations.fig1883`, `stage910.rlsCatalogue` |
| `finance_arrears_imports` | tenant (`SELECT, INSERT` only; append-only arrears import batch ledger for duplicate detection and `Idempotency-Key` replay; no `UPDATE`, no `DELETE`) | same | 194 | `fig1883.exportRetentionArrears`, `stage910.rlsCatalogue` |
| `learner_admission_numbering` | tenant, the school's automatic admission number setting (`tenant_id` primary key; `SELECT, INSERT` + column-level `UPDATE (enabled, prefix, digits, next_number, updated_by, updated_at)`; no `DELETE`; written by `PUT /admission-numbering` for school administrators, and `next_number` moves under `SELECT ... FOR UPDATE` when `POST /learners` or the learner CSV import gives a number) | same (`SELECT, INSERT` + the same column `UPDATE`); the worker holds no grant | 208 | `learners.admissionNumbering` |

Not in this table on purpose: `security_audit_events` carries `tenant_id` for attribution but is an
append-only log; the runtime role holds `INSERT` only (asserted in `phase3.runtimeIsolation`). Identity-plane
tables (`users`, `sessions`, organisation and platform tables) are application-filtered by design
(`TENANT-ISOLATION.md`, decision D-3) and reached through narrow `SECURITY DEFINER` functions where they
hold secrets.

Teacher reads (migration 103, `TEACHER-READS.md`) add no table, policy or grant: `/me/teaching/*`, the widened
academic-year and term reads and the chat names read `classes`, `class_memberships`, `learners`, `staff_members`,
`teaching_assignments`, `academic_years`, `academic_terms` and `school_memberships` under the policies above, plus the
granted `users` columns (`full_name`, `status`). The per-class filter is application code (`teachingClassIds`).

Teacher reads part 2 (`TEACHER-READS.md`, no migration) read `homework_items`, `learning_materials` and `online_exam_papers`
for the classes the caller teaches, and `inventory_issues` joined to `inventory_items` for the caller's own open issues
(`GET /me/inventory/issues`), under the same policies; nothing is added or widened.

The school audit log (migration 106, `SCHOOL-AUDIT.md`) adds no table, policy or grant. `security_audit_events` keeps no
`SELECT` grant for the runtime role; the one read is the `SECURITY DEFINER` function `school_audit_events`, which takes the school
from `app_current_tenant_id()` and returns only business events, never the `detail` or `ip` columns.

Teacher reads part 3 (migration 107, `TEACHER-READS.md`) adds one nullable column, `he_sections.instructor_staff_id`, with the
foreign key `(instructor_staff_id, tenant_id)` to `staff_members (id, tenant_id)` (`ON DELETE RESTRICT`) and a column-level
`UPDATE` grant to `figbloom_app` on that column only. No table, policy or definer function is added. `GET /me/teaching/he-sections`
and its `/enrolments` roster read `he_sections`, `he_courses`, `academic_terms`, `he_enrolments`, `learners` and `staff_members`
under the policies above; "the caller is the instructor" is the join to the caller's own active, linked staff record.

Higher-education courses and sections (W1.8, migration 132, `HIGHER-ED-COURSES.md`) adds one table, `he_section_meetings`, with the standard
tenant and owner policies, `SELECT, INSERT` and a column-level `UPDATE` grant (no `DELETE`), and new columns on three existing tables
(`he_courses.department`, `he_sections.room` and `capacity`, `he_enrolments.withdrawn_at` and `withdrawn_by`) with the column-level
`UPDATE` grants named above. It adds one trigger function, `he_enrolments_guard` (not `SECURITY DEFINER`, fixed `search_path`), and
no definer function and no policy that calls `has_perm`.

Homework hand-in (W2.1, migration 135, `HOMEWORK-HAND-IN.md`) adds one table, `homework_submissions`, with the standard tenant and owner
policies, `SELECT, INSERT` and a column-level `UPDATE` grant (no `DELETE`: marking undone keeps the row), and no trigger, no definer
function and no policy that calls `has_perm`. Who may mark (a learner for their own learner, a parent for a young learner) is application
code, behind the same family and learner gate as the per-learner reads; the policies only keep a row inside one school.

Buses: reads and undo (W2.5, migration 139, `FLEET-READS.md`) adds one table, `trip_event_corrections`, with the standard tenant and owner
policies and `SELECT, INSERT` only (no `UPDATE`, not even a column grant, no `DELETE`): taking a child's mark back writes a row beside the
event and never edits the append-only `trip_events`. It adds the column `trip_events.mark_round` (set by the guard, covered by the INSERT
grant the table already has), replaces the unique index `trip_events_learner_once` and the invoker guard function `trip_events_guard()`
(`CREATE OR REPLACE`, same signature), and adds one invoker trigger function, `trip_event_corrections_guard()` (fixed `search_path`). It
adds no definer function (`transport_fanout_notifications` is unchanged) and no policy that calls `has_perm`. The three new reads (a
route's stops, a route's riders, who drives which vehicle) need no database object. Who may read or take a mark back is application code
(`resource.transport.read`, `.write` and `.drive`); the policies only keep a row inside one school.

The sick bay visit (W2.3, migration 137, `SICK-BAY-VISIT.md`) adds one table, `visit_medications`, with the standard tenant and owner
policies and `SELECT, INSERT` only (no `UPDATE`, no `DELETE`, not even a column grant), and no trigger, no definer function and no
policy that calls `has_perm`. It replaces the existing definer guard `sick_bay_visits_guard()` (no new function), adds the nullable
`previous_time_in` / `new_time_in` columns to `sick_bay_visit_corrections` (still `SELECT` only for the app), and grants the one column
`UPDATE (time_in)` on `sick_bay_visits`. Who may give a medicine, mark the register from a visit or read the stock picker is application
code (`resource.medical.write` / `.read`); the policies only keep a row inside one school.

My HR (`MY-HR.md`, migration 108) adds the one table above and no function or definer. `/me/hr/*` read it under the tenant policy; every call to Figbloom HR happens after that transaction has committed.

The HR & Payroll hand-off (`HR-HANDOFF.md`, slice H1, migration 117) adds no table and no policy. It adds the nullable column
`platform_school_links.platform_tenant_id` (operator-written) and the column-level `UPDATE` grant above; the update runs under
the same tenant policy, so a school can only record an answer about itself. It adds `tenants.hr_requested_at` and
`hr_requested_by` (`tenants` is an identity table, still `SELECT`-only for the runtime role); their one write path is the
`SECURITY DEFINER` function `hr_record_request()`, which takes the school and the person from `app_current_tenant_id()` and
`app_current_user_id()`. Every call to the platform happens between two short tenant transactions, with no connection held.

Migrations 157 to 165 (the Supabase replacement branch) add the nine tables above and no other table. They also add: `users.second_phone`
and `users.avatar_object_id` (157: `SELECT` only for the runtime role; 162 revokes the `UPDATE` that 157 granted on `users`, so the only
write path is the definer function `auth_update_own_profile()`); the object-link columns `learners.avatar_object_id`,
`staff_members.avatar_object_id`, `school_profiles.logo_object_id` and `storage_object_id` on `finance_payment_proofs`,
`learning_materials` and `online_exam_papers` (158, 161: plain `uuid`, no foreign key; a column-level `UPDATE` each except on
`finance_payment_proofs`, whose guard trigger refuses any change outside the review columns, so its link is set on `INSERT`); and
`org_school_admins()` (164: a definer reader, no table). 163 adds only permission rows. 165 narrows what 158 and 160 granted on the
new tables to column-level `UPDATE` (and archives `staff_subjects` rows instead of deleting them).

Migration 194 (`FIG-1883`) adds `learners.anonymized_at` (no `UPDATE` grant to `figbloom_app`; written only by `worker_enforce_retention_policies`),
the append-only `finance_arrears_imports` table above, and read-only `figbloom_worker` `SELECT` grants with tenant-bound `*_worker_select` policies
(matching migration 091: `FOR ALL TO figbloom_worker USING (tenant_id = app_current_tenant_id()) WITH CHECK (tenant_id = app_current_tenant_id())`,
with `SELECT` only) on the 25 existing forced-RLS tables read by async `full_school` exports: `school_retention_policies`, `academic_years`,
`subjects`, `guardians`, `guardian_links`, `class_memberships`, `mark_entries`, `attendance_afternoon`, `early_sign_outs`, `boarding_houses`, `boarding_allocations`,
`learner_exeats`, `library_books`, `library_loans`, `school_memberships`, `vehicles`, `transport_routes`, `inventory_items`, `leave_requests`,
`gate_visits`, `sick_bay_visits`, `cbe_assessments`, `report_card_publications`, `learner_competency_ratings`, and `learning_areas`.

## Updating this file

Add the row in the same commit as the migration that creates the table. The test above fails otherwise.
