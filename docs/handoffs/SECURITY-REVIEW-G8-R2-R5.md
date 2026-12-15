# Security Review Pack: G8 & R2/R5

**Date:** 7 December 2026  
**Status on `feature/cutover-signoff-prep`:** All G8 (`Org.schoolFigures`, `Org.inviteOrgAdmin`) and R2/R5 UI lifecycle switches remain **OFF** in `packages/shared/src/capabilities.ts` until Mike/security review approves them.

---

## 1. G8 — Organisation Figures & Inviting Org Admins

| Surface | Files & Endpoints | What to Review |
|---|---|---|
| **Capability flags (currently OFF)** | [`packages/shared/src/capabilities.ts`](../../packages/shared/src/capabilities.ts) (`ORG_ON_API.schoolFigures = false`, `ORG_ON_API.inviteOrgAdmin = false`) | Cross-school summary figures and org-admin self-invite stay hidden on web/mobile until signed off. |
| **Org routes & handlers** | [`apps/api/src/http/routes/org.ts`](../../apps/api/src/http/routes/org.ts) (`GET /v1/org/schools`, `GET /v1/org/organizations/:organizationId/schools/:schoolId/admins`, `GET /v1/org/organizations/:organizationId/audit-events`) | Enforces `org_admin` membership on `active` organization via `withIdentityUserScope` (`app_current_user_id()`). |
| **SECURITY DEFINER readers** | `apps/api/migrations/111_platform_organizations_and_admins_read.sql`, `133_...`, `164_org_school_admins.sql`, `166_org_school_updated_at.sql` | `org_school_kinds(uuid[])`, `org_school_updated_at(uuid[])`, `org_school_admins(uuid, uuid)`, `org_my_audit_events(...)` — all `SET search_path = pg_catalog, pg_temp`, derive actor from `app_current_user_id()`, capped to 200/500 rows, zero cross-org leakage. |

---

## 2. R2 / R5 — Platform Console & Cross-Product Lifecycle

| Surface | Files & Endpoints | What to Review |
|---|---|---|
| **Capability flag (currently OFF)** | [`packages/shared/src/capabilities.ts`](../../packages/shared/src/capabilities.ts) (`PLATFORM_ON_API.tenantLifecycleActions = false`) | Schools' own `/platform/*` suspend/reactivate buttons stay disabled until `console.figbloom.org` ownership is confirmed. |
| **Console Schools switch (Point 4)** | [`apps/api/src/http/routes/platformConsoleSchools.ts`](../../apps/api/src/http/routes/platformConsoleSchools.ts) (`POST /v1/internal/platform-schools`) | Constant-time `timingSafeEqual` on `x-platform-secret` vs `PLATFORM_CONSOLE_SECRET` (>= 32 chars). Actions `list` and `set_status` (`active` / `suspended`). |
| **Platform Sync & Webhooks (Point 4)** | [`apps/api/src/platform/platformSync.ts`](../../apps/api/src/platform/platformSync.ts), [`apps/api/src/http/routes/platformSync.ts`](../../apps/api/src/http/routes/platformSync.ts), [`apps/api/src/worker/index.ts`](../../apps/api/src/worker/index.ts) | `POST /v1/internal/platform-sync` (`x-platform-sync-key` constant-time >= 32 chars); `POST /v1/internal/platform-decisions` and `POST /v1/internal/platform-events` (raw-body HMAC-SHA256 `x-figbloom-signature` + 300s timestamp window vs `PLATFORM_WEBHOOK_SECRET`, scoped `addContentTypeParser` preserving raw bytes). |
| **Migration & DEFINER functions** | [`apps/api/migrations/168_platform_console_and_sync.sql`](../../apps/api/migrations/168_platform_console_and_sync.sql), [`apps/api/docs/SECURITY-DEFINER-INVENTORY.md`](../../apps/api/docs/SECURITY-DEFINER-INVENTORY.md) | `platform_organization_links`, `platform_sync_queue`, `platform_webhook_deliveries` are owner-only forced-RLS tables with zero runtime grants. Functions use `SET search_path = pg_catalog, pg_temp`; `platform_console_set_school_status` preserves `previous_status`, refuses suspended org reactivation, and dual-audits (school-safe reason + platform-only `actorEmail`). |
| **Platform Super-Admin Console Routes** | [`apps/api/src/http/routes/platformSchools.ts`](../../apps/api/src/http/routes/platformSchools.ts), [`platformOrganizations.ts`](../../apps/api/src/http/routes/platformOrganizations.ts), [`platformOrgSignups.ts`](../../apps/api/src/http/routes/platformOrgSignups.ts), [`platformUsage.ts`](../../apps/api/src/http/routes/platformUsage.ts), [`platformAudit.ts`](../../apps/api/src/http/routes/platformAudit.ts) | All enforce `requirePlatformActor` (`tenantId: null` so `X-Tenant-Id` cannot escalate) + TOTP MFA + `assertRecentAuth` (300s) on writes. |

---

## 3. Sign-Off Checklist for Reviewers
1. Confirm `console.figbloom.org` holds the same `PLATFORM_CONSOLE_SECRET` (>= 32 chars) and calls `POST /v1/internal/platform-schools`.
2. Confirm `PLATFORM_WEBHOOK_SECRET` and HMAC `sha256=<hex>` over `<timestamp>.<rawBody>` match `platform-decisions` and `platform-events`.
3. Decide whether G8 (`Org.schoolFigures`, `Org.inviteOrgAdmin`) and R2/R5 (`Platform.tenantLifecycleActions`) should be toggled ON in `packages/shared/src/capabilities.ts` or remain OFF at launch.
