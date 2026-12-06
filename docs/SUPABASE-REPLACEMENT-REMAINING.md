# Supabase Replacement — Status, Remaining Work, Blockers & Decisions

**Date:** 6 December 2026  
**Branch:** `feature/complete-supabase-replacement` (branched from `dev-joe` at `eb8bb9cd`)  
**Strategic Scope:** Clean-start database (fresh operational records). **Historical data migration from the 135 Supabase tables is cancelled**; the legacy Supabase project remains untouched as a read-only archive.  
**Production status:** **NOT deployed.** Production DNS, certificates, AWS infrastructure, and production databases were not modified.

---

## A. Completed

### 1. Worktree & Branch Recovery
- **Exam-paper web fields (W2.12 web half)** — recovered all 15 files from `sms-wt/web-exam-fields` and merged `ExamPapers` capabilities (`readMode`, `scheduling`, `examLink`) (`1837f4f9`).
- **Finance history import design** — preserved `apps/api/docs/FINANCE-HISTORY-IMPORT.md` on dedicated branch `feature/finance-import-design` (`ff804158`) in `sms-wt/finance-import-design` (kept outside active clean-start runtime scope).
- **`feature/copy-tool-content`** — left intact and untouched (historical copy tooling is cancelled per clean-start strategy).

### 2. General, Quick-Win & Approved Controls (`5aa9b16e`)
- **Migration `157_user_profile_fields.sql`**: added `second_phone` and `avatar_object_id` on `public.users` with explicit column-level `SELECT`/`UPDATE` grants to `figbloom_app`.
- **Account own profile editing** (`PATCH /v1/auth/me`, extended `PublicUser`, `Account.editProfile = true`).
- **Sick-bay notices** (`Parent.sickBayNotices = true`).
- **Organisation sign-up & school admin roster** (`Org.createOrganization = true`, `Org.schoolUpdated = true`, `Org.schoolAdmins = true`, `GET /v1/org/organizations/:organizationId/schools/:schoolId/admins`, `ConsoleShell.tsx` wired to `/signup`).
- **Medication compliance** (`Medical.medicationCompliance = true` wired in `medicalApi.ts` / `medical.ts`).
- **Learning material external HTTPS links** (`Materials.links = true` wired in `materialsApi.ts`, `materials.ts`, `LearningMaterials.tsx`).
- **Study-helper rules (G10)** (`Student.studyHelperChecks = true`): enforced learner opt-in and active online-exam block (HTTP `423 exam_in_progress`) in `apps/api/src/http/routes/ai.ts`.

### 3. Staff Subjects & Learner Profiles (`5118856f`)
- **Migration `158_staff_subjects_and_learner_profiles.sql`**: `staff_subjects`, `learner_bio_requests`, learner home/bio/avatar columns, extended `learner_health_profiles`, `staff_members.avatar_object_id`, and `school_profiles.logo_object_id` — all with forced tenant RLS and least-privilege grants.
- **API & Shared**: `GET /staff-subjects`, `GET/PUT /staff/:staffId/subjects`, extended `PATCH /learners/:learnerId`, `GET /bio-requests`, `GET /learners/:learnerId/bio-requests`, `POST /bio-requests/:requestId/decide`, extended `PUT/GET /health/learners/:learnerId/profile`, enriched `FamilyChild` & `childHealth`, and family endpoints `PUT /me/children/:learnerId/bio`, `GET /bio-request`, `POST /bio-request/:requestId/withdraw`, `PUT /home`.
- **Capabilities enabled**: `People.staffSubjects`, `People.learnerHome`, `People.learnerHealth`, `People.bioData`, `Parent.childProfile`.

### 4. Academic Workflows: Report Cards & Online Exams (`3049c906`)
- **Migration `159_report_cards_and_exam_scripts.sql`**: `report_card_publications.status` & `sent_at`; `online_exam_papers.results_released_at/by`; `online_exam_attempts` manual marks/feedback/final score/extensions/excusals/gradebook send tracking.
- **Report cards (W2.10–W2.11)**: draft publish option + `POST /report-cards/:reportCardId/send` (no withdraw per N11); `childReportCards` filtered to `status = 'published'` and enriched with `subject_rows`, position, attendance, fees, and comments.
- **Online exam scripts & marking (W2.13)**: written questions (`short_answer`, `long_answer`, `model_answer`), `GET /online-exam-papers/:paperId/attempts`, `POST /online-exam-attempts/:attemptId/mark`, `POST /online-exam-papers/:paperId/release` (N17), `POST .../override`, `POST .../send-to-gradebook`, learner released score read, and parent read `GET /me/children/:learnerId/online-exams`.
- **Capabilities enabled**: `ReportCards.draftWorkflow`, `Parent.reportCardPdf`, `Student.reportCardPdf`, `ExamPapers.writtenQuestions`, `ExamPapers.scripts`, `Student.examScores`, `Parent.examPapers`.

### 5. Remaining School Modules (`b0902548`)
- **Migration `160_school_modules_completion.sql`**: `subjects.learning_area_id`, `he_section_assessments`, `he_section_marks`, `ai_chats`, `ai_usage_monthly`, `finance_ai_helper_settings.ai_enabled`, `transport_routes.speed_limit_kph`, `route_stops.active`, `timetable_coverage` (compatible with and without the 4 pending attendance migrations), and `activity_events` — all with forced RLS.
- **API & Shared**: `apps/api/src/http/routes/modulesCompletion.ts` and `packages/shared/src/api/modulesApi.ts`, plus `stopSchedule`, `saveAiSettings`, and `replaceRouteStops` wired on API.
- **Capabilities enabled**: `Setup.kicdCatalogue`, `Setup.aiSettings`, `Grades.cbeGradebook`, `Grades.gpaGradebook`, `Student.higherEdPages`, `Ai.savedChats`, `Ai.studyHelperUsage`, `Ai.schoolSwitch`, `Medical.medicationRound`, `Fleet.routeStopEditor`, `Fleet.routeRiders`, `Fleet.speedAlerts`, `Fleet.tripAlertCounts`, `Timetable.coverageFlags`, `Dashboard.periodCoverage`, `Activities.events`, `Parent.activityEvents`.

### 6. Authentication Completion (`968dc4a2`)
- **Existing user transition**: Supabase bcrypt/GoTrue password hashes cannot be exported across systems. Under the clean-start architecture, staff, guardians, and learners authenticate natively against `apps/api` (`users`, `sessions`, `invitations`, `password_resets`, `mfa`). Schools onboard users via individual or bulk invitations (email via Resend when configured, or one-time shareable links/codes when email is off) and printable learner login slips.
- **Bulk learner password reset**: `POST /v1/tenants/:tenantId/bulk-student-accounts/reset-passwords` (up to 50 learners per batch, requires `resource.learner.write` + `assertRecentAuth`, `Cache-Control: no-store`, returns one-time passwords for slip printing).
- **Phone-only guardian invitations**: `POST /v1/tenants/:tenantId/bulk-invitations/guardians-phone` (up to 25 phone-only guardians per batch, generates one-time shareable `manual_sms_code` links/tokens with no external SMS credentials assumed).
- **Shared client**: `apiBulkResetStudentPasswords` and `apiBulkInvitePhoneGuardians` in `packages/shared/src/api/bulkInvitationsApi.ts`.

### 7. File Storage Replacement (F1–F5) (`df25691e`)
- **Migration `161_storage_object_links.sql`**: widened `storage_objects_owner_type_chk` (`homework_hand_in`, `announcement_attachment`, `chat_attachment`), added `storage_object_id` columns on `payment_proofs`, `learning_materials`, `online_exam_papers`, and added tenant-isolated `file_attachments` table with forced RLS.
- **API & Shared**: `apps/api/src/http/routes/attachments.ts` (`GET/POST /attachments`, `DELETE /attachments/:attachmentId`, `PATCH /school-profile/logo`, `PATCH /staff/:staffId/avatar`); presigned S3 upload flow (`apiUploadBlob`) in `packages/shared/src/api/storageApi.ts`; `onApi()` branches across `packages/shared/src/files.ts`, `packages/shared/src/materials.ts`, and `apps/web/src/lib/resumableUpload.ts`.
- **Capabilities enabled**: `Setup.schoolCrest`, `People.learnerDocuments`, `People.photos`, `Fees.proofFiles`, `Account.photo`, `Chat.attachments`, `Parent.homeworkFiles`, `Parent.materialFiles`, `Parent.paymentProofFiles`, `ExamPapers.fileAttachments`, `Materials.filesAndLinks`, `Homework.attachments`, `Student.homeworkFiles`, `Student.materialFiles`, `Student.paymentProofFiles`, `Announcements.attachments`.

### 8. Supabase Runtime Removal & Deployment Prep
- **API (`apps/api/src/`)**: verified **zero** runtime Supabase dependencies.
- **Shared (`packages/shared/src/`)**: guarded all remaining direct Supabase modules (`functionsService.ts`, `healthConsent.ts`, `paidPayments.ts`, `adminPeople.ts`, `messageRoster.ts`, `curriculum.ts`, `onlineClasses.ts`) — **0 unguarded `supabase()` modules remain**.
- **Web (`apps/web/src/`)**: `apps/web/src/lib/client.ts` now defaults to `BACKEND = "api"` when `VITE_BACKEND` is unset; `VITE_SUPABASE_URL` and `VITE_SUPABASE_ANON_KEY` are optional in `env.d.ts` and `.env.example`. Verified production web build succeeds with **zero Supabase environment variables set**.
- **Contract & Build Verification**:
  - Mandatory `.agents/SECURITY.md` scan: **passed** (11 config files clean, `.gitignore` protects `.env*`).
  - OpenAPI contract: **passed** (`430 paths, 541 operations`, `packages/shared/src/api/schema.d.ts` in sync).
  - `@figbloom/api` production build: **passed** (0 TS errors).
  - `@figbloom/shared` typecheck + targeted unit tests (`82/82`): **passed**.
  - `@figbloom/web` typecheck + zero-Supabase production build (`VITE_BACKEND=api`): **passed**.

### 9. Intentionally Preserved Hidden / Gated Flags (Unchanged)
- **28 decided-hidden controls** (`People.deleteLearner`, `ExamPapers.unpublishPaper`, `Grades.withdrawResults`, `Platform.curriculumPage`, `Platform.impersonationPage`, etc.) remain OFF.
- **Externally gated controls** (Signatures, LiveKit Calls/Live Classes, Bloom v2 AI features, SMS channel, Daraja M-Pesa STK prompt, Security-reviewed Org figures/invites, Platform tenant lifecycle) remain OFF until their providers/approvals are cleared.

---

## B. Remaining (Non-Blocking Follow-Up / Manual QA Scope)

1. **Comprehensive Manual QA & End-to-End Integration Testing**:
   - Run full disposable-Postgres API test suite (`npm test --workspace @figbloom/api`) in CI / Linux container to exercise migrations `157`–`161` and RLS/grant assertions against live PostgreSQL 16.
   - Manually QA every web portal (School Admin, Teacher, Parent, Student, Driver, Org Admin, Platform Admin) against a freshly migrated clean database with `VITE_BACKEND=api` and no Supabase env vars.
2. **Thin UI Wiring for Newly Added Endpoints**:
   - Bulk learner password reset (`apiBulkResetStudentPasswords`) and phone-only guardian invitations (`apiBulkInvitePhoneGuardians`) are live on the API and exported in `packages/shared`, ready to wire into `BulkSignInInvitationsView` once Decision #11 and SMS/handoff copy are finalized.
   - New API endpoints in `modulesCompletion.ts` (HE section assessments/marks, saved Bloom chats history panel, activity events creation/listing, period cover UI) have typed shared clients in `packages/shared/src/api/modulesApi.ts`; verify each screen's UX during manual QA.
3. **Mobile App (`apps/mobile`) Parity Check**:
   - Verify `apps/mobile` API build configuration defaults cleanly to `api` (no Supabase env required) and run Jest suite (`npm test --workspace @figbloom/mobile`) in CI.
4. **Optional Post-Cutover Cleanup (After Read-Only Archive Retirement)**:
   - Once the legacy Supabase read-only archive is permanently retired, legacy `if (!onApi())` fallback branches and `@supabase/supabase-js` can be pruned cleanly from `packages/shared` and `apps/web`.
5. **Pre-PR Gate Before Merging to `dev-staging` or `main`**:
   - Merge `main` into the release branch (resolving any migration timestamp / conflict questions with Mike first) and run `sh scripts/pre-pr-check.sh` before opening a PR into `dev-staging` or `main`.

---

## C. External Blockers

1. **Mike's Approval & `main` Catch-Up**: Merging `main` into `dev-joe`/`feature/complete-supabase-replacement` and resolving any conflict with live `main` changes or the 4 pending attendance migrations requires Mike's review/approval.
2. **Production AWS Infrastructure & Storage Provisioning (F0)**:
   - Deploying the production S3 files bucket (`S3_FILES_BUCKET`) and CDK data/service stacks (`infra/`) with production RDS sizing and load testing.
   - Provisioning DNS and TLS certificates for `sms-api.figbloom.org` and confirming `CORS_ALLOWED_ORIGINS` for the production web origin.
3. **Email Provider (Resend)**: Domain verification, production `RESEND_API_KEY`, `EMAIL_FROM`, and Resend plan/quota confirmation (until configured, invitations and resets fall back safely to one-time on-screen links/slips).
4. **SMS Provider Credentials**: No SMS gateway credentials are configured; phone-only guardian invitations currently produce one-time manual handoff links/codes, and `Announcements.smsAndEmail` stays gated.
5. **M-Pesa Daraja Production Credentials (FIG-1874)**: `Parent.mpesaPrompt` / `Student.mpesaPrompt` and live STK Push callbacks require Safaricom Daraja production keys and verified callback rate limits.
6. **LiveKit Credentials (Calls & Live Classes)**: `*.calls` and `*.liveClasses` remain gated until a LiveKit provider/account and server credentials are provisioned.
7. **Bloom v2 AI Provider Contract**: `Ai.webSearch`, `Ai.chatAttachments`, `Ai.guideSetupPlans`, `Ai.aiDrafting`, `ReportCards.aiComments`, `Inventory.stockInsights`, and `Announcements.aiHelper` remain gated on the Bloom v2 contract and credentials.
8. **Security Review Gates**:
   - `Org.schoolFigures` and `Org.inviteOrgAdmin` (G8) require security sign-off before enabling.
   - `Platform.tenantLifecycleActions` (R2/R5) requires security sign-off and `console.figbloom.org` contract alignment.

---

## D. Decisions Required

The following 11 product/operational decisions remain open and require explicit owner confirmation:

1. **Shared holiday date**: Confirm how shared/public holiday dates are modeled across schools (platform-wide calendar vs. per-school term calendar) and any target holiday cutover date.
2. **SMS provider and pricing**: Select the SMS provider (e.g., Africa's Talking, Twilio, etc.), pricing model, and per-school quota policy before wiring automated SMS delivery for announcements and phone-only guardian invitations.
3. **Live-class provider**: Confirm the live-class and in-app calling provider (LiveKit Cloud vs. alternative) and billing/retention terms before enabling `*.liveClasses` and `*.calls`.
4. **Bloom contract**: Finalize the Bloom v2 AI provider contract, data-processing terms, and usage caps before turning on Bloom v2 features.
5. **Resend plan and email quota**: Confirm the Resend plan tier, verified sending domain (`EMAIL_FROM`), and daily/monthly email quota for bulk school invitations and password resets.
6. **R10 school reconciliation and cutover decision**: Historical data migration is now cancelled in favor of a clean start; confirm the formal clean-start cutover protocol, freeze/archive date for the legacy Supabase system, and whether any existing R10 school needs manual opening balances entered in the fresh database.
7. **Late examination submissions**: Decide whether learners whose attempt expires at the deadline should have saved answers auto-submitted (as on legacy Supabase) or continue to be refused after the 120-second grace window (`exam_time_up`, current API behavior), and confirm mark-scaling rules when sending online exam scores to the Gradebook.
8. **Class teacher permissions after report-card publication**: Confirm whether class teachers should remain locked from editing comments after a report card is published (`409` on API, office-only override — current behavior matching Supabase) or be permitted to edit comments for subsequent re-publications.
9. **Report-card clubs option**: Decide whether to enable `ReportCards.activitiesOption` ("Clubs and achievements" section on report cards) now that `activity_events` exists on the API (`migration 160`), and confirm the exact layout/wording for the printed card.
10. **Learner slip printing**: Confirm the required format, fields, and operational handling rules for bulk learner login/password-reset printable slips (e.g. one-per-page tear-off slips vs. class table, expiry window, and re-print policy).
11. **Bulk learner password reset**: Confirm who is authorized to run bulk learner password resets (`resource.learner.write` + recent re-authentication — implemented on the API), the maximum batch size (currently 50), and whether resetting should immediately revoke all active learner sessions across devices.
