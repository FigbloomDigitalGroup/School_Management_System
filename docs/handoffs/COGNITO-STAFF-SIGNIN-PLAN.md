# Point 2: Staff & Admin Figbloom Cognito Sign-In (Implemented)

**Date:** 8 December 2026  
**Status:** Implemented behind off-by-default flags (`COGNITO_SIGN_IN`, `FIGBLOOM_AUTO_SIGN_IN`, `FIGBLOOM_BAR`, `PLATFORM_MEMBERS`), matching `figbloom-accounting/docs/PLATFORM.md`.  
**Requirement:** Staff and admins sign in with **Figbloom Cognito** (shared across HR, Accounting, CRM, Fleet, ERP portal, `<figbloom-bar>`, and account switching) before December cutover. Learners and guardians continue using the Schools API's native logins (`POST /v1/auth/login/login-id`, printable 50-batch learner slips, bulk resets, and phone-only guardian links).

---

## 1. Auth Split Architecture

| User Group | Sign-In Mechanism | Session / Token Flow |
|---|---|---|
| **Staff & Admins** (`super_admin`, `org_admin`, `school_admin`, `teacher`, `staff`) | **Figbloom Shared Cognito** | Browser starts OIDC Auth Code + PKCE on `GET /v1/auth/figbloom/start` -> Cognito managed login (`figbloom`, customers pool) -> `GET /v1/auth/figbloom/callback` swaps code with confidential client secret, verifies RS256 ID token against Cognito JWKS (`iss`, `aud`, `token_use=id`, `exp`, `nonce`), resolves active staff/admin via `public.auth_resolve_figbloom_staff_user()`, mints 60s single-use exchange code in `figbloom_auth_exchanges`, redirects to `/auth/figbloom/callback#exchange=...`, and `POST /v1/auth/figbloom/exchange` issues a standard Schools bearer session (`auth_method='cognito'`). |
| **Learners & Guardians** (`student`, `parent`, plus non-Cognito `driver`) | **Schools API Native Auth** | Unchanged: login IDs (`KH-0001`), printable 50-batch learner slips (`must_change_password`), bulk password resets, email/token guardian invites, and phone-only `manual_sms_code` links. `auth_resolve_figbloom_staff_user()` explicitly rejects non-staff accounts (`use_school_login`). |

---

## 2. Database & Backend Implementation (`apps/api`)

1. **Migration `apps/api/migrations/169_cognito_staff_signin.sql`** (forward-only):
   - Extends `public.external_identities.provider` check constraint to allow `'figbloom_cognito'` (with unique active index per user).
   - Adds `sessions.auth_method` (`'password' | 'cognito'`, default `'password'`).
   - Extends `platform_sync_queue.kind` and `public.platform_sync_enqueue(...)` to allow `'member'` (`PLATFORM_MEMBERS=on`).
   - Adds owner-only forced-RLS table `public.figbloom_auth_exchanges` (`REVOKE ALL` from `PUBLIC`, `figbloom_app`, `figbloom_worker`).
   - Adds 7 narrow `SECURITY DEFINER` helpers (`SET search_path = pg_catalog, pg_temp`, `EXECUTE` for `figbloom_app` only):
     - `auth_resolve_figbloom_staff_user(text, text, boolean)`
     - `auth_can_switch_figbloom_account(text)`
     - `auth_create_figbloom_exchange(text, uuid, text, text, timestamp with time zone)`
     - `auth_consume_figbloom_exchange(text)`
     - `auth_mark_session_cognito(uuid, uuid)`
     - `auth_figbloom_session_context(uuid, uuid, uuid)`
     - `auth_link_figbloom_identity(uuid, text, text, text)`
2. **OIDC & Session Routes (`apps/api/src/modules/auth/figbloomCognito.ts`, `apps/api/src/http/routes/figbloomAuth.ts`, `apps/api/src/http/routes/auth.ts`)**:
   - `GET /v1/auth/figbloom/config` — public toggle & URL discovery for `apps/web`.
   - `GET /v1/auth/figbloom/start` — interactive and silent (`?auto=1`, `prompt=none`) OIDC start; honors `Sec-Purpose: prefetch|prerender` (`204`, no cookies), 5-min anti-loop cookie (`figbloom_auto_tried`), and never overwrites an interactive login underway in another tab.
   - `GET /v1/auth/figbloom/callback` — handles empty forgot-password returns (restarts flow), silent `login_required`/`interaction_required`/`consent_required` fallback (`/signin?next=...` with no error banner), and failure-only IP rate limit (`20` in `15` minutes).
   - `POST /v1/auth/figbloom/exchange` — single-use fragment exchange into a `cognito` session + audit `auth.cognito.sign_in`.
   - `POST /v1/auth/figbloom/switch-account` — validates `portalSub` maps to an active staff/admin, revokes only the Schools session, sets 5-min `figbloom_account_switched`, returns auto-sign-in redirect URL.
   - `GET /v1/auth/me` returns additive `figbloom` context (`barEnabled`, `portalUrl`, `cognitoSignIn`, `autoSignIn`, `userSub`, `authMethod`, `platformTenantId`); `POST /v1/auth/logout` returns additive `figbloomSignOutUrl`.
3. **Member Sync & Backfill (`apps/api/src/platform/figbloomUsers.ts`, `platformMembers.ts`, `platformSync.ts`, `scripts/figbloom-backfill.mjs`)**:
   - `platformSync.ts` drains `kind = 'member'` queue rows to Platform `PUT /tenants/{id}/members` (`404` dropped cleanly per `PLATFORM.md`).
   - `node dist/../scripts/figbloom-backfill.mjs` (dry-run default, `--apply` to execute) links existing active staff/admins via Platform `POST /users` and lists pre-existing Figbloom accounts so ops can confirm `email_verified`.

---

## 3. Shared & Web Integration (`packages/shared`, `apps/web`)

1. **`packages/shared/src/api/figbloomAuthApi.ts`** (`figbloomAuthApi.test.ts`):
   - `apiFigbloomConfig`, `apiFigbloomExchange`, `apiFigbloomSwitchAccount`, `shouldAttemptFigbloomAutoSignIn` (`?figbloom_company=` / `?figbloom=1`), `figbloomStartUrl`, and `shouldHandleAccountMismatch` (10-min `sessionStorage` dedupe per `(portalSub, productSub)` pair).
2. **`apps/web/src/api/` & `ConsoleShell.tsx`**:
   - `/auth/figbloom/callback` (`ApiFigbloomCallback.tsx`) & `/auth/figbloom/signed-out` (`ApiFigbloomSignedOut.tsx`).
   - `ApiSignIn.tsx` triggers silent portal auto-sign-in on `?figbloom_company=` / `?figbloom=1` (with 5-min `sessionStorage` guard), renders **"Sign in with Figbloom"** in the Email tab (keeping School login ID tab untouched for learners/guardians), and honors `PASSWORD_SIGN_IN=off`.
   - `FigbloomBarHost.tsx` mounted in `ConsoleShell.tsx` for staff/admin API roles only (`school_admin`, `teacher`, `staff`, `org_admin`, `super_admin`): attaches `figbloom-bar-account-mismatch` and `figbloom-bar-sign-out` listeners before dynamically loading `${portalUrl}/bar/v1/bar.js`, reserves 48px height, and renders `<figbloom-bar product="schools" ...>` with fallback children.
   - Staff sign-out (`ConsoleShell.tsx`, `ApiHome.tsx`) redirects to `figbloomSignOutUrl` when bar or Cognito session sign-out applies.

---

## 4. Rollout Order (Per Environment)

1. Deploy `apps/api` + run migrations (`001..169`) with `COGNITO_SIGN_IN`, `FIGBLOOM_BAR`, and `PLATFORM_MEMBERS` still off.
2. Add Secrets/Env in CDK (`figbloom/schools/settings`): `COGNITO_REGION`, `COGNITO_CUSTOMERS_POOL_ID`, `COGNITO_CUSTOMERS_DOMAIN`, `SCHOOLS_WEB_CLIENT_ID`, `SCHOOLS_WEB_CLIENT_SECRET`, `APP_PUBLIC_URL`, `API_PUBLIC_URL`, `FIGBLOOM_PORTAL_URL`.
3. In ERP portal (`figbloom-platform` / portal config): add `https://schoolmanagement.figbloom.org` (and staging origin) to `BAR_ALLOWED_ORIGINS` and `BAR_RETURN_ORIGINS`, plus register Cognito confidential client `schools-web-<env>` with callback `https://sms-api.figbloom.org/v1/auth/figbloom/callback` and sign-out `https://schoolmanagement.figbloom.org/auth/figbloom/signed-out`.
4. Run staff backfill dry-run then apply (`node apps/api/scripts/figbloom-backfill.mjs --apply`), verify `email_verified` on pre-existing Figbloom accounts, then enable `COGNITO_SIGN_IN=on`, `FIGBLOOM_BAR=on`, and `PLATFORM_MEMBERS=on`.
