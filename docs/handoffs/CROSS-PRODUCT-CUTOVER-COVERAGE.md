# Point 4: Cross-Product Cutover Coverage & Stock Confirmation

**Date:** 7 December 2026  
**Branch:** `feature/cutover-signoff-prep` (from `dev-joe` `7c1cd9e3`)

---

## 1. Console's Schools Switch (`platform-schools`)
- **Legacy Supabase:** `supabase/functions/platform-schools/index.ts` (server-to-server `POST`, `x-platform-secret`, actions `list` and `set_status`).
- **New API Coverage:** [`apps/api/src/http/routes/platformConsoleSchools.ts`](../../apps/api/src/http/routes/platformConsoleSchools.ts) exposes **`POST /v1/internal/platform-schools`**, backed by [`apps/api/migrations/168_platform_console_and_sync.sql`](../../apps/api/migrations/168_platform_console_and_sync.sql) (`platform_console_list_schools()` and `platform_console_set_school_status()`).
  - Enforces constant-time `timingSafeEqual` against `PLATFORM_CONSOLE_SECRET` (>= 32 chars).
  - Returns the exact `SchoolRow` shape (`admins` up to 20 real non-synthetic emails, `students`/`teachers`/`parents` counts, `hr_requested_at`, `last_activity_at`).
  - Preserves `tenants.previous_status` on suspend, restores it on reactivate, refuses suspended organizations, and writes both the school-visible audit event (`"Figbloom (via Figbloom console)"`) and the platform-only audit event (`actorEmail`).

## 2. The HR Connection
- **Already ported on `apps/api`:**
  - **My HR (`my-hr`):** [`apps/api/src/http/routes/myHr.ts`](../../apps/api/src/http/routes/myHr.ts) & [`apps/api/src/modules/hr/myHr.ts`](../../apps/api/src/modules/hr/myHr.ts) (`status`, `summary`, `payslips`, `leave`, `attendance`, `kpis`).
  - **HR & Payroll Handoff (`open-hr`):** [`apps/api/src/http/routes/hrHandoff.ts`](../../apps/api/src/http/routes/hrHandoff.ts) & [`apps/api/src/modules/hr/handoff.ts`](../../apps/api/src/modules/hr/handoff.ts) (`GET /me/hr/handoff-status`, `POST /me/hr/handoff`, `POST /me/hr/request`).
  - **HR-Run Leave (`leave_*`, `approvals`, `approval_decide`):** [`apps/api/src/http/routes/hrLeave.ts`](../../apps/api/src/http/routes/hrLeave.ts) & [`apps/api/src/modules/hr/hrLeave.ts`](../../apps/api/src/modules/hr/hrLeave.ts).
  - **Platform Links & Events:** `platform_school_links` (migrations `108` + `117` + `168` upsert) and `POST /v1/internal/platform-events` (`hr.employee.left` archival + session revocation).

## 3. Automatic Platform Sync (`platform-sync`, replacing `pg_cron`)
- **Legacy Supabase:** `pg_cron` + `pg_net` calling `supabase/functions/platform-sync/index.ts` every minute (`sync`) and hourly (`reconcile`), plus `platform-decisions` and `platform-events`.
- **New API + ECS Worker Coverage:**
  - **Scheduled Worker Loop (replaces `pg_cron`):** [`apps/api/src/worker/index.ts`](../../apps/api/src/worker/index.ts) runs `processPlatformSyncQueue()` every `PLATFORM_SYNC_INTERVAL_MS` (default `60_000` ms) and `reconcilePlatformDecisions()` every `PLATFORM_RECONCILE_INTERVAL_MS` (default `3_600_000` ms) whenever `PLATFORM_SYNC_ENABLED=true` and `PLATFORM_CLIENT_*` / `PLATFORM_TOKEN_URL` / `PLATFORM_API_URL` are set. Uses `FOR UPDATE SKIP LOCKED` via `platform_sync_claim_due` so multiple worker tasks never double-send.
  - **Manual / HTTP Trigger & Webhooks:** [`apps/api/src/http/routes/platformSync.ts`](../../apps/api/src/http/routes/platformSync.ts) exposes:
    - `POST /v1/internal/platform-sync` (`x-platform-sync-key` / Bearer vs `PLATFORM_SYNC_KEY` >= 32 chars; actions `sync`, `reconcile`, `backfill`).
    - `POST /v1/internal/platform-decisions` (raw-body HMAC-SHA256 verified against `PLATFORM_WEBHOOK_SECRET`, gated by `PLATFORM_DECISIONS_ENABLED`).
    - `POST /v1/internal/platform-events` (raw-body HMAC-SHA256 verified against `PLATFORM_WEBHOOK_SECRET`, handles `hr.employee.left`).

## 4. Stock Inventory Confirmation
- **`feature/api-inventory-items-w16`:** Confirmed **already merged** on `dev-joe` as commit `b9c74519` (`feat(api): inventory item editing and unretire (#455)`), alongside W1.7 (`19eb013b`).
- **`stock_insights`:** Ported to [`apps/api/src/modules/ai/stockInsights.ts`](../../apps/api/src/modules/ai/stockInsights.ts) + `POST /v1/tenants/:tenantId/inventory/stock-insights`, gated **OFF** at launch (`BLOOM_STOCK_INSIGHTS_ENABLED=false` and `Inventory.stockInsights=false`).
