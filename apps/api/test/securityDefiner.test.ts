import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type pg from "pg";
import { createTestApp } from "./support.js";

type Ctx = Awaited<ReturnType<typeof createTestApp>>;

const MIGRATIONS = join(process.cwd(), "migrations");

/** The pre-fix text of one function, taken from the historical migration file, not retyped. */
export function historicalFunction(file: string, name: string): string {
  const text = readFileSync(join(MIGRATIONS, file), "utf8");
  const m = new RegExp(`CREATE OR REPLACE FUNCTION ${name}\\([\\s\\S]*?\\n\\$\\$;`).exec(text);
  if (!m) throw new Error(`function ${name} not found in ${file}`);
  return m[0];
}

interface FnRow {
  signature: string;
  owner: string;
  secdef: boolean;
  config: string[] | null;
  grantees: string[];
}

/**
 * Stage D inventory. Read from the LIVE catalogue of a freshly migrated database,
 * not from the migration files. Extension-owned functions (pgcrypto, installed by
 * the platform image) are not ours and are excluded by pg_depend.
 *
 * Completeness: a function added by a later migration that is not listed here
 * fails this test, so a new definer (or any new function) cannot arrive without
 * a reviewer deciding its owner, search_path and EXECUTE grants.
 */
const EXPECTED: Record<string, { secdef: boolean; grantees: string[]; why: string }> = {
  // Migration 078 (residual closure)
  "worker_housekeeping(text)": { secdef: true, grantees: ["figbloom_worker"], why: "worker-only bounded retention cleanup; never touches money, reconciliation, audit or job rows" },
  // Migration 086: transport operations. Guard triggers are invokers; the two functions below are narrow definers.
  "trips_terminal_guard()": { secdef: false, grantees: [], why: "trigger; a completed or cancelled trip is final and its route is frozen once boarding events exist" },
  "trip_events_guard()": { secdef: false, grantees: [], why: "trigger; learner on route, boarded-before-dropped-off, exclusive no-show (unless taken back, 139), stop on route, trip active; sets mark_round (139)" },
  // Migration 139 (W2.5): taking a child's mark back. An invoker trigger, no definer.
  "trip_event_corrections_guard()": { secdef: false, grantees: [], why: "trigger; a correction is of a drop-off or not-boarded event of the same trip and child, and only while the trip is active" },
  "transport_my_children()": { secdef: true, grantees: ["figbloom_app"], why: "guardian_accounts is owner-only: resolves only the calling guardian account's linked, active learners in the current tenant" },
  // Migration 099: family reads (docs/FAMILY-READS.md)
  "family_my_children()": { secdef: true, grantees: ["figbloom_app"], why: "guardian_accounts is owner-only: the calling account's children in the current school (live link, active account, parent membership, active guardian record, live relationship, active learner); no argument, so no other account can be asked about" },
  // Migration 147: a teacher starts a chat with a parent (docs/CHAT-CONTACTS.md)
  "teacher_chat_parents()": { secdef: true, grantees: ["figbloom_app"], why: "guardian_accounts is owner-only: the parent accounts may_talk (110) allows the CALLING teacher to chat with (live teacher membership and active staff record; parent with a live membership, active account, live account link, active guardian record, live link, active learner in an active class of the current year the caller teaches); one row per parent with a name and a reason naming only the learners of the caller's own classes; no argument, so nobody else can be asked about; no e-mail, phone or login id; writes nothing" },
  // Migration 117: "Request Figbloom HR" (docs/HR-HANDOFF.md, H1)
  "hr_record_request()": { secdef: true, grantees: ["figbloom_app"], why: "tenants is SELECT-only for figbloom_app: records the school's request for HR (hr_requested_at / hr_requested_by) for the school and person of the request (app.tenant_id / app.user_id, no argument), keeps the first request, and refuses (42501) without them, for a platform super admin, a suspended school, or anyone not an active staff member of the school or a delegated organisation administrator for its Fees area" },
  // Migration 121: the platform incident list (docs/PLATFORM-CONSOLE.md section 3.4, owner decision D5)
  // Migration 124: organisation self-service sign-up (docs/ORG-SIGNUP.md; owner decisions D2 and D8)
  "org_signup_submit(text,text,text,text,text,text,text,timestamp with time zone,integer)": { secdef: true, grantees: ["figbloom_app"], why: "organization_signups is owner-only and the caller has no account yet: stores a sign-up REQUEST (never an account, organisation or school), under one global lock so the daily cap is exact; one open request per address (a second submit replaces the unconfirmed link or changes nothing); returns only an outcome so the route answers every case alike; audited without personal data" },
  "org_signup_verify(text)": { secdef: true, grantees: ["figbloom_app"], why: "organization_signups is owner-only: proves the mailbox by the SHA-256 of a single-use 24-hour token (cleared on use) and moves the request to review; returns false for every other cause so the answer never says which" },
  "platform_org_signups_list(uuid,text,timestamp with time zone,uuid,integer)": { secdef: true, grantees: ["figbloom_app"], why: "organization_signups is owner-only: lists the requests for super_admin (re-checked from app.user_id), newest first, keyset (created_at, id), at most 201 rows, with the effective status (a lapsed unconfirmed request reads expired); the route audits every read" },
  "platform_org_signup_approve(uuid,text,text,timestamp with time zone)": { secdef: true, grantees: ["figbloom_app"], why: "organizations, users and organization_memberships are identity tables the runtime role cannot write: a super_admin (re-checked from app.user_id) approves a CONFIRMED request under a row lock, creating the organisation, the invited administrator (credential '!', no usable password), their org_admin membership and a password-setup token in one transaction; refuses an address that already has an account (23505); audited platform.org_signup.approved (ids only)" },
  "platform_org_signup_reject(uuid,text)": { secdef: true, grantees: ["figbloom_app"], why: "organization_signups is owner-only: a super_admin (re-checked from app.user_id) rejects an undecided request under a row lock; the reason (at most 500 characters) is kept for the platform and never audited; returns whether the address was confirmed so the route e-mails only a confirmed mailbox; audited platform.org_signup.rejected" },
  "platform_org_signup_reissue(uuid,text,timestamp with time zone)": { secdef: true, grantees: ["figbloom_app"], why: "account_tokens is owner-only: a super_admin (re-checked from app.user_id) issues a new password-setup token to the administrator of an APPROVED request who is still invited (found through the request's own organisation and membership, never an arbitrary account), revoking the older ones; audited platform.org_signup.setup_reissued" },
  "platform_incidents_list(uuid,text,timestamp with time zone,uuid,integer)": { secdef: true, grantees: ["figbloom_app"], why: "platform_incidents is owner-only (no tenant_id, no runtime privilege): lists Figbloom's hand-typed incidents for super_admin (re-checked from app.user_id), newest first, keyset (opened_at, id), at most 201 rows; no school data" },
  "platform_incident_declare(text,text,text,integer)": { secdef: true, grantees: ["figbloom_app"], why: "platform_incidents is owner-only: a super_admin (re-checked from app.user_id) declares an incident as investigating, opened now by the caller; audited platform.incident.declared in the same transaction (ids, severity, count; no free text)" },
  "platform_incident_resolve(uuid)": { secdef: true, grantees: ["figbloom_app"], why: "platform_incidents is owner-only: a super_admin (re-checked from app.user_id) resolves an incident under a row lock; a second resolve changes nothing and writes no audit row; audited platform.incident.resolved" },
  // Migration 114: platform school administrators read (docs/PLATFORM-CONSOLE.md slice P3, fix)
  "platform_school_admins(uuid,timestamp with time zone,uuid,integer)": { secdef: true, grantees: ["figbloom_app"], why: "school_memberships is tenant-scoped (forced RLS) and the platform request has no school: lists one school's active school_admin members (name, e-mail, status) for super_admin (re-checked from app.user_id); at most 201 rows; the route audits every read" },
  // Migration 113: platform audit read (docs/PLATFORM-CONSOLE.md slice P5)
  "platform_audit_events(uuid,text,timestamp with time zone,timestamp with time zone,uuid,integer)": { secdef: true, grantees: ["figbloom_app"], why: "security_audit_events has no SELECT grant: platform-wide audit read for super_admin (re-checked from app.user_id); never returns ip or detail; at most 201 rows" },
  // Migration 112: platform usage counts (docs/PLATFORM-CONSOLE.md slice P4)
  "platform_usage_counts()": { secdef: true, grantees: ["figbloom_app"], why: "platform per-school active learner, staff, and guardian link counts only (no PII); re-checks super_admin from app.user_id" },
  // Migration 122: platform subscriptions and Figbloom plan prices (owner-only tables).
  // Migration 199 (text messages, docs/SMS.md)
  "sms_tenant_display_name()": { secdef: true, grantees: ["figbloom_app", "figbloom_worker"], why: "returns only the CURRENT school's name (app_current_tenant_id()) for the text prefix; the worker has no SELECT on the non-RLS tenants table" },
  "platform_sms_overview(uuid,integer)": { secdef: true, grantees: ["figbloom_app"], why: "super-admin-only read of every school's monthly text limit and this month's usage (segments queued or sent), keyset by school name and id" },
  "platform_sms_limit_set(uuid,integer)": { secdef: true, grantees: ["figbloom_app"], why: "super-admin-only (the route also needs a recent sign-in) change of one school's monthly text limit; writes the previous and new limit to the immutable audit log in the same transaction" },
  "platform_sms_connection_get(uuid)": { secdef: true, grantees: ["figbloom_app"], why: "super-admin-only read of one school's own SMS account (provider, sender name, the two keys still encrypted) so the API can test it; the table is read-only for the runtime roles" },
  "platform_sms_connection_save(uuid,text,text,text,text)": { secdef: true, grantees: ["figbloom_app"], why: "super-admin-only (the route also needs a recent sign-in) connect or replace of a school's own SMS account; the API has already encrypted the keys; clears the proof; audit holds the provider and sender name only" },
  "platform_sms_connection_tested(uuid,text,text)": { secdef: true, grantees: ["figbloom_app"], why: "super-admin-only record of what Test connection saw; writes nothing unless the row is connected and still at the version the test started from; does not change updated_at" },
  "platform_sms_connection_disconnect(uuid)": { secdef: true, grantees: ["figbloom_app"], why: "super-admin-only (the route also needs a recent sign-in) disconnect of a school's own SMS account: erases the two keys, keeps the row for the audit trail" },
  "platform_sms_connections(uuid[])": { secdef: true, grantees: ["figbloom_app"], why: "super-admin-only read of the connected own SMS accounts among at most 201 schools (provider, sender name, verified, last test, this month's own-account segments); no key, no ciphertext" },
  "sms_settings_seed()": { secdef: true, grantees: [], why: "trigger on tenant creation; creates the default text settings row (limit 1000) for the school" },
  "sms_messages_guard()": { secdef: false, grantees: [], why: "trigger; a text log row only moves from queued to sent or failed" },
  // Migration 200 (announcement texts, docs/SMS.md)
  "sms_normalise_kenya_phone(text)": { secdef: false, grantees: [], why: "pure helper (digits only, 2547XXXXXXXX / 2541XXXXXXXX); no table access; only the reach function below calls it, as its owner, so no runtime role is granted EXECUTE" },
  "communications_announcement_sms_reach()": { secdef: true, grantees: ["figbloom_app"], why: "composer's 'texts N phones' (200): distinct normalised guardian phones for a whole-school, class or year-group text, by the rules of the announcement.sms job; the composer's permission (resource.announcement.write) does not include reading guardians; no argument, school and person from the transaction (42501 without them); answers counts and class ids only, never a number or a person" },
  "platform_subscription_seed()": { secdef: true, grantees: [], why: "trigger on tenant creation; creates the known standard-plan subscription default without a price; the platform table is owner-only" },
  "platform_billing_subscriptions_list(uuid,integer)": { secdef: true, grantees: ["figbloom_app"], why: "owner-only subscriptions and tenant directory fields for platform super_admin; keyset by school name/id; no billing data is read directly by the runtime role" },
  "platform_billing_plan_prices()": { secdef: true, grantees: ["figbloom_app"], why: "owner-only Figbloom plan price list for platform super_admin; no school fee data" },
  "platform_billing_subscription_update(uuid,text,text,integer,timestamp with time zone,date)": { secdef: true, grantees: ["figbloom_app"], why: "recently re-authenticated platform subscription update; re-checks super_admin and audits before/after terms in the same transaction" },
  "platform_billing_plan_price_set(text,integer)": { secdef: true, grantees: ["figbloom_app"], why: "recently re-authenticated Figbloom list-price change; re-checks super_admin and writes an immutable price-change audit row in the same transaction" },
  "platform_billing_invoices_list(date,uuid,integer)": { secdef: true, grantees: ["figbloom_app"], why: "owner-only Figbloom invoices for super_admin; keyset by due date/id and no direct runtime table access" },
  "platform_billing_invoice_create(uuid,integer,date)": { secdef: true, grantees: ["figbloom_app"], why: "recently re-authenticated invoice creation; re-checks super_admin and audits amount and school in the same transaction" },
  "platform_billing_invoice_mark_paid(uuid)": { secdef: true, grantees: ["figbloom_app"], why: "recently re-authenticated manual payment reconciliation; row-locks, re-checks super_admin and audits the paid amount in the same transaction" },
  // Migration 110: student accounts (docs/STUDENT-ACCOUNTS.md)
  "student_my_learner()": { secdef: true, grantees: ["figbloom_app"], why: "learner_accounts is owner-only: the calling account's own learner in the current school (live link, active account, student membership, active learner); no argument, so no other account can be asked about" },
  "student_account_actor_may_manage(uuid)": { secdef: true, grantees: [], why: "internal: is the GUC actor the school office of the tenant in context (super administrator, school administrator, or teacher/staff holding the People area)" },
  // Migration 150 (bulk invitations, docs/BULK-INVITATIONS.md).
  "account_bulk_invite_staff(uuid,jsonb,boolean,timestamp with time zone)": { secdef: true, grantees: ["figbloom_app"], why: "school administrator only (re-checked): loops over staff records, one subtransaction each, calling account_create_invitation (and account_revoke_invitation for a re-send); account_tokens is owner-only; returns outcomes and, for a new invitation only, the address to e-mail" },
  "guardian_bulk_invite(uuid,jsonb,boolean,timestamp with time zone)": { secdef: true, grantees: ["figbloom_app"], why: "school administrator only (re-checked): loops over guardian records under the guardian row lock, one subtransaction each, calling guardian_create_invitation by e-mail; guardian_invitations and guardian_accounts are owner-only" },
  "student_account_create_many(uuid,jsonb)": { secdef: false, grantees: ["figbloom_app"], why: "INVOKER, no privilege of its own: loops over learners calling student_account_create (office check, ST- number, audit) in one subtransaction each" },
  "invitation_people(uuid,text)": { secdef: true, grantees: ["figbloom_app"], why: "who has not signed in yet, per kind (staff, guardians, learners): invitation state and newest session of the linked account from owner-only tables; actor re-checked; no address, phone, token or admission number" },
  "student_account_create(uuid,uuid,text)": { secdef: true, grantees: ["figbloom_app"], why: "the school office makes a learner's login (Argon2id hash from the API, must_change_password, ST- number under the per-school login-id lock, one live login per learner); audited" },
  "student_account_reset_password(uuid,uuid,text)": { secdef: true, grantees: ["figbloom_app"], why: "the school office sets a new one-time password hash on a live learner login, forces a change and ends every session; audited" },
  "student_account_revoke(uuid,uuid,text)": { secdef: true, grantees: ["figbloom_app"], why: "the school office revokes a learner login (final): link closed, student membership archived, sessions ended; audited" },
  "student_account_status(uuid,uuid)": { secdef: true, grantees: ["figbloom_app"], why: "the school office reads whether a learner has a login (login id, forced-change flag, last sign-in); no password material" },
  "learner_accounts_on_membership_archive()": { secdef: true, grantees: [], why: "trigger; archiving a membership revokes the person's learner login link" },
  // Migration 105: org console (docs/ORG-CONSOLE.md)
  "org_my_audit_events(uuid,timestamp with time zone,uuid,integer)": { secdef: true, grantees: ["figbloom_app"], why: "security_audit_events has no SELECT grant: the CALLER's own events (actor from app.user_id, no actor argument) about one organisation they administer (re-checked in the database: org_admin of an active organisation); no ip column; at most 201 rows" },
  // Migration 133: the school kind on the organisation school list (docs/ORG-CONSOLE.md, W1.10a)
  "org_school_admins(uuid,uuid)": { secdef: true, grantees: ["figbloom_app"], why: "school_memberships is tenant-scoped (forced RLS) and an org admin has no school context: the active school administrators of ONE school of an organisation the CALLER (app_current_user_id) administers; name, e-mail, status, since; 42501 for anything else; at most 200 rows" },
  "org_school_kinds(uuid[])": { secdef: true, grantees: ["figbloom_app"], why: "school_profiles is tenant-scoped (forced RLS) and an org admin has no school context: the CALLER's own schools' institution_type only (actor from app.user_id, no actor argument; only active organisations the actor is an org_admin of); no other profile column; at most 500 ids per call" },
  "org_school_updated_at(uuid[])": { secdef: true, grantees: ["figbloom_app"], why: "school_profiles is tenant-scoped (forced RLS) and an org admin has no school context: the CALLER's own schools' COALESCE(school_profiles.updated_at, tenants.created_at) only (actor from app.user_id, no actor argument; only active organisations the actor is an org_admin of); no other profile column; at most 500 ids per call" },
  // Migration 167: shared public holidays (Decision #1)
  "platform_upsert_public_holiday(text,date,text)": { secdef: true, grantees: ["figbloom_app"], why: "public_holidays has SELECT-only for figbloom_app; re-checks super_admin from app_current_user_id() and audits" },
  "platform_delete_public_holiday(uuid)": { secdef: true, grantees: ["figbloom_app"], why: "public_holidays has SELECT-only for figbloom_app; re-checks super_admin from app_current_user_id() and audits" },
  // Migration 168: Figbloom console platform-schools & platform-sync (Point 4)
  "platform_console_list_schools()": { secdef: true, grantees: ["figbloom_app"], why: "aggregate counts and school-admin emails only for server-to-server console.figbloom.org" },
  "platform_console_set_school_status(uuid,text,text,text)": { secdef: true, grantees: ["figbloom_app"], why: "suspend/reactivate school for console.figbloom.org, preserving previous_status and auditing" },
  "platform_sync_enqueue(text,uuid,uuid,jsonb)": { secdef: true, grantees: ["figbloom_app"], why: "enqueues item into owner-only platform_sync_queue" },
  "platform_sync_claim_due(integer)": { secdef: true, grantees: ["figbloom_app", "figbloom_worker"], why: "claims due platform_sync_queue rows under SKIP LOCKED" },
  "platform_sync_mark_result(uuid,boolean,text,timestamp with time zone)": { secdef: true, grantees: ["figbloom_app", "figbloom_worker"], why: "records delivery or retry backoff on owner-only platform_sync_queue" },
  "platform_school_link_upsert(uuid,text,boolean,text)": { secdef: true, grantees: ["figbloom_app", "figbloom_worker"], why: "updates platform_school_links from platform-sync" },
  "platform_org_link_upsert(uuid,text)": { secdef: true, grantees: ["figbloom_app", "figbloom_worker"], why: "updates owner-only platform_organization_links from platform-sync" },
  "platform_org_decision_apply(uuid,text,text,text,timestamp with time zone,text)": { secdef: true, grantees: ["figbloom_app", "figbloom_worker"], why: "idempotent ordered organization status update from platform" },
  "platform_webhook_record_delivery(text,text,boolean)": { secdef: true, grantees: ["figbloom_app"], why: "records signed platform webhook delivery id on owner-only table" },
  "platform_staff_left_apply(uuid,uuid,text,text)": { secdef: true, grantees: ["figbloom_app"], why: "idempotent hr.employee.left archival and session revocation in tenant" },
  // Migration 169: Figbloom Cognito staff/admin sign-in & PLATFORM_MEMBERS
  "auth_resolve_figbloom_staff_user(text,text,boolean)": { secdef: true, grantees: ["figbloom_app"], why: "resolves active staff/admin by Figbloom sub or verified email without ever creating users or allowing learners/guardians" },
  "auth_can_switch_figbloom_account(text)": { secdef: true, grantees: ["figbloom_app"], why: "checks whether portal sub belongs to an active staff/admin before account switch revokes session" },
  "auth_create_figbloom_exchange(text,uuid,text,text,timestamp with time zone)": { secdef: true, grantees: ["figbloom_app"], why: "stores SHA-256 of 60s single-use SPA exchange code in owner-only figbloom_auth_exchanges" },
  "auth_consume_figbloom_exchange(text)": { secdef: true, grantees: ["figbloom_app"], why: "atomically consumes a single-use exchange code hash" },
  "auth_mark_session_cognito(uuid,uuid)": { secdef: true, grantees: ["figbloom_app"], why: "marks a newly minted session as cognito without altering auth_mint_session signature" },
  "auth_figbloom_session_context(uuid,uuid,uuid)": { secdef: true, grantees: ["figbloom_app"], why: "returns auth_method, active Figbloom sub, and authorized platform_tenant_id for the session" },
  "auth_link_figbloom_identity(uuid,text,text,text)": { secdef: true, grantees: ["figbloom_app"], why: "idempotently links an active user to a Figbloom Cognito sub and audits link events" },
  // Migration 170: member sync for a user just linked to Figbloom
  "platform_member_enqueue_for_user(uuid)": { secdef: true, grantees: ["figbloom_app"], why: "queues one member sync row per linked school for an active staff user, reading the sub from the user's own identity (the identity plane cannot read school_memberships or platform_school_links)" },
  // Migration 106: the school's audit log (docs/SCHOOL-AUDIT.md)
  "school_audit_events(text,timestamp with time zone,text,timestamp with time zone,uuid,integer)": { secdef: true, grantees: ["figbloom_app"], why: "security_audit_events has no SELECT grant: the business events of the school of the request (tenant from app.tenant_id, no tenant argument; refused without a school and an account); sign-in, session, two-step, refusal, read and unlisted events are never returned, nor the detail and ip columns; at most 201 rows" },
  "transport_fanout_notifications(uuid)": { secdef: true, grantees: ["figbloom_app"], why: "tenant-bound fan-out of a trip event to linked guardian accounts (deduplicated); guardian_accounts is owner-only" },
  "worker_prune_vehicle_locations(integer)": { secdef: true, grantees: ["figbloom_worker"], why: "worker-only bounded privacy retention cleanup for expired GPS locations" },
  "worker_enforce_retention_policies(integer)": { secdef: true, grantees: ["figbloom_worker"], why: "worker-only bounded retention cleanup (departed visitor logs, departed-learner PII anonymisation, old attendance rows) past configured school_retention_policies when auto_archive_enabled is true" },
  "auth_mfa_state(uuid,uuid,text[])": { secdef: true, grantees: ["figbloom_app"], why: "identity-level MFA decision (required / assured / enrolled) for one session; the one enforcement query" },
  "mfa_clear_own_assurance()": { secdef: true, grantees: ["figbloom_app"], why: "drops MFA assurance on the caller's own sessions when the factor is disabled" },
  "mfa_admin_reset(uuid,text)": { secdef: true, grantees: ["figbloom_app"], why: "audited lost-device reset by an authorised administrator; never self, never a peer administrator" },
  "auth_stamp_session_mfa(uuid)": { secdef: true, grantees: ["figbloom_app"], why: "stamps sessions.mfa_verified_at for app_current_user_id() only after MFA verification" },
  // Migration 171: the fixed step code of a DEMO account (docs/MFA-DESIGN.md, "Demo step codes")
  "auth_demo_step_code_ok(text)": { secdef: true, grantees: ["figbloom_app"], why: "mfa_demo_codes is owner-only: answers for the CALLER only (app.user_id) whether a code is their demo step code (true), is not (false) or they have none (NULL); never takes a user id, so it cannot try codes against somebody else" },
  // Migration 172: self-service account deletion (docs/DELETE-OWN-ACCOUNT.md)
  "auth_delete_own_account(uuid,text,inet)": { secdef: true, grantees: ["figbloom_app"], why: "users, sessions, account_tokens and mfa_demo_codes have no direct runtime DELETE/UPDATE grants: derives the caller strictly from p_session_id + app_current_user_id(), refuses the last active platform/org/school admin, scrubs identity PII, revokes links/tokens/MFA/sessions, and audits auth.account.deleted" },
  // Migrations 089-094 (notifications, S3 storage, exports, medication, curriculum catalogue, transport incidents)
  "device_tokens_revoke(uuid,text)": { secdef: true, grantees: ["figbloom_app"], why: "revokes own device token (bound to app_current_user_id()) with audit" },
  "device_tokens_mark_invalid(uuid,text)": { secdef: true, grantees: ["figbloom_worker"], why: "worker-only auto-revocation of expired/unregistered push tokens" },
  "notification_worker_active_devices(uuid[])": { secdef: true, grantees: ["figbloom_worker"], why: "worker-only lookup of non-revoked device tokens for active members of app_current_tenant_id()" },
  "notification_worker_resolve_recipients(uuid[])": { secdef: true, grantees: ["figbloom_worker"], why: "worker-only tenant-bound recipient validation and preference lookup" },
  // Migration 203 (fee invoices reach parents in the app, docs/SMS.md)
  "finance_invoice_notice_users(uuid)": { secdef: true, grantees: ["figbloom_app"], why: "guardian_accounts is owner-only: the live parent accounts (guardian_id, user_id) to tell about ONE live fee invoice of app_current_tenant_id(); answers only an active staff member, a super administrator or an organisation administrator with the Fees delegation (the route authorises resource.finance.write first)" },
  // Migration 201 (in-app notice to parents when a learner is marked absent, docs/SMS.md)
  "attendance_absence_notice_emit(uuid,date,text,text)": { secdef: true, grantees: ["figbloom_worker"], why: "worker-only; writes the notification outbox row and its dispatch job for the live guardian accounts of ONE learner, only while THIS school's morning register still says absent and the day is the school's today; the worker has no INSERT on notification_outbox or jobs" },
  "storage_objects_before_insert()": { secdef: false, grantees: [], why: "trigger; generates server-owned tenant-prefixed object_key" },
  "storage_objects_before_update()": { secdef: false, grantees: [], why: "trigger; keeps storage object identity and key immutable and prevents un-deleting" },
  "worker_cleanup_abandoned_uploads(integer)": { secdef: true, grantees: ["figbloom_worker"], why: "worker-only bounded cleanup of abandoned pending uploads and expired artifacts" },
  "worker_expire_export_jobs(integer)": { secdef: true, grantees: ["figbloom_worker"], why: "worker-only bounded expiry of completed export jobs past retention" },
  "medication_learner_guardian_users(uuid)": { secdef: true, grantees: ["figbloom_app"], why: "resolves active linked guardian user_ids for a learner in app_current_tenant_id()" },
  // Migration 138: guardian notices from the sick bay (docs/SICK-BAY-NOTICES.md, W2.4).
  "medical_notices_emit(uuid,text,text,text)": { secdef: true, grantees: ["figbloom_app"], why: "the INSERT policy on medical_notices (066) refuses a super administrator and a delegated organisation administrator, who may hold resource.medical.write, and a refused statement aborts the outcome change: writes the notices of ONE visit outcome as the owner. Only a visit of the school in the request, with the outcome named, changed in this very transaction (updated_at = now()), when the school's setting covers it (medical_outcome_notifies); the recipients are not an argument: the learner's guardian accounts that are live by the rule of family_my_children(); ON CONFLICT DO NOTHING on (visit, guardian, outcome); answers only the opaque ids newly told; refuses (42501) without a school and a person" },
  "medication_authorizations_guard()": { secdef: false, grantees: [], why: "trigger; enforces explicit guardian consent before medication authorization approval" },
  "medication_mar_guard()": { secdef: false, grantees: [], why: "trigger (095); MAR slot, date range, schedule/learner consistency, approved+consented authorization for given doses" },
  "medication_authorizations_stop_schedules()": { secdef: false, grantees: [], why: "trigger (095); stops schedules when consent is revoked or approval is lost" },
  "medication_incidents_guard()": { secdef: false, grantees: [], why: "trigger (095); incident links must belong to the same learner" },
  "medication_schedules_guard()": { secdef: false, grantees: [], why: "trigger; enforces approved+consented authorization and active learner for schedules" },
  "curriculum_catalogue_import_entry(uuid,uuid,text,text,text,text,text,text,text,text,text,text,text,text,date,text)": { secdef: true, grantees: ["figbloom_app"], why: "tenant-bound deterministic import into SELECT-only curriculum_reference_entries" },
  "curriculum_catalogue_transition(uuid,text,text)": { secdef: true, grantees: ["figbloom_app"], why: "audited review/verify/reject transition; platform rows restricted to super_admin" },
  "curriculum_catalogue_supersede(uuid,text,text,text,text)": { secdef: true, grantees: ["figbloom_app"], why: "versioned supersession preserving history; platform rows restricted to super_admin" },
  "transport_event_recipients(uuid)": { secdef: true, grantees: ["figbloom_app"], why: "resolves tenant-bound guardian recipients for a transport event to bridge into central outbox" },
  "transport_trip_guardian_users(uuid)": { secdef: true, grantees: ["figbloom_app"], why: "resolves tenant-bound guardian user_ids on a trip route for explicit admin incident escalation notices" },
  "finance_assert_administer_actor(uuid)": { secdef: true, grantees: ["figbloom_app"], why: "M-9: re-verifies the acting administrator's live authority with row locks inside the settlement transaction" },
  // Migrations 068-072 (acceptance programme)
  "auth_session_recent(uuid,integer)": { secdef: true, grantees: ["figbloom_app"], why: "is the caller's session recently authenticated (own user only)" },
  "auth_mark_reauthenticated(uuid)": { secdef: true, grantees: ["figbloom_app"], why: "stamp the caller's own session after a verified password (audited)" },
  "finance_unmatched_evidence_key(text,integer,bigint,text)": { secdef: false, grantees: [], why: "pure fingerprint of provider evidence fields" },
  "finance_unmatched_require_operator()": { secdef: true, grantees: [], why: "internal: refuses anyone who is not a platform operator" },
  "finance_unmatched_severity(uuid)": { secdef: true, grantees: [], why: "internal: derived severity (provider success = high)" },
  "finance_unmatched_try_match(uuid,uuid,boolean)": { secdef: true, grantees: [], why: "internal: idempotent evidence handover to a matching payment; never settles" },
  "finance_ops_snapshot_base()": { secdef: true, grantees: [], why: "internal: worker/queue/reconciliation counters" },
  "finance_unmatched_list(text,uuid,boolean,integer,text,integer)": { secdef: true, grantees: ["figbloom_app"], why: "operator listing of unmatched-callback cases" },
  "finance_unmatched_get(uuid)": { secdef: true, grantees: ["figbloom_app"], why: "operator inspection: provider fields, masked phone, notes" },
  "finance_unmatched_assign(uuid,uuid)": { secdef: true, grantees: ["figbloom_app"], why: "operator ownership; owner must be an active operator" },
  "finance_unmatched_add_note(uuid,text)": { secdef: true, grantees: ["figbloom_app"], why: "append-only operator note" },
  "finance_unmatched_retry(uuid)": { secdef: true, grantees: ["figbloom_app"], why: "operator retry of matching" },
  "finance_unmatched_escalate(uuid,text)": { secdef: true, grantees: ["figbloom_app"], why: "operator escalation with reason" },
  "finance_unmatched_resolve(uuid,text,text,text)": { secdef: true, grantees: ["figbloom_app"], why: "operator resolution: reason and evidence mandatory; moves no money" },
  "finance_unmatched_reopen(uuid,text)": { secdef: true, grantees: ["figbloom_app"], why: "operator reopen with reason" },
  "finance_unmatched_sweep(text)": { secdef: true, grantees: ["figbloom_worker"], why: "worker-only re-evaluation and escalation of open cases" },
  "guardian_accept_invitation(text,text,boolean,text,text,uuid)": { secdef: true, grantees: ["figbloom_app"], why: "accept: token + contact echo + explicit confirmation; one live login per guardian record" },
  "guardian_accounts_on_membership_archive()": { secdef: true, grantees: [], why: "trigger; archiving a membership revokes the person's guardian links" },
  "guardian_actor_may_manage(uuid)": { secdef: true, grantees: ["figbloom_app"], why: "is the GUC actor a school administrator of the tenant in context (or super administrator)" },
  "guardian_create_invitation(uuid,uuid,uuid,text,text,timestamp with time zone)": { secdef: true, grantees: ["figbloom_app"], why: "issue an invitation bound to tenant, guardian and live learner relationship" },
  "guardian_list_invitations(uuid,text,integer)": { secdef: true, grantees: ["figbloom_app"], why: "staff listing, contact masked, no token material" },
  "guardian_my_links()": { secdef: true, grantees: ["figbloom_app"], why: "the signed-in person's own live links" },
  "guardian_phone_login_for_token(text)": { secdef: true, grantees: ["figbloom_app"], why: "migration 202: token holder only, the login ID and school code of the account that very acceptance made for a texted phone invitation" },
  "guardian_preview_invitation(text)": { secdef: true, grantees: ["figbloom_app"], why: "public preview of a live token: school name and relationship only" },
  "guardian_record_delivery(uuid,uuid,text)": { secdef: true, grantees: ["figbloom_app"], why: "delivery outcome from the provider boundary; never accepts an invitation" },
  "guardian_revoke_account_link(uuid,uuid,text)": { secdef: true, grantees: ["figbloom_app"], why: "final, audited revocation of a live link" },
  "guardian_revoke_invitation(uuid,uuid)": { secdef: true, grantees: ["figbloom_app"], why: "revoke an open invitation" },
  "account_accept_invitation(text,text,text,uuid)": { secdef: true, grantees: ["figbloom_app"], why: "accept an invitation; token hash lookup, single use; links the one unlinked active staff record of that school with the invited e-mail (104); a TEXTED driver phone invitation makes a new account with no e-mail and links the staff record it names (204)" },
  "account_actor_is_super()": { secdef: true, grantees: ["figbloom_app"], why: "is the GUC actor a super administrator" },
  "account_admin_issue_reset(uuid,uuid,text,timestamp with time zone)": { secdef: true, grantees: ["figbloom_app"], why: "administrator-issued password reset token" },
  "account_complete_password_reset(text,text)": { secdef: true, grantees: ["figbloom_app"], why: "consume reset token, set Argon2id hash, revoke sessions" },
  "account_create_invitation(uuid,text,text,text,text,timestamp with time zone)": { secdef: true, grantees: ["figbloom_app"], why: "issue an invitation token (hash only)" },
  "account_create_phone_invitation(uuid,text,text,text,uuid,text,timestamp with time zone)": { secdef: true, grantees: ["figbloom_app"], why: "migration 204: school administrator only (re-checked), a DRIVER invitation to a phone number (hash only), optionally naming an active unlinked staff record of the school; replaces nothing" },
  "account_mark_invitation_texted(uuid,uuid)": { secdef: true, grantees: ["figbloom_app"], why: "migration 204: school administrator only (re-checked), records that Celcom accepted the text with an open phone invitation's link; only then can it make an account; then revokes (audited) the other open invitations to that number or from that staff record" },
  "account_phone_login_for_token(text)": { secdef: true, grantees: ["figbloom_app"], why: "migration 204: token holder only, the DR- login ID, school code and invited number of the account that very acceptance made for a texted phone invitation, for 30 minutes" },
  "account_deactivate_membership(uuid,uuid)": { secdef: true, grantees: ["figbloom_app"], why: "archive membership and revoke sessions" },
  "account_request_password_reset(text,text,timestamp with time zone)": { secdef: true, grantees: ["figbloom_app"], why: "enumeration-safe reset request" },
  "account_revoke_invitation(uuid,uuid)": { secdef: true, grantees: ["figbloom_app"], why: "revoke an open invitation" },
  "auth_hash_format_ok(text)": { secdef: false, grantees: ["figbloom_app"], why: "pure format check for stored password hashes" },
  "auth_rehash_password(uuid,text,text)": { secdef: true, grantees: ["figbloom_app"], why: "compare-and-swap Argon2id upgrade, no downgrade" },
  "auth_session_idle_seconds(uuid)": { secdef: true, grantees: ["figbloom_app"], why: "idle timeout by role (15/30 minutes)" },
  "finance_ops_snapshot()": { secdef: true, grantees: ["figbloom_app"], why: "platform worker/queue/case counters, no PII" },
  "finance_reconciliation_sweep(text,integer)": { secdef: true, grantees: ["figbloom_worker"], why: "worker-only case raise/re-raise/escalate" },
  "platform_provision_school(uuid,text,text,text,text,text,text,timestamp with time zone)": { secdef: true, grantees: ["figbloom_app"], why: "super-administrator school provisioning" },
  "worker_heartbeat(text,text)": { secdef: true, grantees: ["figbloom_worker"], why: "worker liveness signal" },
  "app_current_tenant_id()": { secdef: false, grantees: ["figbloom_app", "figbloom_worker"], why: "RLS helper evaluated by tenant policies (API and worker)" },
  "app_current_user_id()": { secdef: false, grantees: ["figbloom_app"], why: "RLS helper evaluated by the self-read policy" },
  "consume_rate_token(text,numeric,numeric,numeric,integer)": { secdef: false, grantees: ["figbloom_app"], why: "called by the API for the PG token bucket" },
  "prune_rate_buckets(interval)": { secdef: false, grantees: [], why: "housekeeping; not an API call" },
  "guardian_links_active_learner_guard()": { secdef: true, grantees: [], why: "trigger; FOR SHARE on learners via SECURITY DEFINER (race-safe archived-learner guard)" },
  "directory_update_tenant_identity(text,text)": { secdef: true, grantees: ["figbloom_app"], why: "audited school name/timezone update; tenants remain SELECT-only for figbloom_app" },
  // Migrations 021-022 (Phase 3 remediation): invoker-rights trigger functions. NOT definers: they read
  // only through the caller's own tenant policy, so they widen nothing.
  "directory_documents_before_insert()": { secdef: false, grantees: [], why: "trigger; server-generated storage key + same-tenant subject guard (F-04)" },
  "school_profiles_before_insert()": { secdef: false, grantees: [], why: "trigger; discards any client-supplied logo_object_key, the INSERT half of P3-AUDIT-005 (audit A-04)" },
  "directory_documents_before_update()": { secdef: false, grantees: [], why: "trigger; document identity/storage fields immutable, archive one-way (F-04)" },
  "staff_members_check_user_link()": { secdef: false, grantees: [], why: "trigger; a staff record may only link a user with an active membership in the same school (S-01)" },
  "school_memberships_on_archive()": { secdef: true, grantees: [], why: "trigger; clears grants and writes the audit row when a membership is archived" },
  "security_audit_events_guard()": { secdef: true, grantees: [], why: "trigger; append-only guard for the audit table" },
  "schema_migration_checksum_audit_append_only()": { secdef: false, grantees: [], why: "runner-created trigger (ensureBootstrap), not a migration object" },
  // Migration 011: the only way the runtime role can reach users.password_hash (exact key, one account).
  // Migration 025 (FIG-1609 hardening, FIG-1614 Option D).
  "is_delegable_permission(text)": { secdef: false, grantees: ["figbloom_app"], why: "pure allowlist predicate; no table access" },
  "org_delegation_guard()": { secdef: true, grantees: [], why: "trigger; allowlist + FOR SHARE on tenants/users so a grant cannot race a suspension or a disabled recipient" },
  "staff_resource_grants_guard()": { secdef: true, grantees: [], why: "trigger; grantee must be an active teacher/staff member of the school (FOR SHARE)" },
  "staff_resource_grants_on_membership_change()": { secdef: true, grantees: [], why: "trigger; archive, role change or delete of a membership revokes its guardian grants so a restore cannot revive them" },
  // Migration 026 (delegation lifecycle): invalidation on user, membership and organization changes.
  "invalidate_org_delegations(uuid,uuid,text)": { secdef: true, grantees: [], why: "internal helper; revokes active delegations (final, audited) when the authorization relationship changes" },
  "invalidate_guardian_grants(uuid,uuid,text)": { secdef: true, grantees: [], why: "internal helper; revokes active explicit guardian grants (final, audited)" },
  "users_status_invalidates_grants()": { secdef: true, grantees: [], why: "trigger; a disabled user loses delegations and guardian grants for good" },
  "org_membership_invalidates_delegations()": { secdef: true, grantees: [], why: "trigger; removing, moving or changing an organization membership revokes its delegations" },
  "organizations_status_invalidates_delegations()": { secdef: true, grantees: [], why: "trigger; an organization leaving 'active' revokes every delegation in it" },
  "org_delegation_immutable_guard()": { secdef: false, grantees: [], why: "trigger; delegation identity/code/grantor immutable, revocation final (review M-1)" },
  "staff_resource_grants_immutable_guard()": { secdef: false, grantees: [], why: "trigger; grant identity/code/grantor immutable, revocation final (review M-1)" },
  "auth_credential_by_email(text)": { secdef: true, grantees: ["figbloom_app"], why: "login by e-mail; returns (user id, hash, status) for one e-mail" },
  "auth_credential_by_login_id(uuid,text)": { secdef: true, grantees: ["figbloom_app"], why: "login by login id; one account per (school, login id)" },
  "auth_password_credential(uuid)": { secdef: true, grantees: ["figbloom_app"], why: "password change; the caller's own user id" },
  // Migration 013 (WP-A1 review R-02, R-04).
  "auth_change_own_password(uuid,text,text,inet)": { secdef: true, grantees: ["figbloom_app"], why: "the only write path to users.password_hash; account derived from the session, compare-and-swap, audited" },
  "prune_idempotency_keys(interval,integer)": { secdef: false, grantees: [], why: "owner-run housekeeping; not an API call" },
  // Migration 162 (restores R-02 after 157 granted UPDATE on users).
  "auth_update_own_profile(uuid,boolean,text,boolean,text,boolean,text,boolean,uuid,inet)": { secdef: true, grantees: ["figbloom_app"], why: "the only write path to users.full_name, phone, second_phone and avatar_object_id; account derived from the session, audited" },
  // Migration 014 (OD-1 / R-02 session mint containment).
  "auth_hmac_sha256_hex(bytea,bytea)": { secdef: false, grantees: [], why: "internal HMAC helper; not an API call" },
  "auth_hmac_hex_equals(text,text)": { secdef: false, grantees: [], why: "internal constant-time compare; not an API call" },
  "auth_active_session_hmac_secret()": { secdef: true, grantees: [], why: "reads owner-only secret; called only by other definers" },
  "auth_consume_session_proof(text,text,text,timestamp with time zone,text,interval)": {
    secdef: true,
    grantees: [],
    why: "proof verify + nonce consume; called only by other definers",
  },
  "auth_install_session_hmac_secret(text,text)": { secdef: true, grantees: [], why: "owner/migrator installs HMAC secret; never executable by figbloom_app" },
  // Migration 015 (provisioning safety, nonce housekeeping, tenant eligibility).
  "auth_session_hmac_matches(text,text)": { secdef: false, grantees: [], why: "internal verify against active keys; called only by definers" },
  "auth_rotate_session_hmac_secret(text,text)": { secdef: true, grantees: [], why: "owner-run rotation step 1 (adds a second active key)" },
  "auth_retire_session_hmac_secret(text)": { secdef: true, grantees: [], why: "owner-run rotation step 2 (retires a key; never the last one)" },
  "auth_session_hmac_status(text,text)": { secdef: true, grantees: ["figbloom_app"], why: "readiness self-test: ok / mismatch / no_secret; selftest payloads only, no key material" },
  "auth_purge_session_proof_nonces(integer)": { secdef: true, grantees: [], why: "owner-run bounded nonce housekeeping; not an API call" },
  "auth_session_tenant_eligible(uuid,uuid)": { secdef: false, grantees: [], why: "internal tenant eligibility rules; called only by auth_set_session_tenant" },
  "auth_mint_session(uuid,text,timestamp with time zone,uuid,uuid,text,inet,text,uuid,timestamp with time zone,text,text)": {
    secdef: true,
    grantees: ["figbloom_app"],
    why: "only INSERT path for sessions; HMAC proof required",
  },
  "auth_touch_session(text,double precision)": {
    secdef: true,
    grantees: ["figbloom_app"],
    why: "session validate + throttled last_seen write",
  },
  "auth_touch_session_v2(text,double precision,boolean)": {
    secdef: true,
    grantees: ["figbloom_app"],
    why: "session validate + throttled last_seen write with non-activity poll flag (177) and device idle policy (179)",
  },
  // Migration 179 (device sessions, PHONE-SESSIONS.md Option A).
  "auth_device_session_policy(uuid)": {
    secdef: true,
    grantees: ["figbloom_app"],
    why: "pure device-session eligibility and TTL/idle policy for parent/driver accounts only",
  },
  "auth_session_idle_seconds_for_kind(uuid,text)": {
    secdef: true,
    grantees: ["figbloom_app"],
    why: "idle timeout aware of session kind (web 15/30 min, eligible device 3/14 days)",
  },
  "auth_mint_session_v2(uuid,text,timestamp with time zone,uuid,uuid,text,inet,text,uuid,timestamp with time zone,text,text,text,text)": {
    secdef: true,
    grantees: ["figbloom_app"],
    why: "HMAC-signed session insert supporting kind ('web' | 'device') and device label with DB-enforced eligibility",
  },
  "auth_list_user_sessions(uuid)": {
    secdef: true,
    grantees: ["figbloom_app"],
    why: "lists active sessions metadata (kind, label, timestamps, no token/IP) for an authenticated user",
  },
  "auth_revoke_own_session(uuid,uuid,timestamp with time zone,text,text)": {
    secdef: true,
    grantees: ["figbloom_app"],
    why: "HMAC-signed own-session revocation with audit trail",
  },
  "auth_revoke_session(uuid,uuid,timestamp with time zone,text,text)": {
    secdef: true,
    grantees: ["figbloom_app"],
    why: "session revoke with HMAC proof",
  },
  "auth_revoke_all_user_sessions(uuid,uuid,uuid,timestamp with time zone,text,text)": {
    secdef: true,
    grantees: ["figbloom_app"],
    why: "bulk revoke with HMAC proof",
  },
  "auth_set_session_tenant(uuid,uuid,uuid,uuid,timestamp with time zone,text,text)": {
    secdef: true,
    grantees: ["figbloom_app"],
    why: "select-tenant write with HMAC proof",
  },
  // Migration 029: class membership year/learner guard. Trigger only.
  "class_memberships_integrity_guard()": {
    secdef: true,
    grantees: [],
    why: "trigger; class year and active-learner checks without widening the caller's grants",
  },
  // Migrations 030–031: storage keys for metadata-only rows. Invoker triggers.
  "learning_materials_before_insert()": {
    secdef: false,
    grantees: [],
    why: "trigger; discards a client storage key and forces metadata_only",
  },
  "evidence_assets_before_insert()": {
    secdef: false,
    grantees: [],
    why: "trigger; discards a client storage key and forces metadata_only",
  },
  // Migration 033: attendance register rules and the counting twin. Not definers.
  "attendance_afternoon_allowed()": {
    secdef: false,
    grantees: [],
    why: "trigger; refuses an afternoon insert while the school register is off (SQLSTATE 23514)",
  },
  "attendance_register_guard()": {
    secdef: false,
    grantees: [],
    why: "trigger; school-today and term window, newest marked_at wins, identical replay is a no-op",
  },
  "attendance_counted(uuid,uuid)": {
    secdef: false,
    grantees: ["figbloom_app"],
    why: "session/day counting twin; invoker so RLS still applies; live early sign-out drops afternoon absent/excused",
  },
  // Migration 034 (Stage 9/10 independent review): integrity triggers. Invokers, no grantees.
  "early_sign_outs_void_once()": {
    secdef: false,
    grantees: [],
    why: "trigger; an early sign-out goes live -> voided once, at the database clock (R10-3)",
  },
  "early_sign_out_collectors_guard()": {
    secdef: false,
    grantees: [],
    why: "trigger; collector details immutable, void reason set once and only on a voided sign-out (R10-3)",
  },
  "online_exam_attempts_forward_only()": {
    secdef: false,
    grantees: [],
    why: "trigger; a submitted attempt is final (A9-4)",
  },
  "mark_entries_version_step()": {
    secdef: false,
    grantees: [],
    why: "trigger; every mark UPDATE advances row_version by exactly one (A9-15)",
  },
  // Migration 035 (owner decisions): revision-gated changes, forward-only status, paged counting. Invokers.
  "mark_corrections_before_insert()": {
    secdef: false,
    grantees: [],
    why: "trigger; a mark correction must name the current score/grade and the next row_version (OD-1)",
  },
  "mark_entries_publication_lock()": {
    secdef: false,
    grantees: [],
    why: "trigger; a mark of a non-draft assessment changes only with its matching correction row (OD-1)",
  },
  "assessments_status_forward_only()": {
    secdef: false,
    grantees: [],
    why: "trigger; draft→published→closed only; published cannot return to draft; closed is final (OD-1 + migration 080)",
  },
  // Migration 079 (CBC engine): CBE assessment lifecycle forward-only. Invoker trigger.
  "cbe_assessments_status_forward_only()": {
    secdef: false,
    grantees: [],
    why: "trigger; CBE draft→published→closed only; closed cannot reopen; draft cannot skip to closed",
  },
  "cbe_result_revisions_before_insert()": {
    secdef: false,
    grantees: [],
    why: "trigger; a CBE revision must name the current result and the next row_version (OD-3)",
  },
  "cbe_results_revision_required()": {
    secdef: false,
    grantees: [],
    why: "trigger; a CBE result changes only with its matching revision row (OD-3)",
  },
  "cbe_results_first_version()": {
    secdef: false,
    grantees: [],
    why: "trigger; a new CBE result starts at row_version 1 (OD-3)",
  },
  "he_grade_revisions_before_insert()": {
    secdef: false,
    grantees: [],
    why: "trigger; an HE grade revision must name the current grade and the next row_version (OD-5)",
  },
  "he_grades_guard()": {
    secdef: false,
    grantees: [],
    why: "trigger; first grade only for an enrolled learner; later changes only with a revision row (OD-5)",
  },
  "he_enrolments_guard()": {
    secdef: false,
    grantees: [],
    why: "trigger; for the runtime role a withdrawn enrolment is final, and a withdrawal needs its time (W1.8, migration 132)",
  },
  "attendance_counted_page(uuid,uuid,uuid,date,uuid,text,integer)": {
    secdef: false,
    grantees: ["figbloom_app"],
    why: "paged counting twin (OD-4); invoker so RLS still applies; same rules as attendance_counted",
  },
  // Migration 036 (job runtime, WORKER-ISOLATION-PROPOSAL.md).
  "jobs_identity_immutable()": { secdef: false, grantees: [], why: "trigger; a job's tenant, type, payload and key never change; a finished job is final" },
  "jobs_claim(text,integer,text[])": {
    secdef: true,
    grantees: ["figbloom_worker"],
    why: "the ONLY cross-tenant step of the worker: leases one due job (SKIP LOCKED, skips suspended schools), returns ids and no payload; not executable by the API role",
  },
  // Migration 061 (F8-A / M3-A worker lifecycle hardening).
  "jobs_load_leased(uuid,text,integer)": {
    secdef: true,
    grantees: ["figbloom_worker"],
    why: "N-2 (065): the worker cannot SELECT jobs.lease_token, so the leased job payload is read through this function, which demands the token",
  },
  "import_batches_expire_due(integer)": {
    secdef: true,
    grantees: ["figbloom_worker"],
    why: "N-8 (067): worker-only maintenance; redacts expired import previews one row at a time under SKIP LOCKED and audits each",
  },
  "jobs_assert_lease(uuid,text,integer)": {
    secdef: true,
    grantees: ["figbloom_worker"],
    why: "F8-A (061): locks the job row FOR UPDATE and proves the worker still holds an active, non-expired lease in the current tenant with matching fencing token",
  },
  "jobs_complete(uuid,text,integer)": {
    secdef: true,
    grantees: ["figbloom_worker"],
    why: "F8-A (061): transitions a currently held leased job to succeeded and writes job.succeeded; not executable by the API role",
  },
  "jobs_retry(uuid,text,integer,integer,text)": {
    secdef: true,
    grantees: ["figbloom_worker"],
    why: "F8-A (061): releases a currently held leased job back to queued with bounded backoff and writes job.retry_scheduled; not executable by the API role",
  },
  "jobs_dead(uuid,text,integer,text,text)": {
    secdef: true,
    grantees: ["figbloom_worker"],
    why: "F8-A (061): transitions a currently held leased job to dead and writes job.dead; not executable by the API role",
  },
  "jobs_extend_lease(uuid,text,integer,integer)": {
    secdef: true,
    grantees: ["figbloom_worker"],
    why: "M3-A (061): extends an active, non-expired worker lease by bounded seconds; not executable by the API role",
  },
  // Migrations 041-042 (remediation batch 1: worker conformance).
  "jobs_worker_transition_guard()": { secdef: false, grantees: [], why: "trigger; the worker role may only finish or release a job it has leased (no cancel, no fencing-token change)" },
  "security_audit_events_worker_scope()": { secdef: false, grantees: [], why: "trigger; the worker role may write only tenant-bound, system-attributed events of an allowlisted type, with database-assigned id and time" },
  "jobs_operator_cancel(uuid,uuid,text,inet)": {
    secdef: true,
    grantees: ["figbloom_app"],
    why: "the only way a queued settlement job is cancelled: tenant-scoped by the session, acting user must be the signed-in user, refused while the payment is pending, audited with the caller's IP; not executable by the worker role",
  },
  // Migration 045 (remediation batches 4-5).
  "finance_mpesa_quarantine_has_receipt(text,text)": {
    secdef: true,
    grantees: ["figbloom_app"],
    why: "answers only yes or no: does the owner-only unmatched-callback quarantine already hold this receipt for ANOTHER checkout id (an operator-typed receipt belonging to someone else's payment)",
  },
  "finance_worker_settle_payment(uuid,text,integer,uuid,text,text,text)": {
    secdef: true,
    grantees: ["figbloom_worker"],
    why: "F-8 (047): the only path by which the worker may change finance_payments status; lease-bound, tenant from the job row, success requires a stored authenticated callback receipt; not executable by the API role",
  },
  "finance_mpesa_events_source_guard()": { secdef: false, grantees: [], why: "trigger; the worker role may only record its own provider queries (never an authenticated callback or an operator act)" },
  // Migration 043 (remediation batch 2).
  "finance_payments_no_not_sent()": { secdef: false, grantees: [], why: "trigger; an unacknowledged prompt is never recorded as not sent (only the provider's own answer fails a prompt)" },
  // Migration 037 (finance core). All invoker functions: RLS applies.
  "finance_school_today(uuid)": { secdef: true, grantees: ["figbloom_app", "figbloom_worker"], why: "the school's local date for invoice status; made SECURITY DEFINER in 194 (with tenant-binding check for figbloom_worker) so async exports do not require granting tenants SELECT to the worker" },
  "finance_invoice_status(bigint,bigint,date,date)": { secdef: false, grantees: ["figbloom_app", "figbloom_worker"], why: "SQL twin of money.ts invoiceStatus (agreement tested)" },
  "finance_invoices_recompute()": { secdef: false, grantees: [], why: "trigger; derives an invoice's totals from lines, live charges, adjustments and successful payments" },
  "finance_touch_invoice()": { secdef: false, grantees: [], why: "trigger; a change to a source row recomputes its invoice" },
  "finance_invoice_lines_guard()": { secdef: false, grantees: [], why: "trigger; lines are fixed once an invoice has payments or is voided" },
  "finance_charges_guard()": { secdef: false, grantees: [], why: "trigger; void-only, never below what is paid; locks the invoice" },
  "finance_adjustments_guard()": { secdef: false, grantees: [], why: "trigger; recorded 'from' must be the current total; new total covers paid and charges" },
  // Migration 209 (edit a fee on an invoice). Invoker trigger: RLS applies.
  "finance_invoice_line_amount_guard()": { secdef: false, grantees: [], why: "trigger; only a line's amount changes, whole shillings above zero, on a live invoice, not on a fee taken off, never leaving the total below paid or charged; locks the invoice" },
  // Migration 212 (Take a fee off deletes the line). Invoker triggers: RLS applies.
  "finance_invoice_line_delete_guard()": { secdef: false, grantees: [], why: "trigger; a line is deleted only from a live invoice, never leaving the total below paid or charged; locks the invoice" },
  "finance_touch_invoice_after_delete()": { secdef: false, grantees: [], why: "trigger; a deleted line recomputes its invoice" },
  "finance_adjustments_no_new_fee_removal()": { secdef: false, grantees: [], why: "trigger; only the table owner (a migration) may still write a removal of the old kind: a fee is taken off by deleting its line" },
  "finance_payments_guard()": { secdef: false, grantees: [], why: "trigger; balance ceiling under the invoice lock, immutable once settled, single pending-to-final step" },
  "finance_fee_items_guard()": { secdef: false, grantees: [], why: "trigger; a fee item cannot move; archive is one-way" },
  // Migration 183 (fee structure core). Invoker triggers: RLS applies.
  "finance_fee_categories_guard()": { secdef: false, grantees: [], why: "trigger; a fee category cannot move; stamps updated_at" },
  "finance_fees_guard()": { secdef: false, grantees: [], why: "trigger; a fee cannot move or change its source; archive is one-way and final" },
  "finance_fee_items_fee_rules()": { secdef: false, grantees: [], why: "trigger; an item without a fee gets one (the previous release), an item never changes fee, a fixed or activity amount is above zero" },
  "finance_fee_choices_guard()": { secdef: false, grantees: [], why: "trigger; a choice is only recorded for an optional fixed fee" },
  // Migration 184 (transport fare bands). Invoker trigger: RLS applies.
  "transport_fare_bands_guard()": { secdef: false, grantees: [], why: "trigger; a fare band cannot move to another school; stamps updated_at" },
  // Migration 186 (uniform). Invoker triggers: RLS applies.
  "finance_uniform_items_guard()": { secdef: false, grantees: [], why: "trigger; a uniform item cannot move; stamps updated_at" },
  "finance_uniform_sales_guard()": { secdef: false, grantees: [], why: "trigger; a sale needs its own live charge on the same invoice for the same amount; only the void columns change, once, after the charge is voided" },
  // Migration 191 (uniform orders). Invoker trigger: RLS applies.
  "finance_uniform_orders_guard()": { secdef: false, grantees: [], why: "trigger; an order never moves; only a waiting order changes (quantity, billed with its sale, cancelled); a billed order names a sale of the same learner and item" },
  // Migration 213 (expenses and other income). Two invoker triggers: RLS applies. One definer: the ready-made categories of a new school, whose creator is not in its tenant context.
  "finance_expense_categories_guard()": { secdef: false, grantees: [], why: "trigger; an expense category cannot move to another school; stamps updated_at" },
  "finance_money_entries_guard()": { secdef: false, grantees: [], why: "trigger on finance_expenses and finance_other_income; who recorded an entry never changes; a cancelled entry is final and cancelling changes nothing else; a correction names who made it and is stamped" },
  "finance_expense_categories_seed()": { secdef: true, grantees: [], why: "trigger on tenant creation; gives the school the ready-made list of expense categories" },
  // Migration 185 (activity fees). Invoker triggers: RLS applies.
  "activity_members_one_per_fee()": { secdef: false, grantees: [], why: "trigger; a learner joins at most one activity of a given fee (23514), under a per-fee advisory lock" },
  "activities_fee_guard()": { secdef: false, grantees: [], why: "trigger; an activity links only to an activity fee of its school, and not when a member is already in another activity of that fee" },
  // Migration 038 (M-Pesa, proofs, reconciliation).
  "finance_mpesa_tenant_for_checkout(text)": {
    secdef: true,
    grantees: ["figbloom_app"],
    why: "the callback's only cross-tenant step: maps a provider CheckoutRequestID to its school, returns a tenant id only, reachable after the callback secret is verified",
  },
  "finance_mpesa_record_unmatched(text,text,integer,bigint,text,text)": {
    secdef: true,
    grantees: ["figbloom_app"],
    why: "writes the operator-only quarantine of callbacks that match no prompt; no read path",
  },
  "finance_payment_proofs_guard()": { secdef: false, grantees: [], why: "trigger; proof starts pending, code appears in the message and is not already paid, reviewed proofs are final" },
  "finance_invoices_proof_void_guard()": { secdef: false, grantees: [], why: "trigger; an invoice with payment proofs cannot be voided" },
  "finance_payments_proof_guard()": { secdef: false, grantees: [], why: "trigger; a payment naming a proof must be for that proof's invoice and the proof must be pending" },
  "finance_reconciliation_findings_guard()": { secdef: false, grantees: [], why: "trigger; a finding is resolved once and never otherwise changes" },
  // Migration 048 (Stage 12 announcements).
  "communications_audience_reaches(uuid,jsonb,uuid)": {
    secdef: true,
    grantees: ["figbloom_app"],
    why: "audience membership for inbox visibility; reads school_memberships as owner with fixed search_path; class/form_level deferred until account linking",
  },
  "communications_announcement_reach()": {
    secdef: true,
    grantees: ["figbloom_app"],
    why: "announcement reach (140): communications_audience_reaches counted for the whole school; guardian_accounts and learner_accounts are owner-only, read the way family_my_children() and student_my_learner() read them; no argument, school and person from the transaction (42501 without them); answers counts and class ids only",
  },
  "communications_announcements_guard()": {
    secdef: false,
    grantees: [],
    why: "trigger; identity immutable; published announcements are final",
  },
  // Migrations 050–051 (Stage 12 prefs, device tokens, gate visits).
  "device_tokens_register(uuid,text,text)": {
    secdef: true,
    grantees: ["figbloom_app"],
    why: "reclaims a globally unique device token for the signed-in user (app.user_id must match)",
  },
  "gate_visits_stamp()": {
    secdef: true,
    grantees: [],
    why: "trigger; stamps host/learner names, escalation and status timestamps without widening grants",
  },
  // Migration 052 (sick bay core).
  "medical_outcome_notifies(text,text)": {
    secdef: false,
    grantees: ["figbloom_app"],
    why: "pure SQL twin of notifiesGuardians(); no table access",
  },
  "sick_bay_visits_guard()": {
    secdef: true,
    grantees: [],
    why: "trigger (066/N-4, 137/W2.3): visit identity immutable (the learner, the school and who logged it; time_in may be corrected, with a reason); a discharged visit, or a change of time_in, needs a fresh correction_reason in every statement, recorded (with the time it was and the time it is) in the append-only corrections table by this definer",
  },
  // Migration 053 (chat text).
  "may_talk(uuid,uuid,uuid)": {
    secdef: true,
    grantees: ["figbloom_app"],
    why: "pairing rule for chat/calls; staff↔staff and parent↔office now; parent↔child/teacher deferred",
  },
  "chat_pair_key(uuid,uuid)": {
    secdef: false,
    grantees: ["figbloom_app"],
    why: "deterministic conversation pair key",
  },
  // Migration 054 & 063 (inventory).
  "inventory_out_count(uuid)": {
    secdef: false,
    grantees: ["figbloom_app"],
    why: "SECURITY INVOKER (063 S13-11): counts open/lost/damaged issues for availability checks under RLS / trigger owner",
  },
  // Migration 063 (Stage 12 push preference eligibility count).
  "communications_announcement_push_eligible_count(uuid)": {
    secdef: true,
    grantees: ["figbloom_worker"],
    why: "S12-12 (063): worker-only count of active tenant members reached by an announcement who opted into general_notices",
  },
  "inventory_items_stamp()": {
    secdef: false,
    grantees: [],
    why: "trigger; trims fields and stamps updated_at",
  },
  "inventory_issues_guard()": {
    secdef: true,
    grantees: [],
    why: "trigger; availability under FOR UPDATE; closed issues final",
  },
  "finance_charges_inventory_issue_guard()": {
    secdef: false,
    grantees: [],
    why: "INVOKER trigger; a linked charge belongs to the same learner and only a lost/damaged issue; issue link is immutable",
  },
  // Migration 118 (behaviour log, docs/BEHAVIOUR.md).
  "behaviour_thresholds_valid(jsonb)": {
    secdef: false,
    grantees: ["figbloom_app"],
    why: "IMMUTABLE validator used by the settings CHECK (at most 10 thresholds, each a non-zero whole number of points and a label); reads nothing",
  },
  "behaviour_entries_guard()": {
    secdef: false,
    grantees: [],
    why: "INVOKER trigger; checks the learner, the category's kind, the sign and size of the points, the date and the class, stamps the recorder from app.user_id, and refuses every change to an entry except voiding it or following it up",
  },
  // Migration 116 (stock reports, docs/INVENTORY-STOCK.md): a port of the Supabase report functions, all SECURITY INVOKER.
  "inventory_assert_tenant(uuid)": { secdef: false, grantees: ["figbloom_app"], why: "INVOKER (116): refuses (42501) a school other than app.tenant_id; the first line of every stock report" },
  "inventory_price_on(uuid,date)": { secdef: false, grantees: ["figbloom_app"], why: "INVOKER (116): an item's unit price on a day (latest priced delivery on or before it, else the register's), under RLS" },
  "inventory_qty_text(numeric,text)": { secdef: false, grantees: ["figbloom_app"], why: "INVOKER (116): IMMUTABLE formatting of a quantity and its unit for the flag wording; reads no data" },
  "inventory_ledger(uuid,date,date)": { secdef: false, grantees: ["figbloom_app"], why: "INVOKER (116): stock report: every movement in a period; refuses another school; under RLS" },
  "inventory_usage(uuid,date,date,text)": { secdef: false, grantees: ["figbloom_app"], why: "INVOKER (116): stock report: use, waste, deliveries, shrinkage and money per item per bucket; refuses another school; under RLS" },
  "inventory_spend_by_month(uuid,date,date)": { secdef: false, grantees: ["figbloom_app"], why: "INVOKER (116): stock report: delivery spend per month and store; refuses another school; under RLS" },
  "inventory_cost_per_meal(uuid,date,date,text)": { secdef: false, grantees: ["figbloom_app"], why: "INVOKER (116): stock report: kitchen cost over meals served; refuses another school; under RLS" },
  "inventory_stock_levels(uuid,date)": { secdef: false, grantees: ["figbloom_app"], why: "INVOKER (116): stock report: live stock lines, value, use, cover, low, next delivery; refuses another school; under RLS" },
  "inventory_headcount(uuid,date,date)": { secdef: false, grantees: ["figbloom_app"], why: "INVOKER (116): stock report: learners, staff and gate visitors per day (counts only), at most 400 days; refuses another school; under RLS" },
  "inventory_headcount_days(uuid,date,date)": { secdef: false, grantees: ["figbloom_app"], why: "INVOKER (116): the days of inventory_headcount without the 400-day limit, for the flags; refuses another school; under RLS" },
  "inventory_consumption_flags(uuid,date,date)": { secdef: false, grantees: ["figbloom_app"], why: "INVOKER (116): stock report: the deterministic anomaly flags (item names and numbers, never a person); refuses another school; under RLS" },
  // Migration 115 (stock movements, docs/INVENTORY-STOCK.md).
  "inventory_movements_apply()": {
    secdef: false,
    grantees: [],
    why: "INVOKER trigger; locks the item FOR UPDATE under row security, refuses assets, written-off items and stock below 0 or below what issues owe, stamps the recorder from app.user_id, moves the count; refuses any UPDATE",
  },
  // Migration 119 (behaviour notice to the family, docs/BEHAVIOUR.md).
  "behaviour_notice_family_users(uuid)": {
    secdef: true,
    grantees: ["figbloom_app"],
    why: "guardian_accounts is owner-only: the parent accounts to tell about ONE serious entry, and only for the person who recorded it in the last 10 minutes, when the school lets families see that kind of entry; opaque account ids only",
  },
  // Migration 149 (family notices on class promotion, docs/CLASS-PROMOTION.md).
  "class_promotion_notice_users(uuid,uuid[])": {
    secdef: true,
    grantees: ["figbloom_app"],
    why: "guardian_accounts and learner_accounts are owner-only: the accounts to tell about learners THIS transaction has just promoted out of the class (membership ended now, and either taken off the roll now with a reason, or placed now by the caller in a later year); live guardian and learner logins only; at most 500 learners; opaque (learner, account) ids only; writes nothing",
  },
  // Migration 055 (leave).
  "leave_requests_guard()": {
    secdef: false,
    grantees: [],
    why: "trigger; no self-review; reviewed leave final",
  },
  "leave_requests_no_overlap()": {
    secdef: true,
    grantees: [],
    why: "trigger; pending/approved leave ranges cannot overlap for one staff member",
  },
};

/** The only SECURITY DEFINER functions the runtime role may execute. */
const RUNTIME_EXECUTABLE_DEFINERS = [
  "finance_assert_administer_actor(uuid)",
  "auth_session_recent(uuid,integer)",
  "auth_mfa_state(uuid,uuid,text[])",
  "mfa_clear_own_assurance()",
  "mfa_admin_reset(uuid,text)",
  "auth_stamp_session_mfa(uuid)",
  "auth_demo_step_code_ok(text)",
  "auth_delete_own_account(uuid,text,inet)",
  "auth_mark_reauthenticated(uuid)",
  "finance_unmatched_list(text,uuid,boolean,integer,text,integer)",
  "finance_unmatched_get(uuid)",
  "finance_unmatched_assign(uuid,uuid)",
  "finance_unmatched_add_note(uuid,text)",
  "finance_unmatched_retry(uuid)",
  "finance_unmatched_escalate(uuid,text)",
  "finance_unmatched_resolve(uuid,text,text,text)",
  "finance_unmatched_reopen(uuid,text)",
  "guardian_accept_invitation(text,text,boolean,text,text,uuid)",
  "guardian_actor_may_manage(uuid)",
  "guardian_create_invitation(uuid,uuid,uuid,text,text,timestamp with time zone)",
  "guardian_list_invitations(uuid,text,integer)",
  "guardian_my_links()",
  "guardian_phone_login_for_token(text)",
  "guardian_preview_invitation(text)",
  "guardian_record_delivery(uuid,uuid,text)",
  "guardian_revoke_account_link(uuid,uuid,text)",
  "guardian_revoke_invitation(uuid,uuid)",
  "account_accept_invitation(text,text,text,uuid)",
  "account_actor_is_super()",
  "account_admin_issue_reset(uuid,uuid,text,timestamp with time zone)",
  "account_complete_password_reset(text,text)",
  "account_create_invitation(uuid,text,text,text,text,timestamp with time zone)",
  "account_create_phone_invitation(uuid,text,text,text,uuid,text,timestamp with time zone)",
  "account_mark_invitation_texted(uuid,uuid)",
  "account_phone_login_for_token(text)",
  "account_deactivate_membership(uuid,uuid)",
  "account_request_password_reset(text,text,timestamp with time zone)",
  "account_revoke_invitation(uuid,uuid)",
  "auth_rehash_password(uuid,text,text)",
  "auth_session_idle_seconds(uuid)",
  "finance_ops_snapshot()",
  "finance_school_today(uuid)",
  "sms_tenant_display_name()",
  "platform_usage_counts()",
  "platform_incidents_list(uuid,text,timestamp with time zone,uuid,integer)",
  "platform_incident_declare(text,text,text,integer)",
  "platform_incident_resolve(uuid)",
  "org_signup_submit(text,text,text,text,text,text,text,timestamp with time zone,integer)",
  "org_signup_verify(text)",
  "platform_org_signups_list(uuid,text,timestamp with time zone,uuid,integer)",
  "platform_org_signup_approve(uuid,text,text,timestamp with time zone)",
  "platform_org_signup_reject(uuid,text)",
  "platform_org_signup_reissue(uuid,text,timestamp with time zone)",
  "platform_billing_subscriptions_list(uuid,integer)",
  "platform_billing_plan_prices()",
  "platform_billing_subscription_update(uuid,text,text,integer,timestamp with time zone,date)",
  "platform_billing_plan_price_set(text,integer)",
  "platform_sms_overview(uuid,integer)",
  "platform_sms_limit_set(uuid,integer)",
  "platform_sms_connection_get(uuid)",
  "platform_sms_connection_save(uuid,text,text,text,text)",
  "platform_sms_connection_tested(uuid,text,text)",
  "platform_sms_connection_disconnect(uuid)",
  "platform_sms_connections(uuid[])",
  "platform_billing_invoices_list(date,uuid,integer)",
  "platform_billing_invoice_create(uuid,integer,date)",
  "platform_billing_invoice_mark_paid(uuid)",
  "hr_record_request()",
  "platform_school_admins(uuid,timestamp with time zone,uuid,integer)",
  "platform_audit_events(uuid,text,timestamp with time zone,timestamp with time zone,uuid,integer)",
  "platform_provision_school(uuid,text,text,text,text,text,text,timestamp with time zone)",
  "transport_fanout_notifications(uuid)",
  "transport_my_children()",
  "family_my_children()",
  "behaviour_notice_family_users(uuid)",
  "finance_invoice_notice_users(uuid)",
  "class_promotion_notice_users(uuid,uuid[])",
  "student_my_learner()",
  "teacher_chat_parents()",
  "account_bulk_invite_staff(uuid,jsonb,boolean,timestamp with time zone)",
  "guardian_bulk_invite(uuid,jsonb,boolean,timestamp with time zone)",
  "invitation_people(uuid,text)",
  "student_account_create(uuid,uuid,text)",
  "student_account_reset_password(uuid,uuid,text)",
  "student_account_revoke(uuid,uuid,text)",
  "student_account_status(uuid,uuid)",
  "org_my_audit_events(uuid,timestamp with time zone,uuid,integer)",
  "org_school_admins(uuid,uuid)",
  "org_school_kinds(uuid[])",
  "org_school_updated_at(uuid[])",
  "platform_upsert_public_holiday(text,date,text)",
  "platform_delete_public_holiday(uuid)",
  "platform_console_list_schools()",
  "platform_console_set_school_status(uuid,text,text,text)",
  "platform_sync_enqueue(text,uuid,uuid,jsonb)",
  "platform_sync_claim_due(integer)",
  "platform_sync_mark_result(uuid,boolean,text,timestamp with time zone)",
  "platform_school_link_upsert(uuid,text,boolean,text)",
  "platform_org_link_upsert(uuid,text)",
  "platform_org_decision_apply(uuid,text,text,text,timestamp with time zone,text)",
  "platform_webhook_record_delivery(text,text,boolean)",
  "platform_staff_left_apply(uuid,uuid,text,text)",
  "auth_resolve_figbloom_staff_user(text,text,boolean)",
  "auth_can_switch_figbloom_account(text)",
  "auth_create_figbloom_exchange(text,uuid,text,text,timestamp with time zone)",
  "auth_consume_figbloom_exchange(text)",
  "auth_mark_session_cognito(uuid,uuid)",
  "auth_figbloom_session_context(uuid,uuid,uuid)",
  "auth_link_figbloom_identity(uuid,text,text,text)",
  "platform_member_enqueue_for_user(uuid)",
  "school_audit_events(text,timestamp with time zone,text,timestamp with time zone,uuid,integer)",
  "auth_credential_by_email(text)",
  "auth_credential_by_login_id(uuid,text)",
  "auth_password_credential(uuid)",
  "auth_change_own_password(uuid,text,text,inet)",
  "auth_update_own_profile(uuid,boolean,text,boolean,text,boolean,text,boolean,uuid,inet)",
  "auth_mint_session(uuid,text,timestamp with time zone,uuid,uuid,text,inet,text,uuid,timestamp with time zone,text,text)",
  "auth_mint_session_v2(uuid,text,timestamp with time zone,uuid,uuid,text,inet,text,uuid,timestamp with time zone,text,text,text,text)",
  "auth_device_session_policy(uuid)",
  "auth_session_idle_seconds_for_kind(uuid,text)",
  "auth_list_user_sessions(uuid)",
  "auth_revoke_own_session(uuid,uuid,timestamp with time zone,text,text)",
  "auth_touch_session(text,double precision)",
  "auth_touch_session_v2(text,double precision,boolean)",
  "auth_revoke_session(uuid,uuid,timestamp with time zone,text,text)",
  "auth_revoke_all_user_sessions(uuid,uuid,uuid,timestamp with time zone,text,text)",
  "auth_set_session_tenant(uuid,uuid,uuid,uuid,timestamp with time zone,text,text)",
  "auth_session_hmac_status(text,text)",
  "directory_update_tenant_identity(text,text)",
  "finance_mpesa_tenant_for_checkout(text)",
  "finance_mpesa_record_unmatched(text,text,integer,bigint,text,text)",
  "jobs_operator_cancel(uuid,uuid,text,inet)",
  "finance_mpesa_quarantine_has_receipt(text,text)",
  "communications_audience_reaches(uuid,jsonb,uuid)",
  "communications_announcement_reach()",
  "communications_announcement_sms_reach()",
  "device_tokens_register(uuid,text,text)",
  "device_tokens_revoke(uuid,text)",
  "medication_learner_guardian_users(uuid)",
  "medical_notices_emit(uuid,text,text,text)",
  "curriculum_catalogue_import_entry(uuid,uuid,text,text,text,text,text,text,text,text,text,text,text,text,date,text)",
  "curriculum_catalogue_transition(uuid,text,text)",
  "curriculum_catalogue_supersede(uuid,text,text,text,text)",
  "transport_event_recipients(uuid)",
  "transport_trip_guardian_users(uuid)",
  "may_talk(uuid,uuid,uuid)",
];

async function inventory(pool: pg.Pool): Promise<FnRow[]> {
  const r = await pool.query<FnRow>(
    `SELECT p.oid::regprocedure::text AS signature,
            pg_get_userbyid(p.proowner) AS owner,
            p.prosecdef AS secdef,
            p.proconfig AS config,
            COALESCE(
              (SELECT array_agg(DISTINCT CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END
                                ORDER BY CASE WHEN a.grantee = 0 THEN 'PUBLIC' ELSE a.grantee::regrole::text END)
                 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a
                WHERE a.grantee <> p.proowner AND a.privilege_type = 'EXECUTE'),
              ARRAY[]::text[]) AS grantees
       FROM pg_proc p
       JOIN pg_namespace n ON n.oid = p.pronamespace
      WHERE n.nspname = 'public'
        AND NOT EXISTS (SELECT 1 FROM pg_depend d WHERE d.objid = p.oid AND d.deptype = 'e')
      ORDER BY 1`,
  );
  return r.rows;
}

describe("Stage D: SECURITY DEFINER and function inventory (live catalogue)", () => {
  let ctx: Ctx;
  let migrator: string;

  beforeAll(async () => {
    ctx = await createTestApp();
    migrator = (await ctx.pool.query<{ u: string }>("SELECT current_user AS u")).rows[0]!.u;
  }, 120_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("lists exactly the expected application functions (completeness)", async () => {
    const rows = await inventory(ctx.pool);
    expect(rows.map((r) => r.signature).sort()).toEqual(Object.keys(EXPECTED).sort());
  });

  it("every function: owned by the migrator, pg_temp-last fixed search_path, no PUBLIC EXECUTE, only expected grantees", async () => {
    for (const row of await inventory(ctx.pool)) {
      const want = EXPECTED[row.signature]!;
      expect(row.owner, `${row.signature} owner`).toBe(migrator);
      expect(row.owner, `${row.signature} owner`).not.toBe("figbloom_app");
      expect(row.secdef, `${row.signature} secdef`).toBe(want.secdef);
      expect(row.config, `${row.signature} search_path`).toEqual(["search_path=pg_catalog, pg_temp"]);
      expect(row.grantees, `${row.signature} EXECUTE grantees`).toEqual(want.grantees);
      expect(row.grantees, `${row.signature} PUBLIC`).not.toContain("PUBLIC");
    }
  });

  it("each SECURITY DEFINER trigger function is owned by the owner of the table it guards", async () => {
    const r = await ctx.pool.query<{ fn: string; fn_owner: string; table_owner: string }>(
      `SELECT p.oid::regprocedure::text AS fn,
              pg_get_userbyid(p.proowner) AS fn_owner,
              pg_get_userbyid(c.relowner) AS table_owner
         FROM pg_trigger t
         JOIN pg_proc p ON p.oid = t.tgfoid
         JOIN pg_class c ON c.oid = t.tgrelid
        WHERE NOT t.tgisinternal AND p.prosecdef`,
    );
    // 3 before migration 025, plus org_delegation_guard, staff_resource_grants_guard and the
    // membership-change function, which is attached twice (UPDATE and DELETE). Migration 026 adds
    // four: users (status), organizations (status) and organization_memberships (UPDATE and DELETE).
    // Migration 029 adds class_memberships_integrity_guard. Later attendance triggers are invokers.
    // Migration 110 adds learner_accounts_on_membership_archive (school_memberships).
    // Migration 122 adds platform_subscription_seed (tenants). Migration 199 adds sms_settings_seed (tenants).
    // Migration 213 adds finance_expense_categories_seed (tenants).
    expect(r.rows.length).toBe(21);
    for (const row of r.rows) expect(row.fn_owner, row.fn).toBe(row.table_owner);
  });

  it("the runtime role owns no function and can execute only the allowlisted definers (no trigger function)", async () => {
    const owned = await ctx.pool.query(
      `SELECT 1 FROM pg_proc p WHERE pg_get_userbyid(p.proowner) = 'figbloom_app'`,
    );
    expect(owned.rowCount).toBe(0);
    const exec = await ctx.pool.query<{ sig: string }>(
      `SELECT p.oid::regprocedure::text AS sig
         FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname = 'public' AND p.prosecdef
          AND has_function_privilege('figbloom_app', p.oid, 'EXECUTE')`,
    );
    expect(exec.rows.map((r) => r.sig).sort()).toEqual([...RUNTIME_EXECUTABLE_DEFINERS].sort());
  });

  it("a function created later by the migrator is not executable by PUBLIC by default", async () => {
    const c = await ctx.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`CREATE FUNCTION public.zz_default_acl_probe() RETURNS int LANGUAGE sql AS 'SELECT 1'`);
      const r = await c.query<{ public_exec: boolean }>(
        `SELECT has_function_privilege('public.zz_default_acl_probe()'::regprocedure, 'EXECUTE')
                AND EXISTS (SELECT 1 FROM aclexplode(COALESCE(p.proacl, acldefault('f', p.proowner))) a WHERE a.grantee = 0)
                AS public_exec
           FROM pg_proc p WHERE p.oid = 'public.zz_default_acl_probe()'::regprocedure`,
      );
      expect(r.rows[0]!.public_exec).toBe(false);
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  });

  it("a definer or helper added without being listed would fail the completeness check (negative control)", async () => {
    const c = await ctx.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(
        `CREATE FUNCTION public.zz_unlisted_definer() RETURNS int LANGUAGE sql SECURITY DEFINER AS 'SELECT 1'`,
      );
      const names = (await inventory(c as unknown as pg.Pool)).map((r) => r.signature);
      expect(names).toContain("zz_unlisted_definer()");
      expect(Object.keys(EXPECTED)).not.toContain("zz_unlisted_definer()");
      const unlisted = (await inventory(c as unknown as pg.Pool)).filter((r) => !(r.signature in EXPECTED));
      expect(unlisted.map((r) => r.signature)).toEqual(["zz_unlisted_definer()"]);
      // ...and it would also fail the search_path rule.
      expect(unlisted[0]!.config).toBeNull();
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  });
});

describe("Stage D: temp-table and search_path shadowing attacks", () => {
  let ctx: Ctx;
  let membershipId: string;

  beforeAll(async () => {
    ctx = await createTestApp();
    const m = await ctx.pool.query<{ id: string }>(
      `SELECT id FROM school_memberships WHERE user_id = $1 AND tenant_id = $2`,
      [ctx.ids.teacherA, ctx.ids.tenantA],
    );
    membershipId = m.rows[0]!.id;
  }, 120_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  /**
   * The attacker is a purpose-built role that, unlike figbloom_app, may archive a
   * membership (a permissive policy models any future role or policy that can).
   * It creates TEMP tables with the names the trigger function uses and puts
   * pg_temp first in its search_path, then archives the membership.
   * Everything runs in one owner transaction that is rolled back, so no role,
   * policy, grant or function change survives. It does NOT rely on
   * REVOKE TEMPORARY: TEMPORARY is granted to the attacker explicitly.
   */
  async function archiveWithShadowTables(opts: { preFixFunction?: string }) {
    const c = await ctx.pool.connect();
    try {
      await c.query("BEGIN");
      if (opts.preFixFunction) await c.query(opts.preFixFunction);
      await c.query(`CREATE ROLE probe_attacker NOLOGIN`);
      await c.query(`GRANT probe_attacker TO CURRENT_USER`); // allow SET ROLE inside this rolled-back transaction
      await c.query(`GRANT TEMPORARY ON DATABASE ${(await c.query("SELECT current_database() AS d")).rows[0].d} TO probe_attacker`);
      await c.query(`GRANT USAGE ON SCHEMA public TO probe_attacker`);
      await c.query(`GRANT SELECT, UPDATE ON school_memberships TO probe_attacker`);
      await c.query(`CREATE POLICY probe_all ON school_memberships FOR ALL TO probe_attacker USING (true) WITH CHECK (true)`);

      // Real state: one grant and one audit baseline.
      await c.query(
        `INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, 'attendance')`,
        [ctx.ids.tenantA, ctx.ids.teacherA],
      );
      const before = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM security_audit_events WHERE event_type = 'membership.archived.authz_revoked'`,
      );

      await c.query(`SET LOCAL ROLE probe_attacker`);
      await c.query(`SET search_path = pg_temp, public`);
      await c.query(`CREATE TEMP TABLE staff_area_grants (tenant_id uuid, user_id uuid, area text, granted_by uuid, granted_at timestamptz)`);
      await c.query(`CREATE TEMP TABLE school_role_assignments (tenant_id uuid, user_id uuid, role_id uuid)`);
      await c.query(
        `CREATE TEMP TABLE security_audit_events (id uuid DEFAULT gen_random_uuid(), occurred_at timestamptz DEFAULT now(), actor_user_id uuid, tenant_id uuid, event_type text, detail jsonb DEFAULT '{}', ip inet)`,
      );
      await c.query(`INSERT INTO pg_temp.staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, 'decoy')`, [
        ctx.ids.tenantA,
        ctx.ids.teacherA,
      ]);
      await c.query(`UPDATE public.school_memberships SET archived_at = now() WHERE id = $1`, [membershipId]);
      const tempGrants = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM pg_temp.staff_area_grants`);
      const tempAudit = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM pg_temp.security_audit_events`);
      await c.query(`RESET ROLE`);
      await c.query(`RESET search_path`);

      const realGrants = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM public.staff_area_grants WHERE user_id = $1 AND tenant_id = $2`,
        [ctx.ids.teacherA, ctx.ids.tenantA],
      );
      const after = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM public.security_audit_events WHERE event_type = 'membership.archived.authz_revoked'`,
      );
      return {
        realGrants: Number(realGrants.rows[0]!.n),
        realAuditAdded: Number(after.rows[0]!.n) - Number(before.rows[0]!.n),
        tempGrantsLeft: Number(tempGrants.rows[0]!.n),
        tempAuditRows: Number(tempAudit.rows[0]!.n),
      };
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  }

  it("NC-D1 negative control: against the migration-004 definition the same attack neutralises the revocation and hides the audit row", async () => {
    const pre = historicalFunction("004_closure_roles_lifecycle_identity.sql", "school_memberships_on_archive");
    expect(pre).toContain("SET search_path = public");
    const r = await archiveWithShadowTables({ preFixFunction: pre });
    // The DELETE hit the attacker's temp table: the real grant survives, and the
    // audit row went into the attacker's temp table instead of the real audit log.
    expect(r.realGrants).toBe(1);
    expect(r.realAuditAdded).toBe(0);
    expect(r.tempAuditRows).toBe(1);
    expect(r.tempGrantsLeft).toBe(0);
  });

  it("hardened school_memberships_on_archive: real grants are cleared, the real audit row is written, shadow tables are untouched", async () => {
    const r = await archiveWithShadowTables({});
    expect(r.realGrants).toBe(0);
    expect(r.realAuditAdded).toBe(1);
    expect(r.tempAuditRows).toBe(0);
    expect(r.tempGrantsLeft).toBe(1); // the decoy row was not deleted
  });

  async function rateBucketShadow(opts: { preFixFunction?: string }) {
    const c = await ctx.pool.connect();
    try {
      await c.query("BEGIN");
      if (opts.preFixFunction) await c.query(opts.preFixFunction);
      const db = (await c.query("SELECT current_database() AS d")).rows[0].d as string;
      await c.query(`GRANT TEMPORARY ON DATABASE ${db} TO figbloom_app`);
      await c.query(`SET LOCAL ROLE figbloom_app`);
      await c.query(`SET search_path = pg_temp, public`);
      await c.query(
        `CREATE TEMP TABLE auth_rate_buckets (bucket_key text PRIMARY KEY, tokens numeric NOT NULL, last_refill timestamptz NOT NULL DEFAULT now())`,
      );
      await c.query(`SELECT * FROM consume_rate_token('zz-shadow-key', 1, 5, 2, 5000)`);
      const temp = await c.query<{ n: string }>(`SELECT count(*)::text AS n FROM pg_temp.auth_rate_buckets`);
      await c.query(`RESET ROLE`);
      await c.query(`RESET search_path`);
      const real = await c.query<{ n: string }>(
        `SELECT count(*)::text AS n FROM public.auth_rate_buckets WHERE bucket_key = 'zz-shadow-key'`,
      );
      return { temp: Number(temp.rows[0]!.n), real: Number(real.rows[0]!.n) };
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  }

  it("NC-D2 negative control: the migration-003 consume_rate_token is hijacked by a temp table", async () => {
    const pre = historicalFunction("003_r2_remediation.sql", "consume_rate_token");
    const r = await rateBucketShadow({ preFixFunction: pre });
    expect(r).toEqual({ temp: 1, real: 0 });
  });

  it("hardened consume_rate_token always uses the real bucket table", async () => {
    const r = await rateBucketShadow({});
    expect(r).toEqual({ temp: 0, real: 1 });
  });

  it("an unqualified reference fails loudly instead of resolving through the caller's path", async () => {
    const c = await ctx.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query(
        `CREATE FUNCTION public.zz_unqualified() RETURNS bigint LANGUAGE plpgsql SECURITY DEFINER
           SET search_path = pg_catalog, pg_temp AS $$ BEGIN RETURN (SELECT count(*) FROM learners); END $$`,
      );
      await expect(c.query(`SELECT public.zz_unqualified()`)).rejects.toThrow(/relation "learners" does not exist/);
    } finally {
      await c.query("ROLLBACK");
      c.release();
    }
  });

  it("guardian_links_active_learner_guard still refuses an archived learner while temp 'learners' shadows exist", async () => {
    const owner = ctx.pool;
    const db = (await owner.query("SELECT current_database() AS d")).rows[0].d as string;
    const learnerId = (
      await owner.query<{ id: string }>(
        `INSERT INTO learners (tenant_id, admission_no, full_name, gender, active, archived_at)
         VALUES ($1, 'ZZ-SHADOW', 'Shadow Archived', 'female', false, now()) RETURNING id`,
        [ctx.ids.tenantA],
      )
    ).rows[0]!.id;
    const guardianId = (
      await owner.query<{ id: string }>(
        `INSERT INTO guardians (tenant_id, full_name) VALUES ($1, 'Shadow Guardian') RETURNING id`,
        [ctx.ids.tenantA],
      )
    ).rows[0]!.id;
    await owner.query(`GRANT TEMPORARY ON DATABASE ${db} TO figbloom_app`);
    const c = await ctx.runtimePool.connect();
    try {
      await c.query("BEGIN");
      await c.query(`SELECT set_config('app.tenant_id', $1, true)`, [ctx.ids.tenantA]);
      await c.query(`SET LOCAL search_path = pg_temp, public`);
      await c.query(
        `CREATE TEMP TABLE learners (id uuid, tenant_id uuid, active boolean DEFAULT true)`,
      );
      await c.query(`INSERT INTO pg_temp.learners (id, tenant_id, active) VALUES ($1, $2, true)`, [learnerId, ctx.ids.tenantA]);
      await expect(
        c.query(
          `INSERT INTO public.guardian_links (tenant_id, guardian_id, learner_id, relationship) VALUES ($1, $2, $3, 'mother')`,
          [ctx.ids.tenantA, guardianId, learnerId],
        ),
      ).rejects.toMatchObject({ code: "P0002" });
    } finally {
      await c.query("ROLLBACK").catch(() => undefined);
      c.release();
      await owner.query(`REVOKE TEMPORARY ON DATABASE ${db} FROM figbloom_app`);
      await owner.query(`DELETE FROM guardians WHERE id = $1`, [guardianId]);
      await owner.query(`DELETE FROM learners WHERE id = $1`, [learnerId]);
    }
  });
});
