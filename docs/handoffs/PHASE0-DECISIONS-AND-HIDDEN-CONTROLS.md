# Phase 0 Decisions & Hidden Controls Register

Written 2026-12-11 against `dev-joe` (`381a229f`). Captures the recommended owner defaults for all Phase 0 unblockers and a complete, written justification for every control that is `false` on the API build (`packages/shared/src/capabilities.ts`).

---

## 1. Phase 0 Decisions (Recommended Owner Defaults)

| # | Decision | Recommended Default | Rationale & Operational Impact |
|---|---|---|---|
| 1 | **Shared holiday cutover date** | **19–22 December 2026** holiday cutover window (ahead of Term 1 2027 opening **Mon 4 Jan 2027**). | Gives schools a zero-instruction window before Term 1 opens. `apps/api/migrations/167_school_holidays.sql` already seeds Kenya 2027 statutory public holidays (`public_holidays`) and per-school `school_days_off`. |
| 2 | **Production S3 bucket** | Provision the private `SchoolsApiData-prod` S3 files bucket via `infra/` (`FIG-1873`) with AES-256 encryption, `BlockPublicAcls`, and strict CORS for `https://schoolmanagement.figbloom.org`. | Unblocks all 16 file-upload capabilities (`Setup.schoolCrest`, `People.learnerDocuments`, `People.photos`, `Fees.proofFiles`, `Account.photo`, `Chat.attachments`, homework/material/exam attachments) which are already wired in `apps/api` and `apps/web`. |
| 3 | **Read-only Supabase role (R3)** | Create a dedicated PostgreSQL role `figbloom_archive_ro` with `default_transaction_read_only = on`, `USAGE` on `public`, and `SELECT` only on archive tables (no `INSERT`/`UPDATE`/`DELETE`/DDL, no `auth.*` password hashes). | Satisfies R3 least-privilege access for post-cutover reconciliation (`scripts/supabase-to-api/`) and archive lookup without risking mutation of frozen records. |
| 4 | **SMS & live-class providers** | **Africa's Talking** for SMS notifications/bulk parent invites (`FIG-1876`); **LiveKit Cloud** for live classes & calls (`*.liveClasses`, `*.calls`). | Africa's Talking has native Kenyan shortcode/MNO delivery and predictable KES pricing; LiveKit matches the existing token route shape and avoids self-hosting media servers. |
| 5 | **`alliance-boys` vs `alliance`** | Keep **`alliance`** as the canonical school slug on the API build; freeze and archive `alliance-boys` on Supabase after count reconciliation. | Avoids duplicate tenant records and matches existing `PUBLIC-SCHOOL-LOOKUP.md` examples and `/s/alliance` links. |
| 6 | **Phone-only guardians (`FIG-2374`)** | Use the implemented one-time shareable link/code batch flow (`POST /v1/tenants/:tenantId/bulk-invitations/guardians-phone`, 25 per batch in `BulkSignInInvitations.tsx`) at cutover; layer automated Africa's Talking SMS delivery in Phase 3 (`FIG-1876`). | Unblocks onboarding of parents who have no email address without delaying cutover on SMS provider credentials. |
| 7 | **Mike's approval flow** | Open one clean catch-up PR `dev-joe` → `dev-staging` → `main` containing `sh scripts/pre-pr-check.sh` output, database object list, and explicit review sign-off for the five re-dated `20261126*` attendance migrations plus the Phase 2 Supabase freeze banner (`supabase/`). | Satisfies `AGENTS.md` / `CLAUDE.md` rules without splitting dependent API/web work or touching live `main` migrations. |

---

## 2. Complete Audit of Hidden Controls (`*_ON_API = false` in `packages/shared/src/capabilities.ts`)

Every `false` flag in `*_ON_API` on `dev-joe` is accounted for below so **no control is hidden without a written reason**.

### A. Superseded by Newer API-Native Controls (9 flags)

These legacy Supabase flags are `false` because the API replaced them with safer, explicit controls that are `true` on `dev-joe`:

| Flag | Replacement on API | Written Reason |
|---|---|---|
| `People.inviteGuardians` | `People.guardianInvitations` (`true`) | Bulk-creating shared guardian passwords is replaced by per-guardian email or phone-link invitations (`guardianInvitations`). |
| `People.guardianColumn` | Learner detail card | Guardian details live on the learner's own record card instead of a placeholder column in the roster table. |
| `People.staffAccounts` | `People.staffSignIn`, `People.staffArchive` (`true`) | Staff are directory records first, with explicit email invitations and soft-archive/restore rather than destructive account removal. |
| `Access.schoolRoles` | `Access.perPersonAreas` (`true`) | Custom role names are replaced by explicit per-person admin area grants (`staff_area_grants`) per owner decision N13. |
| `Audit.fieldChanges` | `Audit.everyChange` (`false`) | Audit rows omit raw field payloads by design so names, amounts, and health PII never leak into general school logs. |
| `Audit.everyChange` | Classified school audit log | Only deliberately classified business events are exposed to schools; auth failures, raw reads, and system events stay operator-only. |
| `Medical.recordOpenAuditVisibleToSchool` | `Medical.recordOpenAudited` (`true`) | Health record reads are audited in `security_audit_events`, but `*.viewed` events stay hidden from school logs by design (`SICK-BAY-NOTICES.md`). |
| `Org.addSchool` | Platform provisioning | Schools are provisioned by platform super-admins (and self-serve orgs via `/signup`), not ad-hoc from the org console. |
| `Org.openForSignIn` | First-admin invite acceptance | Schools transition from `onboarding` to `active` automatically when the first invited school admin accepts their invitation (`account_accept_invitation`). |

### B. Intentionally Hidden by Owner/Design Decision (19 flags)

| Flag | Decision | Written Reason |
|---|---|---|
| `People.deleteLearner` | N10 / Archive-only | Hard-deleting learners erases fee, attendance, and mark audit trails; learners are archived instead. |
| `People.passwordResets` | Office-controlled resets | Direct password resets for login-ID learners use `POST /bulk-student-accounts/reset-passwords` (`Sign-in invitations` page); staff/admins use email reset links. |
| `People.importByAreaHolders` | N14 | CSV learner import stays restricted to full `school_admin` accounts rather than `area.people` delegates. |
| `Announcements.recipientsChoice` | API audience rule | Class/year announcements notify parents, learners, and teachers together; per-role sub-filtering on class announcements is omitted. |
| `Leave.optionalReason` | N12 | Leave requests require at least a 3-character reason for auditability. |
| `Grades.withdrawResults` | N11 | Published exam marks are final; post-publication fixes use append-only `POST /mark-corrections` with a reason. |
| `ExamPapers.unpublishPaper` | Student attempts invariant | Once published, learners may already have started attempts; papers can be archived, not reverted to draft (`higherEd.ts`). |
| `Chat.oversight` | N6 (Privacy) | School admins see only conversations they participate in; silent school-wide private chat surveillance is intentionally omitted. |
| `Medical.medicationRequests` | N7 | API reverses the flow: school proposes medication schedules and guardians grant consent (`Parent.medicationConsent = true`), instead of guardians requesting unverified meds. |
| `Parent.medicationRequests` | N7 | Same as `Medical.medicationRequests` above. |
| `Parent.childLogins` | Office slip workflow | Parents cannot reset learner login passwords; the school office issues and prints learner slips centrally. |
| `Fleet.breakdownTellsFamilies` | Office-mediated comms | Breakdown incidents alert the school office, which decides whether and what to message families. |
| `Fleet.driverLiveFeed` | Driver self-position | Drivers do not hold school-wide fleet read access; the driver app tracks its own GPS position only. |
| `Org.pageViewLog` | Privacy & noise reduction | Org audit log records explicit mutations (`org_my_audit_events`) rather than logging every passive page navigation. |
| `Platform.curriculumPage` | D6 | Each school owns and verifies its own KICD learning areas (`setup-classes-subjects.md`). |
| `Platform.impersonationPage` | D4 | User impersonation is disallowed by owner security decision; no impersonation log or UI exists. |
| `Platform.tenantMrrAndSeats` | D3 ("do not invent figures") | Plans do not carry seat counts yet, so MRR and seat utilization are omitted rather than estimated from list prices. |
| `Platform.tenantIllustrativeCharts` | Risk R6 | Hard-coded / illustrative "Daily active users" and "Role adoption" charts are banned on the API build. |
| `Platform.liveProviderChecks` | N9 | Platform health page reports API/DB/worker ops status without pinging external third-party credentials on load. |

### C. Externally Gated — Credentials, Contracts, or Security Sign-Off (27 flags)

These controls remain `false` solely until their external provider, contract, or security review gate clears in Phases 3–5:

| Gate | Flags (`false` on API) | Linear / Blocker |
|---|---|---|
| **M-Pesa Daraja** (2) | `Parent.mpesaPrompt`, `Student.mpesaPrompt` | `FIG-1874`: requires production Daraja keys, `DARAJA_CALLBACK_SECRET`, and `DARAJA_TENANTS` allowlist / 429 retry. |
| **SMS Provider** (1) | `Announcements.smsAndEmail` | `FIG-1876`: requires Africa's Talking credentials & per-school quota policy. |
| **LiveKit Calls & Live Classes** (9) | `People.staffCalls`, `Account.calls`, `Chat.calls`, `Timetable.liveClasses`, `Parent.liveClasses`, `Parent.calls`, `Student.liveClasses` | N2 / C13: requires LiveKit Cloud account and credentials (`7` UI flags; all share the LiveKit integration). |
| **Bloom v2 AI Contract** (7) | `Announcements.aiHelper`, `ReportCards.aiComments`, `Inventory.stockInsights`, `Ai.webSearch`, `Ai.chatAttachments`, `Ai.guideSetupPlans`, `Ai.aiDrafting` | N3 / G3: requires Bloom v2 structured-output/metering contract (`bloom-school/1` is text-only 4,000 chars). |
| **Document Signatures** (6) | `Announcements.signatures`, `Fees.invoiceSignatures`, `ReportCards.signatures`, `Dashboard.pendingSignatures`, `Parent.signatures`, `Student.signatures` | N1 / C12 (`FIG-1880`): requires legal/workflow spec before building signature requests. |
| **HR Leave L3/L4** (1) | `Leave.hrLeave` | N5 / D7: requires `HR_LEAVE_ENABLED` inbound events & employee apply flow. |
| **Security Sign-Off (G8 / R2 / R5)** (3) | `Org.schoolFigures`, `Org.inviteOrgAdmin`, `Platform.tenantLifecycleActions` | Requires final security review (`SECURITY-REVIEW-G8-R2-R5.md`) and `console.figbloom.org` contract alignment. |

### D. Remaining Open Product Decision (1 flag)

| Flag | Current State | Recommendation |
|---|---|---|
| `ReportCards.activitiesOption` | `false` (`POST /report-cards` rejects `show_activities`) | **Enable (`true`)** after confirming the printed report card "Clubs & achievements" layout: `activity_events` already exists in migration 160 (`Activities.events = true`). |

---

## 3. Demo Calendar Rollover (Before 5 Jan 2027) & Paste-Ready Linear Issue

### Why this executes on 4 Jan 2027 (not on 11 Dec 2026)

`packages/shared/src/demo.ts` defines `DEMO_TERM_3 = { starts_on: "2026-08-31", ends_on: "2027-01-04" }` so that it covers every day through **4 Jan 2027** (`FIG-1400` requires attendance registers to fall inside the current term). Shifting `DEMO_TERM_3` forward to `2027-08-31..2028-01-04` *before* January 2027 would put `starts_on` in the future relative to today (`2026-12-11`), breaking:
- `e2e/setup.spec.ts` (which deletes terms with `year >= 2027` and creates `Term 1, 2027` starting `2027-01-05`),
- `supabase/seed-kijani-behaviour.ts` (which requires at least one 2026 term to have started by `TODAY`), and
- attendance e2e / RLS checks that mark registers for `today()`.

Execute the coordinated rollover right before **5 Jan 2027** (e.g. **4 Jan 2027**), updating all of the following together:

1. `packages/shared/src/demo.ts`: shift `DEMO_TERM_3` forward by 1 year (`2027-08-31` to `2028-01-04`).
2. `supabase/seed.ts`: shift Term 2/Term 3 2026, `Date.UTC(2026, 7, 31)`, and assignment `due_on` dates forward by 1 year.
3. `supabase/seed-cbe.ts`: shift Term 2/Term 3 2026, leave dates, invoice `due_on`, and opening assessment dates forward by 1 year.
4. `supabase/seed-kijani-full.ts`: shift `HOLIDAYS` (aligned with Kenya 2027 statutory holidays in `apps/api/migrations/167_school_holidays.sql`), `HALF_TERMS`, `TERM_DEFAULTS`, `FEE_DUE`, `EXAM_WEEKS`, announcements, activity events, and stock/visitor dates forward by 1 year.
5. `supabase/seed-kijani-behaviour.ts`: shift the `year = 2026` query/copy forward to `2027`.
6. `e2e/setup.spec.ts`: shift `year >= 2027` cleanup and `Term 1, 2027` test dates (`2027-01-05`) forward to `2028`, and update `Term 3, 2026` references (`2026-09-02`, `2026-10-01`, `2026-12-01`).
7. `supabase/rls-checks/{ai_helper,behaviour_log,fees,same_school_refs}.sql`: shift any hardcoded `2026`/`2027-01-05` term dates in lockstep if needed.

*(Note: `scripts/api-seed/kijani-demo/` already reads dates dynamically from `ctx.term` and `nairobiToday()` — no hardcoded 2026 dates exist there.)*

### Paste-Ready Linear Issue

- **Title:** `Roll demo academic calendar forward +1 year before 5 Jan 2027`
- **Description:**
  > `DEMO_TERM_3` in `packages/shared/src/demo.ts` runs through `2027-01-04` so it overlaps `today()` without colliding with `e2e/setup.spec.ts` (`Term 1, 2027` starting `2027-01-05`). Before 5 Jan 2027, shift the demo calendar forward by 1 year across `packages/shared/src/demo.ts`, `supabase/seed.ts`, `supabase/seed-cbe.ts`, `supabase/seed-kijani-full.ts`, `supabase/seed-kijani-behaviour.ts`, `e2e/setup.spec.ts`, and `supabase/rls-checks/` together, then run `db:reset && db:fresh` and Playwright `setup.spec.ts` / `flows.spec.ts` to verify.
