# Self-Service Delete Own Account (`FIG-1877`)

Written 2026-12-11. Allows any authenticated user to permanently deactivate and scrub their own login identity via `POST /v1/auth/me/delete`, while preserving legal school records (fees, attendance, marks, behaviour, directory history) and preventing the sole active administrator of a school, organization, or the platform from locking out governance.

## Contract

`POST /v1/auth/me/delete` (`operationId: deleteOwnAccount`, `x-figbloom-authz: authenticated`):

- Body: `{ "confirmation": "DELETE", "reason"?: string (<= 500 chars) }` (`z.strictObject`).
- **Step-up checks:**
  1. Valid session (`requireSessionAuth`).
  2. Recent password confirmation (`assertRecentAuth` -> `403 reauth_required` if the window elapsed).
  3. MFA assurance when required or enrolled (`(mfa.enrolled || mfa.required) && !mfa.assured` -> `403 mfa_required`).
- **Last-admin guards** (evaluated inside `public.auth_delete_own_account(uuid, text, inet)` under row lock, returning `409 conflict` without mutating anything):
  - Sole active `super_admin` in `platform_roles`.
  - Sole active `org_admin` on any non-rejected, non-suspended organization.
  - Sole active `school_admin` on any non-suspended school (`tenants.status <> 'suspended'`).
- **What changes on `200 { deleted: true }`:**
  - `users`: `status = 'disabled'`, `full_name = 'Deleted account'`, `email = NULL`, `phone = NULL`, `second_phone = NULL`, `avatar_object_id = NULL`, `password_hash = '!'`, `must_change_password = false`.
  - `guardian_accounts` & `learner_accounts`: active links revoked (`revoked_at = now()`, `revoked_by = v_user`, `revoke_reason = 'user_deleted_account'`).
  - `school_memberships`: active rows archived (`archived_at = now()`).
  - `organization_memberships`, `platform_roles`, `mfa_demo_codes`, `external_identities`, `device_tokens`: deleted for `v_user`.
  - `account_tokens` (unused/unrevoked), `mfa_factors` (active), `mfa_recovery_codes` (unused), and `sessions` (unrevoked): revoked/disabled/consumed.
  - Audit event: `auth.account.deleted` written in `security_audit_events` (`hidden` in `schoolAuditClassification.json`, records `reason_provided` boolean only — no PII).
- **What stays intact:** historical `learners`, `guardians`, `staff_members`, `attendance`, `marks`, `finance_invoices`, `finance_payments`, and audit logs remain intact for statutory/school recordkeeping.
