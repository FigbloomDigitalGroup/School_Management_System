# Point 2: Staff & Admin Figbloom Cognito Sign-In Plan

**Date:** 7 December 2026  
**Requirement:** Staff and admins sign in with **Figbloom Cognito** (shared across HR, Accounting, CRM, Fleet, ERP portal, Figbloom bar, and account switch) before December cutover. Learners and guardians continue using the Schools API's native logins (including phone-only guardian links, printable learner slips, and bulk resets).  
**External reference needed:** `docs/PLATFORM.md` in `figbloom-accounting` (not present in this repository).

---

## 1. Auth Split Architecture

| User Group | Sign-In Mechanism | Session / Token Flow |
|---|---|---|
| **Staff & Admins** (`super_admin`, `org_admin`, `school_admin`, `teacher`, `staff`, `driver`) | **Figbloom Shared Cognito** | Browser signs in via shared Cognito OAuth2/PKCE (or shared cookie/SSO flow defined in `figbloom-accounting/docs/PLATFORM.md`); Schools API verifies the Cognito JWT via JWKS + `issuer` + `aud`/`client_id`, resolves `external_identities (provider='cognito', subject=sub)` -> `users.id`, and mints/binds the Schools API session (or accepts the verified bearer token directly per Accounting contract). |
| **Learners & Guardians** (`student`, `parent`) | **Schools API Native Auth** | Unchanged: login IDs (`KH-0001`), printable 50-batch learner slips (`must_change_password`), bulk password resets, email/token guardian invites, and phone-only `manual_sms_code` links. |

---

## 2. Exact Touchpoints in This Repository

### A. Database & Identity (`apps/api`)
1. **`external_identities` (`apps/api/migrations/...`)**:
   - Currently constrains `provider` to `('supabase_auth')` ([`apps/api/docs/EXTERNAL-IDENTITY-BRIDGE.md`](../api/docs/EXTERNAL-IDENTITY-BRIDGE.md)).
   - Add forward-only migration `169_cognito_staff_identity.sql` widening `provider` to `('supabase_auth', 'cognito')` (with unique `(provider, subject)` and one active `cognito` link per user), plus an admin/cutover linking helper (`verified: true`, never matching by email alone without verified Cognito `email_verified` / invitation acceptance).
2. **JWT Verifier (`apps/api/src/modules/auth/cognitoJwt.ts` — new)**:
   - Fetch and cache Cognito JWKS (`https://cognito-idp.<region>.amazonaws.com/<userPoolId>/.well-known/jwks.json`) with bounded timeout and key rotation handling.
   - Verify RS256 signature, `iss`, `aud` / `client_id`, `token_use` (`id` or `access` per `PLATFORM.md`), `exp`, `nbf`.
3. **Auth Middleware / Exchange Route (`apps/api/src/http/routes/auth.ts`, `apps/api/src/http/middleware/authContext.ts`)**:
   - Add `POST /v1/auth/cognito/exchange` (exchanges a verified Cognito ID/access token for a standard Schools API HMAC-minted session via `auth_mint_session`, preserving `school_memberships`, `organization_memberships`, `platform_roles`, `last_seen_at`, and 8h session TTL) — OR accept Cognito Bearer directly if `PLATFORM.md` mandates stateless bearer auth.
   - Ensure `student` and `parent` roles remain blocked from Cognito exchange (or unaffected), and preserve `assertRecentAuth` / MFA rules aligned with Cognito MFA vs Schools TOTP.
4. **Staff Invitation Flow (`apps/api/src/modules/account/service.ts`)**:
   - Link Cognito `sub` when an invited staff member signs in via Cognito for the first time (using invitation token or verified Cognito provisioning contract from `PLATFORM.md`).

### B. Web App & Figbloom Bar (`apps/web`, `packages/shared`)
1. **`packages/shared/src/api/` & `apps/web/src/lib/client.ts`**:
   - Add Cognito PKCE / ERP portal SSO redirect helper and token/session exchange on app load.
   - Keep `Login` screen routing learners/guardians to Schools API native sign-in (`POST /v1/auth/login`) and offering **"Sign in with Figbloom"** (or auto-SSO) for staff/admins.
2. **`apps/web/src/components/` / `ConsoleShell` (Figbloom Bar & Account Switch)**:
   - Wire the Figbloom bar & cross-product switcher component according to `figbloom-accounting/docs/PLATFORM.md`.

---

## 3. Exact Details Needed from `figbloom-accounting/docs/PLATFORM.md` to Begin Coding
1. Cognito token type (`id_token` vs `access_token`), claims used (`sub`, `email`, `custom:*`, `cognito:groups`), and whether apps exchange Cognito token -> app session or send Cognito JWT directly.
2. Shared ERP portal / Figbloom bar package or embed contract, logout/switch-account redirect URLs, and cookie/storage key conventions.
3. Cognito User Pool ID, region, App Client ID(s), and hosted UI / custom domain URL for `prod` and `staging`.
4. How staff accounts are provisioned/linked between Cognito and product DBs at cutover (e.g., Cognito AdminCreateUser vs first-login link via invitation).
